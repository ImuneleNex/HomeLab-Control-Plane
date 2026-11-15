import { readFileSync } from 'node:fs';
const s = readFileSync('backend/src/discovery/oui.ts', 'utf8');
const re = /'([0-9a-f]{6})':/g;
const seen = new Map();
let m;
while ((m = re.exec(s))) {
  const k = m[1];
  seen.set(k, (seen.get(k) ?? 0) + 1);
}
const dups = [...seen.entries()].filter(([, c]) => c > 1);
if (dups.length === 0) {
  console.log('no duplicates');
} else {
  for (const [k, c] of dups) console.log(`DUPLICATE ${k} x${c}`);
}
