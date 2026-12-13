// FakeSim: a deterministic stand-in for src/sim/sim.ts with the same surface (SimLike), for net tests and the
// network sandbox page. Players move to wherever their intents say; one monster walks a circle; it emits a numbered
// 'scare' event to everyone every `eventEveryS`, a 'noise' to the hunter every `noiseEveryS`, a 'ping' per ping
// action, a 'spectator' when a player leaves, and ends after `endAfterS` with a 'roundEnd'.

import type {
  Action, FullState, GameEvent, Intent, MonsterSnap, PlayerId, PlayerSnap, RoundResult, RoundStart, SimHost, Snapshot,
} from '../sim/types';
import type { SimFactory, SimLike } from './session';

export interface FakeSimOptions {
  endAfterS?: number; eventEveryS?: number; noiseEveryS?: number;
  /** inflate fullState() with this many lights (exercises chunking of large reliable messages) */
  fullLights?: number;
}

export class FakeSim implements SimLike {
  ended = false;
  result: RoundResult | null = null;
  readonly start: RoundStart;
  tick = 0;
  time = 0;
  readonly intentsApplied = new Map<PlayerId, number>(); // pid → last intent seq
  readonly actionsApplied: Array<{ pid: PlayerId; action: Action }> = [];
  readonly left: PlayerId[] = [];
  private players = new Map<PlayerId, PlayerSnap>();
  private monster: MonsterSnap;
  private queue: Array<{ to: 'all' | 'hunter' | PlayerId; ev: GameEvent }> = [];
  private eventSerial = 0;
  private nextEvent: number;
  private nextNoise: number;

  constructor(o: { start: RoundStart; host: SimHost }, private opts: FakeSimOptions = {}) {
    this.start = o.start;
    o.start.roster.forEach((r, i) => {
      this.players.set(r.id, {
        id: r.id, pos: { x: 2 + i, y: 0, z: 2 }, yaw: 0, pitch: 0, stance: 'stand', gait: 'idle', life: 'alive', role: r.role,
        flashlight: false, flashFlicker: false, camcorder: false, hiddenIn: null, carrying: [], flashBattery: 1, camBattery: 1,
        stamina: 1, reviveProgress: 0, reviveNeeded: 0, bleedout: 1, downs: 0,
      });
    });
    this.monster = { id: 'm1', kind: o.start.monster, pos: { x: 10, y: 0, z: 10 }, yaw: 0, headYaw: 0, headPitch: 0, pose: 'walk', ai: 'patrol', targetId: null, controlledBy: null, dragging: null };
    this.nextEvent = opts.eventEveryS ?? 1;
    this.nextNoise = opts.noiseEveryS ?? 2;
    this.queue.push({ to: 'all', ev: { e: 'phase', phase: 'arrival' } });
  }

  step(dt: number): void {
    if (this.ended) return;
    this.tick++;
    this.time = this.tick * dt;
    const a = this.time * 0.5;
    this.monster.pos = { x: 10 + 4 * Math.cos(a), y: 0, z: 10 + 4 * Math.sin(a) };
    this.monster.yaw = a + Math.PI / 2;
    if (this.time + 1e-9 >= this.nextEvent) {
      this.nextEvent += this.opts.eventEveryS ?? 1;
      this.queue.push({ to: 'all', ev: { e: 'scare', kind: 'fake', params: { n: ++this.eventSerial } } });
    }
    if (this.time + 1e-9 >= this.nextNoise) {
      this.nextNoise += this.opts.noiseEveryS ?? 2;
      this.queue.push({ to: 'hunter', ev: { e: 'noise', pos: { x: 1, y: 0, z: 1 }, radius: 5, kind: 'step_walk', src: 'world' } });
    }
    if (this.opts.endAfterS !== undefined && this.time + 1e-9 >= this.opts.endAfterS) {
      this.ended = true;
      const stats: RoundResult['stats'] = {};
      for (const id of this.players.keys()) stats[id] = { shots: 0, downs: 0, revives: 0, timeAlive: this.time, escaped: true, points: 100, itemsDelivered: 0 };
      this.result = { outcome: 'all_escaped', shotDone: false, stats, clips: [], monsterWon: false };
      this.queue.push({ to: 'all', ev: { e: 'phase', phase: 'ended' } }, { to: 'all', ev: { e: 'roundEnd', result: this.result } });
    }
  }

  applyIntent(pid: PlayerId, i: Intent): void {
    const p = this.players.get(pid);
    if (!p) return;
    p.pos = { ...i.pos };
    p.yaw = i.yaw;
    p.pitch = i.pitch;
    p.stance = i.stance;
    p.gait = i.gait;
    p.flashlight = i.flashlight;
    p.camcorder = i.camcorder;
    this.intentsApplied.set(pid, i.seq);
  }

  applyAction(pid: PlayerId, action: Action): void {
    this.actionsApplied.push({ pid, action });
    if (action.a === 'ping') this.queue.push({ to: 'all', ev: { e: 'ping', from: pid, kind: action.kind, pos: action.pos } });
  }

  snapshot(): Snapshot {
    return {
      tick: this.tick, time: this.time, phase: this.ended ? 'ended' : 'play', timeLeft: Math.max(0, this.start.durationSeconds - this.time),
      players: [...this.players.values()].map((p) => ({ ...p, pos: { ...p.pos }, carrying: [...p.carrying] })),
      monsters: [{ ...this.monster, pos: { ...this.monster.pos } }], tension: 0.25,
    };
  }

  fullState(): FullState {
    return {
      doors: [{ id: 'door:1', open: false, locked: false, by: null }], items: [],
      lights: Array.from({ length: this.opts.fullLights ?? 1 }, (_, i) => ({ id: `light:${i + 1}`, mode: i % 3 ? 'on' : 'flicker' })), hide: [],
      objective: {
        exit: { kind: 'fuses', itemKind: 'fuse', required: 3, inserted: 0, targetId: 'panel:1', open: false },
        shot: { kind: 'monster_close', params: {}, progress: 0, done: false, by: null },
      },
    };
  }

  drainEvents(): Array<{ to: 'all' | 'hunter' | PlayerId; ev: GameEvent }> {
    const q = this.queue;
    this.queue = [];
    return q;
  }

  playerLeft(pid: PlayerId): void {
    this.left.push(pid);
    this.players.delete(pid);
    this.queue.push({ to: 'all', ev: { e: 'spectator', id: pid } });
  }
}

/** A SimFactory that records every FakeSim it builds (tests inspect `built`). */
export function fakeSimFactory(opts: FakeSimOptions = {}): SimFactory & { built: FakeSim[] } {
  const built: FakeSim[] = [];
  const make: SimFactory = (o) => { const s = new FakeSim(o, opts); built.push(s); return s; };
  return Object.assign(make, { built });
}
