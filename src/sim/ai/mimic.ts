// The mimic brain (the Guest in 214, BRIEF §10: "imitates players: copies their footsteps, opens doors, uses pings.
// Sometimes there is one person too many in the group").
// At round start it takes the look of a random survivor (MonsterSnap.disguise: outfit + the name it pretends to have).
// IMITATING (ai 'patrol', no catches): it walks like a survivor (walk speed, idles now and then) and drifts to within
// followDistM of a group of at least groupMin survivors, then walks with them, one person too many. It fakes pings
// "from" the survivor it copies (DECISIONS #10), and opens doors near survivors.
// It turns HUNTER (the full hunter state machine: stalk, chase, catch, search) when a survivor stays alone for
// aloneHuntAfterS (solo: after soloGraceS of play), or when someone films its face for faceRevealS (the camcorder shows
// the wrong face). huntCooldownS after the hunt ends it goes back to imitating. Numbers: director.json mimic,
// monsters.json guest214 (speeds, senses, behaviour.fakePingEveryS).
import type { EntityId, MonsterSnap, PingKind, PlayerId, Vec3 } from '../types';
import { AI, MIMIC, TUNING, type Range } from '../params';
import { dist2, withY } from '../geom';
import { camViewAny } from '../camview';
import { HunterBrain, type BrainInit } from './hunter';
import type { AIWorld, HeardNoise, MonsterDebug, SurvivorView } from './world';

type Mode = 'imitate' | 'hunt';

export class MimicBrain extends HunterBrain {
  override readonly brainName: string = 'mimic';
  disguise: { outfit: string; name: string } | null = null;
  /** The survivor whose look it wears. */
  disguiseOf: PlayerId | null = null;
  mode: Mode = 'imitate';
  private aloneT: Record<PlayerId, number> = {};
  private faceT: Record<PlayerId, number> = {};
  private pingAt = Infinity;
  private doorAt = Infinity;
  private idleT = 0;
  private decideT = 0;
  private huntEndedAt = -Infinity;
  private trigger: string | null = null;
  private withGroupT = 0;
  private lastCentre: Vec3 | null = null;
  private groupSpeed = 0;
  private place: Vec3 | null = null;
  private placeT = 0;
  private placeFar = false;
  readonly fakePings: Array<{ t: number; from: PlayerId; kind: PingKind }> = [];

  constructor(init: BrainInit) { super(init); }

  /** Round start: copy the look of one survivor (roster order, seeded pick). */
  override start(w: AIWorld): void {
    const roster = w.roster();
    if (!roster.length) return;
    const r = this.rng.pick(roster);
    this.disguise = { outfit: r.outfit, name: r.name };
    this.disguiseOf = r.id;
    const pe = this.cfg.behaviour.fakePingEveryS as Range | undefined;
    if (this.cfg.behaviour.fakePings && pe) this.pingAt = this.rand(pe);
    this.doorAt = this.rand(MIMIC.doorEveryS as Range);
  }

  override update(w: AIWorld, dt: number, heard: readonly HeardNoise[]): void {
    if (this.mode === 'hunt' || this.controlledBy || this.halted) {
      super.update(w, dt, heard);
      if (this.mode === 'hunt' && !this.controlledBy && !w.relentless && this.ai === 'patrol' && !this.targetId) this.endHunt(w);
      return;
    }
    this.t = w.time;
    this.stateT += dt;
    this.repathT -= dt;
    this.lungeCd -= dt;
    this.catchCd -= dt;
    this.lookingAround = false;
    this.searchPose = false;
    if (w.phase === 'arrival' || w.phase === 'lobby' || w.phase === 'loading') {
      this.ai = 'dormant'; this.pose = 'still'; this.updateHead(dt); return;
    }
    const survivors = w.survivors();
    this.sense(w, dt, survivors, heard);
    if (w.relentless) { this.startHunt(w, null, 'relentless'); return; }
    const reveal = this.checkTriggers(w, dt, survivors);
    if (reveal) { this.startHunt(w, reveal.pid, reveal.why); return; }
    this.ai = 'patrol';
    this.targetId = null;
    this.imitate(w, dt, survivors);
    this.fakePing(w, survivors);
    this.openDoorNear(w, survivors);
    this.updateHead(dt);
    this.pose = this.movedLast > 1e-4 ? (this.speedNow >= AI.runPoseSpeed ? 'run' : 'walk') : 'still';
  }

