// The Director (BRIEF §14 layers 4–5). A hidden pacing system like Left 4 Dead's:
//   tension 0..1 from monster proximity, the monster's threat state, recent scares/downs (decaying kicks),
//   low batteries and being alone; phases build_up -> peak -> relax -> build_up.
//   Time since the last threat (monster close or hunting): a build-up that stays quiet for phases.quietPeakS strikes
//   early (peak), and jump scares need scares.jumpMinQuietS of quiet (a scare right after a chase is noise, not earned).
// Controls: patrol hints for the monster (toward survivors in build_up/peak, away in relax — patrol choice only,
// never senses or line of sight), ambient scares from director.json (weights, cooldowns, distance windows, phases),
// a cap on jump-type scares per round ("few but earned"), fake scares (sound only), the elevator/bell triggers that
// keep those shots filmable (never before shotTriggers.firstAfterS of play), and the calls that send the monster to
// the monster_in_room shot room. It decides; the Sim applies (lights, doors, events) through DirectorWorld.
import type { LevelLayout } from '../../level/layout';
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type { Rng } from '../../core/rng';
import type { EntityId, LightMode, MonsterAIState, PlayerId, RoundPhase, Vec3 } from '../types';
import type { DoorRuntime, LightRuntime } from '../state';
import type { MonsterHint, SurvivorView } from '../ai/world';
import { DIRECTOR, scareKinds, type ScareKindConfig } from '../params';
import { DEG, angleBetween, clamp01, dist2, forward, sub, withY } from '../geom';
import { losSlack } from '../camview';
import { findShotTargets, type ShotTarget } from '../objective';
import type { Range } from '../params';

export type DirectorPhase = 'build_up' | 'peak' | 'relax';

export interface DirectorSurvivor extends SurvivorView { flashBattery: number }

export interface DirectorWorld {
  readonly time: number;
  readonly playTime: number; // seconds since the play phase started
  readonly phase: RoundPhase;
  readonly solo: boolean;
  readonly layout: LevelLayout;
  readonly collision: ICollisionWorld;
  readonly nav: INavGrid;
  survivors(): readonly DirectorSurvivor[];
  monsters(): ReadonlyArray<{ pos: Vec3; ai: MonsterAIState }>;
  lights(): readonly LightRuntime[];
  doors(): readonly DoorRuntime[];
  shot(): { targetKind: string; target: ShotTarget | null; done: boolean };
  setLight(id: EntityId, mode: LightMode, revertAfterS: number | null, revertMode: LightMode | null, working?: boolean): void;
  setDoor(id: EntityId, open: boolean): boolean;
  scare(ev: { kind: string; id?: EntityId; pos?: Vec3; params?: Record<string, number | string> }, to: 'all' | PlayerId): void;
  shotWindow(seconds: number): void;
  /** A peak's strike: send a monster body that hunts nobody to this place (its patrol goal). false = none could go. */
  callMonster(pos: Vec3): boolean;
  /** A peak's strike: a staged sighting for this survivor (director.json peaks.sighting). false = none could be staged. */
  stageSighting(victim: PlayerId): boolean;
}

interface ScarePick { id?: EntityId; pos?: Vec3; victim: PlayerId }
type Finder = (w: DirectorWorld, k: ScareKindConfig, v: DirectorSurvivor, d: Director) => ScarePick | null;

const D = DIRECTOR;
const inWindow = (d: number, k: ScareKindConfig) => d >= k.minDistM && d <= k.maxDistM;

