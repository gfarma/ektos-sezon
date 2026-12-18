// Camcorder frame test (host): is a world point inside a player's fixed camcorder frustum, in range and in line of sight?
// Used by shot progress and clip scoring. FOV is vertical (three.js PerspectiveCamera convention) and is the client's
// camera.fovCamcorder (see params.ts CAMCORDER), so the scored frame is the frame the player sees (at camcorder.aspect).
import type { ICollisionWorld } from '../level/api';
import type { Vec3 } from './types';
import { CAMCORDER, RULES } from './params';
import { DEG, dist, dot, forward, right, sub } from './geom';

/** losFrom: where the line-of-sight test starts when it is not the eye (filming out of a hide spot: the opening of
 *  the furniture, so the spot's own body does not block the shot the player sees through the slats). */
export interface CamPose { eye: Vec3; yaw: number; pitch: number; losFrom?: Vec3 }
export interface CamHit { inView: boolean; dist: number; center: number } // center: 0 = frame centre, 1 = frame edge

const TAN_V = Math.tan((CAMCORDER.fovDeg * DEG) / 2);
const TAN_H = TAN_V * CAMCORDER.aspect;

/**
 * Line of sight with slack: a hit within `slack` metres of the target counts as seeing it (targets sit on walls and
 * props, a little inside or in front of the surface the ray strikes). Interactions (use, revive, hide) use it as is.
 * behind = true (the camcorder, and the finders of filming points): the target must also sit ON the struck surface,
 * not behind it: from the target back toward the eye, the first solid must be that same surface (within
 * rules.losBackTolM). Otherwise a thin wall hides nothing within the camcorder's slack: a portrait on one side of a
 * guest-room wall was filmable from the next room (measured: 21 of 408 anomaly film points on 72 real levels). A target
 * inside a solid (the back ray starts in it, distance ~0: a door leaf, a prop box) is on that solid.
 */
export function losSlack(collision: ICollisionWorld, from: Vec3, to: Vec3, slack: number, behind = false): boolean {
  const d = dist(from, to);
  if (d < 1e-6) return true;
  if (collision.lineOfSight(from, to)) return true;
  const dir = { x: (to.x - from.x) / d, y: (to.y - from.y) / d, z: (to.z - from.z) / d };
  const hit = collision.raycast(from, dir, d);
  if (!hit) return true;
  const gap = d - hit.dist;
  if (gap > slack) return false;
  if (!behind) return true;
  const back = collision.raycast(to, { x: -dir.x, y: -dir.y, z: -dir.z }, gap + RULES.losBackTolM);
  return !back || back.dist <= INSIDE_M || back.dist >= gap - RULES.losBackTolM;
}
/** A back ray that hits closer than this started inside a solid. */
const INSIDE_M = 1e-3;

export function camView(pose: CamPose, target: Vec3, collision: ICollisionWorld, rangeM = CAMCORDER.rangeM, slack = CAMCORDER.losSlackM): CamHit {
  const rel = sub(target, pose.eye);
  const d = Math.hypot(rel.x, rel.y, rel.z);
  const miss: CamHit = { inView: false, dist: d, center: 1 };
  if (d > rangeM) return miss;
  const f = forward(pose.yaw, pose.pitch);
  const r = right(pose.yaw);
  // camera up = r x f
  const u = { x: r.y * f.z - r.z * f.y, y: r.z * f.x - r.x * f.z, z: r.x * f.y - r.y * f.x };
  const lf = dot(rel, f);
  if (lf <= CAMCORDER.nearM) return miss;
  const h = Math.abs(dot(rel, r)) / lf / TAN_H;
  const v = Math.abs(dot(rel, u)) / lf / TAN_V;
  if (h > 1 || v > 1) return miss;
  if (!losSlack(collision, pose.losFrom ?? pose.eye, target, slack, true)) return miss;
  return { inView: true, dist: d, center: Math.max(h, v) };
}

/** Best of several points of one target (e.g. a monster's chest and head). */
export function camViewAny(pose: CamPose, points: Vec3[], collision: ICollisionWorld, rangeM?: number, slack?: number): CamHit {
  let best: CamHit = { inView: false, dist: Infinity, center: 1 };
  for (const p of points) {
    const h = camView(pose, p, collision, rangeM, slack);
    if (h.inView && (!best.inView || h.center < best.center)) best = h;
    else if (!best.inView) best = { ...best, dist: Math.min(best.dist, h.dist) };
  }
  return best;
}
