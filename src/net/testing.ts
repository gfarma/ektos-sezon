// FakeSim: a deterministic stand-in for src/sim/sim.ts with the same surface (SimLike), for net tests and the
// network sandbox page. Players move to wherever their intents say; one monster walks a circle; it emits a numbered
// 'scare' event to everyone every `eventEveryS`, a 'noise' to the hunter every `noiseEveryS`, a 'ping' per ping
// action, a 'spectator' when a player leaves, and ends after `endAfterS` with a 'roundEnd' (carrying `reel` if given).
// Like the real Sim, an ACTION can end the round between two steps (endOnHit: a 'hit' action is a hunter's grab of
// the last survivor: caught + downed + phase ended + roundEnd at once), and endNow() ends it from outside any call.
// markLoaded(pid) and startClock() (SimLike, DECISIONS 22) only record what they were told (`loaded`, `clockStarts`).
// makeTestReel builds a deterministic ReelData of a given JSON size, shaped like the host's reel (src/sim/reel.ts ReelRecorder.build).

import { Rng } from '../core/rng';
import type {
  Action, FullState, GameEvent, Intent, MonsterSnap, PingKind, PlayerId, PlayerSnap, ReelData, ReelEntityFrame, ReelFrame,
  RosterEntry, RoundResult, RoundStart, SimHost, Snapshot, Vec3,
} from '../sim/types';
import type { SimFactory, SimLike } from './session';

export interface FakeSimOptions {
  endAfterS?: number; eventEveryS?: number; noiseEveryS?: number;
  /** inflate fullState() with this many lights (exercises chunking of large reliable messages) */
  fullLights?: number;
  /** RoundResult.reel of the roundEnd (a function gets the round's start, e.g. to put the real roster in) */
  reel?: ReelData | ((start: RoundStart) => ReelData);
  /** extra fields on the monster snapshot (wave-2 MonsterSnap.variant / disguise) */
  monster?: Partial<Pick<MonsterSnap, 'variant' | 'disguise' | 'kind'>>;
  /** pings the Sim makes up (the Guest in 214 mimics a player): sent at atS as {e:'ping', from} to `to` */
  fakePings?: Array<{ atS: number; from: PlayerId; to: 'all' | 'hunter' | PlayerId; kind: PingKind; pos: Vec3 }>;
  /** called once when the round ends (the step that emits roundEnd), e.g. to timestamp it */
  onEnd?: () => void;
  /** a 'hit' action ends the round at once, inside applyAction (a hunter's grab of the last survivor) */
  endOnHit?: boolean;
  /** the last player to leave ends the round inside playerLeft (the last survivor gone) */
  endOnLastLeave?: boolean;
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
  /** SimLike.markLoaded calls, in order (each player's game has loaded the round) */
  readonly loaded: PlayerId[] = [];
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
    this.monster = { id: 'm1', kind: o.start.monster, pos: { x: 10, y: 0, z: 10 }, yaw: 0, headYaw: 0, headPitch: 0, pose: 'walk', ai: 'patrol', targetId: null, controlledBy: null, dragging: null, ...(opts.monster ?? {}) };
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
    for (const fp of this.opts.fakePings ?? []) {
      if (this.time + 1e-9 >= fp.atS && this.time - dt + 1e-9 < fp.atS) this.queue.push({ to: fp.to, ev: { e: 'ping', from: fp.from, kind: fp.kind, pos: { ...fp.pos } } });
    }
    if (this.opts.endAfterS !== undefined && this.time + 1e-9 >= this.opts.endAfterS) this.end(false);
  }

  /** The round ends now (phase ended + roundEnd; monsterWon: a catch ended it). No-op once ended. */
  private end(monsterWon: boolean): void {
    if (this.ended) return;
    this.ended = true;
    const stats: RoundResult['stats'] = {};
    for (const id of this.players.keys()) stats[id] = { shots: 0, downs: 0, revives: 0, timeAlive: this.time, escaped: !monsterWon, points: 100, itemsDelivered: 0 };
    this.result = { outcome: monsterWon ? 'none_escaped' : 'all_escaped', shotDone: false, stats, clips: [], monsterWon };
    const reel = this.opts.reel;
    if (reel) this.result.reel = typeof reel === 'function' ? reel(this.start) : reel;
    this.phase = 'ended';
    this.queue.push({ to: 'all', ev: { e: 'phase', phase: 'ended' } }, { to: 'all', ev: { e: 'roundEnd', result: this.result } });
    this.opts.onEnd?.();
  }

  /** Ends the round from outside step(), applyAction() and playerLeft() (the session's tick must still deliver it). */
  endNow(): void { this.end(false); }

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

  markLoaded(pid: PlayerId): void { if (!this.loaded.includes(pid)) this.loaded.push(pid); }
  /** SimLike.startClock calls (the session's wait hit net.json loadHoldMaxS), with who was loaded then */
  readonly clockStarts: PlayerId[][] = [];
  startClock(): void { this.clockStarts.push([...this.loaded]); }

  applyAction(pid: PlayerId, action: Action): void {
    this.actionsApplied.push({ pid, action });
    if (action.a === 'ping') this.queue.push({ to: 'all', ev: { e: 'ping', from: pid, kind: action.kind, pos: action.pos } });
    if (action.a === 'hit' && this.opts.endOnHit && !this.ended) {
      const victim = action.target;
      this.queue.push({ to: 'all', ev: { e: 'caught', id: victim, by: this.monster.id } }, { to: 'all', ev: { e: 'downed', id: victim, by: this.monster.id, downs: 1, needed: 0 } });
      const v = this.players.get(victim);
      if (v) v.life = 'downed';
      this.end(true);
    }
  }

  private phase: 'play' | 'ended' = 'play';

  snapshot(): Snapshot {
    return {
      tick: this.tick, time: this.time, phase: this.phase, timeLeft: Math.max(0, this.start.durationSeconds - this.time),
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
    if (this.opts.endOnLastLeave && this.players.size <= 1) this.end(false);
  }
}