export class Director {
  tension = 0;
  phase: DirectorPhase = 'build_up';
  phaseT = 0;
  phaseDur: number;
  private acc = 0;
  private kick = 0;
  private lastThreatT: number | null = null; // set at the first play tick
  private nextScareAt = 0;
  /** Seconds of play of the first beat (director.json scares.firstAfterS, rolled), and when it came. */
  readonly firstBeatS: number;
  firstBeatAt: number | null = null;
  private recentKinds: string[] = [];
  private pendingStrike = false;
  readonly strikes: Record<string, number> = {};
  private cooldown: Record<string, number> = {};
  readonly counts: Record<string, number> = {};
  jumpCount = 0;
  private lastJumpAt = -Infinity;
  private used = new Set<string>();
  private hintV: MonsterHint | null = null;
  private hintAt = -Infinity;
  shotTriggers = 0;
  private lastShotTrigger = -Infinity;
  /** monster_in_room: the director calls the monster to the shot room (timed, or when a survivor waits near it). */
  roomVisitDue = false;
  roomCalls = 0;
  roomVisits = 0;
  private lastRoomVisitAt = -Infinity;
  private nextRoomVisitAt = -Infinity; // -Infinity = not scheduled yet: the first call comes at roomVisits.firstAfterS
  readonly log: Array<{ t: number; kind: string; id?: string; to: string; jump: boolean; fake: boolean; forced?: boolean }> = [];
  private readonly solo: boolean;
  readonly rng: Rng;

  constructor(opts: { rng: Rng; solo: boolean }) {
    this.rng = opts.rng;
    this.solo = opts.solo;
    this.phaseDur = this.rollPhase('build_up');
    const f = D.scares.firstAfterS as Range;
    this.firstBeatS = this.rng.float(f[0], f[1]);
  }

  private rollPhase(p: DirectorPhase): number {
    const P = D.phases;
    if (p === 'build_up') return this.rng.float(P.buildUpS[0], P.buildUpS[1]) * (this.solo ? P.solo.buildUpMult : 1);
    if (p === 'relax') return this.rng.float(P.relaxS[0], P.relaxS[1]) * (this.solo ? P.solo.relaxMult : 1);
    return P.peakMaxS;
  }

  private peakReached = false;

  /** Peaks entered so far (the Mannequins wake one more body per peak in solo). */
  peaks = 0;

  private enter(p: DirectorPhase): void {
    this.phase = p; this.phaseT = 0; this.phaseDur = this.rollPhase(p); this.peakReached = false;
    if (p === 'peak') { this.peaks++; this.pendingStrike = true; }
  }

  hint(): MonsterHint | null { return this.hintV; }

  onDown(): void {
    this.kick = Math.min(D.tension.kickMax, this.kick + D.tension.downKick);
    if (this.phase !== 'relax') this.enter('relax');
  }

  update(w: DirectorWorld, dt: number): void {
    this.acc += dt;
    const h = 1 / D.tickHz;
    while (this.acc >= h) { this.acc -= h; this.tick(w, h); }
  }

  private tick(w: DirectorWorld, h: number): void {
    if (w.phase !== 'play' && w.phase !== 'escape') return;
    const all = w.survivors();
    const alive = all.filter((s) => s.life === 'alive');
    if (!alive.length) return;
    this.updateTension(w, alive, h);
    this.updatePhase(w);
    this.updateHint(w, alive);
    if (this.pendingStrike) { this.pendingStrike = false; this.strike(w, alive); }
    this.shotTriggerTick(w, alive);
    this.roomVisitTick(w, alive);
    this.scareTick(w, alive);
  }

  /** Seconds since the monster was last close or hunting (0 before play). */
  quietS(w: { time: number }): number { return this.lastThreatT === null ? 0 : w.time - this.lastThreatT; }

  private updateTension(w: DirectorWorld, alive: readonly DirectorSurvivor[], h: number): void {
    const T = D.tension;
    let dmin = Infinity, threat = 0;
    for (const m of w.monsters()) {
      for (const s of alive) dmin = Math.min(dmin, dist2(m.pos, s.pos));
      threat = Math.max(threat, (T.threat as Record<string, number>)[m.ai] ?? 0);
    }
    const prox = clamp01(1 - dmin / T.proximityRangeM);
    if (this.lastThreatT === null) this.lastThreatT = w.time;
    this.kick = Math.max(0, this.kick - T.kickDecayPerS * h);
    const lowBat = alive.filter((s) => s.flashBattery < T.lowBatteryBelow).length / alive.length;
    const aloneTerm = this.solo ? T.soloAlone
      : T.aloneWeight * (alive.filter((s) => !alive.some((o) => o.id !== s.id && dist2(o.pos, s.pos) <= T.aloneM)).length / alive.length);
    const target = clamp01(T.proximityWeight * prox + T.threatWeight * threat + this.kick + T.lowBatteryWeight * lowBat + aloneTerm);
    const rate = target > this.tension ? T.riseRate : T.fallRate;
    this.tension = clamp01(this.tension + (target - this.tension) * Math.min(1, rate * h));
    if (threat >= T.threatResetAt || prox >= T.threatResetAt) this.lastThreatT = w.time;
    this.phaseT += h;
  }

