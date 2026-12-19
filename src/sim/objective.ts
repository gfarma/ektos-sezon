// Round objective: exit kind + shot kind chosen from src/config/objectives.json with the round seed.
// The text the players read is derived from the state + config keys (objectiveText), never duplicated in code.
// Every shot target offered must be achievable: room targets are reachable from both spawns (start door states) and
// have a point inside the room; positional targets (elevator, bell, anomaly) have a reachable filming point within
// range with line of sight; anomalies near the spawn are not offered (no free shot during the first seconds).
import type { LevelLayout } from '../level/layout';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type { Rng } from '../core/rng';
import type { EntityId, ExitKind, FloorId, ItemKind, MonsterKind, ObjectiveState, PlayerId, ShotKind, Vec3 } from './types';
import { CAMCORDER, DIRECTOR, KIT, OBJECTIVES, RULES, TUNING, monsterConfig } from './params';
import { dist2, sortedKeys, withY } from './geom';
import { losSlack } from './camview';

/** 'none': the round asks for no shot (a floor pool with no shot kinds: the finale, DECISIONS 16). */
export type ShotTargetKind = 'monster' | 'monster_moving' | 'room' | 'elevator' | 'bell' | 'anomaly' | 'zone' | 'none';
export interface ShotTarget { kind: ShotTargetKind; id: string | null; pos: Vec3 | null; room: string | null; zone: string | null; label: string | null }
/** What the target finders may look at: the layout with the nav/collision in their START door states. The round's
 *  floor and monster pick the pool (objectives.json floors) and the shots the monster allows (monsterFilter). */
export interface FinderCtx { layout: LevelLayout; nav: INavGrid; collision: ICollisionWorld; floor?: FloorId; monster?: MonsterKind }

export interface ExitItemCfg { kind: string; count: number; spare: number }
export interface ExitCfg {
  weight: number; items: ExitItemCfg[]; panelKind: string; textKey: string;
  /** The exit's target is a prop of this kind (the finale's reception bell), not layout.panel. */
  targetProp?: string;
  /** Completing this exit ends the round (outcome finale_complete). */
  finale?: boolean;
  /** Once one of its items is picked up the monster hunts relentlessly. */
  relentlessAfterPickup?: boolean;
  /** ... that many seconds after the pickup (a head start; the monster is awake and hunting normally meanwhile). */
  relentlessDelayS?: number;
  /** HUD text once this exit is done (default obj.exit.open: 'the exit is open, get out'). */
  openTextKey?: string;
}
export interface ShotCfg {
  weight: number; target: string; params: Record<string, number[]>; textKey: string; perMonster: boolean; roomVariant?: boolean;
  /** The round's monster must match: brain names and/or visibleTo values (monsters.json). */
  monsterFilter?: { brain?: string[]; visibleTo?: string[] };
  /** Zone shots: only rooms of these zones; zoneVariant: the text key gets '.<zone>'. */
  zones?: string[]; zoneVariant?: boolean;
}
interface FloorPool { exits: Record<string, number>; shots: Record<string, number>; rooms?: Record<string, string[]> }

export const EXIT_CFG = OBJECTIVES.exits as unknown as Record<string, ExitCfg>;
export const SHOT_CFG = OBJECTIVES.shots as unknown as Record<string, ShotCfg>;
export const FLOOR_POOLS = OBJECTIVES.floors as unknown as Partial<Record<FloorId, FloorPool>>;

export interface ObjectiveRuntime {
  state: ObjectiveState;
  realItems: EntityId[]; // spawned items of the exit kinds (the rest of the candidates are hidden as used)
  /** What the exit target takes: item kind -> how many (the sum is state.exit.required). */
  needs: Record<string, number>;
  /** Delivered so far, per item kind. */
  delivered: Record<string, number>;
  finale: boolean;
  relentlessAfterPickup: boolean;
  relentlessDelayS: number;
  target: ShotTarget;
  holdS: number; // seconds of footage needed
  distM: number | null; // max distance (monster_close / anomaly)
  hold: Record<PlayerId, number>;
  activeUntil: number; // elevator/bell: time until which the target is "moving/ringing" (set by the director)
}

