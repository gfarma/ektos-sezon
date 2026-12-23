// The catch (BRIEF §10): the camera snaps to face the monster, its head fills the view for ~1 s through static,
// then the victim falls into the downed view. Pure pose functions (unit-tested); timings and framing in client.json.
//
// Wave 4 (review: real catches happen at contact range, mid-lunge, the body bent over the victim): the face is framed
// from IN FRONT OF IT, along the head's own forward (faceViewDir), never on the line from the victim's eye (that line
// ran through the monster's skull, under its chin or over its crown). The camera stays upright (roll 0); where a wall
// or the floor is in the way it turns around the face or comes closer (frameFace).
import type { Vec3 } from '../../sim/types';
import { CLIENT, DEG } from '../config';
import { wrapAngle } from './controller';

export type CatchPhase = 'snap' | 'hold' | 'fall' | 'done';

export interface CamPose { pos: Vec3; yaw: number; pitch: number; roll: number; fov: number }

/** The framed face: where the camera stands and how it looks (roll 0), the face it looks at. */
export interface FaceShot { pos: Vec3; yaw: number; pitch: number; face: Vec3; dist: number }

export function lookAtAngles(from: Vec3, to: Vec3): { yaw: number; pitch: number } {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
}

function lerp(a: number, b: number, k: number): number { return a + (b - a) * k; }
function lerpV(a: Vec3, b: Vec3, k: number): Vec3 { return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), z: lerp(a.z, b.z, k) }; }
function ease(t: number): number { const x = Math.max(0, Math.min(1, t)); return 1 - (1 - x) * (1 - x) * (1 - x); }
function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }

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
 * The way from the face to the camera (unit): the head's own forward (world), its tilt held within
 * [-framing.elevDownDeg, framing.elevUpDeg] (a head bent down over the victim is seen from under it, never from above its
 * crown; a head thrown back is not seen from the ceiling). A head pointing almost straight up or down (its forward's
 * level part under framing.minLevel) is framed along the body's facing (yaw: 0 looks toward -Z).
 */
/** framing.byKind.<monster>: a body whose face cannot be framed like a face (the Lady: hair over it, head hanging). */
export function kindFraming(kind?: string): { distM: number; elevDownDeg: number } {
  const f = CLIENT.catchCam.framing;
  const k = kind ? (f.byKind as Record<string, { distM?: number; elevDownDeg?: number }>)[kind] : undefined;
  return { distM: k?.distM ?? CLIENT.catchCam.faceDistM, elevDownDeg: k?.elevDownDeg ?? f.elevDownDeg };
}

export function faceViewDir(headFwd: Vec3, bodyYaw: number, elevDownDeg = CLIENT.catchCam.framing.elevDownDeg): Vec3 {
  const f = CLIENT.catchCam.framing;
  const len = Math.hypot(headFwd.x, headFwd.y, headFwd.z);
  const h = Math.hypot(headFwd.x, headFwd.z);
  let hx: number, hz: number, elev: number;
  if (len > 1e-6 && h / len >= f.minLevel) {
    hx = headFwd.x / h; hz = headFwd.z / h;
    elev = Math.atan2(headFwd.y, h);
  } else {
    hx = -Math.sin(bodyYaw); hz = -Math.cos(bodyYaw);
    elev = len > 1e-6 && headFwd.y < 0 ? -elevDownDeg * DEG : 0;
  }
  elev = clamp(elev, -elevDownDeg * DEG, f.elevUpDeg * DEG);
  const c = Math.cos(elev);
  return { x: hx * c, y: Math.sin(elev), z: hz * c };
}

function turnY(d: Vec3, a: number): Vec3 {
  const c = Math.cos(a), s = Math.sin(a);
  return { x: d.x * c + d.z * s, y: d.y, z: -d.x * s + d.z * c };
}

/**
 * Where the camera frames the face: faceDistM out along `dir`, looking back at it, upright. `clear(a, b)` = nothing
 * solid between a and b (walls, doors, props, the floor). The spot needs framing.padM of free room behind it; if the
 * way straight out is blocked it turns around the face (framing.turnsDeg, in order), then it comes closer (down to
 * framing.minDistM) along the first way; it never sinks under framing.minY.
 */
export function frameFace(face: Vec3, dir: Vec3, clear: (a: Vec3, b: Vec3) => boolean, distM = CLIENT.catchCam.faceDistM): FaceShot {
  const c = { faceDistM: distM }, f = CLIENT.catchCam.framing;
  const at = (d: Vec3, dist: number): Vec3 => ({ x: face.x + d.x * dist, y: Math.max(f.minY, face.y + d.y * dist), z: face.z + d.z * dist });
  const shot = (pos: Vec3, dist: number): FaceShot => ({ pos, ...lookAtAngles(pos, face), face, dist });
  for (const deg of f.turnsDeg) {
    const d = turnY(dir, deg * DEG);
    if (clear(face, at(d, c.faceDistM + f.padM))) return shot(at(d, c.faceDistM), c.faceDistM);
  }
  // boxed in: closer along the way straight out, as far as it is free
  let dist = f.minDistM;
  for (let k = 1; k <= 4; k++) {
    const tryD = c.faceDistM - (c.faceDistM - f.minDistM) * (k / 4);
    if (clear(face, at(dir, tryD + f.padM * 0.5))) { dist = tryD; break; }
  }
  return shot(at(dir, dist), dist);
}

/**
 * Where the victim's flashlight lights the face from: framing.light.distM from the face, framing.light.sideDeg to the
 * framed camera's right of the way back to the camera and downDeg under the face's level (from below and to the side,
 * as a victim holds it), aimed at the face.
 * Where something solid stands between it and the face it swings toward the camera's axis (half the angles, then from
 * straight behind the camera), then comes closer (light.pullIn of distM); at worst at the camera. `dist` = how far from the face it ended (the caller dims it to match: the same
 * light on the face whatever the distance).
 */
