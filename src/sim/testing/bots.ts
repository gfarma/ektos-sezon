// Headless bot harness: bots act like clients (predict their own body with the shared collision, send Intents at the
// sim rate and Actions on events), the harness steps the Sim at 30 Hz as fast as the CPU allows.
import { Rng } from '../../core/rng';
import type {
  Action, AIMemory, GameEvent, Gait, Intent, PingKind, PlayerId, RoundStart, SimHost, Stance, Vec3,
} from '../types';
import type { SimCore, OutEvent } from '../simcore';
import { TUNING } from '../params';
import { dist2, yawOfDir, yawTo } from '../geom';
import { filmPoint } from '../objective';

export interface BotCtx { sim: SimCore; pid: PlayerId; dt: number; rng: Rng; events: readonly GameEvent[] }
export interface BotOut { intent: Intent | null; actions: Action[] }
export interface Bot { think(ctx: BotCtx): BotOut }

const P = TUNING.player;

export function makeStart(o: { seed: number; players?: number; solo?: boolean; durationSeconds?: number; monster?: RoundStart['monster'] }): RoundStart {
  const n = o.players ?? 1;
  const roster = Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `Bot${i + 1}`, outfit: 'default', gear: [], role: 'survivor' as const }));
  return {
    seed: o.seed, floor: 'lobby', mode: 'coop', monster: o.monster ?? 'clerk', roster, solo: o.solo ?? n === 1,
    durationSeconds: o.durationSeconds ?? TUNING.round.durationSeconds,
  };
}

export function memoryHost(initial?: AIMemory): SimHost & { saved: AIMemory[] } {
  let mem: AIMemory = initial ?? { hideKindUse: {}, zoneUse: {}, rounds: 0 };
  const saved: AIMemory[] = [];
  return {
    saved,
    loadAIMemory: () => JSON.parse(JSON.stringify(mem)),
    saveAIMemory: (m) => { mem = JSON.parse(JSON.stringify(m)); saved.push(mem); },
  };
}

/** Base: follows a nav path with collision prediction, opens closed doors in the way, faces where it walks. */
export abstract class BotBase implements Bot {
  seq = 0;
  gait: Gait = 'walk';
  stance: Stance = 'stand';
  flashlight = false;
  camcorder = false;
  holdBreath = false;
  yaw = 0;
  pitch = 0;
  lookAt: Vec3 | null = null;
  protected path: Vec3[] = [];
  protected pathGoal: Vec3 | null = null;
  protected repathT = 0;
  protected nextPos: Vec3 | null = null;
  protected doorT = 0;
  protected stuckT = 0;

  abstract decide(ctx: BotCtx): Action[];

  think(ctx: BotCtx): BotOut {
    const p = ctx.sim.players.get(ctx.pid);
    if (!p) return { intent: null, actions: [] };
    this.nextPos = null;
    const actions = this.decide(ctx);
    const pos = this.nextPos ?? p.pos;
    if (this.lookAt) { this.yaw = yawTo(p.hiddenIn ? pos : p.pos, this.lookAt); }
    const intent: Intent = {
      seq: ++this.seq, pos: { ...pos }, yaw: this.yaw, pitch: this.pitch, stance: this.stance,
      gait: this.nextPos && dist2(this.nextPos, p.pos) > 1e-4 ? this.gait : 'idle',
      flashlight: this.flashlight, camcorder: this.camcorder, holdBreath: this.holdBreath,
    };
    return { intent, actions };
  }

  protected speedFor(ctx: BotCtx): number {
    const p = ctx.sim.players.get(ctx.pid)!;
    if (this.stance === 'crouch' || this.gait === 'sneak') return P.speedSneak;
    if (this.gait === 'run' && !p.exhausted && p.stamina > 0) return P.speedRun;
    return P.speedWalk;
  }

