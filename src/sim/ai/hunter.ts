// The hunter brain (the Clerk; also the base of the mimic stub). State machine (SPEC names):
//   dormant -> patrol -> investigate -> stalk -> chase -> search -> patrol, plus catch and drag.
// Uncanny motion is DATA in the snapshot: 'still' periods then bursts, the head lagging the body then snapping, twitches.
// Every number comes from monsters.json (speed/senses/behaviour), tuning.json (catch) or director.json (ai).
import type { Rng } from '../../core/rng';
import type { EntityId, MonsterAIState, MonsterKind, MonsterPose, MonsterSnap, PlayerId, Vec3 } from '../types';
import type { DoorRuntime, HideRuntime } from '../state';
import { AI, RULES, TUNING, hunterBehaviour, monsterConfig, type HunterBehaviour, type MonsterConfig, type Range } from '../params';
import {
  DEG, angleBetween, clamp, copy, dist2, forward, norm, pointSegDist2D, segmentsCross2D, sub, turnToward, withY, wrap, yawTo,
} from '../geom';
import { NoticeMeter, sightCheck, type SightResult } from './senses';
import type { AIWorld, HeardNoise, MonsterBrain, MonsterDebug, SurvivorView } from './world';

export interface BrainInit { id: EntityId; kind: MonsterKind; pos: Vec3; yaw: number; rng: Rng }

type Motion = 'move' | 'still' | 'burst';
type MoveResult = 'moving' | 'arrived' | 'blocked' | 'nopath' | 'door';

interface SearchPlan { center: Vec3; spots: Array<{ id: EntityId; sure: boolean }>; idx: number; lookT: number; arrived: boolean; opening: boolean | null }

export class HunterBrain implements MonsterBrain {
  readonly id: EntityId;
  readonly kind: MonsterKind;
  readonly brainName: string = 'hunter';
  readonly cfg: MonsterConfig;
  readonly beh: HunterBehaviour;
  protected rng: Rng;

  pos: Vec3;
  yaw: number;
  headWorld: number;
  headPitch = AI.headPitchIdle;
  ai: MonsterAIState = 'dormant';
  pose: MonsterPose = 'still';
  targetId: PlayerId | null = null;
  dragging: PlayerId | null = null;
  controlledBy: PlayerId | null = null;

  protected notice = new NoticeMeter();
  protected sights: Record<PlayerId, SightResult> = {};
  protected lastKnown: Record<PlayerId, { pos: Vec3; t: number }> = {};
  protected heardLog: Array<{ t: number; kind: string; src: string; loudness: number; route: string }> = [];

  // navigation
  protected goal: Vec3 | null = null;
  protected path: Vec3[] = [];
  protected pathGoal: Vec3 | null = null;
  protected repathT = 0;
  protected doorWait: { id: EntityId; t: number } | null = null;
  protected stuckT = 0;
  protected movedLast = 0;
  protected speedNow = 0;

  // timers
  protected t = 0;
  protected stateT = 0;
  protected lungeT = 0;
  protected lungeCd = 0;
  protected catchCd = 0;
  protected catchLook: Record<PlayerId, number> = {};

  // motion style
  protected motion: Motion = 'move';
  protected motionT = 0;
  protected decisionT = 0;
  protected twitchT = 0;
  protected headTarget: number;
  protected headLagT = 0;
  protected lookT = 0;
  protected lookingAround = false;
  protected searchPose = false;

  // state data
  protected lingerT = 0;
  protected patrolRecent: string[] = [];
  protected patrolIsRoom = false;
  protected hintKey = '';
  protected invPos: Vec3 | null = null;
  protected invKind = '';
  protected invWait: number | null = null;
  protected invLoud = 0;
  protected stalkDur = 0;
  protected stalkRetreat: Vec3 | null = null;
  protected search: SearchPlan | null = null;
  protected returnPlan: { pid: PlayerId; at: number } | null = null;
  protected dragDecision: Record<PlayerId, boolean> = {};
  protected sawEnter: Record<EntityId, PlayerId> = {};
  protected relentless = false;
  protected openT = 0;
  protected controlledMoving = false;
  protected controlledRunning = false;
  protected controlledMoved = 0; // distance the monster player moved the body since the last update (wet prints)
  protected halted = false;
  protected printDist = 0;
  protected printSide = 1;

  constructor(init: BrainInit) {
    this.id = init.id;
    this.kind = init.kind;
    this.cfg = monsterConfig(init.kind);
    this.beh = this.behaviour(init.kind);
    this.rng = init.rng;
    this.pos = copy(init.pos);
    this.yaw = init.yaw;
    this.headWorld = init.yaw;
    this.headTarget = init.yaw;
  }

  // ───────────────────────────── public ─────────────────────────────

  /** The behaviour numbers this brain runs on (monsters.json; brains built on the hunter may merge defaults). */
  protected behaviour(kind: MonsterKind): HunterBehaviour { return hunterBehaviour(kind); }

  hearingMult(w: AIWorld): number {
    return this.cfg.senses.hearing * this.aggression(w);
  }

  start(_w: AIWorld): void { /* nothing to choose at round start */ }
  frozen(): boolean { return false; }
  halt(): void {
    this.halted = true;
    this.ai = 'dormant';
    this.pose = 'still';
    this.motion = 'move';
    this.lungeT = 0;
    this.movedLast = 0;
    this.speedNow = 0;
    this.path = [];
  }

  protected aggression(w: AIWorld): number { return w.solo ? this.beh.soloAggression : 1; }

  protected get eye(): Vec3 { return withY(this.pos, this.pos.y + this.cfg.height * AI.eyeHeightFrac); }
  protected get headYaw(): number { return clamp(wrap(this.headWorld - this.yaw), -AI.neckLimitDeg * DEG, AI.neckLimitDeg * DEG); }