export function catchLightPos(shot: FaceShot, clear: (a: Vec3, b: Vec3) => boolean): { pos: Vec3; dist: number } {
  const L = CLIENT.catchCam.framing.light, minY = CLIENT.catchCam.framing.minY;
  // level axes of the framed camera (roll 0): back (from the face toward the camera), right. The light's tilt is taken
  // from the level, not from the camera's axis: framed from under a bent head, the camera already looks up 35 degrees,
  // and a light another downDeg under that shone up past the monster's reaching arms (their shadow over the face)
  const cy = Math.cos(shot.yaw), sy = Math.sin(shot.yaw);
  const back = { x: sy, z: cy };
  const right = { x: cy, z: -sy };
  const dirOf = (sideDeg: number, downDeg: number): Vec3 => {
    const a = sideDeg * DEG, b = downDeg * DEG;
    const h = Math.cos(b);
    return { x: (back.x * Math.cos(a) + right.x * Math.sin(a)) * h, y: -Math.sin(b), z: (back.z * Math.cos(a) + right.z * Math.sin(a)) * h };
  };
  const f = shot.face;
  // the distance first (it sets how bright the face is: render dims only so far), the angle second
  const dirs = [dirOf(L.sideDeg, L.downDeg), dirOf(L.sideDeg * 0.5, L.downDeg * 0.5), dirOf(0, 0)];
  for (const k of L.pullIn) {
    for (const d of dirs) {
      const dist = L.distM * k;
      const p = { x: f.x + d.x * dist, y: Math.max(minY, f.y + d.y * dist), z: f.z + d.z * dist };
      if (clear(p, f)) return { pos: p, dist };
    }
  }
  return { pos: { ...shot.pos }, dist: shot.dist };
}

/** The catch light's level at `dist` from the face: light.level, x (dist / light.distM)^2 where it came closer (the same
 *  light on the face). */
export function catchLightLevel(dist: number): number {
  const L = CLIENT.catchCam.framing.light;
  return L.level * Math.min(1, (dist / L.distM) ** 2);
}

/**
 * @param t seconds since the catch event
 * @param start camera pose when the catch arrived
 * @param shot the framed face now (frameFace)
 * @param feet victim feet position (world) — where the downed view ends
 * @param baseFov the normal camera FOV
 * @param snapS how long the camera travels from start to the shot (0: a cut)
 */
export function catchCamPose(t: number, start: CamPose, shot: FaceShot, feet: Vec3, baseFov: number, snapS: number): CamPose & { phase: CatchPhase } {
  const c = CLIENT.catchCam;
  const phase = catchPhase(t);
  if (phase === 'snap' && snapS > 0 && t < snapS) {
    const e = ease(t / snapS);
    return {
      pos: lerpV(start.pos, shot.pos, e),
      yaw: wrapAngle(start.yaw + wrapAngle(shot.yaw - start.yaw) * e),
      pitch: lerp(start.pitch, shot.pitch, e),
      roll: 0,
      fov: lerp(baseFov, c.fov, e),
      phase,
    };
  }
  if (phase === 'snap' || phase === 'hold') {
    // the clean look holds still; the shake starts with the static
    const s = t < snapS + c.cleanS ? 0 : c.shake, tt = t * 47;
    return {
      pos: { x: shot.pos.x + s * Math.sin(tt * 1.3), y: shot.pos.y + s * Math.sin(tt * 1.7 + 1), z: shot.pos.z + s * Math.sin(tt * 1.1 + 2) },
      yaw: shot.yaw + s * 0.5 * Math.sin(tt * 0.9),
      pitch: shot.pitch + s * 0.5 * Math.sin(tt * 1.4),
      roll: s * Math.sin(tt * 0.7) || 0, // 0, never -0, while it holds still
      fov: c.fov,
      phase,
    };
  }
  const down: Vec3 = { x: feet.x, y: feet.y + CLIENT.downed.eyeY, z: feet.z };
  const fl = phase === 'fall' ? ease((t - c.snapS - c.holdS) / c.fallS) : 1;
  return {
    pos: lerpV(shot.pos, down, fl),
    yaw: shot.yaw,
    pitch: lerp(shot.pitch, CLIENT.downed.pitchMaxDeg * DEG * 0.5, fl),
    roll: lerp(0, CLIENT.downed.rollDeg * DEG, fl),
    fov: lerp(c.fov, baseFov, fl),
    phase,
  };
}

/**
 * How long the camera travels to the face: catchCam.snapS when it comes from in front of the face (more than half of
 * faceDistM out along the framing), along a free line, at most maxTravelM; otherwise a cut (0) - a camera that starts
 * inside or behind the monster's head must not sweep through it.
 */
export function snapTime(start: Vec3, shot: FaceShot, clear: (a: Vec3, b: Vec3) => boolean): number {
  const c = CLIENT.catchCam;
  const dx = shot.pos.x - shot.face.x, dy = shot.pos.y - shot.face.y, dz = shot.pos.z - shot.face.z;
  const n = Math.hypot(dx, dy, dz) || 1;
  const ahead = ((start.x - shot.face.x) * dx + (start.y - shot.face.y) * dy + (start.z - shot.face.z) * dz) / n;
  const travel = Math.hypot(start.x - shot.pos.x, start.y - shot.pos.y, start.z - shot.pos.z);
  return ahead > c.faceDistM * 0.5 && travel <= c.maxTravelM && clear(start, shot.pos) ? c.snapS : 0;
}
