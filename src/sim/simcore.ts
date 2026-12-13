// The authoritative round simulation (host only, pure: runs in Node). The level comes in already built (SimLevel) so the
// same code runs against the real generator/collision/navgrid (sim.ts) and against test doubles (sim/testing).
// Rules: phases with timers, intent validation, batteries, stamina, footstep/action noise and its propagation,
// doors/items/hide spots/panel/exit, down & revive & drag, objective + shot, clip scoring, outcome + points.
import { Rng } from '../core/rng';
import type { LevelLayout } from '../level/layout';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type {
  Action, AIMemory, ClipRef, DoorStateMsg, EntityId, FullState, GameEvent, Gait, Intent, ItemStateMsg, LightMode, LightStateMsg,
  MonsterSnap, NoiseKind, ObjectiveState, PingKind, PlayerId, PlayerSnap, RoundOutcome, RoundPhase, RoundResult, RoundStart, SimHost,
  Snapshot, Vec3,
} from './types';
import {
  CAMCORDER, DIRECTOR, DOWNED_EYE_Y, OBJECTIVES, RULES, TUNING, monsterConfig, noiseRadius,
} from './params';
import { clamp, copy, dist2, withY } from './geom';
import {
  emptyStats, makeDoor, type DoorRuntime, type HideRuntime, type ItemRuntime, type LightRuntime, type NoiseRec, type PlayerState,
  type SimLevel,
} from './state';
import { propagate, type HearResult } from './noise';
import { camView, camViewAny, losSlack, type CamPose } from './camview';
import { chooseObjective, type ObjectiveRuntime, type ShotTarget } from './objective';
import { ClipRecorder, topClips } from './clips';
import { createBrain } from './ai/brains';
import type { AIWorld, HeardNoise, MonsterBrain, MonsterDebug, SurvivorView } from './ai/world';
import { Director, type DirectorSurvivor, type DirectorWorld } from './director/director';

export type { SimLevel } from './state';

export interface SimFlags {
  /** Tests: monsters never wake up. */
  monsterDisabled?: boolean;
  /** Tests: no director scares or hints. */
  directorDisabled?: boolean;
  /** Tests: monster spawn override. */
  monsterSpawn?: Vec3;
  monsterYaw?: number;
  /** Tests: the monster ignores the shot-room patrol bias and director hints (guard scenarios). */
  monsterNoBias?: boolean;
}

export interface SimOptions { start: RoundStart; host: SimHost; level?: SimLevel; flags?: SimFlags }

export type EventTarget = 'all' | 'hunter' | PlayerId;
export interface OutEvent { to: EventTarget; ev: GameEvent }

export interface NoiseDebug extends NoiseRec { heard: Record<EntityId, Pick<HearResult, 'heard' | 'loudness' | 'effDist' | 'route' | 'walls' | 'doors'>> }

export interface SimDebug {
  tick: number; time: number; phase: RoundPhase; timeLeft: number;
  tension: number;
  director: ReturnType<Director['debug']>;
  monsters: MonsterDebug[];
  noises: NoiseDebug[];
  players: Array<{
    id: PlayerId; life: string; pos: Vec3; gait: Gait; speed: number; moving: boolean; lit: boolean; stamina: number;
    flashBattery: number; camBattery: number; hiddenIn: EntityId | null; moveBudget: number; notice: Record<EntityId, number>;
  }>;
  objective: { state: ObjectiveState; target: ShotTarget; activeUntil: number; hold: Record<PlayerId, number>; realItems: EntityId[] };
  clips: ClipRef[];
  lights: { on: number; flicker: number; dying: number; off: number };
}

const GAIT_RANK: Record<Gait, number> = { idle: 0, sneak: 1, walk: 2, run: 3 };
const GAITS: Gait[] = ['idle', 'sneak', 'walk', 'run'];
const P = TUNING.player;
/** Footstep stride per gait (m): the gait's speed x its step interval, both tuning.player. */
const STRIDE: Record<Exclude<Gait, 'idle'>, number> = {
  sneak: P.speedSneak * P.stepIntervalSneak, walk: P.speedWalk * P.stepIntervalWalk, run: P.speedRun * P.stepIntervalRun,
};

export class SimCore {
  readonly layout: LevelLayout;
  readonly collision: ICollisionWorld;
  readonly nav: INavGrid;
  readonly start: RoundStart;
  protected readonly host: SimHost;
  protected readonly flags: SimFlags;

  tick = 0;
  time = 0;
  phase: RoundPhase = 'arrival';
  ended = false;
  result: RoundResult | null = null;

  readonly players = new Map<PlayerId, PlayerState>();
  readonly monsters: MonsterBrain[] = [];
  readonly doors: DoorRuntime[];
  readonly items: ItemRuntime[];
  readonly lights: LightRuntime[];
  readonly hides: HideRuntime[];
  readonly objective: ObjectiveRuntime;
  readonly director: Director;
  readonly memory: AIMemory;
  readonly solo: boolean;
  monsterPlayer: PlayerId | null = null;

  private readonly doorById = new Map<EntityId, DoorRuntime>();
  private readonly itemById = new Map<EntityId, ItemRuntime>();
  private readonly lightById = new Map<EntityId, LightRuntime>();
  private readonly hideById = new Map<EntityId, HideRuntime>();
  private readonly rngMisc: Rng;
  private readonly clips = new ClipRecorder();
  private events: OutEvent[] = [];
  private noiseQueue: NoiseRec[] = [];
  private noiseLog: NoiseDebug[] = [];
  private noiseSeq = 0;
  private timers: Array<{ at: number; seq: number; fn: () => void }> = [];
  private timerSeq = 0;
  private playStartT = Infinity;
  private shotAcc = 0;
  private clipAcc = 0;
  private litAcc = 0;
  private recentCatches: Array<{ t: number; victim: PlayerId; by: EntityId }> = [];
  private roundHideUse: Record<string, number> = {};
  private roundZoneFound: Record<string, number> = {};
  private downsCaused = 0;
  private lastProgressStep = 0;
  private svCache: { tick: number; list: DirectorSurvivor[] } = { tick: -1, list: [] };
  private readonly playerList: PlayerState[] = []; // survivors in roster order (never removed: leavers become spectators)
  private readonly monsterIds = new Set<EntityId>();
  private monsterIntentSeq = -Infinity;
  private readonly aiWorld: AIWorld;
  private readonly dirWorld: DirectorWorld;
  private readonly dt = 1 / TUNING.sim.hz;

