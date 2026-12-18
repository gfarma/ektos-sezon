// The level layout is built on every client from the seed, so it must be bit-identical on every JS engine. Math.sin,
// cos, tan, atan, atan2, asin, acos, exp, log*, pow, hypot, cbrt and the ** operator are implementation-approximated in
// ECMAScript and measured different between Node 24 and Chromium 160 (sin, cos, atan2, exp, log: different bits for the
// same input; penthouse seed 99991 came out different). The layout code (generator.ts, catalog.ts) uses catalog.ts'
// dsin / dcos / dSinCos / datan / datan2 / dlog / dhypot instead (only + - * /, sqrt and bit reads). Comments are ignored.
import { readFileSync } from 'node:fs';

export const name = 'level: layout code uses engine-independent math only (no Math.sin/cos/atan2/log/pow/hypot/**)';
const FILES = ['src/level/generator.ts', 'src/level/catalog.ts'];
const BAD = /\bMath\.(sin|cos|tan|atan|atan2|asin|acos|sinh|cosh|tanh|asinh|acosh|atanh|exp|expm1|log|log1p|log2|log10|pow|hypot|cbrt)\s*\(|\*\*(?!\/)/;

/** Code of a line with // comments, block-comment lines and string literals blanked (good enough for this code base). */
function code(line, state) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    if (state.block) { if (line.startsWith('*/', i)) { state.block = false; i++; } continue; }
    if (line.startsWith('/*', i)) { state.block = true; i++; continue; }
    if (line.startsWith('//', i)) break;
    const q = line[i];
    if (q === "'" || q === '"' || q === '`') { const j = line.indexOf(q, i + 1); i = j < 0 ? line.length : j; out += ' '; continue; }
    out += q;
  }
  return out;
}

function check(sources) {
  const v = [];
  let checked = 0;
  for (const [file, text] of sources) {
    const state = { block: false };
    text.split(/\r?\n/).forEach((line, k) => {
      checked++;
      const c = code(line, state);
      if (BAD.test(c)) v.push(`${file}:${k + 1}: engine-dependent math in layout code: ${line.trim().slice(0, 120)}`);
    });
  }
  return { checked, violations: v };
}

export function run() { return check(FILES.map((f) => [f, readFileSync(f, 'utf8')])); }

/** Planted: a Math.sin in a pose computation, a ** square, a Math.hypot spacing test; a commented-out Math.cos and a
 *  string mentioning Math.atan2 must NOT be reported. */
export function selftest() {
  const planted = [
    'const fx = Math.sin(def.yaw) * 0.6;',
    'const dd = (c.x - x) ** 2;',
    'if (Math.hypot(a, b) < 1) return;',
    '// const old = Math.cos(yaw);',
    "const note = 'unlike Math.atan2';",
  ].join('\n');
  const r = check([['planted.ts', planted]]);
  const ok = r.violations.length === 3 && r.violations.every((x) => !/:4:|:5:/.test(x));
  return { checked: r.checked, violations: ok ? r.violations : [] };
}
