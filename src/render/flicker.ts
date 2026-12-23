// Deterministic flicker. ONE source of truth for "how bright is this fixture now": the LightPool point lights, the
// level view's emissive tubes, the light shafts and (optionally) the audio buzz all call fixtureFlicker() with the same
// (seed, mode, time), so what you see glowing is what lights the room. No three.js, no DOM: unit-tested in
// flicker.test.ts.
//
// PHOTOSENSITIVITY (DECISIONS 18, WCAG 2.3.1 general flash threshold): at most 3 flashes in any second, and never
// from light to black abruptly. Every flicker here is built on ONE shared slot grid (render.json lights.flicker.grid):
//   - time is cut into slots of slotS; every level change of every flicker (fixtures, flashlights, the camcorder's
//     low-battery picture) happens only at the slot's event instants: s = slot start + jitter (<= jitterS) and,
//     for a blink, s + w (w in blinkS, the same for every source in that slot);
//   - each change is a smooth ramp of rampS (30-60 ms), never a cut; 'out' is a dim level (> 0), never black;
//   - so the WHOLE screen changes brightness at most twice per slot whatever number of tubes and lamps flicker in
//     view, and a 1 s window holds at most 5 changes (2.5 flashes; slotS 0.55 and the jitter/blink bounds; proved
//     by flicker.test.ts over the grid and measured in the game);
//   - a fast low ripple ('hum', humDepth < 0.1 of the level) stays under the 10% change that makes a flash.
// A source's PERSONALITY can change at any time (a fixture's mode: the director's light_flicker / light_die, the hunt's
// cut_lights, the power coming back; a flashlight's flicker amount: the scare flicker, low battery; the camcorder's
// battery). Those changes are LATCHED on the same grid (FlickerLatch): asked for at any moment, a change takes effect
// at the next slot event and ramps like any other (rampS; offRampS into and out of a fixture's 'off': a power cut
// fades, it never cuts to black). A latched change is one of the slot's two changes, so the bound above still holds.
// A fixture that is newly troubled (on -> 'flicker', a director event) starts with a troubled episode and shows a
// change in its first slot (a director flicker never passes unseen).
// fixtureFlicker(seed, mode, t) keeps one latch per fixture seed (shared by every caller: the pool light, the glow and
// the shaft follow the same change). fixturePattern / flickerPattern / flashlightFlicker are the pure, steady patterns
// (analysis, tests).
import { hashString } from '../core/rng';
import type { LightMode } from '../sim/types';
import CFG from './render.json';

/** One flicker personality on the shared grid (render.json lights.flicker.flicker / dying, flashlight.flicker). */
export interface FlickerCfg {
  /** length of a calm/troubled episode (rounded to whole slots) */
  episodeS: number;
  /** chance an episode is troubled (a calm episode is steady on) */
  pTroubled: number;
  /** in a troubled episode: chance a slot is 'out' (the dim level) */
  pOut: number;
  /** in a troubled slot with no on/out change: chance of a blink (a brief dip when on, a restrike when out) */
  pBlink: number;
  /** the 'out' level (dim, never 0) */
  low: number;
  /** blink depth range [min, max]: fraction of the way to the opposite level */
  blinkDepth: number[];
  /** ripple depth in a troubled episode (< 0.1: never a flash by itself) and its rate */
  humDepth: number;
  humHz: number;
}

/** A flicker driven by an amount 0..1 (flashlight.flicker, post.camcorder.batteryFlicker): gain scales the trouble. */
export type AmountFlickerCfg = FlickerCfg & { gain: number };

export interface FlickerGrid {
  slotS: number;
  jitterS: number;
  blinkS: number[];
  rampS: number;
  /** ramp of a change into or out of a dark level (a fixture's 'off': power cut, power back) */
  offRampS: number;
  seed: number;
}

export const FLICKER_GRID: Readonly<FlickerGrid> = CFG.lights.flicker.grid;
const FIX_FLICKER: FlickerCfg = CFG.lights.flicker.flicker;
const FIX_DYING: FlickerCfg = CFG.lights.flicker.dying;
const FLASH: AmountFlickerCfg = CFG.flashlight.flicker;

