// Small vector helpers for the Sim. Yaw convention for EVERY yaw in the Sim (Intent, PlayerSnap, MonsterSnap):
// rotation about +Y, 0 = facing -Z, forward(yaw) = (-sin yaw, 0, -cos yaw) (three.js camera convention).
import type { Vec3 } from './types';

export const v3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z });
export const copy = (a: Vec3): Vec3 => ({ x: a.x, y: a.y, z: a.z });
export const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const scale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
export const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const len = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
export const dist = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** Horizontal (XZ) distance. */
export const dist2 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z);
export const withY = (a: Vec3, y: number): Vec3 => ({ x: a.x, y, z: a.z });
export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const clamp01 = (v: number): number => clamp(v, 0, 1);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const DEG = Math.PI / 180;

export function norm(a: Vec3): Vec3 {
  const l = len(a);
  return l > 1e-9 ? scale(a, 1 / l) : { x: 0, y: 0, z: 0 };
}

export function forward(yaw: number, pitch = 0): Vec3 {
  const c = Math.cos(pitch);
  return { x: -Math.sin(yaw) * c, y: Math.sin(pitch), z: -Math.cos(yaw) * c };
}

export function right(yaw: number): Vec3 {
  return { x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) };
}

/** Yaw that faces from `from` toward `to` (horizontal). */
export function yawTo(from: Vec3, to: Vec3): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

export function yawOfDir(dx: number, dz: number): number {
  return Math.atan2(-dx, -dz);
}

/** Wrap to (-PI, PI]. */
export function wrap(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

/** Turn `cur` toward `target` by at most `maxStep` radians. */
export function turnToward(cur: number, target: number, maxStep: number): number {
  const d = wrap(target - cur);
  if (Math.abs(d) <= maxStep) return wrap(target);
  return wrap(cur + Math.sign(d) * maxStep);
}

/** Angle between two vectors (radians, 0..PI). */
export function angleBetween(a: Vec3, b: Vec3): number {
  const la = len(a), lb = len(b);
  if (la < 1e-9 || lb < 1e-9) return 0;
  return Math.acos(clamp(dot(a, b) / (la * lb), -1, 1));
}

/** 2D segment intersection test in XZ (proper or touching). */
export function segmentsCross2D(a: Vec3, b: Vec3, c: Vec3, d: Vec3): boolean {
  const o = (p: Vec3, q: Vec3, r: Vec3) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Distance from point p to segment ab in XZ. */
export function pointSegDist2D(p: Vec3, a: Vec3, b: Vec3): number {
  const abx = b.x - a.x, abz = b.z - a.z;
  const l2 = abx * abx + abz * abz;
  let t = l2 > 1e-12 ? ((p.x - a.x) * abx + (p.z - a.z) * abz) / l2 : 0;
  t = clamp01(t);
  return Math.hypot(p.x - (a.x + abx * t), p.z - (a.z + abz * t));
}

export function pathLength(from: Vec3, path: Vec3[]): number {
  let l = 0, prev = from;
  for (const p of path) { l += dist2(prev, p); prev = p; }
  return l;
}

/** Deterministic sorted keys of a record (never iterate an object to make a gameplay choice without sorting). */
export function sortedKeys<T>(r: Record<string, T>): string[] {
  return Object.keys(r).sort();
}
