// Shader program keys are unique per patch (owner: render).
// three.js keys a program on the material parameters PLUS material.customProgramCacheKey(). Two materials that patch
// their shaders differently (onBeforeCompile) but return the same key get ONE program: whichever compiled first.
// The second material silently draws with the other's shader (measured risk in wave 2: the level's water and
// render/water.ts both used 'es-water-1').
// Scans every .ts under src/ (tests excluded) for key literals: `customProgramCacheKey = () => 'key'` (also with a
// ternary of literals) and `const NAME_CACHE_KEY = 'key'`. A key literal defined in more than one place fails.
// Copying another material's function (`a.customProgramCacheKey = b.customProgramCacheKey`) is not a definition.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, sep } from 'node:path';

export const name = 'render: every customProgramCacheKey literal is defined once (no two shader patches share a program)';

const ASSIGN = /customProgramCacheKey\s*=\s*\(\s*\)\s*=>\s*([^;\n]+)/g;
const CONST_KEY = /\bconst\s+[A-Z0-9_]*CACHE_KEY\s*=\s*(['"`])([^'"`]+)\1/g;
const LITERAL = /(['"`])([^'"`]+)\1/g;

function walk(d, out = []) {
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** Every key literal defined in one file: [{ key, at }]. */
export function keysOf(norm, text) {
  const out = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '');
    for (const m of line.matchAll(ASSIGN)) for (const l of m[1].matchAll(LITERAL)) out.push({ key: l[2], at: `${norm}:${i + 1}` });
    for (const m of line.matchAll(CONST_KEY)) out.push({ key: m[2], at: `${norm}:${i + 1}` });
  });
  return out;
}

export function check(files, read = (p) => readFileSync(p, 'utf8')) {
  const where = new Map();
  let n = 0;
  for (const f of files) {
    const norm = f.split(sep).join('/');
    for (const k of keysOf(norm, read(f))) {
      n++;
      const list = where.get(k.key) ?? [];
      list.push(k.at);
      where.set(k.key, list);
    }
  }
  const violations = [];
  for (const [key, at] of [...where.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (at.length > 1) violations.push(`program key '${key}' defined ${at.length} times: ${at.join(', ')} (one program for different shaders)`);
  }
  return { checked: n, violations };
}

export function run() { return check(walk('src')); }

export function selftest() {
  const files = {
    'src/level/a.ts': "m.customProgramCacheKey = () => 'es-water-1';\nconst x = 1;",
    'src/render/b.ts': "mat.customProgramCacheKey = () => 'es-water-1';",
    'src/render/c.ts': "const AO_CACHE_KEY = 'es-ao';\nmat.customProgramCacheKey = () => (on ? AO_CACHE_KEY : 'es-std');",
    'src/render/d.ts': "const STD_CACHE_KEY = 'es-std';",
    // look-alikes that must NOT count: a copied function, a comment
    'src/level/e.ts': "c.customProgramCacheKey = src.customProgramCacheKey;\n// m.customProgramCacheKey = () => 'es-ao';",
  };
  const r = check(Object.keys(files), (p) => files[p]);
  const want = ["program key 'es-std'", "program key 'es-water-1'"];
  const got = r.violations.map((v) => v.split(' defined')[0]);
  if (r.checked !== 5 || JSON.stringify(got) !== JSON.stringify(want)) {
    console.log(`  render-program-keys selftest: checked ${r.checked} (want 5), violations ${JSON.stringify(got)} (want ${JSON.stringify(want)})`);
    return { checked: r.checked, violations: [] };
  }
  return r;
}
