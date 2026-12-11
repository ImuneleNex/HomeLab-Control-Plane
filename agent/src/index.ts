import { loadConfig } from './config.js';
import { collectMetrics, CounterTracker } from './metrics.js';
import { ApiClient } from './client.js';

/**
 * HomeLab Control Plane agent.
 *
 * Collects host metrics (CPU, memory, disk, network, load, uptime, temps)
 * plus optional SMART disk info, and posts them to the control plane's
 * `/api/agent/metrics` endpoint. Run it on each managed host:
 *
 *   AGENT_SERVER_URL=https://homelab.example.com \
 *   AGENT_TOKEN=<token from the UI> \
 *   node dist/index.js
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  const client = new ApiClient(cfg);
  const tracker = new CounterTracker();

  console.log(
    `[agent] starting v${cfg.agentVersion} on ${cfg.hostname} (${cfg.platform}/${cfg.arch}) -> ${cfg.serverUrl} every ${cfg.intervalMs}ms`,
  );

  let consecutiveFailures = 0;
  let started = false;

  await client.postEvent('info', 'Агент запущен').catch(() => {});

  // Loop with drift protection: re-schedule from now() each cycle.
  async function tick(): Promise<void> {
    try {
      const { samples, storage, warnings } = await collectMetrics(tracker, cfg);
      const res = await client.postMetrics({
        hostname: cfg.hostname,
        platform: cfg.platform,
        arch: cfg.arch,
        agentVersion: cfg.agentVersion,
        metrics: samples,
        storage,
      });
      consecutiveFailures = 0;
      if (!started) {
        started = true;
        console.log(`[agent] first report ok (${samples.length} metrics)`);
      } else {
        console.log(`[agent] reported ${samples.length} metrics in ${Math.round(res.serverTime ? Date.now() - Date.parse(res.serverTime) : 0)}ms`);
      }
      if (warnings.length > 0) {
        console.warn(`[agent] warnings: ${warnings.join('; ')}`);
      }
    } catch (err) {
      consecutiveFailures++;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[agent] report failed (attempt ${consecutiveFailures}): ${message}`);
      // Report degradation to the server at most once per failure streak start.
      if (consecutiveFailures === 1) {
        await client.postEvent('warning', `Агент не может достучаться до сервера: ${message}`).catch(() => {});
      }
      if (consecutiveFailures >= 3) {
        await client.postEvent('critical', `Агент потерял связь (${consecutiveFailures} ошибок подряд)`).catch(() => {});
        consecutiveFailures = 0;
      }
    }
  }

  // First collection immediately, then on the interval. A slow cycle (huge
  // SMART scans, unreachable server with retries) must not overlap with the
  // next tick: the guard drops the tick instead of stacking collections,
  // which used to pile up unboundedly and burst against the server's
  // rate limit once it came back.
  let ticking = false;
  await tick();
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    void tick().finally(() => {
      ticking = false;
    });
  }, cfg.intervalMs);

  // Keep the process alive; handle SIGINT/SIGTERM gracefully.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[agent] received ${signal}, exiting`);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[agent] fatal:', err);
  process.exit(1);
});
