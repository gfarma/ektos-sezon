// The authoritative round simulation (host only, pure: runs in Node). The level comes in already built (SimLevel) so the
// same code runs against the real generator/collision/navgrid (sim.ts) and against test doubles (sim/testing).
// Rules: phases with timers, intent validation, batteries, stamina, footstep/action noise and its propagation,
// doors/items/hide spots/panel/exit, down & revive & drag, objective + shot, clip scoring, outcome + points.
import { Rng } from '../core/rng';
import type { LevelLayout } from '../level/layout';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type {
  Action, AIMemory, ClipRef, DoorStateMsg, EntityId, FullState, GameEvent, Gait, Intent, ItemStateMsg, LightMode, LightStateMsg,
  MonsterSnap, NoiseKind, ObjectiveState, PingKind, PlayerId, PlayerSnap, RosterEntry, RoundOutcome, RoundPhase, RoundResult, RoundStart,
  SimHost, Snapshot, Vec3,
} from './types';
import {
  CAMCORDER, DIRECTOR, DOWNED_EYE_Y, HIDE_VIEW, HUNT, OBJECTIVES, RULES, SCORING, STATUE, TUNING, gearMultipliers, huntAbilities, monsterConfig,
  noiseRadius,
} from './params';
import { angleBetween, clamp, copy, dist2, forward, pathLength, sub, withY, wrap } from './geom';
import {
  closedDoorsCrossed, emptyStats, gearMult, makeDoor, type DoorRuntime, type HideRuntime, type ItemRuntime, type LightRuntime, type NoiseRec, type PlayerState,
  type SimLevel,
} from './state';
import { propagate, type HearResult } from './noise';
import { camView, camViewAny, losSlack, type CamPose, type HideFrame, type OverlayMask } from './camview';
import { localBoxToWorld, propBoxes } from '../level/catalog';
import { EXIT_CFG, chooseObjective, findShotTargets, hasShot, type ObjectiveRuntime, type ShotTarget } from './objective';
import { ClipRecorder, clipPoints, topClips } from './clips';
import { createBrain, spawnBodies, type MimicBrain } from './ai/brains';
import type { AIWorld, HeardNoise, MonsterBrain, MonsterDebug, SurvivorView } from './ai/world';
import { Director, type DirectorSurvivor, type DirectorWorld } from './director/director';
import { HuntController, type HuntCtx } from './hunt';
import { ReelRecorder } from './reel';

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
  /** Tests: spawn only this many bodies (a statue test with one Mannequin). */
  monsterCount?: number;
  /** Tests: monsters never catch (a bot can film them up close). */
  noCatch?: boolean;
}

/** awaitLoad (DECISIONS 22): the round clock (the arrival grace, the time limit) starts only when every player of the
 *  roster has loaded the round: its first intent, or markLoaded(pid) (net, when slot.loading clears), or it left; at
 *  most objectives.json rules.loadWaitMaxS after the Sim starts. Until then the round stays in the arrival (the monster
 *  dormant: nobody can be caught). class Sim (the game) waits by default; SimCore (tests, bots) does not. */
export interface SimOptions { start: RoundStart; host: SimHost; level?: SimLevel; flags?: SimFlags; awaitLoad?: boolean }

/** Sim.test: tests and the e2e harness force rule outcomes. Each call is queued and applied at the start of the next
 *  step(), through the same code paths as the real rule (events drain normally). */
export interface SimTestApi {
  /** The survivor goes down as if caught (caught + downed events; solo: the round ends). */
  down(pid: PlayerId): void;
  /** The survivor becomes a spectator (drops what it carries). */
  spectator(pid: PlayerId): void;
  /** The round ends now (outcome from the current state). */
  end(): void;
  /** Teleport a survivor (feet position); the player gets a 'correct'. */
  move(pid: PlayerId, pos: Vec3): void;
}

/** Per-player points by part (they add up to stats.points before rounding). */
export interface PointsBreakdown {
  objectiveTeam: number; objectiveOwn: number; shotTeam: number; shotOwn: number; escape: number; allEscaped: number;
  revives: number; clips: number; finale: number; total: number;
}

export type EventTarget = 'all' | 'hunter' | PlayerId;
export interface OutEvent { to: EventTarget; ev: GameEvent }

export interface NoiseDebug extends NoiseRec { heard: Record<EntityId, Pick<HearResult, 'heard' | 'loudness' | 'effDist' | 'route' | 'walls' | 'doors'>> }

