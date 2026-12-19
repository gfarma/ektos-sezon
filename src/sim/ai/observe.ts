// The statue rule (BRIEF §10, DECISIONS #9): a Mannequin moves only when nobody is looking at it, so no one ever SEES
// one move except on the camcorder's screen.
// A body is OBSERVED when the eye of a survivor who is alive or downed (a hidden one too, from the hide spot's eye,
// its own furniture left out: eyeSees)
// could have it ON SCREEN, or when it stands inside a LIT FLASHLIGHT BEAM, with line of sight to one of its points
// (top of the head, chest, knee, feet). "On screen" is the frustum of the widest view a client may show (director.json statue:
// observerVFovDeg >= the largest FOV setting, observerAspect), each edge widened by observerMarginDeg and, sideways, by
// the body's angular radius (its whole vertical axis is tested, exactly, plus its near rim); it is tested for the
// survivor's yaw now and for every yaw the view sweeps through in the next turnLeadS at the measured turn rate (the
// client draws the body net.interpDelayMs late and the turn reaches the host a trip later). The cone
// angle of a single look direction is NOT the screen: a 16:9 screen at vertical FOV 75 is 107.5 degrees wide.
// With the camcorder raised the eye does not observe: the camera records, it does not look (the flashlight still
// does, unless director.json statue.flashlightObserves is false). Numbers: director.json statue, monsters.json
// behaviour.observerRangeM and radius, tuning.json equipment.flashlight (the beam angle) and the player's flashlight
// reach.
import type { ICollisionWorld } from '../../level/api';
import type { PlayerId, Vec3 } from '../types';
import { STATUE, TUNING } from '../params';
import { DEG, angleBetween, dist, forward, sub, withY } from '../geom';
import { leaveOwn } from '../camview';
import type { SurvivorView } from './world';

export interface ObserveRules {
  /** Vertical FOV (degrees) and aspect of the widest screen a client may show. */
  vFovDeg: number; aspect: number;
  /** Extra degrees on every frustum edge. */
  marginDeg: number;
  /** The frustum is also tested this many seconds ahead along the survivor's turn. */
  turnLeadS: number;
  /** The body's radius (m): its sides reach this far beyond its centre line. */
  bodyRadiusM: number;
  rangeM: number; camcorderObserves: boolean; flashlightObserves: boolean; beamMarginDeg: number;
}

/** The rules from config (rangeM: the monster's behaviour.observerRangeM). Tests may pass a planted copy. */
export function observeRules(rangeM: number, over: Partial<ObserveRules> = {}): ObserveRules {
  return {
    vFovDeg: STATUE.observerVFovDeg, aspect: STATUE.observerAspect, marginDeg: STATUE.observerMarginDeg, turnLeadS: STATUE.turnLeadS,
    bodyRadiusM: 0, rangeM, camcorderObserves: STATUE.camcorderObserves, flashlightObserves: STATUE.flashlightObserves,
    beamMarginDeg: STATUE.beamMarginDeg, ...over,
  };
}

/** The points of a body that an eye or a beam can catch: top of the head, chest, knee, feet (director.json statue.pointsFrac). */
export function bodyPoints(pos: Vec3, height: number): Vec3[] {
  return STATUE.pointsFrac.map((f) => withY(pos, pos.y + height * f));
}

const BEAM_HALF = TUNING.equipment.flashlight.angleDeg;

/** Survivors whose eyes count: alive (hidden too) and downed (they look around). Spectators and escaped do not. */
export function watching(s: SurvivorView): boolean { return s.life === 'alive' || s.life === 'downed'; }

/** Line of sight from a survivor's eye. A hidden eye usually sits inside its furniture's collision box (under a bed,
 *  in a wardrobe or a desk's knee hole); the ray leaves those own boxes out while it is inside them (camview leaveOwn)
 *  and is blocked by everything after that. No openings and no overlay here (unlike the camcorder): whatever might show,
 *  even in a sliver between slats, counts as seen, so a body never moves where a hidden player could catch it. */
