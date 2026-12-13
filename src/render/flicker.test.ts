// Flicker functions: deterministic, bounded, and they look like a dying fluorescent tube (long on, stutter, off,
// buzz). The character checks are also run on PLANTED broken patterns, which must fail them.
import { describe, expect, it } from 'vitest';
import type { LightMode } from '../sim/types';
import { fixtureFlicker, flashlightFlicker, flickerSeed } from './flicker';

const HZ = 120;
const SECONDS = 600;

interface Character { onFrac: number; offFrac: number; buzzFrac: number; transitionsPerMin: number; longestOnS: number; longestOffS: number; n: number }

function characterize(f: (t: number) => number): Character {
  let on = 0, off = 0, buzz = 0, transitions = 0, runOn = 0, longestOn = 0, runOff = 0, longestOff = 0;
  let prevLit: boolean | null = null;
  const n = SECONDS * HZ;
  for (let i = 0; i < n; i++) {
    const v = f(i / HZ);
    const lit = v > 0.5;
    if (v >= 1) on++;
    else if (v <= 0) off++;
    else buzz++;
    if (prevLit !== null && lit !== prevLit) transitions++;
    prevLit = lit;
    runOn = v >= 1 ? runOn + 1 : 0;
    runOff = v <= 0 ? runOff + 1 : 0;
    longestOn = Math.max(longestOn, runOn);
    longestOff = Math.max(longestOff, runOff);
  }
  return { onFrac: on / n, offFrac: off / n, buzzFrac: buzz / n, transitionsPerMin: transitions / (SECONDS / 60), longestOnS: longestOn / HZ, longestOffS: longestOff / HZ, n };
}

/** The dying-fluorescent criterion: mostly on, with long steady stretches, real stutter, real darkness and buzz. */
function looksLikeDyingTube(c: Character): string[] {
  const bad: string[] = [];
  if (c.onFrac < 0.55 || c.onFrac > 0.95) bad.push(`onFrac ${c.onFrac.toFixed(3)} not in [0.55, 0.95]`);
  if (c.longestOnS < 4) bad.push(`longest steady run ${c.longestOnS.toFixed(2)} s < 4 s`);
  if (c.transitionsPerMin < 20) bad.push(`${c.transitionsPerMin.toFixed(1)} on/off transitions per minute < 20`);
  if (c.longestOffS < 0.25) bad.push(`longest dark run ${c.longestOffS.toFixed(2)} s < 0.25 s`);
  if (c.buzzFrac < 0.01) bad.push(`buzz fraction ${c.buzzFrac.toFixed(3)} < 0.01`);
  return bad;
}

const IDS = Array.from({ length: 20 }, (_, i) => `light:${i}`);

describe('fixtureFlicker', () => {
  it('is deterministic and bounded in every mode', () => {
    let checked = 0;
    for (const mode of ['on', 'off', 'flicker', 'dying'] as LightMode[]) {
      for (const id of IDS.slice(0, 5)) {
        const seed = flickerSeed(id);
        for (let i = 0; i < 2000; i++) {
          const t = i * 0.0137;
          const a = fixtureFlicker(seed, mode, t);
          expect(a).toBe(fixtureFlicker(seed, mode, t));
          expect(a).toBeGreaterThanOrEqual(0);
          expect(a).toBeLessThanOrEqual(1);
          checked++;
        }
      }
    }
    expect(checked).toBe(4 * 5 * 2000);
  });

  it("'on' is exactly 1 and 'off' exactly 0", () => {
    for (let i = 0; i < 1000; i++) {
      expect(fixtureFlicker(123, 'on', i * 0.31)).toBe(1);
      expect(fixtureFlicker(123, 'off', i * 0.31)).toBe(0);
    }
  });

  it("'flicker' looks like a dying fluorescent tube for every fixture (600 s at 120 Hz)", () => {
    const report: Record<string, Character> = {};
    for (const id of IDS) {
      const seed = flickerSeed(id);
      const c = characterize((t) => fixtureFlicker(seed, 'flicker', t));
      report[id] = c;
      expect(looksLikeDyingTube(c), `${id}: ${JSON.stringify(c)}`).toEqual([]);
    }
    const all = Object.values(report);
    const mean = (k: keyof Character): number => all.reduce((s, c) => s + c[k], 0) / all.length;
    console.log(`[flicker] ${all.length} fixtures x ${all[0].n} samples: onFrac ${mean('onFrac').toFixed(3)}, offFrac ${mean('offFrac').toFixed(3)}, buzzFrac ${mean('buzzFrac').toFixed(3)}, transitions/min ${mean('transitionsPerMin').toFixed(1)}, longest on ${mean('longestOnS').toFixed(1)} s`);
  });

  it("'dying' is mostly dark with attempts to start", () => {
    for (const id of IDS.slice(0, 8)) {
      const c = characterize((t) => fixtureFlicker(flickerSeed(id), 'dying', t));
      expect(c.onFrac).toBeLessThan(0.45);
      expect(c.offFrac).toBeGreaterThan(0.35);
      expect(c.transitionsPerMin).toBeGreaterThan(20);
    }
  });

  it('different fixtures do not flicker in sync', () => {
    const a = flickerSeed('light:1'), b = flickerSeed('light:2');
    let diff = 0;
    const n = 60 * HZ;
    for (let i = 0; i < n; i++) if (fixtureFlicker(a, 'flicker', i / HZ) !== fixtureFlicker(b, 'flicker', i / HZ)) diff++;
    expect(diff / n).toBeGreaterThan(0.1);
  });

  it('PLANTED: the dying-tube check rejects a steady light, a strobe and a dead tube', () => {
    expect(looksLikeDyingTube(characterize(() => 1)).length).toBeGreaterThan(0); // never stutters
    expect(looksLikeDyingTube(characterize((t) => (Math.floor(t * 10) % 2 ? 1 : 0))).length).toBeGreaterThan(0); // strobe, no long on
    expect(looksLikeDyingTube(characterize(() => 0)).length).toBeGreaterThan(0); // dead
  });
});

describe('flashlightFlicker', () => {
  it('is steady at f=0 and drops more as f rises', () => {
    const level = (f: number): number => {
      let s = 0;
      for (let i = 0; i < SECONDS * HZ; i++) s += flashlightFlicker(7, f, i / HZ);
      return s / (SECONDS * HZ);
    };
    expect(level(0)).toBe(1);
    const l3 = level(0.3), l6 = level(0.6), l1 = level(1);
    console.log(`[flashlight] mean level f=0.3 ${l3.toFixed(3)}, f=0.6 ${l6.toFixed(3)}, f=1 ${l1.toFixed(3)}`);
    expect(l3).toBeLessThan(1);
    expect(l6).toBeLessThan(l3);
    expect(l1).toBeLessThan(l6);
    expect(l1).toBeGreaterThan(0.3); // still usable: the beam never dies completely from flicker alone
  });
});
