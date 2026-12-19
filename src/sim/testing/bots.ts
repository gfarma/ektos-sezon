// Headless bot harness: bots act like clients (predict their own body with the shared collision, send Intents at the
// sim rate and Actions on events), the harness steps the Sim at 30 Hz as fast as the CPU allows.
import { Rng } from '../../core/rng';
import type {
  Action, AIMemory, GameEvent, Gait, Intent, PingKind, PlayerId, RoundStart, SimHost, Stance, Vec3,
} from '../types';
import type { SimCore, OutEvent } from '../simcore';
import { TUNING, monsterConfig } from '../params';
import { dist2, yawOfDir, yawTo } from '../geom';
import { filmPoint, hasShot, interactPoint } from '../objective';

export interface BotCtx { sim: SimCore; pid: PlayerId; dt: number; rng: Rng; events: readonly GameEvent[] }
export interface BotOut { intent: Intent | null; actions: Action[] }
export interface Bot { think(ctx: BotCtx): BotOut }

const P = TUNING.player;

export interface StartOpts {
  seed: number; players?: number; solo?: boolean; durationSeconds?: number; monster?: RoundStart['monster']; floor?: RoundStart['floor'];
  /** Hunt mode: this roster id plays the monster (an extra roster entry after the survivors). */
  hunter?: PlayerId;
  gear?: Record<PlayerId, string[]>;
  outfits?: string[];
}

