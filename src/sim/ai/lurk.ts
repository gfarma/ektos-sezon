// Where a body stands when it stands: never in the middle of nowhere. A corner, a door frame, beside a wardrobe: the
// eye passes over it, and then finds that it was there all along. Pure and without rng (the same floor gives the same
// spots on every machine); numbers: director.json lurk.
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type { Vec3 } from '../types';
import { DIRECTOR } from '../params';
import { dist2, yawOfDir } from '../geom';

const L = DIRECTOR.lurk;
const DIRS = 8;

/** What surrounds a body at p: how many of 8 directions are blocked within rayM, and the heading into the open. */
export function cover(collision: ICollisionWorld, p: Vec3): { n: number; openYaw: number | null } {
  const from = { x: p.x, y: p.y + 1, z: p.z };
  let n = 0, ox = 0, oz = 0;
  for (let k = 0; k < DIRS; k++) {
    const a = (k * 2 * Math.PI) / DIRS, x = Math.cos(a), z = Math.sin(a);
    if (collision.lineOfSight(from, { x: from.x + x * L.rayM, y: from.y, z: from.z + z * L.rayM })) { ox += x; oz += z; }
    else n++;
  }
  return { n, openYaw: Math.hypot(ox, oz) > 0.3 ? yawOfDir(ox, oz) : null };
}

/** 0 = out in the open (or walled in); 1 = tucked into a corner or a door frame. */
export function lurkQuality(n: number): number {
  return n < L.minCover || n > L.maxCover ? 0 : Math.min(n, L.minCover + 2) / (L.minCover + 2);
}

/**
 * The best place to stand near `around` (walkable, in the same space: a clear line from it), at most searchM away;
 * null when everything near is open floor. Nearer wins between equals.
 */
export function findLurk(nav: INavGrid, collision: ICollisionWorld, around: Vec3, searchM: number = L.searchM): Vec3 | null {
  const eye = { x: around.x, y: around.y + 1, z: around.z };
  let best: Vec3 | null = null, bestScore = 0;
  for (let r = 0; r <= searchM + 1e-9; r += 0.5) {
    const spokes = r === 0 ? 1 : 16;
    for (let k = 0; k < spokes; k++) {
      const a = (k * 2 * Math.PI) / spokes;
      const p = { x: around.x + Math.cos(a) * r, y: around.y, z: around.z + Math.sin(a) * r };
      if (!nav.isWalkable(p) || !collision.lineOfSight(eye, { x: p.x, y: p.y + 1, z: p.z })) continue;
      const score = lurkQuality(cover(collision, p).n) - 0.05 * dist2(p, around);
      if (score > bestScore) { bestScore = score; best = p; }
    }
  }
  return best;
}
