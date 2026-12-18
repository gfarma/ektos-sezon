// Replay log (pure): 10 Hz frames of every player and monster plus the discrete events that change what a viewer
// sees, kept for the whole round. extract() cuts the windows around the top clips into a ReelData, the same shape
// the host sends in RoundResult.reel. The client records its own log from the snapshots it receives, so a reel
// plays even when the host's RoundResult carries no reel.
import type { ClipRef, FloorId, GameEvent, ReelData, ReelFrame, RosterEntry, Snapshot } from '../sim/types';
import { frameFromSnapshot } from './frames';

/** Events a reel viewer needs (doors swing, lights die, items move, scares play). */
const KEEP: ReadonlySet<GameEvent['e']> = new Set<GameEvent['e']>(['door', 'light', 'item', 'scare', 'downed', 'revived', 'caught', 'escaped', 'ping']);

export class ReplayRecorder {
  readonly frames: ReelFrame[] = [];
  readonly events: Array<{ t: number; ev: GameEvent }> = [];
  private nextT = -Infinity;
  private lastT = -Infinity;

  /** @param hz frames per second of sim time (snapshots arriving faster are thinned, never interpolated) */
  constructor(readonly hz: number) {}

  /** Feed a snapshot; one frame is kept per 1/hz of sim time (the first snapshot at or after each boundary). */
  pushSnapshot(s: Snapshot): void {
    if (!(s.time > this.lastT)) return; // out of order or duplicate
    this.lastT = s.time;
    if (s.time + 1e-9 < this.nextT) return;
    this.frames.push(frameFromSnapshot(s));
    const step = 1 / this.hz;
    this.nextT = this.nextT === -Infinity ? s.time + step : Math.max(this.nextT + step, s.time + step * 0.5);
  }

  /** Feed a discrete event at sim time t (events the reel does not use are ignored). */
  pushEvent(t: number, ev: GameEvent): void {
    if (KEEP.has(ev.e)) this.events.push({ t, ev });
  }

  /** Bytes of the log as JSON (what the M4 budget measures). */
  bytes(): number { return JSON.stringify({ f: this.frames, e: this.events }).length; }

  clear(): void { this.frames.length = 0; this.events.length = 0; this.nextT = -Infinity; this.lastT = -Infinity; }

  /** Frames and events covering every clip window [t0 - padS, t1 + padS]. */
  extract(clips: readonly ClipRef[], meta: { seed: number; floor: FloorId; roster: RosterEntry[] }, padS = 1): ReelData {
    const inside = (t: number) => clips.some((c) => t >= c.t0 - padS && t <= c.t1 + padS);
    return {
      seed: meta.seed, floor: meta.floor, hz: this.hz,
      frames: this.frames.filter((f) => inside(f.t)),
      events: this.events.filter((e) => inside(e.t)),
      roster: meta.roster.map((r) => ({ ...r, gear: [...r.gear] })),
    };
  }
}

/** True when a ReelData has frames for at least one of the clips (a reel without frames shows nothing). */
export function reelCovers(data: ReelData | undefined | null, clip: ClipRef): boolean {
  if (!data) return false;
  return data.frames.some((f) => f.t >= clip.t0 && f.t <= clip.t1 && f.entities.some((e) => e.id === clip.player));
}