  update(w: AIWorld, dt: number, heard: readonly HeardNoise[]): void {
    this.t = w.time;
    this.stateT += dt;
    this.repathT -= dt;
    this.lungeCd -= dt;
    this.catchCd -= dt;
    this.twitchT -= dt;
    this.lookingAround = false;
    this.searchPose = false;
    if (this.halted) return;
    if (this.controlledBy) { this.controlledPrints(w); return; }
    if (w.phase === 'arrival' || w.phase === 'lobby' || w.phase === 'loading') {
      this.ai = 'dormant';
      this.pose = 'still';
      this.updateHead(dt);
      return;
    }
    if (this.ai === 'dormant') this.enterPatrol(w);

    const survivors = w.survivors();
    this.sense(w, dt, survivors, heard);

    if (w.relentless && this.ai !== 'catch' && this.ai !== 'drag') this.relentlessTarget(w, survivors);

    if (this.ai !== 'catch' && this.ai !== 'drag') this.reactToSenses(w, survivors, heard);

    switch (this.ai) {
      case 'patrol': this.doPatrol(w, dt, survivors); break;
      case 'investigate': this.doInvestigate(w, dt); break;
      case 'stalk': this.doStalk(w, dt, survivors); break;
      case 'chase': this.doChase(w, dt, survivors); break;
      case 'search': this.doSearch(w, dt, survivors); break;
      case 'catch': this.doCatch(w); break;
      case 'drag': this.doDrag(w, dt, survivors); break;
      default: break;
    }

    if (this.ai !== 'catch' && this.ai !== 'drag') this.checkCatch(w, dt, survivors);
    this.updateHead(dt);
    this.updatePose();
  }

  onHideEnter(w: AIWorld, pid: PlayerId, hideId: EntityId): void {
    if (this.sights[pid]?.visible || w.relentless) this.sawEnter[hideId] = pid;
  }

  onHideExit(_pid: PlayerId, hideId: EntityId): void { delete this.sawEnter[hideId]; }

  forget(pid: PlayerId): void {
    this.notice.forget(pid);
    delete this.lastKnown[pid];
    delete this.sights[pid];
    if (this.targetId === pid && this.ai !== 'catch') { this.targetId = null; }
    for (const k of Object.keys(this.sawEnter)) if (this.sawEnter[k] === pid) delete this.sawEnter[k];
  }

  setControlled(pos: Vec3, yaw: number, pitch: number, moving: boolean, running: boolean, lunging: boolean): void {
    this.controlledMoved += dist2(this.pos, pos);
    this.pos = copy(pos);
    this.yaw = yaw;
    this.headWorld = yaw;
    this.headPitch = pitch;
    this.controlledMoving = moving;
    this.controlledRunning = running;
    this.pose = lunging ? 'lunge' : moving ? (running ? 'run' : 'walk') : 'still';
    // What the survivors' music/tension reads: a running hunter is a chase, a walking one is looking around.
    this.ai = running || lunging ? 'chase' : moving ? 'investigate' : 'patrol';
  }

  /** Wet prints for a body the monster player walks (the AI's own walking leaves them in moveTo). */
  protected controlledPrints(w: AIWorld): void {
    const moved = this.controlledMoved;
    this.controlledMoved = 0;
    if (moved > 0) this.leavePrints(w, moved);
  }

  /** behaviour.wetFootprints: a 'wet_print' every ai.wetPrintSpacingM walked, alternating feet. */
  protected leavePrints(w: AIWorld, moved: number): void {
    if (!this.cfg.behaviour.wetFootprints) return;
    this.printDist += moved;
    while (this.printDist >= AI.wetPrintSpacingM) {
      this.printDist -= AI.wetPrintSpacingM;
      this.printSide = -this.printSide;
      const r = { x: Math.cos(this.yaw), z: -Math.sin(this.yaw) }; // right of the facing (geom.right)
      const at = { x: this.pos.x + r.x * AI.wetPrintSideM * this.printSide, y: 0, z: this.pos.z + r.z * AI.wetPrintSideM * this.printSide };
      w.footprint(this.id, at, this.yaw, this.printSide);
    }
  }

  snapshot(): MonsterSnap {
    return {
      id: this.id, kind: this.kind, pos: copy(this.pos), yaw: this.yaw, headYaw: this.headYaw, headPitch: this.headPitch,
      pose: this.pose, ai: this.ai, targetId: this.targetId, controlledBy: this.controlledBy, dragging: this.dragging,
    };
  }

  debug(): MonsterDebug {
    const sight: MonsterDebug['sight'] = {};
    for (const k of Object.keys(this.sights).sort()) {
      const s = this.sights[k];
      sight[k] = { visible: s.visible, dist: s.dist, effRange: s.effRange, peripheral: s.peripheral };
    }
    return {
      id: this.id, kind: this.kind, brain: this.brainName, ai: this.ai, pose: this.pose, pos: copy(this.pos), yaw: this.yaw,
      headYaw: this.headYaw, targetId: this.targetId, goal: this.goal ? copy(this.goal) : null, path: this.path.map(copy),
      notice: { ...this.notice.v }, sight,
      senses: {
        fovDeg: this.cfg.senses.sightFovDeg, range: this.cfg.senses.sightRange, peripheralFovDeg: this.cfg.senses.peripheralFovDeg,
        peripheralRange: this.cfg.senses.peripheralRange, hearing: this.cfg.senses.hearing,
      },
      lastKnown: { ...this.lastKnown }, heard: this.heardLog.slice(-12), motion: this.motion, stateT: this.stateT,
      detail: {
        lingerT: this.lingerT, invPos: this.invPos, invKind: this.invKind, invWait: this.invWait, stalkDur: this.stalkDur,
        search: this.search ? { center: this.search.center, spots: this.search.spots, idx: this.search.idx } : null,
        returnPlan: this.returnPlan, sawEnter: { ...this.sawEnter }, doorWait: this.doorWait, relentless: this.relentless,
        lungeCd: this.lungeCd, catchCd: this.catchCd,
      },
    };
  }