/**
 * A round without a shot (its floor pool lists no shot kind with a weight above 0: the finale, DECISIONS 16) carries
 * this marker in ObjectiveState.shot.params; shot.kind is then only a placeholder (types.ts ShotKind has no 'none').
 * Read it through hasShot(), never through the kind. The HUD drops the shot line, no shot points are paid, escaping
 * counts in full.
 */
export const NO_SHOT_PARAM = 'none';
/** The kind written into a shotless round's state (a placeholder; see NO_SHOT_PARAM). */
const NO_SHOT_KIND: ShotKind = 'monster_close';

/** Does this round ask for a shot at all? false for a floor whose pool has no shot kinds (the finale). */
export function hasShot(s: Pick<ObjectiveState, 'shot'>): boolean {
  return s.shot.params[NO_SHOT_PARAM] === undefined;
}

/** A floor whose objectives.json pool lists no shot kind (weights all 0 or none): its rounds ask for no shot. */
export function floorHasShot(floor: FloorId | undefined): boolean {
  const pool = floor ? FLOOR_POOLS[floor] : undefined;
  if (!pool) return true;
  return Object.keys(pool.shots).some((k) => pool.shots[k] > 0);
}

/** Does the round's monster allow this shot (objectives.json shots.<k>.monsterFilter)? */
export function shotAllowedFor(k: string, monster: MonsterKind | undefined): boolean {
  const f = SHOT_CFG[k]?.monsterFilter;
  if (!f || !monster) return true;
  const m = monsterConfig(monster);
  if (f.brain && !f.brain.includes(m.brain)) return false;
  if (f.visibleTo && !f.visibleTo.includes(m.visibleTo)) return false;
  return true;
}

/** Exit target entity: a prop of targetProp kind, else the layout's panel. null when the layout lacks it. */
export function exitTargetOf(layout: LevelLayout, k: string): { id: EntityId; pos: Vec3 } | null {
  const c = EXIT_CFG[k];
  if (!c) return null;
  if (c.targetProp) {
    const st = layout.shotTargets.find((s) => s.kind === c.targetProp);
    const prop = (st && layout.props.find((q) => q.id === st.id)) ?? layout.props.find((q) => q.kind === c.targetProp);
    return prop ? { id: prop.id, pos: prop.pos } : null;
  }
  return layout.panel.kind === c.panelKind ? { id: layout.panel.id, pos: layout.panel.pos } : null;
}

/** Can this layout run the exit kind: its target exists and every listed item kind has at least 'count' spawns. */
export function exitEligible(layout: LevelLayout, k: string): boolean {
  const c = EXIT_CFG[k];
  if (!c || !exitTargetOf(layout, k)) return false;
  return c.items.every((it) => layout.items.filter((i) => i.kind === it.kind).length >= it.count);
}

const E = OBJECTIVES.shotEval;
const MIN_Y = E.targetMinY;
const cellCentre = (cx: number, cz: number): Vec3 => ({ x: (cx + 0.5) * KIT.cell, y: 0, z: (cz + 0.5) * KIT.cell });

function roomCentre(layout: LevelLayout, roomId: string): Vec3 | null {
  const r = layout.rooms.find((q) => q.id === roomId);
  if (!r || !r.cells.length) return null;
  let x = 0, z = 0;
  for (const [cx, cz] of r.cells) { const c = cellCentre(cx, cz); x += c.x; z += c.z; }
  return { x: x / r.cells.length, y: 0, z: z / r.cells.length };
}

/** A walkable point INSIDE the room, as close to its centre as the furniture allows (null if none). */
function roomPoint(ctx: FinderCtx, roomId: string): Vec3 | null {
  const r = ctx.layout.rooms.find((q) => q.id === roomId);
  const c = roomCentre(ctx.layout, roomId);
  if (!r || !c) return null;
  const cells = r.cells.map(([cx, cz]) => cellCentre(cx, cz)).sort((a, b) => dist2(a, c) - dist2(b, c) || a.x - b.x || a.z - b.z);
  for (const q of [c, ...cells]) {
    const p = ctx.nav.nearestWalkable(q);
    if (ctx.nav.isWalkable(p) && ctx.nav.zoneAt(p)?.room === roomId) return p;
  }
  return null;
}

function spawnRoom(ctx: FinderCtx): string | null {
  const p = ctx.layout.spawn.players[0];
  return p ? ctx.nav.zoneAt(p)?.room ?? null : null;
}