  constructor(opts: SimOptions) {
    if (!opts.level) throw new Error('SimCore needs a level (use Sim from sim/sim.ts for the real one)');
    this.start = opts.start;
    this.host = opts.host;
    this.flags = opts.flags ?? {};
    this.layout = opts.level.layout;
    this.collision = opts.level.collision;
    this.nav = opts.level.nav;
    const root = new Rng(opts.start.seed);
    const rngObj = root.fork('objective');
    const rngAI = root.fork('ai');
    const rngDir = root.fork('director');
    this.rngMisc = root.fork('misc');
    const survivors = opts.start.roster.filter((r) => r.role === 'survivor');
    this.solo = opts.start.solo || survivors.length === 1;
    this.memory = sanitizeMemory(opts.host.loadAIMemory());

    // Doors in their start states BEFORE the objective is chosen: shot targets must be reachable with these states.
    // The exit door stays locked until the objective opens it.
    this.doors = this.layout.doors.map(makeDoor);
    for (const d of this.doors) {
      if (d.def.id === this.layout.exit.doorId) { d.locked = true; d.open = false; }
      this.doorById.set(d.def.id, d);
      this.collision.setDoorOpen(d.def.id, d.open);
      this.nav.setDoorState(d.def.id, d.open, d.locked);
    }
    this.objective = chooseObjective({ layout: this.layout, nav: this.nav, collision: this.collision }, rngObj);
    const exitDoor = this.doorById.get(this.layout.exit.doorId);
    if (exitDoor && this.objective.state.exit.open) {
      exitDoor.locked = false; exitDoor.open = true;
      this.collision.setDoorOpen(exitDoor.def.id, true);
      this.nav.setDoorState(exitDoor.def.id, true, false);
    }
    const exitItem = this.objective.state.exit.itemKind;
    this.items = this.layout.items.map((def) => {
      const real = def.kind !== exitItem || this.objective.realItems.includes(def.id);
      const it: ItemRuntime = { def, kind: def.kind, pos: copy(def.pos), heldBy: null, used: !real, real };
      this.itemById.set(def.id, it);
      return it;
    });
    this.lights = this.layout.lights.map((def) => {
      const l: LightRuntime = { def, mode: def.working ? (def.flicker ? 'flicker' : 'on') : 'off', working: def.working, restoreAt: Infinity, restoreMode: null };
      this.lightById.set(def.id, l);
      return l;
    });
    this.hides = this.layout.hideSpots.map((def) => {
      const h: HideRuntime = { def, occupant: null };
      this.hideById.set(def.id, h);
      return h;
    });

    survivors.forEach((r, i) => {
      const sp = this.layout.spawn.players[i % Math.max(1, this.layout.spawn.players.length)] ?? this.nav.randomPoint(this.rngMisc);
      const p = newPlayer(r.id, r.name, i, sp, this.layout.spawn.yaw, Math.max(1, Math.round(RULES.speedWindowS / this.dt)));
      this.players.set(r.id, p);
      this.playerList.push(p);
    });
    const hunter = opts.start.mode === 'hunt' ? opts.start.roster.find((r) => r.role === 'monster') : undefined;
    this.monsterPlayer = hunter?.id ?? null;

    const mc = monsterConfig(opts.start.monster);
    for (let i = 0; i < Math.max(1, mc.count); i++) {
      let pos = opts.flags?.monsterSpawn ?? this.layout.spawn.monster;
      if (i > 0) pos = this.nav.randomPoint(this.rngMisc, (p) => dist2(p, this.layout.spawn.monster) <= DIRECTOR.ai.spawnSpreadM);
      const brain = createBrain(opts.start.monster, { id: `m${i + 1}`, kind: opts.start.monster, pos: this.nav.nearestWalkable(pos), yaw: opts.flags?.monsterYaw ?? 0, rng: rngAI.fork(`m${i + 1}`) });
      if (i === 0 && this.monsterPlayer) brain.controlledBy = this.monsterPlayer;
      this.monsters.push(brain);
      this.monsterIds.add(brain.id);
    }
    this.director = new Director({ rng: rngDir, solo: this.solo });
    this.aiWorld = this.makeAIWorld();
    this.dirWorld = this.makeDirectorWorld();
    this.evalLit(true);
    this.emit({ e: 'phase', phase: 'arrival' });
  }

  // ───────────────────────────── public API ─────────────────────────────

  step(dt: number): void {
    if (this.ended) return;
    this.tick++;
    this.time += dt;
    this.runTimers();
    this.updatePhase();
    if (this.ended) return;
    this.updatePlayers(dt);
    this.evalLit(false, dt);
    if (!this.flags.directorDisabled) this.director.update(this.dirWorld, dt);
    this.updateMonsters(dt);
    if (this.ended) return; // a solo catch ends the round inside updateMonsters: nothing may follow roundEnd
    this.evalShot(dt);
    this.evalClips(dt);
    this.recentCatches = this.recentCatches.filter((c) => this.time - c.t <= RULES.catchWindowS);
    this.checkEnd();
  }

  applyIntent(pid: PlayerId, intent: Intent): void {
    if (this.ended) return;
    if (pid === this.monsterPlayer) { this.applyMonsterIntent(intent); return; }
    const p = this.players.get(pid);
    if (!p || !p.connected) return;
    if (!(intent.seq > p.intentSeq)) return; // stale or duplicate (unreliable channel)
    p.intentSeq = intent.seq;
    if (Number.isFinite(intent.yaw)) p.yaw = intent.yaw;
    if (Number.isFinite(intent.pitch)) p.pitch = clamp(intent.pitch, -P.pitchLimitDeg * Math.PI / 180, P.pitchLimitDeg * Math.PI / 180);
    // A downed player can look around and film (the client allows raising the camcorder while down), not move.
    if (p.life === 'downed') { p.camcorder = !!intent.camcorder && p.camBattery > 0; p.holdBreath = false; return; }
    if (p.life !== 'alive') { p.camcorder = false; p.holdBreath = false; return; }
    p.holdBreath = !!intent.holdBreath && !!p.hiddenIn && p.stamina > 0;
    p.flashlight = !!intent.flashlight && p.flashBattery > 0;
    p.camcorder = !!intent.camcorder && p.camBattery > 0;
    if (p.hiddenIn) return; // frozen in the hide spot
    p.stance = intent.stance === 'crouch' ? 'crouch' : 'stand';
    p.gait = GAITS.includes(intent.gait) ? intent.gait : 'idle';
    const ip = intent.pos;
    if (!ip || !Number.isFinite(ip.x) || !Number.isFinite(ip.y) || !Number.isFinite(ip.z)) { this.correct(p); return; }
    const target = { x: ip.x, y: clamp(ip.y, 0, RULES.maxStepUpM), z: ip.z };
    const d = dist2(p.pos, target);
    p.lastIntentT = this.time;
    let accepted = target;
    if (d > p.moveBudget + 1e-6) {
      const allowed = Math.max(0, p.moveBudget);
      const f = d > 1e-9 ? allowed / d : 0;
      accepted = { x: p.pos.x + (target.x - p.pos.x) * f, y: target.y, z: p.pos.z + (target.z - p.pos.z) * f };
      p.moveBudget = 0;
      if (d - allowed > TUNING.net.maxCorrectionM) this.pendingCorrect(p);
    } else p.moveBudget -= d;
    const h = p.stance === 'crouch' ? P.crouchHeight : P.height;
    if (this.collision.overlapsCapsule(accepted, P.radius * RULES.validateRadiusFactor, h)) {
      accepted = copy(p.pos);
      this.pendingCorrect(p);
    }
    // Speed, 'moving' and footsteps come from the distance actually travelled (see updatePlayers), not from intent
    // timing: a client at a low frame rate or with network jitter is exactly as loud as one at 30 Hz.
    const moved = dist2(p.pos, accepted);
    p.tickMoved += moved;
    p.stepDist += moved;
    p.pos = accepted;
    this.flushCorrect(p);
    this.checkEscapeByPosition(p);
  }

  applyAction(pid: PlayerId, action: Action): void {
    if (this.ended) return;
    if (pid === this.monsterPlayer) { this.applyMonsterAction(action); return; }
    const p = this.players.get(pid);
    if (!p || !p.connected) return;
    switch (action.a) {
      case 'use': this.use(p, action.id); break;
      case 'unhide': if (p.hiddenIn && p.life === 'alive') this.leaveHide(p); break;
      case 'hit': this.hit(p, action.target); break;
      case 'ping': this.ping(p, action.kind, action.pos); break;
      case 'drop': if (p.life === 'alive') this.dropLast(p); break;
      default: break; // 'ability' (hunt monster only), 'spectate' (client-side follow cam)
    }
    this.checkEnd();
  }