  // ───────────────────────────── senses ─────────────────────────────

  protected sense(w: AIWorld, dt: number, survivors: readonly SurvivorView[], heard: readonly HeardNoise[]): void {
    const eye = this.eye;
    const look = this.yaw + this.headYaw;
    const agg = this.aggression(w);
    for (const s of survivors) {
      const sr = sightCheck(eye, look, this.cfg.senses, s, w.collision);
      this.sights[s.id] = sr;
      if (s.life !== 'alive') { this.notice.set(s.id, 0); continue; }
      this.notice.update(s.id, sr, dt, this.cfg.senses, agg);
      if (sr.visible) this.lastKnown[s.id] = { pos: copy(s.pos), t: this.t };
    }
    for (const h of heard) {
      this.heardLog.push({ t: this.t, kind: h.noise.kind, src: h.noise.src, loudness: round3(h.hear.loudness), route: h.hear.route });
      const src = h.noise.src;
      const sv = survivors.find((s) => s.id === src);
      if (sv && sv.life === 'alive') {
        this.notice.bump(src, AI.hearNoticeGain * h.hear.loudness, this.cfg.senses);
        if (src === this.targetId) this.lastKnown[src] = { pos: copy(h.noise.pos), t: this.t };
      }
    }
    if (this.heardLog.length > 40) this.heardLog.splice(0, this.heardLog.length - 40);
  }

  /** Senses drive transitions between patrol / investigate / stalk / chase / search. */
  protected reactToSenses(w: AIWorld, survivors: readonly SurvivorView[], heard: readonly HeardNoise[]): void {
    if (this.relentless) return;
    const sn = this.cfg.senses;
    let best: SurvivorView | null = null, bestN = 0;
    for (const s of survivors) {
      if (s.life !== 'alive' || s.hiddenIn) continue;
      const n = this.notice.get(s.id);
      if (n > bestN) { bestN = n; best = s; }
    }
    if (best && bestN >= sn.chaseThreshold) {
      if (this.ai !== 'chase' || this.targetId !== best.id) {
        if (this.ai === 'chase' && this.targetId && this.notice.get(this.targetId) >= sn.chaseThreshold) return; // keep the current chase
        this.enterChase(best.id);
      }
      return;
    }
    if (best && bestN >= sn.stalkThreshold && (this.ai === 'patrol' || this.ai === 'investigate' || this.ai === 'search')) {
      this.enterStalk(w, best.id);
      return;
    }
    if (this.ai === 'chase' || this.ai === 'stalk') return;
    // Hearing: the loudest new noise worth a look.
    let loud: HeardNoise | null = null;
    for (const h of heard) if (h.hear.loudness >= AI.hearInvestigateLoudness && (!loud || h.hear.loudness > loud.hear.loudness)) loud = h;
    if (!loud) return;
    if (this.ai === 'search' && loud.noise.kind === 'breath') { this.searchBreath(w, loud.noise.pos); return; }
    if (this.ai === 'investigate' && this.invWait === null && loud.hear.loudness < this.invLoud * AI.investigateRetargetFrac) return;
    this.enterInvestigate(w, loud.noise.pos, loud.noise.kind, loud.hear.loudness);
  }

  /** Closing: full knowledge of every survivor, relentless chase of the nearest (hidden ones included). */
  protected relentlessTarget(_w: AIWorld, survivors: readonly SurvivorView[]): void {
    let best: SurvivorView | null = null, bd = Infinity;
    for (const s of survivors) {
      if (s.life !== 'alive') continue;
      const d = dist2(this.pos, s.pos);
      if (d < bd) { bd = d; best = s; }
    }
    if (!best) return;
    for (const s of survivors) if (s.life === 'alive') this.lastKnown[s.id] = { pos: copy(s.pos), t: this.t };
    if (best.hiddenIn) this.sawEnter[best.hiddenIn] = best.id;
    this.relentless = true;
    if (this.ai !== 'chase' || this.targetId !== best.id) this.enterChase(best.id);
  }

  // ───────────────────────────── states ─────────────────────────────

  protected setState(s: MonsterAIState): void {
    this.ai = s;
    this.openT = 0;
    this.stateT = 0;
    this.path = [];
    this.pathGoal = null;
    this.repathT = 0;
    this.lungeT = 0;
  }

  protected enterPatrol(w: AIWorld): void {
    this.setState('patrol');
    this.targetId = null;
    this.lingerT = 0;
    this.goal = this.pickPatrolGoal(w);
  }

  protected enterInvestigate(w: AIWorld, pos: Vec3, kind: string, loudness: number): void {
    if (this.ai !== 'investigate') this.setState('investigate');
    this.invPos = w.nav.nearestWalkable(pos);
    this.invKind = kind;
    this.invLoud = loudness;
    this.invWait = null;
    this.goal = this.invPos;
    this.path = [];
    this.repathT = 0;
  }

  protected enterStalk(w: AIWorld, pid: PlayerId): void {
    this.setState('stalk');
    this.targetId = pid;
    this.stalkDur = this.rand(this.beh.stalkS) / this.aggression(w);
    this.stalkRetreat = null;
  }

  protected enterChase(pid: PlayerId): void {
    this.setState('chase');
    this.targetId = pid;
    this.motion = 'move';
  }

  protected enterSearch(w: AIWorld, center: Vec3): void {
    this.setState('search');
    const c = w.nav.nearestWalkable(center);
    this.search = { center: c, spots: this.chooseSpots(w, c), idx: -1, lookT: 0, arrived: false, opening: null };
    this.goal = c;
  }