  private updatePhase(w: DirectorWorld): void {
    const P = D.phases;
    const quiet = this.quietS(w) >= P.quietPeakS && this.phaseT >= P.quietMinBuildUpS; // a build-up is never skipped
    if (this.phase === 'build_up' && (this.tension >= P.peakAt || this.phaseT >= this.phaseDur || quiet)) this.enter('peak');
    else if (this.phase === 'peak') {
      // A peak entered because build-up timed out lasts until it actually strikes (tension reaches peakAt) or peakMaxS.
      if (this.tension >= P.peakAt) this.peakReached = true;
      if ((this.peakReached && this.phaseT >= P.peakMinS && this.tension < P.relaxBelow) || this.phaseT >= P.peakMaxS) this.enter('relax');
    }
    else if (this.phase === 'relax' && this.phaseT >= this.phaseDur) this.enter('build_up');
  }

  private updateHint(w: DirectorWorld, alive: readonly DirectorSurvivor[]): void {
    const H = (D.hints as unknown as Record<string, { weight: number; scaleM: number; radiusM: number }>)[this.phase];
    if (w.time - this.hintAt < D.hints.refreshS && this.hintV && this.hintV.weight === H.weight) return;
    this.hintAt = w.time;
    const visible = alive.filter((s) => !s.hiddenIn);
    const pool = visible.length ? visible : alive;
    if (this.phase === 'relax') {
      let x = 0, z = 0;
      for (const s of pool) { x += s.pos.x; z += s.pos.z; }
      this.hintV = { mode: 'away', pos: { x: x / pool.length, y: 0, z: z / pool.length }, weight: H.weight, scaleM: H.scaleM, radiusM: H.radiusM };
      return;
    }
    // Toward the most isolated survivor (the one farthest from any teammate).
    let best = pool[0], bestIso = -1;
    for (const s of pool) {
      let iso = Infinity;
      for (const o of alive) if (o.id !== s.id) iso = Math.min(iso, dist2(o.pos, s.pos));
      if (!Number.isFinite(iso)) iso = 0;
      if (iso > bestIso) { bestIso = iso; best = s; }
    }
    this.hintV = { mode: 'toward', pos: { ...best.pos }, weight: H.weight, scaleM: H.scaleM, radiusM: H.radiusM };
  }

  /** Elevator/bell shots: trigger the target at least minTriggers times, each time someone can film it. */
  private shotTriggerTick(w: DirectorWorld, alive: readonly DirectorSurvivor[]): void {
    const S = D.shotTriggers;
    const shot = w.shot();
    if (shot.done || !shot.target || !shot.target.pos) return;
    const scare = scareKinds().find(([, k]) => k.target === shot.targetKind && k.effect === 'shot_window');
    if (!scare) return;
    if (w.playTime < S.firstAfterS) return; // no free shot in the first seconds of play
    if (this.shotTriggers >= S.maxTriggers) return; // the elevator is not a metronome
    const repeat = this.shotTriggers >= S.minTriggers;
    const cd = repeat ? S.repeatCooldownS : S.cooldownS;
    if (w.time - this.lastShotTrigger < cd) return;
    const tp = shot.target.pos;
    // After the guaranteed triggers, a repeat needs someone near it with the camcorder up (trying to film it), not a
    // survivor who happens to loiter there.
    const near = alive.find((s) => !s.hiddenIn && (!repeat || !S.repeatNeedsCamcorder || s.camcorder)
      && dist2(s.pos, tp) <= S.filmNearM && losSlack(w.collision, s.eye, tp, S.losSlackM));
    if (!near) return;
    const [name] = scare;
    this.lastShotTrigger = w.time;
    this.shotTriggers++;
    w.shotWindow(S.recordableS);
    w.scare({ kind: name, id: shot.target.id ?? undefined, pos: tp, params: { seconds: S.recordableS } }, 'all');
    this.counts[name] = (this.counts[name] ?? 0) + 1;
    this.cooldown[name] = w.time + scare[1].cooldownS;
    this.noteRecent(name); // a forced trigger counts in the no-repeat window too
    this.log.push({ t: round2(w.time), kind: name, id: shot.target.id ?? undefined, to: 'all', jump: false, fake: false, forced: true });
    if (this.log.length > 60) this.log.shift();
  }