  snapshot(): Snapshot {
    return {
      tick: this.tick, time: round3(this.time), phase: this.phase, timeLeft: round3(Math.max(0, this.start.durationSeconds - this.time)),
      players: this.survivorList().map((p) => this.playerSnap(p)),
      monsters: this.monsters.map((m) => m.snapshot()),
      tension: round3(this.director.tension),
    };
  }

  fullState(): FullState {
    return {
      doors: this.doors.map((d) => this.doorMsg(d)),
      items: this.items.map((i) => this.itemMsg(i)),
      lights: this.lights.map((l) => this.lightMsg(l)),
      hide: this.hides.map((h) => ({ id: h.def.id, occupant: h.occupant })),
      objective: cloneObjective(this.objective.state),
    };
  }

  drainEvents(): OutEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  playerLeft(pid: PlayerId): void {
    if (pid === this.monsterPlayer) {
      this.monsterPlayer = null;
      for (const m of this.monsters) if (m.controlledBy === pid) m.controlledBy = null;
      return;
    }
    const p = this.players.get(pid);
    if (!p || !p.connected) return;
    p.connected = false;
    if (p.life === 'alive' || p.life === 'downed') {
      if (p.hiddenIn) this.leaveHide(p, true);
      this.toSpectator(p);
    }
    this.checkEnd();
  }

  debug(): SimDebug {
    const lc = { on: 0, flicker: 0, dying: 0, off: 0 };
    for (const l of this.lights) lc[l.mode]++;
    return {
      tick: this.tick, time: round3(this.time), phase: this.phase, timeLeft: round3(Math.max(0, this.start.durationSeconds - this.time)),
      tension: round3(this.director.tension), director: this.director.debug(),
      monsters: this.monsters.map((m) => m.debug()),
      noises: this.noiseLog.slice(),
      players: this.survivorList().map((p) => {
        const notice: Record<EntityId, number> = {};
        for (const m of this.monsters) notice[m.id] = round3(m.debug().notice[p.id] ?? 0);
        return {
          id: p.id, life: p.life, pos: copy(p.pos), gait: this.effectiveGait(p), speed: round3(p.speed), moving: p.moving, lit: p.lit,
          stamina: round3(p.stamina), flashBattery: round3(p.flashBattery), camBattery: round3(p.camBattery), hiddenIn: p.hiddenIn,
          moveBudget: round3(p.moveBudget), notice,
        };
      }),
      objective: {
        state: cloneObjective(this.objective.state), target: this.objective.target, activeUntil: this.objective.activeUntil,
        hold: { ...this.objective.hold }, realItems: this.objective.realItems.slice(),
      },
      clips: this.clips.clipsSoFar(),
      lights: lc,
    };
  }

  // ───────────────────────────── phases ─────────────────────────────

  private setPhase(ph: RoundPhase): void {
    if (this.phase === ph) return;
    this.phase = ph;
    this.emit({ e: 'phase', phase: ph });
  }

  private updatePhase(): void {
    const dur = this.start.durationSeconds;
    if (this.phase === 'arrival' && this.time >= TUNING.round.arrivalSeconds) {
      this.setPhase(this.objective.state.exit.open ? 'escape' : 'play');
      this.playStartT = this.time;
    }
    if ((this.phase === 'play' || this.phase === 'escape') && this.time >= dur) this.beginClosing();
    if (this.phase === 'closing' && this.time >= dur + TUNING.round.closingSeconds) this.endRound();
  }

  private beginClosing(): void {
    this.setPhase('closing');
    const C = DIRECTOR.closing;
    for (const l of this.lights) {
      if (l.mode === 'off') continue;
      const at = this.time + this.rngMisc.float(0, C.lightsDieOverS);
      this.schedule(at, () => this.setLight(l, 'dying', C.dyingS, 'off', false));
    }
    if (RULES.closingDoors === 'lock_in_place') {
      for (const d of this.doors) {
        if (d.def.id === this.layout.exit.doorId || d.locked) continue;
        d.locked = true;
        d.by = 'world';
        this.nav.setDoorState(d.def.id, d.open, true);
        this.emit({ e: 'door', door: this.doorMsg(d) });
      }
    }
  }

  private endRound(): void {
    if (this.ended) return;
    this.ended = true;
    this.phase = 'ended';
    this.emit({ e: 'phase', phase: 'ended' });
    const surv = this.survivorList();
    const escaped = surv.filter((p) => p.life === 'escaped').length;
    const shotDone = this.objective.state.shot.done;
    let outcome: RoundOutcome;
    if (escaped === 0) outcome = 'none_escaped';
    else if (!shotDone) outcome = 'escaped_no_shot';
    else if (escaped === surv.length) outcome = 'all_escaped';
    else if (escaped === 1) outcome = 'one_escaped';
    else outcome = 'some_escaped';
    const all = this.clips.finish();
    const top = topClips(all);
    const S = TUNING.scoring;
    const stats: RoundResult['stats'] = {};
    for (const p of surv) {
      const mine = all.filter((c) => c.player === p.id);
      const topMine = top.filter((c) => c.player === p.id);
      p.stats.shots = mine.length;
      p.stats.timeAlive = round3(p.aliveT);
      p.stats.escaped = p.life === 'escaped';
      let pts = 0;
      if (this.objective.state.exit.open) pts += S.objective;
      if (shotDone) pts += S.shot;
      if (p.stats.escaped) pts += S.escape * (shotDone ? 1 : S.noShotEscapeFactor);
      if (outcome === 'all_escaped' && surv.length > 1) pts += S.allEscapedBonus;
      pts += p.stats.revives * S.revive;
      pts += topMine.reduce((a, c) => a + c.score, 0) * S.clip;
      p.stats.points = Math.round(pts);
      stats[p.id] = { ...p.stats };
    }
    const monsterWon = this.start.mode === 'hunt' && escaped === 0;
    if (this.monsterPlayer) {
      const st = emptyStats();
      st.points = Math.round((monsterWon ? S.huntMonsterWin : 0) + this.downsCaused * S.huntMonsterDown);
      stats[this.monsterPlayer] = st;
    }
    this.result = { outcome, shotDone, stats, clips: top, monsterWon };
    // AI memory: learning across rounds (host's machine).
    const m = this.memory;
    m.rounds += 1;
    for (const k of Object.keys(this.roundHideUse).sort()) m.hideKindUse[k] = (m.hideKindUse[k] ?? 0) + this.roundHideUse[k];
    for (const k of Object.keys(this.roundZoneFound).sort()) m.zoneUse[k] = (m.zoneUse[k] ?? 0) + this.roundZoneFound[k];
    this.host.saveAIMemory(m);
    this.emit({ e: 'roundEnd', result: this.result });
  }

  private checkEnd(): void {
    if (this.ended) return;
    const surv = this.survivorList();
    if (!surv.length) return;
    if (!surv.some((p) => p.life === 'alive')) this.endRound();
  }

  // ───────────────────────────── players ─────────────────────────────

