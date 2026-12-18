// Replay frames: conversion from snapshots, sampling at any time between frames (pure, unit-tested).
// The reel player samples these at render rate; the 10 Hz frames are interpolated (positions linearly, angles the
// short way round) and discrete fields (gait, life, pose ...) are taken from the frame at or before the time.
import type { ReelEntityFrame, ReelFrame, Snapshot } from '../sim/types';

const TAU = Math.PI * 2;

/** Shortest signed angle from a to b, in (-pi, pi]. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d <= -Math.PI) d += TAU;
  return d;
}

export function lerpAngle(a: number, b: number, f: number): number { return a + angleDelta(a, b) * f; }

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** One replay frame from a snapshot (compact: positions rounded to mm, angles to mrad). */
export function frameFromSnapshot(s: Snapshot): ReelFrame {
  const entities: ReelEntityFrame[] = [];
  for (const p of s.players) {
    entities.push({
      id: p.id, kind: 'player', pos: { x: r3(p.pos.x), y: r3(p.pos.y), z: r3(p.pos.z) }, yaw: r3(p.yaw), pitch: r3(p.pitch),
      gait: p.gait, stance: p.stance, life: p.life, flashlight: p.flashlight, camcorder: p.camcorder,
    });
  }
  for (const m of s.monsters) {
    const e: ReelEntityFrame = {
      id: m.id, kind: 'monster', pos: { x: r3(m.pos.x), y: r3(m.pos.y), z: r3(m.pos.z) }, yaw: r3(m.yaw), pitch: 0,
      monsterKind: m.kind, pose: m.pose, headYaw: r3(m.headYaw), headPitch: r3(m.headPitch),
    };
    if (m.variant !== undefined) e.variant = m.variant;
    if (m.disguise) e.disguise = { ...m.disguise };
    entities.push(e);
  }
  return { t: r3(s.time), entities };
}

/** Index of the last frame with t <= time (-1 before the first). Frames are sorted by t. */
export function frameIndexAt(frames: readonly ReelFrame[], time: number): number {
  let lo = 0, hi = frames.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t <= time) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Copy of an entity frame (the caller may keep it across samples). */
function cloneEntity(e: ReelEntityFrame): ReelEntityFrame {
  return { ...e, pos: { ...e.pos }, disguise: e.disguise ? { ...e.disguise } : e.disguise };
}

/**
 * Every entity at `time`: interpolated between the frames around it. An entity missing from the next frame keeps
 * its last pose; one that appears only in the next frame is not shown yet. Gaps longer than maxGapS are not
 * interpolated (the clip windows are disjoint stretches of one round).
 */
export function sampleFrames(frames: readonly ReelFrame[], time: number, maxGapS = 0.5): Map<string, ReelEntityFrame> {
  const out = new Map<string, ReelEntityFrame>();
  if (!frames.length) return out;
  let i = frameIndexAt(frames, time);
  if (i < 0) i = 0;
  const a = frames[i];
  const b = frames[i + 1];
  const span = b ? b.t - a.t : 0;
  const f = b && span > 0 && span <= maxGapS ? Math.max(0, Math.min(1, (time - a.t) / span)) : 0;
  for (const ea of a.entities) {
    const e = cloneEntity(ea);
    const eb = f > 0 ? b!.entities.find((x) => x.id === ea.id) : undefined;
    if (eb) {
      e.pos.x = ea.pos.x + (eb.pos.x - ea.pos.x) * f;
      e.pos.y = ea.pos.y + (eb.pos.y - ea.pos.y) * f;
      e.pos.z = ea.pos.z + (eb.pos.z - ea.pos.z) * f;
      e.yaw = lerpAngle(ea.yaw, eb.yaw, f);
      e.pitch = ea.pitch + (eb.pitch - ea.pitch) * f;
      if (ea.headYaw !== undefined && eb.headYaw !== undefined) e.headYaw = lerpAngle(ea.headYaw, eb.headYaw, f);
      if (ea.headPitch !== undefined && eb.headPitch !== undefined) e.headPitch = ea.headPitch + (eb.headPitch - ea.headPitch) * f;
    }
    out.set(e.id, e);
  }
  return out;
}

/** Horizontal speed of an entity around `time` from the frames (m/s; 0 when unknown). */
export function speedAt(frames: readonly ReelFrame[], id: string, time: number, maxGapS = 0.5): number {
  let i = frameIndexAt(frames, time);
  if (i < 0) i = 0;
  const a = frames[i], b = frames[i + 1];
  if (!a || !b || b.t - a.t <= 0 || b.t - a.t > maxGapS) return 0;
  const ea = a.entities.find((x) => x.id === id), eb = b.entities.find((x) => x.id === id);
  if (!ea || !eb) return 0;
  return Math.hypot(eb.pos.x - ea.pos.x, eb.pos.z - ea.pos.z) / (b.t - a.t);
}

/**
 * Who is inside which hide spot, from the reel's 'hide' events (GameEvent { e: 'hide', id, occupant }) applied in
 * time order. ReelEntityFrame carries no hiddenIn: the reel needs this to film a clip from inside a wardrobe at the
 * spot's eye (the Sim scores it there) and to keep hidden players out of the picture.
 */
export class HideTracker {
  private byPlayer = new Map<string, string>();
  private bySpot = new Map<string, string>();

  /** A 'hide' event: `occupant` (null = the spot is empty now) is inside `spot`. */
  apply(spot: string, occupant: string | null): void {
    const prev = this.bySpot.get(spot);
    if (prev !== undefined && this.byPlayer.get(prev) === spot) this.byPlayer.delete(prev);
    if (occupant === null) { this.bySpot.delete(spot); return; }
    // one body is in one place: a player seen in a new spot has left the old one
    const old = this.byPlayer.get(occupant);
    if (old !== undefined) this.bySpot.delete(old);
    this.bySpot.set(spot, occupant);
    this.byPlayer.set(occupant, spot);
  }

  /** The hide spot a player is in (null = not hidden). */
  of(player: string): string | null { return this.byPlayer.get(player) ?? null; }

  /** Spots occupied now (for the level view's occupied look). */
  spots(): string[] { return [...this.bySpot.keys()]; }

  clear(): void { this.byPlayer.clear(); this.bySpot.clear(); }
}