  /** monster_in_room: call the monster to the shot room every gapS, or sooner when a survivor waits near it. */
  private roomVisitTick(w: DirectorWorld, alive: readonly DirectorSurvivor[]): void {
    const R = D.roomVisits;
    const shot = w.shot();
    if (shot.done || shot.targetKind !== 'room' || !shot.target?.pos) { this.roomVisitDue = false; return; }
    if (this.roomVisitDue || w.playTime < R.firstAfterS) return;
    if (this.nextRoomVisitAt === -Infinity) this.nextRoomVisitAt = w.time;
    const tp = shot.target.pos;
    const near = w.time - this.lastRoomVisitAt >= R.nearGapS && alive.some((s) => dist2(s.pos, tp) <= R.nearM);
    if (w.time < this.nextRoomVisitAt && !near) return;
    this.roomVisitDue = true;
    this.roomCalls++;
    this.log.push({ t: round2(w.time), kind: 'room_visit', id: shot.target.id ?? undefined, to: 'monster', jump: false, fake: false, forced: true });
    if (this.log.length > 60) this.log.shift();
  }

  /** The monster reached the shot room: the next call comes after roomVisits.gapS. */
  onRoomVisited(t: number): void {
    this.roomVisitDue = false;
    this.roomVisits++;
    this.lastRoomVisitAt = t;
    const g = D.roomVisits.gapS as Range;
    this.nextRoomVisitAt = t + this.rng.float(g[0], g[1]);
  }

  /** The monster wakes (the play phase starts): a diegetic cue for everyone (director.json wake), not a text. */
  onPlayStart(w: DirectorWorld): void {
    const W = D.wake;
    for (const kind of W.kinds) {
      if (kind === 'elevator_move') {
        const t = findShotTargets('elevator', w).find((q) => q.pos);
        if (!t) continue;
        w.scare({ kind, id: t.id ?? undefined, pos: t.pos!, params: { cue: 'wake', fake: 1, seconds: W.seconds } }, 'all');
        this.log.push({ t: round2(w.time), kind: 'wake:' + kind, to: 'all', jump: false, fake: true, forced: true });
        return;
      }
      const m = w.monsters()[0];
      if (!m) return;
      const d = w.doors().filter((o) => o.def.kind !== 'exit' && o.def.kind !== 'elevator').slice()
        .sort((a, b) => dist2(a.def.pos, m.pos) - dist2(b.def.pos, m.pos) || (a.def.id < b.def.id ? -1 : 1))[0];
      if (!d) continue;
      w.scare({ kind, id: d.def.id, pos: d.def.pos, params: { cue: 'wake', fake: 1 } }, 'all');
      this.log.push({ t: round2(w.time), kind: 'wake:' + kind, id: d.def.id, to: 'all', jump: false, fake: true, forced: true });
      return;
    }
  }