  protected doPatrol(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    // Return to a downed survivor to drag them away (decided at the catch).
    if (this.returnPlan && this.t >= this.returnPlan.at) {
      const v = survivors.find((s) => s.id === this.returnPlan!.pid);
      if (!v || v.life !== 'downed' || v.draggedBy) this.returnPlan = null;
      else {
        this.goal = v.pos;
        if (dist2(this.pos, v.pos) <= TUNING.catch.rangeM + AI.arriveM) { this.startDrag(w, v.id); return; }
        this.moveTo(w, v.pos, this.cfg.speed.investigate, dt, false);
        return;
      }
    }
    if (this.opportunisticDrag(w, survivors)) return;
    // The director changed pacing (e.g. build-up -> peak): re-plan the patrol now, not at the next node.
    const h = w.hint();
    const hintKey = h ? `${h.mode}:${h.weight}` : '';
    if (hintKey !== this.hintKey) { this.hintKey = hintKey; this.lingerT = 0; this.goal = this.pickPatrolGoal(w); }
    // The director called a visit to the shot room (monster_in_room): that is the next patrol goal.
    const bias = w.roomBias();
    if (bias?.due && !this.patrolIsRoom) { this.lingerT = 0; this.goal = w.nav.nearestWalkable(bias.pos); this.patrolIsRoom = true; }
    if (this.lingerT > 0) {
      this.lingerT -= dt;
      this.lookingAround = true;
      this.lookAround(dt);
      if (this.lingerT <= 0) this.goal = this.pickPatrolGoal(w);
      return;
    }
    if (!this.goal) this.goal = this.pickPatrolGoal(w);
    const r = this.moveTo(w, this.goal, this.cfg.speed.patrol * this.aggression(w), dt, true);
    if (r === 'arrived') {
      this.lingerT = this.rand(this.patrolIsRoom ? AI.roomLingerS as Range : AI.patrolLingerS as Range);
      if (this.patrolIsRoom && bias) w.roomVisited();
    } else if (r === 'nopath' || (r === 'blocked' && this.stateT > AI.stuckS)) {
      if (this.patrolIsRoom && bias?.due) w.roomVisited(); // cannot get there now: drop this call, the next one comes later
      this.goal = this.pickPatrolGoal(w);
    }
  }

  protected doInvestigate(w: AIWorld, dt: number): void {
    if (!this.invPos) { this.enterPatrol(w); return; }
    if (this.invWait === null) {
      const r = this.moveTo(w, this.invPos, this.cfg.speed.investigate * this.aggression(w), dt, true);
      if (r === 'arrived' || r === 'nopath' || (r === 'blocked' && this.stateT > AI.stuckS)) this.invWait = this.rand(this.beh.investigateWaitS);
      return;
    }
    this.invWait -= dt;
    this.lookingAround = true;
    this.searchPose = true;
    this.lookAround(dt);
    if (this.invWait <= 0) {
      if ((AI.searchAfterNoise as string[]).includes(this.invKind)) this.enterSearch(w, this.invPos);
      else this.enterPatrol(w);
    }
  }

  protected doStalk(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const T = survivors.find((s) => s.id === this.targetId);
    if (!T || T.life !== 'alive') { this.enterPatrol(w); return; }
    const L = this.lastKnown[T.id];
    if (T.hiddenIn) {
      if (this.sawEnter[T.hiddenIn] === T.id) { this.enterChase(T.id); return; }
      this.enterSearch(w, L?.pos ?? T.pos); return;
    }
    if (this.stateT >= this.stalkDur) {
      if (this.notice.get(T.id) >= this.cfg.senses.stalkThreshold || (L && this.t - L.t <= AI.stalkFreshS)) this.enterChase(T.id);
      else this.enterSearch(w, L?.pos ?? T.pos);
      return;
    }
    const vis = this.sights[T.id]?.visible ?? false;
    const d = dist2(this.pos, T.pos);
    const [dMin, dMax] = this.beh.stalkDistM;
    const lookedAt = vis && angleBetween(forward(T.yaw, T.pitch), sub(this.eye, T.eye)) <= AI.stalkLookAtDeg * DEG;
    const speed = this.cfg.speed.stalk * this.aggression(w);
    if (lookedAt && d > dMin * AI.stalkRetreatMinFrac) {
      // Caught being looked at: step out of sight quickly (or freeze and stare when there is no cover).
      if (!this.stalkRetreat) this.stalkRetreat = this.findCover(w, T);
      if (this.stalkRetreat) {
        this.motion = 'burst'; this.motionT = Math.max(this.motionT, AI.twitchS);
        this.moveTo(w, this.stalkRetreat, speed * AI.burstSpeedMult, dt, false);
      } else this.faceStill(T.pos, dt);
      return;
    }
    this.stalkRetreat = null;
    if (!vis) {
      // Follow out of sight to the last known position, then peek.
      const r = L ? this.moveTo(w, L.pos, speed, dt, true) : 'arrived';
      if (r === 'arrived') { this.lookingAround = true; this.lookAround(dt); }
      return;
    }
    if (d > dMax) this.moveTo(w, T.pos, speed, dt, true);
    else this.faceStill(T.pos, dt);
  }

  protected doChase(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const T = survivors.find((s) => s.id === this.targetId);
    if (!T || T.life !== 'alive') { this.relentless = false; this.enterPatrol(w); return; }
    const speedBase = this.cfg.speed.chase * (w.closing ? this.beh.closingSpeedMult : 1);
    if (T.hiddenIn) {
      const spot = w.hideSpots().find((h) => h.def.id === T.hiddenIn);
      if (spot && this.sawEnter[spot.def.id] === T.id) {
        if (this.openT > 0) {
          // at the spot: the hand on the door for searchOpenS, then the reveal
          this.searchPose = true;
          this.openT -= dt;
          if (this.openT <= 0) { this.openT = 0; this.openSpot(w, spot); }
          return;
        }
        const r = this.moveTo(w, spot.def.exit, speedBase, dt, false);
        if (r === 'arrived') { this.openT = AI.searchOpenS; this.yaw = yawTo(this.pos, spot.def.eye); this.headTarget = this.yaw; }
        else if (r === 'nopath') this.enterSearch(w, spot.def.exit);
        return;
      }
      this.enterSearch(w, this.lastKnown[T.id]?.pos ?? T.pos);
      return;
    }
    const vis = this.sights[T.id]?.visible ?? false;
    const L = this.lastKnown[T.id] ?? { pos: copy(T.pos), t: this.t };
    const lose = this.beh.chaseLoseS * this.aggression(w);
    if (!this.relentless && !vis && this.t - L.t > lose) { this.enterSearch(w, L.pos); return; }
    let speed = speedBase;
    if (this.lungeT > 0) {
      this.lungeT -= dt;
      speed = this.cfg.speed.lunge * (w.closing ? this.beh.closingSpeedMult : 1);
      this.moveTo(w, T.pos, speed, dt, false, true);
      return;
    }
    const d = dist2(this.pos, T.pos);
    if (vis && d <= this.beh.lungeRangeM && this.lungeCd <= 0 && this.cfg.speed.lunge > 0) {
      this.lungeT = AI.lungeS;
      this.lungeCd = this.beh.lungeCooldownS;
    }
    const r = this.moveTo(w, vis || this.relentless ? T.pos : L.pos, speed, dt, false);
    if (r === 'arrived' && !vis && !this.relentless) this.enterSearch(w, L.pos);
  }

