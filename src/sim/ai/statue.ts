// The statue brain (the Mannequins, BRIEF §10: "they move only when no one is looking at them; several at once").
// Each body is one brain (ids m1..mN). Every tick, BEFORE anything else, the body checks whether it is observed
// (ai/observe.ts: a survivor's eye or a lit flashlight beam; a raised camcorder does not observe, DECISIONS #9).
// Observed: frozen, pose 'frozen', not one centimetre of movement, no turning, no catching.
// Unobserved: it goes, fast, toward a survivor it has noticed (notice meter, 360-degree senses) or the last noise it
// heard, along nav paths, opening doors; each time it starts to move it takes a new pose (variant), so it never stands
// the same way twice. With nothing to go to it stands; after behaviour.repositionWhenUnseenS unseen it relocates
// silently to a place no survivor can see, closer to the nearest survivor ("mannequins in new places").
// Catch: only while unobserved, within tuning.catch.rangeM with line of sight. Never opens hide spots.
// Hunt mode: the player's body obeys the same rule (the Sim refuses its moves while it is observed); the other bodies
// stand still until the player swaps into them or repositions them.
import type { MonsterKind, MonsterSnap, Vec3 } from '../types';
import { AI, STATUE, TUNING, monsterConfig, type HunterBehaviour, type Range } from '../params';
import { dist2, yawTo } from '../geom';
import { HunterBrain, type BrainInit } from './hunter';
import { bodyPoints, inAnySight, isObserved, observeRules, type ObserveRules } from './observe';
import type { AIWorld, HeardNoise, MonsterDebug, SurvivorView } from './world';

export class StatueBrain extends HunterBrain {
  override readonly brainName: string = 'statue';
  /** Rules of observation (config; tests may plant a different copy on one body). */
  rules: ObserveRules;
  observed = false;
  variant = 0;
  private unseenT = 0;
  private repositionDue: number;
  private noise: { pos: Vec3; t: number } | null = null;
  private wasMoving = false;
  private repositions = 0;

  constructor(init: BrainInit) {
    super(init);
    this.rules = observeRules(this.cfg.behaviour.observerRangeM ?? this.cfg.senses.sightRange);
    this.variant = this.rng.int(0, STATUE.variants - 1);
    this.repositionDue = this.rollReposition();
    this.wakeS = this.rng.float(STATUE.wakeS[0], STATUE.wakeS[1]);
  }

  /** Seconds of play this body stays dormant. */
  readonly wakeS: number;

  /** The statue numbers: director.json statue.defaults for the hunter fields it does not use, monsters.json on top. */
  protected override behaviour(kind: MonsterKind): HunterBehaviour {
    return { ...STATUE.defaults, ...monsterConfig(kind).behaviour } as unknown as HunterBehaviour;
  }

  private rollReposition(): number {
    const r = this.cfg.behaviour.repositionWhenUnseenS as Range | undefined;
    return r ? this.rng.float(r[0], r[1]) : Infinity;
  }

  points(): Vec3[] { return bodyPoints(this.pos, this.cfg.height); }

  override frozen(): boolean { return this.observed; }

