// Flicker functions: deterministic, bounded, PHOTOSENSITIVE-SAFE (DECISIONS 18, WCAG 2.3.1 general flash threshold:
// at most 3 flashes in any second, never from light to black, smooth 30-60 ms ramps), and they still look like a dying
// fluorescent tube (long on, troubled stretches, dim outs, blinks). Every check is also run on a PLANTED pattern that
// must fail it (the wave-3 square-wave flicker among them). Personality changes (a fixture's mode, a flashlight's
// flicker amount) are latched on the grid: switched at any time, even adversarially fast, they stay under the limit
// and never cut (the unlatched switch, PLANTED, fails both).
import { beforeEach, describe, expect, it } from 'vitest';
import type { LightMode } from '../sim/types';
import {
  FLICKER_GRID, FlickerLatch, fixtureDark, fixtureFlicker, fixtureLatch, fixturePattern, flashlightFlicker, flickerPattern,
  flickerSeed, resetFlickerLatches, slotBlinkS, slotEventAt, slotOf, type FlickerCfg,
} from './flicker';
import RCFG from './render.json';

const HZ = 120;
const SECONDS = 600;
const IDS = Array.from({ length: 24 }, (_, i) => `light:${i}`);
const FL = RCFG.lights.flicker;

/**
 * WCAG 2.3.1 general flash count on a relative-luminance series (0..1) sampled at `hz`: a transition is a change
 * between successive extremes of >= 0.1 where the darker side is below 0.8; a flash is a pair of opposing transitions.
 * Returns the most flashes inside any 1 s window (transitions / 2). The same algorithm the in-game probe uses. The
 * peak and the trough are tracked separately: with one shared extreme a slow ramp (each step < 0.1) dragged the
 * extreme along and was never counted (the wave-3 analyser had that blind spot).
 */
export function maxFlashesPerSecond(arr: ArrayLike<number>, hz: number): number {
  const ev: number[] = [];
  let dir = 0, hi = arr[0], lo = arr[0];
  for (let i = 1; i < arr.length; i++) {
    const v = arr[i];
    if (dir >= 0) { // tracking a peak (or undecided)
      if (v > hi) hi = v;
      else if (hi - v >= 0.1 && v < 0.8) { ev.push(i); dir = -1; lo = v; continue; }
    }
    if (dir <= 0) { // tracking a trough (or undecided)
      if (v < lo) lo = v;
      else if (v - lo >= 0.1 && lo < 0.8) { ev.push(i); dir = 1; hi = v; }
    }
  }
  let best = 0;
  for (let i = 0, j = 0; i < ev.length; i++) {
    while (j < ev.length && ev[j] - ev[i] < hz) j++;
    best = Math.max(best, j - i);
  }
  return best / 2;
}

function series(f: (t: number) => number, seconds: number, hz: number, t0 = 0): Float64Array {
  const out = new Float64Array(Math.round(seconds * hz));
  for (let i = 0; i < out.length; i++) out[i] = f(t0 + i / hz);
  return out;
}

interface Character { onFrac: number; dimFrac: number; minLevel: number; transitionsPerMin: number; longestOnS: number; longestDimS: number }

function characterize(f: (t: number) => number, low: number): Character {
  let on = 0, dim = 0, transitions = 0, runOn = 0, longestOn = 0, runDim = 0, longestDim = 0, minLevel = 1;
  let prevLit: boolean | null = null;
  const n = SECONDS * HZ;
  for (let i = 0; i < n; i++) {
    const v = f(i / HZ);
    minLevel = Math.min(minLevel, v);
    const lit = v > (1 + low) / 2;
    if (v >= 0.999) on++;
    if (v <= low + 0.02) dim++;
    if (prevLit !== null && lit !== prevLit) transitions++;
    prevLit = lit;
    runOn = v >= 0.999 ? runOn + 1 : 0;
    runDim = v <= low + 0.02 ? runDim + 1 : 0;
    longestOn = Math.max(longestOn, runOn);
    longestDim = Math.max(longestDim, runDim);
  }
  return { onFrac: on / n, dimFrac: dim / n, minLevel, transitionsPerMin: transitions / (SECONDS / 60), longestOnS: longestOn / HZ, longestDimS: longestDim / HZ };
}