  /** A peak brings real threat: the monster is sent to the most isolated survivor's area, or a staged sighting
   *  (director.json peaks; a strike that cannot happen falls back to the other kind). */
  private strike(w: DirectorWorld, alive: readonly DirectorSurvivor[]): void {
    const P = D.peaks;
    const pool = alive.filter((s) => !s.hiddenIn);
    if (!pool.length) return;
    let victim = pool[0], bestIso = -1;
    for (const s of pool) {
      let iso = Infinity;
      for (const o of alive) if (o.id !== s.id) iso = Math.min(iso, dist2(o.pos, s.pos));
      if (!Number.isFinite(iso)) iso = 0;
      if (iso > bestIso) { bestIso = iso; victim = s; }
    }
    // solo: its own weights when given (peaks.strikesSolo: a lone player gets more sightings, fewer calls)
    const weights = ((this.solo ? (P as { strikesSolo?: Record<string, number> }).strikesSolo : undefined) ?? P.strikes) as Record<string, number>;
    const kinds = Object.keys(weights).sort();
    const first = this.rng.weighted(kinds, (k) => weights[k]);
    const order = [first, ...kinds.filter((k) => k !== first)];
    for (const k of order) {
      const ok = k === 'sighting' ? w.stageSighting(victim.id) : w.callMonster(victim.pos);
      if (!ok) continue;
      this.strikes[k] = (this.strikes[k] ?? 0) + 1;
      this.log.push({ t: round2(w.time), kind: 'strike:' + k, to: victim.id, jump: false, fake: false, forced: true });
      if (this.log.length > 60) this.log.shift();
      return;
    }
  }

  private scareTick(w: DirectorWorld, alive: readonly DirectorSurvivor[]): void {
    const S = D.scares;
    if (w.time < this.nextScareAt) return;
    if (this.firstBeatAt === null) {
      // the first beat: rolled per round, pulled earlier by tension (stress)
      const f = S.firstAfterS as Range;
      const at = Math.max(f[0], this.firstBeatS - S.firstStressPull * this.tension * (f[1] - f[0]));
      if (w.playTime < at) return;
    }
    const victims = alive.filter((s) => !s.hiddenIn).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
    if (!victims.length) { this.nextScareAt = w.time + 1 / D.tickHz; return; }
    const victim = this.rng.pick(victims);
    const cap = this.solo ? S.jumpCapSolo : S.jumpCap;
    const options: Array<{ name: string; k: ScareKindConfig; pick: ScarePick }> = [];
    for (const [name, k] of scareKinds()) {
      if (k.weight <= 0 || !k.phases.includes(this.phase) || w.time < (this.cooldown[name] ?? -Infinity)) continue;
      if (this.recentKinds.includes(name)) continue; // no-repeat window (scares.noRepeatLast)
      if (k.jump && (this.jumpCount >= cap || w.time - this.lastJumpAt < S.jumpMinGapS || this.tension > S.jumpMaxTension
        || w.playTime < S.jumpMinPlayS || this.quietS(w) < S.jumpMinQuietS)) continue;
      const finder = FINDERS[k.target];
      if (!finder) continue;
      const pick = finder(w, k, victim, this);
      if (pick) options.push({ name, k, pick });
    }
    const gap = (S.gapS as Record<string, number[]>)[this.phase];
    const gapMult = this.solo ? D.phases.solo.gapMult : 1;
    if (!options.length) { this.nextScareAt = w.time + gap[0] * gapMult * S.retryFrac; return; }
    const o = this.rng.weighted(options, (q) => q.k.weight);
    if (!this.apply(w, o.name, o.k, o.pick)) { this.cooldown[o.name] = w.time + o.k.cooldownS * S.retryFrac; return; }
    this.nextScareAt = w.time + this.rng.float(gap[0], gap[1]) * gapMult;
  }

