/**
 * Split an array into fixed-size chunks.
 *
 * P3.1: the batch-write hot paths (devices/metrics/storage/topology) build one
 * multi-row statement per chunk so every statement stays well below the
 * driver's parameter limit (SQLite ~32k vars, PostgreSQL 65k).
 */
export function chunkArr<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size <= 0) throw new Error('chunk size must be a positive integer');
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
