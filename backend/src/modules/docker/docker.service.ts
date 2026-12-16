import Docker from 'dockerode';
import { normalize } from 'node:path';
import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { decryptSecret, encryptSecret } from '../../security/encryption.js';
import { isBlockedTarget } from '../../security/ssrf.js';
import type { EventsService } from '../events/events.service.js';
import { logger } from '../../logger.js';

export type DockerProtocol = 'tcp' | 'tls' | 'socket';

export interface DockerHostRecord {
  id: number;
  name: string;
  description: string;
  host: string;
  port: number;
  protocol: DockerProtocol;
  /** Verify the TLS certificate chain (P1.5); defaults to true. */
  tlsRejectUnauthorized: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DockerHostInput {
  name: string;
  description?: string;
  host: string;
  port?: number;
  protocol?: DockerProtocol;
  tlsCa?: string;
  tlsCert?: string;
  tlsKey?: string;
  tlsRejectUnauthorized?: boolean;
  enabled?: boolean;
}

export class DockerHostService {
  constructor(
    private db: Db,
    private events: EventsService,
  ) {}

  async list(): Promise<DockerHostRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, name, description, host, port, protocol, tls_reject_unauthorized, enabled, created_at, updated_at FROM docker_hosts ORDER BY name',
    );
    return rows.map(mapHost);
  }

  async get(id: number): Promise<(DockerHostRecord & { tlsCa: string; tlsCert: string; tlsKey: string }) | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, description, host, port, protocol, tls_reject_unauthorized, tls_ca, tls_cert, tls_key, enabled, created_at, updated_at FROM docker_hosts WHERE id = ?',
      [id],
    );
    if (!row) return undefined;
    return {
      ...mapHost(row),
      tlsCa: decryptField(String(row.tls_ca ?? '')),
      tlsCert: decryptField(String(row.tls_cert ?? '')),
      tlsKey: decryptField(String(row.tls_key ?? '')),
    };
  }

  /**
   * Secret-free single-host fetch. TLS material is write-only by design
   * (`list()` never returns it); every route response must go through this
   * shape too — returning `get()` from create/update leaked the decrypted
   * tlsKey/tlsCa/tlsCert to the client.
   */
  async getPublic(id: number): Promise<DockerHostRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, description, host, port, protocol, tls_reject_unauthorized, enabled, created_at, updated_at FROM docker_hosts WHERE id = ?',
      [id],
    );
    return row ? mapHost(row) : undefined;
  }

  async create(input: DockerHostInput, byUserId?: number): Promise<DockerHostRecord> {
    validateHostInput(input);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO docker_hosts
         (name, description, host, port, protocol, tls_ca, tls_cert, tls_key,
          tls_reject_unauthorized, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name,
        input.description ?? '',
        input.host,
        input.port ?? 2375,
        input.protocol ?? 'tcp',
        encryptSecret(input.tlsCa ?? ''),
        encryptSecret(input.tlsCert ?? ''),
        encryptSecret(input.tlsKey ?? ''),
        input.tlsRejectUnauthorized === false ? 0 : 1,
        input.enabled === false ? 0 : 1,
        byUserId ?? null,
        now,
        now,
      ],
    );
    const id = Number(rows[0]?.id);
    await this.events.emit({
      type: 'docker.host.added',
      severity: 'info',
      sourceType: 'docker_host',
      sourceId: id,
      message: `Добавлен Docker-хост ${input.name}`,
    });
    // Secret-free record: TLS material is write-only (see getPublic).
    return (await this.getPublic(id))!;
  }

  async update(id: number, patch: Partial<DockerHostInput>): Promise<DockerHostRecord | undefined> {
    const existing = await this.get(id);
    if (!existing) return undefined;
    const merged = { ...existing, ...patch } as DockerHostInput;
    validateHostInput(merged);
    const now = nowIso();
    await this.db.execute(
      `UPDATE docker_hosts SET
         name = ?, description = ?, host = ?, port = ?, protocol = ?,
         tls_ca = ?, tls_cert = ?, tls_key = ?, tls_reject_unauthorized = ?,
         enabled = ?, updated_at = ?
       WHERE id = ?`,
      [
        merged.name,
        merged.description ?? '',
        merged.host,
        merged.port,
        merged.protocol,
        encryptSecret(patch.tlsCa ?? existing.tlsCa),
        encryptSecret(patch.tlsCert ?? existing.tlsCert),
        encryptSecret(patch.tlsKey ?? existing.tlsKey),
        merged.tlsRejectUnauthorized === false ? 0 : 1,
        merged.enabled === false ? 0 : 1,
        now,
        id,
      ],
    );
    // Secret-free record: TLS material is write-only (see getPublic).
    return (await this.getPublic(id))!;
  }

  async remove(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM docker_hosts WHERE id = ?', [id]);
    if (result.changes > 0) {
      await this.events.emit({
        type: 'docker.host.removed',
        severity: 'info',
        sourceType: 'docker_host',
        sourceId: id,
        message: 'Docker-хост удалён',
      });
    }
    return result.changes > 0;
  }

  /** Create a dockerode client for a host. */
  async clientFor(id: number): Promise<Docker> {
    const host = await this.get(id);
    if (!host) throw Object.assign(new Error('docker host not found'), { statusCode: 404 });
    if (!host.enabled) throw Object.assign(new Error('docker host is disabled'), { statusCode: 409 });
    return buildDockerClient(host);
  }

  /** Test connectivity (GET /_ping equivalent). */
  async testConnection(id: number): Promise<{ ok: boolean; version?: string; error?: string }> {
    try {
      const docker = await this.clientFor(id);
      const info = await docker.version();
      return { ok: true, version: `${info.Version} (api ${info.ApiVersion ?? '?'})` };
    } catch (err) {
      logger.warn({ id, err: (err as Error).message }, 'docker connection test failed');
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Local engine (from compose deployment). Accepts a unix socket path or an
   *  http(s)/tcp URL (e.g. the docker-socket-proxy sidecar). */
  static localClient(socketPathOrUrl: string): Docker {
    if (/^(?:https?|tcp):\/\//i.test(socketPathOrUrl)) {
      const url = new URL(socketPathOrUrl.replace(/^tcp:/i, 'http:'));
      const tls = url.protocol === 'https:';
      return new Docker({
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port || (tls ? 443 : 2375)),
        protocol: tls ? 'https' : 'http',
      });
    }
    return new Docker({ socketPath: socketPathOrUrl });
  }
}