  override update(w: AIWorld, dt: number, heard: readonly HeardNoise[]): void {
    this.t = w.time;
    this.stateT += dt;
    this.repathT -= dt;
    this.catchCd -= dt;
    this.lookingAround = false;
    this.searchPose = false;
    if (this.halted) return;
    const survivors = w.survivors();
    this.observed = isObserved(this.points(), survivors, w.collision, this.rules);
    if (this.controlledBy) {
      this.controlledPrints(w);
      if (this.observed) this.pose = 'frozen';
      return;
    }
    // Dormant in the arrival and, per body, for wakeS more seconds of play: what stood still while the survivors
    // looked around wakes up one by one, never all at once next to them.
    if (w.phase === 'arrival' || w.phase === 'lobby' || w.phase === 'loading' || w.huntMode || (w.playTime < this.wakeS && !w.relentless)) {
      this.movedLast = 0;
      this.speedNow = 0;
      this.ai = 'dormant';
      this.pose = this.observed ? 'frozen' : 'still';
      this.wasMoving = false;
      return;
    }
    this.sense(w, dt, survivors, heard);
    let loud: HeardNoise | null = null;
    for (const h of heard) if (h.hear.loudness >= AI.hearInvestigateLoudness && (!loud || h.hear.loudness > loud.hear.loudness)) loud = h;
    if (loud) this.noise = { pos: w.nav.nearestWalkable(loud.noise.pos), t: this.t };
    if (this.noise && this.t - this.noise.t > STATUE.noiseMemoryS) this.noise = null;

    if (this.observed) {
      this.movedLast = 0;
      this.speedNow = 0;
      this.pose = 'frozen';
      this.unseenT = 0;
      this.wasMoving = false;
      this.catchLook = {};
      return;
    }
    this.unseenT += dt;

    // Where to go: relentless = the nearest survivor; else the nearest survivor it noticed; else the last noise.
    const sn = this.cfg.senses;
    let goal: Vec3 | null = null, speed = 0;
    let target: SurvivorView | null;
    const agg = this.aggression(w);
    if (w.relentless) {
      target = nearest(this.pos, survivors.filter((s) => s.life === 'alive' && !s.hiddenIn));
      if (target) { goal = target.pos; speed = this.cfg.speed.chase * (w.closing ? this.beh.closingSpeedMult : 1); this.ai = 'chase'; }
    } else {
      const noticed = survivors.filter((s) => s.life === 'alive' && !s.hiddenIn && this.notice.get(s.id) >= sn.stalkThreshold);
      target = nearest(this.pos, noticed);
      if (target) {
        const chase = this.notice.get(target.id) >= sn.chaseThreshold;
        goal = this.sights[target.id]?.visible ? target.pos : (this.lastKnown[target.id]?.pos ?? target.pos);
        speed = (chase ? this.cfg.speed.chase : this.cfg.speed.stalk) * agg;
        this.ai = chase ? 'chase' : 'stalk';
      } else if (this.noise) {
        goal = this.noise.pos;
        speed = this.cfg.speed.investigate * agg;
        this.ai = 'investigate';
      }
    }
    this.targetId = target?.id ?? null;
    // Several at once, but only the nearest few charge (director.json statue.maxActive / maxActiveSolo); the others
    // stand and creep closer by relocating while unseen. Ranked on last tick's distances: deterministic, no order bias.
    this.wantDist = goal && !w.relentless ? dist2(this.pos, goal) : goal ? 0 : Infinity;
    if (goal && !w.relentless && !this.mayMove(w)) { goal = null; this.ai = 'patrol'; }

    if (goal) {
      if (!this.wasMoving) this.newVariant();
      const r = this.moveTo(w, goal, speed, dt, false);
      if (!target && r !== 'moving' && r !== 'door') this.noise = null; // reached (or cannot reach) the noise
      this.wasMoving = this.movedLast > 0;
      if (this.wasMoving) this.unseenT = 0; // relocation is for bodies that stand unseen, not for walkers
    } else {
      this.ai = 'patrol';
      this.movedLast = 0;
      this.speedNow = 0;
      this.wasMoving = false;
      if (this.unseenT >= this.repositionDue) this.tryReposition(w, survivors);
    }

    this.statueCatch(w, dt, survivors);
    this.pose = this.movedLast > 1e-4 ? (this.speedNow >= AI.runPoseSpeed ? 'run' : 'walk') : 'still';
  }

  /** Distance to where this body wants to go (Infinity: nowhere), read by the other bodies. */
  wantDist = Infinity;

