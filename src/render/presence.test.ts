import { describe, expect, it } from 'vitest';
import RCFG from './render.json';
import { LampPresence } from './presence';

const C = RCFG.presence;

describe('lamps near the thing', () => {
  it('far lamps are untouched; the closer, the lower, never out', () => {
    const p = new LampPresence();
    expect(p.target(Infinity)).toBe(1);
    expect(p.target(C.radiusM)).toBe(1);
    expect(p.target(C.fullM)).toBeCloseTo(C.low);
    expect(p.target(0)).toBeCloseTo(C.low);
    expect(C.low).toBeGreaterThan(0);
  });

  it('a body appearing beside a lamp dims it gradually: no step faster than ratePerS, no ripple of 10% or more', () => {
    const p = new LampPresence();
    const dt = 1 / 60;
    let prev = 1;
    for (let i = 0; i < 240; i++) {
      const v = p.step(5, 0, dt, i * dt);
      expect(Math.abs(v - prev)).toBeLessThanOrEqual(C.ratePerS * dt + 0.01);
      prev = v;
    }
    expect(prev).toBeLessThan(C.low + 0.02);
    expect(C.wobbleDepth).toBeLessThan(0.1);
  });
});