  // ───────────────────────────── triggers ─────────────────────────────

  private checkTriggers(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): { pid: PlayerId; why: string } | null {
    const alive = survivors.filter((s) => s.life === 'alive' && !s.hiddenIn);
    // The camcorder sees the wrong face: someone films its head long enough.
    const head = [withY(this.pos, this.cfg.height * AI.eyeHeightFrac)];
    for (const s of survivors) {
      const filming = s.camcorder && (s.life === 'alive' || s.life === 'downed');
      const seen = filming && camViewAny({ eye: s.eye, yaw: s.yaw, pitch: s.pitch, hide: s.hide }, head, w.collision, MIMIC.faceRangeM).inView;
      this.faceT[s.id] = seen ? (this.faceT[s.id] ?? 0) + dt : 0;
      if (this.faceT[s.id] >= MIMIC.faceRevealS && s.life === 'alive') return { pid: s.id, why: 'face' };
    }
    if (w.time - this.huntEndedAt < MIMIC.huntCooldownS) return null;
    if (w.solo || survivors.length === 1) {
      const s = alive[0];
      return s && w.playTime >= MIMIC.soloGraceS ? { pid: s.id, why: 'alone' } : null;
    }
    // Alone: no other alive survivor within aloneM (only when there are at least two alive: the last one standing is
    // hunted like by any other monster, not by this rule alone).
    for (const s of alive) {
      const alone = alive.length >= MIMIC.aloneMinAlive && !alive.some((o) => o.id !== s.id && dist2(o.pos, s.pos) <= MIMIC.aloneM);
      this.aloneT[s.id] = alone ? (this.aloneT[s.id] ?? 0) + dt : 0;
      if (this.aloneT[s.id] >= MIMIC.aloneHuntAfterS) return { pid: s.id, why: 'alone' };
    }
    return null;
  }

  private startHunt(w: AIWorld, pid: PlayerId | null, why: string): void {
    this.mode = 'hunt';
    this.trigger = why;
    this.aloneT = {};
    this.faceT = {};
    if (pid) {
      const sn = this.cfg.senses;
      // Revealed by the camera: it knows it was seen, it charges. Alone: it closes in (stalk first).
      this.notice.set(pid, why === 'face' ? sn.chaseThreshold : sn.stalkThreshold);
      const s = w.survivors().find((q) => q.id === pid);
      if (s) this.lastKnown[pid] = { pos: { ...s.pos }, t: this.t };
      if (why === 'face') this.enterChase(pid); else this.enterStalk(w, pid);
    }
  }

  private endHunt(w: AIWorld): void {
    this.mode = 'imitate';
    this.huntEndedAt = w.time;
    this.trigger = null;
    for (const s of w.survivors()) this.notice.set(s.id, 0);
  }

  // ───────────────────────────── imitation ─────────────────────────────

  /** Groups of alive, unhidden survivors (each within groupRadiusM of another member), largest first. */
  private groups(survivors: readonly SurvivorView[]): SurvivorView[][] {
    const alive = survivors.filter((s) => s.life === 'alive' && !s.hiddenIn);
    const left = alive.slice();
    const out: SurvivorView[][] = [];
    while (left.length) {
      const g = [left.shift()!];
      for (let i = 0; i < g.length; i++) {
        for (let j = left.length - 1; j >= 0; j--) if (dist2(left[j].pos, g[i].pos) <= MIMIC.groupRadiusM) g.push(...left.splice(j, 1));
      }
      out.push(g);
    }
    return out.filter((g) => g.length >= MIMIC.groupMin).sort((a, b) => b.length - a.length || (a[0].id < b[0].id ? -1 : 1));
  }

