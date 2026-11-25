import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';

export interface DiskRecord {
  id: number;
  hostId: number;
  device: string;
  model: string;
  serial: string;
  sizeBytes: number;
  kind: string;
  status: string;
  smartOk: boolean | null;
  smart: Record<string, unknown>;
  updatedAt: string;
}

export interface FilesystemRecord {
  id: number;
  hostId: number;
  mountPoint: string;
  device: string;
  fsType: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  updatedAt: string;
}

export interface StorageSnapshot {
  disks: Array<{
    device: string;
    model?: string;
    serial?: string;
    sizeBytes?: number;
    kind?: string;
    status?: string;
    smartOk?: boolean | null;
    smart?: Record<string, unknown>;
  }>;
  filesystems: Array<{
    mountPoint: string;
    device: string;
    fsType?: string;
    totalBytes?: number;
    usedBytes?: number;
    freeBytes?: number;
  }>;
}

export class StorageService {
  constructor(private db: Db) {}

  /** Replace the storage snapshot for a host (agent-driven). */
  async replace(hostId: number, snapshot: StorageSnapshot): Promise<void> {
    const now = nowIso();
    await this.db.transaction(async (tx) => {
      await tx.execute('DELETE FROM storage_disks WHERE host_id = ?', [hostId]);
      await tx.execute('DELETE FROM storage_filesystems WHERE host_id = ?', [hostId]);
      // P3.1: multi-row INSERTs instead of one INSERT per disk / filesystem.
      for (const chunk of chunkArr(snapshot.disks, 200)) {
        const params: unknown[] = [];
        for (const d of chunk) {
          params.push(
            hostId,
            d.device,
            d.model ?? '',
            d.serial ?? '',
            d.sizeBytes ?? 0,
            d.kind ?? 'disk',
            d.status ?? 'unknown',
            d.smartOk === null ? null : d.smartOk ? 1 : 0,
            JSON.stringify(d.smart ?? {}),
            now,
          );
        }
        await tx.execute(
          `INSERT INTO storage_disks (host_id, device, model, serial, size_bytes, kind, status, smart_ok, smart_data, updated_at)
           VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
          params,
        );
      }
      for (const chunk of chunkArr(snapshot.filesystems, 200)) {
        const params: unknown[] = [];
        for (const f of chunk) {
          params.push(
            hostId,
            f.mountPoint,
            f.device,
            f.fsType ?? '',
            f.totalBytes ?? 0,
            f.usedBytes ?? 0,
            f.freeBytes ?? 0,
            now,
          );
        }
        await tx.execute(
          `INSERT INTO storage_filesystems (host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at)
           VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
          params,
        );
      }
    });
  }

  async disks(hostId: number): Promise<DiskRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, host_id, device, model, serial, size_bytes, kind, status, smart_ok, smart_data, updated_at FROM storage_disks WHERE host_id = ? ORDER BY device',
      [hostId],
    );
    return rows.map(mapDisk);
  }

  async filesystems(hostId: number): Promise<FilesystemRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at FROM storage_filesystems WHERE host_id = ? ORDER BY mount_point',
      [hostId],
    );
    return rows.map(mapFs);
  }

  /**
   * Filesystems for many hosts in one pass, grouped by host.
   *
   * P3.6: the alerts evaluator's storage rule previously fetched filesystems
   * per host (1 SELECT each, every 15s); this replaces that N+1 with one
   * chunked `IN (...)` SELECT.
   */
  async filesystemsForHosts(hostIds: readonly number[]): Promise<Map<number, FilesystemRecord[]>> {
    const byHost = new Map<number, FilesystemRecord[]>();
    for (const chunk of chunkArr(hostIds, 500)) {
      const rows = await this.db.query<Record<string, unknown>>(
        `SELECT id, host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at
         FROM storage_filesystems
         WHERE host_id IN (${chunk.map(() => '?').join(', ')})
         ORDER BY host_id, mount_point`,
        chunk,
      );
      for (const r of rows) {
        const fs = mapFs(r);
        const list = byHost.get(fs.hostId);
        if (list) list.push(fs);
        else byHost.set(fs.hostId, [fs]);
      }
    }
    return byHost;
  }

  async summary(): Promise<Array<{ hostId: number; totalBytes: number; usedBytes: number; disks: number; smartFailures: number }>> {
    // `smart_ok` lives on storage_disks, not on storage_filesystems — aggregate
    // both tables separately and merge per host (works for postgres + sqlite).
    const fsRows = await this.db.query<Record<string, unknown>>(
      `SELECT host_id,
              SUM(total_bytes) AS total_bytes,
              SUM(used_bytes) AS used_bytes
       FROM storage_filesystems
       GROUP BY host_id`,
    );
    const diskRows = await this.db.query<Record<string, unknown>>(
      `SELECT host_id,
              COUNT(*) AS disks,
              SUM(CASE WHEN smart_ok = 0 THEN 1 ELSE 0 END) AS smart_failures
       FROM storage_disks
       GROUP BY host_id`,
    );

    const byHost = new Map<number, { hostId: number; totalBytes: number; usedBytes: number; disks: number; smartFailures: number }>();
    const entry = (hostId: number) => {
      let e = byHost.get(hostId);
      if (!e) {
        e = { hostId, totalBytes: 0, usedBytes: 0, disks: 0, smartFailures: 0 };
        byHost.set(hostId, e);
      }
      return e;
    };

    for (const r of fsRows) {
      const e = entry(Number(r.host_id));
      e.totalBytes = Number(r.total_bytes ?? 0);
      e.usedBytes = Number(r.used_bytes ?? 0);
    }
    for (const r of diskRows) {
      const e = entry(Number(r.host_id));
      e.disks = Number(r.disks ?? 0);
      e.smartFailures = Number(r.smart_failures ?? 0);
    }
    return [...byHost.values()];
  }
}

function mapDisk(row: Record<string, unknown>): DiskRecord {
  return {
    id: Number(row.id),
    hostId: Number(row.host_id),
    device: String(row.device ?? ''),
    model: String(row.model ?? ''),
    serial: String(row.serial ?? ''),
    sizeBytes: Number(row.size_bytes ?? 0),
    kind: String(row.kind ?? 'disk'),
    status: String(row.status ?? 'unknown'),
    smartOk: row.smart_ok === null ? null : Boolean(row.smart_ok),
    smart: safeJson(String(row.smart_data ?? '')),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapFs(row: Record<string, unknown>): FilesystemRecord {
  return {
    id: Number(row.id),
    hostId: Number(row.host_id),
    mountPoint: String(row.mount_point ?? ''),
    device: String(row.device ?? ''),
    fsType: String(row.fs_type ?? ''),
    totalBytes: Number(row.total_bytes ?? 0),
    usedBytes: Number(row.used_bytes ?? 0),
    freeBytes: Number(row.free_bytes ?? 0),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
