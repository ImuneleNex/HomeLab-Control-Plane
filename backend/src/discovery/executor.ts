import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { logger } from '../logger.js';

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
  run(cmd: string, args: string[]): Promise<CommandResult>;
}

export class SystemExecutor implements Executor {
  async run(cmd: string, args: string[]): Promise<CommandResult> {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        timeout: 5000,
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

export function isAvailable(cmd: string): Promise<boolean> {
  const exec = new SystemExecutor();
  return exec.run(platformPingCommand(), []).then(
    () => true,
    () => false,
  );
}

function platformPingCommand(): string {
  return process.platform === 'win32' ? 'ping' : 'ping';
}

export { logger };