  protected doSearch(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const S = this.search;
    if (!S || this.stateT >= this.beh.searchS * this.aggression(w)) { this.enterPatrol(w); return; }
    if (this.opportunisticDrag(w, survivors)) return;
    const speed = this.cfg.speed.search * this.aggression(w);
    if (S.idx < 0) {
      if (!S.arrived) {
        const r = this.moveTo(w, S.center, speed, dt, true);
        if (r === 'arrived' || r === 'nopath' || (r === 'blocked' && this.stateT > AI.stuckS)) { S.arrived = true; S.lookT = this.rand(AI.lookAroundS as Range); }
        return;
      }
      S.lookT -= dt;
      this.lookingAround = true;
      this.searchPose = true;
      this.lookAround(dt);
      if (S.lookT <= 0) { S.idx = 0; S.arrived = false; S.lookT = 0; }
      return;
    }
    if (S.idx >= S.spots.length) { this.enterPatrol(w); return; }
    const entry = S.spots[S.idx];
    const spot = w.hideSpots().find((h) => h.def.id === entry.id);
    if (!spot) { S.idx++; return; }
    if (!S.arrived) {
      const r = this.moveTo(w, spot.def.exit, speed, dt, false);
      if (r === 'nopath') { S.idx++; S.opening = null; return; } // behind a locked door: never open a spot through a wall
      if (r === 'arrived') { S.arrived = true; S.lookT = 0; }
      else if (r === 'blocked') { S.idx++; S.arrived = false; S.opening = null; }
      return;
    }
    this.searchPose = true;
    this.headTarget = yawTo(this.pos, spot.def.eye);
    this.yaw = turnToward(this.yaw, this.headTarget, this.cfg.speed.turnRateDeg * DEG * dt);
    S.lookT += dt;
    if (S.lookT < AI.searchLookS) return;
    if (S.opening === null) {
      const sure = entry.sure || this.sawEnter[spot.def.id] !== undefined;
      S.opening = sure || this.rng.chance(this.openChance(w, spot.def.kind));
    }
    // Opening takes searchOpenS (the hand on the wardrobe door): the decision is made, the reveal comes after.
    if (S.opening && S.lookT < AI.searchLookS + AI.searchOpenS) return;
    if (S.opening) this.openSpot(w, spot);
    S.idx++; S.arrived = false; S.opening = null;
  }

  protected doCatch(w: AIWorld): void {
    this.motion = 'move';
    if (this.stateT >= TUNING.catch.victimFreezeS) this.enterPatrol(w);
  }

  protected doDrag(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const pid = this.dragging;
    const v = survivors.find((s) => s.id === pid);
    if (!pid || !v || v.life !== 'downed') { this.dragging = null; this.enterPatrol(w); return; }
    if (!this.goal) this.goal = this.farPoint(w);
    const r = this.moveTo(w, this.goal, TUNING.catch.dragSpeed, dt, false);
    if (r === 'arrived' || r === 'blocked' || r === 'nopath') this.goal = this.farPoint(w);
    const back = forward(this.yaw);
    w.moveDragged(pid, w.nav.nearestWalkable({ x: this.pos.x - back.x * AI.dragBehindM, y: 0, z: this.pos.z - back.z * AI.dragBehindM }));
    if (this.stateT >= TUNING.catch.dragSeconds) {
      w.endDrag(pid, this.id);
      this.dragging = null;
      this.enterPatrol(w);
    }
  }

  // ───────────────────────────── catch & drag ─────────────────────────────

  protected checkCatch(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    if (this.catchCd > 0) return;
    const fwd = forward(this.yaw);
    for (const s of survivors) {
      if (s.life !== 'alive' || s.hiddenIn || s.graceT > 0) { this.catchLook[s.id] = 0; continue; }
      const d = dist2(this.pos, s.pos);
      const sr = this.sights[s.id];
      // In contact (bodies touching) the facing test is degenerate: line of sight is enough.
      const contact = d <= this.cfg.radius + TUNING.player.radius;
      const front = contact || angleBetween({ x: fwd.x, y: 0, z: fwd.z }, { x: s.pos.x - this.pos.x, y: 0, z: s.pos.z - this.pos.z }) <= AI.catchFrontDeg * DEG;
      const seen = sr?.visible || (contact && w.collision.lineOfSight(this.eye, s.chest));
      if (d <= TUNING.catch.rangeM && seen && front) {
        this.catchLook[s.id] = (this.catchLook[s.id] ?? 0) + dt;
        if (this.catchLook[s.id] >= TUNING.catch.solidLookS) { this.doCatchPlayer(w, s.id); return; }
      } else this.catchLook[s.id] = 0;
    }
  }

