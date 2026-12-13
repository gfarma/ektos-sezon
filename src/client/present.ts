// Pure presentation helpers (unit-tested): proximity curve, footstep surface. Objective text comes from
// sim/objective.ts objectiveText() (one source for the keys).
import type { Cell, LevelLayout } from '../level/layout';
import type { Gait, Vec3 } from '../sim/types';
import { KIT } from '../core/config';
import { CLIENT } from './config';

/** Monster proximity 0..1 for the post chain: 1 at nearM or closer, 0 at farM; reduced without line of sight. */
export function proximity01(dist: number, los: boolean): number {
  const p = CLIENT.proximity;
  if (!Number.isFinite(dist)) return 0;
  const x = 1 - (dist - p.nearM) / (p.farM - p.nearM);
  const base = Math.pow(Math.max(0, Math.min(1, x)), p.exponent);
  return base * (los ? 1 : p.noLosFactor);
}

/** Smoothed approach: rises fast (danger), falls slowly. */
export function smoothProximity(current: number, target: number, dt: number): number {
  const rate = target > current ? CLIENT.proximity.riseLerp : CLIENT.proximity.fallLerp;
  return current + (target - current) * Math.min(1, rate * dt);
}

export function cellAt(layout: LevelLayout, p: Vec3): Cell | null {
  const cx = Math.floor(p.x / KIT.cell), cz = Math.floor(p.z / KIT.cell);
  if (cx < 0 || cz < 0 || cx >= layout.w || cz >= layout.h) return null;
  return layout.cells[cz * layout.w + cx] ?? null;
}

/** Footstep sound id for a floor material id (materials.json), by substring table in client.json. */
export function stepSoundFor(floorMat: string | undefined | null): string {
  const m = (floorMat ?? '').toLowerCase();
  for (const [needle, id] of CLIENT.footsteps.surfaces as [string, string][]) if (m.includes(needle)) return id;
  return CLIENT.footsteps.default;
}

export function stepVolume(gait: Gait): number {
  const v = CLIENT.footsteps.volume as Record<string, number>;
  return v[gait] ?? 0;
}

export function stepRate(gait: Gait): number {
  const r = CLIENT.footsteps.rate as Record<string, number>;
  return r[gait] ?? 1;
}