/** A failing tube that reads as one: mostly on, long steady stretches, real troubled moments that go dim (never black). */
function looksLikeFailingTube(c: Character, low: number): string[] {
  const bad: string[] = [];
  if (c.onFrac < 0.5 || c.onFrac > 0.95) bad.push(`onFrac ${c.onFrac.toFixed(3)} not in [0.5, 0.95]`);
  if (c.longestOnS < 4) bad.push(`longest steady run ${c.longestOnS.toFixed(2)} s < 4 s`);
  if (c.transitionsPerMin < 12) bad.push(`${c.transitionsPerMin.toFixed(1)} lit/dim transitions per minute < 12`);
  if (c.longestDimS < 0.3) bad.push(`longest dim run ${c.longestDimS.toFixed(2)} s < 0.3 s`);
  if (c.minLevel < low * 0.9) bad.push(`goes to ${c.minLevel.toFixed(3)}: under the dim level ${low} (toward black)`);
  return bad;
}

describe('the shared flicker grid', () => {
  it('keeps every slot\'s changes inside the slot and three blinking slots out of any one second (config bound)', () => {
    const g = FLICKER_GRID;
    expect(g.rampS).toBeGreaterThanOrEqual(0.03);
    expect(g.rampS).toBeLessThanOrEqual(0.06);
    expect(g.jitterS + g.blinkS[1] + g.rampS).toBeLessThan(g.slotS);
    expect(2 * g.slotS - g.jitterS + g.blinkS[0]).toBeGreaterThan(1);
    expect(g.blinkS[0]).toBeGreaterThan(g.rampS); // a blink reaches its depth before it turns back
    for (let k = -50; k < 5000; k++) {
      const s = slotEventAt(k), w = slotBlinkS(k);
      expect(s).toBeGreaterThanOrEqual(k * g.slotS);
      expect(s + w + g.rampS).toBeLessThan((k + 1) * g.slotS);
    }
  });
});