  protected doCatchPlayer(w: AIWorld, pid: PlayerId): void {
    if (!w.catchPlayer(pid, this.id)) return;
    this.setState('catch');
    this.targetId = pid;
    this.catchCd = TUNING.catch.cooldownS;
    this.relentless = false;
    this.catchLook = {};
    this.notice.set(pid, 0);
    const willReturn = this.rng.chance(TUNING.catch.returnToDownedChance);
    this.dragDecision[pid] = willReturn;
    this.returnPlan = willReturn ? { pid, at: this.t + this.rand(AI.returnDelayS as Range) } : null;
  }

  protected startDrag(w: AIWorld, pid: PlayerId): void {
    this.setState('drag');
    this.dragging = pid;
    this.targetId = pid;
    this.returnPlan = null;
    this.goal = this.farPoint(w);
    w.startDrag(pid, this.id);
  }

  /** A downed survivor in sight and close, decided at the catch to be taken: drag them (only if no one alive is seen). */
  protected opportunisticDrag(w: AIWorld, survivors: readonly SurvivorView[]): boolean {
    for (const s of survivors) if (s.life === 'alive' && this.sights[s.id]?.visible) return false;
    for (const s of survivors) {
      if (s.life !== 'downed' || s.draggedBy || !this.dragDecision[s.id]) continue;
      if (dist2(this.pos, s.pos) > AI.dragNoticeM) continue;
      if (!w.collision.lineOfSight(this.eye, s.chest)) continue;
      this.startDrag(w, s.id);
      return true;
    }
    return false;
  }

  protected openSpot(w: AIWorld, spot: HideRuntime): void {
    const occ = w.openHideSpot(spot.def.id, this.id);
    delete this.sawEnter[spot.def.id];
    if (occ) this.doCatchPlayer(w, occ);
  }

  protected openChance(w: AIWorld, kind: string): number {
    const base = (AI.openChance as Record<string, number>)[kind] ?? 0;
    const use = w.memory.hideKindUse;
    let max = 0;
    for (const k of Object.keys(use)) max = Math.max(max, use[k]);
    const norm01 = max > 0 ? (use[kind] ?? 0) / max : 0;
    return clamp(base * (1 + this.beh.memoryWeight * norm01) * this.aggression(w), 0, 1);
  }

  protected chooseSpots(w: AIWorld, center: Vec3): Array<{ id: EntityId; sure: boolean }> {
    const cands = w.hideSpots().filter((h) => dist2(h.def.exit, center) <= AI.searchRadiusM).slice().sort((a, b) => (a.def.id < b.def.id ? -1 : 1));
    const use = w.memory.hideKindUse;
    let max = 0;
    for (const k of Object.keys(use)) max = Math.max(max, use[k]);
    const weightOf = (h: HideRuntime) => {
      if (this.sawEnter[h.def.id]) return 1e6;
      const n01 = max > 0 ? (use[h.def.kind] ?? 0) / max : 0;
      return (1 / (1 + dist2(h.def.exit, center) / AI.searchDistScaleM)) * (1 + this.beh.memoryWeight * n01);
    };
    const out: Array<{ id: EntityId; sure: boolean }> = [];
    const pool = cands.slice();
    while (out.length < this.beh.searchSpots && pool.length) {
      const h = this.rng.weighted(pool, weightOf);
      pool.splice(pool.indexOf(h), 1);
      out.push({ id: h.def.id, sure: this.sawEnter[h.def.id] !== undefined });
    }
    // Visit nearest-first from the search centre.
    const ordered: typeof out = [];
    let at = center;
    while (out.length) {
      let bi = 0, bd = Infinity;
      out.forEach((e, i) => {
        const h = cands.find((c) => c.def.id === e.id)!;
        const d = dist2(at, h.def.exit);
        if (d < bd) { bd = d; bi = i; }
      });
      const e = out.splice(bi, 1)[0];
      ordered.push(e);
      at = cands.find((c) => c.def.id === e.id)!.def.exit;
    }
    return ordered;
  }

  /** Breathing heard while searching: the hide spot nearest to the sound is checked next, for sure. */
  protected searchBreath(w: AIWorld, pos: Vec3): void {
    const S = this.search;
    if (!S) return;
    let best: HideRuntime | null = null, bd = Infinity;
    for (const h of w.hideSpots()) {
      const d = dist2(h.def.eye, pos);
      if (d < bd) { bd = d; best = h; }
    }
    if (!best) return;
    const at = Math.max(0, S.idx);
    const existing = S.spots.findIndex((s) => s.id === best!.def.id);
    if (existing >= at) S.spots.splice(existing, 1);
    S.spots.splice(at, 0, { id: best.def.id, sure: true });
    if (S.idx < 0) S.idx = 0;
    S.arrived = false;
    S.opening = null;
  }

  // ───────────────────────────── navigation ─────────────────────────────