/** Walkable path from the players' spawn (and, if asked, the monster's) with the start door states. */
function reachable(ctx: FinderCtx, pos: Vec3, alsoMonster: boolean): boolean {
  const sp = ctx.layout.spawn.players[0];
  if (sp && !ctx.nav.findPath(sp, pos)) return false;
  return !alsoMonster || !!ctx.nav.findPath(ctx.layout.spawn.monster, pos);
}

/** Filming range for a positional target kind: what the shot condition and the director trigger accept. */
function filmRange(kind: ShotTargetKind): number {
  if (kind === 'anomaly') {
    let r = E.targetRangeM;
    for (const k of sortedKeys(SHOT_CFG)) if (SHOT_CFG[k].target === 'anomaly' && SHOT_CFG[k].params.dist) r = Math.min(r, SHOT_CFG[k].params.dist[0]);
    return r;
  }
  return Math.min(E.targetRangeM, DIRECTOR.shotTriggers.filmNearM);
}

/** A reachable walkable point within the filming range with line of sight (eye height) to the target, or null. */
export function filmPoint(ctx: FinderCtx, target: Vec3, range: number): Vec3 | null {
  const { nav, collision } = ctx;
  const step = E.filmSampleM;
  const cands: Array<{ p: Vec3; d: number }> = [];
  for (let dx = -range; dx <= range + 1e-9; dx += step) {
    for (let dz = -range; dz <= range + 1e-9; dz += step) {
      const d = Math.hypot(dx, dz);
      if (d > range || d < E.filmMinM) continue;
      const p = { x: target.x + dx, y: 0, z: target.z + dz };
      if (!nav.isWalkable(p)) continue;
      if (!losSlack(collision, withY(p, TUNING.player.eyeStand), target, CAMCORDER.losSlackM, true)) continue;
      cands.push({ p, d });
    }
  }
  cands.sort((a, b) => a.d - b.d || a.p.x - b.p.x || a.p.z - b.p.z);
  return firstReachable(ctx, cands);
}

/**
 * The nearest candidate the players can walk to from the spawn (start door states). At most filmPathTries route
 * searches, and at most filmRoomFailCap failures per room: a wall-mounted target is "seen" (within the line-of-sight
 * slack) from the far side of its wall too, and a locked room behind it must not use up every try.
 */
function firstReachable(ctx: FinderCtx, cands: ReadonlyArray<{ p: Vec3; d: number }>): Vec3 | null {
  const fails = new Map<string, number>();
  let tries = 0;
  for (const c of cands) {
    if (tries >= E.filmPathTries) break;
    const room = ctx.nav.zoneAt(c.p)?.room ?? '';
    if ((fails.get(room) ?? 0) >= E.filmRoomFailCap) continue;
    tries++;
    if (reachable(ctx, c.p, false)) return c.p;
    fails.set(room, (fails.get(room) ?? 0) + 1);
  }
  return null;
}

const positional = (ctx: FinderCtx, t: ShotTarget): boolean => !!t.pos && filmPoint(ctx, t.pos, filmRange(t.kind)) !== null;

