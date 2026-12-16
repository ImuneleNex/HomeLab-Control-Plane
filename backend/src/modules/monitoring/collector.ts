import type { MetricSample } from './metrics.service.js';
import { safeFetch } from '../../security/ssrf.js';
import { logger } from '../../logger.js';

export interface ParsedSeries {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/**
 * Minimal Prometheus text exposition format parser (subset: counters/gauges).
 * Handles comments, labels and quoted label values.
 */
export function parsePrometheusText(text: string): ParsedSeries[] {
  const series: ParsedSeries[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // metric_name{labels} value [timestamp]
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?[\d.eE]+)(?:\s+\d+)?$/.exec(line);
    if (!m) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) continue;
    const labels: Record<string, string> = {};
    if (m[2]) {
      const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
      for (const lm of m[2].matchAll(labelRe)) {
        labels[lm[1]!] = lm[2]!.replace(/\\(.)/g, '$1');
      }
    }
    series.push({ name: m[1]!, labels, value });
  }
  return series;
}

const MAX_SCRAPE_BYTES = 5_000_000;

/** Fetch and parse a node_exporter endpoint. */
export async function scrapeNodeExporter(url: string, timeoutMs = 5000): Promise<ParsedSeries[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // safeFetch validates the target, pins DNS to the validated addresses and
    // does not follow redirects (redirect-based SSRF bypass).
    const res = await safeFetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`scrape returned HTTP ${res.status}`);
    // Enforce the size limit while reading, not after buffering the whole
    // body: a malicious/huge target could otherwise exhaust memory first.
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_SCRAPE_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new Error('scrape response too large');
    }
    let text: string;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_SCRAPE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('scrape response too large');
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_SCRAPE_BYTES) {
        throw new Error('scrape response too large');
      }
    }
    const series = parsePrometheusText(text);
    // An HTTP 200 with an empty body or an HTML error page (proxy, captive
    // portal, load-balancer splash) parses to zero series. Ingesting that
    // would overwrite the in-memory counter baselines with zeros, and the
    // NEXT successful scrape would compute deltas against zero — a huge fake
    // spike for every rate metric. Treat it as a scrape failure so the
    // baselines stay untouched.
    if (series.length === 0) throw new Error('scrape response contained no parsable metrics');
    return series;
  } finally {
    clearTimeout(timer);
  }
}