  protected pickPatrolGoal(w: AIWorld): Vec3 {
    const nodes = w.layout.patrol.length ? w.layout.patrol : [w.nav.randomPoint(this.rng)];
    const hint = w.hint();
    const bias = w.roomBias();
    const zoneUse = w.memory.zoneUse;
    let zmax = 0;
    for (const k of Object.keys(zoneUse)) zmax = Math.max(zmax, zoneUse[k]);
    const cands: Array<{ key: string; pos: Vec3; w: number; room: boolean }> = nodes.map((p, i) => {
      const key = `n${i}`;
      let wt = 1;
      const d = dist2(this.pos, p);
      // Nodes inside a 'toward' hint are where the director wants the monster: softer "been there" penalties
      // (only the node it stands on / just left), so it keeps moving between nodes of the hinted area.
      const hinted = !!hint && hint.mode === 'toward' && dist2(p, hint.pos) <= hint.scaleM;
      const minM = hinted ? AI.arriveM * 2 : AI.patrolMinM;
      // "Where I already stand" = close AND in the same space; a node 2 m away behind a wall is not here.
      if (d < minM && w.collision.lineOfSight(withY(this.pos, AI.earHeight), withY(p, AI.earHeight))) wt *= AI.patrolTooCloseWeight;
      if (hinted ? this.patrolRecent[this.patrolRecent.length - 1] === key : this.patrolRecent.includes(key)) wt *= AI.patrolRecentPenalty;
      const z = w.nav.zoneAt(p);
      if (z && zmax > 0) wt *= 1 + this.beh.memoryWeight * ((zoneUse[z.zone] ?? 0) / zmax);
      if (hint) {
        const hd = dist2(p, hint.pos);
        wt *= 1 + hint.weight * (hint.mode === 'toward' ? Math.exp(-hd / hint.scaleM) : clamp(hd / hint.scaleM, 0, 1));
      }
      return { key, pos: p, w: wt, room: false };
    });
    if (bias && !this.patrolRecent.includes('room')) cands.push({ key: 'room', pos: bias.pos, w: AI.roomBiasWeight, room: true });
    // A strike (hint.radiusM > 0): patrol only nodes of that area, if it has any.
    const area = hint && hint.mode === 'toward' && hint.radiusM > 0 ? cands.filter((q) => dist2(q.pos, hint.pos) <= hint.radiusM) : [];
    const c = this.rng.weighted(area.length ? area : cands, (q) => q.w);
    this.patrolRecent.push(c.key);
    if (this.patrolRecent.length > AI.patrolRecent) this.patrolRecent.shift();
    this.patrolIsRoom = c.room;
    return w.nav.nearestWalkable(c.pos);
  }

  protected farPoint(w: AIWorld): Vec3 {
    const from = copy(this.pos);
    return w.nav.randomPoint(this.rng, (p) => dist2(p, from) >= AI.dragAwayMinM);
  }

