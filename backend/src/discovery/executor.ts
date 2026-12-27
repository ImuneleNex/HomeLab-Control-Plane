import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Thin wrapper around child_process so discovery code is testable:
 * tests inject a fake Executor instead of spawning real binaries.
 */
export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface Executor {
  /** Run a command; `timeoutMs` overrides the default 5 s per-command cap. */
  run(cmd: string, args: string[], timeoutMs?: number): Promise<CommandResult>;
}

export class SystemExecutor implements Executor {
  async run(cmd: string, args: string[], timeoutMs?: number): Promise<CommandResult> {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        timeout: timeoutMs ?? 5000,
        windowsHide: true,
      });
      return { stdout, stderr, code: 0 };
    } catch (err) {
      const e = err as Error & { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? '',
        code: typeof e.code === 'number' ? e.code : null,
      };
    }
  }
}

/**
 * P2.20: real capability probe. Runs `cmd` with no arguments and treats any
 * numeric exit code as "available" — the binary existed and spawned (a bare
 * `ping` prints usage and exits non-zero, which still proves availability).
 * Only a failed spawn (ENOENT / not executable) yields `code: null`, i.e. the
 * binary is missing. This replaces the old no-op `isAvailable` that ignored
 * its argument, always ran `ping` and never returned a truthful answer.
 */
export async function isAvailable(cmd: string): Promise<boolean> {
  const exec = new SystemExecutor();
  const res = await exec.run(cmd, []);
  return res.code !== null;
}

/**
 * Platform-correct ping binary. Windows ships `ping.exe` on PATH, Linux
 * `/bin/ping` (or `ping`) on PATH, but macOS keeps `/sbin/ping` outside the
 * default PATH of non-root shells — the previous implementation returned
 * `'ping'` for every platform, so the macOS capability probe would fail.
 */
export function platformPingCommand(): string {
  return process.platform === 'darwin' ? '/sbin/ping' : 'ping';
}