/** Target finders, one per objectives.json shot 'target'. A table, not an if-chain. */
const FINDERS: Record<string, (ctx: FinderCtx) => ShotTarget[]> = {
  monster: () => [{ kind: 'monster', id: null, pos: null, room: null, zone: null, label: null }],
  monster_moving: () => [{ kind: 'monster_moving', id: null, pos: null, room: null, zone: null, label: null }],
  room: (ctx) => {
    const start = spawnRoom(ctx);
    const out: ShotTarget[] = [];
    for (const r of ctx.layout.rooms) {
      if (!r.number || r.id === start) continue;
      const pos = roomPoint(ctx, r.id);
      if (pos && reachable(ctx, pos, true)) out.push({ kind: 'room', id: r.id, pos, room: r.id, zone: r.zone, label: r.number ?? null });
    }
    return out;
  },
  elevator: (ctx) => {
    const { layout, nav } = ctx;
    const st = layout.shotTargets.filter((s) => s.kind === 'elevator');
    let out: ShotTarget[];
    if (st.length) out = st.map((s) => ({ kind: 'elevator' as const, id: s.id, pos: { ...s.pos, y: Math.max(s.pos.y, MIN_Y.elevator) }, room: s.room, zone: nav.zoneAt(s.pos)?.zone ?? null, label: null }));
    else {
      const doors = layout.doors.filter((d) => d.kind === 'elevator');
      if (doors.length) out = doors.map((d) => ({ kind: 'elevator' as const, id: d.id, pos: { ...d.pos, y: MIN_Y.elevator }, room: nav.zoneAt(d.pos)?.room ?? null, zone: nav.zoneAt(d.pos)?.zone ?? null, label: null }));
      else {
        out = [];
        for (const c of layout.cells) {
          c.edges.forEach((e, side) => {
            if (e !== 'elevator') return;
            const base = cellCentre(c.cx, c.cz);
            const h = KIT.cell / 2;
            const off = [[0, -h], [h, 0], [0, h], [-h, 0]][side];
            out.push({ kind: 'elevator', id: `elevator:${c.cx},${c.cz},${side}`, pos: { x: base.x + off[0], y: MIN_Y.elevator, z: base.z + off[1] }, room: c.room, zone: c.zone, label: null });
          });
        }
      }
    }
    return out.filter((t) => positional(ctx, t));
  },
  bell: (ctx) => {
    const { layout } = ctx;
    const st = layout.shotTargets.filter((s) => s.kind === 'bell');
    const out: ShotTarget[] = st.length
      ? st.map((s) => ({ kind: 'bell' as const, id: s.id, pos: s.pos, room: s.room, zone: null, label: null }))
      : layout.props.filter((p) => p.kind === 'bell').map((p) => ({ kind: 'bell' as const, id: p.id, pos: { ...p.pos, y: Math.max(p.pos.y, MIN_Y.bell) }, room: p.room, zone: null, label: null }));
    return out.filter((t) => positional(ctx, t));
  },
  anomaly: (ctx) => {
    const { layout, nav } = ctx;
    const start = spawnRoom(ctx);
    const sp = layout.spawn.players[0];
    const out: ShotTarget[] = [];
    for (const a of layout.anomalies) {
      if (a.room === start) continue; // filmable from the spawn = a free shot
      if (sp && nav.pathDistance(sp, nav.nearestWalkable(a.pos)) < E.anomalyMinSpawnPathM) continue;
      const room = layout.rooms.find((r) => r.id === a.room);
      const t: ShotTarget = { kind: 'anomaly', id: a.id, pos: { ...a.pos, y: Math.max(a.pos.y, MIN_Y.anomaly) }, room: a.room, zone: room?.zone ?? null, label: room?.number ?? null };
      if (positional(ctx, t)) out.push(t);
    }
    return out;
  },
  zone: (ctx) => {
    // a walkable point inside the room, reachable from the spawn (a pool hall's centre is the basin: nobody stands there)
    const start = spawnRoom(ctx);
    const out: ShotTarget[] = [];
    for (const r of ctx.layout.rooms) {
      if (r.id === start || r.zone === 'corridor') continue;
      const pos = roomPoint(ctx, r.id);
      if (pos && reachable(ctx, pos, false)) out.push({ kind: 'zone', id: r.id, pos, room: r.id, zone: r.zone, label: r.number ?? null });
    }
    return out;
  },
};

// Targets depend only on the layout and the START door states, so they are computed once per layout (the director
// asks for bell/elevator targets at its tick rate).
const cache = new WeakMap<LevelLayout, Map<string, ShotTarget[]>>();

/** All targets of one finder kind in this layout (also used by the director for bell/elevator scares). */
export function findShotTargets(kind: string, ctx: FinderCtx): ShotTarget[] {
  let m = cache.get(ctx.layout);
  if (!m) { m = new Map(); cache.set(ctx.layout, m); }
  const hit = m.get(kind);
  if (hit) return hit;
  const f = FINDERS[kind];
  const out = f ? f(ctx).filter((t) => t.kind === 'monster' || t.kind === 'monster_moving' || t.pos !== null) : [];
  m.set(kind, out);
  return out;
}

/** Roll a [min,max] param, rounded to its step (objectives.json shotEval.paramStep; whole metres read naturally). */
function roll(rng: Rng, name: string, r: number[] | undefined): number | null {
  if (!r || r.length < 2) return null;
  const step = (E.paramStep as Record<string, number>)[name] ?? E.paramStep.default;
  const v = rng.float(r[0], r[1]);
  return Math.round(v / step) * step;
}

