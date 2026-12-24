import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The postgres and sqlite migration trees are maintained by hand (see
 * db/migrations.ts), so drift between them is the main risk when a new
 * migration is added. These guards fail the moment the two drivers expose
 * different migration sets, a down script goes missing, or the version
 * numbering develops a gap.
 */

const migrationsRoot = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));

function sqlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

const postgresUp = sqlFiles(join(migrationsRoot, 'postgres'));
const sqliteUp = sqlFiles(join(migrationsRoot, 'sqlite'));
const postgresDown = sqlFiles(join(migrationsRoot, 'postgres', 'down'));
const sqliteDown = sqlFiles(join(migrationsRoot, 'sqlite', 'down'));

describe('postgres/sqlite migration parity', () => {
  it('both drivers expose the same up migrations', () => {
    expect(sqliteUp).toEqual(postgresUp);
    expect(postgresUp.length).toBeGreaterThan(0);
  });

  it('both drivers expose the same down migrations', () => {
    expect(sqliteDown).toEqual(postgresDown);
  });

  it('every up migration has a down script on both drivers', () => {
    // rollbackLast() degrades to a marker-only rollback without a down script;
    // requiring parity keeps reversals an explicit, tested decision.
    expect(postgresDown).toEqual(postgresUp);
    expect(sqliteDown).toEqual(sqliteUp);
  });

  it('version numbers are sequential from 1 without gaps', () => {
    const versions = postgresUp.map((f) => {
      const m = /^(\d+)_/.exec(f);
      expect(m, `migration filename has no version prefix: ${f}`).not.toBeNull();
      return Number(m![1]);
    });
    expect(versions).toEqual(versions.map((_, i) => i + 1));
  });
});
