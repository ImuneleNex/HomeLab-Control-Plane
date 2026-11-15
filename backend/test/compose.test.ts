import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import YAML from 'yaml';

const here = fileURLToPath(new URL('.', import.meta.url));
const composePath = join(here, '../../docker-compose.yml');

describe('docker-compose.yml', () => {
  const raw = readFileSync(composePath, 'utf8');

  it('parses as valid YAML', () => {
    const doc = YAML.parse(raw) as {
      services: Record<string, unknown>;
      volumes?: Record<string, unknown>;
      networks?: Record<string, unknown>;
    };
    expect(doc.services).toBeDefined();
    expect(doc.volumes?.['pgdata']).toBeDefined();
    expect(doc.networks?.['homelab']).toBeDefined();
  });

  it('defines postgres, backend and frontend services', () => {
    const doc = YAML.parse(raw) as { services: Record<string, unknown> };
    for (const svc of ['postgres', 'backend', 'frontend']) {
      expect(doc.services[svc]).toBeDefined();
    }
  });

  it('wires backend to postgres and the docker socket', () => {
    const doc = YAML.parse(raw) as {
      services: Record<string, { image?: string; build?: unknown; environment?: Record<string, unknown>; volumes?: unknown[]; depends_on?: unknown; ports?: unknown[] }>;
    };
    const backend = doc.services['backend']!;
    expect(backend.build).toBeTruthy();
    expect(String(backend.environment?.['DATABASE_URL'])).toContain('postgres:5432/homelab');
    expect(JSON.stringify(backend.volumes)).toContain('docker.sock');
    expect(backend.depends_on).toBeDefined();
    expect(Array.isArray(backend.ports)).toBe(true);
  });

  it('requires secret environment variables at startup', () => {
    const raw = readFileSync(composePath, 'utf8');
    expect(raw).toContain('JWT_SECRET: ${JWT_SECRET:?');
    expect(raw).toContain('ENCRYPTION_KEY: ${ENCRYPTION_KEY:?');
    expect(raw).toContain('ADMIN_PASSWORD: ${ADMIN_PASSWORD:?');
  });

  it('frontend builds from source and serves on port 80', () => {
    const doc = YAML.parse(raw) as {
      services: Record<string, { build?: unknown; ports?: string[] }>;
    };
    const frontend = doc.services['frontend']!;
    expect(frontend.build).toBeTruthy();
    expect(frontend.ports).toContain('${FRONTEND_PORT:-3000}:80');
  });
});