  /** A walkable point 2–5 m away that the survivor cannot see (for stalking). */
  protected findCover(w: AIWorld, T: SurvivorView): Vec3 | null {
    const [r0, r1] = AI.stalkRetreatM as Range;
    let best: Vec3 | null = null, bd = Infinity;
    const n = AI.coverSamples;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      for (const r of [r0, (r0 + r1) / 2, r1]) {
        const p = { x: this.pos.x + Math.cos(a) * r, y: 0, z: this.pos.z + Math.sin(a) * r };
        if (!w.nav.isWalkable(p)) continue;
        if (w.collision.lineOfSight(T.eye, withY(p, this.cfg.height * AI.eyeHeightFrac))) continue;
        const d = dist2(this.pos, p) + dist2(p, T.pos) * AI.coverTargetWeight;
        if (d < bd) { bd = d; best = p; }
      }
    }
    return best;
  }

  protected allowLocked(w: AIWorld): boolean { return w.closing && AI.monsterOpensLockedInClosing; }

  protected closedDoorAhead(w: AIWorld, wp: Vec3): DoorRuntime | null {
    const ahead = { x: this.pos.x + (wp.x - this.pos.x), y: 0, z: this.pos.z + (wp.z - this.pos.z) };
    const f = norm({ x: wp.x - this.pos.x, y: 0, z: wp.z - this.pos.z });
    const probe = { x: this.pos.x + f.x * AI.doorDetectM, y: 0, z: this.pos.z + f.z * AI.doorDetectM };
    for (const d of w.doors()) {
      if (d.open) continue;
      if (dist2(this.pos, d.def.pos) > AI.doorDetectM + AI.doorScanExtraM) continue;
      if (segmentsCross2D(this.pos, probe, d.a, d.b) || (segmentsCross2D(this.pos, ahead, d.a, d.b) && dist2(this.pos, d.def.pos) <= AI.doorDetectM)) return d;
      // Standing still next to a door beside the way ahead: open it (the crossing test can miss a leaf at an angle).
      // Not a locked one it cannot open: the nav path never leads through it, and returning it would only block the
      // body where it stands (a Mannequin that stopped while watched next to a locked door never moved again).
      if (d.locked && !this.allowLocked(w)) continue;
      if (dist2(this.pos, d.def.pos) <= AI.doorDetectM && pointSegDist2D(d.def.pos, this.pos, probe) <= AI.doorPathM && this.movedLast === 0) return d;
    }
    return null;
  }

  /**
   * Walk toward goal along a nav path (re-path at most every AI.repathS), opening closed doors on the way
   * (doorOpenS + door noise through w.openDoor), sliding with CollisionWorld.moveCapsule.
   */
  protected moveTo(w: AIWorld, goal: Vec3, speed: number, dt: number, allowStill: boolean, direct = false): MoveResult {
    this.goal = goal;
    this.updateMotion(w, dt, allowStill);
    if (this.doorWait) {
      this.doorWait.t -= dt;
      this.movedLast = 0;
      if (this.doorWait.t > 0) return 'door';
      w.openDoor(this.doorWait.id, this.id);
      this.doorWait = null;
      this.path = [];
      this.repathT = 0;
    }
    if (dist2(this.pos, goal) <= AI.arriveM) { this.movedLast = 0; return 'arrived'; }
    let wp = goal;
    if (!direct) {
      const goalMoved = !this.pathGoal || dist2(this.pathGoal, goal) > AI.arriveM;
      if ((goalMoved || !this.path.length) && this.repathT <= 0) {
        this.path = w.nav.findPath(this.pos, goal, { allowLocked: this.allowLocked(w) }) ?? [];
        this.pathGoal = copy(goal);
        this.repathT = AI.repathS;
        if (!this.path.length) { this.movedLast = 0; return 'nopath'; }
      }
      while (this.path.length && dist2(this.pos, this.path[0]) <= AI.waypointM) this.path.shift();
      if (this.path.length) wp = this.path[0];
      else if (this.pathGoal && dist2(this.pathGoal, goal) > AI.arriveM) { this.movedLast = 0; return 'moving'; }
    }
    const door = this.closedDoorAhead(w, wp);
    if (door) {
      if (door.locked && !this.allowLocked(w)) { this.path = []; this.repathT = Math.max(this.repathT, 0); this.movedLast = 0; return 'blocked'; }
      this.doorWait = { id: door.def.id, t: this.beh.doorOpenS };
      this.movedLast = 0;
      return 'door';
    }
    const desired = yawTo(this.pos, wp);
    this.yaw = turnToward(this.yaw, desired, this.cfg.speed.turnRateDeg * DEG * dt);
    const err = Math.abs(wrap(desired - this.yaw));
    const mult = this.motion === 'still' ? 0 : this.motion === 'burst' ? AI.burstSpeedMult : 1;
    const step = Math.min(speed * mult * (err > AI.turnSlowDeg * DEG ? AI.turnSlowFactor : 1) * dt, dist2(this.pos, wp));
    if (step <= 1e-6) { this.movedLast = 0; return 'moving'; }
    const dir = norm({ x: wp.x - this.pos.x, y: 0, z: wp.z - this.pos.z });
    const res = w.collision.moveCapsule(this.pos, { x: dir.x * step, y: 0, z: dir.z * step }, this.cfg.radius, this.cfg.height);
    const next = { x: res.pos.x, y: Math.max(0, res.pos.y), z: res.pos.z };
    // another body of the same monster in the way (the Mannequins): wait behind it, never walk into it
    if (!this.stepAllowed(w, next)) { this.movedLast = 0; this.speedNow = 0; return 'moving'; }
    const moved = dist2(res.pos, this.pos);
    this.pos = next;
    this.movedLast = moved;
    if (moved > 0) this.leavePrints(w, moved);
    this.speedNow = dt > 0 ? moved / dt : 0;
    if (moved < step * AI.stuckMinFrac) this.stuckT += dt; else this.stuckT = 0;
    if (this.stuckT > AI.stuckS) {
      this.stuckT = 0;
      this.path = [];
      this.repathT = 0;
      return 'blocked';
    }
    return 'moving';
  }

  /** May the body step to `next`? Brains with several bodies refuse a step into another body (default: always). */
  protected stepAllowed(_w: AIWorld, _next: Vec3): boolean { return true; }

  // ───────────────────────────── motion style ─────────────────────────────

  protected updateMotion(w: AIWorld, dt: number, allowStill: boolean): void {
    if (!allowStill || w.relentless) { if (this.motion === 'still') this.motion = 'move'; return; }
    this.motionT -= dt;
    switch (this.motion) {
      case 'move':
        this.decisionT -= dt;
        if (this.decisionT <= 0) {
          this.decisionT = AI.decisionS;
          if (this.rng.chance(this.beh.stillChance / this.aggression(w))) { this.motion = 'still'; this.motionT = this.rand(this.beh.stillS); }
        }
        break;
      case 'still':
        if (this.twitchT <= 0 && this.rng.chance(this.beh.twitchChance * dt)) this.twitchT = AI.twitchS;
        if (this.motionT <= 0) { this.motion = 'burst'; this.motionT = this.rand(this.beh.burstS); }
        break;
      case 'burst':
        if (this.motionT <= 0) this.motion = 'move';
        break;
    }
  }

  protected faceStill(target: Vec3, dt: number): void {
    this.movedLast = 0;
    this.speedNow = 0;
    this.yaw = turnToward(this.yaw, yawTo(this.pos, target), this.cfg.speed.turnRateDeg * DEG * dt);
    this.headTarget = yawTo(this.pos, target);
  }

  protected lookAround(dt: number): void {
    this.lookT -= dt;
    if (this.lookT <= 0) {
      this.lookT = this.rand(AI.lookAroundS as Range);
      this.headTarget = wrap(this.yaw + this.rng.float(-1, 1) * AI.lookAroundDeg * DEG);
    }
  }

  /** Head lags the body, creeping, then snaps once the lag is over (uncanny turn). */
  protected updateHead(dt: number): void {
    const vis = this.targetId ? this.sights[this.targetId]?.visible : false;
    if ((this.ai === 'chase' || this.ai === 'stalk') && this.targetId && vis && this.lastKnown[this.targetId]) {
      this.headTarget = yawTo(this.pos, this.lastKnown[this.targetId].pos);
    } else if (!this.lookingAround && this.ai !== 'search' && this.movedLast > 0) this.headTarget = this.yaw;
    const err = wrap(this.headTarget - this.headWorld);
    if (Math.abs(err) > AI.headSnapDeg * DEG && this.headLagT >= this.beh.headLag) {
      this.headWorld = turnToward(this.headWorld, this.headTarget, AI.headSnapDegPerS * DEG * dt);
      if (Math.abs(wrap(this.headTarget - this.headWorld)) < 1e-3) this.headLagT = 0;
    } else {
      this.headWorld = turnToward(this.headWorld, this.headTarget, AI.headCreepDegPerS * DEG * dt);
      this.headLagT += dt;
    }
    if (Math.abs(err) < 1e-3) this.headLagT = 0;
    this.headWorld = wrap(this.yaw + this.headYaw);
    const tgt = this.targetId ? this.lastKnown[this.targetId] : undefined;
    this.headPitch = vis && tgt ? Math.atan2(RULES.chestStand - this.cfg.height * AI.eyeHeightFrac, Math.max(AI.headPitchMinDistM, dist2(this.pos, tgt.pos))) : AI.headPitchIdle;
  }

  protected updatePose(): void {
    let p: MonsterPose;
    if (this.ai === 'dormant') p = 'still';
    else if (this.ai === 'catch') p = 'grab';
    else if (this.ai === 'drag') p = 'drag';
    else if (this.lungeT > 0) p = 'lunge';
    else if (this.searchPose) p = 'search';
    else if (this.twitchT > 0) p = 'twitch';
    else if (this.movedLast <= 1e-4 || this.motion === 'still') p = 'still';
    else p = this.speedNow >= AI.runPoseSpeed ? 'run' : 'walk';
    this.pose = p;
  }

  protected rand(r: Range | number[]): number { return this.rng.float(r[0], r[1]); }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