/**
 * Where a player can stand to pick up an item: a walkable point within interact range (XZ), with line of sight from
 * eye height to just above the item (rules.itemLosLiftM, items lie on furniture) and reachable from the spawn with the
 * start door states. The nearest walkable cell is not enough: it can be across the wall from the item. Cached.
 */
export function interactPoint(ctx: FinderCtx, pos: Vec3): Vec3 | null {
  let m = ipCache.get(ctx.layout);
  if (!m) { m = new Map(); ipCache.set(ctx.layout, m); }
  const key = `${pos.x.toFixed(3)},${pos.y.toFixed(3)},${pos.z.toFixed(3)}`;
  if (m.has(key)) return m.get(key)!;
  // the coarse grid first; an item wedged between furniture (a nightstand behind the bed) may have its only standable
  // points between the coarse samples: then the fine grid (shotEval.interactFineSampleM)
  const out = interactSearch(ctx, pos, E.filmSampleM) ?? interactSearch(ctx, pos, E.interactFineSampleM);
  m.set(key, out);
  return out;
}

function interactSearch(ctx: FinderCtx, pos: Vec3, step: number): Vec3 | null {
  const R = TUNING.player.interactRange;
  const target = withY(pos, Math.max(pos.y + RULES.itemLosLiftM, RULES.interactTargetMinY));
  const cands: Array<{ p: Vec3; d: number }> = [];
  for (let dx = -R; dx <= R + 1e-9; dx += step) {
    for (let dz = -R; dz <= R + 1e-9; dz += step) {
      const d = Math.hypot(dx, dz);
      if (d > R) continue;
      const p = { x: pos.x + dx, y: 0, z: pos.z + dz };
      if (!ctx.nav.isWalkable(p)) continue;
      if (!losSlack(ctx.collision, withY(p, TUNING.player.eyeStand), target, RULES.interactLosSlackM)) continue;
      cands.push({ p, d });
    }
  }
  cands.sort((a, b) => a.d - b.d || a.p.x - b.p.x || a.p.z - b.p.z);
  return firstReachable(ctx, cands);
}
const ipCache = new WeakMap<LevelLayout, Map<string, Vec3 | null>>();

/** An item spawn the players can reach and pick up (interactPoint exists). */
function itemReachable(ctx: FinderCtx, id: EntityId): boolean {
  const it = ctx.layout.items.find((i) => i.id === id);
  return !!it && interactPoint(ctx, it.pos) !== null;
}

/** Weight of a kind in the round's floor pool (objectives.json floors.<floor>), else its base weight. */
function poolWeight(kind: 'exits' | 'shots', k: string, floor: FloorId | undefined): number {
  const pool = floor ? FLOOR_POOLS[floor] : undefined;
  if (pool) return pool[kind][k] ?? 0;
  return kind === 'exits' ? EXIT_CFG[k]?.weight ?? 0 : SHOT_CFG[k]?.weight ?? 0;
}