  /** Walk one tick toward goal. Returns 'arrived' within tol. Pushes a 'use' action for a closed door in the way. */
  protected walkTo(ctx: BotCtx, goal: Vec3, actions: Action[], tol = 0.5): 'moving' | 'arrived' | 'blocked' {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    if (p.hiddenIn || p.life !== 'alive') return 'blocked';
    if (dist2(p.pos, goal) <= tol) { this.path = []; return 'arrived'; }
    this.repathT -= ctx.dt;
    if (!this.pathGoal || dist2(this.pathGoal, goal) > 0.4 || !this.path.length || this.repathT <= 0) {
      this.path = sim.nav.findPath(p.pos, goal) ?? [];
      this.pathGoal = { ...goal };
      this.repathT = 1.0;
      if (!this.path.length) return 'blocked';
    }
    while (this.path.length && dist2(p.pos, this.path[0]) < 0.25) this.path.shift();
    const wp = this.path[0] ?? goal;
    const dx = wp.x - p.pos.x, dz = wp.z - p.pos.z;
    const d = Math.hypot(dx, dz);
    if (d < 1e-6) return 'moving';
    const step = Math.min(this.speedFor(ctx) * ctx.dt, d);
    const res = sim.collision.moveCapsule(p.pos, { x: (dx / d) * step, y: 0, z: (dz / d) * step }, P.radius, this.stance === 'crouch' ? P.crouchHeight : P.height);
    this.nextPos = res.pos;
    if (!this.lookAt) this.yaw = yawOfDir(dx, dz);
    const moved = dist2(res.pos, p.pos);
    if (moved < step * 0.3) {
      this.stuckT += ctx.dt;
      // a closed door in the way: use it
      this.doorT -= ctx.dt;
      if (this.doorT <= 0) {
        const door = sim.doors.find((q) => !q.open && !q.locked && dist2(q.def.pos, p.pos) < 1.4);
        if (door) { actions.push({ a: 'use', id: door.def.id }); this.doorT = 0.6; }
      }
      if (this.stuckT > 1.5) { this.stuckT = 0; this.path = []; this.repathT = 0; return 'blocked'; }
    } else this.stuckT = 0;
    return 'moving';
  }
}

export class IdleBot extends BotBase {
  constructor(o: { flashlight?: boolean; yaw?: number; stance?: Stance; lookAt?: Vec3 } = {}) {
    super();
    this.flashlight = !!o.flashlight; this.yaw = o.yaw ?? 0; this.stance = o.stance ?? 'stand'; this.lookAt = o.lookAt ?? null;
    this.gait = 'idle';
  }
  decide(): Action[] { return []; }
}

export type ScriptStep =
  | { goto: Vec3; gait?: Gait; stance?: Stance; tol?: number }
  | { wait: number }
  | { act: Action }
  | { set: Partial<Pick<BotBase, 'flashlight' | 'camcorder' | 'holdBreath' | 'gait' | 'stance' | 'yaw' | 'pitch' | 'lookAt'>> }
  | { until: (ctx: BotCtx) => boolean; timeout?: number };

/** Executes a fixed list of steps (deterministic scripted intents). */
export class ScriptBot extends BotBase {
  i = 0;
  private t = 0;
  constructor(public steps: ScriptStep[]) { super(); }
  get done(): boolean { return this.i >= this.steps.length; }
  decide(ctx: BotCtx): Action[] {
    const actions: Action[] = [];
    for (let guard = 0; guard < 8 && this.i < this.steps.length; guard++) {
      const s = this.steps[this.i];
      if ('goto' in s) {
        if (s.gait) this.gait = s.gait;
        if (s.stance) this.stance = s.stance;
        const r = this.walkTo(ctx, s.goto, actions, s.tol ?? 0.5);
        if (r === 'arrived') { this.i++; continue; }
        return actions;
      }
      if ('wait' in s) {
        this.t += ctx.dt;
        if (this.t >= s.wait) { this.t = 0; this.i++; continue; }
        return actions;
      }
      if ('act' in s) { actions.push(s.act); this.i++; continue; }
      if ('set' in s) { Object.assign(this, s.set); this.i++; continue; }
      if ('until' in s) {
        this.t += ctx.dt;
        if (s.until(ctx) || (s.timeout !== undefined && this.t >= s.timeout)) { this.t = 0; this.i++; continue; }
        return actions;
      }
    }
    return actions;
  }
}