export interface SimDebug {
  tick: number; time: number; phase: RoundPhase; timeLeft: number;
  /** The round clock waits for every player to load (SimOptions.awaitLoad): started, when, who it still waits for. */
  loading: { started: boolean; roundT0: number | null; waiting: PlayerId[] };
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
  hunt: { hunter: PlayerId | null; body: EntityId | null; abilities: string[]; cooldowns: Record<string, number>; budget: number; lunging: boolean } | null;
  finale: { relentless: boolean; done: boolean };
  reel: { frames: number; capacity: number };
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
  /** Sim time at which the round clock started (every player loaded); null while it waits (awaitLoad). */
  private roundT0: number | null = 0;
  private readonly awaitIds: PlayerId[] = [];
  private readonly loadedIds = new Set<PlayerId>();
  /** The finale's key was taken while the clock still waits: the play phase starts when it starts. */
  private pendingPlay = false;
  private shotAcc = 0;
  private clipAcc = 0;
  private litAcc = 0;
  private recentCatches: Array<{ t: number; victim: PlayerId; by: EntityId }> = [];
  private roundHideUse: Record<string, number> = {};
  private roundZoneFound: Record<string, number> = {};
  private downsCaused = 0;
  private lastProgressStep = 0;
  private svCache: { tick: number; list: DirectorSurvivor[] } = { tick: -1, list: [] };
  /** hide spot id -> its furniture's collision boxes (camcorder line of sight from inside it) */
  private readonly hideFrames = new Map<EntityId, HideFrame>();
  private readonly playerList: PlayerState[] = []; // survivors in roster order (never removed: leavers become spectators)
  private readonly monsterIds = new Set<EntityId>();
  private readonly aiWorld: AIWorld;
  private readonly dirWorld: DirectorWorld;
  private readonly dt = 1 / TUNING.sim.hz;
  private readonly rngHunt: Rng;
  private readonly roster: RosterEntry[];
  /** Hunt mode state: the hunter's move budget, last intent seq, lunge, 'frozen' correction sent. */
  private readonly hunt = new HuntController();
  private huntCtx: HuntCtx | null = null;
  private hunterBudget = 0;
  private hunterSeq = -Infinity;
  private lungeUntil = -Infinity;
  private hunterHeld = false;
  /** Monster speeds measured over the last step (m/s), for 'monster_moving' shots and debug. */
  private readonly monsterSpeed = new Map<EntityId, number>();
  private readonly monsterPrev = new Map<EntityId, Vec3>();
  /** When each body last moved (the Mannequins move in steps: the pauses between steps still read as moving). */
  private readonly monsterMovedAt = new Map<EntityId, number>();
  /** The finale's exit item was picked up: the monster hunts relentlessly. */
  private finaleRelentless = false;
  private finaleKeyTaken = false;
  private finaleDone = false;
  private readonly testQueue: Array<() => void> = [];
  private forcing = false;
  /** M4: replay frames and events for the debrief reel. */
  readonly reel: ReelRecorder;
  /** Per-player points by part, set at round end. */
  points: Record<PlayerId, PointsBreakdown> = {};
  /** Gear actually applied per player (ids) and ignored (unknown / beyond gearSlots). */
  readonly gearUsed: Record<PlayerId, { used: string[]; ignored: string[] }> = {};
  readonly test: SimTestApi;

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
    this.rngHunt = root.fork('hunt');
    const hunterEntry = opts.start.mode === 'hunt' ? opts.start.roster.find((r) => r.role === 'monster') : undefined;
    const survivors = opts.start.roster.filter((r) => r.role === 'survivor' || (opts.start.mode !== 'hunt' && r.role === 'monster'));
    this.roster = survivors.map((r) => ({ ...r, gear: (r.gear ?? []).slice() }));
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
    this.objective = chooseObjective({ layout: this.layout, nav: this.nav, collision: this.collision, floor: opts.start.floor, monster: opts.start.monster }, rngObj);
    // Load-time work instead of a hitch in the middle of the round (measured 10-50 ms each on the real level): the
    // director's bell/elevator targets (cached per layout) and the nav's reachable-point list (randomPoint).
    for (const k of WARM_TARGETS) findShotTargets(k, this);
    this.nav.randomPoint(new Rng(0));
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
      const p = newPlayer(r.id, r.name, i, sp, this.layout.spawn.yaw, {
        speed: Math.max(1, Math.round(RULES.speedWindowS / this.dt)), turn: Math.max(1, Math.round(STATUE.turnWindowS / this.dt)),
        rewind: hunterEntry ? Math.ceil(HUNT.abilities.grab.rewindS / this.dt) + 1 : 0,
      });
      const g = gearMultipliers(r.gear);
      p.gear = g.mult;
      this.gearUsed[r.id] = { used: g.used, ignored: g.ignored };
      this.players.set(r.id, p);
      this.playerList.push(p);
    });
    this.monsterPlayer = hunterEntry?.id ?? null;
    if (opts.awaitLoad) {
      this.roundT0 = null;
      for (const r of opts.start.roster) this.awaitIds.push(r.id);
    }

    const spawns = spawnBodies({ layout: this.layout, nav: this.nav, collision: this.collision, rng: this.rngMisc, kind: opts.start.monster, first: opts.flags?.monsterSpawn })
      .slice(0, Math.max(1, opts.flags?.monsterCount ?? Infinity));
    spawns.forEach((pos, i) => {
      const brain = createBrain(opts.start.monster, { id: `m${i + 1}`, kind: opts.start.monster, pos, yaw: opts.flags?.monsterYaw ?? 0, rng: rngAI.fork(`m${i + 1}`) });
      if (i === 0 && this.monsterPlayer) brain.controlledBy = this.monsterPlayer;
      this.monsters.push(brain);
      this.monsterIds.add(brain.id);
      this.monsterPrev.set(brain.id, copy(brain.pos));
      this.monsterSpeed.set(brain.id, 0);
    });
    this.director = new Director({ rng: rngDir, solo: this.solo });
    this.aiWorld = this.makeAIWorld();
    this.dirWorld = this.makeDirectorWorld();
    for (const m of this.monsters) m.start(this.aiWorld);
    // a test that places the monster means it: it wakes where it was put (encounter.wakeMinM is for the real spawn)
    if (this.flags.monsterSpawn) for (const m of this.monsters) if ('enc' in m) (m as unknown as { enc: { wakeMinM: number } }).enc.wakeMinM = 0;
    if (this.monsterPlayer) this.huntCtx = this.makeHuntCtx(this.monsterPlayer);
    this.hunterBudget = this.hunterRate() * HUNT.moveBudgetStartS;
    this.reel = new ReelRecorder(opts.start.durationSeconds + TUNING.round.closingSeconds);
    this.test = this.makeTestApi();
    this.evalLit(true);
    this.emit({ e: 'phase', phase: 'arrival' });
  }

  // ───────────────────────────── public API ─────────────────────────────

  /** Seconds of round clock (0 while it waits for the players to load; see SimOptions.awaitLoad). */
  get roundTime(): number { return this.roundT0 === null ? 0 : this.time - this.roundT0; }
  /** The round clock has started (every player loaded, or no wait). */
  get clockStarted(): boolean { return this.roundT0 !== null; }

  /** Net: this player's game has loaded the round (Slot.loading cleared). Idempotent; a first intent counts too. */
  markLoaded(pid: PlayerId): void {
    if (this.loadedIds.has(pid)) return;
    this.loadedIds.add(pid);
    const p = this.players.get(pid);
    if (p) p.loaded = true;
    this.checkLoaded();
  }

  private checkLoaded(): void {
    if (this.roundT0 !== null) return;
    const waiting = this.awaitIds.filter((id) => !this.loadedIds.has(id));
    if (waiting.length && this.time < RULES.loadWaitMaxS) return;
    this.roundT0 = this.time;
  }

  step(dt: number): void {
    if (this.ended) return;
    this.tick++;
    this.time += dt;
    this.checkLoaded();
    this.runTestQueue();
    if (this.ended) return;
    this.runTimers();
    this.updatePhase();
    if (this.ended) return;
    this.updatePlayers(dt);
    this.updateHunter(dt);
    this.evalLit(false, dt);
    if (!this.flags.directorDisabled) this.director.update(this.dirWorld, dt);
    this.updateMonsters(dt);
    this.measureMonsters(dt);
    if (this.ended) return; // a solo catch ends the round inside updateMonsters: nothing may follow roundEnd
    this.evalShot(dt);
    this.evalClips(dt);
    this.recentCatches = this.recentCatches.filter((c) => this.time - c.t <= RULES.catchWindowS);
    if (this.reel.due(this.time)) this.reel.sample(this.time, this.survivorList().map((p) => this.playerSnap(p)), this.monsterSnaps());
    this.checkEnd();
  }

  private runTestQueue(): void {
    if (!this.testQueue.length) return;
    const q = this.testQueue.splice(0);
    for (const fn of q) { if (this.ended) return; fn(); }
  }

  private makeTestApi(): SimTestApi {
    return {
      down: (pid) => this.testQueue.push(() => {
        const p = this.players.get(pid);
        if (p && p.life === 'alive') { p.graceT = 0; this.forcing = true; this.catchPlayer(pid, this.monsters[0]?.id ?? 'm1'); this.forcing = false; }
      }),
      spectator: (pid) => this.testQueue.push(() => {
        const p = this.players.get(pid);
        if (!p || p.life === 'spectator' || p.life === 'escaped') return;
        if (p.hiddenIn) this.leaveHide(p, true);
        this.toSpectator(p);
        this.checkEnd();
      }),
      end: () => this.testQueue.push(() => this.endRound()),
      move: (pid, pos) => this.testQueue.push(() => {
        const p = this.players.get(pid);
        if (!p || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
        if (p.hiddenIn) this.leaveHide(p, true);
        p.pos = { x: pos.x, y: clamp(Number.isFinite(pos.y) ? pos.y : 0, 0, RULES.maxStepUpM), z: pos.z };
        for (const h of p.posHist) h.t = -Infinity; // a teleport: where it stood before is not where it was seen
        p.moveBudget = 0;
        this.stopMotion(p);
        this.correct(p);
      }),
    };
  }

  /** Speed of every body over the last step, from its displacement (AI walking and the hunter's intents alike). */
  private measureMonsters(dt: number): void {
    for (const m of this.monsters) {
      const prev = this.monsterPrev.get(m.id) ?? m.pos;
      this.monsterSpeed.set(m.id, dt > 0 ? dist2(prev, m.pos) / dt : 0);
      if ((this.monsterSpeed.get(m.id) ?? 0) >= OBJECTIVES.shotEval.movingMinSpeed) this.monsterMovedAt.set(m.id, this.time);
      this.monsterPrev.set(m.id, copy(m.pos));
    }
  }

  /** Measured speed of a monster body over the last step (m/s). */
  monsterSpeedOf(id: EntityId): number { return this.monsterSpeed.get(id) ?? 0; }

  applyIntent(pid: PlayerId, intent: Intent): void {
    if (this.ended) return;
    if (!this.loadedIds.has(pid)) this.markLoaded(pid);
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
    // hiding turns the flashlight off (enterHide); it comes back as it was on leaving
    p.flashlight = !p.hiddenIn && !!intent.flashlight && p.flashBattery > 0;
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
    if (this.collision.overlapsCapsule(accepted, P.radius * RULES.validateRadiusFactor, h) || this.moveCrosses(p.pos, accepted)) {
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
      tick: this.tick, time: round3(this.time), phase: this.phase, timeLeft: round3(Math.max(0, this.start.durationSeconds - this.roundTime)),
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
    // a player who left is not waited for
    this.markLoaded(pid);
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
      tick: this.tick, time: round3(this.time), phase: this.phase, timeLeft: round3(Math.max(0, this.start.durationSeconds - this.roundTime)),
      loading: { started: this.roundT0 !== null, roundT0: this.roundT0, waiting: this.awaitIds.filter((id) => !this.loadedIds.has(id)) },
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
      hunt: this.monsterPlayer ? (() => {
        const b = this.hunterBody();
        const abilities = b ? huntAbilities(b.kind) : [];
        const cooldowns: Record<string, number> = {};
        for (const a of abilities) cooldowns[a] = round3(this.hunt.cooldownLeft(a, this.time));
        return { hunter: this.monsterPlayer, body: b?.id ?? null, abilities, cooldowns, budget: round3(this.hunterBudget), lunging: this.hunterLunging() };
      })() : null,
      finale: { relentless: this.finaleRelentless, done: this.finaleDone },
      reel: { frames: this.reel.frameCount, capacity: this.reel.capacity },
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
    if (this.roundT0 === null) return; // the clock waits for every player to load: the arrival lasts
    const rt = this.roundTime;
    if (this.phase === 'arrival' && (rt >= TUNING.round.arrivalSeconds || this.pendingPlay)) this.startPlay();
    if ((this.phase === 'play' || this.phase === 'escape') && rt >= dur) this.beginClosing();
    if (this.phase === 'closing' && rt >= dur + TUNING.round.closingSeconds) this.endRound();
  }

  /** The arrival is over (its timer, or the finale's key was taken): the monster wakes, shots start counting. Not while
   *  the clock waits for a player still loading (it starts with the clock). */
  private startPlay(): void {
    if (this.phase !== 'arrival') return;
    if (this.roundT0 === null) { this.pendingPlay = true; return; }
    this.pendingPlay = false;
    this.setPhase(this.objective.state.exit.open ? 'escape' : 'play');
    this.playStartT = this.time;
    // the monster wakes: a diegetic cue (the elevator starts, a door slams), not a text
    if (!this.flags.directorDisabled && !this.flags.monsterDisabled && !this.monsterPlayer) this.director.onPlayStart(this.dirWorld);
  }

  private beginClosing(): void {
    this.setPhase('closing');
    const C = DIRECTOR.closing;
    for (const l of this.lights) {
      // off for a while (a hunter's cut_lights): it stays off, its pending restore must not light it in the closing
      if (l.mode === 'off') { l.working = false; continue; }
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
    if (this.holdEnd) { this.endHeld = true; return; }
    this.ended = true;
    this.phase = 'ended';
    this.emit({ e: 'phase', phase: 'ended' });
    const surv = this.survivorList();
    const escaped = surv.filter((p) => p.life === 'escaped').length;
    const shotDone = this.objective.state.shot.done;
    // a round that asks for no shot (the finale) never counts as 'without the shot'
    const shotMet = shotDone || !hasShot(this.objective.state);
    let outcome: RoundOutcome;
    if (this.finaleDone) outcome = 'finale_complete';
    else if (escaped === 0) outcome = 'none_escaped';
    else if (!shotMet) outcome = 'escaped_no_shot';
    else if (escaped === surv.length) outcome = 'all_escaped';
    else if (escaped === 1) outcome = 'one_escaped';
    else outcome = 'some_escaped';
    const all = this.clips.finish();
    // every clip in the result carries its points (ClipRef.points): the debrief shows them, never recomputes them
    const top = topClips(all).map((c) => ({ ...c, points: round3(clipPoints(c)) }));
    const S = TUNING.scoring;
    const team = SCORING.teamShare;
    const ex = this.objective.state.exit;
    const stats: RoundResult['stats'] = {};
    for (const p of surv) {
      const mine = all.filter((c) => c.player === p.id);
      const topMine = top.filter((c) => c.player === p.id);
      p.stats.shots = mine.length;
      p.stats.timeAlive = round3(p.aliveT);
      p.stats.escaped = p.life === 'escaped';
      const b: PointsBreakdown = { objectiveTeam: 0, objectiveOwn: 0, shotTeam: 0, shotOwn: 0, escape: 0, allEscaped: 0, revives: 0, clips: 0, finale: 0, total: 0 };
      // objective: a team share for everyone once the exit opened (or the finale completed), the rest by items delivered
      if (ex.open || this.finaleDone) b.objectiveTeam = S.objective * team;
      if (ex.required > 0) b.objectiveOwn = S.objective * (1 - team) * Math.min(1, p.stats.itemsDelivered / ex.required);
      // shot: a team share for everyone, the rest to whoever filmed it
      if (shotDone) { b.shotTeam = S.shot * team; if (this.objective.state.shot.by === p.id) b.shotOwn = S.shot * (1 - team); }
      if (p.stats.escaped) b.escape = S.escape * (shotMet ? 1 : S.noShotEscapeFactor);
      if (outcome === 'all_escaped' && surv.length > 1) b.allEscaped = S.allEscapedBonus;
      b.revives = p.stats.revives * S.revive;
      b.clips = topMine.reduce((a, c) => a + clipPoints(c), 0);
      if (this.finaleDone && (p.life === 'alive' || p.life === 'downed')) b.finale = SCORING.finaleComplete;
      b.total = b.objectiveTeam + b.objectiveOwn + b.shotTeam + b.shotOwn + b.escape + b.allEscaped + b.revives + b.clips + b.finale;
      p.stats.points = Math.round(b.total);
      this.points[p.id] = b;
      stats[p.id] = { ...p.stats };
    }
    const monsterWon = this.start.mode === 'hunt' && escaped === 0 && !this.finaleDone;
    if (this.monsterPlayer || (this.start.mode === 'hunt' && hunterId(this.start))) {
      const hid = this.monsterPlayer ?? hunterId(this.start)!;
      const st = emptyStats();
      st.points = Math.round((monsterWon ? S.huntMonsterWin : 0) + this.downsCaused * S.huntMonsterDown);
      stats[hid] = st;
    }
    const reel = this.reel.build(top, { seed: this.start.seed, floor: this.start.floor, roster: this.start.roster });
    this.result = { outcome, shotDone, stats, clips: top, monsterWon, reel };
    if (this.finaleDone) this.result.finale = true;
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
      // turn rate: the larger of the last tick's and the average over statue.turnWindowS (the ring's oldest yaw is that
      // many ticks old): a flick counts from its first tick, a jittery intent stream does not hide a turn
      const nTurn = p.yawHist.length;
      const old = p.yawHist[p.yawHistI], last = p.yawHist[(p.yawHistI + nTurn - 1) % nTurn];
      p.yawHist[p.yawHistI] = p.yaw;
      p.yawHistI = (p.yawHistI + 1) % nTurn;
      const rateW = dt > 0 ? wrap(p.yaw - old) / (nTurn * dt) : 0, rate1 = dt > 0 ? wrap(p.yaw - last) / dt : 0;
      p.yawRate = Math.abs(rate1) > Math.abs(rateW) ? rate1 : rateW;
      if (p.posHist.length) { p.posHist[p.posHistI] = { t: this.time, pos: copy(p.pos) }; p.posHistI = (p.posHistI + 1) % p.posHist.length; }
      if (p.life === 'alive') {
        // the debrief's time alive counts from the round clock (not while it waits for everyone to load)
        if (this.roundT0 !== null) p.aliveT += dt;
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
          p.stamina -= P.staminaRunDrain * gearMult(p, 'player.staminaRunDrain') * dt; p.sinceStaminaUse = 0;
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
          if (p.stepDist >= stride) {
            p.stepDist = Math.min(p.stepDist - stride, stride);
            const kind = `step_${g}` as NoiseKind;
            this.noise(kind, p.pos, p.id, noiseRadius(kind) * gearMult(p, `noise.${kind}`));
          }
        } else p.stepDist = 0;
        // breathing while hidden (holding breath = inaudible)
        if (p.hiddenIn && !p.holdBreath) {
          p.breathT += dt;
          if (p.breathT >= RULES.breathIntervalS) { p.breathT = 0; this.noise('breath', this.hideNoisePos(p), p.id, TUNING.noise.breath * RULES.hiddenBreathFactor); }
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
          p.bleedout = Math.max(0, p.bleedout - dt / (TUNING.revive.bleedoutSeconds * gearMult(p, 'revive.bleedoutSeconds')));
          if (p.bleedout <= 0) this.toSpectator(p);
        }
      }
    }
  }

  private drainBatteries(p: PlayerState, dt: number): void {
    const E = TUNING.equipment;
    if (p.flashlight) {
      p.flashBattery = Math.max(0, p.flashBattery - dt / (E.flashBatterySeconds * gearMult(p, 'equipment.flashBatterySeconds')));
      if (p.flashBattery <= 0) p.flashlight = false;
    }
    // DECISIONS 20: one warning when the flashlight starts to flicker (the client shows a toast); re-armed above it
    if (p.flashBattery < E.flashFlickerBelow) {
      if (!p.lowBatteryWarned) { p.lowBatteryWarned = true; this.emit({ e: 'scare', kind: BATTERY_LOW, params: { target: p.id, item: 'flashlight', level: round3(p.flashBattery) } }, p.id); }
    } else p.lowBatteryWarned = false;
    p.camBattery = Math.max(0, p.camBattery - (p.camcorder ? dt : dt * E.camIdleDrainFactor) / (E.camBatterySeconds * gearMult(p, 'equipment.camBatterySeconds')));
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

  /**
   * Host validation of the way, not only the destination: a straight move from a to b that crosses a closed door's leaf
   * is refused; one that a wall or solid prop blocks (a ray at objectives.json rules.sweepHeightM) is accepted only
   * when a walking route no longer than the move x sweepPathFactor + sweepPathSlackM exists (a corner cut after a
   * network hitch is legal; one intent through a wall is not).
   */
  private moveCrosses(a: Vec3, b: Vec3): boolean {
    const d = dist2(a, b);
    if (d < RULES.sweepMinM) return false;
    const h = RULES.sweepHeightM;
    const ra = withY(a, a.y + h), rb = withY(b, b.y + h);
    if (closedDoorsCrossed(this.doors, ra, rb) > 0) return true;
    if (this.collision.lineOfSight(ra, rb)) return false;
    const path = this.nav.findPath(a, b, { maxExpand: RULES.sweepMaxExpand });
    return !path || pathLength(a, path) > d * RULES.sweepPathFactor + RULES.sweepPathSlackM;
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
    if (id === this.layout.exit.id || (id === this.layout.exit.doorId && this.objective.state.exit.open && !this.objective.finale)) { this.useExit(p); return; }
    if (id === this.objective.state.exit.targetId) { this.usePanel(p); return; }
    if (id === this.layout.panel.id) return; // a panel this round's exit does not use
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
    d.changedAt = this.time;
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
    // An item lies ON something (a bed, a shelf): the line of sight goes to just above it, not into the surface.
    if (it.used || it.heldBy || !this.inRange(p, withY(it.pos, it.pos.y + RULES.itemLosLiftM))) return;
    if (it.kind === 'battery') {
      p.flashBattery = Math.min(1, p.flashBattery + TUNING.equipment.batteryPickup);
      it.used = true;
    } else if (it.kind === 'note') {
      it.used = true;
      this.emit({ e: 'note', id: it.def.noteId ?? it.def.id, by: p.id });
    } else {
      it.heldBy = p.id;
      p.carrying.push(it.def.id);
      if (this.objective.relentlessAfterPickup && (this.objective.needs[it.kind] ?? 0) > 0 && it.real && !this.finaleKeyTaken) {
        // the true ending's key: taken in the arrival, the arrival ends here (a dormant monster hunts nobody: no free
        // finale before the hunt starts); relentlessDelayS later the monster hunts relentlessly (a head start)
        this.finaleKeyTaken = true;
        this.startPlay();
        const go = () => { this.finaleRelentless = true; };
        if (this.objective.relentlessDelayS > 0) this.schedule(this.time + this.objective.relentlessDelayS, go); else go();
      }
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

  /** Where the exit's items go: the panel, or the exit's target prop (the finale's reception bell). */
  exitTargetPos(): Vec3 {
    const id = this.objective.state.exit.targetId;
    if (id === this.layout.panel.id) return this.layout.panel.pos;
    return this.layout.props.find((q) => q.id === id)?.pos ?? this.layout.panel.pos;
  }

  private usePanel(p: PlayerState): void {
    const o = this.objective;
    const ex = o.state.exit;
    const at = this.exitTargetPos();
    if (!this.inRange(p, at)) return;
    const prop = this.layout.props.find((q) => q.id === ex.targetId);
    if (ex.open) { if (prop) this.useProp(p, prop.id, prop.kind, prop.pos); return; }
    const wanted = (id: EntityId) => { const k = this.itemById.get(id)?.kind; return !!k && (o.delivered[k] ?? 0) < (o.needs[k] ?? 0); };
    const carried = p.carrying.filter(wanted);
    if (!carried.length) { if (prop) this.useProp(p, prop.id, prop.kind, prop.pos); return; } // the bell still rings
    for (const id of carried) {
      if (ex.inserted >= ex.required || !wanted(id)) continue;
      const it = this.itemById.get(id)!;
      it.used = true; it.heldBy = null; it.pos = copy(at);
      p.carrying = p.carrying.filter((c) => c !== id);
      o.delivered[it.kind] = (o.delivered[it.kind] ?? 0) + 1;
      ex.inserted++;
      p.stats.itemsDelivered++;
      this.emit({ e: 'item', item: this.itemMsg(it) });
    }
    this.noise('panel', at, p.id);
    if (ex.inserted >= ex.required && o.finale) { this.completeFinale(p, at); return; }
    if (ex.inserted >= ex.required) this.openExit();
    this.emit({ e: 'objective', objective: cloneObjective(o.state) });
  }

  /** M6 true ending: the key of 214 is back at the reception bell. The monster stops, every light comes on, the round
   *  ends with outcome finale_complete (RoundResult.finale = true). */
  private completeFinale(p: PlayerState, at: Vec3): void {
    const ex = this.objective.state.exit;
    // exit.open stays false: no exit door opens (clients play 'exit open' on false -> true); the HUD reads the finale
    // as done from inserted >= required (objectiveText) and RoundResult.finale.
    this.finaleDone = true;
    this.emit({ e: 'objective', objective: cloneObjective(this.objective.state) });
    this.emit({ e: 'scare', kind: 'bell_ring', id: ex.targetId, pos: copy(at), params: { by: p.id, finale: 1 } });
    for (const m of this.monsters) m.halt();
    for (const l of this.lights) {
      if (l.mode === 'on' && l.working) continue;
      l.working = true;
      l.mode = 'on';
      this.emit({ e: 'light', light: this.lightMsg(l) });
    }
    this.endRound();
  }

  private openExit(): void {
    const ex = this.objective.state.exit;
    ex.open = true;
    this.powerUp();
    const d = this.doorById.get(this.layout.exit.doorId);
    if (d) {
      d.locked = false;
      this.nav.setDoorState(d.def.id, d.open, false);
      if (!this.setDoor(d, true, 'world')) this.emit({ e: 'door', door: this.doorMsg(d) });
    }
    if (this.phase === 'play') this.setPhase('escape');
  }

  /** The exit's target works (the generator starts, the panel has power): a scare 'exit_powered' for the clients (the
   *  start: rumble, lights) and the dead lights nearest the target come on (objectives.json power: within lightRadiusM,
   *  at most maxLights, flickering flickerS first). */
  private powerUp(): void {
    const ex = this.objective.state.exit;
    const at = this.exitTargetPos();
    const W = OBJECTIVES.power;
    const panelKind = OBJECTIVE_PANEL_KIND(ex.kind);
    this.emit({ e: 'scare', kind: EXIT_POWERED, id: ex.targetId, pos: copy(at), params: { panel: panelKind } });
    const dead = this.lights.filter((l) => !l.working && dist2(l.def.pos, at) <= W.lightRadiusM)
      .sort((a, b) => dist2(a.def.pos, at) - dist2(b.def.pos, at) || (a.def.id < b.def.id ? -1 : 1)).slice(0, W.maxLights);
    for (const l of dead) { l.working = true; this.setLight(l, 'flicker', W.flickerS, 'on'); }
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
    p.flashBeforeHide = p.flashlight;
    p.flashlight = false;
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
    p.flashlight = p.flashBeforeHide && p.flashBattery > 0 && p.life === 'alive';
    p.flashBeforeHide = false;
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

  // ───────────────────────────── hunt mode (M3) ─────────────────────────────

  /** The body the monster player drives (null when no hunter, or it left). */
  hunterBody(): MonsterBrain | null {
    if (!this.monsterPlayer) return null;
    return this.monsters.find((q) => q.controlledBy === this.monsterPlayer) ?? null;
  }

  private hunterLunging(): boolean { return this.time < this.lungeUntil; }

  /** The hunter's allowed speed now: chase (lunge while lunging) x hunt.speedMult (x closingSpeedMult in closing). */
  private hunterSpeed(): number {
    const m = this.hunterBody() ?? this.monsters[0];
    if (!m) return 0;
    const c = monsterConfig(m.kind);
    const base = this.hunterLunging() && c.speed.lunge > 0 ? c.speed.lunge : c.speed.chase;
    return base * c.hunt.speedMult * (this.phase === 'closing' ? c.behaviour.closingSpeedMult : 1);
  }
  private hunterRate(): number { return this.hunterSpeed() * TUNING.net.speedTolerance; }

  private updateHunter(dt: number): void {
    if (!this.monsterPlayer) return;
    const rate = this.hunterRate();
    this.hunterBudget = Math.min(rate * RULES.moveBudgetCapS, this.hunterBudget + rate * dt);
  }

  private correctHunter(m: MonsterBrain): void {
    if (this.monsterPlayer) this.emit({ e: 'correct', id: this.monsterPlayer, pos: copy(m.pos) }, this.monsterPlayer);
  }

  /** Host validation of the monster player's body, like a survivor's: seq, speed budget, collision; frozen while the
   *  arrival lasts and (statue rule) while a survivor observes the body. */
  private applyMonsterIntent(intent: Intent): void {
    const m = this.hunterBody();
    if (!m || !intent) return;
    if (!(intent.seq > this.hunterSeq)) return; // stale or duplicate (unreliable channel), as for survivors
    this.hunterSeq = intent.seq;
    const ip = intent.pos;
    if (!ip || !Number.isFinite(ip.x) || !Number.isFinite(ip.z)) { this.correctHunter(m); return; }
    const held = this.phase === 'arrival' || m.frozen();
    if (held) {
      // not one centimetre, not even a turn; one correction per hold (the client reads the frozen pose)
      if (!this.hunterHeld && dist2(m.pos, ip) > 1e-3) this.correctHunter(m);
      this.hunterHeld = true;
      return;
    }
    this.hunterHeld = false;
    const c = monsterConfig(m.kind);
    const target = { x: ip.x, y: 0, z: ip.z };
    const d = dist2(m.pos, target);
    let pos = target;
    if (d > this.hunterBudget + 1e-6) {
      const allowed = Math.max(0, this.hunterBudget);
      const f = d > 1e-9 ? allowed / d : 0;
      pos = { x: m.pos.x + (target.x - m.pos.x) * f, y: 0, z: m.pos.z + (target.z - m.pos.z) * f };
      this.hunterBudget = 0;
      if (d - allowed > TUNING.net.maxCorrectionM) this.pendingHunterCorrect = true;
    } else this.hunterBudget -= d;
    if (this.collision.overlapsCapsule(pos, c.radius * RULES.validateRadiusFactor, c.height) || this.moveCrosses(m.pos, pos)) {
      pos = copy(m.pos);
      this.pendingHunterCorrect = true;
    }
    const moved = dist2(m.pos, pos);
    const yaw = Number.isFinite(intent.yaw) ? intent.yaw : m.yaw;
    const pitch = Number.isFinite(intent.pitch) ? clamp(intent.pitch, -P.pitchLimitDeg * Math.PI / 180, P.pitchLimitDeg * Math.PI / 180) : 0;
    this.hunterPitch = pitch;
    m.setControlled(pos, yaw, pitch, moved > RULES.moveMinSpeed * this.dt, intent.gait === 'run', this.hunterLunging());
    if (this.pendingHunterCorrect) { this.pendingHunterCorrect = false; this.correctHunter(m); }
  }
  private pendingHunterCorrect = false;
  /** The monster player's look pitch (its last accepted intent): the grab prefers the survivor nearest the crosshair. */
  private hunterPitch = 0;

  /** A grab that downs the last survivor ends the round inside the ability: the end waits until the ability's own
   *  event is out, so nothing follows roundEnd (the wave-1 invariant). */
  private holdEnd = false;
  private endHeld = false;

  private applyMonsterAction(action: Action): void {
    const m = this.hunterBody();
    if (!m || this.phase === 'arrival' || !this.huntCtx) return;
    this.holdEnd = true;
    try {
      if (action.a === 'use') this.hunterUse(m, action.id);
      else if (action.a === 'ability') this.hunterAbility(m, action);
    } finally {
      this.holdEnd = false;
    }
    if (this.endHeld) { this.endHeld = false; this.endRound(); }
  }

  private hunterAbility(m: MonsterBrain, action: Extract<Action, { a: 'ability' }>): void {
    const out = this.hunt.use(this.huntCtx!, m, String(action.id), action.aim ?? null, huntAbilities(m.kind));
    if (!out || !out.res.ok) return;
    const body = this.hunterBody() ?? m; // swap moved control: the event names the body that acted
    this.emit({ e: 'ability', by: m.id, id: String(action.id), pos: out.res.pos ? copy(out.res.pos) : copy(body.pos), cooldown: out.cfg.cooldownS }, out.cfg.announce === 'all' ? 'all' : 'hunter');
  }

  /** The monster player's 'use': doors (open/close, not locked ones) and hide spots (open it; whoever is inside is caught). */
  private hunterUse(m: MonsterBrain, id: EntityId): void {
    const c = monsterConfig(m.kind);
    const eye = withY(m.pos, c.height * DIRECTOR.ai.eyeHeightFrac);
    const near = (pos: Vec3) => dist2(m.pos, pos) <= P.interactRange + RULES.interactSlackM
      && losSlack(this.collision, eye, withY(pos, Math.max(pos.y, RULES.interactTargetMinY)), RULES.interactLosSlackM);
    const d = this.doorById.get(id);
    if (d) {
      if (!near(d.def.pos) || (m.frozen() && c.behaviour.observedFreeze)) return;
      if (d.locked && !(this.phase === 'closing' && DIRECTOR.ai.monsterOpensLockedInClosing)) return;
      if (d.locked) { d.locked = false; this.nav.setDoorState(d.def.id, d.open, false); }
      if (this.setDoor(d, !d.open, m.id)) this.noise('door', d.def.pos, m.id);
      return;
    }
    const h = this.hideById.get(id);
    if (h && (near(h.def.exit) || near(h.def.eye))) {
      if (c.behaviour.catchOnlyUnseen && m.frozen()) return;
      if (!this.hunt.consume('grab', this.time)) return;
      const occ = this.aiWorld.openHideSpot(h.def.id, m.id);
      if (occ) this.catchPlayer(occ, m.id);
      this.emit({ e: 'ability', by: m.id, id: 'grab', pos: copy(h.def.eye), cooldown: HUNT.abilities.grab.cooldownS }, HUNT.abilities.grab.announce === 'all' ? 'all' : 'hunter');
    }
  }

  /** A human hunter's grab: among the alive, unhidden survivors within tuning.catch.rangeM with line of sight, the one
   *  nearest the crosshair (the angle between the hunter's look, intent yaw + pitch, and the survivor's chest; equal
   *  angles: the nearer one). Two survivors side by side: the one aimed at is grabbed (wave 3 playtest). */
  private hunterGrab(m: MonsterBrain): PlayerId | null {
    const c = monsterConfig(m.kind);
    if (c.behaviour.catchOnlyUnseen && m.frozen()) return null;
    const eye = withY(m.pos, c.height * DIRECTOR.ai.eyeHeightFrac);
    const look = forward(m.yaw, this.hunterPitch);
    let best: PlayerState | null = null, bd = Infinity, ba = Infinity;
    for (const p of this.survivorList()) {
      if (p.life !== 'alive' || p.hiddenIn || p.graceT > 0) continue;
      // lag compensation: where the survivor stood up to hunt.json grab.rewindS ago counts too (the hunter's screen
      // shows survivors net.interpDelayMs late)
      const chestY = p.stance === 'crouch' ? RULES.chestCrouch : RULES.chestStand, eyeY = p.stance === 'crouch' ? P.eyeCrouch : P.eyeStand;
      const back = [p.pos];
      for (const h of p.posHist) if (this.time - h.t <= HUNT.abilities.grab.rewindS + 1e-9) back.push(h.pos);
      for (const q of back) {
        const d = dist2(q, m.pos);
        if (d > TUNING.catch.rangeM) continue;
        const a = angleBetween(look, sub(withY(q, q.y + chestY), eye));
        if (a > ba + 1e-9 || (Math.abs(a - ba) <= 1e-9 && d >= bd)) continue;
        if (!this.collision.lineOfSight(eye, withY(q, q.y + chestY)) && !this.collision.lineOfSight(eye, withY(q, q.y + eyeY))) continue;
        best = p; bd = d; ba = a;
      }
    }
    if (!best) return null;
    return this.catchPlayer(best.id, m.id) ? best.id : null;
  }

  private makeHuntCtx(hunter: PlayerId): HuntCtx {
    const base: Omit<HuntCtx, 'time'> = {
      world: this.aiWorld,
      rng: this.rngHunt,
      hunter,
      lights: () => this.lights,
      setLight: (l, mode, after, revert) => this.setLight(l, mode, after, revert),
      slamDoor: (d, by, lockS) => {
        if (d.open && !this.setDoor(d, false, by)) return false;
        d.locked = true;
        d.by = by;
        this.nav.setDoorState(d.def.id, d.open, true);
        this.emit({ e: 'door', door: this.doorMsg(d) });
        this.noise('door_slam', d.def.pos, by);
        this.schedule(this.time + lockS, () => {
          if (!d.locked || d.by !== by || this.phase === 'closing' || this.ended) return;
          d.locked = false;
          this.nav.setDoorState(d.def.id, d.open, false);
          this.emit({ e: 'door', door: this.doorMsg(d) });
        });
        return true;
      },
      ringBell: (seconds, at) => {
        const bell = findShotTargets('bell', this)[0];
        const prop = bell ? null : this.layout.props.find((q) => q.kind === 'bell');
        // a floor without the reception bell: a bell rings where the monster stands (nobody sees one there)
        const pos = bell?.pos ?? prop?.pos ?? withY(at, HUNT_PHANTOM_BELL_Y);
        const id = bell?.id ?? prop?.id ?? undefined;
        this.emit({ e: 'scare', kind: 'bell_ring', id, pos: copy(pos), params: id ? { seconds } : { seconds, phantom: 1 } });
        // The bell rang by itself, as far as anyone filming can tell: the bell shot is filmable now.
        const o = this.objective;
        if (o.target.kind === 'bell' && !o.state.shot.done) o.activeUntil = Math.max(o.activeUntil, this.time + DIRECTOR.shotTriggers.recordableS);
        return pos;
      },
      flickerFlashlights: (seconds) => { for (const p of this.survivorList()) if (p.life === 'alive' || p.life === 'downed') p.flickerUntil = this.time + seconds; },
      startLunge: (seconds) => { this.lungeUntil = this.time + seconds; this.hunterBudget += this.hunterRate() * this.dt; },
      swapTo: (to) => {
        const from = this.hunterBody();
        if (from) from.controlledBy = null;
        to.controlledBy = hunter;
        this.hunterBudget = 0;
        this.hunterHeld = false;
        this.correctHunter(to);
      },
      relocate: (m, pos) => { m.pos = withY(pos, 0); this.monsterPrev.set(m.id, copy(m.pos)); },
      schedule: (at, fn) => this.schedule(at, fn),
      grab: (m) => this.hunterGrab(m),
      pingSource: (m) => {
        const src = (m as Partial<MimicBrain>).pingSource?.(this.survivorViews());
        if (src) return src;
        const ok = this.survivorList().filter((p) => p.life === 'alive' || p.life === 'downed').map((p) => p.id).sort();
        return ok.length ? this.rngHunt.pick(ok) : null;
      },
    };
    return this.live(base as HuntCtx, { time: () => this.time });
  }

  // ───────────────────────────── AI world effects ─────────────────────────────

  catchPlayer(pid: PlayerId, by: EntityId): boolean {
    const p = this.players.get(pid);
    if (!p || p.life !== 'alive' || p.graceT > 0) return false;
    if (this.flags.noCatch && this.monsterIds.has(by) && !this.forcing) return false;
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
    p.reviveNeeded = Math.max(1, Math.round(hits[Math.min(p.downs - 1, hits.length - 1)] * gearMult(p, 'revive.hitsPerDown')));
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
    const base: Omit<AIWorld, 'time' | 'phase' | 'closing' | 'relentless' | 'solo' | 'huntMode' | 'playTime' | 'peaks'> = {
      layout: this.layout,
      collision: this.collision,
      nav: this.nav,
      memory: this.memory,
      survivors: () => this.survivorViews(),
      doors: () => this.doors,
      hideSpots: () => this.hides,
      lights: () => this.lights,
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
      roster: () => this.roster,
      monsters: () => this.monsters,
      fakePing: (from, kind, pos) => {
        if (!this.players.has(from) || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
        this.emit({ e: 'ping', from, kind, pos: withY(pos, 0) });
      },
      footprint: (by, pos, yaw, side) => {
        this.emit({ e: 'scare', kind: 'wet_print', id: by, pos: withY(pos, 0), params: { yaw: round3(yaw), side } });
      },
      flickerFlashlight: (pid, seconds) => { const p = this.players.get(pid); if (p) p.flickerUntil = Math.max(p.flickerUntil, this.time + seconds); },
      cue: (ev, to) => this.emit({ e: 'scare', ...stripUndefined({ kind: ev.kind, id: ev.id, pos: ev.pos ? copy(ev.pos) : undefined, params: ev.params ? { ...ev.params } : undefined }) } as GameEvent, to),
    };
    return this.live(base as AIWorld, {
      time: () => this.time, phase: () => this.phase, closing: () => this.phase === 'closing', solo: () => this.solo,
      relentless: () => this.phase === 'closing' || this.finaleRelentless,
      huntMode: () => !!this.monsterPlayer,
      playTime: () => Math.max(0, this.time - this.playStartT),
      peaks: () => this.director.peaks,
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
      callMonster: (pos) => {
        if (this.flags.monsterDisabled || this.flags.monsterNoBias) return false;
        const order = this.monsters.slice().sort((a, b) => dist2(a.pos, pos) - dist2(b.pos, pos) || (a.id < b.id ? -1 : 1));
        return order.some((m) => !m.controlledBy && !!m.call?.(this.aiWorld, pos));
      },
      stageSighting: (victim) => {
        if (this.flags.monsterDisabled || this.flags.monsterNoBias) return false;
        return this.monsters.some((m) => !m.controlledBy && !!m.stage?.(this.aiWorld, victim));
      },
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
        if (!l.working && revertMode !== 'off') return; // it died meanwhile (closing, light_die): it stays dead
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
    if (this.start.mode === 'hunt' && this.hunterHears(rec)) this.emit({ e: 'noise', pos: rec.pos, radius, kind, src }, 'hunter');
  }

  /** DECISIONS 13: the monster player is shown only the noises the AI monster would hear where its body stands (the same
   *  propagate() and hearing), plus everything within hunt.json noiseToHunter.alwaysWithinM of the body. */
  private hunterHears(n: NoiseRec): boolean {
    const F = HUNT.noiseToHunter;
    if (!F.audibleOnly) return true;
    const body = this.hunterBody();
    if (!body) return false;
    if (dist2(n.pos, body.pos) <= F.alwaysWithinM) return true;
    // DECISIONS 21: the monster player hears a little better than the AI body (hunterHearingMult: walking ~8 m)
    return propagate(n, body.pos, body.hearingMult(this.aiWorld) * (F.hunterHearingMult ?? 1), { collision: this.collision, nav: this.nav, doors: this.doors }).heard;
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
      const h = p.hiddenIn ? this.hideById.get(p.hiddenIn) : undefined;
      const v: SurvivorView & { flashBattery: number } = {
        id: p.id, pos: copy(p.pos), eye, chest: this.chest(p), head: withY(eye, eye.y + RULES.headOffsetM),
        yaw: p.yaw, pitch: p.pitch, life: p.life, hiddenIn: p.hiddenIn, stance: p.stance, gait: this.effectiveGait(p),
        moving: p.moving, flashlight: p.flashlight, camcorder: p.camcorder, lit: p.lit, graceT: p.graceT, draggedBy: p.draggedBy,
        flashRangeM: TUNING.equipment.flashlight.distance * gearMult(p, 'equipment.flashlight.distance'),
        yawRate: p.yawRate,
        hide: h ? this.hideFrame(h) : undefined,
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

  /** The camcorder's pose: what the client renders. Hidden: the hide spot's eye (layout) and the look the client sends
   *  (Intent yaw/pitch, clamped there around the spot's view yaw), seen through the hiding furniture as the client
   *  draws it (camview CamPose.hide: the overlay, the furniture's openings; objectives.json hideView). */
  private camPose(p: PlayerState): CamPose {
    const eye = this.eye(p);
    const h = p.hiddenIn ? this.hideById.get(p.hiddenIn) : undefined;
    if (!h) return { eye, yaw: p.yaw, pitch: p.pitch };
    return { eye, yaw: p.yaw, pitch: p.pitch, hide: this.hideFrame(h) };
  }

  /** The furniture of a hide spot (cached per spot): its collision boxes (level/catalog propBoxes), its openings
   *  (hideView.props, placed like the prop) and the client's overlay for the spot's kind (hideView.overlays). */
  private hideFrame(h: HideRuntime): HideFrame {
    let f = this.hideFrames.get(h.def.id);
    if (!f) {
      const prop = this.layout.props.find((q) => q.id === h.def.propId);
      const ov = HIDE_VIEW.overlays as Record<string, OverlayMask>;
      f = {
        own: prop ? propBoxes(prop) : [],
        open: prop ? (HIDE_VIEW.props[prop.kind] ?? []).map((b) => localBoxToWorld(prop, b, 'prop', prop.id)) : [],
        overlay: ov[h.def.kind] ?? ov[HIDE_VIEW.defaultOverlay] ?? null,
      };
      this.hideFrames.set(h.def.id, f);
    }
    return f;
  }

  private monsterPoints(m: MonsterBrain): Vec3[] {
    const h = monsterConfig(m.kind).height;
    return OBJECTIVES.shotEval.monsterPointsFrac.map((f) => withY(m.pos, m.pos.y + h * f));
  }

  /** Alive or downed (a downed survivor can still raise the camcorder, from the floor), camcorder up, battery left. */
  private filming(p: PlayerState): boolean { return (p.life === 'alive' || p.life === 'downed') && p.camcorder && p.camBattery > 0; }

  private evalShot(dt: number): void {
    const o = this.objective;
    // the shot counts from the play phase on (no free arrival shot); a round without a shot (the finale) has none
    if (o.state.shot.done || this.phase === 'arrival' || o.target.kind === 'none') return;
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
      case 'monster_moving':
        // moving: within shotEval.movingGraceS of its last movement (a Mannequin moves in steps with short pauses)
        return this.monsters.some((m) => this.time - (this.monsterMovedAt.get(m.id) ?? -Infinity) <= OBJECTIVES.shotEval.movingGraceS + 1e-9 && camViewAny(pose, this.monsterPoints(m), this.collision).inView);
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

  emit(ev: GameEvent, to: EventTarget = 'all'): void {
    this.events.push({ to, ev });
    if (to === 'all') this.reel?.event(this.time, ev);
  }

  private playerSnap(p: PlayerState): PlayerSnap {
    return {
      id: p.id, pos: copy(p.pos), yaw: p.yaw, pitch: p.pitch, stance: p.stance, gait: this.effectiveGait(p), life: p.life, role: p.role,
      flashlight: p.flashlight, flashFlicker: p.flashlight && (p.flashBattery < TUNING.equipment.flashFlickerBelow || this.time < p.flickerUntil), camcorder: p.camcorder,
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

/** ticks: speed window, turn-rate window (statue rule), position history for the hunter's grab (0 = none). */
function newPlayer(id: PlayerId, name: string, slot: number, pos: Vec3, yaw: number, ticks: { speed: number; turn: number; rewind: number }): PlayerState {
  return {
    id, name, role: 'survivor', slot, pos: withY(pos, 0), yaw, pitch: 0, stance: 'stand', gait: 'idle',
    flashlight: false, camcorder: false, holdBreath: false, life: 'alive', hiddenIn: null, carrying: [],
    flashBattery: 1, camBattery: 1, stamina: 1, sinceStaminaUse: 0, exhausted: false, stepDist: 0, breathT: 0,
    tickMoved: 0, moveHist: new Array<number>(ticks.speed).fill(0), moveHistI: 0,
    yawHist: new Array<number>(ticks.turn).fill(yaw), yawHistI: 0, yawRate: 0,
    posHist: Array.from({ length: ticks.rewind }, () => ({ t: -Infinity, pos: withY(pos, 0) })), posHistI: 0,
    moveBudget: P.speedRun * TUNING.net.speedTolerance * RULES.moveBudgetStartS, speed: 0, moving: false, lastIntentT: 0, intentSeq: -Infinity,
    reviveProgress: 0, reviveNeeded: 0, bleedout: 1, downs: 0, sinceHit: Infinity, graceT: 0, lastHitAt: {}, pingAt: -Infinity,
    draggedBy: null, lit: false, connected: true, stats: emptyStats(), aliveT: 0, gear: {}, flickerUntil: -Infinity,
    flashBeforeHide: false, lowBatteryWarned: false, loaded: false,
  };
}

function hunterId(start: RoundStart): PlayerId | null {
  return start.roster.find((r) => r.role === 'monster')?.id ?? null;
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
/** Height of a bell that rings where no bell is (hunt 'bell' on a floor without the reception desk bell): about a
 *  desk's height, like the real one. */
const HUNT_PHANTOM_BELL_Y = OBJECTIVES.shotEval.targetMinY.bell;
/** Shot finders the director (bell_ring / elevator_move scares) and the hunter's bell use mid-round. */
const WARM_TARGETS = ['bell', 'elevator'] as const;
const NO_NOISE: readonly HeardNoise[] = [];
/** Scare kind of the exit target starting (the generator, the panel): director.json scares.kinds lists it with weight 0. */
export const EXIT_POWERED = 'exit_powered';
const OBJECTIVE_PANEL_KIND = (kind: string): string => EXIT_CFG[kind]?.panelKind ?? '';
/** Scare kind of the one-time low flashlight warning (director.json scares.kinds lists it with weight 0). */
export const BATTERY_LOW = 'battery_low';