export function chooseObjective(ctx: FinderCtx, rng: Rng): ObjectiveRuntime {
  const { layout } = ctx;
  // Exit: kinds of the floor's pool the layout can run (target + items), by pool weight.
  const exitKinds = sortedKeys(EXIT_CFG);
  const eligible = exitKinds.filter((k) => poolWeight('exits', k, ctx.floor) > 0 && exitEligible(layout, k));
  const fallback = exitKinds.filter((k) => EXIT_CFG[k].weight > 0 && exitEligible(layout, k));
  const exitKind = (eligible.length ? rng.weighted(eligible, (k) => poolWeight('exits', k, ctx.floor))
    : fallback.length ? rng.weighted(fallback, (k) => EXIT_CFG[k].weight)
    : exitKinds.find((k) => exitTargetOf(layout, k) && !EXIT_CFG[k].targetProp) ?? exitKinds[0]) as ExitKind;
  const ex = EXIT_CFG[exitKind];
  const realItems: EntityId[] = [];
  const needs: Record<string, number> = {};
  for (const it of ex.items) {
    const candidates = layout.items.filter((i) => i.kind === it.kind).map((i) => i.id).sort();
    rng.shuffle(candidates);
    // items the players can walk to from the spawn come first (one behind a door locked at start is no objective)
    const ok = new Set(candidates.filter((id) => itemReachable(ctx, id)));
    const real = [...candidates.filter((id) => ok.has(id)), ...candidates.filter((id) => !ok.has(id))].slice(0, it.count + it.spare);
    realItems.push(...real);
    needs[it.kind] = Math.min(it.count, real.length);
  }
  realItems.sort();
  let required = 0;
  for (const k of Object.keys(needs).sort()) required += needs[k];
  const target0 = exitTargetOf(layout, exitKind) ?? { id: layout.panel.id, pos: layout.panel.pos };

  const delivered: Record<string, number> = {};
  for (const k of Object.keys(needs)) delivered[k] = 0;
  const exitState: ObjectiveState['exit'] = {
    kind: exitKind, itemKind: ex.items[0].kind as ItemKind, required, inserted: 0,
    targetId: target0.id, open: required === 0 && !ex.finale,
  };
  const base = { realItems, needs, delivered, finale: !!ex.finale, relentlessAfterPickup: !!ex.relentlessAfterPickup, relentlessDelayS: ex.relentlessDelayS ?? 0, hold: {}, activeUntil: -Infinity };

  // No shot on this floor (the finale): only the exit. Nothing is rolled, so the rng draws of every other floor stay as
  // they were.
  if (!floorHasShot(ctx.floor)) {
    return {
      ...base,
      state: { exit: exitState, shot: { kind: NO_SHOT_KIND, params: { [NO_SHOT_PARAM]: 1 }, progress: 0, done: false, by: null } },
      target: { kind: 'none', id: null, pos: null, room: null, zone: null, label: null }, holdS: Infinity, distM: null,
    };
  }

  // Shot: kinds of the floor's pool the monster allows, with at least one achievable target in this layout.
  const shotKinds = sortedKeys(SHOT_CFG);
  const pool = ctx.floor ? FLOOR_POOLS[ctx.floor] : undefined;
  const options: Array<{ kind: string; targets: ShotTarget[] }> = [];
  for (const k of shotKinds) {
    const c = SHOT_CFG[k];
    if (!FINDERS[c.target] || poolWeight('shots', k, ctx.floor) <= 0 || !shotAllowedFor(k, ctx.monster)) continue;
    let targets = findShotTargets(c.target, ctx);
    if (c.zones) targets = targets.filter((t) => t.zone !== null && c.zones!.includes(t.zone));
    const prefer = pool?.rooms?.[k];
    if (prefer) { const pref = targets.filter((t) => t.label !== null && prefer.includes(t.label)); if (pref.length) targets = pref; }
    if (targets.length) options.push({ kind: k, targets });
  }
  const pick = options.length ? rng.weighted(options, (o) => poolWeight('shots', o.kind, ctx.floor)) : { kind: 'monster_close', targets: FINDERS.monster(ctx) };
  const shotKind = pick.kind as ShotKind;
  const sc = SHOT_CFG[shotKind];
  const target = rng.pick(pick.targets);
  const seconds = roll(rng, 'seconds', sc.params.seconds) ?? E.defaultSeconds;
  const distM = roll(rng, 'dist', sc.params.dist);
  const params: Record<string, string | number> = { seconds };
  if (distM !== null) params.dist = distM;
  if (target.label) params.room = target.label;
  if (target.id) params.target = target.id;
  if (target.zone) params.zone = target.zone;

  const state: ObjectiveState = { exit: exitState, shot: { kind: shotKind, params, progress: 0, done: false, by: null } };
  return { ...base, state, target, holdS: seconds, distM };
}

/** Display form of a param: whole numbers as they are, fractions with the text decimal separator ("3,5"). */
function displayParam(v: string | number): string | number {
  if (typeof v !== 'number' || Number.isInteger(v)) return v;
  return String(Math.round(v * 10) / 10).replace('.', OBJECTIVES.text.decimalSeparator);
}

/** How many of the exit's items are FOUND: put in, or carried by a survivor now (wave 3 playtest: the 'find' line counted only
 *  what was put in). carried = item kinds the survivors carry (PlayerSnap.carrying of every survivor, concatenated);
 *  each kind counts up to what the exit takes of it (a spare fuel can is not a second item). Capped at required.
 *  insertedByKind (the Sim's ObjectiveRuntime.delivered; insertedByKind() below): exact per kind. Without it (the
 *  client: ObjectiveState has only the total, contract request) an exit of one kind is still exact; an exit of two kinds
 *  counts a kind put in AND carried again (a spare) twice. */