  private updatePlayers(dt: number): void {
    for (const p of this.survivorList()) {
      p.graceT = Math.max(0, p.graceT - dt);
      if (p.life === 'alive') {
        p.aliveT += dt;
        // speed = distance travelled over the last speedWindowS (robust to bursty or sparse intents)
        p.moveHist[p.moveHistI] = p.tickMoved;
        p.moveHistI = (p.moveHistI + 1) % p.moveHist.length;
        p.tickMoved = 0;
        let sum = 0;
        for (const v of p.moveHist) sum += v;
        p.speed = sum / (p.moveHist.length * dt);
        p.moving = p.speed > RULES.moveMinSpeed;
        // stamina
        // claimed run AND heard as run: an honest client that stops claiming run stops draining at once (the speed
        // window lags a few ticks); a client hiding a run behind a 'walk' claim is held back by the move budget
        const running = !p.hiddenIn && p.moving && p.gait === 'run' && this.effectiveGait(p) === 'run';
        if (running) {
          p.stamina -= P.staminaRunDrain * dt; p.sinceStaminaUse = 0;
          if (p.stamina <= 0) p.exhausted = true;
        } else if (p.hiddenIn && p.holdBreath) {
          p.stamina -= P.staminaBreathDrain * dt; p.sinceStaminaUse = 0;
          if (p.stamina <= 0) { p.holdBreath = false; this.noise('breath', this.hideNoisePos(p), p.id); }
        } else {
          p.sinceStaminaUse += dt;
          if (p.sinceStaminaUse >= P.staminaRegenDelayS) p.stamina += P.staminaRegen * dt;
        }
        p.stamina = clamp(p.stamina, 0, 1);
        if (p.exhausted && p.stamina >= P.staminaMinToRun) p.exhausted = false;
        this.drainBatteries(p, dt);
        // footsteps: one per stride of distance travelled (stride = gait speed x step interval, tuning.player)
        const g = this.effectiveGait(p);
        if (!p.hiddenIn && p.moving && g !== 'idle') {
          const stride = STRIDE[g];
          if (p.stepDist >= stride) { p.stepDist = Math.min(p.stepDist - stride, stride); this.noise(`step_${g}` as NoiseKind, p.pos, p.id); }
        } else p.stepDist = 0;
        // breathing while hidden (holding breath = inaudible)
        if (p.hiddenIn && !p.holdBreath) {
          p.breathT += dt;
          if (p.breathT >= RULES.breathIntervalS) { p.breathT = 0; this.noise('breath', this.hideNoisePos(p), p.id, TUNING.noise.breath); }
        } else if (p.hiddenIn && p.holdBreath && TUNING.noise.holdBreathFactor > 0) {
          p.breathT += dt;
          if (p.breathT >= RULES.breathIntervalS) { p.breathT = 0; this.noise('breath', this.hideNoisePos(p), p.id, TUNING.noise.breath * TUNING.noise.holdBreathFactor); }
        }
        // movement budget for intent validation
        const rate = this.allowedSpeed(p) * TUNING.net.speedTolerance;
        p.moveBudget = Math.min(P.speedRun * TUNING.net.speedTolerance * RULES.moveBudgetCapS, p.moveBudget + rate * dt);
        this.checkEscapeByPosition(p);
      } else if (p.life === 'downed') {
        p.speed = 0; p.moving = false;
        this.drainBatteries(p, dt);
        if (p.draggedBy) continue;
        p.sinceHit += dt;
        const beingRevived = p.sinceHit < TUNING.revive.hitCooldownS + RULES.reviveDrainDelayS;
        if (!beingRevived) {
          p.reviveProgress = Math.max(0, p.reviveProgress - TUNING.revive.drainPerSecond * dt);
          p.bleedout = Math.max(0, p.bleedout - dt / TUNING.revive.bleedoutSeconds);
          if (p.bleedout <= 0) this.toSpectator(p);
        }
      }
    }
  }

  private drainBatteries(p: PlayerState, dt: number): void {
    const E = TUNING.equipment;
    if (p.flashlight) {
      p.flashBattery = Math.max(0, p.flashBattery - dt / E.flashBatterySeconds);
      if (p.flashBattery <= 0) p.flashlight = false;
    }
    p.camBattery = Math.max(0, p.camBattery - (p.camcorder ? dt : dt * E.camIdleDrainFactor) / E.camBatterySeconds);
    if (p.camBattery <= 0) p.camcorder = false;
  }

  /** Body stops (hidden, caught, escaped): no residual speed or half-taken stride carries over. */
  private stopMotion(p: PlayerState): void {
    p.speed = 0; p.moving = false; p.tickMoved = 0; p.stepDist = 0; p.moveHist.fill(0);
  }

  private allowedSpeed(p: PlayerState): number {
    if (p.stance === 'crouch') return P.speedWalk; // crouch-walk transitions; noise follows the measured speed anyway
    if (p.gait === 'run' && !p.exhausted) return P.speedRun;
    return P.speedWalk;
  }

  /** The gait the world hears: the claimed one, or the one implied by the measured speed if that is louder. */
  effectiveGait(p: PlayerState): Gait {
    if (!p.moving || p.hiddenIn || p.life !== 'alive') return 'idle';
    const tol = TUNING.net.speedTolerance;
    const implied: Gait = p.speed > P.speedWalk * tol ? 'run' : p.speed > P.speedSneak * tol ? 'walk' : 'sneak';
    const claimed: Gait = p.stance === 'crouch' && p.gait !== 'idle' ? 'sneak' : p.gait === 'idle' ? 'sneak' : p.gait;
    return GAIT_RANK[implied] > GAIT_RANK[claimed] ? implied : claimed;
  }

  private hideNoisePos(p: PlayerState): Vec3 {
    const h = p.hiddenIn ? this.hideById.get(p.hiddenIn) : undefined;
    return h ? withY(h.def.eye, 0) : copy(p.pos);
  }

  private pendingCorrections = new Set<PlayerId>();
  private pendingCorrect(p: PlayerState): void { this.pendingCorrections.add(p.id); }
  private flushCorrect(p: PlayerState): void {
    if (!this.pendingCorrections.delete(p.id)) return;
    this.correct(p);
  }
  private correct(p: PlayerState): void {
    this.emit({ e: 'correct', id: p.id, pos: copy(p.pos) }, p.id);
  }

  private checkEscapeByPosition(p: PlayerState): void {
    if (p.life !== 'alive' || p.hiddenIn || !this.objective.state.exit.open) return;
    if (dist2(p.pos, this.layout.exit.outside) <= RULES.escapeRadiusM) this.escape(p);
  }

  private escape(p: PlayerState): void {
    if (p.life !== 'alive') return;
    if (p.hiddenIn) this.leaveHide(p, true);
    for (const id of p.carrying.slice()) this.dropItem(p, id, this.layout.exit.pos, false);
    p.life = 'escaped';
    p.stats.escaped = true;
    p.camcorder = false;
    this.stopMotion(p);
    this.emit({ e: 'escaped', id: p.id });
    for (const m of this.monsters) m.forget(p.id);
    this.checkEnd();
  }

  private toSpectator(p: PlayerState): void {
    if (p.life === 'spectator') return;
    for (const id of p.carrying.slice()) this.dropItem(p, id, p.pos, false);
    p.life = 'spectator';
    p.draggedBy = null;
    p.reviveProgress = 0;
    p.camcorder = false;
    p.flashlight = false;
    this.emit({ e: 'spectator', id: p.id });
    for (const m of this.monsters) m.forget(p.id);
  }

  // ───────────────────────────── actions ─────────────────────────────

  /**
   * Within reach (XZ distance + slack) AND in line of sight from the eye: nothing is used through a wall or a closed
   * door. A hit within interactLosSlackM of the target still counts (targets sit on walls, in furniture, on the floor).
   */
  private inRange(p: PlayerState, pos: Vec3, range = P.interactRange): boolean {
    if (dist2(p.pos, pos) > range + RULES.interactSlackM) return false;
    return losSlack(this.collision, this.eye(p), withY(pos, Math.max(pos.y, RULES.interactTargetMinY)), RULES.interactLosSlackM);
  }