/** A SimFactory that records every FakeSim it builds (tests inspect `built`). */
export function fakeSimFactory(opts: FakeSimOptions = {}): SimFactory & { built: FakeSim[] } {
  const built: FakeSim[] = [];
  const make: SimFactory = (o) => { const s = new FakeSim(o, opts); built.push(s); return s; };
  return Object.assign(make, { built });
}

// ───────────────────────────── synthetic reel ─────────────────────────────

export interface TestReelOptions {
  /** stop adding frames once JSON.stringify(reel) reaches this many chars (default 400 000) */
  plainChars?: number;
  /** or a fixed number of 10 Hz frames */
  frames?: number;
  players?: number;
  /** extra monster bodies (mannequins: variant per body); the first monster is a disguised Guest in 214 */
  mannequins?: number;
  seed?: number;
  roster?: RosterEntry[];
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** A deterministic ReelData shaped like src/sim/reel.ts ReelRecorder.build() output, at the finest precision the codec
 *  keeps exactly (positions mm, angles mrad, times ms; the host currently rounds to 2 decimals). Greek names, so
 *  multi-byte UTF-8 crosses the wire; door/light/ping events every second. */
export function makeTestReel(o: TestReelOptions = {}): ReelData {
  const rng = new Rng(o.seed ?? 214);
  const nP = o.players ?? 4;
  const roster: RosterEntry[] = o.roster ?? Array.from({ length: nP }, (_, i) => ({
    id: `p${i + 1}`, name: ['\u039c\u03b1\u03c1\u03af\u03b1', 'Nikos', '\u0393\u03b9\u03ce\u03c1\u03b3\u03bf\u03c2', 'Eleni'][i % 4], outfit: ['default', 'raincoat', 'hoodie', 'coat'][i % 4], gear: i === 1 ? ['lamp_plus'] : [], role: 'survivor' as const,
  }));
  const reel: ReelData = { seed: o.seed ?? 214, floor: 'rooms', hz: 10, frames: [], events: [], roster };
  const GA = ['idle', 'sneak', 'walk', 'run'] as const;
  const limit = o.plainChars ?? 400_000;
  let size = JSON.stringify(reel).length;
  for (let f = 0; o.frames !== undefined ? f < o.frames : size < limit; f++) {
    const t = r3(12.3 + f / 10 + Math.floor(f / 120) * 20); // clip windows of 12 s with gaps between them
    const entities: ReelEntityFrame[] = roster.map((r, i) => ({
      id: r.id, kind: 'player', pos: { x: r3(20 + i * 2 + Math.cos(f / 17 + i) * 6), y: r3(i === 3 ? 0.012 : 0), z: r3(-14 + Math.sin(f / 13 + i) * 5) },
      yaw: r3(Math.sin(f / 9 + i) * 3.1), pitch: r3(rng.float(-0.6, 0.4)), gait: GA[(f >> 3) % 4], stance: f % 40 < 6 ? 'crouch' : 'stand',
      life: f % 200 < 190 ? 'alive' : 'downed', flashlight: (f + i) % 50 < 40, camcorder: (f + i) % 30 < 12,
    }));
    entities.push({
      id: 'm1', kind: 'monster', pos: { x: r3(30 + Math.cos(f / 25) * 8), y: 0, z: r3(-10 + Math.sin(f / 25) * 8) }, yaw: r3(f / 25 + 1.5708), pitch: 0,
      monsterKind: 'guest214', pose: f % 60 < 50 ? 'walk' : 'still', headYaw: r3(Math.sin(f / 7) * 0.8), headPitch: r3(-0.1),
      disguise: f % 100 < 70 ? { outfit: 'raincoat', name: roster[1 % roster.length].name } : null,
    });
    for (let k = 0; k < (o.mannequins ?? 0); k++) {
      entities.push({ id: `m${k + 2}`, kind: 'monster', pos: { x: r3(5 + k * 2.5), y: 0, z: r3(4 + (f % 30 === 0 ? rng.float(0, 2) : 0)) }, yaw: r3(k * 0.7), pitch: 0, monsterKind: 'mannequins', pose: 'frozen', headYaw: 0, headPitch: 0, variant: k % 6 });
    }
    const frame: ReelFrame = { t, entities };
    reel.frames.push(frame);
    if (f % 10 === 0) {
      reel.events.push({ t, ev: { e: 'door', door: { id: `door:${f % 37}`, open: f % 20 === 0, locked: false, by: 'p2' } } });
      reel.events.push({ t, ev: { e: 'light', light: { id: `light:${f % 23}`, mode: f % 30 === 0 ? 'flicker' : 'on' } } });
      if (f % 50 === 0) reel.events.push({ t, ev: { e: 'ping', from: 'p2', kind: 'here', pos: { x: 3, y: 0, z: 4 } } });
    }
    size += JSON.stringify(frame).length + 1;
  }
  return reel;
}
