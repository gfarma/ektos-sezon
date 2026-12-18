// The replay recorder (M4, BRIEF §8 "a lightweight replay log of the whole round on the host"). Inside the Sim:
//  - frames at objectives.json reel.hz (10 Hz) of every survivor and every monster body, compact ReelEntityFrame
//    (positions to reel.posDecimals, angles to reel.angleDecimals; DEFAULT VALUES ARE OMITTED: gait 'idle',
//    stance 'stand', life 'alive', flashlight/camcorder false, pitch/headYaw/headPitch 0, variant 0, disguise null),
//    kept in a ring buffer sized for the whole round (duration + closing);
//  - the discrete GameEvents sent to everyone that change what a viewer sees (doors, lights, items, hide spots, scares,
//    catches, downs, revives, pings, abilities, phases), time-stamped.
// At round end build() returns ReelData for the top clips: the frames of every window t0 - padS .. t1 + padS
// (overlapping windows merged), the events inside the windows, and at each window start a PRELUDE: the latest
// door/light/item/hide state of every entity that changed before the window, stamped with the window start, so a
// reel player that rebuilds the level from the seed starts each window in the right state.
import type {
  ClipRef, FloorId, GameEvent, MonsterSnap, PlayerSnap, ReelData, ReelEntityFrame, ReelFrame, RosterEntry,
} from './types';
import { REEL } from './params';

/** Events a reel viewer needs (everything else is HUD, network or hunter-only). */
const REEL_EVENTS: ReadonlySet<GameEvent['e']> = new Set<GameEvent['e']>([
  'phase', 'door', 'item', 'light', 'hide', 'downed', 'reviveHit', 'revived', 'dragged', 'spectator', 'caught', 'escaped',
  'ping', 'scare', 'ability',
]);
/** Kinds whose latest state is replayed at a window start (one per entity id). */
const STATE_EVENTS: ReadonlySet<GameEvent['e']> = new Set<GameEvent['e']>(['door', 'item', 'light', 'hide']);

const rp = (v: number) => { const k = 10 ** REEL.posDecimals; return Math.round(v * k) / k; };
const ra = (v: number) => { const k = 10 ** REEL.angleDecimals; return Math.round(v * k) / k; };

export function playerFrame(p: PlayerSnap): ReelEntityFrame {
  const f: ReelEntityFrame = { id: p.id, kind: 'player', pos: { x: rp(p.pos.x), y: rp(p.pos.y), z: rp(p.pos.z) }, yaw: ra(p.yaw), pitch: ra(p.pitch) };
  if (p.gait !== 'idle') f.gait = p.gait;
  if (p.stance !== 'stand') f.stance = p.stance;
  if (p.life !== 'alive') f.life = p.life;
  if (p.flashlight) f.flashlight = true;
  if (p.camcorder) f.camcorder = true;
  return f;
}

export function monsterFrame(m: MonsterSnap): ReelEntityFrame {
  const f: ReelEntityFrame = { id: m.id, kind: 'monster', pos: { x: rp(m.pos.x), y: rp(m.pos.y), z: rp(m.pos.z) }, yaw: ra(m.yaw), pitch: 0, monsterKind: m.kind };
  if (m.pose !== 'still') f.pose = m.pose;
  if (ra(m.headYaw) !== 0) f.headYaw = ra(m.headYaw);
  if (ra(m.headPitch) !== 0) f.headPitch = ra(m.headPitch);
  if (m.variant) f.variant = m.variant;
  if (m.disguise) f.disguise = { ...m.disguise };
  return f;
}

export interface ReelMeta { seed: number; floor: FloorId; roster: RosterEntry[] }

export class ReelRecorder {
  readonly hz = REEL.hz;
  private readonly ring: Array<ReelFrame | null>;
  private head = 0; // next write index
  private count = 0;
  private nextT = 0;
  private readonly events: Array<{ t: number; ev: GameEvent }> = [];

  /** capacitySeconds: the longest round (duration + closing); older frames are overwritten beyond it. */
  constructor(capacitySeconds: number) {
    this.ring = new Array<ReelFrame | null>(Math.max(1, Math.ceil(capacitySeconds * REEL.hz) + 2)).fill(null);
  }

  get frameCount(): number { return this.count; }
  get capacity(): number { return this.ring.length; }

  /** Is a frame slot due at time t (the Sim builds the entity lists only then). */
  due(t: number): boolean { return t + 1e-9 >= this.nextT; }

  /** Records a frame when the 1/hz slot is due. */
  sample(t: number, players: readonly PlayerSnap[], monsters: readonly MonsterSnap[]): void {
    if (t + 1e-9 < this.nextT) return;
    this.nextT += 1 / this.hz;
    if (this.nextT <= t) this.nextT = t + 1 / this.hz; // a long step (tests) skips slots instead of bursting
    const entities: ReelEntityFrame[] = [];
    for (const p of players) entities.push(playerFrame(p));
    for (const m of monsters) entities.push(monsterFrame(m));
    this.ring[this.head] = { t: Math.round(t * 1000) / 1000, entities };
    this.head = (this.head + 1) % this.ring.length;
    this.count = Math.min(this.count + 1, this.ring.length);
  }

  /** Every event sent to everyone; only the kinds a viewer needs are kept. */
  event(t: number, ev: GameEvent): void {
    if (REEL_EVENTS.has(ev.e)) this.events.push({ t: Math.round(t * 1000) / 1000, ev });
  }

  /** Frames oldest first. */
  frames(): ReelFrame[] {
    const out: ReelFrame[] = [];
    const n = this.ring.length;
    for (let k = 0; k < this.count; k++) {
      const f = this.ring[(this.head - this.count + k + n) % n];
      if (f) out.push(f);
    }
    return out;
  }

  /** Clip windows padded by reel.padS, merged where they overlap, sorted by time. */
  static windows(clips: readonly ClipRef[]): Array<[number, number]> {
    const w = clips.map((c): [number, number] => [Math.max(0, c.t0 - REEL.padS), c.t1 + REEL.padS]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out: Array<[number, number]> = [];
    for (const x of w) {
      const last = out[out.length - 1];
      if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
      else out.push([x[0], x[1]]);
    }
    return out;
  }

  build(clips: readonly ClipRef[], meta: ReelMeta): ReelData {
    const wins = ReelRecorder.windows(clips);
    const all = this.frames();
    const frames = all.filter((f) => wins.some(([a, b]) => f.t >= a - 1e-9 && f.t <= b + 1e-9));
    const events: Array<{ t: number; ev: GameEvent }> = [];
    for (const [a, b] of wins) {
      // prelude: latest state of each entity changed before the window
      const latest = new Map<string, GameEvent>();
      for (const e of this.events) {
        if (e.t >= a) break;
        if (!STATE_EVENTS.has(e.ev.e)) continue;
        latest.set(stateKey(e.ev), e.ev);
      }
      for (const k of [...latest.keys()].sort()) events.push({ t: Math.round(a * 1000) / 1000, ev: latest.get(k)! });
      for (const e of this.events) if (e.t >= a && e.t <= b) events.push(e);
    }
    return { seed: meta.seed, floor: meta.floor, hz: this.hz, frames, events, roster: meta.roster.map((r) => ({ ...r, gear: r.gear.slice() })) };
  }
}

function stateKey(ev: GameEvent): string {
  switch (ev.e) {
    case 'door': return `door|${ev.door.id}`;
    case 'item': return `item|${ev.item.id}`;
    case 'light': return `light|${ev.light.id}`;
    case 'hide': return `hide|${ev.id}`;
    default: return ev.e;
  }
}
