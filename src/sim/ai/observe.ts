// The statue rule (BRIEF §10, DECISIONS #9): a Mannequin moves only when nobody is looking at it.
// A body is OBSERVED when an alive, unhidden survivor's EYE has it inside the view cone, within range, with line of
// sight to one of its points (head, chest, knee), or when it stands inside a LIT FLASHLIGHT BEAM with line of sight.
// With the camcorder raised the eye does not observe: the camera records, it does not look (the flashlight still
// does, unless director.json statue.flashlightObserves is false). Numbers: director.json statue, monsters.json
// behaviour.observerRangeM, tuning.json equipment.flashlight (the beam angle) and the player's flashlight reach.
import type { ICollisionWorld } from '../../level/api';
import type { PlayerId, Vec3 } from '../types';
import { STATUE, TUNING } from '../params';
import { DEG, angleBetween, dist, forward, sub, withY } from '../geom';
import type { SurvivorView } from './world';

export interface ObserveRules {
  fovDeg: number; rangeM: number; camcorderObserves: boolean; flashlightObserves: boolean; beamMarginDeg: number;
}

/** The rules from config (rangeM: the monster's behaviour.observerRangeM). Tests may pass a planted copy. */
export function observeRules(rangeM: number, over: Partial<ObserveRules> = {}): ObserveRules {
  return {
    fovDeg: STATUE.observerFovDeg, rangeM, camcorderObserves: STATUE.camcorderObserves, flashlightObserves: STATUE.flashlightObserves,
    beamMarginDeg: STATUE.beamMarginDeg, ...over,
  };
}

/** The points of a body that an eye or a beam can catch: head, chest, knee (director.json statue.pointsFrac). */
export function bodyPoints(pos: Vec3, height: number): Vec3[] {
  return STATUE.pointsFrac.map((f) => withY(pos, pos.y + height * f));
}

const BEAM_HALF = TUNING.equipment.flashlight.angleDeg;

/** How one survivor observes the points: 'eye', 'beam' or null. Cheap tests (alive, range, angle) before rays. */
export function observedHow(points: readonly Vec3[], s: SurvivorView, collision: ICollisionWorld, r: ObserveRules): 'eye' | 'beam' | null {
  if (s.life !== 'alive' || s.hiddenIn) return null;
  const look = forward(s.yaw, s.pitch);
  const eyeOn = !s.camcorder || r.camcorderObserves;
  const beamOn = s.flashlight && r.flashlightObserves;
  if (!eyeOn && !beamOn) return null;
  for (const p of points) {
    const d = dist(s.eye, p);
    const ang = angleBetween(look, sub(p, s.eye));
    const eye = eyeOn && d <= r.rangeM && ang <= (r.fovDeg * DEG) / 2;
    const beam = beamOn && d <= s.flashRangeM && ang <= (BEAM_HALF + r.beamMarginDeg) * DEG;
    if (!eye && !beam) continue;
    if (!collision.lineOfSight(s.eye, p)) continue;
    return eye ? 'eye' : 'beam';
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

/** Can any alive survivor see the points at all (any direction): a relocation must not pop up in sight. */
export function inAnySight(points: readonly Vec3[], survivors: readonly SurvivorView[], collision: ICollisionWorld, rangeM: number): boolean {
  for (const s of survivors) {
    if (s.life !== 'alive' || s.hiddenIn) continue;
    for (const p of points) if (dist(s.eye, p) <= rangeM && collision.lineOfSight(s.eye, p)) return true;
  }
  return false;
}
