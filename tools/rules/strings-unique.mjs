// Every strings key is defined once across src/config/strings/*.el.json, and every t('literal') key exists.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'strings: unique keys, every t() literal defined';

function walk(d, out = []) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

export function check(tables, sources) {
  const violations = [];
  const seen = new Map();
  let checked = 0;
  for (const [file, obj] of tables) {
    for (const k of Object.keys(obj)) {
      if (k.startsWith('_')) continue;
      checked++;
      if (seen.has(k)) violations.push(`duplicate key ${k} in ${file} and ${seen.get(k)}`);
      else seen.set(k, file);
    }
  }
  for (const [file, text] of sources) {
    for (const m of text.matchAll(/\bt\(\s*'([a-z0-9_.]+)'/g)) {
      checked++;
      if (!seen.has(m[1])) violations.push(`${file}: t('${m[1]}') has no string`);
    }
  }
  return { checked, violations };
}

export function run() {
  const dir = 'src/config/strings';
  const tables = readdirSync(dir).filter((f) => f.endsWith('.el.json')).map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))]);
  const sources = walk('src').map((p) => [p, readFileSync(p, 'utf8')]);
  return check(tables, sources);
}
export function selftest() {
  return check([['a.el.json', { 'x.y': 'α' }], ['b.el.json', { 'x.y': 'β' }]], [['planted.ts', "t('no.such.key')"]]);
}
