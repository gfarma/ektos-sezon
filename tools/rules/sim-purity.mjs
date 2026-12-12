// sim/ and the pure level files must not use Math.random, DOM, or import render/client/ui/audio code.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'sim/level purity (no Math.random, DOM, render imports)';
const PURE_LEVEL = ['layout.ts', 'generator.ts', 'collision.ts', 'navgrid.ts', 'catalog.ts', 'api.ts'];
const BAD = [
  [/Math\.random\s*\(/, 'Math.random'],
  [/\b(document|window|localStorage|sessionStorage)\s*\.|\brequestAnimationFrame\s*\(/, 'DOM global'],
  [/from\s+['"][./]*(client|render|ui|audio)\//, 'imports client/render/ui/audio'],
  [/from\s+['"]postprocessing['"]/, 'imports postprocessing'],
];

function walk(d, out = []) {
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

export function check(files, read = (p) => readFileSync(p, 'utf8')) {
  const violations = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      if (line.trim().startsWith('//')) return;
      for (const [re, what] of BAD) if (re.test(line)) violations.push(`${f}:${i + 1}: ${what}`);
    });
  }
  return { checked: files.length, violations };
}

export function run() {
  const files = [...walk('src/sim'), ...PURE_LEVEL.map((f) => join('src/level', f)).filter(existsSync)];
  return check(files);
}
export function selftest() { return check(['src/sim/planted.ts'], () => 'const x = Math.random();'); }