export function eyeSees(s: Pick<SurvivorView, 'eye' | 'hide'>, p: Vec3, collision: ICollisionWorld): boolean {
  const own = s.hide?.own;
  return collision.lineOfSight(own?.length ? leaveOwn(s.eye, p, own) : s.eye, p);
}

/**
 * The part of a body's vertical axis that a screen shows: heights u (relative to the eye, u0..u1) of the axis at
 * horizontal offset (vx, vz) from the eye that lie inside the frustum of the view (yaw, pitch), every edge widened by
 * marginDeg and the side edges also by `side` (the body's angular radius). Camera space as three.js builds it from
 * rotation (pitch, yaw, 0, 'YXZ'): x right, y up, z forward; along the axis x is constant and y, z are linear in u,
 * so each frustum plane cuts the axis at one height and the answer is one interval [ua, ub] (null: nothing on screen).
 * Exact for the axis; no sampling gap (close up beside the eye only the waist may be on screen).
 */
export function axisOnScreen(vx: number, vz: number, u0: number, u1: number, yaw: number, pitch: number, r: ObserveRules, side: number): [number, number] | null {
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch);
  const along = sy * vx + cy * vz;
  const X = cy * vx - sy * vz; // right(yaw) . v
  const Z0 = -cp * along; // forward(yaw, pitch) . v at u = 0; + sp * u
  const Y0 = sp * along; // up . v at u = 0; + cp * u
  const vHalf = (r.vFovDeg * DEG) / 2;
  const m = r.marginDeg * DEG;
  const tv = Math.tan(vHalf + m);
  const A = Math.atan(Math.tan(vHalf) * r.aspect) + m + side;
  let lo = u0, hi = u1;
  const cut = (a: number, b: number) => { // keep a * u <= b
    if (Math.abs(a) < 1e-12) { if (b < 0) lo = Infinity; } else if (a > 0) hi = Math.min(hi, b / a); else lo = Math.max(lo, b / a);
  };
  cut(cp - tv * sp, tv * Z0 - Y0); // y <= tan(v) z
  cut(-cp - tv * sp, tv * Z0 + Y0); // -y <= tan(v) z
  if (A < Math.PI - 1e-9) cut(-sp, Z0 - Math.abs(X) * (Math.cos(A) / Math.sin(A))); // atan2(|x|, z) <= A  <=>  z >= |x| cot A
  return lo <= hi ? [lo, hi] : null;
}

/** The heights (relative to the eye) of the body's axis that a view shows: the axis itself with the sides widened by the
 *  angular radius, or the near rim (bodyRadiusM nearer the eye: seen steeply from close by, the rim of the head reaches
 *  the screen before the axis does). */
export function bodySpansOnScreen(vx: number, vz: number, u0: number, u1: number, yaw: number, pitch: number, r: ObserveRules): Array<[number, number]> {
  const dh = Math.hypot(vx, vz);
  const out: Array<[number, number]> = [];
  const side = r.bodyRadiusM > 0 && dh > 1e-9 ? Math.asin(Math.min(1, r.bodyRadiusM / dh)) : 0;
  const axis = axisOnScreen(vx, vz, u0, u1, yaw, pitch, r, side);
  if (axis) out.push(axis);
  if (r.bodyRadiusM > 0) {
    const k = dh > 1e-9 ? Math.max(0, dh - r.bodyRadiusM) / dh : 0;
    const rim = axisOnScreen(vx * k, vz * k, u0, u1, yaw, pitch, r, 0);
    if (rim) out.push(rim);
  }
  return out;
}

/** The yaws a survivor's screen sweeps through within turnLeadS at the measured turn rate: now, then steps of at most
 *  the frustum's half width (+ margin) up to the lead, so a fast turn covers the whole arc it will sweep. */
