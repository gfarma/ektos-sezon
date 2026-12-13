// The catch (BRIEF §10): the camera snaps to face the monster, its head fills the view for ~1 s through static,
// then the victim falls into the downed view. Pure pose function of time (unit-tested); timings in client.json.
import type { Vec3 } from '../../sim/types';
import { CLIENT, DEG } from '../config';
import { wrapAngle } from './controller';

export type CatchPhase = 'snap' | 'hold' | 'fall' | 'done';

export interface CamPose { pos: Vec3; yaw: number; pitch: number; roll: number; fov: number }

export function lookAtAngles(from: Vec3, to: Vec3): { yaw: number; pitch: number } {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
}

function lerp(a: number, b: number, k: number): number { return a + (b - a) * k; }
function lerpV(a: Vec3, b: Vec3, k: number): Vec3 { return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), z: lerp(a.z, b.z, k) }; }
function ease(t: number): number { const x = Math.max(0, Math.min(1, t)); return 1 - (1 - x) * (1 - x) * (1 - x); }

export function catchDuration(): number {
  const c = CLIENT.catchCam;
  return c.snapS + c.holdS + c.fallS;
}

export function catchPhase(t: number): CatchPhase {
  const c = CLIENT.catchCam;
  if (t < c.snapS) return 'snap';
  if (t < c.snapS + c.holdS) return 'hold';
  if (t < c.snapS + c.holdS + c.fallS) return 'fall';
  return 'done';
}

/**
 * @param t seconds since the catch event
 * @param start camera pose when the catch arrived
 * @param head monster head position (world)
 * @param feet victim feet position (world) — where the downed view ends
 * @param baseFov the normal camera FOV
 */
export function catchCamPose(t: number, start: CamPose, head: Vec3, feet: Vec3, baseFov: number): CamPose & { phase: CatchPhase } {
  const c = CLIENT.catchCam;
  const phase = catchPhase(t);
  const face = lookAtAngles(start.pos, head);
  const dist = Math.hypot(head.x - start.pos.x, head.y - start.pos.y, head.z - start.pos.z);
  // the point in front of the face from which the head fills the view; the camera never travels more than
  // maxTravelM (a catch happens within tuning.catch.rangeM; a far monster must not drag the camera through walls)
  const travel = Math.min(Math.max(0, dist - c.faceDistM), c.maxTravelM);
  const k = dist > 1e-6 ? travel / dist : 0;
  const close: Vec3 = lerpV(start.pos, head, k);
  if (phase === 'snap') {
    const e = ease(t / c.snapS);
    return {
      pos: lerpV(start.pos, close, e),
      yaw: wrapAngle(start.yaw + wrapAngle(face.yaw - start.yaw) * e),
      pitch: lerp(start.pitch, face.pitch, e),
      roll: 0,
      fov: lerp(baseFov, c.fov, e),
      phase,
    };
  }
  if (phase === 'hold') {
    const s = c.shake, tt = t * 47;
    return {
      pos: { x: close.x + s * Math.sin(tt * 1.3), y: close.y + s * Math.sin(tt * 1.7 + 1), z: close.z + s * Math.sin(tt * 1.1 + 2) },
      yaw: face.yaw + s * 0.5 * Math.sin(tt * 0.9),
      pitch: face.pitch + s * 0.5 * Math.sin(tt * 1.4),
      roll: s * Math.sin(tt * 0.7),
      fov: c.fov,
      phase,
    };
  }
  const down: Vec3 = { x: feet.x, y: feet.y + CLIENT.downed.eyeY, z: feet.z };
  const f = phase === 'fall' ? ease((t - c.snapS - c.holdS) / c.fallS) : 1;
  return {
    pos: lerpV(close, down, f),
    yaw: face.yaw,
    pitch: lerp(face.pitch, CLIENT.downed.pitchMaxDeg * DEG * 0.5, f),
    roll: lerp(0, CLIENT.downed.rollDeg * DEG, f),
    fov: lerp(c.fov, baseFov, f),
    phase,
  };
}
