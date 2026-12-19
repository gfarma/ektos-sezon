// Camcorder frame test (host): is a world point inside a player's fixed camcorder frustum, in range and in line of sight?
// Used by shot progress and clip scoring. FOV is vertical (three.js PerspectiveCamera convention) and is the client's
// camera.fovCamcorder (see params.ts CAMCORDER), so the scored frame is the frame the player sees (at camcorder.aspect).
import type { ICollisionWorld } from '../level/api';
import type { Vec3 } from './types';
import { CAMCORDER, HIDE_VIEW, RULES } from './params';
import { DEG, dist, dot, forward, right, sub } from './geom';

/** hide: what a hidden player films through (objectives.json hideView). The client's camera sits at the hide spot's eye,
 *  often inside that furniture's collision box (a wardrobe, under a bed, a desk's knee hole), and draws the parts of it
 *  in front of the eye (rails, louvred doors, the desk's apron) and a per-kind overlay (slats, the bed frame, the desk
 *  edge, linen). So: a frame point under the overlay is not seen; a ray from an eye inside the own boxes is left out of
 *  them only while inside, and must leave them through one of the furniture's openings; once out, the same furniture
 *  blocks like any other solid (a desk seen across from beside it). */
export interface CamPose { eye: Vec3; yaw: number; pitch: number; hide?: HideFrame }
/** An oriented box (rotation about Y), the shape of level/catalog SolidBox. */
export interface OwnBox { cx: number; cy: number; cz: number; hx: number; hy: number; hz: number; yaw: number }
/** The client's hide overlay in overlay coordinates u (0 left .. 1 right), v (0 top .. 1 bottom): base 'open' with opaque
 *  rects [u0, v0, u1, v1], or base 'opaque' with open rects and open ellipses [cu, cv, ru, rv, (amp, freq, phase)*]. */
export interface OverlayMask { base: 'open' | 'opaque'; rects: readonly (readonly number[])[]; ellipses?: readonly (readonly number[])[] }
/** The furniture a hidden player films from: its collision boxes (own), the openings a ray from inside them must leave
 *  through (open, world boxes; empty = no clear view out), and the client's overlay for the spot's kind. */
export interface HideFrame { own: readonly OwnBox[]; open: readonly OwnBox[]; overlay: OverlayMask | null }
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
  const hs = dot(rel, r) / lf / TAN_H; // signed: + right
  const vs = dot(rel, u) / lf / TAN_V; // signed: + up
  const h = Math.abs(hs), v = Math.abs(vs);
  if (h > 1 || v > 1) return miss;
  let from = pose.eye;
  if (pose.hide) {
    if (pose.hide.overlay && overlayCovers(pose.hide.overlay, hs, vs)) return miss;
    const t = ownExitT(pose.eye, target, pose.hide.own);
    if (t > 0) {
      from = t >= d ? target : { x: pose.eye.x + (rel.x / d) * t, y: pose.eye.y + (rel.y / d) * t, z: pose.eye.z + (rel.z / d) * t };
      if (!pose.hide.open.some((b) => inBox(from, b, HIDE_VIEW.openTolM))) return miss;
    }
  }
  if (!losSlack(collision, from, target, slack, true)) return miss;
  return { inView: true, dist: d, center: Math.max(h, v) };
}

/** Is a camcorder frame point (h right, v up, both -1..1) under the opaque part of the client's overlay? */
export function overlayCovers(m: OverlayMask, h: number, v: number): boolean {
  const fit = HIDE_VIEW.overlayFit;
  const u = (h / fit + 1) / 2, w = (1 - v / fit) / 2;
  const inRect = m.rects.some((r) => u >= r[0] && u <= r[2] && w >= r[1] && w <= r[3]);
  if (m.base === 'open') return inRect;
  const inHole = inRect || (m.ellipses ?? []).some((e) => inEllipse(e, u, w));
  return !inHole;
}

/** Inside an ellipse [cu, cv, ru, rv] whose radius wobbles with the angle a: r(a) = 1 + sum amp * sin(freq * a + phase)
 *  over the triples [amp, freq, phase] that follow (the client's ragged gap in the linen). */
function inEllipse(e: readonly number[], u: number, w: number): boolean {
  const x = (u - e[0]) / e[2], y = (w - e[1]) / e[3];
  const a = Math.atan2(y, x);
  let r = 1;
  for (let i = 4; i + 2 < e.length; i += 3) r += e[i] * Math.sin(e[i + 1] * a + e[i + 2]);
  return Math.hypot(x, y) <= r;
}

/** Is p inside an oriented box (widened by tol)? */
function inBox(p: Vec3, b: OwnBox, tol: number): boolean {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const dx = p.x - b.cx, dz = p.z - b.cz;
  return Math.abs(dx * c - dz * s) <= b.hx + tol && Math.abs(p.y - b.cy) <= b.hy + tol && Math.abs(dx * s + dz * c) <= b.hz + tol;
}

/** Where the segment eye -> target leaves the boxes it starts inside of (chained: a box entered right where the last one
 *  ends counts too), a hair beyond the exit face; the eye itself when it is in none. A target inside them: the target. */
export function leaveOwn(eye: Vec3, target: Vec3, own: readonly OwnBox[]): Vec3 {
  const d = dist(eye, target);
  const t = ownExitT(eye, target, own);
  if (t <= 0) return eye;
  if (t >= d) return target;
  return { x: eye.x + ((target.x - eye.x) / d) * t, y: eye.y + ((target.y - eye.y) / d) * t, z: eye.z + ((target.z - eye.z) / d) * t };
}

/** Distance along eye -> target at which leaveOwn's point lies: 0 = the eye is in none of the boxes; >= the segment's
 *  length = the target is inside them too. */
export function ownExitT(eye: Vec3, target: Vec3, own: readonly OwnBox[]): number {
  const d = dist(eye, target);
  if (d < 1e-6 || !own.length) return 0;
  const dir = { x: (target.x - eye.x) / d, y: (target.y - eye.y) / d, z: (target.z - eye.z) / d };
  let t = 0;
  for (let guard = 0; guard <= own.length; guard++) {
    let out = t;
    for (const b of own) {
      const span = rayBoxSpan(eye, dir, b);
      if (span && span[0] <= t + OWN_EPS && span[1] > out) out = span[1];
    }
    if (out <= t) break;
    t = out + OWN_EPS;
    if (t >= d) return d;
  }
  return t;
}
/** Step past an exit face (and the tolerance for 'starts inside'). */
const OWN_EPS = 1e-3;

/** Entry/exit distances of a ray (unit dir) through an oriented box, or null (the convention of level/catalog
 *  pointBoxDistXZ: local x = dx cos - dz sin, local z = dx sin + dz cos). */
function rayBoxSpan(o: Vec3, d: Vec3, b: OwnBox): [number, number] | null {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const px = o.x - b.cx, pz = o.z - b.cz;
  const lo = [px * c - pz * s, o.y - b.cy, px * s + pz * c];
  const ld = [d.x * c - d.z * s, d.y, d.x * s + d.z * c];
  const h = [b.hx, b.hy, b.hz];
  let t0 = -Infinity, t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(ld[a]) < 1e-12) { if (lo[a] < -h[a] || lo[a] > h[a]) return null; continue; }
    let ta = (-h[a] - lo[a]) / ld[a], tb = (h[a] - lo[a]) / ld[a];
    if (ta > tb) { const q = ta; ta = tb; tb = q; }
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t0 > t1) return null;
  }
  return [t0, t1];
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
