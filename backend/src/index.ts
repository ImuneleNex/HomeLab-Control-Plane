import { createDb } from './db/factory.js';
import { getEventBus } from './bus/eventBus.js';
import { buildContainer } from './container.js';
import { buildApp } from './app.js';
import { ensureAdminUser } from './modules/auth/auth.service.js';
import { DEFAULT_ADMIN_PASSWORD, getConfig } from './config.js';
import { logger } from './logger.js';

async function main(): Promise<void> {
  const cfg = getConfig();
  // The production guard lives in the config schema; outside production the
  // default would slip by silently — make it loud instead (P1.6 follow-up).
  if (cfg.ADMIN_PASSWORD === DEFAULT_ADMIN_PASSWORD) {
    logger.warn(
      'ADMIN_PASSWORD is the well-known development default — set a strong unique password in .env before exposing this instance to the network',
    );
  }
  const handle = await createDb();
  const bus = await getEventBus();
  const ctx = await buildContainer(handle.db, bus);
  const app = await buildApp({ db: handle.db, bus, ctx });

  // Seed default admin (idempotent)
  const { username } = await ensureAdminUser(handle.db);
  logger.info({ username }, 'admin account ensured');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    await ctx.stop();
    await app.close();
    await bus.close();
    await handle.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: cfg.API_PORT, host: cfg.API_HOST });
  logger.info(`HomeLab Control Plane listening on http://${cfg.API_HOST}:${cfg.API_PORT}`);
}

main().catch((err) => {
  logger.error(err, 'fatal startup error');
  process.exit(1);
});
