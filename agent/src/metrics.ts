import os from 'node:os';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Hard timeouts for the external collectors. `smartctl` is well known to hang
 * on dying disks / USB-SAT bridges — without a timeout one stuck call would
 * freeze collectMetrics() forever, and the agent would silently stop
 * reporting while the process stays alive (the worst failure mode). A timed
 * out call rejects and is handled by the existing per-collector catch blocks
 * (empty filesystems / a warning for the affected disk).
 */
const EXEC_TIMEOUT_MS = {
  df: 10_000,
  smartScan: 15_000,
  smartDevice: 30_000,
} as const;

export interface MetricSample {
  name: string;
  value: number;
  unit?: string;
  labels?: Record<string, string>;
}

export interface DiskInfo {
  device: string;
  model?: string;
  serial?: string;
  sizeBytes?: number;
  kind?: string;
  status?: string;
  smartOk?: boolean | null;
  smart?: Record<string, unknown>;
}

export interface FilesystemInfo {
  mountPoint: string;
  device: string;
  fsType?: string;
  totalBytes?: number;
  usedBytes?: number;
  freeBytes?: number;
}

export interface StorageSnapshot {
  disks: DiskInfo[];
  filesystems: FilesystemInfo[];
}

export interface CollectedMetrics {
  samples: MetricSample[];
  storage: StorageSnapshot;
  warnings: string[];
}

/**
 * Counter state for rate computations (CPU, network). Kept in memory; resets
 * are handled by taking the first reading as the baseline.
 */
export class CounterTracker {
  private prev = new Map<string, number>();

  /** Returns the delta since the last call, or `null` on the first call. */
  delta(key: string, value: number): number | null {
    const prev = this.prev.get(key);
    this.prev.set(key, value);
    return prev === undefined ? null : value - prev;
  }
}

/** CPU times from `os.cpus()` — deltas give usage since the last tick. */
interface CpuTimes {
  idle: number;
  total: number;
}