  private apply(w: DirectorWorld, name: string, k: ScareKindConfig, p: ScarePick): boolean {
    const effect = EFFECTS[k.effect];
    if (!effect) return false;
    const params: Record<string, number | string> = {};
    for (const key of Object.keys(k.params ?? {}).sort()) {
      const r = k.params![key];
      params[key] = Number.isInteger(r[0]) && Number.isInteger(r[1]) ? this.rng.int(r[0], r[1]) : round2(this.rng.float(r[0], r[1]));
    }
    if (k.durationS) params.seconds = round2(this.rng.float(k.durationS[0], k.durationS[1]));
    if (!effect(w, k, p, params, this)) return false;
    if (k.fake) params.fake = 1;
    if (k.jump) params.jump = 1;
    const to = k.to === 'player' ? p.victim : 'all';
    w.scare({ kind: name, id: p.id, pos: p.pos, params }, to);
    this.cooldown[name] = w.time + k.cooldownS;
    this.counts[name] = (this.counts[name] ?? 0) + 1;
    if (k.jump) { this.jumpCount++; this.lastJumpAt = w.time; }
    if (this.firstBeatAt === null) this.firstBeatAt = round2(w.playTime);
    this.noteRecent(name);
    this.kick = Math.min(D.tension.kickMax, this.kick + D.tension.scareKick);
    this.log.push({ t: round2(w.time), kind: name, id: p.id, to, jump: k.jump, fake: k.fake });
    if (this.log.length > 60) this.log.shift();
    return true;
  }

  private noteRecent(name: string): void {
    this.recentKinds.push(name);
    while (this.recentKinds.length > D.scares.noRepeatLast) this.recentKinds.shift();
  }

  isUsed(id: string): boolean { return this.used.has(id); }
  markUsed(id: string): void { this.used.add(id); }

  debug() {
    return {
      tension: round3(this.tension), phase: this.phase, phaseT: round2(this.phaseT), phaseDur: round2(this.phaseDur),
      kick: round3(this.kick), hint: this.hintV, nextScareAt: round2(this.nextScareAt), lastThreatT: this.lastThreatT === null ? null : round2(this.lastThreatT),
      jumpCount: this.jumpCount, counts: { ...this.counts }, shotTriggers: this.shotTriggers,
      peaks: this.peaks, strikes: { ...this.strikes }, firstBeatS: round2(this.firstBeatS), firstBeatAt: this.firstBeatAt,
      room: { due: this.roomVisitDue, calls: this.roomCalls, visits: this.roomVisits, nextAt: round2(this.nextRoomVisitAt) },
      recent: this.log.slice(-10),
    };
  }
}

// ───────────────────────────── target finders (director.json 'target') ─────────────────────────────

function pickBy<T>(d: Director, items: T[]): T | null {
  return items.length ? d.rng.pick(items) : null;
}

const visibleFrom = (w: DirectorWorld, v: DirectorSurvivor, p: Vec3) => losSlack(w.collision, v.eye, p, D.shotTriggers.losSlackM);

