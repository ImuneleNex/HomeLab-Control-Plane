import { afterEach, describe, expect, it, vi } from 'vitest';

const BASE = {
  NODE_ENV: 'test',
  JWT_SECRET: 'j'.repeat(32),
  ENCRYPTION_KEY: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  ADMIN_PASSWORD: 'test-password-123',
};

async function loadConfig(overrides: Record<string, string>): Promise<unknown> {
  vi.resetModules();
  for (const [k, v] of Object.entries(BASE)) process.env[k] = v;
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  const mod = await import('../../src/config.js');
  return mod.getConfig();
}

async function expectConfigError(overrides: Record<string, string>, pattern: RegExp): Promise<void> {
  vi.resetModules();
  for (const [k, v] of Object.entries(BASE)) process.env[k] = v;
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  await expect(import('../../src/config.js')).rejects.toThrow(pattern);
}

afterEach(() => {
  vi.resetModules();
});

describe('config security defaults (P1.6)', () => {
  it('loads with an explicit non-zero ENCRYPTION_KEY', async () => {
    const cfg = (await loadConfig({})) as { ENCRYPTION_KEY: string };
    expect(cfg.ENCRYPTION_KEY).toBe(BASE.ENCRYPTION_KEY);
  });

  it('fails when ENCRYPTION_KEY is missing', async () => {
    vi.resetModules();
    for (const [k, v] of Object.entries(BASE)) process.env[k] = v;
    delete process.env.ENCRYPTION_KEY;
    await expect(import('../../src/config.js')).rejects.toThrow(/ENCRYPTION_KEY/);
  });

  it('refuses the all-zeros ENCRYPTION_KEY', async () => {
    await expectConfigError(
      { ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000000' },
      /must not be all zeros/,
    );
  });

  it('fails when JWT_SECRET is missing', async () => {
    vi.resetModules();
    for (const [k, v] of Object.entries(BASE)) process.env[k] = v;
    delete process.env.JWT_SECRET;
    await expect(import('../../src/config.js')).rejects.toThrow(/JWT_SECRET/);
  });

  it('refuses the default ADMIN_PASSWORD in production', async () => {
    await expectConfigError(
      { NODE_ENV: 'production', ADMIN_PASSWORD: 'change-me-strong-password' },
      /ADMIN_PASSWORD must be set explicitly in production/,
    );
  });

  it('allows the default ADMIN_PASSWORD in development', async () => {
    const cfg = (await loadConfig({ NODE_ENV: 'development', ADMIN_PASSWORD: 'change-me-strong-password' })) as {
      ADMIN_PASSWORD: string;
    };
    expect(cfg.ADMIN_PASSWORD).toBe('change-me-strong-password');
  });

  it('allows an explicit ADMIN_PASSWORD in production', async () => {
    const cfg = (await loadConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: 'prod-strong-pass-123' })) as {
      NODE_ENV: string;
      ADMIN_PASSWORD: string;
    };
    expect(cfg.NODE_ENV).toBe('production');
    expect(cfg.ADMIN_PASSWORD).toBe('prod-strong-pass-123');
  });

  it('accepts SNMP_COMMUNITY as an optional field (P2.14)', async () => {
    const withCommunity = (await loadConfig({ SNMP_COMMUNITY: 'public' })) as { SNMP_COMMUNITY?: string };
    expect(withCommunity.SNMP_COMMUNITY).toBe('public');

    // The previous case leaked 'public' into process.env — the schema must
    // treat a missing variable as undefined, so clear it explicitly.
    delete process.env.SNMP_COMMUNITY;
    const without = (await loadConfig({})) as { SNMP_COMMUNITY?: string };
    expect(without.SNMP_COMMUNITY).toBeUndefined();
  });
});
