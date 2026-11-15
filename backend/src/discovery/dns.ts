import { promises as dns } from 'node:dns';
import { logger } from '../logger.js';

/** Reverse DNS lookup using the system resolver. Never fails hard. */
export async function reverseLookup(ip: string): Promise<string> {
  try {
    const names = await dns.reverse(ip);
    const name = names.find((n) => n.length > 0 && !n.endsWith('.')) ?? names[0];
    return name ?? '';
  } catch {
    return '';
  }
}

/** Batch reverse lookups with limited concurrency. */
export async function reverseLookupMany(
  ips: string[],
  concurrency = 20,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, ips.length || 1) }, async () => {
    while (idx < ips.length) {
      const ip = ips[idx++]!;
      try {
        const name = await reverseLookup(ip);
        if (name) results.set(ip, name);
      } catch (err) {
        logger.debug({ ip, err: (err as Error).message }, 'reverse dns failed');
      }
    }
  });
  await Promise.all(workers);
  return results;
}