  private use(p: PlayerState, id: EntityId): void {
    if (p.life !== 'alive') return;
    if (p.hiddenIn) { if (id === p.hiddenIn) this.leaveHide(p); return; }
    if (id === this.layout.exit.id || (id === this.layout.exit.doorId && this.objective.state.exit.open)) { this.useExit(p); return; }
    if (id === this.layout.panel.id) { this.usePanel(p); return; }
    const door = this.doorById.get(id);
    if (door) { this.useDoor(p, door); return; }
    const item = this.itemById.get(id);
    if (item) { this.pickup(p, item); return; }
    const hide = this.hideById.get(id);
    if (hide) { this.enterHide(p, hide); return; }
    const prop = this.layout.props.find((q) => q.id === id);
    if (prop) this.useProp(p, prop.id, prop.kind, prop.pos);
  }

  private useDoor(p: PlayerState, d: DoorRuntime): void {
    if (!this.inRange(p, d.def.pos)) return;
    if (d.locked) {
      // Rattle: the state does not change; the event (by = the player) lets clients play the locked sound.
      this.noise('door', d.def.pos, p.id);
      this.emit({ e: 'door', door: { ...this.doorMsg(d), by: p.id } });
      return;
    }
    if (this.setDoor(d, !d.open, p.id)) this.noise('door', d.def.pos, p.id);
  }

  /** Change a door; closing is refused when a body stands in the doorway. */
  setDoor(d: DoorRuntime, open: boolean, by: string | null): boolean {
    if (d.open === open) return true;
    if (!open) {
      this.collision.setDoorOpen(d.def.id, false);
      const blocked = this.bodies().some((b) => dist2(b.pos, d.def.pos) <= RULES.doorBlockCheckM && this.collision.overlapsCapsule(b.pos, b.r * RULES.validateRadiusFactor, b.h));
      if (blocked) { this.collision.setDoorOpen(d.def.id, true); return false; }
    }
    d.open = open;
    d.by = by;
    this.collision.setDoorOpen(d.def.id, open);
    this.nav.setDoorState(d.def.id, open, d.locked);
    this.emit({ e: 'door', door: this.doorMsg(d) });
    return true;
  }

  private bodies(): Array<{ pos: Vec3; r: number; h: number }> {
    const out: Array<{ pos: Vec3; r: number; h: number }> = [];
    for (const p of this.survivorList()) if ((p.life === 'alive' && !p.hiddenIn) || p.life === 'downed') out.push({ pos: p.pos, r: P.radius, h: p.stance === 'crouch' ? P.crouchHeight : P.height });
    for (const m of this.monsters) { const c = monsterConfig(m.kind); out.push({ pos: m.pos, r: c.radius, h: c.height }); }
    return out;
  }

  private pickup(p: PlayerState, it: ItemRuntime): void {
    if (it.used || it.heldBy || !this.inRange(p, it.pos)) return;
    if (it.kind === 'battery') {
      p.flashBattery = Math.min(1, p.flashBattery + TUNING.equipment.batteryPickup);
      it.used = true;
    } else if (it.kind === 'note') {
      it.used = true;
      this.emit({ e: 'note', id: it.def.noteId ?? it.def.id, by: p.id });
    } else {
      it.heldBy = p.id;
      p.carrying.push(it.def.id);
    }
    this.noise('item_pick', it.pos, p.id);
    this.emit({ e: 'item', item: this.itemMsg(it) });
  }

  private dropLast(p: PlayerState): void {
    const id = p.carrying[p.carrying.length - 1];
    if (!id) return;
    this.dropItem(p, id, p.pos, true);
  }

  private dropItem(p: PlayerState, id: EntityId, at: Vec3, loud: boolean): void {
    const it = this.itemById.get(id);
    p.carrying = p.carrying.filter((c) => c !== id);
    if (!it) return;
    it.heldBy = null;
    it.pos = withY(at, 0);
    if (loud) this.noise('item_drop', it.pos, p.id);
    this.emit({ e: 'item', item: this.itemMsg(it) });
  }

  private usePanel(p: PlayerState): void {
    if (!this.inRange(p, this.layout.panel.pos)) return;
    const ex = this.objective.state.exit;
    if (ex.open) return;
    const carried = p.carrying.filter((id) => this.itemById.get(id)?.kind === ex.itemKind);
    if (!carried.length) return;
    for (const id of carried) {
      if (ex.inserted >= ex.required) break;
      const it = this.itemById.get(id)!;
      it.used = true; it.heldBy = null; it.pos = copy(this.layout.panel.pos);
      p.carrying = p.carrying.filter((c) => c !== id);
      ex.inserted++;
      p.stats.itemsDelivered++;
      this.emit({ e: 'item', item: this.itemMsg(it) });
    }
    this.noise('panel', this.layout.panel.pos, p.id);
    if (ex.inserted >= ex.required) this.openExit();
    this.emit({ e: 'objective', objective: cloneObjective(this.objective.state) });
  }

  private openExit(): void {
    const ex = this.objective.state.exit;
    ex.open = true;
    const d = this.doorById.get(this.layout.exit.doorId);
    if (d) {
      d.locked = false;
      this.nav.setDoorState(d.def.id, d.open, false);
      if (!this.setDoor(d, true, 'world')) this.emit({ e: 'door', door: this.doorMsg(d) });
    }
    if (this.phase === 'play') this.setPhase('escape');
  }

  private useExit(p: PlayerState): void {
    const d = this.doorById.get(this.layout.exit.doorId);
    const near = this.inRange(p, this.layout.exit.pos) || (d && this.inRange(p, d.def.pos));
    if (!near) return;
    if (!this.objective.state.exit.open) {
      this.noise('door', this.layout.exit.pos, p.id);
      if (d) this.emit({ e: 'door', door: { ...this.doorMsg(d), by: p.id } });
      return;
    }
    this.escape(p);
  }

  private useProp(p: PlayerState, id: EntityId, kind: string, pos: Vec3): void {
    const u = (RULES.usableProps as Record<string, { scare: string; noise: string }>)[kind];
    if (!u || !this.inRange(p, pos)) return;
    this.emit({ e: 'scare', kind: u.scare, id, pos: copy(pos), params: { by: p.id } });
    this.noise(u.noise as NoiseKind, pos, p.id);
  }

  private enterHide(p: PlayerState, h: HideRuntime): void {
    if (h.occupant) return;
    if (!this.inRange(p, h.def.exit) && !this.inRange(p, h.def.eye)) return;
    h.occupant = p.id;
    p.hiddenIn = h.def.id;
    p.pos = withY(h.def.eye, 0);
    this.stopMotion(p);
    p.breathT = 0;
    this.roundHideUse[h.def.kind] = (this.roundHideUse[h.def.kind] ?? 0) + 1;
    this.noise('hide_enter', p.pos, p.id);
    this.emit({ e: 'hide', id: h.def.id, occupant: p.id });
    for (const m of this.monsters) m.onHideEnter(this.aiWorld, p.id, h.def.id);
  }

  private leaveHide(p: PlayerState, silent = false): void {
    const h = p.hiddenIn ? this.hideById.get(p.hiddenIn) : undefined;
    p.hiddenIn = null;
    p.holdBreath = false;
    if (!h) return;
    h.occupant = null;
    let out = withY(h.def.exit, 0);
    if (this.collision.overlapsCapsule(out, P.radius * RULES.validateRadiusFactor, P.height)) out = this.nav.nearestWalkable(out);
    p.pos = out;
    p.moveBudget = 0;
    p.lastIntentT = this.time;
    if (!silent) this.noise('hide_exit', out, p.id);
    this.emit({ e: 'hide', id: h.def.id, occupant: null });
    this.emit({ e: 'correct', id: p.id, pos: copy(out) }, p.id);
    for (const m of this.monsters) m.onHideExit(p.id, h.def.id);
  }

