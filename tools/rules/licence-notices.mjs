// The published site carries the licence texts of the third-party code in it: public/THIRD_PARTY_NOTICES.txt must be
// what tools/notices.mjs builds now, every file under public/libs must be listed in it, every three.js add-on the game
// imports must be known to the generator, and the project's own LICENSE must exist. Owner: architect.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const name = 'licences: LICENSE present, third-party notices current, no unrecorded library or add-on';

export function check({ licence, notices, expected, libs, imports, addons }) {
  const violations = [];
  let checked = 2;
  if (!licence) violations.push('LICENSE is missing');
  if (notices === null) violations.push('public/THIRD_PARTY_NOTICES.txt is missing: run node tools/notices.mjs');
  else if (notices.replace(/\r\n/g, '\n') !== expected) violations.push('public/THIRD_PARTY_NOTICES.txt is out of date: run node tools/notices.mjs');
  for (const f of libs) { checked++; if (!(notices ?? '').includes(`${f}  sha256 `)) violations.push(`${f}: not recorded in the notices`); }
  for (const m of imports) { checked++; if (!(m in addons)) violations.push(`three add-on ${m} is not listed in tools/notices.mjs ADDONS (check its licence)`); }
  return { checked, violations };
}

function walk(d, out = []) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|mjs|js)$/.test(p)) out.push(p);
  }
  return out;
}

export async function run() {
  const tool = await import(pathToFileURL(join(process.cwd(), 'tools/notices.mjs')).href);
  const imports = new Set();
  for (const f of walk('src')) for (const m of readFileSync(f, 'utf8').matchAll(/['"]three\/(?:examples\/jsm|addons)\/([^'"]+)['"]/g)) imports.add(m[1]);
  return check({
    licence: existsSync('LICENSE') ? readFileSync('LICENSE', 'utf8').trim() : '',
    notices: existsSync(tool.OUT) ? readFileSync(tool.OUT, 'utf8') : null,
    expected: tool.build(),
    libs: tool.publicLibFiles(),
    imports: [...imports].sort(),
    addons: tool.ADDONS,
  });
}

export function selftest() {
  const ok = { licence: 'x', notices: 'public/libs/a.js  sha256 1\n', expected: 'public/libs/a.js  sha256 1\n', libs: ['public/libs/a.js'], imports: ['loaders/A.js'], addons: { 'loaders/A.js': 'a' } };
  const plants = [{ licence: '' }, { notices: null }, { notices: 'public/libs/a.js  sha256 2\n' }, { libs: ['public/libs/new.wasm'] }, { imports: ['libs/new.module.js'] }];
  const violations = [];
  if (check(ok).violations.length) return { checked: 1, violations: [] };
  for (const p of plants) {
    const r = check({ ...ok, ...p });
    if (r.violations.length === 0) return { checked: plants.length, violations: [] };
    violations.push(r.violations[0]);
  }
  return { checked: plants.length, violations };
}