describe('fixturePattern (a fixture that keeps its mode)', () => {
  it('is deterministic and bounded in every mode; flicker and dying never go black', () => {
    let checked = 0;
    for (const mode of ['on', 'off', 'flicker', 'dying'] as LightMode[]) {
      const low = mode === 'flicker' ? FL.flicker.low : mode === 'dying' ? FL.dying.low : null;
      for (const id of IDS.slice(0, 5)) {
        const seed = flickerSeed(id);
        for (let i = 0; i < 4000; i++) {
          const t = i * 0.0137;
          const a = fixturePattern(seed, mode, t);
          expect(a).toBe(fixturePattern(seed, mode, t));
          expect(a).toBeLessThanOrEqual(1);
          if (low !== null) expect(a).toBeGreaterThanOrEqual(low * (1 - Math.max(FL.flicker.humDepth, FL.dying.humDepth)) - 1e-9);
          else expect(a).toBeGreaterThanOrEqual(0);
          checked++;
        }
      }
    }
    expect(checked).toBe(4 * 5 * 4000);
    expect(FL.flicker.low).toBeGreaterThan(0.1);
    expect(FL.dying.low).toBeGreaterThan(0.05);
  });

  it("'on' is exactly 1 and 'off' exactly 0", () => {
    for (let i = 0; i < 1000; i++) {
      expect(fixturePattern(123, 'on', i * 0.31)).toBe(1);
      expect(fixturePattern(123, 'off', i * 0.31)).toBe(0);
    }
  });

  it('WCAG: at most 3 (by design 2.5) flashes in any second, per fixture, 600 s at 240 Hz, worst case luminance = level', () => {
    const worst: Record<string, number> = { flicker: 0, dying: 0 };
    for (const mode of ['flicker', 'dying'] as const) {
      for (const id of IDS) {
        const seed = flickerSeed(id);
        const f = maxFlashesPerSecond(series((t) => fixturePattern(seed, mode, t), SECONDS, 240), 240);
        worst[mode] = Math.max(worst[mode], f);
      }
    }
    console.log(`[flicker] worst flashes in any 1 s over ${IDS.length} fixtures x ${SECONDS} s: flicker ${worst.flicker}, dying ${worst.dying}`);
    expect(worst.flicker).toBeLessThanOrEqual(2.5);
    expect(worst.dying).toBeLessThanOrEqual(2.5);
    expect(worst.flicker).toBeGreaterThan(0); // exercised: it does flicker
  });

  it('WCAG: every tube in view together (12 fixtures, both modes, + the scare flashlight) stays under the limit: one grid', () => {
    // Each source adds 0.07 x its level to the region (a single source's dip, <= 0.07, is no flash by itself; it takes
    // two at once): independent clocks would interleave their changes; on the shared grid they coincide.
    const seeds = IDS.slice(0, 12).map(flickerSeed);
    const region = (shift: (i: number) => number) => (t: number): number => {
      let s = 0;
      seeds.forEach((sd, i) => { s += 0.07 * fixturePattern(sd, i % 3 === 0 ? 'dying' : 'flicker', t + shift(i)); });
      return s + 0.07 * flashlightFlicker(1, 1, t);
    };
    const together = maxFlashesPerSecond(series(region(() => 0), SECONDS, 240), 240);
    // PLANTED: the same fixtures each on its own clock (a per-fixture time offset, as wave 3 had) break the bound
    const apart = maxFlashesPerSecond(series(region((i) => i * 0.1931), SECONDS, 240), 240);
    console.log(`[flicker] 12 fixtures + the scare flashlight in one region: ${together} flashes in the worst second on the grid, ${apart} on separate clocks (planted)`);
    expect(together).toBeLessThanOrEqual(2.5);
    expect(together).toBeGreaterThan(0);
    expect(apart).toBeGreaterThan(together);
  });

  it('ramps: no change faster than the 30-60 ms ramp allows (smoothstep slope 1.5 / rampS) plus the hum ripple', () => {
    const g = FLICKER_GRID;
    const dt = 0.001;
    const maxStep = 1.5 * dt / g.rampS + Math.max(FL.flicker.humDepth, FL.dying.humDepth) + 1e-6;
    let worst = 0;
    for (const id of IDS.slice(0, 6)) {
      const seed = flickerSeed(id);
      for (const mode of ['flicker', 'dying'] as const) {
        let prev = fixturePattern(seed, mode, 0);
        for (let i = 1; i < 120_000; i++) {
          const v = fixturePattern(seed, mode, i * dt);
          worst = Math.max(worst, Math.abs(v - prev));
          prev = v;
        }
      }
    }
    expect(worst).toBeLessThanOrEqual(maxStep);
  });

  it("'flicker' still reads as a failing fluorescent tube for every fixture (600 s at 120 Hz)", () => {
    const all: Character[] = [];
    for (const id of IDS) {
      const seed = flickerSeed(id);
      const c = characterize((t) => fixturePattern(seed, 'flicker', t), FL.flicker.low);
      all.push(c);
      expect(looksLikeFailingTube(c, FL.flicker.low), `${id}: ${JSON.stringify(c)}`).toEqual([]);
    }
    const mean = (k: keyof Character): number => all.reduce((s, c) => s + c[k], 0) / all.length;
    console.log(`[flicker] ${all.length} fixtures: onFrac ${mean('onFrac').toFixed(3)}, dimFrac ${mean('dimFrac').toFixed(3)}, transitions/min ${mean('transitionsPerMin').toFixed(1)}, longest on ${mean('longestOnS').toFixed(1)} s, longest dim ${mean('longestDimS').toFixed(2)} s`);
  });

  it("'dying' is mostly dim (never black) with attempts to start", () => {
    for (const id of IDS.slice(0, 8)) {
      const c = characterize((t) => fixturePattern(flickerSeed(id), 'dying', t), FL.dying.low);
      expect(c.dimFrac).toBeGreaterThan(0.35);
      expect(c.onFrac).toBeLessThan(0.5);
      expect(c.transitionsPerMin).toBeGreaterThan(20);
      expect(c.minLevel).toBeGreaterThan(0);
    }
  });

  it('different fixtures do not flicker alike (same grid instants, different participation)', () => {
    const a = flickerSeed('light:1'), b = flickerSeed('light:2');
    let diff = 0;
    const n = 120 * HZ;
    for (let i = 0; i < n; i++) if (Math.abs(fixturePattern(a, 'flicker', i / HZ) - fixturePattern(b, 'flicker', i / HZ)) > 0.05) diff++;
    expect(diff / n).toBeGreaterThan(0.1);
  });

  it('PLANTED: the WCAG counter fails the wave-3 flicker (hard 0/1 cells, 13 Hz stutter) and a 5 Hz strobe', () => {
    // the wave-3 tube: troubled cells of 0.32 s that are off (0), on, or stutter at 13 Hz with a 0.55 duty cycle
    const old = (t: number): number => {
      const cell = Math.floor(t / 0.32);
      const r = ((cell * 2654435761) >>> 0) / 4294967296;
      if (r < 0.3) return 0;
      if (r < 0.7) return ((Math.floor(t * 13) * 2246822519) >>> 0) / 4294967296 < 0.55 ? 1 : 0;
      return 1;
    };
    expect(maxFlashesPerSecond(series(old, 60, 240), 240)).toBeGreaterThan(3);
    expect(maxFlashesPerSecond(series((t) => (Math.floor(t * 10) % 2 ? 1 : 0.2), 10, 240), 240)).toBeGreaterThan(3);
    // a safe grid with a broken bound (slots of 0.25 s) is caught too
    const fast = { ...FLICKER_GRID, slotS: 0.25, jitterS: 0.02, blinkS: [0.07, 0.1] };
    const busy: FlickerCfg = { ...FL.flicker, pTroubled: 1, pOut: 0.3, pBlink: 1 };
    expect(maxFlashesPerSecond(series((t) => flickerPattern(77, t, busy, 1, fast), 60, 240), 240)).toBeGreaterThan(3);
    // and the failing-tube character check rejects a steady light, a strobe and a dead tube
    expect(looksLikeFailingTube(characterize(() => 1, 0.2), 0.2).length).toBeGreaterThan(0);
    expect(looksLikeFailingTube(characterize((t) => (Math.floor(t * 10) % 2 ? 1 : 0.2), 0.2), 0.2).length).toBeGreaterThan(0);
    expect(looksLikeFailingTube(characterize(() => 0, 0.2), 0.2).length).toBeGreaterThan(0);
  });
});