/** Walks back and forth between two points forever (detection probes). Direct steps, no nav path. */
export class ShuttleBot extends BotBase {
  private toB = true;
  constructor(private a: Vec3, private b: Vec3, o: { gait: Gait; stance?: Stance; flashlight?: boolean; lookAt?: Vec3 | null; camcorder?: boolean }) {
    super();
    this.gait = o.gait; this.stance = o.stance ?? (o.gait === 'sneak' ? 'crouch' : 'stand');
    this.flashlight = !!o.flashlight; this.lookAt = o.lookAt ?? null; this.camcorder = !!o.camcorder;
  }
  decide(ctx: BotCtx): Action[] {
    const p = ctx.sim.players.get(ctx.pid)!;
    if (p.life !== 'alive' || p.hiddenIn) return [];
    const goal = this.toB ? this.b : this.a;
    const dx = goal.x - p.pos.x, dz = goal.z - p.pos.z, d = Math.hypot(dx, dz);
    if (d < 0.1) { this.toB = !this.toB; return []; }
    const step = Math.min(this.speedFor(ctx) * ctx.dt, d);
    const res = ctx.sim.collision.moveCapsule(p.pos, { x: (dx / d) * step, y: 0, z: (dz / d) * step }, P.radius, this.stance === 'crouch' ? P.crouchHeight : P.height);
    this.nextPos = res.pos;
    if (!this.lookAt) this.yaw = yawOfDir(dx, dz);
    if (dist2(res.pos, p.pos) < step * 0.3) this.toB = !this.toB;
    return [];
  }
}

/** Objective runner: picks up the real exit items, inserts them at the panel, walks out. */
export class FuseBot extends BotBase {
  constructor(o: { gait?: Gait; flashlight?: boolean } = {}) { super(); this.gait = o.gait ?? 'walk'; this.flashlight = !!o.flashlight; }
  decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    if (p.life !== 'alive') return actions;
    const ex = sim.objective.state.exit;
    if (ex.open) {
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const carried = p.carrying.filter((id) => sim.items.find((i) => i.def.id === id)?.kind === ex.itemKind).length;
    const need = ex.required - ex.inserted;
    if (carried >= need) {
      if (this.walkTo(ctx, sim.layout.panel.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.panel.id });
      return actions;
    }
    const free = sim.items.filter((i) => i.kind === ex.itemKind && !i.used && !i.heldBy)
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos) || (a.def.id < b.def.id ? -1 : 1));
    const target = free[0];
    if (!target) return actions;
    if (this.walkTo(ctx, target.pos, actions, 1.0) !== 'moving') actions.push({ a: 'use', id: target.def.id });
    return actions;
  }
}

/**
 * A plausible random player for balance baselines: wanders with mixed gaits, collects and delivers exit items,
 * revives teammates, films the monster when it is near, runs or hides when chased (holds breath when it is close),
 * pings, calls for help when downed.
 */
export class RandomBot extends BotBase {
  private goal: Vec3 | null = null;
  private goalT = 0;
  private hideId: string | null = null;
  private hiddenT = 0;
  private pingT = 0;
  private hitT = 0;
  private filmT = 0;
  private filmSpot: Vec3 | null | undefined = undefined;
  private wantsShot: boolean;
  constructor(private readonly rng: Rng) { super(); this.flashlight = rng.chance(0.6); this.wantsShot = rng.chance(0.5); }

  decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim, rng = this.rng;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    this.pingT -= ctx.dt; this.hitT -= ctx.dt; this.goalT -= ctx.dt;
    if (p.life === 'downed') {
      if (this.pingT <= 0) { actions.push({ a: 'ping', kind: 'help', pos: { ...p.pos } }); this.pingT = rng.float(6, 14); }
      return actions;
    }
    if (p.life !== 'alive') return actions;
    const m = sim.monsters[0];
    const md = m ? dist2(m.pos, p.pos) : Infinity;
    const chased = !!m && (m.ai === 'chase' || m.ai === 'stalk') && m.snapshot().targetId === ctx.pid;
    // Hidden: hold breath when it is close, leave when it is gone.
    if (p.hiddenIn) {
      this.hiddenT += ctx.dt;
      this.holdBreath = md < 6 && p.stamina > 0.05;
      if (md > 12 && this.hiddenT > rng.float(4, 10)) { actions.push({ a: 'unhide' }); this.hiddenT = 0; this.holdBreath = false; }
      return actions;
    }
    this.holdBreath = false;
    this.hiddenT = 0;
    // Film the monster when it is near and in front.
    this.camcorder = md < 9 && p.camBattery > 0.1 && rng.chance(0.9);
    this.lookAt = this.camcorder && m ? { ...m.pos, y: 1.4 } : null;
    if (this.pingT <= 0 && rng.chance(0.002)) {
      const kinds: PingKind[] = ['here', 'item', 'monster', 'hide', 'run'];
      actions.push({ a: 'ping', kind: rng.pick(kinds), pos: { ...p.pos } });
      this.pingT = 5;
    }
    // A survivor waiting to film the monster in the shot room holds still while it is in the room (film, then run).
    const shotT = sim.objective.target;
    const filmingRoom = this.wantsShot && this.filmT > 0 && !sim.objective.state.shot.done && shotT.kind === 'room'
      && !!m && sim.nav.zoneAt(m.pos)?.room === shotT.room;
    if ((chased || md < 4) && !filmingRoom) {
      this.gait = 'run';
      this.lookAt = null;
      this.camcorder = false;
      if (!this.hideId && rng.chance(0.5)) {
        const spots = sim.hides.filter((h) => !h.occupant && dist2(h.def.exit, p.pos) < 7).sort((a, b) => dist2(a.def.exit, p.pos) - dist2(b.def.exit, p.pos));
        if (spots.length) this.hideId = spots[0].def.id;
        else this.goal = this.awayFrom(ctx, m!.pos);
      } else if (!this.hideId && (!this.goal || this.goalT <= 0)) { this.goal = this.awayFrom(ctx, m!.pos); this.goalT = 3; }
    }
    if (this.hideId) {
      const h = sim.hides.find((q) => q.def.id === this.hideId)!;
      if (h.occupant && h.occupant !== ctx.pid) { this.hideId = null; return actions; }
      const r = this.walkTo(ctx, h.def.exit, actions, 1.2);
      if (r !== 'moving') { actions.push({ a: 'use', id: h.def.id }); this.hideId = null; }
      return actions;
    }
    // Revive a downed teammate nearby.
    const downed = [...sim.players.values()].filter((o) => o.id !== ctx.pid && o.life === 'downed' && !o.draggedBy && dist2(o.pos, p.pos) < 25);
    if (downed.length && !chased) {
      const t = downed[0];
      const r = this.walkTo(ctx, t.pos, actions, TUNING.revive.reviveRangeM * 0.8);
      if (r !== 'moving' && this.hitT <= 0) { actions.push({ a: 'hit', target: t.id }); this.hitT = TUNING.revive.hitCooldownS + 0.05; }
      return actions;
    }
    const ex = sim.objective.state.exit;
    if (ex.open) {
      this.gait = rng.chance(0.02) ? 'run' : this.gait;
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const carried = p.carrying.filter((id) => sim.items.find((i) => i.def.id === id)?.kind === ex.itemKind).length;
    if (carried > 0 && carried >= ex.required - ex.inserted) {
      if (this.walkTo(ctx, sim.layout.panel.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.panel.id });
      return actions;
    }
    // Some players go after the shot room (monster_in_room): wait at a filming point with a view into the room,
    // camcorder up toward the room, for a while (the director calls the monster there).
    const t = sim.objective.target;
    if (this.wantsShot && !sim.objective.state.shot.done && t.pos && t.kind === 'room') {
      if (this.filmSpot === undefined) this.filmSpot = filmPoint(sim, t.pos, 6);
      if (this.filmSpot) {
        if (this.walkTo(ctx, this.filmSpot, actions, 0.6) !== 'moving') {
          this.stance = 'crouch'; this.gait = 'sneak';
          const mInRoom = !!m && sim.nav.zoneAt(m.pos)?.room === t.room;
          this.camcorder = p.camBattery > 0.05; this.lookAt = mInRoom ? { ...m.pos, y: 1.5 } : { ...t.pos, y: 1.4 }; this.filmT += ctx.dt;
          if (this.filmT > 90) { this.wantsShot = false; this.camcorder = false; this.lookAt = null; }
        }
        return actions;
      }
    }
    // Some players go after a positional shot (anomaly / bell / elevator): stand near it and film for a while.
    if (this.wantsShot && !sim.objective.state.shot.done && t.pos && t.kind !== 'room' && t.kind !== 'zone') {
      const spot = sim.nav.nearestWalkable({ x: t.pos.x + (p.pos.x > t.pos.x ? 2 : -2), y: 0, z: t.pos.z + (p.pos.z > t.pos.z ? 2 : -2) });
      if (this.walkTo(ctx, spot, actions, 0.8) !== 'moving') {
        this.camcorder = p.camBattery > 0.05; this.lookAt = t.pos; this.filmT += ctx.dt;
        // the bell / elevator only move when the director triggers them (not in the first minute of play): wait longer
        const patience = t.kind === 'anomaly' ? 25 : 80;
        if (this.filmT > patience) { this.wantsShot = false; this.camcorder = false; this.lookAt = null; }
      }
      return actions;
    }
    const item = sim.items.filter((i) => !i.used && !i.heldBy && (i.kind === ex.itemKind || i.kind === 'battery') && dist2(i.pos, p.pos) < 9)
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos))[0];
    if (item) {
      if (this.walkTo(ctx, item.pos, actions, 1.0) !== 'moving') actions.push({ a: 'use', id: item.def.id });
      return actions;
    }
    if (!this.goal || this.goalT <= 0) {
      this.goal = sim.nav.randomPoint(rng);
      this.goalT = rng.float(8, 20);
      const g = rng.next();
      this.gait = g < 0.3 ? 'sneak' : g < 0.85 ? 'walk' : 'run';
      this.stance = this.gait === 'sneak' ? 'crouch' : 'stand';
    }
    const r = this.walkTo(ctx, this.goal, actions, 0.8);
    if (r !== 'moving') this.goal = null;
    return actions;
  }

  private awayFrom(ctx: BotCtx, from: Vec3): Vec3 {
    const p = ctx.sim.players.get(ctx.pid)!;
    return ctx.sim.nav.randomPoint(this.rng, (q) => dist2(q, from) > dist2(p.pos, from) + 6);
  }
}