/** Map node_exporter series to our normalized metric samples. */
export function mapNodeExporterSamples(series: ParsedSeries[], prevCounters: Record<string, number>, nowMs: number): MetricSample[] {
  const samples: MetricSample[] = [];
  const prev = prevCounters;

  // CPU: rate of node_cpu_seconds_total{mode="idle"} between scrapes
  const idleTotal = sumBy(series, (s) => s.name === 'node_cpu_seconds_total' && s.labels['mode'] === 'idle');
  const idleKey = 'cpu:idle';
  const prevIdle = prev[idleKey] ?? idleTotal;
  const sysTotal = sumBy(series, (s) => s.name.startsWith('node_cpu_seconds_total'));
  const prevSys = prev['cpu:total'] ?? sysTotal;
  const cpuDelta = sysTotal - prevSys;
  const idleDelta = idleTotal - prevIdle;
  prev[idleKey] = idleTotal;
  prev['cpu:total'] = sysTotal;
  if (cpuDelta > 0) {
    const usage = Math.max(0, Math.min(100, (1 - idleDelta / cpuDelta) * 100));
    samples.push({ name: 'cpu.usage_percent', value: usage, unit: '%' });
  }

  // Memory
  const memTotal = find(series, 'node_memory_MemTotal_bytes') ?? 0;
  const memAvail = find(series, 'node_memory_MemAvailable_bytes');
  if (memTotal > 0) {
    const avail = memAvail ?? memTotal;
    samples.push({ name: 'mem.total_bytes', value: memTotal, unit: 'bytes' });
    samples.push({ name: 'mem.available_bytes', value: avail, unit: 'bytes' });
    samples.push({ name: 'mem.usage_percent', value: (1 - avail / memTotal) * 100, unit: '%' });
    samples.push({ name: 'mem.used_bytes', value: memTotal - avail, unit: 'bytes' });
  }

  // Filesystems (per mountpoint)
  for (const size of series.filter((s) => s.name === 'node_filesystem_size_bytes')) {
    const mount = size.labels['mountpoint'] ?? '';
    if (!mount) continue;
    const avail = findWith(series, 'node_filesystem_avail_bytes', size.labels) ?? 0;
    const used = Math.max(0, size.value - avail);
    const pct = size.value > 0 ? (used / size.value) * 100 : 0;
    samples.push({ name: 'disk.total_bytes', value: size.value, unit: 'bytes', labels: { mount } });
    samples.push({ name: 'disk.used_bytes', value: used, unit: 'bytes', labels: { mount } });
    samples.push({ name: 'disk.free_bytes', value: avail, unit: 'bytes', labels: { mount } });
    samples.push({ name: 'disk.usage_percent', value: pct, unit: '%', labels: { mount } });
  }

  // Network throughput: counter deltas → bytes/s
  const netRxKey = 'net:rx';
  const netTxKey = 'net:tx';
  const netRx = sumBy(series, (s) => s.name === 'node_network_receive_bytes_total');
  const netTx = sumBy(series, (s) => s.name === 'node_network_transmit_bytes_total');
  const dt = nowMs - (prev['net:time'] ?? nowMs);
  const dtSec = dt > 0 ? dt / 1000 : 1;
  const prevRx = prev[netRxKey] ?? netRx;
  const prevTx = prev[netTxKey] ?? netTx;
  if (netRx >= prevRx && dtSec > 0) {
    samples.push({ name: 'net.rx_bytes_per_sec', value: (netRx - prevRx) / dtSec, unit: 'B/s' });
  }
  if (netTx >= prevTx && dtSec > 0) {
    samples.push({ name: 'net.tx_bytes_per_sec', value: (netTx - prevTx) / dtSec, unit: 'B/s' });
  }
  prev[netRxKey] = netRx;
  prev[netTxKey] = netTx;
  prev['net:time'] = nowMs;

  // Load average
  const load1 = find(series, 'node_load1');
  if (load1 !== undefined) samples.push({ name: 'load.avg_1m', value: load1, unit: 'load' });

  // Uptime
  const boot = find(series, 'node_boot_time_seconds');
  if (boot !== undefined) samples.push({ name: 'uptime.seconds', value: Math.max(0, nowMs / 1000 - boot), unit: 's' });

  // Temperatures
  for (const t of series.filter((s) => s.name === 'node_hwmon_temp_celsius')) {
    samples.push({ name: 'temp.celsius', value: t.value, unit: '°C', labels: { sensor: t.labels['name'] ?? t.labels['label'] ?? 'hwmon' } });
  }

  return samples;
}

function sumBy(series: ParsedSeries[], pred: (s: ParsedSeries) => boolean): number {
  return series.filter(pred).reduce((acc, s) => acc + s.value, 0);
}

function find(series: ParsedSeries[], name: string): number | undefined {
  const s = series.find((x) => x.name === name);
  return s ? s.value : undefined;
}

function findWith(series: ParsedSeries[], name: string, labels: Record<string, string>): number | undefined {
  const s = series.find(
    (x) => x.name === name && Object.entries(labels).every(([k, v]) => x.labels[k] === v),
  );
  return s ? s.value : undefined;
}

/** Aggregated host overview for the dashboard. */
export function buildOverview(samples: MetricSample[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const pick = (name: string) => samples.find((s) => s.name === name)?.value;
  out['cpu'] = pick('cpu.usage_percent') ?? null;
  out['memUsagePercent'] = pick('mem.usage_percent') ?? null;
  out['memUsedBytes'] = pick('mem.used_bytes') ?? null;
  out['memTotalBytes'] = pick('mem.total_bytes') ?? null;
  out['netRx'] = pick('net.rx_bytes_per_sec') ?? null;
  out['netTx'] = pick('net.tx_bytes_per_sec') ?? null;
  out['load1'] = pick('load.avg_1m') ?? null;
  out['uptimeSeconds'] = pick('uptime.seconds') ?? null;

  const disks: Record<string, number> = {};
  for (const s of samples.filter((x) => x.name === 'disk.usage_percent')) {
    disks[String(s.labels?.mount ?? '')] = s.value;
  }
  out['disks'] = disks;
  const temps: Record<string, number> = {};
  for (const s of samples.filter((x) => x.name === 'temp.celsius')) {
    temps[String(s.labels?.sensor ?? '')] = s.value;
  }
  out['temps'] = temps;
  return out;
}

export { logger };
