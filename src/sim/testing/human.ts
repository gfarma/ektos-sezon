// A careful HUMAN player for balance probes (wave 4, DECISIONS 17). Unlike CarefulBot (wave 3), it does not know where the
// monster is: it perceives it only the way a player at the screen can, and reacts a human reaction time later.
//   sight: the body inside the view frustum (client.json camera.fov at 16:9), with line of sight to its chest or head,
//          and lit: in the flashlight's beam within its reach, in a working light's pool, or close enough to make out in
//          the dark; through the raised camcorder (night vision) within the IR reach. A body only the camcorder shows
//          (monsters.json visibleTo 'camcorder', the Lady) is seen only through it.
//   hearing: the body's steps while it moves, within hearM in the open or hearWallM through walls (positional audio).
//   cues: the Sim's 'spotted' scare to this player (the sting, not positional) makes it look around (both sides); a
//         positional sound cue within hearScareM (a knock, a slam, the creak at a staged sighting's start ...) makes it
//         look toward the sound.
// What it perceives reaches its decisions reactS later (0.4-0.7 s, rolled per new alert). It looks around while it
// walks (a glance every few seconds) and looks back over its shoulder while something follows it. Threatened (the body
// within dangerM, or coming at it), it hides when a free hide spot is near and it gets there first, otherwise it runs
// away along the nav graph (to a point it reaches before the monster) and closes doors behind it. Otherwise it runs the
// exit objective like FuseBot, crouched and with the light off while the monster is around.
// Numbers here are the BOT's (how a careful player behaves), not game balance.
import clientJson from '../../config/client.json';
import type { Action, Vec3 } from '../types';
import type { SimCore } from '../simcore';
import type { MonsterBrain } from '../ai/world';
import { DIRECTOR, KIT, TUNING, monsterConfig } from '../params';
import { DEG, angleBetween, dist2, forward, right, sub, withY, wrap, yawTo } from '../geom';
import { FuseBot, carriesExitItem, exitNeeds, exitUsePoint, type BotCtx } from './bots';
import { interactPoint } from '../objective';

const P = TUNING.player;

export interface HumanOpts {
  /** Reaction time range (s): perception reaches decisions this much later. */
  reactS?: [number, number];
  /** The view: vertical FOV (deg) and aspect (client.json camera.fov at 16:9). */
  vFovDeg?: number; aspect?: number;
  /** Sees a body in the dark this close (silhouette), in a lit pool / in the beam up to these. */
  darkSeeM?: number; litSeeM?: number;
  /** Hears the steps of a moving body (m): in the open, through walls. */
  hearM?: number; hearWallM?: number;
  /** Threatened when a perceived body is this close (or coming at it). */
  dangerM?: number;
  /** Sneaks with the light off when a body is perceived this close. */
  sneakM?: number;
  /** A hide spot within this walk is worth running to. */
  hideReachM?: number;
  /** ... and only one it reaches this much (walk) before the monster; this much when the monster runs after it now. */
  hideLeadM?: number;
  chasedLeadM?: number;
  /** Hides from a body that walks about near it (searching) too; false: only from one that runs after it, slipping
   *  away from a walking one. */
  hideWhenWalking?: boolean;
  /** Counts a body it only hears running as running after it (chasedLeadM applies). */
  chasedByEar?: boolean;
  /** Glances while walking: every [min, max] s for [min, max] s; while followed: every [min, max] s. */
  glanceEveryS?: [number, number]; glanceS?: [number, number]; chasedGlanceEveryS?: [number, number];
  /** The threat is dropped after this long unperceived. */
  calmS?: number;
  /** Hidden: holds breath when the body is perceived this close; leaves after it has been gone this long / this far. */
  holdBreathM?: number; leaveAfterS?: number; leaveFarM?: number;
  /** Raises the camcorder to look around for a body only it shows (the Lady): every [min, max] s for [min, max] s. */
  camScanEveryS?: [number, number]; camScanS?: [number, number];
  /** Turns toward positional sound cues (scare kinds in soundKinds) within this (m); 0 = never. */
  hearScareM?: number;
  soundKinds?: string[];
  /** false: it explores (walks between random places) instead of running the exit objective (Director probes: whole
   *  rounds). */
  objective?: boolean;
  /** true: it knows where every item lies (FuseBot); false: it finds them by looking (an item within itemSeeM in line of
   *  sight is found; teammates share what they find, as with the 'item' ping) and explores rooms it has not seen. */
  knowsItems?: boolean;
  itemSeeM?: number;
  /** Searching: a room is looked at from points no farther than this from each of its cells. */
  lookCoverM?: number;
  /** Co-op: revives a downed teammate within this walk (m) when nothing threatens it (a careful player does). */
  reviveM?: number;
  /** Co-op search: false (careful): the group keeps together, looking where nobody has looked yet, nearest first;
   *  true: they split the floor (nobody walks to where a teammate already goes). */
  split?: boolean;
}

