// No Greek characters in .ts files: all player-facing text goes through t() and src/config/strings/*.el.json.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'no Greek text in .ts files';
const GREEK = /[\u0370-\u03FF\u1F00-\u1FFF]/;

function walk(d, out = []) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

export function check(files, read = (p) => readFileSync(p, 'utf8')) {
  const violations = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => { if (GREEK.test(line)) violations.push(`${f}:${i + 1}: ${line.trim().slice(0, 80)}`); });
  }
  return { checked: files.length, violations };
}

export function run() { return check(walk('src')); }
export function selftest() { return check(['planted.ts'], () => "const s = 'Καλησπέρα';"); }
