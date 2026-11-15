import { describe, expect, it } from 'vitest';
import { parsePrometheusText, mapNodeExporterSamples, buildOverview } from '../../src/modules/monitoring/collector.js';

const SAMPLE = `# HELP node_memory_MemTotal_bytes Memory information field.
# TYPE node_memory_MemTotal_bytes gauge
node_memory_MemTotal_bytes 16777216000
node_memory_MemAvailable_bytes 8388608000
node_cpu_seconds_total{cpu="0",mode="idle"} 1000
node_cpu_seconds_total{cpu="0",mode="user"} 200
node_cpu_seconds_total{cpu="1",mode="idle"} 900
node_cpu_seconds_total{cpu="1",mode="user"} 300
node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 53687091200
node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 10737418240
node_network_receive_bytes_total{device="eth0"} 5000
node_network_transmit_bytes_total{device="eth0"} 3000
node_load1 0.5
node_boot_time_seconds 1700000000
node_hwmon_temp_celsius{name="coretemp",label="core0"} 52.0
`;

/** Second scrape 15s later: counters incremented so rate/delta metrics appear. */
const SAMPLE2 = `# HELP node_memory_MemTotal_bytes Memory information field.
node_memory_MemTotal_bytes 16777216000
node_memory_MemAvailable_bytes 8388608000
node_cpu_seconds_total{cpu="0",mode="idle"} 1040
node_cpu_seconds_total{cpu="0",mode="user"} 220
node_cpu_seconds_total{cpu="1",mode="idle"} 940
node_cpu_seconds_total{cpu="1",mode="user"} 320
node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 53687091200
node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 10737418240
node_network_receive_bytes_total{device="eth0"} 6500
node_network_transmit_bytes_total{device="eth0"} 3800
node_load1 0.5
node_boot_time_seconds 1700000000
node_hwmon_temp_celsius{name="coretemp",label="core0"} 52.0
`;

describe('Prometheus text parser', () => {
  it('parses gauges and counters with labels', () => {
    const series = parsePrometheusText(SAMPLE);
    expect(series.length).toBeGreaterThan(0);
    const mem = series.find((s) => s.name === 'node_memory_MemTotal_bytes');
    expect(mem?.value).toBe(16777216000);
    const fs = series.find((s) => s.name === 'node_filesystem_size_bytes');
    expect(fs?.labels['mountpoint']).toBe('/');
  });

  it('skips comments and garbage', () => {
    const series = parsePrometheusText('# comment\ninvalid line\nnode_load1 1.5');
    expect(series).toHaveLength(1);
    expect(series[0]!.name).toBe('node_load1');
  });

  it('maps samples to normalized metrics (two scrapes for deltas)', () => {
    const prev = {} as Record<string, number>;
    const now = Date.now();

    // First scrape: baseline — CPU/net deltas are not available yet.
    const first = mapNodeExporterSamples(parsePrometheusText(SAMPLE), prev, now);
    expect(first.find((s) => s.name === 'cpu.usage_percent')).toBeUndefined();
    expect(prev['cpu:idle']).toBe(1900);

    // Second scrape: deltas produce cpu% and network rates.
    const samples = mapNodeExporterSamples(parsePrometheusText(SAMPLE2), prev, now + 15000);

    const memUsage = samples.find((s) => s.name === 'mem.usage_percent');
    expect(memUsage?.value).toBeCloseTo(50, 5);

    // idle 1900 → 1980, total 2400 → 2520 → usage = (1 - 80/120) * 100
    const cpu = samples.find((s) => s.name === 'cpu.usage_percent');
    expect(cpu?.value).toBeCloseTo((1 - 80 / 120) * 100, 4);

    const disk = samples.find((s) => s.name === 'disk.usage_percent');
    expect(disk?.value).toBeCloseTo(80, 5); // (size-avail)/size

    // net rx 5000 → 6500 over 15s = 100 B/s
    const netRx = samples.find((s) => s.name === 'net.rx_bytes_per_sec');
    expect(netRx?.value).toBeCloseTo((6500 - 5000) / 15, 4);
    const netTx = samples.find((s) => s.name === 'net.tx_bytes_per_sec');
    expect(netTx?.value).toBeCloseTo((3800 - 3000) / 15, 4);

    const temp = samples.find((s) => s.name === 'temp.celsius');
    expect(temp?.value).toBe(52);
  });

  it('builds an overview object', () => {
    const prev = {} as Record<string, number>;
    const now = Date.now();
    mapNodeExporterSamples(parsePrometheusText(SAMPLE), prev, now);
    const samples = mapNodeExporterSamples(parsePrometheusText(SAMPLE2), prev, now + 15000);
    const overview = buildOverview(samples);
    expect(overview['cpu']).toBeGreaterThan(0);
    expect(overview['memUsagePercent']).toBe(50);
    expect((overview['disks'] as Record<string, number>)['/']).toBe(80);
    expect((overview['temps'] as Record<string, number>)['coretemp']).toBe(52);
    expect((overview['netRx'] as number)).toBeCloseTo(100, 4);
  });
});
