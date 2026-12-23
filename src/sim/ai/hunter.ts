// The hunter brain (the Clerk; also the base of the mimic stub). State machine (SPEC names):
//   dormant -> patrol -> investigate -> stalk -> chase -> search -> patrol, plus catch and drag.
// Uncanny motion is DATA in the snapshot: 'still' periods then bursts, the head lagging the body then snapping, twitches.
// Every number comes from monsters.json (speed/senses/behaviour), tuning.json (catch) or director.json (ai).
import type { Rng } from '../../core/rng';
import type { EntityId, MonsterAIState, MonsterKind, MonsterPose, MonsterSnap, PlayerId, Vec3 } from '../types';
import type { DoorRuntime, HideRuntime } from '../state';
import { AI, DIRECTOR, RULES, TUNING, encounterConfig, hunterBehaviour, monsterConfig, type EncounterConfig, type HunterBehaviour, type MonsterConfig, type Range } from '../params';
import {
  DEG, angleBetween, clamp, copy, dist2, forward, norm, pointSegDist2D, segmentsCross2D, sub, turnToward, withY, wrap, yawTo,
} from '../geom';
import { NoticeMeter, sightCheck, type SightResult } from './senses';
import { cover, findLurk, lurkQuality } from './lurk';
import { camViewAny } from '../camview';
import { bodyPoints, eyeSees, inAnySight, isObserved, observeRules, observedHow, type ObserveRules } from './observe';
import type { AIWorld, HeardNoise, MonsterBrain, MonsterDebug, SurvivorView } from './world';

export interface BrainInit { id: EntityId; kind: MonsterKind; pos: Vec3; yaw: number; rng: Rng }

type Motion = 'move' | 'still' | 'burst';
type MoveResult = 'moving' | 'arrived' | 'blocked' | 'nopath' | 'door';

/** sure: it saw someone go in (opened for sure); breaths: breathing heard from it (opened with ai.breathOpenChance, for
 *  sure after a second breath). */
interface SearchPlan { center: Vec3; spots: Array<{ id: EntityId; sure: boolean; breaths?: number }>; idx: number; lookT: number; arrived: boolean; opening: boolean | null }

export class HunterBrain implements MonsterBrain {
  readonly id: EntityId;
  readonly kind: MonsterKind;
  readonly brainName: string = 'hunter';
  readonly cfg: MonsterConfig;
  readonly beh: HunterBehaviour;
  /** director.json encounter (+ byMonster.<kind>): the spotted moment, the approach, the chase, the catch rule. */
  enc: EncounterConfig;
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
  /** When each survivor was last SEEN (hearing refreshes lastKnown's place, not this): a chase is lost on sight. */
  protected lastSeen: Record<PlayerId, number> = {};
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
  /** heading out of the hiding place it lingers in; null = it looks about where it stopped */
  private lurkYaw: number | null = null;
  protected patrolRecent: string[] = [];
  protected patrolIsRoom = false;
  protected hintKey = '';
  protected invPos: Vec3 | null = null;
  protected invKind = '';
  protected invWait: number | null = null;
  protected invLoud = 0;
  protected stalkDur = 0;
  /** DECISIONS 17: when this body last warned each survivor (scare 'spotted'), and when it last hunted them. */
  protected warned: Record<PlayerId, number> = {};
  /** Ticks (sim times) this body was on each survivor's screen within the last encounter.seenWindowS. */
  protected onScreenT: Record<PlayerId, number[]> = {};
  protected engagedAt: Record<PlayerId, number> = {};
  /** The spotted moment's hold left (s); after it: the approach, or the chase at once (a re-found target, relentless). */
  protected spotT = 0;
  protected skipApproach = false;
  protected stalkUnseenT = 0;
  protected hushed = false;
  /** Seconds into the current chase; the lunge's wind-up left. */
  protected chaseT = 0;
  protected windupT = 0;
  /** lens reaction (encounter.lens): who films it, how long since the filming stopped, the last vanish. */
  protected lensBy: PlayerId | null = null;
  protected lensOffT = 0;
  protected lensAt = -Infinity;
  protected lensVanishes = 0;
  protected slowHead = false;
  /** A staged sighting (director.json peaks.sighting): it stands still facing the victim until lit, filmed, approached
   *  or timed out, then vanishes. */
  protected staged: { victim: PlayerId; until: number; revealAt: number | null; revealBy: string; how: string | null; endAt: number | null; lit: boolean } | null = null;
  protected stagings = 0;
  protected calls = 0;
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
    this.enc = encounterConfig(init.kind);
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

  /** Round start: the encounter numbers for this round (solo or a group: director.json encounter.coop). */
  start(w: AIWorld): void { this.enc = encounterConfig(this.kind, !w.solo); }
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
    if (this.ai === 'dormant') {
      // moved: this tick's noises were measured from the place it left, they must not draw it back there
      if (this.wakeApart(w)) heard = [];
      this.enterPatrol(w);
    }

    const survivors = w.survivors();
    if (this.staged) { this.doStaged(w, dt, survivors); this.updateHead(dt); this.pose = 'still'; return; }
    this.sense(w, dt, survivors, heard);

