import { describe, expect, it } from 'vitest';
import { PingProbe, parseScanOutput } from '../../src/discovery/ping.js';
import type { CommandResult, Executor } from '../../src/discovery/executor.js';

/**
 * SCAN_BINARY sidecar mode: the optional homelab-scan accelerator and its
 * fallback guarantees (any sidecar failure degrades to the per-host system
 * ping sweep; every requested IP always gets a result entry).
 */

interface FakeCall {
  cmd: string;
  args: string[];
  timeoutMs?: number;
}

function fakeExecutor(
  handler: (cmd: string, args: string[]) => CommandResult,
): Executor & { calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(cmd: string, args: string[], timeoutMs?: number): Promise<CommandResult> {
      calls.push({ cmd, args, timeoutMs });
      return handler(cmd, args);
    },
  };
}

const SIDECAR_JSON = JSON.stringify({
  results: [
    { ip: '10.0.0.1', reachable: true, latencyMs: 0.42 },
    { ip: '10.0.0.2', reachable: false, latencyMs: null },
  ],
  summary: { scanned: 2, reachable: 1, durationMs: 12 },
});

const PING_OK: CommandResult = {
  stdout: 'Reply from 10.0.0.1: bytes=32 time=1ms TTL=64\n',
  stderr: '',
  code: 0,
};

const isPingCmd = (cmd: string) => cmd === 'ping' || cmd === '/sbin/ping';

describe('parseScanOutput', () => {
  it('parses valid sidecar JSON into an ip → result map', () => {
    const map = parseScanOutput(SIDECAR_JSON);
    expect(map.get('10.0.0.1')).toEqual({ reachable: true, latencyMs: 0.42 });
    expect(map.get('10.0.0.2')).toEqual({ reachable: false, latencyMs: null });
  });

  it('throws on garbage or a missing results array', () => {
    expect(() => parseScanOutput('not json')).toThrow();
    expect(() => parseScanOutput('{"summary":{}}')).toThrow(/results/);
  });

  it('skips malformed rows and non-finite latencies', () => {
    const map = parseScanOutput(
      JSON.stringify({
        results: [
          { ip: '10.0.0.1', reachable: true, latencyMs: 'x' },
          { reachable: true },
          null,
        ],
      }),
    );
    expect(map.size).toBe(1);
    expect(map.get('10.0.0.1')).toEqual({ reachable: true, latencyMs: null });
  });
});

describe('PingProbe sidecar mode (SCAN_BINARY)', () => {
  it('sweeps via the sidecar in ONE call and maps results', async () => {
    const ex = fakeExecutor(() => ({ stdout: SIDECAR_JSON, stderr: '', code: 0 }));
    const probe = new PingProbe(ex, 'homelab-scan');
    const res = await probe.sweep(['10.0.0.1', '10.0.0.2', '10.0.0.3'], {
      timeoutMs: 400,
      concurrency: 50,
    });
    expect(res.get('10.0.0.1')).toEqual({ reachable: true, latencyMs: 0.42 });
    expect(res.get('10.0.0.2')).toEqual({ reachable: false, latencyMs: null });
    // A host the sidecar omitted still gets an entry (unreachable), matching
    // the system-ping loop's guarantee.
    expect(res.get('10.0.0.3')).toEqual({ reachable: false, latencyMs: null });
    expect(ex.calls).toHaveLength(1);
    const call = ex.calls[0]!;
    expect(call.cmd).toBe('homelab-scan');
    expect(call.args).toEqual([
      '--ips', '10.0.0.1,10.0.0.2,10.0.0.3',
      '--timeout-ms', '400',
      '--concurrency', '50',
      '--json',
    ]);
    expect(call.timeoutMs).toBeGreaterThan(0);
  });

  it('falls back to per-host system ping when the sidecar exits non-zero', async () => {
    const ex = fakeExecutor((cmd) =>
      cmd === 'homelab-scan' ? { stdout: '', stderr: 'boom', code: 2 } : PING_OK,
    );
    const probe = new PingProbe(ex, 'homelab-scan');
    const res = await probe.sweep(['10.0.0.1'], { timeoutMs: 400, concurrency: 10 });
    expect(res.get('10.0.0.1')?.reachable).toBe(true);
    expect(ex.calls[0]?.cmd).toBe('homelab-scan');
    expect(ex.calls.length).toBeGreaterThan(1);
    expect(ex.calls.slice(1).every((c) => isPingCmd(c.cmd))).toBe(true);
  });

  it('falls back when the sidecar output is malformed', async () => {
    const ex = fakeExecutor((cmd) =>
      cmd === 'homelab-scan' ? { stdout: '<html>oops</html>', stderr: '', code: 0 } : PING_OK,
    );
    const probe = new PingProbe(ex, 'homelab-scan');
    const res = await probe.sweep(['10.0.0.1'], { timeoutMs: 400, concurrency: 10 });
    expect(res.get('10.0.0.1')?.reachable).toBe(true);
    expect(ex.calls.slice(1).every((c) => isPingCmd(c.cmd))).toBe(true);
  });

  it('without a binary, sweeps with system ping only (unchanged behaviour)', async () => {
    const ex = fakeExecutor(() => PING_OK);
    const probe = new PingProbe(ex);
    const res = await probe.sweep(['10.0.0.1', '10.0.0.2'], { timeoutMs: 400, concurrency: 2 });
    expect(res.size).toBe(2);
    expect(ex.calls.every((c) => isPingCmd(c.cmd))).toBe(true);
  });
});