function readCpuTimes(): CpuTimes {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

/** Network byte counters from /proc/net/dev (Linux). Empty on other platforms. */
function readNetCounters(): { rx: number; tx: number } | null {
  if (process.platform !== 'linux') return null;
  try {
    const text = readFileSync('/proc/net/dev', 'utf8');
    let rx = 0;
    let tx = 0;
    for (const line of text.split('\n').slice(2)) {
      const m = /^\s*[^:]+:\s+(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/.exec(line);
      if (m) {
        rx += Number(m[1]);
        tx += Number(m[2]);
      }
    }
    return { rx, tx };
  } catch {
    return null;
  }
}

/** Linux CPU temperatures from /sys/class/thermal. Empty elsewhere. */
function readTemps(): Array<{ sensor: string; celsius: number }> {
  if (process.platform !== 'linux') return [];
  const base = '/sys/class/thermal';
  if (!existsSync(base)) return [];
  const out: Array<{ sensor: string; celsius: number }> = [];
  for (const zone of readdirSync(base).filter((d) => d.startsWith('thermal_zone'))) {
    try {
      const type = readFileSync(`${base}/${zone}/type`, 'utf8').trim();
      const raw = Number(readFileSync(`${base}/${zone}/temp`, 'utf8').trim());
      if (Number.isFinite(raw) && raw !== 0) {
        out.push({ sensor: type || zone, celsius: raw / 1000 });
      }
    } catch {
      // individual zones may be unreadable; skip
    }
  }
  return out;
}

/** Filesystems via `df -B1 -P` (POSIX). Returns [] on Windows or failure. */
async function readFilesystems(): Promise<FilesystemInfo[]> {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await execFileAsync('df', ['-B1', '-P'], { timeout: EXEC_TIMEOUT_MS.df });
    const out: FilesystemInfo[] = [];
    for (const line of stdout.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const device = parts[0]!;
      const totalBytes = Number(parts[1]);
      const usedBytes = Number(parts[2]);
      const freeBytes = Number(parts[3]);
      const mountPoint = parts[5]!;
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) continue;
      out.push({
        mountPoint,
        device,
        totalBytes,
        usedBytes,
        freeBytes,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Optional smartctl collection. Returns [] when unavailable or disabled. */
async function readDisks(smartctlEnabled: boolean, smartctlPath: string): Promise<{ disks: DiskInfo[]; warnings: string[] }> {
  if (!smartctlEnabled) return { disks: [], warnings: [] };
  try {
    const { stdout } = await execFileAsync(smartctlPath, ['--scan'], { timeout: EXEC_TIMEOUT_MS.smartScan });
    const devices: string[] = [];
    for (const line of stdout.split('\n')) {
      const m = /^(\/dev\/\S+)\s/.exec(line.trim());
      if (m) devices.push(m[1]!);
    }
    const disks: DiskInfo[] = [];
    const warnings: string[] = [];
    for (const dev of devices.slice(0, 16)) {
      try {
        const { stdout: json } = await execFileAsync(smartctlPath, ['--json', '--all', dev], {
          timeout: EXEC_TIMEOUT_MS.smartDevice,
        });
        const data = JSON.parse(json) as Record<string, unknown>;
        const smartOk = typeof data.smart_status === 'object' && data.smart_status !== null
          ? (data.smart_status as { passed?: unknown }).passed === true
          : null;
        disks.push({
          device: dev,
          model: typeof data.model_name === 'string' ? data.model_name : undefined,
          serial: typeof data.serial_number === 'string' ? data.serial_number : undefined,
          sizeBytes: typeof data.user_capacity === 'object' && data.user_capacity !== null
            ? Number((data.user_capacity as { bytes?: unknown }).bytes ?? NaN)
            : undefined,
          kind: typeof data.device === 'object' && data.device !== null
            ? String((data.device as { type?: unknown }).type ?? undefined)
            : undefined,
          status: typeof data.smart_status === 'object' && data.smart_status !== null
            ? String((data.smart_status as { string?: unknown }).string ?? '')
            : undefined,
          smartOk,
          smart: {
            temperature: typeof data.temperature === 'object' && data.temperature !== null
              ? (data.temperature as { current?: unknown }).current
              : undefined,
            powerOnHours: typeof data.power_on_time === 'object' && data.power_on_time !== null
              ? (data.power_on_time as { hours?: unknown }).hours
              : undefined,
          },
        });
      } catch {
        warnings.push(`smartctl failed for ${dev}`);
      }
    }
    return { disks, warnings };
  } catch {
    return { disks: [], warnings: ['smartctl not available on this host'] };
  }
}

/**
 * Collect a full metrics snapshot. Pure-ish: uses the tracker for rates.
 */
export async function collectMetrics(
  tracker: CounterTracker,
  cfg: { smartctlEnabled: boolean; smartctlPath: string },
): Promise<CollectedMetrics> {
  const samples: MetricSample[] = [];
  const warnings: string[] = [];

  // CPU usage %
  const cpu = readCpuTimes();
  const idleDelta = tracker.delta('cpu:idle', cpu.idle);
  const totalDelta = tracker.delta('cpu:total', cpu.total);
  if (idleDelta !== null && totalDelta !== null && totalDelta > 0) {
    const usage = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
    samples.push({ name: 'cpu.usage_percent', value: usage, unit: '%' });
  }

  // Memory
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  if (memTotal > 0) {
    const used = memTotal - memFree;
    samples.push({ name: 'mem.total_bytes', value: memTotal, unit: 'bytes' });
    samples.push({ name: 'mem.available_bytes', value: memFree, unit: 'bytes' });
    samples.push({ name: 'mem.used_bytes', value: used, unit: 'bytes' });
    samples.push({ name: 'mem.usage_percent', value: (used / memTotal) * 100, unit: '%' });
  }

  // Load average (1m)
  const load1 = os.loadavg()[0];
  if (Number.isFinite(load1)) samples.push({ name: 'load.avg_1m', value: load1, unit: 'load' });

  // Uptime
  const uptime = os.uptime();
  if (uptime > 0) samples.push({ name: 'uptime.seconds', value: uptime, unit: 's' });

  // Network rates (Linux)
  const net = readNetCounters();
  if (net) {
    const rxDelta = tracker.delta('net:rx', net.rx);
    const txDelta = tracker.delta('net:tx', net.tx);
    const dtMs = tracker.delta('net:time', Date.now());
    if (rxDelta !== null && dtMs !== null && dtMs > 0) {
      samples.push({ name: 'net.rx_bytes_per_sec', value: Math.max(0, rxDelta) / (dtMs / 1000), unit: 'B/s' });
    }
    if (txDelta !== null && dtMs !== null && dtMs > 0) {
      samples.push({ name: 'net.tx_bytes_per_sec', value: Math.max(0, txDelta) / (dtMs / 1000), unit: 'B/s' });
    }
  }

  // Temperatures (Linux)
  const temps = readTemps();
  for (const t of temps) {
    samples.push({ name: 'temp.celsius', value: t.celsius, unit: '°C', labels: { sensor: t.sensor } });
  }

  // Filesystems + disks
  const filesystems = await readFilesystems();
  for (const fs of filesystems) {
    if (fs.totalBytes && fs.totalBytes > 0) {
      const used = fs.usedBytes ?? Math.max(0, fs.totalBytes - (fs.freeBytes ?? 0));
      const pct = (used / fs.totalBytes) * 100;
      samples.push({ name: 'disk.total_bytes', value: fs.totalBytes, unit: 'bytes', labels: { mount: fs.mountPoint } });
      samples.push({ name: 'disk.used_bytes', value: used, unit: 'bytes', labels: { mount: fs.mountPoint } });
      samples.push({ name: 'disk.free_bytes', value: fs.freeBytes ?? Math.max(0, fs.totalBytes - used), unit: 'bytes', labels: { mount: fs.mountPoint } });
      samples.push({ name: 'disk.usage_percent', value: pct, unit: '%', labels: { mount: fs.mountPoint } });
    }
  }

  const { disks, warnings: diskWarnings } = await readDisks(cfg.smartctlEnabled, cfg.smartctlPath);
  warnings.push(...diskWarnings);

  return {
    samples,
    storage: { disks, filesystems },
    warnings,
  };
}