/** The search the survivors of a round share: the items they found (the 'found an item' ping), the look points they
 *  looked from (and called out), what each is walking to now (a look point or an item), how many times they started
 *  over. */
interface Search { found: Set<string>; swept: Set<string>; claims: Map<string, string>; points: Map<string, { room: string; pos: Vec3 }>; rounds: number }
const SEARCH = new WeakMap<SimCore, Search>();

export interface Belief { id: string; pos: Vec3; d: number; seen: boolean; running: boolean; t: number }

/** Is the point on a screen at (eye, yaw, pitch) with vertical FOV vFovDeg and the aspect? */
export function onScreen(eye: Vec3, yaw: number, pitch: number, p: Vec3, vFovDeg: number, aspect: number): boolean {
  const rel = sub(p, eye);
  const f = forward(yaw, pitch), r = right(yaw);
  const u = { x: r.y * f.z - r.z * f.y, y: r.z * f.x - r.x * f.z, z: r.x * f.y - r.y * f.x };
  const z = rel.x * f.x + rel.y * f.y + rel.z * f.z;
  if (z <= 0.05) return false;
  const tv = Math.tan((vFovDeg * DEG) / 2);
  const x = rel.x * r.x + rel.y * r.y + rel.z * r.z, y = rel.x * u.x + rel.y * u.y + rel.z * u.z;
  return Math.abs(y) <= tv * z && Math.abs(x) <= tv * aspect * z;
}

export class HumanBot extends FuseBot {
  readonly o: Required<HumanOpts>;
  private hist: Array<{ t: number; b: Belief | null }> = [];
  private react = 0.55;
  private lastRaw: Belief | null = null;
  private belief: Belief | null = null;
  private lastPerceivedT = -Infinity;
  private plan: { kind: 'hide'; id: string } | { kind: 'flee'; goal: Vec3; t: number } | null = null;
  private glanceAt = 0;
  /** A glance from a cue starts a reaction time after the cue (glanceFrom), routine ones at once. */
  private glanceFrom = 0;
  private glanceUntil = -1;
  private glanceYaw = 0;
  private camScanAt = 0;
  private camScanUntil = -1;
  private hiddenGoneT = 0;
  private sweep: number[] = [];
  private closed: Record<string, number> = {};
  stats = { hides: 0, flees: 0, doorsClosed: 0, glances: 0, alerts: 0, reviveHits: 0 };
  private hitT = 0;

  constructor(o: HumanOpts = {}) {
    super({ gait: 'walk', flashlight: true });
    this.pathHysteresisM = 0;
    this.o = {
      reactS: [0.4, 0.7], vFovDeg: clientJson.camera.fov, aspect: 16 / 9, darkSeeM: 5, litSeeM: 22, hearM: 9, hearWallM: 5,
      dangerM: 10, sneakM: 14, hideReachM: 8, hideLeadM: 5, chasedLeadM: 10, hideWhenWalking: true, chasedByEar: false, glanceEveryS: [3, 7], glanceS: [0.6, 1.0], chasedGlanceEveryS: [1.4, 2.4],
      hearScareM: 18, soundKinds: ['knock', 'door_slam', 'item_fall', 'bell_ring', 'elevator_move', 'door_open', 'footsteps_behind', 'sighting'],
      objective: true, knowsItems: true, itemSeeM: 6, lookCoverM: 4, reviveM: 30, split: false, calmS: 7, holdBreathM: 2.6, leaveAfterS: 6, leaveFarM: 10, camScanEveryS: [6, 12], camScanS: [1.2, 2],
      ...o,
    };
  }

