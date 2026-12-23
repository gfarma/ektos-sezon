// Brain registry: monsters.json 'brain' name -> class (+ how its bodies spawn). A new monster behaviour is a new class
// in this table, never an if-chain on the monster kind.
//   hunter: the Clerk (and the Lady at the Pool, visibleTo 'camcorder': same brain, wet prints from behaviour)
//   statue: the Mannequins (several bodies, move only when unobserved)
//   mimic:  the Guest in 214 (wears a survivor's look, walks with the group, fake pings, hunts the lonely)
import type { LevelLayout } from '../../level/layout';
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type { Rng } from '../../core/rng';
import type { MonsterKind, Vec3 } from '../types';
import { DIRECTOR, STATUE, TUNING, monsterConfig, monsterKinds } from '../params';
import { dist2, withY } from '../geom';
import { findLurk } from './lurk';
import { HunterBrain, type BrainInit } from './hunter';
import { StatueBrain } from './statue';
import { MimicBrain } from './mimic';
import { bodyPoints } from './observe';
import type { MonsterBrain } from './world';

export { StatueBrain, MimicBrain };

export type BrainCtor = new (init: BrainInit) => MonsterBrain;

export const BRAINS: Readonly<Record<string, BrainCtor>> = {
  hunter: HunterBrain,
  statue: StatueBrain,
  mimic: MimicBrain,
};

export interface SpawnCtx { layout: LevelLayout; nav: INavGrid; collision: ICollisionWorld; rng: Rng; kind: MonsterKind; count: number; first?: Vec3 }
export type SpawnFn = (c: SpawnCtx) => Vec3[];

/** One body at the layout's monster spawn, the others close to it (director.json ai.spawnSpreadM). */
const spawnAtMonster: SpawnFn = (c) => {
  const out: Vec3[] = [];
  for (let i = 0; i < c.count; i++) {
    let pos = c.first ?? c.layout.spawn.monster;
    if (i > 0) pos = c.nav.randomPoint(c.rng, (p) => dist2(p, c.layout.spawn.monster) <= DIRECTOR.ai.spawnSpreadM);
    out.push(c.nav.nearestWalkable(pos));
  }
  return out;
};

/** The level's spread spawn points for several bodies (layout.shotTargets kind 'monster_spawn', farthest-point order:
 *  the farthest walk from the players first), snapped to the walkable grid. */
export function levelSpawnPoints(layout: LevelLayout, nav: INavGrid): Vec3[] {
  return layout.shotTargets.filter((s) => s.kind === MONSTER_SPAWN_KIND).map((s) => nav.nearestWalkable(s.pos));
}
const MONSTER_SPAWN_KIND = 'monster_spawn';

/**
 * Statue bodies: distinct places across the floor. Candidates are the level's spread spawn points (layout.shotTargets
 * 'monster_spawn', far from the players), then the patrol nodes (shuffled with the seed), then random walkable points;
 * each must be out of line of sight of every player spawn (at eye height), at least spawnMinPathM walking from the
 * spawn, and spawnSpacingM from the other bodies. The constraints relax (director.json statue.spawnRelax, in order)
 * only when a floor cannot hold that many bodies.
 */
const spawnSpread: SpawnFn = (c) => {
  const h = monsterConfig(c.kind).height;
  const eyes = c.layout.spawn.players.map((p) => withY(p, TUNING.player.eyeStand));
  const sp = c.layout.spawn.players[0] ?? c.layout.spawn.monster;
  // mannequins stand against walls and in corners, not in the middle of a room
  const patrol = c.layout.patrol.map((p) => { const n = c.nav.nearestWalkable(p); return findLurk(c.nav, c.collision, n) ?? n; });
  c.rng.shuffle(patrol);
  const nodes = [...levelSpawnPoints(c.layout, c.nav), ...patrol];
  const out: Vec3[] = c.first ? [c.nav.nearestWalkable(c.first)] : [];
  const unseen = (p: Vec3) => !bodyPoints(p, h).some((q) => eyes.some((e) => c.collision.lineOfSight(e, q)));
  const levels: Array<{ spacingM: number; pathM: number; sight: boolean }> = [
    { spacingM: STATUE.spawnSpacingM, pathM: STATUE.spawnMinPathM, sight: true },
    ...STATUE.spawnRelax,
  ];
  for (const L of levels) {
    const ok = (p: Vec3) => c.nav.isWalkable(p) && out.every((q) => dist2(q, p) >= L.spacingM)
      && (!L.sight || unseen(p)) && (L.pathM <= 0 || c.nav.pathDistance(sp, p) >= L.pathM);
    for (const p of nodes) { if (out.length >= c.count) break; if (ok(p)) out.push(p); }
    for (let k = 0; k < STATUE.spawnTries && out.length < c.count; k++) { const p = c.nav.randomPoint(c.rng); if (ok(p)) out.push(p); }
    if (out.length >= c.count) break;
  }
  while (out.length < c.count) out.push(c.nav.randomPoint(c.rng));
  return out.slice(0, c.count);
};

export const BRAIN_SPAWNS: Readonly<Record<string, SpawnFn>> = {
  hunter: spawnAtMonster,
  statue: spawnSpread,
  mimic: spawnAtMonster,
};

export function createBrain(kind: MonsterKind, init: BrainInit): MonsterBrain {
  const name = monsterConfig(kind).brain;
  const Ctor = BRAINS[name];
  if (!Ctor) throw new Error(`monsters.json ${kind}: brain '${name}' is not registered in sim/ai/brains.ts`);
  return new Ctor(init);
}

/** Spawn points for every body of a monster kind (monsters.json count, at least 1). */
export function spawnBodies(c: Omit<SpawnCtx, 'count'>): Vec3[] {
  const cfg = monsterConfig(c.kind);
  const fn = BRAIN_SPAWNS[cfg.brain] ?? spawnAtMonster;
  return fn({ ...c, count: Math.max(1, cfg.count) });
}

/** Config validation: every monster's brain is registered and can be constructed. Returns the list of problems. */
export function validateMonsterBrains(): string[] {
  const problems: string[] = [];
  for (const kind of monsterKinds()) {
    const name = monsterConfig(kind).brain;
    if (!BRAINS[name]) { problems.push(`${kind}: brain '${name}' not registered`); continue; }
    if (!BRAIN_SPAWNS[name]) problems.push(`${kind}: brain '${name}' has no spawn rule in BRAIN_SPAWNS`);
    try {
      new BRAINS[name]({ id: 'm1', kind, pos: { x: 0, y: 0, z: 0 }, yaw: 0, rng: { float: () => 0, chance: () => false, int: () => 0, pick: <T>(a: T[]) => a[0] } as never });
    } catch (e) { problems.push(`${kind}: ${(e as Error).message}`); }
  }
  return problems;
}
