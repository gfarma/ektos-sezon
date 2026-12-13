// Round objective: exit kind + shot kind chosen from src/config/objectives.json with the round seed.
// The text the players read is derived from the state + config keys (objectiveText), never duplicated in code.
// Every shot target offered must be achievable: room targets are reachable from both spawns (start door states) and
// have a point inside the room; positional targets (elevator, bell, anomaly) have a reachable filming point within
// range with line of sight; anomalies near the spawn are not offered (no free shot during the first seconds).
import type { LevelLayout } from '../level/layout';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type { Rng } from '../core/rng';
import type { EntityId, ExitKind, ItemKind, MonsterKind, ObjectiveState, PlayerId, ShotKind, Vec3 } from './types';
import { CAMCORDER, DIRECTOR, KIT, OBJECTIVES, TUNING } from './params';
import { dist2, sortedKeys, withY } from './geom';
import { losSlack } from './camview';

export type ShotTargetKind = 'monster' | 'room' | 'elevator' | 'bell' | 'anomaly' | 'zone';
export interface ShotTarget { kind: ShotTargetKind; id: string | null; pos: Vec3 | null; room: string | null; zone: string | null; label: string | null }
/** What the target finders may look at: the layout with the nav/collision in their START door states. */
export interface FinderCtx { layout: LevelLayout; nav: INavGrid; collision: ICollisionWorld }

interface ExitCfg { weight: number; itemKind: string; required: number; spare: number; panelKind: string; textKey: string }
interface ShotCfg { weight: number; target: string; params: Record<string, number[]>; textKey: string; perMonster: boolean; roomVariant?: boolean }

export const EXIT_CFG = OBJECTIVES.exits as unknown as Record<string, ExitCfg>;
export const SHOT_CFG = OBJECTIVES.shots as unknown as Record<string, ShotCfg>;

export interface ObjectiveRuntime {
  state: ObjectiveState;
  realItems: EntityId[]; // spawned items of the exit kind (the rest of the candidates are hidden as used)
  target: ShotTarget;
  holdS: number; // seconds of footage needed
  distM: number | null; // max distance (monster_close / anomaly)
  hold: Record<PlayerId, number>;
  activeUntil: number; // elevator/bell: time until which the target is "moving/ringing" (set by the director)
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
      if (!losSlack(collision, withY(p, TUNING.player.eyeStand), target, CAMCORDER.losSlackM)) continue;
      cands.push({ p, d });
    }
  }
  cands.sort((a, b) => a.d - b.d || a.p.x - b.p.x || a.p.z - b.p.z);
  for (const c of cands.slice(0, E.filmPathTries)) if (reachable(ctx, c.p, false)) return c.p;
  return null;
}

const positional = (ctx: FinderCtx, t: ShotTarget): boolean => !!t.pos && filmPoint(ctx, t.pos, filmRange(t.kind)) !== null;

/** Target finders, one per objectives.json shot 'target'. A table, not an if-chain. */
const FINDERS: Record<string, (ctx: FinderCtx) => ShotTarget[]> = {
  monster: () => [{ kind: 'monster', id: null, pos: null, room: null, zone: null, label: null }],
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
    const start = spawnRoom(ctx);
    return ctx.layout.rooms.filter((r) => r.id !== start && r.zone !== 'corridor').map((r) => ({ kind: 'zone' as const, id: r.id, pos: roomCentre(ctx.layout, r.id), room: r.id, zone: r.zone, label: r.number ?? null }));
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
  const out = f ? f(ctx).filter((t) => t.kind === 'monster' || t.pos !== null) : [];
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

export function chooseObjective(ctx: FinderCtx, rng: Rng): ObjectiveRuntime {
  const { layout } = ctx;
  // Exit: kinds whose panel the layout has and whose items it offers.
  const exitKinds = sortedKeys(EXIT_CFG);
  const eligible = exitKinds.filter((k) => EXIT_CFG[k].weight > 0 && EXIT_CFG[k].panelKind === layout.panel.kind
    && layout.items.some((i) => i.kind === EXIT_CFG[k].itemKind));
  const exitKind = (eligible.length ? rng.weighted(eligible, (k) => EXIT_CFG[k].weight)
    : exitKinds.find((k) => EXIT_CFG[k].panelKind === layout.panel.kind) ?? exitKinds[0]) as ExitKind;
  const ex = EXIT_CFG[exitKind];
  const candidates = layout.items.filter((i) => i.kind === ex.itemKind).map((i) => i.id).sort();
  rng.shuffle(candidates);
  const realItems = candidates.slice(0, ex.required + ex.spare).sort();
  const required = Math.min(ex.required, realItems.length);

  // Shot: kinds with weight > 0 and at least one achievable target in this layout.
  const shotKinds = sortedKeys(SHOT_CFG);
  const options: Array<{ kind: string; targets: ShotTarget[] }> = [];
  for (const k of shotKinds) {
    const c = SHOT_CFG[k];
    if (!FINDERS[c.target] || c.weight <= 0) continue;
    const targets = findShotTargets(c.target, ctx);
    if (targets.length) options.push({ kind: k, targets });
  }
  const pick = options.length ? rng.weighted(options, (o) => SHOT_CFG[o.kind].weight) : { kind: 'monster_close', targets: FINDERS.monster(ctx) };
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

  const state: ObjectiveState = {
    exit: {
      kind: exitKind, itemKind: ex.itemKind as ItemKind, required, inserted: 0,
      targetId: layout.panel.id, open: required === 0,
    },
    shot: { kind: shotKind, params, progress: 0, done: false, by: null },
  };
  return { state, realItems, target, holdS: seconds, distM, hold: {}, activeUntil: -Infinity };
}

/** Display form of a param: whole numbers as they are, fractions with the text decimal separator ("3,5"). */
function displayParam(v: string | number): string | number {
  if (typeof v !== 'number' || Number.isInteger(v)) return v;
  return String(Math.round(v * 10) / 10).replace('.', OBJECTIVES.text.decimalSeparator);
}

/** String keys + params for the HUD. Keys live in src/config/strings/objectives.el.json. */
export function objectiveText(s: ObjectiveState, monster: MonsterKind): { exit: { key: string; params: Record<string, string | number> }; shot: { key: string; params: Record<string, string | number> } } {
  const ex = EXIT_CFG[s.exit.kind];
  const exitKey = s.exit.open ? 'obj.exit.open' : ex.textKey;
  const sc = SHOT_CFG[s.shot.kind];
  let shotKey = sc.textKey;
  if (sc.perMonster) shotKey += `.${monster}`;
  if (sc.roomVariant && s.shot.params.room !== undefined) shotKey += '.room';
  if (s.shot.done) shotKey = 'obj.shot.done';
  const params: Record<string, string | number> = {};
  for (const k of Object.keys(s.shot.params).sort()) params[k] = displayParam(s.shot.params[k]);
  return {
    exit: { key: exitKey, params: { required: s.exit.required, inserted: s.exit.inserted } },
    shot: { key: shotKey, params },
  };
}

/** Distance helper used by the director to find who can film the target. */
export function nearestTo(pos: Vec3, points: Vec3[]): number {
  let best = Infinity;
  for (const p of points) best = Math.min(best, dist2(pos, p));
  return best;
}