  private hit(p: PlayerState, targetId: PlayerId): void {
    const t = this.players.get(targetId);
    if (!t || t === p || p.life !== 'alive' || p.hiddenIn || t.life !== 'downed' || t.draggedBy) return;
    if (!this.inRange(p, t.pos, TUNING.revive.reviveRangeM)) return;
    if (this.time - (t.lastHitAt[p.id] ?? -Infinity) < TUNING.revive.hitCooldownS - 1e-9) return;
    t.lastHitAt[p.id] = this.time;
    t.sinceHit = 0;
    t.reviveProgress = Math.min(1, t.reviveProgress + 1 / Math.max(1, t.reviveNeeded));
    this.noise('revive_hit', t.pos, p.id); // AT THE TARGET: the downed body is where the slaps are heard
    this.emit({ e: 'reviveHit', target: t.id, by: p.id, progress: round3(t.reviveProgress) });
    if (t.reviveProgress >= 1 - 1e-9) {
      t.life = 'alive';
      t.reviveProgress = 0;
      t.graceT = TUNING.revive.graceAfterReviveS;
      t.moveBudget = 0;
      t.lastIntentT = this.time;
      p.stats.revives++;
      this.emit({ e: 'revived', id: t.id, by: p.id });
    }
  }

  private ping(p: PlayerState, kind: PingKind, pos: Vec3): void {
    if (p.life !== 'alive' && p.life !== 'downed') return;
    if (this.time - p.pingAt < RULES.pingCooldownS) return;
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
    p.pingAt = this.time;
    this.emit({ e: 'ping', from: p.id, kind, pos: copy(pos) });
    // Pings are silent to the monster, except "help" from a downed player (heard faintly).
    if (p.life === 'downed' && kind === 'help') this.noise('help_ping', p.pos, p.id);
  }

  // ───────────────────────────── hunt mode (minimal, M3) ─────────────────────────────

  private monsterIntentT = 0;
  private applyMonsterIntent(intent: Intent): void {
    const m = this.monsters.find((q) => q.controlledBy === this.monsterPlayer);
    if (!m || !intent.pos) return;
    if (!(intent.seq > this.monsterIntentSeq)) return; // stale or duplicate (unreliable channel), as for survivors
    this.monsterIntentSeq = intent.seq;
    const c = monsterConfig(m.kind);
    const elapsed = clamp(this.time - this.monsterIntentT, this.dt, RULES.moveBudgetCapS); // a long gap is not a speed budget
    this.monsterIntentT = this.time;
    const max = c.speed.chase * c.hunt.speedMult * TUNING.net.speedTolerance * elapsed + 1e-6;
    const d = dist2(m.pos, intent.pos);
    let pos = { x: intent.pos.x, y: 0, z: intent.pos.z };
    if (d > max) pos = { x: m.pos.x + (pos.x - m.pos.x) * (max / d), y: 0, z: m.pos.z + (pos.z - m.pos.z) * (max / d) };
    if (this.collision.overlapsCapsule(pos, c.radius * RULES.validateRadiusFactor, c.height)) pos = copy(m.pos);
    m.setControlled(pos, intent.yaw, intent.pitch, d / elapsed > RULES.moveMinSpeed, intent.gait === 'run');
  }

  private applyMonsterAction(action: Action): void {
    if (action.a !== 'ability' || action.id !== 'grab') return;
    const m = this.monsters.find((q) => q.controlledBy === this.monsterPlayer);
    if (!m) return;
    const c = monsterConfig(m.kind);
    const eye = withY(m.pos, c.height * DIRECTOR.ai.eyeHeightFrac);
    for (const p of this.survivorList()) {
      if (p.life !== 'alive' || p.hiddenIn || p.graceT > 0) continue;
      if (dist2(p.pos, m.pos) > TUNING.catch.rangeM) continue;
      if (!this.collision.lineOfSight(eye, this.chest(p))) continue;
      this.catchPlayer(p.id, m.id);
      return;
    }
  }

  // ───────────────────────────── AI world effects ─────────────────────────────

  catchPlayer(pid: PlayerId, by: EntityId): boolean {
    const p = this.players.get(pid);
    if (!p || p.life !== 'alive' || p.graceT > 0) return false;
    if (p.hiddenIn) this.leaveHide(p, true);
    this.emit({ e: 'caught', id: p.id, by });
    this.recentCatches.push({ t: this.time, victim: p.id, by });
    const zone = this.nav.zoneAt(p.pos)?.zone;
    if (zone) this.roundZoneFound[zone] = (this.roundZoneFound[zone] ?? 0) + 1;
    this.downsCaused++;
    p.life = 'downed';
    p.downs++;
    p.stats.downs++;
    p.camcorder = false;
    this.stopMotion(p);
    const hits = TUNING.revive.hitsPerDown;
    p.reviveNeeded = hits[Math.min(p.downs - 1, hits.length - 1)];
    p.reviveProgress = 0;
    p.bleedout = 1;
    p.sinceHit = Infinity;
    p.lastHitAt = {};
    this.emit({ e: 'downed', id: p.id, by, downs: p.downs, needed: p.reviveNeeded });
    this.director.onDown();
    if (this.solo) { this.endRound(); return true; } // BRIEF §2: solo, caught = round over immediately
    this.checkEnd();
    return true;
  }

  /** Live read-only getters on a plain object (arrow functions keep `this` = the Sim). */
  private live<T extends object>(o: T, getters: Record<string, () => unknown>): T {
    for (const k of Object.keys(getters)) Object.defineProperty(o, k, { get: getters[k], enumerable: true });
    return o;
  }

  private makeAIWorld(): AIWorld {
    const base: Omit<AIWorld, 'time' | 'phase' | 'closing' | 'solo'> = {
      layout: this.layout,
      collision: this.collision,
      nav: this.nav,
      memory: this.memory,
      survivors: () => this.survivorViews(),
      doors: () => this.doors,
      hideSpots: () => this.hides,
      hint: () => (this.flags.directorDisabled || this.flags.monsterNoBias ? null : this.director.hint()),
      roomBias: () => {
        const o = this.objective;
        if (this.flags.monsterNoBias) return null;
        if (o.target.kind !== 'room' || o.state.shot.done || !o.target.pos || !o.target.room) return null;
        return { room: o.target.room, pos: o.target.pos, due: !this.flags.directorDisabled && this.director.roomVisitDue };
      },
      roomVisited: () => this.director.onRoomVisited(this.time),
      openDoor: (id, by) => {
        const d = this.doorById.get(id);
        if (!d || d.open) return;
        if (d.locked && !(this.phase === 'closing' && DIRECTOR.ai.monsterOpensLockedInClosing)) return;
        if (this.setDoor(d, true, by)) this.noise('door', d.def.pos, by);
      },
      catchPlayer: (pid, by) => this.catchPlayer(pid, by),
      startDrag: (pid, by) => {
        const p = this.players.get(pid);
        if (!p || p.life !== 'downed') return;
        p.draggedBy = by;
        this.emit({ e: 'dragged', id: pid, by });
      },
      moveDragged: (pid, pos) => { const p = this.players.get(pid); if (p && p.draggedBy) p.pos = withY(pos, 0); },
      endDrag: (pid) => { const p = this.players.get(pid); if (p && p.life === 'downed') this.toSpectator(p); },
      openHideSpot: (hideId, by) => {
        const h = this.hideById.get(hideId);
        if (!h) return null;
        this.emit({ e: 'scare', kind: 'hide_check', id: hideId, pos: copy(h.def.eye), params: { by } });
        return h.occupant;
      },
    };
    return this.live(base as AIWorld, {
      time: () => this.time, phase: () => this.phase, closing: () => this.phase === 'closing', solo: () => this.solo,
    });
  }

