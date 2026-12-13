// Noise propagation (host). A noise has a base hearing radius R (tuning.noise). Sound reaches a listener by the best of
// two routes:
//   straight: through walls and closed doors, effective distance = d / (wallFactor^walls * doorClosedFactor^doors)
//   around:   along the nav path through openings, effective distance = pathDist / doorClosedFactor^(closed doors on path)
//             (only tried when the straight route fails; a path much longer than the straight line attenuates it)
// Heard if the best effective distance <= R * hearing; loudness = 1 - eff / (R * hearing).
import type { ICollisionWorld, INavGrid } from '../level/api';
import type { Vec3 } from './types';
import { TUNING, AI } from './params';
import { dist2, pathLength, withY } from './geom';
import { closedDoorsCrossed, closedDoorsOnPath, type DoorRuntime, type NoiseRec } from './state';

export interface HearResult {
  heard: boolean;
  loudness: number; // 0..1
  effDist: number; // best effective distance (m), Infinity if no route
  straight: number; // straight XZ distance
  walls: number;
  doors: number;
  pathDist: number | null; // null = not computed
  route: 'straight' | 'path' | 'none';
}

export interface NoiseCtx { collision: ICollisionWorld; nav: INavGrid; doors: readonly DoorRuntime[] }

export function propagate(noise: Pick<NoiseRec, 'pos' | 'radius'>, listener: Vec3, hearingMult: number, ctx: NoiseCtx): HearResult {
  const R = noise.radius * hearingMult;
  const d = dist2(noise.pos, listener);
  const none: HearResult = { heard: false, loudness: 0, effDist: Infinity, straight: d, walls: 0, doors: 0, pathDist: null, route: 'none' };
  if (R <= 0 || d > R) return none; // every route is at least the straight distance
  const a = withY(noise.pos, AI.earHeight), b = withY(listener, AI.earHeight);
  const occ = ctx.collision.occluders(a, b, AI.maxOccluders);
  const doors = Math.min(occ, closedDoorsCrossed(ctx.doors, a, b));
  const walls = Math.max(0, occ - doors);
  const att = Math.pow(TUNING.noise.wallFactor, walls) * Math.pow(TUNING.noise.doorClosedFactor, doors);
  const straightEff = att > 0 ? d / att : Infinity;
  let best = straightEff, route: HearResult['route'] = straightEff <= R ? 'straight' : 'none';
  let pathDist: number | null = null;
  if (best > R) {
    const path = ctx.nav.findPath(noise.pos, listener);
    if (path) {
      pathDist = pathLength(noise.pos, path);
      // A path no longer than pathFreeRatio x straight is "the same room"; beyond that it is pure path distance.
      const pd = Math.max(pathDist, d * AI.pathFreeRatio);
      const pathDoors = closedDoorsOnPath(ctx.doors, noise.pos, path);
      const pathEff = pd / Math.pow(TUNING.noise.doorClosedFactor, pathDoors);
      if (pathEff < best) { best = pathEff; if (pathEff <= R) route = 'path'; }
    } else pathDist = Infinity;
  }
  const heard = best <= R;
  return { heard, loudness: heard ? 1 - best / R : 0, effDist: best, straight: d, walls, doors, pathDist, route: heard ? route : 'none' };
}