  private mayMove(w: AIWorld): boolean {
    const max = w.solo ? STATUE.maxActiveSolo : STATUE.maxActive;
    let ahead = 0;
    for (const m of w.monsters()) {
      if (m.id === this.id || !(m instanceof StatueBrain) || m.observed) continue;
      if (m.wantDist < this.wantDist || (m.wantDist === this.wantDist && m.wantDist < Infinity && m.id < this.id)) ahead++;
    }
    return ahead < max;
  }

  private newVariant(): void {
    if (STATUE.variants <= 1) return;
    const v = this.rng.int(0, STATUE.variants - 2);
    this.variant = v >= this.variant ? v + 1 : v; // never the same pose twice in a row
  }

  /** Relocate to a point no survivor can see, closer to the nearest survivor (never too close). */
  tryReposition(w: AIWorld, survivors: readonly SurvivorView[], near?: Vec3): boolean {
    this.unseenT = 0;
    this.repositionDue = this.rollReposition();
    const alive = survivors.filter((s) => s.life === 'alive' && !s.hiddenIn);
    if (!alive.length) return false;
    const nearOf = (p: Vec3) => { let b = Infinity; for (const s of alive) b = Math.min(b, dist2(p, s.pos)); return b; };
    const cur = nearOf(this.pos);
    const others = w.monsters().filter((m) => m.id !== this.id);
    const h = this.cfg.height;
    for (let k = 0; k < STATUE.repositionTries; k++) {
      const p = w.nav.randomPoint(this.rng);
      const d = nearOf(p);
      if (d < STATUE.repositionMinDistM) continue;
      if (near ? dist2(p, near) > STATUE.repositionGainM * 2 + 4 : d > cur - STATUE.repositionGainM) continue;
      if (others.some((m) => dist2(m.pos, p) < STATUE.spawnSpacingM / 2)) continue;
      const pts = bodyPoints(p, h);
      if (inAnySight(pts, survivors, w.collision, Math.max(this.rules.rangeM, TUNING.equipment.flashlight.distance * 2))) continue;
      if (inAnySight(this.points(), survivors, w.collision, this.rules.rangeM)) return false; // never vanish in sight
      this.pos = p;
      const t = nearest(p, alive);
      if (t) this.yaw = yawTo(p, t.pos);
      this.headWorld = this.yaw;
      this.path = [];
      this.pathGoal = null;
      this.newVariant();
      this.repositions++;
      return true;
    }
    return false;
  }

  private statueCatch(w: AIWorld, dt: number, survivors: readonly SurvivorView[]): void {
    if (this.catchCd > 0) return;
    for (const s of survivors) {
      if (s.life !== 'alive' || s.hiddenIn || s.graceT > 0) { this.catchLook[s.id] = 0; continue; }
      if (dist2(this.pos, s.pos) <= TUNING.catch.rangeM && w.collision.lineOfSight(this.eye, s.chest)) {
        this.catchLook[s.id] = (this.catchLook[s.id] ?? 0) + dt;
        if (this.catchLook[s.id] >= TUNING.catch.solidLookS) {
          if (w.catchPlayer(s.id, this.id)) {
            this.catchCd = TUNING.catch.cooldownS;
            this.notice.set(s.id, 0);
            this.catchLook = {};
            this.targetId = s.id;
          }
          return;
        }
      } else this.catchLook[s.id] = 0;
    }
  }

  override snapshot(): MonsterSnap {
    return { ...super.snapshot(), pose: this.observed && !this.halted ? 'frozen' : this.pose, variant: this.variant };
  }

  override debug(): MonsterDebug {
    const d = super.debug();
    d.detail = { ...d.detail, observed: this.observed, variant: this.variant, unseenT: round2(this.unseenT), repositionDue: round2(this.repositionDue), repositions: this.repositions, noise: this.noise };
    return d;
  }
}

function nearest(from: Vec3, list: readonly SurvivorView[]): SurvivorView | null {
  let best: SurvivorView | null = null, bd = Infinity;
  for (const s of list) { const d = dist2(from, s.pos); if (d < bd) { bd = d; best = s; } }
  return best;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