  private makeDirectorWorld(): DirectorWorld {
    const base: Omit<DirectorWorld, 'time' | 'playTime' | 'phase' | 'solo'> = {
      layout: this.layout,
      collision: this.collision,
      nav: this.nav,
      survivors: () => this.survivorViews(),
      monsters: () => this.monsters,
      lights: () => this.lights,
      doors: () => this.doors,
      shot: () => ({ targetKind: this.objective.target.kind, target: this.objective.target, done: this.objective.state.shot.done }),
      setLight: (id, mode, after, revert, working) => { const l = this.lightById.get(id); if (l) this.setLight(l, mode, after, revert, working); },
      setDoor: (id, open) => { const d = this.doorById.get(id); return !!d && !d.locked && this.setDoor(d, open, null); },
      scare: (ev, to) => this.emit({ e: 'scare', ...stripUndefined(ev) } as GameEvent, to),
      shotWindow: (s: number) => { this.objective.activeUntil = Math.max(this.objective.activeUntil, this.time + s); },
    };
    return this.live(base as DirectorWorld, {
      time: () => this.time, playTime: () => Math.max(0, this.time - this.playStartT), phase: () => this.phase, solo: () => this.solo,
    });
  }

  private setLight(l: LightRuntime, mode: LightMode, revertAfterS: number | null, revertMode: LightMode | null, working?: boolean): void {
    if (working === false) l.working = false;
    l.mode = mode;
    this.emit({ e: 'light', light: this.lightMsg(l) });
    if (revertAfterS !== null && revertMode) {
      this.schedule(this.time + revertAfterS, () => {
        if (l.mode !== mode) return;
        l.mode = revertMode;
        this.emit({ e: 'light', light: this.lightMsg(l) });
      });
    }
  }

  // ───────────────────────────── monsters & noise ─────────────────────────────

  noise(kind: NoiseKind, pos: Vec3, src: string, radius = noiseRadius(kind)): void {
    if (radius <= 0) return;
    const rec: NoiseRec = { id: ++this.noiseSeq, t: round3(this.time), pos: withY(pos, 0), radius, kind, src };
    this.noiseQueue.push(rec);
    if (this.start.mode === 'hunt') this.emit({ e: 'noise', pos: rec.pos, radius, kind, src }, 'hunter');
  }

  private updateMonsters(dt: number): void {
    const queue = this.noiseQueue;
    if (!queue.length) {
      // the common tick: no noise to propagate, no allocations
      if (!this.flags.monsterDisabled) for (const m of this.monsters) m.update(this.aiWorld, dt, NO_NOISE);
      return;
    }
    this.noiseQueue = [];
    const ctx = { collision: this.collision, nav: this.nav, doors: this.doors };
    const logs: NoiseDebug[] = queue.map((n) => ({ ...n, heard: {} }));
    for (const m of this.monsters) {
      const heard: HeardNoise[] = [];
      if (!m.controlledBy) {
        queue.forEach((n, i) => {
          if (this.monsterIds.has(n.src)) return;
          const hr = propagate(n, m.pos, m.hearingMult(this.aiWorld), ctx);
          logs[i].heard[m.id] = { heard: hr.heard, loudness: round3(hr.loudness), effDist: round3(hr.effDist), route: hr.route, walls: hr.walls, doors: hr.doors };
          if (hr.heard) heard.push({ noise: n, hear: hr });
        });
      }
      if (this.flags.monsterDisabled) continue;
      m.update(this.aiWorld, dt, heard);
    }
    this.noiseLog.push(...logs);
    if (this.noiseLog.length > 40) this.noiseLog.splice(0, this.noiseLog.length - 40);
  }

  private chest(p: PlayerState): Vec3 { return withY(p.pos, p.pos.y + (p.stance === 'crouch' ? RULES.chestCrouch : RULES.chestStand)); }

  private eye(p: PlayerState): Vec3 {
    if (p.hiddenIn) { const h = this.hideById.get(p.hiddenIn); if (h) return copy(h.def.eye); }
    if (p.life === 'downed') return withY(p.pos, p.pos.y + DOWNED_EYE_Y); // the client's downed camera height
    return withY(p.pos, p.pos.y + (p.stance === 'crouch' ? P.eyeCrouch : P.eyeStand));
  }

  private survivorViews(): DirectorSurvivor[] {
    if (this.svCache.tick === this.tick) return this.svCache.list;
    const list: DirectorSurvivor[] = [];
    for (const p of this.survivorList()) {
      const eye = this.eye(p);
      const v: SurvivorView & { flashBattery: number } = {
        id: p.id, pos: copy(p.pos), eye, chest: this.chest(p), head: withY(eye, eye.y + RULES.headOffsetM),
        yaw: p.yaw, pitch: p.pitch, life: p.life, hiddenIn: p.hiddenIn, stance: p.stance, gait: this.effectiveGait(p),
        moving: p.moving, flashlight: p.flashlight, camcorder: p.camcorder, lit: p.lit, graceT: p.graceT, draggedBy: p.draggedBy,
        flashBattery: p.flashBattery,
      };
      list.push(v);
    }
    this.svCache = { tick: this.tick, list };
    return list;
  }

  /** Is each survivor inside a working light's range (with line of sight to it)? Evaluated at ai.litEvalHz. */
  private evalLit(force: boolean, dt = 0): void {
    this.litAcc += dt;
    if (!force && this.litAcc < 1 / DIRECTOR.ai.litEvalHz) return;
    this.litAcc = 0;
    for (const p of this.survivorList()) {
      if (p.life !== 'alive') { p.lit = false; continue; }
      const c = this.chest(p);
      p.lit = this.lights.some((l) => l.working && (l.mode === 'on' || l.mode === 'flicker')
        && Math.hypot(l.def.pos.x - c.x, l.def.pos.y - c.y, l.def.pos.z - c.z) <= l.def.range * DIRECTOR.ai.litRangeFrac
        && this.collision.lineOfSight(l.def.pos, c));
    }
  }

  // ───────────────────────────── objective shot & clips ─────────────────────────────

  private camPose(p: PlayerState): CamPose {
    const eye = this.eye(p);
    const h = p.hiddenIn ? this.hideById.get(p.hiddenIn) : undefined;
    if (!h) return { eye, yaw: p.yaw, pitch: p.pitch };
    // Filming out of a hide spot: line of sight from the spot's opening (between the eye and the exit), at eye height.
    const f = RULES.hideViewPortFrac;
    const losFrom = { x: eye.x + (h.def.exit.x - eye.x) * f, y: eye.y, z: eye.z + (h.def.exit.z - eye.z) * f };
    return { eye, yaw: p.yaw, pitch: p.pitch, losFrom };
  }

  private monsterPoints(m: MonsterBrain): Vec3[] {
    const h = monsterConfig(m.kind).height;
    return OBJECTIVES.shotEval.monsterPointsFrac.map((f) => withY(m.pos, m.pos.y + h * f));
  }

  /** Alive or downed (a downed survivor can still raise the camcorder, from the floor), camcorder up, battery left. */
  private filming(p: PlayerState): boolean { return (p.life === 'alive' || p.life === 'downed') && p.camcorder && p.camBattery > 0; }

