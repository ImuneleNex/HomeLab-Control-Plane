import { pino } from 'pino';
import { getConfig } from './config.js';

export type Logger = ReturnType<typeof pino>;

export function createLogger(name = 'homelab'): Logger {
  const cfg = getConfig();
  // pino-pretty is a runtime dependency; still guard so a missing transport
  // (e.g. minimal installs) degrades to JSON logs instead of crashing.
  try {
    if (cfg.LOG_PRETTY) {
      return pino({
        name,
        level: cfg.LOG_LEVEL,
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss' },
        },
      });
    }
  } catch {
    // fall through to plain JSON logging
  }
  return pino({ name, level: cfg.LOG_LEVEL });
}

export const logger: Logger = createLogger();
