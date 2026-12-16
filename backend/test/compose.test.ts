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
    expect(JSON.stringify(doc.networks?.['homelab'])).toContain('172.30.0.0/24');
  });

  it('defines postgres, backend, frontend and docker-socket-proxy services', () => {
    const doc = YAML.parse(raw) as { services: Record<string, unknown> };
    for (const svc of ['postgres', 'backend', 'frontend', 'docker-socket-proxy']) {
      expect(doc.services[svc]).toBeDefined();
    }
  });

  it('wires backend to postgres and the filtered docker socket proxy', () => {
    const doc = YAML.parse(raw) as {
      services: Record<string, {
        image?: string;
        build?: unknown;
        environment?: Record<string, unknown>;
        volumes?: unknown[];
        group_add?: unknown;
        depends_on?: unknown;
        ports?: unknown[];
        expose?: unknown[];
        networks?: Record<string, unknown>;
      }>;
      networks?: Record<string, { internal?: boolean }>;
    };
    const backend = doc.services['backend']!;
    const proxy = doc.services['docker-socket-proxy']!;
    expect(backend.build).toBeTruthy();
    expect(String(backend.environment?.['DATABASE_URL'])).toContain('postgres:5432/homelab');
    expect(String(backend.environment?.['TRUSTED_PROXY'])).toContain('172.30.0.12/32');
    // The backend must never mount the Docker socket or join the docker group:
    // it reaches the daemon only through the whitelisted proxy sidecar.
    expect(JSON.stringify(backend.volumes ?? [])).not.toContain('docker.sock');
    expect(backend.group_add).toBeUndefined();
    expect(String(backend.environment?.['DOCKER_SOCKET_PATH'])).toBe('http://docker-socket-proxy:2375');
    expect(backend.networks?.['docker-sock']).toBeDefined();
    expect(backend.networks?.['homelab']).toBeDefined();
    expect(backend.depends_on).toBeDefined();
    // The API must not be published directly on the host — only nginx is.
    expect(backend.ports).toBeUndefined();
    expect(backend.expose).toContain('8080');

    // Only the proxy mounts the host socket, on an internal network shared
    // with the backend alone (no host ports, not on the frontend network).
    expect(JSON.stringify(proxy.volumes ?? [])).toContain('/var/run/docker.sock:/var/run/docker.sock:ro');
    expect(proxy.ports).toBeUndefined();
    expect(proxy.networks?.['docker-sock']).toBeDefined();
    expect(proxy.networks?.['homelab']).toBeUndefined();
    expect(doc.networks?.['docker-sock']?.internal).toBe(true);
    expect(doc.services['frontend']!.networks?.['docker-sock']).toBeUndefined();

    expect(String(proxy.image)).toContain('docker-socket-proxy');
    for (const granted of ['CONTAINERS', 'IMAGES', 'NETWORKS', 'VOLUMES', 'INFO', 'PING', 'VERSION', 'POST']) {
      expect(String(proxy.environment?.[granted])).toBe('1');
    }
    for (const denied of ['AUTH', 'BUILD', 'COMMIT', 'EXEC', 'SECRETS', 'SWARM', 'SYSTEM', 'TASKS']) {
      expect(String(proxy.environment?.[denied])).toBe('0');
    }
  });

  it('requires secret environment variables at startup', () => {
    const raw = readFileSync(composePath, 'utf8');
    expect(raw).toContain('POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?');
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
