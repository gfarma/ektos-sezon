// The escape payoff (DECISIONS 23): the camera leaves through the exit to the outside the level builds behind it
// (LevelView.outside(): the exit door, the porch, the steps, the terrace; else layout.exit.outside): from the eye,
// through the door, out and down to the terrace, tilting up a little: the sky and the sea ahead, the hotel behind.
// Pure pose function of time (unit-tested); numbers in client.json escape.
import type { Vec3 } from '../sim/types';
import { CLIENT, DEG } from './config';
import { wrapAngle } from './player/controller';

export interface EscapePath {
  points: Vec3[];
  /** cumulative length at each point */
  at: number[];
  length: number;
  startYaw: number;
  startPitch: number;
  /** the way out (camera yaw: 0 looks toward -Z) */
  outYaw: number;
}

/** What the level says about the outside (LevelView.outside()). */
export interface OutsideLike { door: Vec3; porch: Vec3; out: Vec3; edge: Vec3; terraceY: number }

function smooth(t: number): number { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); }

/** The way out at eye height: through the door, the porch, down the steps and escape.extraM over the terrace. */
export function outsideWaypoints(eye: Vec3, o: OutsideLike): Vec3[] {
  const E = CLIENT.escape;
  const y = eye.y;
  const yOut = o.terraceY + y + E.riseM;
  return [
    { x: o.door.x, y, z: o.door.z },
    { x: o.porch.x, y, z: o.porch.z },
    { x: o.edge.x, y, z: o.edge.z },
    { x: o.edge.x + o.out.x * E.extraM, y: yOut, z: o.edge.z + o.out.z * E.extraM },
  ];
}

/** Without the level's outside: from the exit (layout.exit.pos) to layout.exit.outside and escape.extraM beyond. */
export function exitWaypoints(eye: Vec3, door: Vec3, outside: Vec3, startYaw: number): Vec3[] {
  const E = CLIENT.escape;
  let dx = outside.x - door.x, dz = outside.z - door.z;
  let len = Math.hypot(dx, dz);
  if (len < 1e-3) { dx = -Math.sin(startYaw); dz = -Math.cos(startYaw); len = 1; }
  dx /= len; dz /= len;
  const y = eye.y;
  return [
    { x: door.x, y, z: door.z },
    { x: outside.x, y: y + E.riseM * 0.4, z: outside.z },
    { x: outside.x + dx * E.extraM, y: y + E.riseM, z: outside.z + dz * E.extraM },
  ];
}

/** eye: the camera when the escape began; then the waypoints in order (the last segment is the way out). */
export function escapePath(eye: Vec3, waypoints: Vec3[], startYaw: number, startPitch: number): EscapePath {
  const pts: Vec3[] = [{ ...eye }, ...waypoints];
  const at = [0];
  for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y, pts[i].z - pts[i - 1].z));
  const a = pts[Math.max(0, pts.length - 2)], b = pts[pts.length - 1];
  const dx = b.x - a.x, dz = b.z - a.z;
  const outYaw = Math.hypot(dx, dz) > 1e-6 ? Math.atan2(-dx, -dz) : startYaw;
  return { points: pts, at, length: at[at.length - 1], startYaw, startPitch, outYaw };
}

export function escapeDuration(): number { return CLIENT.escape.seconds; }

/** Pose at t seconds after the escape began; done once t reaches escape.seconds (the pose then stays at the end). */
export function escapePose(t: number, p: EscapePath): { pos: Vec3; yaw: number; pitch: number; done: boolean } {
  const E = CLIENT.escape;
  const k = smooth(t / Math.max(1e-3, E.seconds));
  const s = k * p.length;
  let i = 1;
  while (i < p.at.length - 1 && p.at[i] < s) i++;
  const a = p.points[i - 1], b = p.points[Math.min(i, p.points.length - 1)];
  const seg = Math.max(1e-6, p.at[Math.min(i, p.at.length - 1)] - p.at[i - 1]);
  const f = Math.max(0, Math.min(1, (s - p.at[i - 1]) / seg));
  const pos = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
  // turn to the way out in the first part, then hold it while the view tilts up to the sky
  const turn = smooth(t / Math.max(1e-3, E.seconds * E.turnFrac));
  const yaw = wrapAngle(p.startYaw + wrapAngle(p.outYaw - p.startYaw) * turn);
  const pitch = p.startPitch + (E.pitchDeg * DEG - p.startPitch) * k;
  return { pos, yaw, pitch, done: t >= E.seconds };
}