export interface LoggedEvent { t: number; to: OutEvent['to']; ev: GameEvent }

/** Run a round headless at the sim rate. Bots act in id order every tick (scripted intents are deterministic). */
export function runRound(sim: SimCore, bots: Record<PlayerId, Bot>, o: { maxSeconds?: number; seed?: number; stopWhen?: (sim: SimCore) => boolean; onTick?: (sim: SimCore, events: readonly GameEvent[]) => void } = {}): { log: LoggedEvent[]; seconds: number } {
  const dt = 1 / TUNING.sim.hz;
  const rng = new Rng(o.seed ?? 7);
  const log: LoggedEvent[] = [];
  let recent: GameEvent[] = [];
  const ids = Object.keys(bots).sort();
  const maxTicks = Math.ceil((o.maxSeconds ?? sim.start.durationSeconds + TUNING.round.closingSeconds + 5) / dt);
  for (const e of sim.drainEvents()) log.push({ t: sim.time, to: e.to, ev: e.ev });
  for (let k = 0; k < maxTicks && !sim.ended; k++) {
    for (const pid of ids) {
      const out = bots[pid].think({ sim, pid, dt, rng, events: recent });
      if (out.intent) sim.applyIntent(pid, out.intent);
      for (const a of out.actions) sim.applyAction(pid, a);
    }
    sim.step(dt);
    recent = [];
    for (const e of sim.drainEvents()) { log.push({ t: Math.round(sim.time * 1000) / 1000, to: e.to, ev: e.ev }); recent.push(e.ev); }
    o.onTick?.(sim, recent);
    if (o.stopWhen?.(sim)) break;
  }
  return { log, seconds: sim.time };
}