export function foundCount(s: ObjectiveState, carried: readonly ItemKind[] = [], inserted?: Readonly<Partial<Record<ItemKind, number>>>): number {
  const ex = EXIT_CFG[s.exit.kind];
  const has = (k: string) => carried.filter((c) => c === k).length;
  const ins = inserted as Readonly<Record<string, number | undefined>> | undefined;
  if (ins) {
    let f = 0;
    for (const it of ex?.items ?? []) f += Math.min(it.count, (ins[it.kind] ?? 0) + has(it.kind));
    return Math.min(s.exit.required, f);
  }
  let n = s.exit.inserted;
  for (const it of ex?.items ?? []) n += Math.min(it.count, has(it.kind));
  return Math.min(s.exit.required, n);
}

/** The items put into the exit's target so far, per kind (from the Sim's objective runtime). */
export function insertedByKind(o: Pick<ObjectiveRuntime, 'delivered'>): Partial<Record<ItemKind, number>> {
  const out: Partial<Record<ItemKind, number>> = {};
  for (const k of Object.keys(o.delivered).sort()) out[k as ItemKind] = o.delivered[k];
  return out;
}

/** String keys + params for the HUD. Keys live in src/config/strings/objectives.el.json. A round without a shot
 *  (hasShot false) gets shot.key NO_SHOT_TEXT_KEY and shot.none = true: the HUD leaves that line out. The exit line's
 *  params: required, inserted, found (foundCount with the item kinds the survivors carry, and the per-kind inserted counts
 *  when known; none given = inserted). */
export function objectiveText(s: ObjectiveState, monster: MonsterKind, carried: readonly ItemKind[] = [], inserted?: Readonly<Partial<Record<ItemKind, number>>>): { exit: { key: string; params: Record<string, string | number> }; shot: { key: string; params: Record<string, string | number>; none?: true } } {
  const ex = EXIT_CFG[s.exit.kind];
  // a finale exit is done when its items are in (its exit door never opens: the round ends there)
  const done = s.exit.open || (!!ex.finale && s.exit.required > 0 && s.exit.inserted >= s.exit.required);
  const exitKey = done ? ex.openTextKey ?? 'obj.exit.open' : ex.textKey;
  const exitText = { key: exitKey, params: { required: s.exit.required, inserted: s.exit.inserted, found: foundCount(s, carried, inserted) } };
  if (!hasShot(s)) return { exit: exitText, shot: { key: NO_SHOT_TEXT_KEY, params: {}, none: true } };
  const sc = SHOT_CFG[s.shot.kind];
  let shotKey = sc.textKey;
  if (sc.perMonster) shotKey += `.${monster}`;
  if (sc.roomVariant && s.shot.params.room !== undefined) shotKey += '.room';
  if (sc.zoneVariant && typeof s.shot.params.zone === 'string') shotKey += `.${s.shot.params.zone}`;
  if (s.shot.done) shotKey = 'obj.shot.done';
  const params: Record<string, string | number> = {};
  for (const k of Object.keys(s.shot.params).sort()) params[k] = displayParam(s.shot.params[k]);
  return { exit: exitText, shot: { key: shotKey, params } };
}
/** The label of the exit's target (the panel, the card reader, the generator) for the client's prompt: what it still
 *  takes, and a new label once the exit is open (the generator: 'running'). Key obj.panel.<panelKind>[.done] in
 *  objectives.el.json; null when the target is not a panel (the finale's bell). */
export function panelText(s: ObjectiveState): { key: string; params: Record<string, string | number> } | null {
  const ex = EXIT_CFG[s.exit.kind];
  if (!ex || ex.targetProp) return null;
  return { key: `${PANEL_TEXT_PREFIX}${ex.panelKind}${s.exit.open ? '.done' : ''}`, params: { required: s.exit.required, inserted: s.exit.inserted } };
}
export const PANEL_TEXT_PREFIX = 'obj.panel.';

/** objectives.el.json key of a shotless round's (hidden) shot line. */
export const NO_SHOT_TEXT_KEY = 'obj.shot.none';

/** Distance helper used by the director to find who can film the target. */
export function nearestTo(pos: Vec3, points: Vec3[]): number {
  let best = Infinity;
  for (const p of points) best = Math.min(best, dist2(pos, p));
  return best;
}
