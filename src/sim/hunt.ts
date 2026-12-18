// Hunt mode abilities (BRIEF §11, SPEC M3). The monster player sends Action { a: 'ability', id, aim? }; the Sim checks
// that the id is allowed for the monster kind (params.huntAbilities) and off cooldown, runs it from the ABILITIES table
// (one function per id, never an if-chain on the monster kind) and, when it did something, starts the cooldown and
// sends { e: 'ability', by, id, pos, cooldown } to everyone or to the hunter only (hunt.json announce). A refused or
// fruitless ability (nothing in range, cooling down) costs nothing and sends nothing.
// Numbers: src/config/hunt.json; catch range tuning.json catch.rangeM; speeds monsters.json speed x hunt.speedMult.
import type { Rng } from '../core/rng';
import type { EntityId, PingKind, PlayerId, Vec3 } from './types';
import type { DoorRuntime, LightRuntime } from './state';
import type { AIWorld, MonsterBrain, SurvivorView } from './ai/world';
import { AI, TUNING, abilityConfig, monsterConfig, type AbilityConfig } from './params';
import { DEG, angleBetween, dist2, forward, withY } from './geom';
import { losSlack } from './camview';
import { bodyPoints, inAnySight, watching } from './ai/observe';

/** What an ability may read and change. Implemented by the Sim (closures over its state). */
export interface HuntCtx {
  readonly time: number;
  readonly world: AIWorld;
  readonly rng: Rng;
  readonly hunter: PlayerId;
  lights(): readonly LightRuntime[];
  /** Mode now, and back to its previous mode after revertAfterS (unless something else changed it, or it died). */
  setLight(l: LightRuntime, mode: LightRuntime['mode'], revertAfterS: number, revertMode: LightRuntime['mode']): void;
  /** Close (if open) and lock a door for lockS; door_slam noise. false = a body blocks the doorway. */
  slamDoor(d: DoorRuntime, by: EntityId, lockS: number): boolean;
  /** Ring the reception bell (scare bell_ring for everyone); its position. A floor without one: a bell rings at `at`
   *  (scare params.phantom = 1). */
  ringBell(seconds: number, at: Vec3): Vec3;
  flickerFlashlights(seconds: number): void;
  startLunge(seconds: number): void;
  /** Control passes to another body (the hunter's client gets a correct to the new body). */
  swapTo(m: MonsterBrain): void;
  /** Teleport a body (no event: it is simply somewhere else when seen next). */
  relocate(m: MonsterBrain, pos: Vec3): void;
  schedule(at: number, fn: () => void): void;
  /** Catch for a human hunter: the nearest survivor in range with line of sight; null when there is none. */
  grab(m: MonsterBrain): PlayerId | null;
  /** The survivor a fake ping pretends to come from. */
  pingSource(m: MonsterBrain): PlayerId | null;
}

export interface AbilityResult { ok: boolean; pos?: Vec3 }
type AbilityFn = (c: HuntCtx, m: MonsterBrain, cfg: AbilityConfig, aim: Vec3 | null) => AbilityResult;

const NO: AbilityResult = { ok: false };

/** The aim point on the floor (y 0 whatever the client sends: nothing is placed below the floor or in the air),
 *  clamped to aimMaxM from the body; the body itself without an aim. */
function aimAt(m: MonsterBrain, cfg: AbilityConfig, aim: Vec3 | null): Vec3 {
  if (!aim || !Number.isFinite(aim.x) || !Number.isFinite(aim.z)) return { x: m.pos.x, y: 0, z: m.pos.z };
  const max = cfg.aimMaxM ?? 0;
  const d = dist2(m.pos, aim);
  if (d <= max) return { x: aim.x, y: 0, z: aim.z };
  const f = max / d;
  return { x: m.pos.x + (aim.x - m.pos.x) * f, y: 0, z: m.pos.z + (aim.z - m.pos.z) * f };
}