  private eyeOf(ctx: BotCtx): Vec3 {
    const p = ctx.sim.players.get(ctx.pid)!;
    if (p.hiddenIn) return { ...ctx.sim.hides.find((h) => h.def.id === p.hiddenIn)!.def.eye };
    return withY(p.pos, p.pos.y + (p.stance === 'crouch' ? P.eyeCrouch : P.eyeStand));
  }

  /** Is the body lit where it stands (a working light's pool with line of sight to its chest)? */
  private litAt(sim: SimCore, q: Vec3): boolean {
    for (const l of sim.lights) {
      if (!l.working || (l.mode !== 'on' && l.mode !== 'flicker')) continue;
      if (Math.hypot(l.def.pos.x - q.x, l.def.pos.y - q.y, l.def.pos.z - q.z) > l.def.range * DIRECTOR.ai.litRangeFrac) continue;
      if (sim.collision.lineOfSight(l.def.pos, q)) return true;
    }
    return false;
  }

  /** What the player perceives right now (no delay): the nearest body seen or heard. */
  private perceiveRaw(ctx: BotCtx): Belief | null {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const eye = this.eyeOf(ctx);
    let best: Belief | null = null;
    for (const m of sim.monsters) {
      const c = monsterConfig(m.kind);
      const d = dist2(m.pos, p.pos);
      const chest = withY(m.pos, m.pos.y + c.height * 0.62), head = withY(m.pos, m.pos.y + c.height * 0.93);
      const seen = this.sees(ctx, m, eye, chest, head, d);
      const moving = sim.monsterSpeedOf(m.id) > 0.3;
      let heard = false;
      if (!seen && moving) {
        const a = withY(m.pos, 1.1), b = withY(p.pos, 1.1);
        heard = d <= this.o.hearWallM || (d <= this.o.hearM && sim.collision.lineOfSight(a, b));
      }
      if (!seen && !heard) continue;
      if (!best || d < best.d) best = { id: m.id, pos: { ...m.pos }, d, seen, running: sim.monsterSpeedOf(m.id) >= 2.6, t: sim.time };
    }
    return best;
  }

  private sees(ctx: BotCtx, m: MonsterBrain, eye: Vec3, chest: Vec3, head: Vec3, d: number): boolean {
    const sim = ctx.sim;
    const c = monsterConfig(m.kind);
    const camOnly = c.visibleTo === 'camcorder';
    const p = sim.players.get(ctx.pid)!;
    const inCam = this.camcorder && p.camBattery > 0 && d <= TUNING.equipment.ir.distance
      && (onScreen(eye, this.yaw, this.pitch, chest, clientJson.camera.fovCamcorder, this.o.aspect) || onScreen(eye, this.yaw, this.pitch, head, clientJson.camera.fovCamcorder, this.o.aspect));
    let can = inCam;
    if (!can && !camOnly) {
      const onS = onScreen(eye, this.yaw, this.pitch, chest, this.o.vFovDeg, this.o.aspect) || onScreen(eye, this.yaw, this.pitch, head, this.o.vFovDeg, this.o.aspect);
      if (!onS) return false;
      if (d <= this.o.darkSeeM) can = true;
      else if (this.flashlight && p.flashlight && d <= TUNING.equipment.flashlight.distance
        && angleBetween(forward(this.yaw, this.pitch), sub(chest, eye)) <= (TUNING.equipment.flashlight.angleDeg + 5) * DEG) can = true;
      else if (d <= this.o.litSeeM && this.litAt(sim, chest)) can = true;
    }
    if (!can) return false;
    return sim.collision.lineOfSight(eye, chest) || sim.collision.lineOfSight(eye, head);
  }

