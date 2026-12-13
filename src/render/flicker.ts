// Deterministic, stateless flicker functions. ONE source of truth for "how bright is this fixture now":
// the LightPool point lights, the level view's emissive tubes, light shafts and (optionally) the audio buzz must all
// call fixtureFlicker() with the same (seed, mode, time) so what you see glowing is what lights the room.
// Pure (no three.js, no DOM): unit-tested in flicker.test.ts.
import { hashString } from '../core/rng';
import type { LightMode } from '../sim/types';
import CFG from './render.json';

export type FlickerCfg = typeof CFG.lights.flicker.flicker;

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

const Cell = { On: 0, Off: 1, Stutter: 2, Buzz: 3 } as const;
type CellState = (typeof Cell)[keyof typeof Cell];

function cellState(seed: number, cell: number, c: FlickerCfg): CellState {
  const episode = Math.floor((cell * c.cellS) / c.episodeS);
  if (hash01(seed ^ 0x2545f491, episode) >= c.pTroubled) return Cell.On;
  const r = hash01(seed, cell);
  if (r < c.pOff) return Cell.Off;
  if (r < c.pOff + c.pStutter) return Cell.Stutter;
  if (r < c.pOff + c.pStutter + c.pBuzz) return Cell.Buzz;
  return Cell.On;
}

/** Flicker pattern of a dying fluorescent tube (long on, stutter, off, buzz, restrike). Returns 0..1. */
export function flickerPattern(seed: number, t: number, c: FlickerCfg): number {
  const tt = t + hash01(seed, 0x51ed) * c.episodeS * 4; // per-fixture phase so tubes do not stutter in sync
  const cell = Math.floor(tt / c.cellS);
  const state = cellState(seed, cell, c);
  switch (state) {
    case Cell.Off:
      return c.offLevel;
    case Cell.Stutter:
      return hash01(seed ^ 0x68e31da4, Math.floor(tt * c.stutterHz)) < c.stutterDuty ? 1 : c.offLevel;
    case Cell.Buzz:
      return c.buzzMin + (1 - c.buzzMin) * hash01(seed ^ 0x1b56c4e9, Math.floor(tt * c.buzzHz));
    default: {
      // Restrike: the first moments after a dark cell, the tube fights to start.
      const local = tt - cell * c.cellS;
      if (local < c.restrikeS && cellState(seed, cell - 1, c) === Cell.Off) {
        return hash01(seed ^ 0x7f4a7c15, Math.floor(tt * c.restrikeHz)) < c.restrikeDuty ? 1 : c.offLevel;
      }
      return 1;
    }
  }
}

/** Brightness multiplier (0..1) of a fixture in a LightMode at time t (seconds; use the shared sim time in co-op). */
export function fixtureFlicker(seed: number, mode: LightMode, t: number): number {
  switch (mode) {
    case 'off': return 0;
    case 'on': return 1;
    case 'flicker': return flickerPattern(seed, t, CFG.lights.flicker.flicker);
    case 'dying': return flickerPattern(seed, t, CFG.lights.flicker.dying);
  }
}

/**
 * Low-battery flashlight flicker: level multiplier 0..1 for flicker amount f01 (0 = steady).
 * Bursts of drop-outs separated by steady stretches; more and deeper drops as f01 rises.
 */
export function flashlightFlicker(seed: number, f01: number, t: number): number {
  if (f01 <= 0) return 1;
  const c = CFG.flashlight.flicker;
  const burst = Math.floor(t / c.burstS);
  if (hash01(seed ^ 0x3c6ef372, burst) >= c.pBurst * Math.min(1, f01 * c.burstGain)) return 1;
  const k = Math.floor(t * c.rateHz);
  const r = hash01(seed ^ 0xa54ff53a, k);
  if (r < c.dropChance * f01) return c.minLevel + (1 - c.minLevel) * hash01(seed ^ 0x510e527f, k) * (1 - f01) * c.dropDepth;
  return 1;
}
