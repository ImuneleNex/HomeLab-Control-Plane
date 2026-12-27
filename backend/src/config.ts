import { z } from 'zod';

/**
 * Well-known development default for ADMIN_PASSWORD. Production refuses it
 * (see superRefine below); every other environment logs a loud startup
 * warning when it is still in use.
 */
export const DEFAULT_ADMIN_PASSWORD = 'change-me-strong-password';

/**
 * Centralized, validated configuration loaded from environment variables.
 * All modules read config through this object — never process.env directly.
 */
const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_NAME: z.string().default('HomeLab Control Plane'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    API_HOST: z.string().default('0.0.0.0'),

    FRONTEND_URL: z.string().url().default('http://localhost:3000'),

    DB_DRIVER: z.enum(['postgres', 'sqlite']).default('postgres'),
    DATABASE_URL: z
      .string()
      .default('postgres://homelab:homelab@localhost:5432/homelab'),
    DB_MAX_POOL: z.coerce.number().int().min(1).max(100).default(10),
    SQLITE_PATH: z.string().default('./data/homelab.db'),

    REDIS_URL: z.string().optional(),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z.coerce.number().int().default(900),
    JWT_REFRESH_TTL: z.coerce.number().int().default(2592000),
    // Refresh cookie Secure attribute: 'auto' marks it Secure when the request
    // is HTTPS (directly or via a trusted proxy's X-Forwarded-Proto). Set
    // 'true' when TLS terminates in front of an untrusted hop, or 'false'
    // only for local plain-HTTP development.
    COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
    // Required in every environment — there is no safe default for a master
    // encryption key (P1.6).
    ENCRYPTION_KEY: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be 64 hex chars (32 bytes)'),
    ALLOW_REGISTRATION: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    ADMIN_USERNAME: z.string().min(3).default('admin'),
    ADMIN_PASSWORD: z.string().min(8).default(DEFAULT_ADMIN_PASSWORD),
    TRUSTED_PROXY: z.string().default(''),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_PRETTY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

    DISCOVERY_SUBNETS: z.string().default('192.168.1.0/24'),
    DISCOVERY_PING_TIMEOUT_MS: z.coerce.number().int().min(50).max(5000).default(400),
    DISCOVERY_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(50),
    /**
     * Optional path to the homelab-scan binary (rust/scan). When set, subnet
     * sweeps run through it (one process, raw ICMP) instead of spawning the
     * system `ping` binary per host; any sidecar failure falls back to the
     * system-ping sweep. Linux only — leave empty elsewhere.
     */
    SCAN_BINARY: z.string().default(''),
    /** P2.22: how many SNMP enrichment probes may run concurrently during a scan. */
    DISCOVERY_SNMP_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(16),
    /** Optional SNMP community string — when set, SNMP link discovery is enabled (P2.14). */
    SNMP_COMMUNITY: z.string().optional(),

    METRICS_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
    METRICS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),

    /** P2.17: how long events / audit logs are kept before the cleanup loop purges them. */
    EVENTS_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),

    ALERT_EVALUATION_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
    /** P3.2: how often the topology re-syncs device→node inventory in the background (GET is read-only). */
    TOPOLOGY_SYNC_INTERVAL_MS: z.coerce.number().int().min(1000).default(30000),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),

    // Docker API endpoint for the local engine: a unix socket path, or an
    // http(s) URL such as the compose docker-socket-proxy sidecar.
    DOCKER_SOCKET_PATH: z.string().default('/var/run/docker.sock'),
  })
  .superRefine((data, ctx) => {
    // A zeroed ENCRYPTION_KEY is a known insecure default — refuse to run
    // with it in any environment (P1.6).
    if (/^0+$/.test(data.ENCRYPTION_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENCRYPTION_KEY'],
        message: 'ENCRYPTION_KEY must not be all zeros — generate one with: openssl rand -hex 32',
      });
    }
    // In production the admin password must be set explicitly; the dev
    // default is a fatal misconfiguration there (P1.6).
    if (data.NODE_ENV === 'production' && data.ADMIN_PASSWORD === DEFAULT_ADMIN_PASSWORD) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_PASSWORD'],
        message: 'ADMIN_PASSWORD must be set explicitly in production',
      });
    }
  });

export type Config = z.infer<typeof EnvSchema>;

function load(): Config {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}

const config: Config = load();

export function getConfig(): Config {
  return config;
}

export function subnets(): string[] {
  return config.DISCOVERY_SUBNETS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