describe('flashlightFlicker', () => {
  it('is steady at f=0, drops more as f rises, never black, and stays under the flash limit', () => {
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
    let min = 1;
    for (let i = 0; i < SECONDS * HZ; i++) min = Math.min(min, flashlightFlicker(3, 1, i / HZ));
    expect(min).toBeGreaterThanOrEqual(RCFG.flashlight.flicker.low * (1 - RCFG.flashlight.flicker.humDepth) - 1e-9);
    for (const f of [0.75, 1]) {
      let worst = 0;
      for (const seed of [1, 2, 3, 4]) worst = Math.max(worst, maxFlashesPerSecond(series((t) => flashlightFlicker(seed, f, t), SECONDS, 240), 240));
      console.log(`[flashlight] f=${f}: worst ${worst} flashes in any second`);
      expect(worst).toBeLessThanOrEqual(2.5);
    }
  });

  it("the camcorder's low-battery pattern (post.camcorder.batteryFlicker) stays under the flash limit at an empty battery", () => {
    const c = RCFG.post.camcorder.batteryFlicker;
    const f = maxFlashesPerSecond(series((t) => flickerPattern(0x5eed, t, c, 1), SECONDS, 240), 240);
    console.log(`[camcorder] empty battery: worst ${f} flashes in any second, deepest level ${c.low}`);
    expect(f).toBeLessThanOrEqual(2.5);
    expect(c.low).toBeGreaterThan(0.3);
  });
});