/** Integer hash of two 32-bit ints → [0, 1). */
export function hash01(a: number, b: number): number {
  let h = Math.imul((a ^ 0x9e3779b9) | 0, 0x85ebca6b) ^ Math.imul((b + 0x632be5ab) | 0, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export function flickerSeed(id: string): number {
  return hashString(id);
}

function smooth01(x: number): number {
  const u = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return u * u * (3 - 2 * u);
}

/** Event instant of slot k on the shared grid (seconds): slot start + jitter. */
export function slotEventAt(k: number, g: FlickerGrid = FLICKER_GRID): number {
  return k * g.slotS + g.jitterS * hash01(g.seed, k);
}

/** Blink length of slot k on the shared grid (seconds; the same for every source). */
export function slotBlinkS(k: number, g: FlickerGrid = FLICKER_GRID): number {
  return g.blinkS[0] + (g.blinkS[1] - g.blinkS[0]) * hash01(g.seed ^ 0x6a09e667, k);
}

/** The slot whose event rules time t: the slot index (its event instant is slotEventAt(k) <= t). */
export function slotOf(t: number, g: FlickerGrid = FLICKER_GRID): number {
  const k = Math.floor(t / g.slotS);
  return t < slotEventAt(k, g) ? k - 1 : k;
}

/**
 * A source's personality in one slot: a pattern (c, trouble scale p, dim level low) or, with c null, a steady level
 * (low: 1 = on, 0 = a fixture's 'off'). `since`: the slot a fresh trouble started in (its first episode is troubled
 * and its first slot shows a change); -Infinity = none.
 */
interface Persona { c: FlickerCfg | null; p: number; low: number; since: number }

const newPersona = (): Persona => ({ c: null, p: 0, low: 1, since: Number.NEGATIVE_INFINITY });

function copyPersona(dst: Persona, src: Persona): void {
  dst.c = src.c; dst.p = src.p; dst.low = src.low; dst.since = src.since;
}

function episodeSlots(c: FlickerCfg, g: FlickerGrid): number {
  return Math.max(1, Math.round(c.episodeS / g.slotS));
}

function isTroubled(seed: number, k: number, P: Persona, g: FlickerGrid): boolean {
  const c = P.c!;
  const n = episodeSlots(c, g);
  if (k >= P.since && k - P.since < n) return true; // a fresh trouble: its first episode
  const off = Math.floor(hash01(seed, 0x51ed) * n * 4); // per-source phase: episodes not in sync
  const episode = Math.floor((k + off) / n);
  return hash01(seed ^ 0x2545f491, episode) < c.pTroubled * P.p;
}

/** Slot k's resting level under P: 1 (on) or P.low (out); a steady personality's level. */
function baseOf(seed: number, k: number, P: Persona, g: FlickerGrid): number {
  if (P.c === null) return P.low;
  if (!isTroubled(seed, k, P, g)) return 1;
  return hash01(seed, k) < P.c.pOut * P.p ? P.low : 1;
}

/** The level at t, in slot k (event instant s), with personality A in slot k - 1 and B in slot k. */
function levelAt(seed: number, t: number, k: number, s: number, A: Persona, B: Persona, g: FlickerGrid): number {
  const b0 = baseOf(seed, k - 1, A, g);
  const b1 = baseOf(seed, k, B, g);
  const x = t - s;
  let level: number;
  if (b0 !== b1) {
    level = b0 + (b1 - b0) * smooth01(x / (Math.min(b0, b1) <= 0 ? g.offRampS : g.rampS));
  } else if (B.c !== null && (b1 < 1 || isTroubled(seed, k, B, g))) {
    const c = B.c;
    level = b1;
    if (k === B.since || hash01(seed ^ 0x68e31da4, k) < c.pBlink * B.p) {
      const d = c.blinkDepth[0] + (c.blinkDepth[1] - c.blinkDepth[0]) * hash01(seed ^ 0x1b56c4e9, k);
      const to = b1 < 1 ? b1 + (1 - b1) * d : 1 - (1 - B.low) * d; // restrike when out, dip when on
      const w = slotBlinkS(k, g);
      level = b1 + (to - b1) * (smooth01(x / g.rampS) - smooth01((x - w) / g.rampS));
    }
  } else {
    return b1; // steady, or calm
  }
  const c = B.c;
  if (c !== null && c.humDepth > 0 && level > B.low) level *= 1 - c.humDepth * hash01(seed ^ 0x7f4a7c15, Math.floor(t * c.humHz));
  return level;
}

// scratch personalities of the pure functions (single-threaded: no allocation per call)
const PURE = newPersona();

function steadyPattern(seed: number, t: number, g: FlickerGrid): number {
  const k = slotOf(t, g);
  return levelAt(seed, t, k, slotEventAt(k, g), PURE, PURE, g);
}

/**
 * Steady flicker pattern on the shared slot grid (see the header). Returns a level in [c.low, 1]. `pScale` (0..1)
 * scales how troubled it is; 1 for fixtures. Pure: no latch (a constant personality).
 */
export function flickerPattern(seed: number, t: number, c: FlickerCfg, pScale = 1, g: FlickerGrid = FLICKER_GRID): number {
  PURE.c = c; PURE.p = pScale; PURE.low = c.low; PURE.since = Number.NEGATIVE_INFINITY;
  return steadyPattern(seed, t, g);
}

/** Pure brightness multiplier (0..1) of a fixture that has always been in `mode` (no latched mode change). */
export function fixturePattern(seed: number, mode: LightMode, t: number): number {
  switch (mode) {
    case 'off': return 0;
    case 'on': return 1;
    case 'flicker': return flickerPattern(seed, t, FIX_FLICKER);
    case 'dying': return flickerPattern(seed, t, FIX_DYING);
  }
}

/**
 * Pure low-battery flashlight flicker at a constant amount f01 (0 = steady, 1 = the scare flicker), on the fixtures'
 * grid: more troubled slots, more and deeper dips as f01 rises; the dim level is 1 - f01 x (1 - flashlight.flicker.low)
 * (never black). A Flashlight latches changes of the amount (FlickerLatch.amount).
 */
export function flashlightFlicker(seed: number, f01: number, t: number): number {
  if (!(f01 > 0)) return 1;
  const f = Math.min(1, f01);
  PURE.c = FLASH; PURE.p = Math.min(1, f * FLASH.gain); PURE.low = 1 - f * (1 - FLASH.low); PURE.since = Number.NEGATIVE_INFINITY;
  return steadyPattern(seed, t, FLICKER_GRID);
}

/**
 * One flicker source whose personality may change at any time (see the header): the change takes effect at the next
 * slot event of the shared grid and ramps. Keep one per source and call it every frame with the shared flicker clock
 * (allocation-free). A small step back of the clock (clock sync, <= slotS) holds the last time; a larger one, or the
 * first call, starts without history (the asked personality, steady).
 */
export class FlickerLatch {
  private k = Number.NaN;
  private t = Number.NaN;
  /** the personality of slot k - 1, of slot k, and the one asked for (from the next slot event on) */
  private readonly a = newPersona();
  private readonly b = newPersona();
  private readonly r = newPersona();

  /** Ask for a pattern (c, trouble scale p, dim level low) or, with c null, a steady level `low`. */
  want(c: FlickerCfg | null, p: number, low: number): this {
    this.r.c = c; this.r.p = p; this.r.low = low;
    return this;
  }

  /** The level at t (seconds on the shared flicker clock). */
  level(seed: number, t: number, g: FlickerGrid = FLICKER_GRID): number {
    if (t < this.t && this.t - t <= g.slotS) t = this.t;
    const k = slotOf(t, g);
    const { a, b, r } = this;
    if (!(k >= this.k)) { // first call, or the clock went back: no history
      copyPersona(a, r); copyPersona(b, r);
      a.since = b.since = Number.NEGATIVE_INFINITY;
    } else if (k > this.k) {
      const fresh = b.c === null && r.c !== null;
      const since = fresh ? k : r.c !== null ? b.since : Number.NEGATIVE_INFINITY;
      if (k === this.k + 1) copyPersona(a, b);
      else { copyPersona(a, r); a.since = fresh ? Number.NEGATIVE_INFINITY : since; } // unseen slots: the asked one
      copyPersona(b, r);
      b.since = since;
    }
    this.k = k;
    this.t = t;
    return levelAt(seed, t, k, slotEventAt(k, g), a, b, g);
  }

  /** A fixture in `mode` (asks for its personality, returns its level). */
  fixture(seed: number, mode: LightMode, t: number): number {
    switch (mode) {
      case 'off': this.want(null, 0, 0); break;
      case 'on': this.want(null, 0, 1); break;
      case 'flicker': this.want(FIX_FLICKER, 1, FIX_FLICKER.low); break;
      case 'dying': this.want(FIX_DYING, 1, FIX_DYING.low); break;
    }
    return this.level(seed, t);
  }

  /** An amount-driven flicker (flashlight.flicker by default): f01 0 = steady, 1 = full; see flashlightFlicker. */
  amount(seed: number, f01: number, t: number, c: AmountFlickerCfg = FLASH): number {
    if (!(f01 > 0)) this.want(null, 0, 1);
    else {
      const f = Math.min(1, f01);
      this.want(c, Math.min(1, f * c.gain), 1 - f * (1 - c.low));
    }
    return this.level(seed, t);
  }

  /** Settled at a dark steady level (0) in this slot and the one before: a fixture whose power cut has faded out. */
  get dark(): boolean {
    return this.a.c === null && this.a.low <= 0 && this.b.c === null && this.b.low <= 0;
  }
}

// ── fixtures: one latch per fixture seed, shared by every caller ──
const latches = new Map<number, FlickerLatch>();

/** The fixture's latch (created on first use). */
export function fixtureLatch(seed: number): FlickerLatch {
  let l = latches.get(seed);
  if (!l) { l = new FlickerLatch(); latches.set(seed, l); }
  return l;
}

/** Forget every fixture's history (a new round: LightPool's constructor; tests). */
export function resetFlickerLatches(): void {
  latches.clear();
  dims.clear();
}

/** A fixture dimmed from outside its flicker (presence.ts: something is standing near it). 1 or unset = untouched. */
const dims = new Map<number, number>();
export function setFixtureDim(seed: number, dim: number): void { dims.set(seed, dim); }

/**
 * Brightness multiplier (0..1) of a fixture in a LightMode at time t (seconds; use the shared sim time in co-op). A
 * mode change is latched on the grid (see the header): call it every frame for a fixture whose light you draw, with
 * the same clock as the pool, and for every mode (map 'off' = 0 to your own dark level, e.g. max(dead, level)).
 */
export function fixtureFlicker(seed: number, mode: LightMode, t: number): number {
  return fixtureLatch(seed).fixture(seed, mode, t) * (dims.get(seed) ?? 1);
}

/** 'off' and faded out (nothing left to draw); false while a power cut is still fading. */
export function fixtureDark(seed: number, mode: LightMode): boolean {
  if (mode !== 'off') return false;
  const l = latches.get(seed);
  return !l || l.dark;
}

// ── the shared flicker clock ──
// LightPool.update() publishes the time it flickers the fixtures with (the shared sim clock in a round); the post
// chain's camcorder low-battery flicker reads it, so that flicker sits on the same grid instants as the tubes and
// the lamps (the screen-wide bound above holds with the camcorder up too). NaN until a pool has updated.
let clockNow = Number.NaN;

export function setFlickerClock(t: number): void { clockNow = t; }

/** The shared flicker clock, or `fallback` when no LightPool has published one (sandbox, tests). */
export function flickerClock(fallback: number): number {
  return Number.isFinite(clockNow) ? clockNow : fallback;
}