export function makeStart(o: StartOpts): RoundStart {
  const n = o.players ?? 1;
  const roster: RoundStart['roster'] = Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`, name: `Bot${i + 1}`, outfit: o.outfits?.[i] ?? 'default', gear: (o.gear?.[`p${i + 1}`] ?? []).slice(), role: 'survivor' as const,
  }));
  if (o.hunter) roster.push({ id: o.hunter, name: 'Hunter', outfit: 'default', gear: [], role: 'monster' });
  return {
    seed: o.seed, floor: o.floor ?? 'lobby', mode: o.hunter ? 'hunt' : 'coop', monster: o.monster ?? 'clerk', roster, solo: o.solo ?? n === 1,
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
  /** Also pitch the view at lookAt (from the standing/crouched eye), as a player aims a camera at something low or
   *  close; off by default (the wave-1 bots look level). */
  aimPitch = false;
  protected path: Vec3[] = [];
  protected pathGoal: Vec3 | null = null;
  protected repathT = 0;
  protected nextPos: Vec3 | null = null;
  protected doorT = 0;
  protected stuckT = 0;
  protected noPath: { goal: Vec3; t: number } | null = null;
  /** A re-plan to the same goal keeps the current route unless the new one is shorter by more than this (m): on a ring
   *  of corridors two routes of equal length otherwise flip every second (0 = always take the new one). */
  protected pathHysteresisM = 0;

  abstract decide(ctx: BotCtx): Action[];

  think(ctx: BotCtx): BotOut {
    const p = ctx.sim.players.get(ctx.pid);
    if (!p) return { intent: null, actions: [] };
    this.nextPos = null;
    const actions = this.decide(ctx);
    const pos = this.nextPos ?? p.pos;
    if (this.lookAt) {
      const from = p.hiddenIn ? pos : p.pos;
      this.yaw = yawTo(from, this.lookAt);
      if (this.aimPitch) {
        const eyeY = from.y + (this.stance === 'crouch' ? P.eyeCrouch : P.eyeStand);
        const lim = P.pitchLimitDeg * Math.PI / 180;
        this.pitch = Math.max(-lim, Math.min(lim, Math.atan2(this.lookAt.y - eyeY, Math.max(1e-3, dist2(from, this.lookAt)))));
      }
    } else if (this.aimPitch) this.pitch = 0;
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
    // the same unreachable goal is not searched again every tick (a failed search walks the whole grid)
    if (this.noPath && dist2(this.noPath.goal, goal) <= 0.4 && sim.time - this.noPath.t < 1.0) return 'blocked';
    if (!this.pathGoal || dist2(this.pathGoal, goal) > 0.4 || !this.path.length || this.repathT <= 0) {
      const sameGoal = !!this.pathGoal && dist2(this.pathGoal, goal) <= 0.4 && this.path.length > 0;
      const next = sim.nav.findPath(p.pos, goal) ?? [];
      const len = (q: Vec3[]) => { let l = 0, prev = p.pos; for (const w of q) { l += dist2(prev, w); prev = w; } return l; };
      if (!(sameGoal && this.pathHysteresisM > 0 && next.length && len(next) > len(this.path) - this.pathHysteresisM)) this.path = next;
      this.pathGoal = { ...goal };
      this.repathT = 1.0;
      if (!this.path.length) { this.noPath = { goal: { ...goal }, t: sim.time }; return 'blocked'; }
      this.noPath = null;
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

/** Exit item kinds this player still has to fetch (needed - delivered - carried), per kind. */
export function exitNeeds(sim: SimCore, pid: PlayerId): Record<string, number> {
  const o = sim.objective;
  const p = sim.players.get(pid)!;
  const out: Record<string, number> = {};
  for (const k of Object.keys(o.needs).sort()) {
    const carried = p.carrying.filter((id) => sim.items.find((i) => i.def.id === id)?.kind === k).length;
    out[k] = Math.max(0, o.needs[k] - (o.delivered[k] ?? 0) - carried);
  }
  return out;
}

/** Carrying at least one item the exit target still takes. */
export function carriesExitItem(sim: SimCore, pid: PlayerId): boolean {
  const o = sim.objective;
  const p = sim.players.get(pid)!;
  return p.carrying.some((id) => { const k = sim.items.find((i) => i.def.id === id)?.kind; return !!k && (o.delivered[k] ?? 0) < (o.needs[k] ?? 0); });
}

/** Where to stand to use the exit's target (panel, card reader, generator, the finale's bell): a reachable point in reach
 *  with line of sight (objective.interactPoint), else the target itself. Walking to the raw position can end on the
 *  wrong side of the wall the panel hangs on. */
export function exitUsePoint(sim: SimCore): { at: Vec3; tol: number } {
  const t = sim.exitTargetPos();
  const at = interactPoint(sim, t);
  return at ? { at, tol: 0.3 } : { at: t, tol: 1.2 };
}

/** Objective runner: picks up the real exit items (every kind the exit takes), brings them to the exit target, walks out. */
export class FuseBot extends BotBase {
  constructor(o: { gait?: Gait; flashlight?: boolean } = {}) { super(); this.gait = o.gait ?? 'walk'; this.flashlight = !!o.flashlight; }
  decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    if (p.life !== 'alive') return actions;
    const ex = sim.objective.state.exit;
    if (ex.open) {
      if (sim.objective.finale) return actions;
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const needs = exitNeeds(sim, ctx.pid);
    const missing = Object.keys(needs).filter((k) => needs[k] > 0);
    if (!missing.length && carriesExitItem(sim, ctx.pid)) {
      const u = exitUsePoint(sim);
      if (this.walkTo(ctx, u.at, actions, u.tol) !== 'moving') actions.push({ a: 'use', id: ex.targetId });
      return actions;
    }
    const free = sim.items.filter((i) => missing.includes(i.kind) && !i.used && !i.heldBy && interactPoint(sim, i.pos) !== null)
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos) || (a.def.id < b.def.id ? -1 : 1));
    const target = free[0];
    if (!target) {
      const u = exitUsePoint(sim);
      if (carriesExitItem(sim, ctx.pid) && this.walkTo(ctx, u.at, actions, u.tol) !== 'moving') actions.push({ a: 'use', id: ex.targetId });
      return actions;
    }
    if (this.walkTo(ctx, interactPoint(sim, target.pos)!, actions, 0.3) !== 'moving') actions.push({ a: 'use', id: target.def.id });
    return actions;
  }
}

/** What a careful player perceives of the monster (balance probes; bot behaviour, not game balance). */
export interface CarefulOpts {
  /** Sees the monster within this distance with line of sight (eye to its chest). */
  sightM?: number;
  /** Hears it within this distance through walls (its steps; the client's proximity effects). */
  hearM?: number;
  /** Takes cover when it is perceived this close, or seen closer than coverSeenM. */
  coverM?: number;
  coverSeenM?: number;
  /** A hide spot whose exit is at most this far (walk) is worth running to. */
  hideReachM?: number;
  /** Hidden: holds breath when the monster is this close (stamina left), leaves after it has been gone this long. */
  holdBreathM?: number;
  leaveAfterS?: number;
  leaveFarM?: number;
  /** Sneaks (crouched) when the monster is perceived within this distance. */
  sneakM?: number;
}

/**
 * A careful solo player (balance probe, wave 3): runs the exit objective like FuseBot (no shot), but keeps watch for the
 * monster the way a player can (in line of sight within sightM, or within hearM through walls), lights off and sneaks
 * when it is around, takes cover in the nearest free hide spot that does not lie toward it when it comes close (runs
 * only when it is already close), holds its breath when it is very close, and goes on once it has been gone a while.
 * With no hide spot in reach it backs away from it.
 */
export class CarefulBot extends FuseBot {
  private readonly c: Required<CarefulOpts>;
  private cover: string | null = null;
  private away: Vec3 | null = null;
  private awayT = 0;
  private goneT = 0;
  private hiddenT = 0;
  stats = { covers: 0, hides: 0, backOffs: 0 };
  constructor(o: CarefulOpts = {}) {
    super({ gait: 'walk', flashlight: true });
    this.c = { sightM: 16, hearM: 8, coverM: 7, coverSeenM: 12, hideReachM: 9, holdBreathM: 5, leaveAfterS: 5, leaveFarM: 11, sneakM: 14, ...o };
  }

  /** The nearest monster body the bot perceives, with its distance, or null. */
  private perceive(ctx: BotCtx): { pos: Vec3; d: number; seen: boolean; chasing: boolean } | null {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const eye = p.hiddenIn ? sim.hides.find((h) => h.def.id === p.hiddenIn)!.def.eye : { x: p.pos.x, y: p.pos.y + (this.stance === 'crouch' ? P.eyeCrouch : P.eyeStand), z: p.pos.z };
    let best: { pos: Vec3; d: number; seen: boolean; chasing: boolean } | null = null;
    for (const m of sim.monsters) {
      const d = dist2(m.pos, p.pos);
      const seen = d <= this.c.sightM && sim.collision.lineOfSight(eye, { x: m.pos.x, y: 1.3, z: m.pos.z });
      if (!seen && d > this.c.hearM) continue;
      const snap = m.snapshot();
      const chasing = (snap.ai === 'chase' || snap.ai === 'stalk') && snap.targetId === ctx.pid;
      if (!best || d < best.d) best = { pos: m.pos, d, seen, chasing };
    }
    return best;
  }

  override decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    if (p.life !== 'alive') return actions;
    const m = this.perceive(ctx);
    if (p.hiddenIn) {
      this.hiddenT += ctx.dt;
      this.holdBreath = !!m && m.d <= this.c.holdBreathM && p.stamina > 0.12;
      this.goneT = !m || m.d > this.c.leaveFarM ? this.goneT + ctx.dt : 0;
      if (this.goneT >= this.c.leaveAfterS) { actions.push({ a: 'unhide' }); this.goneT = 0; this.holdBreath = false; }
      return actions;
    }
    this.holdBreath = false;
    this.hiddenT = 0;
    this.flashlight = !m && p.flashBattery > 0.05;
    // the arrival: it does not move yet, use the calm (no cover next to a sleeping monster)
    const awake = sim.phase !== 'arrival';
    const danger = awake && !!m && (m.chasing || m.d <= this.c.coverM || (m.seen && m.d <= this.c.coverSeenM));
    if (danger && m) {
      // a free hide spot within reach whose exit does not lie toward the monster
      if (!this.cover) {
        // out of its sight first (it opens a spot it saw someone enter), then the nearest
        const mEye = { x: m.pos.x, y: 1.9, z: m.pos.z };
        const spots = sim.hides.filter((h) => !h.occupant && dist2(h.def.exit, p.pos) <= this.c.hideReachM && dist2(h.def.exit, m.pos) >= Math.min(m.d, 4))
          .map((h) => ({ h, d: sim.nav.pathDistance(p.pos, h.def.exit), seen: sim.collision.lineOfSight(mEye, { ...h.def.exit, y: 1.2 }) }))
          .filter((x) => x.d <= this.c.hideReachM)
          .sort((a, b) => Number(a.seen) - Number(b.seen) || a.d - b.d || (a.h.def.id < b.h.def.id ? -1 : 1));
        if (spots.length) { this.cover = spots[0].h.def.id; this.stats.covers++; }
      }
      if (this.cover) {
        const h = sim.hides.find((q) => q.def.id === this.cover)!;
        if (h.occupant && h.occupant !== ctx.pid) { this.cover = null; return actions; }
        // quietly unless it is already after us
        const rush = m.chasing || m.d < 3;
        this.stance = rush ? 'stand' : 'crouch';
        this.gait = rush ? 'run' : 'sneak';
        const r = this.walkTo(ctx, h.def.exit, actions, 1.0);
        if (r !== 'moving') { actions.push({ a: 'use', id: h.def.id }); this.cover = null; this.stats.hides++; }
        return actions;
      }
      // nowhere to hide: back away from it
      this.awayT -= ctx.dt;
      if (!this.away || this.awayT <= 0 || dist2(this.away, p.pos) < 1) {
        this.away = sim.nav.randomPoint(ctx.rng, (q) => dist2(q, m.pos) > m.d + 8 && dist2(q, p.pos) < 20);
        this.awayT = 4; this.stats.backOffs++;
      }
      this.stance = 'stand';
      this.gait = m.d < 6 || m.chasing ? 'run' : 'walk';
      this.walkTo(ctx, this.away, actions, 0.8);
      return actions;
    }
    this.cover = null;
    this.away = null;
    // the objective, quietly while the monster is around
    const near = !!m && m.d <= this.c.sneakM;
    this.stance = near ? 'crouch' : 'stand';
    this.gait = near ? 'sneak' : 'walk';
    return super.decide(ctx);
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
  private skipItems = new Set<string>();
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
    if (ex.open && !sim.objective.finale) {
      this.gait = rng.chance(0.02) ? 'run' : this.gait;
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const needs = exitNeeds(sim, ctx.pid);
    // deliver what it carries once nothing more is needed, or nothing needed lies close (teammates carry the rest)
    const nearNeeded = sim.items.some((i) => !i.used && !i.heldBy && (needs[i.kind] ?? 0) > 0 && !this.skipItems.has(i.def.id) && dist2(i.pos, p.pos) < 9);
    if (carriesExitItem(sim, ctx.pid) && (Object.keys(needs).every((k) => needs[k] <= 0) || !nearNeeded)) {
      const u = exitUsePoint(sim);
      if (this.walkTo(ctx, u.at, actions, u.tol) !== 'moving') actions.push({ a: 'use', id: ex.targetId });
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
    const item = sim.items.filter((i) => !i.used && !i.heldBy && ((needs[i.kind] ?? 0) > 0 || i.kind === 'battery') && dist2(i.pos, p.pos) < 9)
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos))[0];
    if (item && !this.skipItems.has(item.def.id)) {
      const at = interactPoint(sim, item.pos);
      if (!at) { this.skipItems.add(item.def.id); return actions; }
      const r = this.walkTo(ctx, at, actions, 0.3);
      if (r === 'blocked') this.skipItems.add(item.def.id);
      else if (r !== 'moving') actions.push({ a: 'use', id: item.def.id });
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

/**
 * Hunt mode: a scripted monster player. Walks its body along nav paths toward the nearest alive survivor at the
 * hunter's speed (chase x hunt.speedMult; lunge speed while lunging), lunges when close, grabs in range, opens doors in
 * its way with 'use'. Optional fixed script of extra actions (abilities) by time.
 */
export class HunterBot implements Bot {
  seq = 0;
  private path: Vec3[] = [];
  private repathT = 0;
  private doorT = 0;
  hold = false;
  /** extra actions at sim times (seconds since round start) */
  constructor(private readonly o: { lunge?: boolean; grab?: boolean; script?: Array<{ at: number; act: Action }> } = {}) {}
  think(ctx: BotCtx): BotOut {
    const sim = ctx.sim;
    const m = sim.hunterBody();
    const actions: Action[] = [];
    for (const s of this.o.script ?? []) if (Math.abs(sim.time - s.at) < ctx.dt / 2 + 1e-9) actions.push(s.act);
    if (!m) return { intent: null, actions };
    const cfg = monsterConfig(m.kind);
    const alive = [...sim.players.values()].filter((p) => p.life === 'alive' && !p.hiddenIn).sort((a, b) => dist2(a.pos, m.pos) - dist2(b.pos, m.pos) || (a.id < b.id ? -1 : 1));
    const t = alive[0];
    let pos = { ...m.pos }, yaw = m.yaw;
    if (t && !this.hold && sim.phase !== 'arrival') {
      const d = dist2(t.pos, m.pos);
      if (this.o.grab !== false && d <= TUNING.catch.rangeM) actions.push({ a: 'ability', id: 'grab' });
      if (this.o.lunge && d < 4) actions.push({ a: 'ability', id: 'lunge' });
      this.repathT -= ctx.dt;
      if (this.repathT <= 0 || !this.path.length) { this.path = sim.nav.findPath(m.pos, t.pos) ?? []; this.repathT = 0.5; }
      while (this.path.length && dist2(m.pos, this.path[0]) < 0.25) this.path.shift();
      const wp = this.path[0] ?? t.pos;
      const dx = wp.x - m.pos.x, dz = wp.z - m.pos.z, dd = Math.hypot(dx, dz);
      const lunging = !!sim.debug().hunt?.lunging;
      const speed = (lunging && cfg.speed.lunge > 0 ? cfg.speed.lunge : cfg.speed.chase) * cfg.hunt.speedMult;
      if (dd > 1e-6) {
        const step = Math.min(speed * ctx.dt, dd);
        const res = sim.collision.moveCapsule(m.pos, { x: (dx / dd) * step, y: 0, z: (dz / dd) * step }, cfg.radius, cfg.height);
        pos = res.pos;
        yaw = yawOfDir(dx, dz);
        if (dist2(res.pos, m.pos) < step * 0.3) {
          this.doorT -= ctx.dt;
          const door = sim.doors.find((q) => !q.open && !q.locked && dist2(q.def.pos, m.pos) < 1.6);
          if (door && this.doorT <= 0) { actions.push({ a: 'use', id: door.def.id }); this.doorT = 0.6; }
        }
      }
    }
    const intent: Intent = { seq: ++this.seq, pos, yaw, pitch: 0, stance: 'stand', gait: 'run', flashlight: false, camcorder: false, holdBreath: false };
    return { intent, actions };
  }
}

/**
 * Completes the round's objective as designed: first the shot (by target kind), then the exit items to the exit target,
 * then out (or, for the finale, the bell). Used with SimFlags.noCatch to measure that every chosen objective CAN be
 * completed; the monster still moves, so monster shots are real footage of it.
 */
export class ObjectiveBot extends BotBase {
  private spot: Vec3 | null | undefined = undefined;
  shotGaveUp = false;
  private retreat = false;
  private retreatT = 0;
  private skip = new Set<string>();
  private away: Vec3 | null = null;
  private goalItem: string | null = null;
  /** Ticks spent at an item's pick-up point while the Sim refused the 'use' (the bot stands a little off the exact
   *  point the finder checked: line of sight to an item tucked behind furniture differs over a few centimetres). */
  private useTicks: Record<string, number> = {};
  /** Seconds filming a static target (anomaly) from the spot without any progress. */
  private stuckFilmT = 0;
  constructor(private readonly o: { shotPatienceS?: number } = {}) { super(); this.gait = 'walk'; this.aimPitch = true; }
  private shotT = 0;

  decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    if (p.life !== 'alive' || p.hiddenIn) return actions;
    this.camcorder = false; this.lookAt = null; this.flashlight = false; this.stance = 'stand'; this.gait = 'walk';
    const o = sim.objective;
    if (hasShot(o.state) && !o.state.shot.done && !this.shotGaveUp && p.camBattery > 0.02) {
      this.shotT += ctx.dt;
      if (this.shotT > (this.o.shotPatienceS ?? 240)) this.shotGaveUp = true;
      else { this.shoot(ctx, p.pos, actions); return actions; }
    }
    const ex = o.state.exit;
    if (ex.open) {
      if (o.finale) return actions;
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const needs = exitNeeds(sim, ctx.pid);
    const missing = Object.keys(needs).filter((k) => needs[k] > 0);
    const free = sim.items.filter((i) => missing.includes(i.kind) && !i.used && !i.heldBy && !this.skip.has(i.def.id))
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos) || (a.def.id < b.def.id ? -1 : 1));
    if ((!missing.length || !free.length) && carriesExitItem(sim, ctx.pid)) {
      const u = exitUsePoint(sim);
      if (this.walkTo(ctx, u.at, actions, u.tol) !== 'moving') actions.push({ a: 'use', id: ex.targetId });
      return actions;
    }
    // keep going for the item it chose (two items at the same distance would make it turn back every step)
    const t = free.find((i) => i.def.id === this.goalItem) ?? free[0];
    if (!t) return actions;
    this.goalItem = t.def.id;
    const at = interactPoint(sim, t.pos);
    if (!at) { this.skip.add(t.def.id); return actions; } // nowhere to pick it up from: another one
    // refused a few times from near the point: walk onto the exact point; refused for a second more: another item
    const n = this.useTicks[t.def.id] ?? 0;
    const r = this.walkTo(ctx, at, actions, n > 3 ? 0.05 : 0.3);
    if (r === 'arrived' || (r === 'blocked' && dist2(p.pos, t.pos) <= TUNING.player.interactRange)) {
      this.useTicks[t.def.id] = n + 1;
      if (n + 1 > 3 + 30) this.skip.add(t.def.id);
      else actions.push({ a: 'use', id: t.def.id });
    } else if (r === 'blocked') this.skip.add(t.def.id); // behind a locked door: another one
    return actions;
  }

  private film(at: Vec3): void { this.camcorder = true; this.flashlight = false; this.lookAt = at; this.gait = 'idle'; }

  private shoot(ctx: BotCtx, me: Vec3, actions: Action[]): void {
    const sim = ctx.sim;
    const o = sim.objective;
    const t = o.target;
    const chest = (m: { pos: Vec3 }) => ({ x: m.pos.x, y: 1.3, z: m.pos.z });
    const nearestMonster = () => sim.monsters.slice().sort((a, b) => dist2(a.pos, me) - dist2(b.pos, me) || (a.id < b.id ? -1 : 1))[0];
    switch (t.kind) {
      case 'monster': {
        const m = nearestMonster();
        const want = Math.max(1.5, (o.distM ?? 8) - 1);
        const los = sim.collision.lineOfSight({ ...me, y: TUNING.player.eyeStand }, chest(m));
        if (dist2(m.pos, me) <= want && los) { this.film(chest(m)); return; }
        this.walkTo(ctx, m.pos, actions, 1.0);
        return;
      }
      case 'monster_moving': {
        // A body moves only while nobody looks at it: get a clear view from up to 16 m (looking at it keeps it frozen),
        // then raise the camera (the camera does not look) and film it coming; too close: camera down, look, back off
        // until it is 14 m away again (a long approach is a long take).
        const m = nearestMonster();
        const d = dist2(m.pos, me);
        const los = sim.collision.lineOfSight({ ...me, y: TUNING.player.eyeStand }, chest(m));
        if (this.retreat) {
          this.retreatT += ctx.dt;
          if (d >= 14 || this.retreatT >= 10) { this.retreat = false; this.away = null; }
          else {
            this.lookAt = chest(m);
            // back off to a point farther from the body, on our side of it; cornered (no such point): walk past it to
            // any point far from it, still looking at it (it cannot move while watched)
            if (!this.away || dist2(this.away, me) < 0.8) {
              const mine = (q: Vec3) => dist2(q, m.pos) > d + 6 && dist2(q, me) < dist2(q, m.pos) && dist2(q, me) < 16;
              this.away = sim.nav.randomPoint(ctx.rng, mine);
              if (!mine(this.away)) this.away = sim.nav.randomPoint(ctx.rng, (q) => dist2(q, m.pos) > d + 6 && dist2(q, me) < 24);
            }
            if (this.walkTo(ctx, this.away, actions, 0.8) !== 'moving') this.away = null;
            return;
          }
        }
        if (los && d <= 16 && d >= 2.5) { this.film(chest(m)); return; }
        if (los && d < 2.5) { this.retreat = true; this.retreatT = 0; this.away = null; this.lookAt = chest(m); return; }
        this.lookAt = los ? chest(m) : null;
        this.walkTo(ctx, m.pos, actions, 1.0);
        return;
      }
      case 'room': {
        if (this.spot === undefined) this.spot = t.pos ? filmPoint(sim, t.pos, 6) : null;
        if (!this.spot) { this.shotGaveUp = true; return; }
        if (this.walkTo(ctx, this.spot, actions, 0.6) === 'moving') return;
        const m = sim.monsters.find((q) => sim.nav.zoneAt(q.pos)?.room === t.room);
        this.film(m ? chest(m) : { ...t.pos!, y: 1.3 });
        return;
      }
      case 'zone': {
        if (sim.nav.zoneAt(me)?.room === t.room) { this.film({ ...(t.pos ?? me), y: 1.3 }); return; }
        if (this.spot === undefined) this.spot = t.pos ? sim.nav.nearestWalkable(t.pos) : null;
        if (!this.spot) { this.shotGaveUp = true; return; }
        this.walkTo(ctx, this.spot, actions, 0.4);
        return;
      }
      default: { // elevator, bell, anomaly: a filming point within range with line of sight
        if (!t.pos) { this.shotGaveUp = true; return; }
        if (this.spot === undefined) this.spot = filmPoint(sim, t.pos, Math.max(2, Math.min(o.distM ?? 9, 9) - 1));
        if (!this.spot) { this.shotGaveUp = true; return; }
        // a static target (anomaly) that does not register from where it stands: onto the exact spot after 3 s, give up
        // after 20 s (bell / elevator wait for the director's trigger: no such limit)
        const exact = t.kind === 'anomaly' && this.stuckFilmT > 3;
        if (this.walkTo(ctx, this.spot, actions, exact ? 0.05 : 0.5) === 'moving') return;
        this.film(t.pos);
        if (t.kind === 'anomaly') {
          this.stuckFilmT = (o.hold[ctx.pid] ?? 0) > 0 ? 0 : this.stuckFilmT + ctx.dt;
          if (this.stuckFilmT > 20) this.shotGaveUp = true;
        }
      }
    }
  }
}