const alive = (s: readonly SurvivorView[]) => s.filter((v) => v.life === 'alive' && !v.hiddenIn);

export const ABILITIES: Readonly<Record<string, AbilityFn>> = {
  grab: (c, m) => {
    const pid = c.grab(m);
    if (!pid) return NO;
    return { ok: true, pos: { ...m.pos } };
  },
  cut_lights: (c, m, cfg, aim) => {
    const at = aimAt(m, cfg, aim);
    const R = cfg.radiusM ?? 0;
    let n = 0;
    for (const l of c.lights()) {
      if (!l.working || l.mode === 'off') continue;
      if (dist2(l.def.pos, at) > R) continue;
      c.setLight(l, 'off', cfg.durationS ?? 0, l.mode);
      n++;
    }
    return n ? { ok: true, pos: at } : NO;
  },
  slam_door: (c, m, cfg) => {
    const w = c.world;
    const eye = withY(m.pos, monsterConfig(m.kind).height * AI.eyeHeightFrac);
    const fwd = forward(m.yaw);
    const cands = w.doors().filter((d) => d.def.kind !== 'exit' && d.def.kind !== 'elevator' && !d.locked
      && dist2(d.def.pos, m.pos) <= (cfg.rangeM ?? 0)
      && angleBetween({ x: fwd.x, y: 0, z: fwd.z }, { x: d.def.pos.x - m.pos.x, y: 0, z: d.def.pos.z - m.pos.z }) <= (cfg.frontDeg ?? 0) * DEG
      && losSlack(w.collision, eye, withY(d.def.pos, AI.earHeight), TUNING.player.radius))
      .sort((a, b) => dist2(a.def.pos, m.pos) - dist2(b.def.pos, m.pos) || (a.def.id < b.def.id ? -1 : 1));
    for (const d of cands) if (c.slamDoor(d, m.id, cfg.lockS ?? 0)) return { ok: true, pos: { ...d.def.pos } };
    return NO;
  },
  lunge: (c, m, cfg) => {
    if (!(monsterConfig(m.kind).speed.lunge > 0)) return NO;
    c.startLunge(cfg.durationS ?? 0);
    return { ok: true, pos: { ...m.pos } };
  },
  bell: (c, m, cfg) => {
    const pos = c.ringBell(cfg.flickerS ?? 0, m.pos);
    c.flickerFlashlights(cfg.flickerS ?? 0);
    return { ok: true, pos };
  },
  swap: (c, m, _cfg, aim) => {
    const bodies = c.world.monsters().filter((q) => q.id !== m.id).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
    if (!bodies.length) return NO;
    let to: MonsterBrain;
    if (aim && Number.isFinite(aim.x) && Number.isFinite(aim.z)) {
      to = bodies.slice().sort((a, b) => dist2(a.pos, aim) - dist2(b.pos, aim) || (a.id < b.id ? -1 : 1))[0];
    } else {
      const all = c.world.monsters().slice().sort((a, b) => (a.id < b.id ? -1 : 1));
      to = all[(all.findIndex((q) => q.id === m.id) + 1) % all.length];
    }
    c.swapTo(to);
    return { ok: true, pos: { ...to.pos } };
  },
  reposition: (c, m, cfg, aim) => {
    const w = c.world;
    const views = w.survivors();
    const center = aimAt(m, cfg, aim);
    const bodies = w.monsters().filter((q) => q.id !== m.id && !q.controlledBy && !q.frozen()
      && !inAnySight(bodyPoints(q.pos, monsterConfig(q.kind).height), views, w.collision, Infinity))
      .slice().sort((a, b) => dist2(a.pos, center) - dist2(b.pos, center) || (a.id < b.id ? -1 : 1));
    const body = bodies[0];
    if (!body) return NO;
    const h = monsterConfig(body.kind).height;
    const others = w.monsters().filter((q) => q.id !== body.id);
    for (let k = 0; k < (cfg.tries ?? 0); k++) {
      const p = w.nav.randomPoint(c.rng, (q) => dist2(q, center) <= (cfg.searchRadiusM ?? 0));
      if (dist2(p, center) > (cfg.searchRadiusM ?? 0)) continue;
      // never next to any survivor: alive, downed, or hidden (a hide spot's eye looks out)
      if (views.some((s) => watching(s) && Math.min(dist2(s.pos, p), dist2(s.eye, p)) < (cfg.minSurvivorDistM ?? 0))) continue;
      if (others.some((q) => dist2(q.pos, p) < monsterConfig(q.kind).radius + monsterConfig(body.kind).radius)) continue;
      if (inAnySight(bodyPoints(p, h), views, w.collision, Infinity)) continue;
      c.relocate(body, p);
      return { ok: true, pos: p };
    }
    return NO;
  },
  drip: (c, m, cfg, aim) => {
    const w = c.world;
    const start = aimAt(m, cfg, aim);
    if (!w.nav.isWalkable(start)) return NO;
    // Toward the nearest survivor (a trail that leads somewhere), else a seeded direction.
    const target = alive(w.survivors()).slice().sort((a, b) => dist2(a.pos, start) - dist2(b.pos, start))[0];
    const yaw = target && dist2(target.pos, start) > 1e-3 ? Math.atan2(-(target.pos.x - start.x), -(target.pos.z - start.z)) : c.rng.float(-Math.PI, Math.PI);
    const f = forward(yaw);
    const n = cfg.prints ?? 0, sp = cfg.spacingM ?? 0, side = AI.wetPrintSideM;
    let placed = 0;
    for (let i = 0; i < n; i++) {
      const s = i % 2 === 0 ? -1 : 1;
      const p = { x: start.x + f.x * sp * i + Math.cos(yaw) * side * s, y: 0, z: start.z + f.z * sp * i - Math.sin(yaw) * side * s };
      if (!w.nav.isWalkable(p)) break;
      placed++;
      c.schedule(c.time + (cfg.stepS ?? 0) * i, () => w.footprint(m.id, p, yaw, s));
    }
    return placed ? { ok: true, pos: start } : NO;
  },
  fake_ping: (c, m, cfg, aim) => {
    const from = c.pingSource(m);
    if (!from) return NO;
    const pos = aimAt(m, cfg, aim);
    const kind = c.rng.pick((cfg.kinds ?? ['here']) as PingKind[]);
    c.world.fakePing(from, kind, { x: pos.x, y: 0, z: pos.z });
    return { ok: true, pos };
  },
};