  private imitate(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    const gs = this.groups(survivors);
    // the nearest of the largest groups
    let group: SurvivorView[] | null = null, gd = Infinity;
    for (const g of gs) {
      if (group && g.length < group.length) break;
      const c = centre(g);
      const d = dist2(this.pos, c);
      if (d < gd) { gd = d; group = g; }
    }
    this.decideT -= dt;
    if (!group) {
      // nobody to walk with: wander the patrol like a lost guest
      this.withGroupT = 0;
      this.lastCentre = null;
      if (this.idle(dt)) return;
      if (!this.goal || dist2(this.pos, this.goal) <= AI.arriveM) this.goal = this.pickPatrolGoal(w);
      const r = this.moveTo(w, this.goal, TUNING.player.speedWalk, dt, false);
      if (r === 'nopath' || r === 'blocked') this.goal = this.pickPatrolGoal(w);
      return;
    }
    const c = centre(group);
    // how fast the group walks (smoothed): people pause when their group pauses, not in the middle of a walk
    if (this.lastCentre && dt > 0) this.groupSpeed += (dist2(this.lastCentre, c) / dt - this.groupSpeed) * Math.min(1, dt / MIMIC.groupSpeedSmoothS);
    this.lastCentre = c;
    const [dMin, dMax] = MIMIC.followDistM as Range;
    const mid = (dMin + dMax) / 2;
    const d = dist2(this.pos, c);
    if (d >= dMin && d <= dMax) this.withGroupT += dt; else this.withGroupT = 0;
    if (this.groupSpeed < MIMIC.groupStillSpeed && this.idle(dt)) return;
    // Its place: mid-distance from the group's centre ALONG THE WALKING ROUTE between them (same corridor, never
    // through a wall), on its own side: behind a group that walks away, ahead of one that walks toward it.
    // Far from the group it simply walks toward the group's centre (re-aimed only when the centre moved retargetM):
    // a route search across the floor every half second would cost the host tens of milliseconds a time.
    this.placeT -= dt;
    if (d > dMax + MIMIC.placeNearM) {
      if (!this.place || this.placeFar === false || dist2(this.place, c) > MIMIC.retargetM) { this.place = c; this.placeFar = true; }
    } else if (this.placeT <= 0 || !this.place || this.placeFar) {
      this.placeT = AI.repathS;
      this.place = this.placeNear(w, c, d, mid);
      this.placeFar = false;
    }
    const want = this.place;
    const off = dist2(this.pos, want);
    if (d >= dMin && d <= dMax && off < MIMIC.holdM) { this.movedLast = 0; this.speedNow = 0; this.faceStill(c, dt); return; }
    const speed = off > MIMIC.runBeyondM ? Math.min(this.cfg.speed.chase, TUNING.player.speedRun) : TUNING.player.speedWalk * (off > MIMIC.hurryBeyondM ? MIMIC.hurryMult : 1);
    this.moveTo(w, want, speed, dt, false);
  }

  /** Occasional idle (idleChance per decisionS, for idleS): true while idling. */
  private idle(dt: number): boolean {
    if (this.idleT > 0) { this.idleT -= dt; this.movedLast = 0; this.speedNow = 0; this.lookingAround = true; this.lookAround(dt); return true; }
    if (this.decideT <= 0) {
      this.decideT = MIMIC.decisionS;
      if (this.rng.chance(MIMIC.idleChance)) { this.idleT = this.rand(MIMIC.idleS as Range); return true; }
    }
    return false;
  }

