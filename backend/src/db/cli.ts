#!/usr/bin/env tsx
import { createDb } from './factory.js';
import { runMigrations, rollbackLast } from './migrations.js';
import { logger } from '../logger.js';

const cmd = process.argv[2] ?? 'migrate';

async function main() {
  const handle = await createDb();
  try {
    if (cmd === 'migrate') {
      const applied = await runMigrations(handle.db, handle.driver);
      logger.info({ applied }, `migrations done (${applied.length} applied)`);
    } else if (cmd === 'rollback') {
      await rollbackLast(handle.db, handle.driver);
      logger.info('rollback done');
    } else {
      logger.error(`unknown command: ${cmd}`);
      process.exitCode = 1;
    }
  } finally {
    await handle.close();
  }
}

main().catch((err) => {
  logger.error(err, 'db cli failed');
  process.exit(1);
});
