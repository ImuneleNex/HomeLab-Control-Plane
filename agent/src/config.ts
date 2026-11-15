import os from 'node:os';

export interface AgentConfig {
  /** Backend base URL, e.g. https://homelab.example.com */
  serverUrl: string;
  /** Per-host agent token issued by the control plane. */
  token: string;
  /** How often to collect and post metrics. */
  intervalMs: number;
  /** Reported hostname (defaults to OS hostname). */
  hostname: string;
  platform: string;
  arch: string;
  agentVersion: string;
  /** HTTP timeout for each POST. */
  timeoutMs: number;
  /** How many times to retry a failed POST before giving up. */
  retries: number;
  /** Whether to attempt smartctl collection. */
  smartctlEnabled: boolean;
  smartctlPath: string;
}

const VERSION = '1.0.0';

export function loadConfig(): AgentConfig {
  const env = process.env;
  const serverUrl = (env.AGENT_SERVER_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
  const token = env.AGENT_TOKEN ?? '';
  const intervalMs = clampInt(env.AGENT_INTERVAL_MS, 5000, 3600_000, 15_000);
  if (!token) {
    console.error('[agent] AGENT_TOKEN is not set; set it to the token shown when you added the host in the UI');
  }
  return {
    serverUrl,
    token,
    intervalMs,
    hostname: env.AGENT_HOSTNAME ?? os.hostname(),
    platform: process.platform,
    arch: process.arch,
    agentVersion: VERSION,
    timeoutMs: clampInt(env.AGENT_TIMEOUT_MS, 2000, 120_000, 10_000),
    retries: clampInt(env.AGENT_RETRIES, 0, 10, 3),
    smartctlEnabled: env.SMARTCTL_ENABLED === 'true' || env.SMARTCTL_ENABLED === '1',
    smartctlPath: env.SMARTCTL_PATH ?? 'smartctl',
  };
}

function clampInt(raw: string | undefined, min: number, max: number, def: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