  /** The point `mid` metres from the group centre along the nav path toward this body (or a step back from the group
   *  when it is already closer than that). In the open (line of sight at ear height) the route is the straight line;
   *  otherwise a route search bounded to mimic.placeMaxExpand cells (it is near the group: the route is short). */
  private placeNear(w: AIWorld, c: Vec3, d: number, mid: number): Vec3 {
    if (d >= mid && w.collision.lineOfSight(withY(c, AI.earHeight), withY(this.pos, AI.earHeight))) {
      const f = mid / Math.max(1e-6, d);
      const q = { x: c.x + (this.pos.x - c.x) * f, y: 0, z: c.z + (this.pos.z - c.z) * f };
      if (w.nav.isWalkable(q)) return q;
    }
    const path = w.nav.findPath(c, this.pos, { maxExpand: MIMIC.placeMaxExpand });
    if (path && path.length) {
      let acc = 0, prev = c;
      for (const q of path) {
        const seg = dist2(prev, q);
        if (acc + seg >= mid) {
          const f = (mid - acc) / Math.max(1e-6, seg);
          return w.nav.nearestWalkable({ x: prev.x + (q.x - prev.x) * f, y: 0, z: prev.z + (q.z - prev.z) * f });
        }
        acc += seg; prev = q;
      }
    }
    // closer than mid along the route: step straight away from the centre if the floor allows, else stay
    if (d > 1e-3) {
      const away = { x: this.pos.x + ((this.pos.x - c.x) / d) * (mid - d), y: 0, z: this.pos.z + ((this.pos.z - c.z) / d) * (mid - d) };
      if (w.nav.isWalkable(away) && w.collision.lineOfSight(withY(this.pos, AI.earHeight), withY(away, AI.earHeight))) return away;
    }
    return { ...this.pos };
  }

  private fakePing(w: AIWorld, survivors: readonly SurvivorView[]): void {
    if (w.time < this.pingAt) return;
    const pe = this.cfg.behaviour.fakePingEveryS as Range;
    this.pingAt = w.time + this.rand(pe);
    const from = this.pingSource(survivors);
    if (!from) return;
    const kind = this.rng.pick(MIMIC.pingKinds as PingKind[]);
    this.fakePings.push({ t: w.time, from, kind });
    w.fakePing(from, kind, { x: this.pos.x, y: 0, z: this.pos.z });
  }

  /** The survivor a fake ping pretends to come from: the one it copies, while that one can still ping. */
  pingSource(survivors: readonly SurvivorView[]): PlayerId | null {
    const can = (s: SurvivorView) => s.life === 'alive' || s.life === 'downed';
    const own = survivors.find((s) => s.id === this.disguiseOf);
    if (own && can(own)) return own.id;
    const other = survivors.filter(can).map((s) => s.id).sort()[0];
    return other ?? null;
  }

  private openDoorNear(w: AIWorld, survivors: readonly SurvivorView[]): void {
    if (w.time < this.doorAt) return;
    const door = w.doors().filter((d) => !d.open && !d.locked && d.def.kind !== 'exit' && d.def.kind !== 'elevator'
      && dist2(d.def.pos, this.pos) <= MIMIC.doorNearM && survivors.some((s) => s.life === 'alive' && dist2(s.pos, d.def.pos) <= MIMIC.doorNearM))
      .sort((a, b) => dist2(a.def.pos, this.pos) - dist2(b.def.pos, this.pos) || (a.def.id < b.def.id ? -1 : 1))[0];
    if (!door) { this.doorAt = w.time + MIMIC.doorRetryS; return; }
    this.doorAt = w.time + this.rand(MIMIC.doorEveryS as Range);
    w.openDoor(door.def.id, this.id as EntityId);
  }

  protected override checkCatch(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    if (this.mode !== 'hunt' && !this.controlledBy) return;
    super.checkCatch(w, dt, survivors);
  }

  /** Seconds it has walked with a group (inside followDistM), reset when it leaves the band. */
  get groupT(): number { return this.withGroupT; }

  override snapshot(): MonsterSnap { return { ...super.snapshot(), disguise: this.disguise ? { ...this.disguise } : null }; }

  override debug(): MonsterDebug {
    const d = super.debug();
    d.detail = { ...d.detail, mode: this.mode, trigger: this.trigger, disguise: this.disguise, disguiseOf: this.disguiseOf, pingAt: this.pingAt, withGroupT: Math.round(this.withGroupT * 100) / 100, fakePings: this.fakePings.length };
    return d;
  }
}

function centre(g: readonly SurvivorView[]): Vec3 {
  let x = 0, z = 0;
  for (const s of g) { x += s.pos.x; z += s.pos.z; }
  return { x: x / g.length, y: 0, z: z / g.length };
}