    if (w.relentless && this.ai !== 'catch' && this.ai !== 'drag') this.relentlessTarget(w, survivors);

    if (this.ai !== 'catch' && this.ai !== 'drag') this.reactToSenses(w, survivors, heard);
    this.slowHead = false;
    if (this.lensHold(w, dt, survivors)) { this.updateHead(dt); this.updatePose(); return; }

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

    this.trackScreens(w, survivors);
    if (this.ai === 'stalk' || this.ai === 'chase') this.noteWitnesses(w, survivors);
    if (this.ai !== 'catch' && this.ai !== 'drag') this.checkCatch(w, dt, survivors);
    this.updateHead(dt);
    this.updatePose();
  }

  /** While it hunts (stalk, chase, search), when was it on each survivor's screen (encounter.screenVFovDeg at
   *  screenAspect, line of sight from their eye, a hidden eye out of its furniture; the raised camcorder is a screen
   *  too): the catch rule asks for it (fairCatch). */
  protected trackScreens(w: AIWorld, survivors: readonly SurvivorView[]): void {
    const E = this.enc;
    const hunting = this.ai === 'stalk' || this.ai === 'chase' || this.ai === 'search';
    let pts: Vec3[] | null = null;
    for (const s of survivors) {
      const a = this.onScreenT[s.id] ?? (this.onScreenT[s.id] = []);
      while (a.length && a[0] < this.t - E.seenWindowS - 1e-9) a.shift();
      if (!hunting || s.life !== 'alive' || this.warned[s.id] === undefined) continue;
      pts ??= bodyPoints(this.pos, this.cfg.height);
      if (observedHow(pts, { ...s, flashlight: false, camcorder: false, yawRate: 0 }, w.collision, this.clientScreen()) === 'eye') a.push(this.t);
    }
  }

  /** One survivor's screen as a client draws it (encounter.screenVFovDeg / screenAspect, no margin, no turn lead). */
  protected clientScreen(): ObserveRules {
    if (this.clientScreenFor !== this.enc) {
      this.clientScreenFor = this.enc;
      this.clientScreenRules = observeRules(Infinity, { vFovDeg: this.enc.screenVFovDeg, aspect: this.enc.screenAspect, marginDeg: 0, turnLeadS: 0, bodyRadiusM: 0, flashlightObserves: false, camcorderObserves: true });
    }
    return this.clientScreenRules!;
  }
  private clientScreenFor: EncounterConfig | null = null;
  private clientScreenRules: ObserveRules | null = null;

  /** Seconds this body was on the survivor's screen within the last seenWindowS. */
  protected seenRecentlyS(pid: PlayerId): number { return (this.onScreenT[pid]?.length ?? 0) * TICK_S; }

  /** Survivors who have this body on screen while it stalks or chases someone have seen it coming: they count as warned
   *  (no sting; the catch rule then applies to them too). Unwarned survivors are never caught. */
  protected noteWitnesses(w: AIWorld, survivors: readonly SurvivorView[]): void {
    let pts: Vec3[] | null = null;
    for (const s of survivors) {
      if (s.life !== 'alive' || s.id === this.targetId || this.warned[s.id] !== undefined) continue;
      pts ??= bodyPoints(this.pos, this.cfg.height);
      if (observedHow(pts, { ...s, flashlight: false, camcorder: false }, w.collision, this.screenRules()) === 'eye') this.warned[s.id] = this.t;
    }
  }

  onHideEnter(w: AIWorld, pid: PlayerId, hideId: EntityId): void {
    if (this.sights[pid]?.visible || w.relentless) this.sawEnter[hideId] = pid;
  }

  onHideExit(_pid: PlayerId, hideId: EntityId): void { delete this.sawEnter[hideId]; }

  forget(pid: PlayerId): void {
    this.notice.forget(pid);
    delete this.lastKnown[pid];
    delete this.lastSeen[pid];
    delete this.sights[pid];
    if (this.targetId === pid && this.ai !== 'catch') { this.targetId = null; }
    delete this.warned[pid];
    delete this.onScreenT[pid];
    delete this.engagedAt[pid];
    delete this.calm[pid];
    delete this.huntFrom[pid];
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
        lungeCd: this.lungeCd, catchCd: this.catchCd, warned: { ...this.warned }, spotT: this.spotT, chaseT: this.chaseT, windupT: this.windupT,
        lensBy: this.lensBy, lensVanishes: this.lensVanishes, staged: this.staged, stagings: this.stagings, calls: this.calls,
      },
    };
  }

  // ───────────────────────────── senses ─────────────────────────────

  protected sense(w: AIWorld, dt: number, survivors: readonly SurvivorView[], heard: readonly HeardNoise[]): void {
    const eye = this.eye;
    const look = this.yaw + this.headYaw;
    const agg = this.aggression(w);
    for (const s of survivors) {
      let sr = sightCheck(eye, look, this.cfg.senses, s, w.collision);
      // encounter.sightCapM: farther than this a survivor is seen only with its lit flashlight on the body (filming it
      // from afar does not aggro it)
      const cap = this.enc.sightCapM;
      if (cap !== undefined && sr.visible && sr.dist > cap && !this.litBy(w, s)) sr = { ...sr, visible: false, peripheral: false };
      const calm = this.calmed(w, s.id, dist2(this.pos, s.pos));
      if (calm) sr = { ...sr, visible: false, peripheral: false };
      this.sights[s.id] = sr;
      if (s.life !== 'alive') { this.notice.set(s.id, 0); continue; }
      this.notice.update(s.id, sr, dt, this.cfg.senses, agg);
      if (sr.visible) { this.lastKnown[s.id] = { pos: copy(s.pos), t: this.t }; this.lastSeen[s.id] = this.t; }
    }
    for (const h of heard) {
      this.heardLog.push({ t: this.t, kind: h.noise.kind, src: h.noise.src, loudness: round3(h.hear.loudness), route: h.hear.route });
      const src = h.noise.src;
      const sv = survivors.find((s) => s.id === src);
      if (sv && sv.life === 'alive') {
        if (!this.calmed(w, src, dist2(this.pos, sv.pos))) this.notice.bump(src, AI.hearNoticeGain * h.hear.loudness, this.cfg.senses);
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
      if ((this.ai === 'chase' || this.ai === 'stalk') && this.targetId === best.id) return; // a stalk runs its course: it ends in the chase
      if (this.ai === 'chase' && this.targetId && this.notice.get(this.targetId) >= sn.chaseThreshold) return; // keep the current chase
      if (this.ai === 'stalk' && this.targetId && this.notice.get(this.targetId) >= sn.stalkThreshold) return; // keep the current stalk
      this.enterStalk(w, best.id);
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
  protected relentlessTarget(w: AIWorld, survivors: readonly SurvivorView[]): void {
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
    // relentless (closing, the finale's last part): the spotted moment (a short hold, a warning if none is fresh), then
    // the chase at once
    if ((this.ai === 'chase' || this.ai === 'stalk') && this.targetId === best.id) return;
    this.enterStalk(w, best.id, { charge: true });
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

  /**
   * The BEGINNING of an encounter (DECISIONS 17, director.json encounter): the body stops and turns to the survivor,
   * holds spotHoldS, and the survivor is warned (scare 'spotted' to them: the sting). A survivor this body hunted within
   * rewarnAfterS (it lost them and found them again) is warned again too (params.again 1: every encounter, a second one
   * included, has its beginning), but holds only reSpotHoldS and then chases. charge: the chase right after the hold
   * (relentless, the Guest's revealed face).
   */
  protected enterStalk(w: AIWorld, pid: PlayerId, o: { charge?: boolean } = {}): void {
    const E = this.enc;
    const last = this.engagedAt[pid];
    delete this.calm[pid];
    this.huntFrom[pid] = this.t;
    const again = last !== undefined && this.t - last <= E.rewarnAfterS && this.warned[pid] !== undefined;
    this.setState('stalk');
    this.targetId = pid;
    this.motion = 'move';
    this.hushed = false;
    this.stalkUnseenT = 0;
    this.skipApproach = again || !!o.charge || w.relentless;
    this.spotT = again ? E.reSpotHoldS : this.rand(E.spotHoldS);
    this.stalkDur = this.rand(E.stalkS);
    this.engagedAt[pid] = this.t;
    this.headLagT = this.beh.headLag; // the head snaps to them at once
    // the warning restarts the catch rule's clock (front only for catchWarnS; seen it, or ignoredWarnS); one given
    // within catchWarnS still stands (a closing body switching between survivors does not repeat the sting)
    if (again && this.t - this.warned[pid] < E.catchWarnS) return;
    this.warned[pid] = this.t;
    w.cue({ kind: SPOTTED, id: this.id, pos: copy(this.pos), params: again ? { by: this.id, target: pid, again: 1 } : { by: this.id, target: pid } }, pid);
  }

  /** A breather for one survivor: until then this body notices them only within nearM (encounter.breatherS, wakeCalmS). */
  protected calm: Record<PlayerId, { until: number; nearM: number }> = {};
  protected calmed(w: AIWorld, pid: PlayerId, distM: number): boolean {
    const c = this.calm[pid];
    return !!c && !w.relentless && this.t < c.until && distM > c.nearM;
  }

  /**
   * The monster wakes (the arrival is over): a survivor who wandered next to the sleeping body during the arrival must
   * not be hunted in the first second. Nearer than wakeMinM: it turns up somewhere else out of every sight; standing in
   * somebody's sight it cannot vanish, so it stays and does not notice them for wakeCalmS unless they touch it.
   * Returns whether it moved.
   */
  protected wakeApart(w: AIWorld): boolean {
    const E = this.enc;
    const near = w.survivors().filter((s) => s.life === 'alive' && dist2(this.pos, s.pos) < E.wakeMinM);
    if (!near.length || w.relentless) return false;
    if (!inAnySight(bodyPoints(this.pos, this.cfg.height), w.survivors(), w.collision, Infinity)) {
      const far = (q: Vec3): boolean => w.survivors().every((s) => s.life !== 'alive' || dist2(q, s.pos) >= E.wakeMinM);
      for (let k = 0; k < E.wakeTries; k++) {
        const p = w.nav.randomPoint(this.rng, far);
        if (!far(p) || inAnySight(bodyPoints(p, this.cfg.height), w.survivors(), w.collision, Infinity)) continue;
        this.pos = withY(p, 0);
        return true;
      }
    }
    for (const s of near) this.calm[s.id] = { until: this.t + E.wakeCalmS, nearM: E.wakeCalmNearM };
    return false;
  }

  /** When the current hunt of a survivor began (enterStalk): a breather needs a hunt that saw them. */
  protected huntFrom: Record<PlayerId, number> = {};

  /** The chase lost them: search. A breather too if this hunt ever saw them (they escaped it; without one it found them
   *  again within seconds); one that only heard them gives none, or a noisy survivor out of sight would stay immune. */
  protected loseChase(w: AIWorld, pid: PlayerId, center: Vec3): void {
    if ((this.lastSeen[pid] ?? -Infinity) >= (this.huntFrom[pid] ?? -Infinity)) this.calm[pid] = { until: this.t + this.enc.breatherS, nearM: this.enc.breatherNearM };
    this.notice.set(pid, 0);
    this.enterSearch(w, center);
  }

  protected enterChase(pid: PlayerId): void {
    this.setState('chase');
    this.targetId = pid;
    this.motion = 'move';
    this.chaseT = 0;
    this.windupT = 0;
    this.engagedAt[pid] = this.t;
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
      if (this.lurkYaw !== null) {
        // tucked away: not a movement, only its back to the wall
        this.movedLast = 0;
        this.speedNow = 0;
        this.yaw = turnToward(this.yaw, this.lurkYaw, this.cfg.speed.turnRateDeg * DEG * dt);
        this.headTarget = this.yaw;
      } else {
        this.lookingAround = true;
        this.lookAround(dt);
      }
      if (this.lingerT <= 0) this.goal = this.pickPatrolGoal(w);
      return;
    }
    if (!this.goal) this.goal = this.pickPatrolGoal(w);
    const r = this.moveTo(w, this.goal, this.cfg.speed.patrol * this.aggression(w), dt, true);
    if (r === 'arrived') {
      const here = cover(w.collision, this.pos);
      this.lurkYaw = !this.patrolIsRoom && this.roams(w) && lurkQuality(here.n) > 0 ? here.openYaw : null;
      this.lingerT = this.rand(this.patrolIsRoom ? AI.roomLingerS as Range : this.lurkYaw !== null ? DIRECTOR.lurk.lingerS as Range : AI.patrolLingerS as Range);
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

  /**
   * The MIDDLE of an encounter: after the spotted hold, the body walks toward the target in plain view for stalkS
   * (stopping at approachStopM, and while the target's flashlight is on it), the target hears the hush hushLeadS
   * before the charge, then the chase. Out of its sight for stalkLoseS: it goes to where it saw them last and searches.
   */
  protected doStalk(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const T = survivors.find((s) => s.id === this.targetId);
    if (!T || T.life !== 'alive') { this.enterPatrol(w); return; }
    const L = this.lastKnown[T.id];
    const E = this.enc;
    this.engagedAt[T.id] = this.t;
    if (T.hiddenIn) {
      if (this.sawEnter[T.hiddenIn] === T.id) { this.enterChase(T.id); return; }
      this.enterSearch(w, L?.pos ?? T.pos); return;
    }
    if (this.spotT > 0) {
      this.spotT -= dt;
      this.faceStill(T.pos, dt);
      if (this.spotT > 0) return;
      if (this.skipApproach) { this.enterChase(T.id); return; }
      this.stateT = 0; // the approach starts now
      return;
    }
    if (!this.hushed && this.stateT >= this.stalkDur - E.hushLeadS) {
      this.hushed = true;
      w.cue({ kind: HUSH, params: { seconds: E.hushS, cue: 'charge', by: this.id } }, T.id);
    }
    const vis = this.sights[T.id]?.visible ?? false;
    this.stalkUnseenT = vis ? 0 : this.stalkUnseenT + dt;
    if (this.stateT >= this.stalkDur) {
      if (vis || (L && this.t - L.t <= AI.stalkFreshS)) this.enterChase(T.id);
      else this.enterSearch(w, L?.pos ?? T.pos);
      return;
    }
    if (this.stalkUnseenT >= E.stalkLoseS) { this.enterSearch(w, L?.pos ?? T.pos); return; }
    const d = dist2(this.pos, T.pos);
    if (vis && (d <= E.approachStopM || (E.litHoldsStill && this.litBy(w, T)))) { this.faceStill(T.pos, dt); return; }
    const r = this.moveTo(w, vis || !L ? T.pos : L.pos, this.cfg.speed.investigate * E.approachSpeedMult, dt, false);
    if (r === 'arrived' && !vis) { this.lookingAround = true; this.lookAround(dt); }
  }

  /** Is the survivor's lit flashlight on this body (the beam + ai.beamMarginDeg, within its reach, line of sight from
   *  their eye to its chest or head: a beam on the wall it stands behind lights nothing)? */
  protected litBy(w: AIWorld, s: SurvivorView): boolean {
    if (!s.flashlight) return false;
    const chest = withY(this.pos, this.pos.y + this.cfg.height * 0.6);
    const to = sub(chest, s.eye);
    if (Math.hypot(to.x, to.y, to.z) > s.flashRangeM) return false;
    if (angleBetween(forward(s.yaw, s.pitch), to) > (TUNING.equipment.flashlight.angleDeg + AI.beamMarginDeg) * DEG) return false;
    return w.collision.lineOfSight(s.eye, chest) || w.collision.lineOfSight(s.eye, withY(this.pos, this.pos.y + this.cfg.height * 0.9));
  }

  /** Does a working light's pool reach a body standing at p (its chest within the light's range x ai.litRangeFrac, line
   *  of sight from the light)? The same rule as a survivor's 'lit'. */
  protected litSpot(w: AIWorld, p: Vec3): boolean {
    const c = withY(p, p.y + this.cfg.height * 0.6);
    for (const l of w.lights()) {
      if (!l.working || (l.mode !== 'on' && l.mode !== 'flicker')) continue;
      if (Math.hypot(l.def.pos.x - c.x, l.def.pos.y - c.y, l.def.pos.z - c.z) > l.def.range * AI.litRangeFrac) continue;
      if (w.collision.lineOfSight(l.def.pos, c)) return true;
    }
    return false;
  }

  protected doChase(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const T = survivors.find((s) => s.id === this.targetId);
    if (!T || T.life !== 'alive') { this.relentless = false; this.enterPatrol(w); return; }
    this.chaseT += dt;
    this.engagedAt[T.id] = this.t;
    const speedBase = this.cfg.speed.chase * (this.relentless ? 1 : this.enc.chaseSpeedMult) * (w.closing ? this.beh.closingSpeedMult : 1);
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
      this.loseChase(w, T.id, this.lastKnown[T.id]?.pos ?? T.pos);
      return;
    }
    const vis = this.sights[T.id]?.visible ?? false;
    const L = this.lastKnown[T.id] ?? { pos: copy(T.pos), t: this.t };
    // out of its sight for loseTrackS: lost; it searches where it last saw or heard them (the hearing keeps that place
    // fresh, and a noise afterwards brings it back: running stays a risk)
    if (!this.relentless && !vis && this.t - (this.lastSeen[T.id] ?? L.t) > this.enc.loseTrackS) { this.loseChase(w, T.id, L.pos); return; }
    let speed = speedBase;
    if (this.windupT > 0) {
      // the wind-up before the lunge: it stands, leaning in (pose 'lunge'), then the burst
      this.windupT -= dt;
      this.faceStill(T.pos, dt);
      if (this.windupT <= 0) { this.windupT = 0; this.lungeT = AI.lungeS; }
      return;
    }
    if (this.lungeT > 0) {
      this.lungeT -= dt;
      speed = this.cfg.speed.lunge * (w.closing ? this.beh.closingSpeedMult : 1);
      this.moveTo(w, T.pos, speed, dt, false, true);
      return;
    }
    const d = dist2(this.pos, T.pos);
    if (vis && d <= this.beh.lungeRangeM && this.lungeCd <= 0 && this.cfg.speed.lunge > 0 && this.chaseT >= this.enc.lungeMinChaseS) {
      this.windupT = this.enc.windupS;
      this.lungeCd = this.beh.lungeCooldownS;
      this.faceStill(T.pos, dt);
      return;
    }
    const r = this.moveTo(w, vis || this.relentless ? T.pos : L.pos, speed, dt, false);
    if (r === 'arrived' && !vis && !this.relentless) this.loseChase(w, T.id, L.pos);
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
      const sure = entry.sure || this.sawEnter[spot.def.id] !== undefined || (entry.breaths ?? 0) >= 2;
      const chance = Math.max(this.openChance(w, spot.def.kind), (entry.breaths ?? 0) > 0 ? clamp(AI.breathOpenChance * this.openMult(w), 0, 1) : 0);
      S.opening = sure || this.rng.chance(chance);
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
    // DECISIONS 17: only a chase catches (never the spotted moment, the approach, a patrol walking into someone)
    if (this.ai !== 'chase' || this.windupT > 0) { this.catchLook = {}; return; }
    const fwd = forward(this.yaw);
    for (const s of survivors) {
      if (s.life !== 'alive' || s.hiddenIn || s.graceT > 0) { this.catchLook[s.id] = 0; continue; }
      const d = dist2(this.pos, s.pos);
      const sr = this.sights[s.id];
      // In contact (bodies touching) the facing test is degenerate: line of sight is enough.
      const contact = d <= this.cfg.radius + TUNING.player.radius;
      const front = contact || angleBetween({ x: fwd.x, y: 0, z: fwd.z }, { x: s.pos.x - this.pos.x, y: 0, z: s.pos.z - this.pos.z }) <= AI.catchFrontDeg * DEG;
      const seen = sr?.visible || (contact && w.collision.lineOfSight(this.eye, s.chest));
      if (d <= TUNING.catch.rangeM && seen && front && this.fairCatch(s)) {
        this.catchLook[s.id] = (this.catchLook[s.id] ?? 0) + dt;
        if (this.catchLook[s.id] >= TUNING.catch.solidLookS) { this.doCatchPlayer(w, s.id); return; }
      } else this.catchLook[s.id] = 0;
    }
  }

  /** The catch rule of DECISIONS 17: this body warned the victim; within catchWarnS of the warning it comes at them
   *  only through the front catchFrontDeg (half-angle) of their view; and they saw it coming: it was on their screen for
   *  seenS of the last seenWindowS, or the warning is ignoredWarnS old (they had every chance to look). */
  protected fairCatch(s: SurvivorView): boolean {
    const E = this.enc;
    const w0 = this.warned[s.id];
    if (w0 === undefined) return false;
    const age = this.t - w0;
    if (age < E.catchWarnS) {
      const f = forward(s.yaw);
      if (angleBetween({ x: f.x, y: 0, z: f.z }, { x: this.pos.x - s.pos.x, y: 0, z: this.pos.z - s.pos.z }) > E.catchFrontDeg * DEG) return false;
    }
    return this.seenRecentlyS(s.id) >= E.seenS - 1e-9 || age >= E.ignoredWarnS;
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
    return clamp(base * (1 + this.beh.memoryWeight * norm01) * this.aggression(w) * this.openMult(w), 0, 1);
  }

  /** ai.openMult: the chance to open a hiding place it was not sure of (and after one breath), solo or in a group (a
   *  hiding place is the solo player's one counterplay; a group revives its caught). */
  protected openMult(w: AIWorld): number {
    const m = (AI as { openMult?: { solo: number; coop: number } }).openMult;
    return m ? (w.solo ? m.solo : m.coop) : 1;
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

  /** Breathing heard while searching: the hide spot nearest to the sound is checked next; it is opened with
   *  ai.breathOpenChance, for sure once a second breath comes from it (one held breath can still save the hider). */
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
    const prev = existing >= 0 ? S.spots[existing] : null;
    const breaths = (prev?.breaths ?? 0) + 1;
    if (existing === at && S.arrived) { S.spots[existing] = { ...S.spots[existing], breaths }; if (breaths >= 2) S.opening = true; return; }
    if (existing >= at) S.spots.splice(existing, 1);
    S.spots.splice(at, 0, { id: best.def.id, sure: prev?.sure ?? false, breaths });
    if (S.idx < 0) S.idx = 0;
    S.arrived = false;
    S.opening = null;
  }

  // ───────────────────────────── the director's peaks ─────────────────────────────

  /** A peak's call: a body that hunts nobody goes to a walkable point within peaks.callNearM of pos (investigate). */
  call(w: AIWorld, pos: Vec3): boolean {
    if (this.halted || this.staged || w.relentless || (this.ai !== 'patrol' && this.ai !== 'investigate')) return false;
    const [lo, hi] = DIRECTOR.peaks.callNearM as Range;
    const q = w.nav.randomPoint(this.rng, (c) => { const d = dist2(c, pos); return d >= lo && d <= hi; });
    const d = dist2(q, pos);
    if (d < lo || d > hi) return false;
    this.enterInvestigate(w, q, 'call', 1);
    this.calls++;
    return true;
  }

  /** The screen rules for 'is the body on someone's screen' (the statue's widest view, eyes only). */
  protected screenRules(): ObserveRules { return (this.wideScreen ??= observeRules(Infinity, { bodyRadiusM: this.cfg.radius, flashlightObserves: false, camcorderObserves: true })); }
  private wideScreen: ObserveRules | null = null;

  /**
   * A peak's staged sighting: from where nobody sees it, the body turns up minM..maxM from the victim, in the victim's
   * line of sight but off every survivor's screen when placed, standing still and facing them. Of tries candidate
   * places it takes the best: one a working light's pool shows (litWeight: seen without the flashlight), just off the
   * victim's screen edge (edgeDeg off their facing: a small turn shows it), a little random.
   */
  stage(w: AIWorld, victim: PlayerId): boolean {
    if (this.halted || this.staged || w.relentless || (this.ai !== 'patrol' && this.ai !== 'investigate')) return false;
    const survivors = w.survivors();
    const v = survivors.find((s) => s.id === victim && s.life === 'alive' && !s.hiddenIn);
    if (!v) return false;
    const S = DIRECTOR.peaks.sighting;
    const R = this.screenRules();
    const h = this.cfg.height;
    if (isObserved(bodyPoints(this.pos, h), survivors, w.collision, R)) return false; // it must leave unseen
    const fv = forward(v.yaw);
    let best: { p: Vec3; score: number; lit: boolean } | null = null;
    for (let k = 0; k < S.tries; k++) {
      const p = w.nav.randomPoint(this.rng, (c) => { const d = dist2(c, v.pos); return d >= S.minM && d <= S.maxM; });
      const d = dist2(p, v.pos);
      if (d < S.minM || d > S.maxM) continue;
      const pts = bodyPoints(p, h);
      if (!eyeSees(v, pts[0], w.collision) || !eyeSees(v, pts[1], w.collision)) continue;
      if (isObserved(pts, survivors, w.collision, R)) continue;
      const lit = this.litSpot(w, p);
      const off = angleBetween({ x: fv.x, y: 0, z: fv.z }, { x: p.x - v.pos.x, y: 0, z: p.z - v.pos.z }) / DEG;
      const tucked = lurkQuality(cover(w.collision, p).n) * DIRECTOR.lurk.sightingWeight;
      const score = (lit ? S.litWeight : 0) + (off >= S.edgeDeg[0] && off <= S.edgeDeg[1] ? 1 : 0) + tucked + this.rng.float(0, 0.5);
      if (!best || score > best.score) best = { p, score, lit };
    }
    if (!best) return false;
    const p = best.p;
    this.pos = withY(p, 0);
    this.yaw = yawTo(p, v.pos);
    this.headWorld = this.yaw;
    this.headTarget = this.yaw;
    this.path = []; this.pathGoal = null; this.goal = null; this.doorWait = null;
    this.setState('patrol');
    this.targetId = null;
    this.staged = { victim, until: this.t + S.maxS, revealAt: null, revealBy: 'lit', how: null, endAt: null, lit: best.lit };
    this.stagings++;
    w.cue({ kind: SIGHTING, id: this.id, pos: copy(this.pos), params: { phase: 'start', by: this.id, target: victim, lit: best.lit ? 1 : 0, cue: 'creak' } }, 'all');
    return true;
  }

  /** Standing staged, facing the victim. Lit by the victim's flashlight (line of sight) or filmed by anyone, it stays in
   *  the beam / the frame revealS more (they see it), then vanishes; approached within nearM it vanishes at once; after
   *  maxS it vanishes. Vanishing: out of everyone's sight, at least vanishM from the victim (vanishM/2 if no such place),
   *  their flashlight flickering flickerS, and the 'sighting' end cue (params.how: lit | filmed | near | timeout |
   *  gone). No place out of sight for vanishRetryS: it stays a body (no cue) and patrols on. */
  protected doStaged(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const st = this.staged!;
    const S = DIRECTOR.peaks.sighting;
    const v = survivors.find((s) => s.id === st.victim);
    this.movedLast = 0; this.speedNow = 0;
    if (!st.how) {
      const pts = [withY(this.pos, this.pos.y + this.cfg.height * 0.9), withY(this.pos, this.pos.y + this.cfg.height * 0.6)];
      const filmed = survivors.some((s) => s.camcorder && (s.life === 'alive' || s.life === 'downed')
        && camViewAny({ eye: s.eye, yaw: s.yaw, pitch: s.pitch, hide: s.hide }, pts, w.collision).inView);
      const lit = !!v && v.life === 'alive' && this.litBy(w, v);
      if ((lit || filmed) && st.revealAt === null) { st.revealAt = this.t + this.rand(S.revealS as Range); st.revealBy = lit ? 'lit' : 'filmed'; }
      if (!v || v.life !== 'alive' || v.hiddenIn) st.how = 'gone';
      else if (dist2(v.pos, this.pos) <= S.nearM) st.how = 'near';
      else if (st.revealAt !== null && this.t >= st.revealAt) st.how = st.revealBy;
      else if (this.t >= st.until) st.how = 'timeout';
      if (!st.how) { this.faceStill(v!.pos, dt); return; }
      st.endAt = this.t;
    }
    const from = v ? v.pos : this.pos;
    let to: Vec3 | null = null;
    for (let k = 0; k < S.tries && !to; k++) {
      const minD = k < S.tries / 2 ? S.vanishM : S.vanishM / 2;
      const p = w.nav.randomPoint(this.rng, (c) => dist2(c, from) >= minD);
      if (dist2(p, from) < minD) continue;
      if (inAnySight(bodyPoints(p, this.cfg.height), survivors, w.collision, Infinity)) continue;
      to = p;
    }
    if (!to) {
      if (v && v.life === 'alive') this.faceStill(v.pos, dt);
      if (this.t - (st.endAt ?? this.t) < S.vanishRetryS) return;
      this.staged = null; // nowhere out of sight: it stays a body and patrols on (its senses decide what comes next)
      this.enterPatrol(w);
      return;
    }
    this.staged = null;
    this.pos = withY(to, 0);
    this.path = []; this.pathGoal = null; this.goal = null;
    if (v) w.flickerFlashlight(v.id, S.flickerS);
    w.cue({ kind: SIGHTING, id: this.id, pos: copy(this.pos), params: { phase: 'end', by: this.id, target: st.victim, how: st.how } }, 'all');
    this.enterPatrol(w);
  }

  // ───────────────────────────── the lens (encounter.lens) ─────────────────────────────

  /**
   * A body that reacts to the camcorder (encounter.lens: the Lady): while a survivor films it from beyond sightCapM and
   * it hunts nobody, it stands still and turns its head slowly toward the lens (true = this tick is that); lensVanishS
   * after the filming stops it vanishes and turns up closer to that filmer, out of every survivor's sight. Returns false
   * when it is free to go on.
   */
  protected lensHold(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): boolean {
    const lens = this.enc.lens;
    if (!lens || w.relentless || (this.ai !== 'patrol' && this.ai !== 'investigate' && this.ai !== 'search')) { this.lensBy = null; return false; }
    const cap = this.enc.sightCapM ?? 0;
    const pts = [withY(this.pos, this.pos.y + this.cfg.height * 0.9), withY(this.pos, this.pos.y + this.cfg.height * 0.6)];
    let by: SurvivorView | null = null;
    for (const s of survivors) {
      if (!s.camcorder || (s.life !== 'alive' && s.life !== 'downed')) continue;
      if (dist2(s.pos, this.pos) <= cap) continue;
      if (camViewAny({ eye: s.eye, yaw: s.yaw, pitch: s.pitch, hide: s.hide }, pts, w.collision).inView) { by = s; break; }
    }
    if (by) {
      this.lensBy = by.id;
      this.lensOffT = 0;
      this.movedLast = 0;
      this.speedNow = 0;
      this.slowHead = true;
      this.headTarget = yawTo(this.pos, by.pos);
      return true;
    }
    if (!this.lensBy) return false;
    this.lensOffT += dt;
    if (this.lensOffT < lens.lensVanishS) { this.movedLast = 0; this.speedNow = 0; this.slowHead = true; return true; }
    const filmer = survivors.find((s) => s.id === this.lensBy);
    this.lensBy = null;
    if (filmer && this.t - this.lensAt >= lens.everyS) this.vanishCloser(w, filmer, survivors, lens);
    return false;
  }

  /** Vanish and turn up closerM closer to the filmer, out of every survivor's sight, never nearer than minDistM. */
  protected vanishCloser(w: AIWorld, f: SurvivorView, survivors: readonly SurvivorView[], lens: NonNullable<EncounterConfig['lens']>): boolean {
    const cur = dist2(this.pos, f.pos);
    // closer by closerM; already near minDistM: somewhere else at about that distance (it never comes nearer than it)
    const lo = Math.max(lens.minDistM, cur - lens.closerM[1]), hi = Math.max(lo + 1, cur - lens.closerM[0]);
    for (let k = 0; k < lens.tries; k++) {
      const p = w.nav.randomPoint(this.rng, (q) => { const d = dist2(q, f.pos); return d >= lo && d <= hi; });
      const d = dist2(p, f.pos);
      if (d < lo || d > hi) continue;
      if (inAnySight(bodyPoints(p, this.cfg.height), survivors, w.collision, Infinity)) continue;
      this.pos = withY(p, 0);
      this.yaw = yawTo(p, f.pos);
      this.headWorld = this.yaw;
      this.path = [];
      this.pathGoal = null;
      this.goal = null;
      this.lensAt = this.t;
      this.lensVanishes++;
      return true;
    }
    return false;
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
    const node = w.nav.nearestWalkable(c.pos);
    return (c.room || !this.roams(w) ? null : findLurk(w.nav, w.collision, node)) ?? node;
  }

  /** A floor to walk, not a single post to stand at (one patrol node = stand exactly there). */
  private roams(w: AIWorld): boolean { return w.layout.patrol.length > 1; }

  protected farPoint(w: AIWorld): Vec3 {
    const from = copy(this.pos);
    return w.nav.randomPoint(this.rng, (p) => dist2(p, from) >= AI.dragAwayMinM);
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
      // a door a survivor just shut in its face (a chase or stalk): it holds there longer, trying the handle
      const shut = (this.ai === 'chase' || this.ai === 'stalk') && door.by !== null && w.survivors().some((q) => q.id === door.by)
        && this.t - (door.changedAt ?? -Infinity) <= this.enc.doorFreshS;
      this.doorWait = { id: door.def.id, t: shut ? this.rand(this.enc.doorBlockedS) : this.beh.doorOpenS };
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
          const hunting = this.ai !== 'patrol' && this.ai !== 'investigate';
          if (this.rng.chance(this.beh.stillChance / this.aggression(w)) && (hunting || lurkQuality(cover(w.collision, this.pos).n) > 0)) {
            this.motion = 'still';
            this.motionT = this.rand(this.beh.stillS);
          }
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
    if (this.slowHead && this.enc.lens) {
      // the lens reaction: the head turns slowly toward the camera, no snap
      this.headWorld = turnToward(this.headWorld, this.headTarget, this.enc.lens.headDegPerS * DEG * dt);
      this.headWorld = wrap(this.yaw + this.headYaw);
      this.headPitch = AI.headPitchIdle;
      return;
    }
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
    else if (this.lungeT > 0 || this.windupT > 0) p = 'lunge';
    else if (this.searchPose) p = 'search';
    else if (this.twitchT > 0) p = 'twitch';
    else if (this.movedLast <= 1e-4 || this.motion === 'still') p = 'still';
    else p = this.speedNow >= AI.runPoseSpeed ? 'run' : 'walk';
    this.pose = p;
  }

  protected rand(r: Range | number[]): number { return this.rng.float(r[0], r[1]); }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
const TICK_S = 1 / TUNING.sim.hz;
/** Scare kinds the hunter sends (director.json scares.kinds lists them with weight 0: the Sim's, never the director's). */
export const SPOTTED = 'spotted';
export const HUSH = 'hush';
export const SIGHTING = 'sighting';