  private evalShot(dt: number): void {
    const o = this.objective;
    if (o.state.shot.done || this.phase === 'arrival') return; // the shot counts from the play phase on (no free arrival shot)
    const E = OBJECTIVES.shotEval;
    this.shotAcc += dt;
    const h = 1 / E.hz;
    while (this.shotAcc >= h) {
      this.shotAcc -= h;
      let best = 0, bestBy: PlayerId | null = null;
      for (const p of this.survivorList()) {
        const ok = this.filming(p) && this.shotCondition(p);
        const v = ok ? (o.hold[p.id] ?? 0) + h : Math.max(0, (o.hold[p.id] ?? 0) - E.holdDecayPerS * h);
        o.hold[p.id] = v;
        if (v > best) { best = v; bestBy = p.id; }
      }
      const prog = clamp(best / Math.max(0.01, o.holdS), 0, 1);
      o.state.shot.progress = round3(prog);
      const step = Math.floor(prog / E.progressStep);
      if (prog >= 1) {
        o.state.shot.done = true;
        o.state.shot.by = bestBy;
        this.emit({ e: 'objective', objective: cloneObjective(o.state) });
        return;
      }
      if (step !== this.lastProgressStep) { this.lastProgressStep = step; this.emit({ e: 'objective', objective: cloneObjective(o.state) }); }
    }
  }

  private shotCondition(p: PlayerState): boolean {
    const o = this.objective;
    const t = o.target;
    const pose = this.camPose(p);
    switch (t.kind) {
      case 'monster':
        return this.monsters.some((m) => { const hit = camViewAny(pose, this.monsterPoints(m), this.collision); return hit.inView && hit.dist <= (o.distM ?? CAMCORDER.rangeM); });
      case 'room':
        return this.monsters.some((m) => this.nav.zoneAt(m.pos)?.room === t.room && camViewAny(pose, this.monsterPoints(m), this.collision).inView);
      case 'elevator':
      case 'bell':
        return this.time <= o.activeUntil && !!t.pos && camView(pose, t.pos, this.collision, OBJECTIVES.shotEval.targetRangeM).inView;
      case 'anomaly':
        return !!t.pos && camView(pose, t.pos, this.collision, o.distM ?? OBJECTIVES.shotEval.targetRangeM).inView;
      case 'zone':
        return this.nav.zoneAt(p.pos)?.room === t.room;
      default:
        return false;
    }
  }

  private evalClips(dt: number): void {
    const C = TUNING.clips;
    this.clipAcc += dt;
    const h = 1 / C.evalHz;
    while (this.clipAcc >= h) {
      this.clipAcc -= h;
      for (const p of this.survivorList()) {
        if (!this.filming(p)) { this.clips.frame(p.id, this.time, 0, []); continue; }
        const pose = this.camPose(p);
        let s = 0;
        const tags: string[] = [];
        let monsterInView = false;
        for (const m of this.monsters) {
          const hit = camViewAny(pose, this.monsterPoints(m), this.collision);
          if (!hit.inView) continue;
          monsterInView = true;
          const cw = 1 - C.frameCenterWeight * hit.center;
          s += C.monsterBase * cw;
          tags.push('monster');
          if (hit.dist < C.monsterCloseM) { s += C.monsterCloseBonus * (1 - hit.dist / C.monsterCloseM) * cw; tags.push('monster_close'); }
        }
        for (const a of this.layout.anomalies) {
          const hit = camView(pose, withY(a.pos, Math.max(a.pos.y, OBJECTIVES.shotEval.targetMinY.anomaly)), this.collision);
          if (hit.inView) { s += C.anomaly * (1 - C.frameCenterWeight * hit.center); tags.push(`anomaly:${a.id}`); }
        }
        const t = this.objective.target;
        if (t.pos && t.kind !== 'monster' && t.kind !== 'zone') {
          const hit = camView(pose, t.pos, this.collision, OBJECTIVES.shotEval.targetRangeM);
          if (hit.inView) { s += C.objectiveTarget; tags.push('objective'); }
        }
        for (const c of this.recentCatches) {
          const victim = this.players.get(c.victim);
          const seen = c.victim === p.id || monsterInView || (victim && camView(pose, this.chest(victim), this.collision).inView);
          if (seen) { s += C.catchBonus; tags.push('catch'); break; }
        }
        this.clips.frame(p.id, this.time, s, [...new Set(tags)]);
      }
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** Every survivor in roster order (a cached array: do not mutate). */
  survivorList(): readonly PlayerState[] { return this.playerList; }

  private schedule(at: number, fn: () => void): void { this.timers.push({ at, seq: ++this.timerSeq, fn }); }

  private runTimers(): void {
    if (!this.timers.length) return;
    const due = this.timers.filter((t) => t.at <= this.time + 1e-9).sort((a, b) => a.at - b.at || a.seq - b.seq);
    if (!due.length) return;
    this.timers = this.timers.filter((t) => t.at > this.time + 1e-9);
    for (const t of due) t.fn();
  }

  emit(ev: GameEvent, to: EventTarget = 'all'): void { this.events.push({ to, ev }); }

  private playerSnap(p: PlayerState): PlayerSnap {
    return {
      id: p.id, pos: copy(p.pos), yaw: p.yaw, pitch: p.pitch, stance: p.stance, gait: this.effectiveGait(p), life: p.life, role: p.role,
      flashlight: p.flashlight, flashFlicker: p.flashlight && p.flashBattery < TUNING.equipment.flashFlickerBelow, camcorder: p.camcorder,
      hiddenIn: p.hiddenIn, carrying: p.carrying.map((id) => this.itemById.get(id)!.kind),
      flashBattery: round3(p.flashBattery), camBattery: round3(p.camBattery), stamina: round3(p.stamina),
      reviveProgress: round3(p.reviveProgress), reviveNeeded: p.reviveNeeded, bleedout: round3(p.bleedout), downs: p.downs,
    };
  }

  private doorMsg(d: DoorRuntime): DoorStateMsg { return { id: d.def.id, open: d.open, locked: d.locked, by: d.by }; }
  private itemMsg(i: ItemRuntime): ItemStateMsg { return { id: i.def.id, kind: i.kind, pos: copy(i.pos), heldBy: i.heldBy, used: i.used }; }
  private lightMsg(l: LightRuntime): LightStateMsg { return { id: l.def.id, mode: l.mode }; }

  monsterSnaps(): MonsterSnap[] { return this.monsters.map((m) => m.snapshot()); }
}

function newPlayer(id: PlayerId, name: string, slot: number, pos: Vec3, yaw: number, speedWindowTicks: number): PlayerState {
  return {
    id, name, role: 'survivor', slot, pos: withY(pos, 0), yaw, pitch: 0, stance: 'stand', gait: 'idle',
    flashlight: false, camcorder: false, holdBreath: false, life: 'alive', hiddenIn: null, carrying: [],
    flashBattery: 1, camBattery: 1, stamina: 1, sinceStaminaUse: 0, exhausted: false, stepDist: 0, breathT: 0,
    tickMoved: 0, moveHist: new Array<number>(speedWindowTicks).fill(0), moveHistI: 0,
    moveBudget: P.speedRun * TUNING.net.speedTolerance * RULES.moveBudgetStartS, speed: 0, moving: false, lastIntentT: 0, intentSeq: -Infinity,
    reviveProgress: 0, reviveNeeded: 0, bleedout: 1, downs: 0, sinceHit: Infinity, graceT: 0, lastHitAt: {}, pingAt: -Infinity,
    draggedBy: null, lit: false, connected: true, stats: emptyStats(), aliveT: 0,
  };
}

function sanitizeMemory(m: AIMemory | null | undefined): AIMemory {
  return {
    hideKindUse: { ...(m?.hideKindUse ?? {}) },
    zoneUse: { ...(m?.zoneUse ?? {}) },
    rounds: Number.isFinite(m?.rounds) ? (m!.rounds) : 0,
  };
}

function cloneObjective(o: ObjectiveState): ObjectiveState {
  return { exit: { ...o.exit }, shot: { ...o.shot, params: { ...o.shot.params } } };
}

function stripUndefined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) { const v = (o as Record<string, unknown>)[k]; if (v !== undefined) out[k] = v; }
  return out as T;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
const NO_NOISE: readonly HeardNoise[] = [];