  /** The belief reactS behind the raw perception (a new alert rolls a new reaction time). */
  private updateBelief(ctx: BotCtx): void {
    const t = ctx.sim.time;
    const raw = this.perceiveRaw(ctx);
    if (raw && !this.lastRaw) this.react = ctx.rng.float(this.o.reactS[0], this.o.reactS[1]);
    this.lastRaw = raw;
    this.hist.push({ t, b: raw });
    while (this.hist.length > 1 && this.hist[1].t <= t - this.react) this.hist.shift();
    const h = this.hist[0];
    const b = h && h.t <= t - this.react ? h.b : null;
    if (b) { this.belief = b; this.lastPerceivedT = b.t; }
    else if (this.belief && t - this.lastPerceivedT > this.o.calmS) this.belief = null;
    // the sting (scare 'spotted' to this player, not positional): it looks around, one side then the other, a reaction
    // time later; a positional sound (a knock, a slam, a staged sighting's creak) within hearScareM: it looks toward it
    const me = ctx.sim.players.get(ctx.pid)!;
    for (const e of ctx.events) {
      if (e.e !== 'scare') continue;
      if (e.kind === 'spotted' && e.params?.target === ctx.pid) {
        const side = ctx.rng.pick([-1, 1]);
        this.sweep = [wrap(this.yaw + side * ctx.rng.float(70, 120) * DEG), wrap(this.yaw - side * ctx.rng.float(100, 170) * DEG)];
        this.glanceYaw = this.sweep.shift()!;
        this.glanceFrom = t + this.react;
        this.glanceUntil = this.glanceFrom + 0.8;
        this.glanceAt = this.glanceUntil + 1;
        this.stats.alerts++;
      } else if (e.pos && this.o.hearScareM > 0 && this.o.soundKinds.includes(e.kind) && !(e.kind === 'sighting' && e.params?.phase !== 'start')
        && dist2(e.pos, me.pos) <= this.o.hearScareM && t >= this.glanceUntil) {
        this.glanceYaw = yawTo(me.pos, e.pos);
        this.glanceFrom = t + this.react;
        this.glanceUntil = this.glanceFrom + 1.0;
        this.glanceAt = this.glanceUntil + 1;
        this.stats.alerts++;
      }
    }
    // the sweep's second look follows the first
    if (this.sweep.length && t >= this.glanceUntil) { this.glanceYaw = this.sweep.shift()!; this.glanceFrom = t; this.glanceUntil = t + 0.8; this.glanceAt = this.glanceUntil + 1; }
  }

