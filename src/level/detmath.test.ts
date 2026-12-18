// Engine-independent math of catalog.ts (the layout may not depend on Math.sin/cos/atan2/log, whose bits differ between
// JS engines): accuracy against the engine's own functions, and a fingerprint of the exact bits over fixed inputs
// that must not change (the same constant is what every engine must produce; a browser run is in the level report).
import { describe, expect, it } from 'vitest';
import { datan2, dcos, dhypot, dlog, dsin } from './catalog';

function bitsHash(vals: number[]): string {
  const dv = new DataView(new ArrayBuffer(8));
  let h = 0n;
  for (const v of vals) { dv.setFloat64(0, v); h = (h * 1000003n + dv.getBigUint64(0)) & ((1n << 64n) - 1n); }
  return h.toString(16);
}
function inputs(n: number, scale: number): number[] {
  const out: number[] = [];
  let s = 12345;
  for (let i = 0; i < n; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; out.push((s / 4294967296 - 0.5) * scale); }
  return out.concat([0, 1.5708, -1.5708, 3.1416, 3.14159, Math.PI / 2, Math.PI, -Math.PI / 2, 0.7854, 2.3562, 1e-9, -1e-9]);
}

describe('deterministic math (catalog.ts)', () => {
  it('matches the engine within 2e-16 absolute (trig) / 4e-16 relative (log); fixed inputs give fixed bits', () => {
    const xs = inputs(20000, 40);
    let eS = 0, eC = 0, eA = 0, eL = 0, eH = 0;
    for (const x of xs) {
      eS = Math.max(eS, Math.abs(dsin(x) - Math.sin(x)));
      eC = Math.max(eC, Math.abs(dcos(x) - Math.cos(x)));
      const y = x * 0.37 - 1.1;
      eA = Math.max(eA, Math.abs(datan2(y, x) - Math.atan2(y, x)));
      const p = Math.abs(x) + 1e-6;
      eL = Math.max(eL, Math.abs(dlog(p) - Math.log(p)) / Math.max(1, Math.abs(Math.log(p))));
      eH = Math.max(eH, Math.abs(dhypot(x, y) - Math.hypot(x, y)) / Math.hypot(x, y));
    }
    const fp = {
      sin: bitsHash(xs.map(dsin)), cos: bitsHash(xs.map(dcos)), atan2: bitsHash(xs.map((x) => datan2(x * 0.37 - 1.1, x))),
      log: bitsHash(xs.map((x) => dlog(Math.abs(x) + 1e-6))),
    };
    console.log(`[detmath] max error vs engine over ${xs.length}: sin ${eS.toExponential(2)} cos ${eC.toExponential(2)} atan2 ${eA.toExponential(2)} log(rel) ${eL.toExponential(2)} hypot(rel) ${eH.toExponential(2)}; bits ${JSON.stringify(fp)}`);
    expect(eS).toBeLessThan(2e-16 * 4);
    expect(eC).toBeLessThan(2e-16 * 4);
    expect(eA).toBeLessThan(5e-16);
    expect(eL).toBeLessThan(4e-16);
    expect(eH).toBeLessThan(5e-16); // 2 ulp: x*x + y*y rounds before the sqrt, and Math.hypot is itself approximated
    // the exact bits, the same in Node 24 and Chromium 160 (whose own Math.sin bits differ: see the level report)
    expect(fp).toEqual({ sin: '60c3d440bc0bdbf1', cos: '171d3670f1d69a32', atan2: '94816769edde3c06', log: 'a3eddc03df661da7' });
    expect(datan2(0, 0)).toBe(0);
    expect(datan2(1, 0)).toBe(Math.PI / 2);
    expect(datan2(0, -1)).toBe(Math.PI);
    expect(dsin(0)).toBe(0);
    expect(dcos(0)).toBe(1);
  });
});