/** Cooldowns and announcements around the ability table. */
export class HuntController {
  private readyAt: Record<string, number> = {};
  readonly used: Array<{ t: number; id: string; ok: boolean }> = [];

  /** Seconds until the ability is ready (0 = ready). */
  cooldownLeft(id: string, now: number): number { return Math.max(0, (this.readyAt[id] ?? -Infinity) - now); }

  /** Returns the result and the event target when it ran; null when refused (unknown, not allowed, cooling down). */
  use(c: HuntCtx, m: MonsterBrain, id: string, aim: Vec3 | null, allowed: readonly string[]): { res: AbilityResult; cfg: AbilityConfig } | null {
    const cfg = abilityConfig(id);
    const fn = ABILITIES[id];
    if (!cfg || !fn || !allowed.includes(id)) return null;
    if (c.time < (this.readyAt[id] ?? -Infinity) - 1e-9) return null;
    const res = fn(c, m, cfg, aim);
    this.used.push({ t: c.time, id, ok: res.ok });
    if (res.ok) this.readyAt[id] = c.time + cfg.cooldownS;
    return { res, cfg };
  }

  /** Start a cooldown without running the ability (a grab through 'use' on a hide spot). */
  consume(id: string, now: number): boolean {
    const cfg = abilityConfig(id);
    if (!cfg || now < (this.readyAt[id] ?? -Infinity) - 1e-9) return false;
    this.readyAt[id] = now + cfg.cooldownS;
    return true;
  }
}