  override decide(ctx: BotCtx): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const actions: Action[] = [];
    if (p.life !== 'alive') return actions;
    this.updateBelief(ctx);
    const t = sim.time;
    const b = this.belief;
    const fresh = !!b && t - b.t <= 1.5;
    if (p.hiddenIn) {
      // looking out of the spot, as the client's hide view does (HideSpotDef.yaw is a camera yaw)
      this.lookAt = null;
      this.yaw = sim.hides.find((h) => h.def.id === p.hiddenIn)?.def.yaw ?? this.yaw;
      this.pitch = 0;
      // holds its breath while the body was last perceived close (a body that stopped beside the spot is still there)
      this.holdBreath = !!b && b.d <= this.o.holdBreathM && t - b.t <= this.o.calmS && p.stamina > 0.02;
      this.hiddenGoneT = !fresh || b!.d > this.o.leaveFarM ? this.hiddenGoneT + ctx.dt : 0;
      if (this.hiddenGoneT >= this.o.leaveAfterS) { actions.push({ a: 'unhide' }); this.hiddenGoneT = 0; this.holdBreath = false; this.plan = null; }
      return actions;
    }
    this.holdBreath = false;
    this.hiddenGoneT = 0;
    const awake = sim.phase !== 'arrival';
    const threat = awake && !!b && fresh && (b.d <= this.o.dangerM || (b.running && b.d <= this.o.dangerM * 1.8));
    this.camcorder = false;
    if (threat && b) {
      this.flashlight = false;
      this.stance = 'stand';
      if (this.plan?.kind === 'hide') {
        const h = sim.hides.find((q) => q.def.id === (this.plan as { id: string }).id)!;
        if (h.occupant && h.occupant !== ctx.pid) this.plan = null;
      }
      if (this.plan?.kind === 'flee' && (t - this.plan.t > 4 || dist2(this.plan.goal, p.pos) < 1.2 || dist2(this.plan.goal, b.pos) < dist2(this.plan.goal, p.pos))) this.plan = null;
      if (!this.plan) this.plan = this.choosePlan(ctx, b);
      // runs when it comes at it (or is close); walks briskly otherwise (a careful player keeps its breath for hiding)
      // out of its sight (only heard, or not perceived for a moment) and not close: walk, quietly; it lost us if we are quiet
      this.gait = (b.running && b.seen && t - b.t < 0.5) || b.d < 4 ? 'run' : 'walk';
      if (p.exhausted || p.stamina < 0.05) this.gait = 'walk';
      this.lookBack(ctx, b);
      if (this.plan.kind === 'hide') {
        const h = sim.hides.find((q) => q.def.id === (this.plan as { id: string }).id)!;
        const r = this.walkTo(ctx, h.def.exit, actions, 1.0);
        if (r !== 'moving') { actions.push({ a: 'use', id: h.def.id }); this.stats.hides++; this.plan = null; }
        return actions;
      }
      const r = this.walkTo(ctx, this.plan.goal, actions, 0.8);
      if (r !== 'moving') this.plan = null;
      this.closeBehind(ctx, b, actions);
      return actions;
    }
    this.plan = null;
    const near = !!b && b.d <= this.o.sneakM && fresh;
    this.stance = near ? 'crouch' : 'stand';
    this.gait = near ? 'sneak' : 'walk';
    this.flashlight = !near && p.flashBattery > 0.05;
    this.lookAround(ctx);
    // co-op: a downed teammate within reviveM and nothing close: go and slap them up (a careful player does)
    this.hitT -= ctx.dt;
    if (this.o.reviveM > 0 && !near) {
      const down = [...sim.players.values()].filter((o) => o.id !== ctx.pid && o.life === 'downed' && !o.draggedBy && dist2(o.pos, p.pos) <= this.o.reviveM)
        .sort((a, c) => dist2(a.pos, p.pos) - dist2(c.pos, p.pos) || (a.id < c.id ? -1 : 1))[0];
      if (down) {
        const r = this.walkTo(ctx, down.pos, actions, TUNING.revive.reviveRangeM * 0.8);
        if (r !== 'moving' && this.hitT <= 0) { actions.push({ a: 'hit', target: down.id }); this.hitT = TUNING.revive.hitCooldownS + 0.05; this.stats.reviveHits++; }
        return actions;
      }
    }
    if (!this.o.objective) {
      if (!this.wander || dist2(this.wander, p.pos) < 0.8) this.wander = sim.nav.randomPoint(ctx.rng);
      if (this.walkTo(ctx, this.wander, actions, 0.8) !== 'moving') this.wander = null;
      return actions;
    }
    if (this.o.knowsItems) return super.decide(ctx);
    return this.searchObjective(ctx, actions);
  }
  private wander: Vec3 | null = null;
  private skipItems = new Set<string>();
  private useTries: Record<string, number> = {};
  /** The look point it walks to now (a key of Search.points), and the ones it could not reach. */
  private lookGoal: string | null = null;
  private unreachable = new Set<string>();

  /** The search shared by the round's survivors (they call out what they found and where they looked). */
  private search(sim: SimCore): Search {
    let S = SEARCH.get(sim);
    if (!S) {
      // look points: every room but the corridors is covered by points no farther than lookCoverM from each of its cells
      // (a small guest room: one point near its middle; the reception: several)
      const points = new Map<string, { room: string; pos: Vec3 }>();
      const cell = KIT.cell;
      for (const r of sim.layout.rooms) {
        if (r.id === 'corridor' || r.cells.length === 0) continue;
        const left = r.cells.map(([cx, cz]) => ({ x: (cx + 0.5) * cell, y: 0, z: (cz + 0.5) * cell }));
        let k = 0;
        while (left.length) {
          // the uncovered cell nearest the middle of what is left
          let mx = 0, mz = 0;
          for (const q of left) { mx += q.x; mz += q.z; }
          const mid = { x: mx / left.length, y: 0, z: mz / left.length };
          left.sort((a, b) => dist2(a, mid) - dist2(b, mid));
          const c = left.shift()!;
          const at = sim.nav.nearestWalkable(c);
          // a cell nobody can stand near (the pool's water): nothing to look from there
          if (dist2(at, c) > cell) continue;
          points.set(`${r.id}#${k++}`, { room: r.id, pos: at });
          for (let i = left.length - 1; i >= 0; i--) if (dist2(left[i], at) <= this.o.lookCoverM) left.splice(i, 1);
        }
      }
      S = { found: new Set(), swept: new Set(), claims: new Map(), points, rounds: 0 };
      SEARCH.set(sim, S);
    }
    return S;
  }

  /** The objective without knowing where the items are: look for them room by room (look points, shared with the
   *  teammates: nobody looks where another already looked or is going), pick up what it finds (teammates share what they
   *  see: the 'item' ping), bring them to the exit's target (its place is known: signs), then out. Every room looked at
   *  and items still missing: it looks again. */
  private searchObjective(ctx: BotCtx, actions: Action[]): Action[] {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const ex = sim.objective.state.exit;
    const S = this.search(sim);
    const eye = this.eyeOf(ctx);
    for (const it of sim.items) {
      if (it.used || it.heldBy || S.found.has(it.def.id) || dist2(it.pos, p.pos) > this.o.itemSeeM) continue;
      if (sim.collision.lineOfSight(eye, withY(it.pos, it.pos.y + 0.15))) S.found.add(it.def.id);
    }
    // a look point it passes within 1.5 m of counts as looked from
    for (const [k, lp] of S.points) if (!S.swept.has(k) && dist2(lp.pos, p.pos) <= 1.5) S.swept.add(k);
    if (ex.open) {
      S.claims.delete(ctx.pid);
      if (sim.objective.finale) return actions;
      if (this.walkTo(ctx, sim.layout.exit.pos, actions, 1.2) !== 'moving') actions.push({ a: 'use', id: sim.layout.exit.id });
      return actions;
    }
    const needs = exitNeeds(sim, ctx.pid);
    const missing = Object.keys(needs).filter((k) => needs[k] > 0);
    // items (and, when they split the floor, look points) a teammate already walks to are left to them
    const taken = new Set([...S.claims.entries()].filter(([pid]) => pid !== ctx.pid).map(([, v]) => v));
    const takenPoints = this.o.split ? taken : new Set<string>();
    const known = sim.items.filter((i) => S.found.has(i.def.id) && !i.used && !i.heldBy && !this.skipItems.has(i.def.id) && !taken.has(i.def.id)
      && (missing.includes(i.kind) || (i.kind === 'battery' && p.flashBattery < 0.5)))
      .sort((a, b) => dist2(a.pos, p.pos) - dist2(b.pos, p.pos) || (a.def.id < b.def.id ? -1 : 1));
    // what the others still have to bring: a teammate carrying the last missing item takes it to the target
    const stillOut = sim.items.filter((i) => !i.used && !i.heldBy && missing.includes(i.kind)).length;
    if (carriesExitItem(sim, ctx.pid) && (!missing.length || !known.some((i) => missing.includes(i.kind)) || stillOut === 0)) {
      S.claims.delete(ctx.pid);
      const u = exitUsePoint(sim);
      if (this.walkTo(ctx, u.at, actions, u.tol) !== 'moving') actions.push({ a: 'use', id: ex.targetId });
      return actions;
    }
    const t = known[0];
    if (t) {
      S.claims.set(ctx.pid, t.def.id);
      const at = interactPoint(sim, t.pos);
      if (!at) { this.skipItems.add(t.def.id); return actions; }
      const r = this.walkTo(ctx, at, actions, 0.3);
      if (r === 'blocked') this.skipItems.add(t.def.id);
      else if (r !== 'moving') {
        // refused from there a second long (line of sight over a few centimetres): another one
        const n = (this.useTries[t.def.id] = (this.useTries[t.def.id] ?? 0) + 1);
        if (n > 30) this.skipItems.add(t.def.id); else actions.push({ a: 'use', id: t.def.id });
      }
      return actions;
    }
    // explore: the nearest look point nobody has looked from and no teammate is walking to
    if (this.lookGoal && (S.swept.has(this.lookGoal) || this.unreachable.has(this.lookGoal))) this.lookGoal = null;
    if (!this.lookGoal) {
      const pick = (avoidClaims: boolean) => {
        let best: { k: string; d: number } | null = null;
        for (const [k, lp] of S.points) {
          if (S.swept.has(k) || this.unreachable.has(k) || (avoidClaims && takenPoints.has(k))) continue;
          const d = dist2(lp.pos, p.pos);
          if (!best || d < best.d) best = { k, d };
        }
        return best?.k ?? null;
      };
      this.lookGoal = pick(true) ?? pick(false);
      if (!this.lookGoal) {
        // every room looked at, items still missing: look again (what it missed behind furniture or in the dark)
        S.swept.clear();
        S.rounds++;
        this.unreachable.clear();
        this.lookGoal = pick(true) ?? pick(false);
      }
    }
    if (!this.lookGoal) return actions;
    S.claims.set(ctx.pid, this.lookGoal);
    const goal = S.points.get(this.lookGoal)!.pos;
    const r = this.walkTo(ctx, goal, actions, 0.8);
    if (r === 'blocked') this.unreachable.add(this.lookGoal);
    else if (r !== 'moving') S.swept.add(this.lookGoal);
    return actions;
  }

  /** Hide when a free spot is near and it gets there before the monster; else flee to a point it reaches first. */
  private choosePlan(ctx: BotCtx, b: Belief): NonNullable<HumanBot['plan']> {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const mEye = withY(b.pos, 1.9);
    const chasedNow = b.running && (b.seen || this.o.chasedByEar) && sim.time - b.t < 1.0;
    // a body that is not coming at it (searching, walking about): a careful player slips away rather than hide next to
    // where it searches (hideWhenWalking false)
    const spots = !chasedNow && !this.o.hideWhenWalking ? [] : sim.hides.filter((h) => !h.occupant && dist2(h.def.exit, p.pos) <= this.o.hideReachM)
      .map((h) => {
        const me = sim.nav.pathDistance(p.pos, h.def.exit);
        const it = sim.nav.pathDistance(b.pos, h.def.exit);
        return { h, me, it, seen: sim.collision.lineOfSight(mEye, withY(h.def.exit, 1.2)) };
      })
      // only where it gets well ahead of the body, and never in its sight (it would see the door close: a careful
      // player does not hide in front of it); with the body running after it just now, only a spot far ahead (break
      // the line of sight first, then hide: chasedLeadM)
      .filter((x) => x.me <= this.o.hideReachM && x.it > x.me + (chasedNow ? this.o.chasedLeadM : this.o.hideLeadM) && !x.seen)
      .sort((a, c) => Number(a.seen) - Number(c.seen) || a.me - c.me || (a.h.def.id < c.h.def.id ? -1 : 1));
    if (spots.length) return { kind: 'hide', id: spots[0].h.def.id };
    this.stats.flees++;
    let best: Vec3 | null = null, bs = -Infinity;
    for (let k = 0; k < 10; k++) {
      const q = sim.nav.randomPoint(ctx.rng, (c) => dist2(c, p.pos) >= 6 && dist2(c, p.pos) <= 24 && dist2(c, b.pos) > dist2(c, p.pos));
      const me = sim.nav.pathDistance(p.pos, q), it = sim.nav.pathDistance(b.pos, q);
      if (!Number.isFinite(me)) continue;
      const s = (Number.isFinite(it) ? it : 60) - me * 1.2;
      if (s > bs) { bs = s; best = q; }
    }
    return { kind: 'flee', goal: best ?? sim.nav.randomPoint(ctx.rng), t: sim.time };
  }

  /** Looks back over the shoulder now and then while followed (the body behind, not on screen). */
  private lookBack(ctx: BotCtx, b: Belief): void {
    const t = ctx.sim.time;
    const p = ctx.sim.players.get(ctx.pid)!;
    if (t < this.glanceUntil) { this.lookAt = t >= this.glanceFrom ? this.dirPoint(p.pos, this.glanceYaw) : null; return; }
    this.lookAt = null;
    if (t >= this.glanceAt) {
      this.glanceYaw = yawTo(p.pos, b.pos);
      this.glanceFrom = t;
      this.glanceUntil = t + ctx.rng.float(0.4, 0.6);
      this.glanceAt = this.glanceUntil + ctx.rng.float(this.o.chasedGlanceEveryS[0], this.o.chasedGlanceEveryS[1]);
      this.stats.glances++;
      this.lookAt = this.dirPoint(p.pos, this.glanceYaw);
    }
  }

  /** Glances while walking (left, right, back), and raises the camcorder now and then when the monster is one only it
   *  shows. */
  private lookAround(ctx: BotCtx): void {
    const sim = ctx.sim;
    const t = sim.time;
    const p = sim.players.get(ctx.pid)!;
    if (t < this.glanceUntil) { this.lookAt = t >= this.glanceFrom ? this.dirPoint(p.pos, this.glanceYaw) : null; }
    else {
      this.lookAt = null;
      if (t >= this.glanceAt) {
        const off = ctx.rng.pick([-1, 1]) * ctx.rng.float(50, 170) * DEG;
        this.glanceYaw = wrap(this.yaw + off);
        this.glanceFrom = t;
        this.glanceUntil = t + ctx.rng.float(this.o.glanceS[0], this.o.glanceS[1]);
        this.glanceAt = this.glanceUntil + ctx.rng.float(this.o.glanceEveryS[0], this.o.glanceEveryS[1]);
        this.stats.glances++;
        this.lookAt = this.dirPoint(p.pos, this.glanceYaw);
      }
    }
    const camOnly = sim.monsters.some((m) => monsterConfig(m.kind).visibleTo === 'camcorder');
    if (!camOnly || sim.phase === 'arrival') return;
    if (t < this.camScanUntil) { this.camcorder = p.camBattery > 0.05; return; }
    if (t >= this.camScanAt) {
      this.camScanUntil = t + ctx.rng.float(this.o.camScanS[0], this.o.camScanS[1]);
      this.camScanAt = this.camScanUntil + ctx.rng.float(this.o.camScanEveryS[0], this.o.camScanEveryS[1]);
    }
  }

  private dirPoint(from: Vec3, yaw: number): Vec3 {
    const f = forward(yaw);
    return { x: from.x + f.x * 5, y: 1.5, z: from.z + f.z * 5 };
  }

  /** A door it just went through with the monster behind it: close it (once). */
  private closeBehind(ctx: BotCtx, b: Belief, actions: Action[]): void {
    const sim = ctx.sim;
    const p = sim.players.get(ctx.pid)!;
    const t = sim.time;
    for (const d of sim.doors) {
      if (!d.open || d.locked || d.def.kind === 'exit' || d.def.kind === 'elevator') continue;
      const dd = dist2(d.def.pos, p.pos);
      if (dd < 0.9 || dd > 2.2) continue;
      // behind me: the door is between me and the monster (the monster is farther from me than the door, on its side)
      if (dist2(b.pos, d.def.pos) < 1.6 || dist2(b.pos, d.def.pos) > dist2(b.pos, p.pos)) continue;
      if ((this.closed[d.def.id] ?? -Infinity) > t - 3) continue;
      const toDoor = sub(d.def.pos, p.pos), toM = sub(b.pos, p.pos);
      if (toDoor.x * toM.x + toDoor.z * toM.z <= 0) continue;
      this.closed[d.def.id] = t;
      actions.push({ a: 'use', id: d.def.id });
      this.stats.doorsClosed++;
      return;
    }
  }

  /** Debug: what it believes now. */
  get believed(): Belief | null { return this.belief; }
}