export function leadYaws(s: Pick<SurvivorView, 'yaw' | 'yawRate'>, r: ObserveRules): number[] {
  const lead = s.yawRate * r.turnLeadS;
  if (!(Math.abs(lead) > 1e-6)) return [s.yaw];
  const arc = Math.sign(lead) * Math.min(Math.abs(lead), 2 * Math.PI); // more than a full turn sees everything anyway
  const half = Math.atan(Math.tan((r.vFovDeg * DEG) / 2) * r.aspect) + r.marginDeg * DEG;
  const n = Math.max(1, Math.ceil(Math.abs(arc) / half));
  const out = [s.yaw];
  for (let i = 1; i <= n; i++) out.push(s.yaw + (arc * i) / n);
  return out;
}

/** How one survivor observes a body given by its points (on one vertical axis, bodyPoints): 'eye', 'beam' or null.
 *  Cheap tests (life, range, screen intervals) before rays; the eye casts rays only to heights it has on screen. */
export function observedHow(points: readonly Vec3[], s: SurvivorView, collision: ICollisionWorld, r: ObserveRules): 'eye' | 'beam' | null {
  if (!watching(s) || !points.length) return null;
  const eyeOn = !s.camcorder || r.camcorderObserves;
  const beamOn = s.flashlight && r.flashlightObserves;
  if (!eyeOn && !beamOn) return null;
  if (eyeOn) {
    const vx = points[0].x - s.eye.x, vz = points[0].z - s.eye.z;
    if (Math.hypot(vx, vz) <= r.rangeM) {
      let y0 = Infinity, y1 = -Infinity;
      for (const p of points) { y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
      const spans: Array<[number, number]> = [];
      for (const yaw of leadYaws(s, r)) spans.push(...bodySpansOnScreen(vx, vz, y0 - s.eye.y, y1 - s.eye.y, yaw, s.pitch, r));
      if (spans.length) {
        // rays: the body's own points on screen, then the middle of each span on screen
        const tries: Vec3[] = points.filter((p) => spans.some(([a, b]) => p.y - s.eye.y >= a - 1e-9 && p.y - s.eye.y <= b + 1e-9));
        for (const [a, b] of spans) tries.push({ x: points[0].x, y: s.eye.y + (a + b) / 2, z: points[0].z });
        for (const p of tries) if (eyeSees(s, p, collision)) return 'eye';
      }
    }
  }
  if (beamOn) {
    const look = forward(s.yaw, s.pitch);
    for (const p of points) {
      if (dist(s.eye, p) > s.flashRangeM || angleBetween(look, sub(p, s.eye)) > (BEAM_HALF + r.beamMarginDeg) * DEG) continue;
      if (eyeSees(s, p, collision)) return 'beam';
    }
  }
  return null;
}

/** Ids of the survivors observing the points right now (roster order). */
export function observers(points: readonly Vec3[], survivors: readonly SurvivorView[], collision: ICollisionWorld, r: ObserveRules): PlayerId[] {
  const out: PlayerId[] = [];
  for (const s of survivors) if (observedHow(points, s, collision, r)) out.push(s.id);
  return out;
}

export function isObserved(points: readonly Vec3[], survivors: readonly SurvivorView[], collision: ICollisionWorld, r: ObserveRules): boolean {
  for (const s of survivors) if (observedHow(points, s, collision, r)) return true;
  return false;
}

/** Can any survivor's eye (alive, hidden or downed) see the points at all, in any direction: a relocation must never
 *  make a body vanish or appear where someone could be looking. */
export function inAnySight(points: readonly Vec3[], survivors: readonly SurvivorView[], collision: ICollisionWorld, rangeM: number): boolean {
  for (const s of survivors) {
    if (!watching(s)) continue;
    for (const p of points) if (dist(s.eye, p) <= rangeM && eyeSees(s, p, collision)) return true;
  }
  return false;
}