const FINDERS: Record<string, Finder> = {
  light_on: (w, k, v, d) => {
    const c = w.lights().filter((l) => l.working && l.mode === 'on' && inWindow(dist2(l.def.pos, v.pos), k));
    const l = pickBy(d, c);
    return l ? { id: l.def.id, pos: l.def.pos, victim: v.id } : null;
  },
  door_closed: (w, k, v, d) => {
    const c = w.doors().filter((o) => !o.open && !o.locked && o.def.kind !== 'exit' && o.def.kind !== 'elevator'
      && inWindow(dist2(o.def.pos, v.pos), k) && (!k.needLOS || visibleFrom(w, v, withY(o.def.pos, D.scares.targetHeightM))));
    const o = pickBy(d, c);
    return o ? { id: o.def.id, pos: o.def.pos, victim: v.id } : null;
  },
  door_open: (w, k, v, d) => {
    const c = w.doors().filter((o) => o.open && !o.locked && o.def.kind !== 'exit' && o.def.kind !== 'elevator' && inWindow(dist2(o.def.pos, v.pos), k));
    const o = pickBy(d, c);
    return o ? { id: o.def.id, pos: o.def.pos, victim: v.id } : null;
  },
  door_any: (w, k, v, d) => {
    const c = w.doors().filter((o) => o.def.kind !== 'exit' && inWindow(dist2(o.def.pos, v.pos), k));
    const o = pickBy(d, c);
    return o ? { id: o.def.id, pos: o.def.pos, victim: v.id } : null;
  },
  bell: (w, k, v, d) => {
    const t = pickBy(d, findShotTargets('bell', w).filter((s) => s.pos && inWindow(dist2(s.pos, v.pos), k)));
    return t ? { id: t.id ?? undefined, pos: t.pos!, victim: v.id } : null;
  },
  elevator: (w, k, v, d) => {
    const t = pickBy(d, findShotTargets('elevator', w).filter((s) => s.pos && inWindow(dist2(s.pos, v.pos), k)));
    return t ? { id: t.id ?? undefined, pos: t.pos!, victim: v.id } : null;
  },
  behind: (w, _k, v) => {
    const f = forward(v.yaw);
    const p = { x: v.pos.x - f.x * D.scares.behindM, y: 0, z: v.pos.z - f.z * D.scares.behindM };
    if (!w.nav.isWalkable(p)) return null;
    return { pos: p, victim: v.id };
  },
  player: (_w, _k, v) => ({ pos: { ...v.pos }, victim: v.id }),
  /** Kinds the Sim sends itself (weight 0): never picked by the director. */
  none: () => null,
  global: (_w, _k, v) => ({ victim: v.id }),
  portrait: (w, k, v, d) => {
    const c = w.layout.props.filter((p) => p.kind === 'portrait' && inWindow(dist2(p.pos, v.pos), k)
      && (!k.needLOS || visibleFrom(w, v, withY(p.pos, D.scares.targetHeightM))));
    const p = pickBy(d, c);
    return p ? { id: p.id, pos: p.pos, victim: v.id } : null;
  },
  bed_unseen: (w, k, v, d) => {
    const room = w.nav.zoneAt(v.pos)?.room;
    const look = forward(v.yaw, v.pitch);
    const c = w.layout.props.filter((p) => p.kind.startsWith('bed') && p.room !== room && !d.isUsed(p.id) && inWindow(dist2(p.pos, v.pos), k)
      && (angleBetween(look, sub(p.pos, v.eye)) > D.scares.unseenDeg * DEG || !w.collision.lineOfSight(v.eye, withY(p.pos, D.scares.targetHeightM))));
    const p = pickBy(d, c);
    return p ? { id: p.id, pos: p.pos, victim: v.id } : null;
  },
  prop_near: (w, k, v, d) => {
    const room = w.nav.zoneAt(v.pos)?.room;
    const c = w.layout.props.filter((p) => p.room === room && inWindow(dist2(p.pos, v.pos), k));
    const p = pickBy(d, c);
    return p ? { id: p.id, pos: p.pos, victim: v.id } : null;
  },
};

// ───────────────────────────── effects (director.json 'effect') ─────────────────────────────

type Effect = (w: DirectorWorld, k: ScareKindConfig, p: ScarePick, params: Record<string, number | string>, d: Director) => boolean;

const EFFECTS: Record<string, Effect> = {
  none: () => true,
  light_flicker: (w, _k, p, params) => { if (!p.id) return false; w.setLight(p.id, 'flicker', Number(params.seconds ?? D.scares.flickerDefaultS), 'on'); return true; },
  light_die: (w, _k, p) => { if (!p.id) return false; w.setLight(p.id, 'dying', D.closing.dyingS, 'off', false); return true; },
  door_open: (w, _k, p) => !!p.id && w.setDoor(p.id, true),
  door_close: (w, _k, p) => !!p.id && w.setDoor(p.id, false),
  shot_window: (w, k, _p, params) => {
    const shot = w.shot();
    if (!shot.done && shot.targetKind === k.target && w.playTime >= D.shotTriggers.firstAfterS) w.shotWindow(D.shotTriggers.recordableS);
    params.seconds = D.shotTriggers.recordableS;
    return true;
  },
  once: (_w, _k, p, _params, d) => { if (!p.id) return false; d.markUsed(p.id); return true; },
};

const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
