// Replay log (pure): 10 Hz frames of every player and monster plus the discrete events that change what a viewer
// sees, kept for the whole round. extract() cuts the windows around the top clips into a ReelData, the same shape
// the host sends in RoundResult.reel (sim/reel.ts), with the same PRELUDE: at each window start, the latest
// door / item / light / hide state of every entity that changed before it (the round's 'full' state counts), so a
// window starts with the doors as they were then, not as the round left them. The client records its own log from
// the snapshots and events it receives, so a reel plays even when the host's RoundResult carries no reel.
import type { ClipRef, FloorId, GameEvent, ReelData, ReelFrame, RosterEntry, Snapshot } from '../sim/types';
import { frameFromSnapshot } from './frames';

/** Events a reel viewer needs (doors swing, lights die, items move, someone hides, scares play). */
const KEEP: ReadonlySet<GameEvent['e']> = new Set<GameEvent['e']>(['door', 'light', 'item', 'hide', 'scare', 'downed', 'revived', 'caught', 'escaped', 'ping']);
/** Kinds whose latest state is replayed at a window start (one per entity id). */
const STATE: ReadonlySet<GameEvent['e']> = new Set<GameEvent['e']>(['door', 'item', 'light', 'hide']);

export function stateKey(ev: GameEvent): string | null {
  switch (ev.e) {
    case 'door': return `door|${ev.door.id}`;
    case 'item': return `item|${ev.item.id}`;
    case 'light': return `light|${ev.light.id}`;
    case 'hide': return `hide|${ev.id}`;
    default: return null;
  }
}

/** The state events a 'full' message stands for (the round's state when this client got it). */
export function fullToEvents(ev: Extract<GameEvent, { e: 'full' }>): GameEvent[] {
  const st = ev.state;
  return [
    ...st.doors.map((door): GameEvent => ({ e: 'door', door: { ...door } })),
    ...st.items.map((item): GameEvent => ({ e: 'item', item: { ...item, pos: { ...item.pos } } })),
    ...st.lights.map((light): GameEvent => ({ e: 'light', light: { ...light } })),
    ...st.hide.map((h): GameEvent => ({ e: 'hide', id: h.id, occupant: h.occupant })),
  ];
}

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

  /** Feed a discrete event at sim time t (events the reel does not use are ignored; 'full' becomes state events). */
  pushEvent(t: number, ev: GameEvent): void {
    if (ev.e === 'full') { for (const x of fullToEvents(ev)) this.events.push({ t, ev: x }); return; }
    if (KEEP.has(ev.e)) this.events.push({ t, ev });
  }

  /** Bytes of the log as JSON (what the M4 budget measures). */
  bytes(): number { return JSON.stringify({ f: this.frames, e: this.events }).length; }

  clear(): void { this.frames.length = 0; this.events.length = 0; this.nextT = -Infinity; this.lastT = -Infinity; }

  /**
   * Frames and events covering every clip window [t0 - padS, t1 + padS] (overlapping windows merged), each window
   * opened by its prelude: the latest state event of every door / item / light / hide spot from before it, stamped
   * with the window start.
   */
  extract(clips: readonly ClipRef[], meta: { seed: number; floor: FloorId; roster: RosterEntry[] }, padS = 1): ReelData {
    const wins = windows(clips, padS);
    const inside = (t: number) => wins.some(([a, b]) => t >= a && t <= b);
    // events arrive in order, but the time stamp is the newest snapshot's: keep them in time order, stably
    const log = this.events.map((e, i) => ({ ...e, i })).sort((x, y) => x.t - y.t || x.i - y.i);
    const events: Array<{ t: number; ev: GameEvent }> = [];
    for (const [a, b] of wins) {
      const latest = new Map<string, GameEvent>();
      for (const e of log) {
        if (e.t >= a) break;
        const k = STATE.has(e.ev.e) ? stateKey(e.ev) : null;
        if (k) latest.set(k, e.ev);
      }
      for (const k of [...latest.keys()].sort()) events.push({ t: a, ev: latest.get(k)! });
      for (const e of log) if (e.t >= a && e.t <= b) events.push({ t: e.t, ev: e.ev });
    }
    return {
      seed: meta.seed, floor: meta.floor, hz: this.hz,
      frames: this.frames.filter((f) => inside(f.t)),
      events,
      roster: meta.roster.map((r) => ({ ...r, gear: [...r.gear] })),
    };
  }
}

/**
 * The first state event of every door / item / light / hide spot in a log (this client's: the round's 'full' state
 * as it first arrived): what the reel resets the level to before replaying a clip's events from the start.
 */
export function firstStates(events: ReadonlyArray<{ t: number; ev: GameEvent }>): GameEvent[] {
  const seen = new Set<string>();
  const out: GameEvent[] = [];
  for (const { ev } of events) {
    const k = STATE.has(ev.e) ? stateKey(ev) : null;
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(ev);
  }
  return out;
}

/** Clip windows padded by padS (never before 0), merged where they overlap, sorted by time. */
export function windows(clips: readonly ClipRef[], padS: number): Array<[number, number]> {
  const w = clips.map((c): [number, number] => [Math.max(0, c.t0 - padS), c.t1 + padS]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [];
  for (const x of w) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([x[0], x[1]]);
  }
  return out;
}

/** True when a ReelData has frames for at least one of the clips (a reel without frames shows nothing). */
export function reelCovers(data: ReelData | undefined | null, clip: ClipRef): boolean {
  if (!data) return false;
  return data.frames.some((f) => f.t >= clip.t0 && f.t <= clip.t1 && f.entities.some((e) => e.id === clip.player));
}