describe('latched personality changes (a fixture\'s mode, a flashlight\'s amount): on the grid, ramped, never black', () => {
  const HZS = 240;
  const DT = 1 / HZS;
  const G = FLICKER_GRID;
  const FLF = RCFG.flashlight.flicker;
  const HUM = Math.max(FL.flicker.humDepth, FL.dying.humDepth, FLF.humDepth);
  /** the largest change between two samples a ramp allows (smoothstep slope 1.5 / rampS) plus the hum ripple */
  const RAMP_STEP = 1.5 * DT / G.rampS + HUM + 1e-9;
  const maxStep = (a: ArrayLike<number>): number => { let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - a[i - 1])); return m; };
  beforeEach(() => resetFlickerLatches());

  /** an amount schedule f(t) through a latch (as Flashlight does) or, PLANTED, straight into the pure pattern */
  const amountRun = (f: (t: number) => number, seed: number, seconds: number, t0: number, latched: boolean): Float64Array => {
    const L = new FlickerLatch();
    return series((t) => (latched ? L.amount(seed, f(t), t) : flashlightFlicker(seed, f(t), t)), seconds, HZS, t0);
  };
  const modeRun = (m: (t: number) => LightMode, seed: number, seconds: number, t0: number, latched: boolean): Float64Array => {
    const L = new FlickerLatch();
    return series((t) => (latched ? L.fixture(seed, m(t), t) : fixturePattern(seed, m(t), t)), seconds, HZS, t0);
  };
  const every = (period: number, on: number, phase: number) => (t: number): boolean => ((t + phase) % period) < on;

  it('a flashlight amount switched like the game does (scare 1.2 s, 0.3 s bursts, low battery, 10 Hz toggling): no cut, <= 2.5 flashes/s; PLANTED unlatched fails', () => {
    const schedules: Record<string, (t: number) => number> = {
      scare: (t) => (every(3.1, 1.2, 0)(t) ? 1 : 0),
      burst: (t) => (every(0.9, 0.3, 0)(t) ? 1 : 0),
      lowBatteryAndScare: (t) => (every(2.3, 1.2, 0)(t) ? 1 : 0.75),
      toggle10Hz: (t) => (Math.floor(t * 10) % 2 ? 1 : 0),
    };
    const worst: Record<string, { flashes: number; step: number; plantFlashes: number; plantStep: number }> = {};
    for (const [name, f] of Object.entries(schedules)) {
      const w = { flashes: 0, step: 0, plantFlashes: 0, plantStep: 0 };
      for (const seed of [1, 2, 3, 4]) {
        for (const t0 of [1000, 1000.137, 1000.311, 1000.52]) {
          const a = amountRun(f, seed, 60, t0, true);
          w.flashes = Math.max(w.flashes, maxFlashesPerSecond(a, HZS));
          w.step = Math.max(w.step, maxStep(a));
          const p = amountRun(f, seed, 60, t0, false);
          w.plantFlashes = Math.max(w.plantFlashes, maxFlashesPerSecond(p, HZS));
          w.plantStep = Math.max(w.plantStep, maxStep(p));
        }
      }
      worst[name] = w;
    }
    console.log(`[latch] flashlight amount switching (worst over 4 seeds x 4 phases x 60 s): ${JSON.stringify(worst)}; ramp bound ${RAMP_STEP.toFixed(3)}`);
    for (const w of Object.values(worst)) {
      expect(w.flashes).toBeLessThanOrEqual(2.5);
      expect(w.step).toBeLessThanOrEqual(RAMP_STEP);
    }
    expect(worst.scare.flashes).toBeGreaterThan(0); // exercised
    // PLANTED (the wave-4 first cut: the amount fed straight into the pattern): hard cuts, and a fast switch strobes
    expect(worst.scare.plantStep).toBeGreaterThan(0.5);
    expect(worst.toggle10Hz.plantFlashes).toBeGreaterThan(3);
  });

  it("a fixture's mode switched at any time (director flicker, light_die, cut_lights, 10 Hz toggling): no cut, <= 2.5 flashes/s; PLANTED unlatched fails", () => {
    const schedules: Record<string, (t: number) => LightMode> = {
      directorFlicker: (t) => (every(6, 2.5, 0)(t) ? 'flicker' : 'on'),
      lightDie: (t) => { const x = t % 5; return x < 2 ? 'on' : x < 4 ? 'dying' : 'off'; },
      cutLights: (t) => (every(1.6, 0.8, 0)(t) ? 'off' : 'on'),
      onOff10Hz: (t) => (Math.floor(t * 10) % 2 ? 'off' : 'on'),
      flickerDying10Hz: (t) => (Math.floor(t * 10) % 2 ? 'dying' : 'flicker'),
    };
    const worst: Record<string, { flashes: number; step: number; plantFlashes: number; plantStep: number }> = {};
    for (const [name, m] of Object.entries(schedules)) {
      const w = { flashes: 0, step: 0, plantFlashes: 0, plantStep: 0 };
      for (const id of IDS.slice(0, 4)) {
        for (const t0 of [500, 500.21, 500.43]) {
          const a = modeRun(m, flickerSeed(id), 60, t0, true);
          w.flashes = Math.max(w.flashes, maxFlashesPerSecond(a, HZS));
          w.step = Math.max(w.step, maxStep(a));
          const p = modeRun(m, flickerSeed(id), 60, t0, false);
          w.plantFlashes = Math.max(w.plantFlashes, maxFlashesPerSecond(p, HZS));
          w.plantStep = Math.max(w.plantStep, maxStep(p));
        }
      }
      worst[name] = w;
    }
    console.log(`[latch] fixture mode switching (worst over 4 fixtures x 3 phases x 60 s): ${JSON.stringify(worst)}`);
    for (const w of Object.values(worst)) {
      expect(w.flashes).toBeLessThanOrEqual(2.5);
      expect(w.step).toBeLessThanOrEqual(RAMP_STEP);
    }
    expect(worst.directorFlicker.flashes).toBeGreaterThan(0);
    expect(worst.cutLights.plantStep).toBe(1); // PLANTED: a power cut straight to black in one sample
    expect(worst.onOff10Hz.plantFlashes).toBeGreaterThan(3);
    expect(worst.flickerDying10Hz.plantStep).toBeGreaterThan(0.5);
  });

  it("a power cut fades to black over offRampS (never in one frame), starting at the next slot event; 'dark' only once faded", () => {
    for (const id of IDS.slice(0, 6)) {
      const seed = flickerSeed(id);
      for (const at of [200.05, 200.33, 200.61]) {
        resetFlickerLatches();
        let t = 199;
        for (; t < at; t += DT) fixtureFlicker(seed, 'on', t);
        let t95 = Number.NaN, t05 = Number.NaN;
        let darkAt = Number.NaN;
        for (; t < at + 2; t += DT) {
          const v = fixtureFlicker(seed, 'off', t);
          if (Number.isNaN(t95) && v < 0.95) t95 = t;
          if (Number.isNaN(t05) && v < 0.05) t05 = t;
          if (Number.isNaN(darkAt) && fixtureDark(seed, 'off')) darkAt = t;
          if (Number.isNaN(t05)) expect(fixtureDark(seed, 'off')).toBe(false); // still lit: keeps its pool light
        }
        const k = slotOf(at) + 1;
        expect(t95).toBeGreaterThanOrEqual(slotEventAt(k) - 1e-9); // waits for the grid's next event
        expect(t95).toBeLessThan(slotEventAt(k) + G.offRampS);
        expect(t05 - t95).toBeGreaterThan(0.6 * G.offRampS); // a fade, not a cut (smoothstep 0.95 -> 0.05: 0.74 x)
        expect(darkAt).toBeGreaterThan(t05);
        expect(fixtureFlicker(seed, 'off', t)).toBe(0); // and it does go out
      }
    }
    expect(G.jitterS + G.offRampS).toBeLessThan(G.slotS); // the fade ends inside its slot (render-flicker rule too)
  });

  it('a director flicker is always seen (a dip within the event), PLANTED without the fresh-trouble rule ~40% pass unseen', () => {
    let rnd = 12345;
    const next = (): number => { rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0; return rnd / 4294967296; };
    const N = 6000, hz = 120;
    let unseen = 0, plantUnseen = 0, firstDip = 0;
    for (let e = 0; e < N; e++) {
      const seed = flickerSeed(`light:${Math.floor(next() * 400)}`);
      const start = 1000 + next() * 1000, dur = 1.5 + next() * 2.5;
      const L = new FlickerLatch();
      let seen = false, plantSeen = false;
      for (let t = start - 0.6; t < start + dur; t += 1 / hz) {
        const inEvent = t >= start;
        const v = L.fixture(seed, inEvent ? 'flicker' : 'on', t);
        if (inEvent && !seen && v < 0.9) { seen = true; firstDip += t - start; }
        if (inEvent && fixturePattern(seed, 'flicker', t) < 0.9) plantSeen = true;
      }
      if (!seen) unseen++;
      if (!plantSeen) plantUnseen++;
    }
    console.log(`[latch] director flicker 1.5-4 s: unseen ${unseen}/${N}, mean first dip after ${(firstDip / (N - unseen)).toFixed(2)} s; PLANTED (no fresh trouble) unseen ${plantUnseen}/${N}`);
    expect(unseen).toBe(0);
    expect(firstDip / (N - unseen)).toBeLessThan(G.slotS + G.jitterS);
    expect(plantUnseen / N).toBeGreaterThan(0.25);
  });

  it('the clock: a small step back (clock sync) holds; a big jump back restarts without history', () => {
    const L = new FlickerLatch();
    const seed = flickerSeed('light:7');
    for (let t = 300; t < 301; t += DT) L.fixture(seed, 'on', t);
    // switch to off, then jitter the clock back by 20 ms across what follows: the fade carries on (no restart)
    let prev = 1, worst = 0, t = 301;
    for (let i = 0; i < 2 * HZS; i++, t += DT) {
      const v = L.fixture(seed, 'off', i % 7 === 3 ? t - 0.02 : t);
      worst = Math.max(worst, Math.abs(v - prev));
      prev = v;
    }
    expect(prev).toBe(0);
    expect(worst).toBeLessThanOrEqual(RAMP_STEP);
    // a new round (the clock back by minutes): the asked mode at once, steady
    expect(L.fixture(seed, 'on', 3)).toBe(1);
    expect(L.dark).toBe(false);
  });

  it('fixtureFlicker shares one latch per fixture between its callers; resetFlickerLatches forgets them', () => {
    const seed = flickerSeed('light:3');
    for (let t = 50; t < 51; t += DT) fixtureFlicker(seed, 'on', t);
    const a = fixtureFlicker(seed, 'dying', 51.2);
    expect(fixtureLatch(seed).level(seed, 51.2)).toBe(a); // the glow asks the same latch at the same time: the same level
    expect(fixtureDark(seed, 'on')).toBe(false);
    resetFlickerLatches();
    expect(fixtureDark(seed, 'off')).toBe(true); // no history: an 'off' fixture is dark
    expect(fixtureFlicker(seed, 'off', 51.3)).toBe(0);
  });
});
