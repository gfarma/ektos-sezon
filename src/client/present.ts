// Pure presentation helpers (unit-tested): footstep surface. The monster-proximity curve is render/threat.ts; objective
// text comes from sim/objective.ts objectiveText() (one source for the keys).
import type { Cell, LevelLayout } from '../level/layout';
import type { Gait, Vec3 } from '../sim/types';
import { KIT } from '../core/config';
import { CLIENT } from './config';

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