export function buildDockerClient(host: DockerHostRecord & { tlsCa: string; tlsCert: string; tlsKey: string }): Docker {
  if (host.protocol === 'socket') {
    return new Docker({ socketPath: host.host });
  }
  const r = isBlockedTarget(host.host);
  if (r.blocked) {
    throw Object.assign(new Error(`blocked docker target: ${r.reason}`), { statusCode: 400 });
  }
  const hasTls = host.protocol === 'tls';
  return new Docker({
    host: host.host,
    port: host.port,
    protocol: hasTls ? 'https' : 'http',
    ...(hasTls
      ? {
          ca: host.tlsCa || undefined,
          cert: host.tlsCert || undefined,
          key: host.tlsKey || undefined,
          // P1.5: verify the certificate chain unless the host explicitly
          // opted out (self-signed certs are common in homelabs).
          rejectUnauthorized: host.tlsRejectUnauthorized,
        }
      : {}),
  });
}

function validateHostInput(input: DockerHostInput): void {
  if (!input.name?.trim()) throw Object.assign(new Error('name is required'), { statusCode: 400 });
  if (!input.host?.trim()) throw Object.assign(new Error('host is required'), { statusCode: 400 });
  if (input.protocol === 'socket' && !isValidSocketPath(input.host)) {
    throw Object.assign(new Error('invalid socket path'), { statusCode: 400 });
  }
  if (input.protocol !== 'socket') {
    const r = isBlockedTarget(input.host);
    if (r.blocked) throw Object.assign(new Error(`blocked target: ${r.reason}`), { statusCode: 400 });
  }
}

/**
 * Socket paths must be absolute and must not contain `..` segments after
 * normalization (P1.5) — otherwise a crafted path could read/write arbitrary
 * files via the docker socket. Accepts unix sockets (`/var/run/docker.sock`),
 * windows named pipes (`\\.\pipe\docker_engine`) and drive-letter paths.
 */
function isValidSocketPath(p: string): boolean {
  if (!p || !/^[a-zA-Z0-9_./\\-]+$/.test(p)) return false;
  if (!/^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(p)) return false;
  const normalized = normalize(p).replace(/\\/g, '/');
  return !normalized.split('/').includes('..');
}

function decryptField(enc: string): string {
  if (!enc) return '';
  try {
    return decryptSecret(enc);
  } catch {
    return '';
  }
}

function mapHost(row: Record<string, unknown>): DockerHostRecord {
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    host: String(row.host),
    port: Number(row.port),
    protocol: (row.protocol as DockerProtocol) ?? 'tcp',
    tlsRejectUnauthorized: row.tls_reject_unauthorized !== undefined ? Boolean(row.tls_reject_unauthorized) : true,
    enabled: Boolean(row.enabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export { nowIso };
