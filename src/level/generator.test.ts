// Generator: determinism and the SPEC fairness acceptance over many seeds (LEVEL_SEEDS, default 500) on every floor
// (LEVEL_FLOORS, default all: lobby rooms basement pool penthouse finale). Every criterion prints min / mean / max
// with its sample count; a failing seed is listed with its numbers.
import { describe, expect, it } from 'vitest';
import { MONSTERS, TUNING } from '../core/config';
import type { FloorId, ItemKind, Vec3 } from '../sim/types';
import { CollisionWorld } from './collision';
import { fallbackLevel, generateLevel, lastGenStats } from './generator';
import type { SkeletonKind } from './catalog';
import type { LevelLayout, Side } from './layout';
import { NavGrid } from './navgrid';
import { CELL, DOOR_H, FLOORS, SIDES, SOLID_EDGES, WALL_T, architectureBoxes, cameraYaw, doorSlab, edgeKey, hideSpotWorld, isBasinZone, localBoxToWorld, localToWorld, propBoxes, propLocalBounds, resolveFloor, type SolidBox } from './catalog';

const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const SEEDS = Number(ENV.LEVEL_SEEDS ?? 500);
const ALL_FLOORS: FloorId[] = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const FLOOR_LIST = (ENV.LEVEL_FLOORS ? ENV.LEVEL_FLOORS.split(',') : ALL_FLOORS) as FloorId[];
const FLOOR = resolveFloor('lobby');
const P = FLOOR.def.params;
const DIRS: ReadonlyArray<readonly [number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];
/** The light a floor's fixtures give, at most this share of every fixture at its kind's full strength (lightStates). */
const MAX_LIGHT_SHARE = 0.17;

/** Objective item kinds and counts of a floor (params.fuses.kinds, default fuses). */
export function objectiveKindsOf(floor: FloorId): Array<{ item: ItemKind; count: number }> {
  const p = resolveFloor(floor).def.params;
  return p.fuses.kinds ?? [{ item: 'fuse', count: p.fuses.count }];
}

/** The start hall's door to the corridor (the room the spawn is in; the lobby's door:reception). */
export function startDoorOf(L: LevelLayout): LevelLayout['doors'][number] {
  const sp = L.spawn.players[0];
  const room = L.cells[Math.floor(sp.z / CELL) * L.w + Math.floor(sp.x / CELL)].room;
  return doorBetween(L, room, 'corridor')!;
}
/** The door between two rooms (first by id), or null. */
function doorBetween(L: LevelLayout, a: string, b: string): LevelLayout['doors'][number] | null {
  for (const d of [...L.doors].sort((p, q) => (p.id < q.id ? -1 : 1))) {
    const [dx, dz] = DIRS[d.side];
    const r1 = L.cells[d.cz * L.w + d.cx]?.room, r2 = L.cells[(d.cz + dz) * L.w + d.cx + dx]?.room;
    if ((r1 === a && r2 === b) || (r1 === b && r2 === a)) return d;
  }
  return null;
}
/** The door from the panel's room to the corridor (null when the panel hangs in the corridor). */
function panelDoorOf(L: LevelLayout): LevelLayout['doors'][number] | null {
  const st = { x: L.panel.pos.x + Math.sin(L.panel.yaw) * 0.6, z: L.panel.pos.z + Math.cos(L.panel.yaw) * 0.6 };
  const room = L.cells[Math.floor(st.z / CELL) * L.w + Math.floor(st.x / CELL)].room;
  return room === 'corridor' ? null : doorBetween(L, room, 'corridor');
}

/** Items that do not lie where a searching player looks: outside floors.json surfaceBand (every item kind). */
export function itemsOffSurface(L: LevelLayout): string[] {
  const [lo, hi] = FLOORS.surfaceBand;
  return L.items.filter((i) => !(i.pos.y >= lo - 1e-6 && i.pos.y <= hi + 1e-6)).map((i) => `${i.id}:${i.kind}@${i.pos.y}`);
}
/** Light states of a layout: fixtures that can die (not 'always' kinds), how many are alive / flicker, the emergency
 *  boxes alive, and zones with fewer alive than their minLit; light / full = the candela the alive fixtures give over
 *  what every fixture would give at its kind's full strength (the light the floor really gets: a weak old tube counts
 *  its share). */
export function lightStates(L: LevelLayout): { n: number; alive: number; flicker: number; em: number; emAlive: number; minLitShort: string[]; light: number; full: number } {
  const always = new Set(Object.values(FLOORS.fixtures).filter((f) => f.always).map((f) => f.light));
  const kindCd = new Map(Object.values(FLOORS.fixtures).map((f) => [f.light, f.intensity] as const));
  const out = { n: 0, alive: 0, flicker: 0, em: 0, emAlive: 0, minLitShort: [] as string[], light: 0, full: 0 };
  const zones = resolveFloor(L.floor).def.zones;
  const aliveByZone = new Map<string, number>(), nByZone = new Map<string, number>();
  for (const l of L.lights) {
    if (always.has(l.kind)) continue;
    if (l.kind === 'emergency') { out.em++; if (l.working) out.emAlive++; continue; }
    out.n++;
    out.full += kindCd.get(l.kind) ?? l.intensity;
    if (l.working) { out.alive++; out.light += l.intensity; if (l.flicker) out.flicker++; }
    const c = L.cells[Math.floor(l.pos.z / CELL) * L.w + Math.floor(l.pos.x / CELL)];
    const z = c?.zone ?? '';
    nByZone.set(z, (nByZone.get(z) ?? 0) + 1);
    if (l.working) aliveByZone.set(z, (aliveByZone.get(z) ?? 0) + 1);
  }
  for (const [z, n] of nByZone) {
    const min = Math.min(n, zones[z]?.lights?.minLit ?? 0);
    if ((aliveByZone.get(z) ?? 0) < min) out.minLitShort.push(z);
  }
  return out;
}

function summary(name: string, xs: number[], unit = ''): string {
  const fin = xs.filter((x) => Number.isFinite(x));
  if (!fin.length) return `${name}: NOT EXERCISED (0 finite of ${xs.length})`;
  const mean = fin.reduce((a, b) => a + b, 0) / fin.length;
  return `${name}: min ${Math.min(...fin).toFixed(2)}${unit} mean ${mean.toFixed(2)}${unit} max ${Math.max(...fin).toFixed(2)}${unit} (n=${fin.length}${fin.length < xs.length ? `, ${xs.length - fin.length} non-finite` : ''})`;
}

function pathLen(p: Vec3[] | null): number {
  if (!p) return Infinity;
  let d = 0;
  for (let i = 1; i < p.length; i++) d += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
  return d;
}

export interface Fairness {
  seed: number;
  unreachableCells: number;
  walkableCells: number;
  loopCells: number;
  maxDeadEnd: number;
  hideShort: string[];
  hideRoomShort: string[];
  minHidePerZone: number;
  minHidePerRoom: number;
  maxHideDistM: number;
  maxHide2DistM: number;
  guestRooms: number;
  fuseCount: number;
  fuseMinSpacingM: number;
  exitDistM: number;
  spawnPanelM: number;
  panelExitM: number;
  exitOutM: number;
  fusesReachable: boolean;
  ratioSpawnPanel: number;
  ratioPanelExit: number;
  requiredSkipped: string[];
  fuseRelaxed: number;
  attempts: number;
  /** guest room 214: present, its door not locked, a point in it reachable from the spawn (null = the floor has no 2xx) */
  room214: boolean | null;
  /** nav paths (spawn → every patrol node, objective item, hide exit) with a point or a straight piece over a pool basin cell */
  basinCrossings: number;
  basinPathsChecked: number;
  /** smallest distance (m) from a basin cell of the paths' inner pieces (every straight piece but the first and the last,
   *  which start at the caller's own points), Infinity without a basin */
  basinClearM: number;
  /** the same over every piece, end points included (a hide exit or an item stand can lie near the edge) */
  basinEndClearM: number;
  /** the exit's target (panel) reachable from the spawn with the start door states */
  panelReachable: boolean;
  /** floors with a room_key objective (the finale): every key lies in room 214 (null = no room_key on this floor) */
  roomKeyIn214: boolean | null;
  /** floors with a reception bell: a standing point within reach of the bell is reachable from the spawn (null = no bell) */
  bellReachable: boolean | null;
}

/** Cell-level circulation graph: circulation-zone cells joined through non-solid edges (no locked doors). */
function circulationGraph(L: LevelLayout): Map<number, number[]> {
  const ZONES = resolveFloor(L.floor).def.zones;
  const doorByEdge = new Map(L.doors.map((d) => [edgeKey(d.cx, d.cz, d.side), d]));
  const circ = (i: number): boolean => !!ZONES[L.cells[i].zone]?.circulation;
  const g = new Map<number, number[]>();
  for (let i = 0; i < L.cells.length; i++) {
    if (!circ(i)) continue;
    const c = L.cells[i];
    const nb: number[] = [];
    for (const s of SIDES) {
      const [dx, dz] = DIRS[s];
      const nx = c.cx + dx, nz = c.cz + dz;
      if (nx < 0 || nz < 0 || nx >= L.w || nz >= L.h) continue;
      const j = nz * L.w + nx;
      if (!circ(j)) continue;
      const o = L.cells[j];
      if (SOLID_EDGES.has(c.edges[s]) || SOLID_EDGES.has(o.edges[((s + 2) % 4) as Side])) continue;
      const d = doorByEdge.get(edgeKey(c.cx, c.cz, s));
      if (d && d.lockedAtStart) continue;
      nb.push(j);
    }
    g.set(i, nb);
  }
  return g;
}

function bfsAvoid(g: Map<number, number[]>, from: number, to: number, avoid: number): number {
  const dist = new Map<number, number>([[from, 0]]);
  const q = [from];
  while (q.length) {
    const i = q.shift()!;
    if (i === to) return dist.get(i)!;
    for (const j of g.get(i) ?? []) {
      if (j === avoid || dist.has(j)) continue;
      dist.set(j, dist.get(i)! + 1);
      q.push(j);
    }
  }
  return Infinity;
}

/** Walking distance (8-connected raster, no keys) to the 2nd-nearest distinct source for every raster cell. */
function secondNearest(N: NavGrid, sources: Vec3[]): Float64Array {
  const R = N.raster;
  const n = R.nx * R.nz, ns = Math.max(1, sources.length);
  const d2 = new Float64Array(n).fill(Infinity);
  const cnt = new Uint8Array(n), s1 = new Int32Array(n).fill(-1);
  // simple binary heap of [key, code]
  const hk: number[] = [], hc: number[] = [];
  const push = (k: number, c: number): void => {
    let i = hk.length; hk.push(k); hc.push(c);
    while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hc[i] = hc[p]; i = p; }
    hk[i] = k; hc[i] = c;
  };
  const pop = (): [number, number] => {
    const top: [number, number] = [hk[0], hc[0]];
    const lk = hk.pop()!, lc = hc.pop()!;
    if (hk.length) {
      let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i, mk = lk; if (l < hk.length && hk[l] < mk) { m = l; mk = hk[l]; } if (r < hk.length && hk[r] < mk) m = r; if (m === i) break; hk[i] = hk[m]; hc[i] = hc[m]; i = m; }
      hk[i] = lk; hc[i] = lc;
    }
    return top;
  };
  sources.forEach((p, k) => { const i = R.at(p.x, p.z); if (i >= 0) push(0, i * ns + k); });
  while (hk.length) {
    const [d, code] = pop();
    const i = Math.floor(code / ns), k = code - i * ns;
    if (cnt[i] >= 2 || (cnt[i] === 1 && s1[i] === k)) continue;
    if (cnt[i] === 0) { cnt[i] = 1; s1[i] = k; } else { cnt[i] = 2; d2[i] = d; }
    const ix = i % R.nx, iz = Math.floor(i / R.nx);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dz) continue;
      const jx = ix + dx, jz = iz + dz;
      if (jx < 0 || jz < 0 || jx >= R.nx || jz >= R.nz) continue;
      const j = jz * R.nx + jx;
      if (cnt[j] >= 2 || (cnt[j] === 1 && s1[j] === k) || !N.passable(j)) continue;
      if (dx && dz && (!N.passable(iz * R.nx + jx) || !N.passable(jz * R.nx + ix))) continue;
      push(d + (dx && dz ? Math.SQRT2 : 1) * R.res, j * ns + k);
    }
  }
  return d2;
}

/** Point inside an oriented box (rotation about Y). */
function insideBox(p: Vec3, b: SolidBox, pad = 0): boolean {
  const dx = p.x - b.cx, dz = p.z - b.cz, c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const lx = dx * c - dz * s, lz = dx * s + dz * c;
  return Math.abs(lx) < b.hx - pad && Math.abs(lz) < b.hz - pad && Math.abs(p.y - b.cy) < b.hy - pad;
}

export interface Dressing {
  seed: number;
  signsInProps: string[];
  emergencyOnSigns: string[];
  hideExitOverlaps: number;
  hideSpots: number;
  directionSigns: number;
  exitDoorSign: boolean;
  maxSignGap: number;
  doorSignsSkipped: number;
  /** hide spots whose view (median of 9 rays, ±20° around the hide yaw, eye height) ends within HIDE_VIEW_MIN_M on a
   *  wall, door or another prop (the hidden player stares at a wall: the bar counter's old hide yaw) */
  hideViewShort: string[];
  /** median free view distance of every hide spot (m) */
  hideViewM: number[];
}

/** The dressing test's floor for a hide spot's median view depth: the generator keeps the 5 central sight lines open for
 *  params.hideView.clearM, sampled every stepM (a thin slab can fall between two samples), so clearM less one step. */
function hideViewMinM(floor: FloorId): number {
  const V = resolveFloor(floor).def.params.hideView;
  return V.clearM - V.stepM;
}
/** The largest body that walks the nav paths (player or any monster): smoothed paths keep this far from solids. */
const AGENT_RADIUS_M = Math.max(TUNING.player.radius, ...Object.entries(MONSTERS).filter(([k]) => !k.startsWith('_')).map(([, m]) => (m as { radius: number }).radius));
/** Ray vs oriented box (rotation about Y): entry distance along a unit direction (0 when inside), or Infinity. */
function rayBoxT(o: Vec3, d: Vec3, b: SolidBox): number {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const px = o.x - b.cx, pz = o.z - b.cz;
  const lo = [px * c - pz * s, o.y - b.cy, px * s + pz * c], ld = [d.x * c - d.z * s, d.y, d.x * s + d.z * c], h = [b.hx, b.hy, b.hz];
  let t0 = -Infinity, t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(ld[a]) < 1e-12) { if (lo[a] < -h[a] || lo[a] > h[a]) return Infinity; continue; }
    let ta = (-h[a] - lo[a]) / ld[a], tb = (h[a] - lo[a]) / ld[a];
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t0 > t1) return Infinity;
  }
  return t1 < 0 ? Infinity : Math.max(0, t0);
}

/** Signs and light boxes vs props, hide exits vs solids, exit-sign wayfinding gaps. */
export function measureDressing(L: LevelLayout, C?: CollisionWorld): Dressing {
  const viewMin = hideViewMinM(L.floor);
  const col = C ?? CollisionWorld.fromLayout(L);
  const bodies = L.props.map((p) => ({ p, b: localBoxToWorld(p, propLocalBounds(p.kind), 'prop', p.id) }));
  // a sign face point inside a prop body (inset 10 % so touching edges do not count)
  const signsInProps: string[] = [];
  for (const sg of L.signs) {
    const c = Math.cos(sg.yaw), s = Math.sin(sg.yaw);
    const pts = [[0, 0], [-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]].map(([u, v]) => ({ x: sg.pos.x + u * sg.width * c, y: sg.pos.y + v * sg.height, z: sg.pos.z - u * sg.width * s }));
    for (const { p, b } of bodies) {
      if (Math.abs(p.pos.x - sg.pos.x) > 3 || Math.abs(p.pos.z - sg.pos.z) > 3) continue;
      if (pts.some((q) => insideBox(q, b))) { signsInProps.push(`${sg.textKey}@${p.kind}`); break; }
    }
  }
  const efx = FLOORS.fixtures.emergency.size!;
  const emergencyOnSigns: string[] = [];
  for (const l of L.lights) {
    if (l.kind !== 'emergency') continue;
    for (const sg of L.signs) {
      if (Math.abs(sg.pos.y - l.pos.y) >= sg.height / 2 + efx[1] / 2) continue;
      // both are flat on a wall: overlap along the wall and closer than their depths across it
      const c = Math.cos(sg.yaw), s = Math.sin(sg.yaw);
      const dx = l.pos.x - sg.pos.x, dz = l.pos.z - sg.pos.z;
      const along = Math.abs(dx * c - dz * s), across = Math.abs(dx * s + dz * c);
      if (along < sg.width / 2 + efx[0] / 2 && across < efx[2] + 0.05) emergencyOnSigns.push(`${l.id}/${sg.textKey}`);
    }
  }
  const r = TUNING.player.radius, h = TUNING.player.height;
  const hideExitOverlaps = L.hideSpots.filter((hs) => col.overlapsCapsule(hs.exit, r, h)).length;
  // exit wayfinding along the corridor paths reception -> exit and electrical -> exit (BFS like the generator)
  const corr = (i: number): boolean => L.cells[i].room === 'corridor';
  const path = (from: number, to: number): number[] | null => {
    const prev = new Map<number, number>([[from, -1]]);
    const q = [from];
    while (q.length) {
      const i = q.shift()!;
      if (i === to) break;
      const c = L.cells[i];
      for (const sd of SIDES) {
        if (c.edges[sd] !== 'open') continue;
        const j = (c.cz + DIRS[sd][1]) * L.w + c.cx + DIRS[sd][0];
        if (!corr(j) || prev.has(j)) continue;
        prev.set(j, i);
        q.push(j);
      }
    }
    if (!prev.has(to)) return null;
    const out: number[] = [];
    for (let i = to; i !== -1; i = prev.get(i)!) out.unshift(i);
    return out;
  };
  const exitDoor = L.doors.find((d) => d.id === 'door:exit')!;
  const exitCell = exitDoor.cz * L.w + exitDoor.cx;
  const signCells = new Set<number>();
  let direction = 0, exitDoorSign = false;
  for (const sg of L.signs) {
    if (!sg.textKey.startsWith('sign.exit')) continue;
    const ci = Math.floor(sg.pos.z / CELL) * L.w + Math.floor(sg.pos.x / CELL);
    signCells.add(ci);
    if (sg.textKey === 'sign.exit') { if (ci === exitCell) exitDoorSign = true; } else direction++;
  }
  let maxGap = 0;
  for (const d of [startDoorOf(L), panelDoorOf(L)]) {
    if (!d) continue;
    const o = L.cells[d.cz * L.w + d.cx];
    const [dx, dz] = DIRS[d.side];
    const start = o.room === 'corridor' ? d.cz * L.w + d.cx : (d.cz + dz) * L.w + d.cx + dx;
    const pth = path(start, exitCell);
    if (!pth) { maxGap = Infinity; continue; }
    let last = 0;
    pth.forEach((ci, k) => { if (signCells.has(ci) || k === pth.length - 1) { maxGap = Math.max(maxGap, k - last); last = k; } });
  }
  // what a hidden player sees: free distance from the eye before a wall, a closed door or ANOTHER prop
  const walls = architectureBoxes(L);
  const doorBoxes = L.doors.map((d) => doorSlab(d, L.cells[d.cz * L.w + d.cx].edges[d.side])).filter((b): b is SolidBox => !!b);
  const hideViewShort: string[] = [], hideViewM: number[] = [];
  for (const hs of L.hideSpots) {
    const others = L.props.filter((p) => p.id !== hs.propId && Math.abs(p.pos.x - hs.eye.x) < 6 && Math.abs(p.pos.z - hs.eye.z) < 6).flatMap((p) => propBoxes(p));
    const near = [...walls.filter((b) => Math.abs(b.cx - hs.eye.x) < 8 && Math.abs(b.cz - hs.eye.z) < 8), ...doorBoxes, ...others];
    const ds: number[] = [];
    for (let k = 0; k < 9; k++) {
      const yw = hs.yaw + (k - 4) * (20 / 4) * Math.PI / 180;
      const dir = { x: -Math.sin(yw), y: 0, z: -Math.cos(yw) };
      let t = 6;
      for (const b of near) t = Math.min(t, rayBoxT(hs.eye, dir, b));
      ds.push(t);
    }
    ds.sort((a, b) => a - b);
    hideViewM.push(ds[4]);
    if (ds[4] < viewMin) hideViewShort.push(`${hs.id}(${L.props.find((p) => p.id === hs.propId)?.kind}) ${ds[4].toFixed(2)}m`);
  }
  return {
    seed: L.seed, signsInProps, emergencyOnSigns, hideExitOverlaps, hideSpots: L.hideSpots.length, directionSigns: direction, exitDoorSign,
    maxSignGap: maxGap, doorSignsSkipped: lastGenStats.skipped.filter((x) => x.includes(':sign:')).length, hideViewShort, hideViewM,
  };
}

export function measureFairness(L: LevelLayout): Fairness {
  const RF = resolveFloor(L.floor);
  const P = RF.def.params, ZONES = RF.def.zones;
  const C = CollisionWorld.fromLayout(L);
  const N = NavGrid.fromLayout(L, C);
  const R = N.raster;
  const spawn = L.spawn.players[0];
  // 1. every walkable raster cell reachable from the spawn (doors as passages, locked or not)
  const reach = N.reachable(spawn, true);
  let walk = 0, unreach = 0;
  for (let i = 0; i < reach.length; i++) {
    if (!N.passable(i, true)) continue;
    walk++;
    if (!reach[i]) unreach++;
  }
  // 2. corridor graph: longest of the shortest cycles through the corridor cell outside the reception doors
  const g = circulationGraph(L);
  const rd = startDoorOf(L);
  const [dx, dz] = DIRS[rd.side];
  const c0 = L.cells[rd.cz * L.w + rd.cx].room === 'corridor' ? rd.cz * L.w + rd.cx : (rd.cz + dz) * L.w + (rd.cx + dx);
  const nbs = g.get(c0) ?? [];
  let loop = 0;
  for (let a = 0; a < nbs.length; a++) for (let b = a + 1; b < nbs.length; b++) {
    const l = bfsAvoid(g, nbs[a], nbs[b], c0);
    if (Number.isFinite(l)) loop = Math.max(loop, l + 2);
  }
  // 3. dead ends: peel degree-1 nodes; depth = distance to the 2-core
  const deg = new Map<number, number>();
  for (const [i, nb] of g) deg.set(i, nb.length);
  const removed = new Set<number>();
  let frontier = [...g.keys()].filter((i) => (deg.get(i) ?? 0) <= 1);
  while (frontier.length) {
    const next: number[] = [];
    for (const i of frontier) {
      if (removed.has(i)) continue;
      removed.add(i);
      for (const j of g.get(i)!) if (!removed.has(j)) { deg.set(j, deg.get(j)! - 1); if (deg.get(j)! <= 1) next.push(j); }
    }
    frontier = next;
  }
  let maxDead = 0;
  {
    const depth = new Map<number, number>();
    const q: number[] = [];
    for (const i of g.keys()) if (!removed.has(i)) { depth.set(i, 0); q.push(i); }
    while (q.length) {
      const i = q.shift()!;
      for (const j of g.get(i)!) if (!depth.has(j)) { depth.set(j, depth.get(i)! + 1); q.push(j); }
    }
    for (const i of removed) maxDead = Math.max(maxDead, depth.get(i) ?? Infinity);
  }
  // 4. hide spots per zone and per room (zones / rooms reachable without keys; spots whose exit is reachable).
  //    Zones with floors.json hideExempt need none of their own (item 5 still covers their cells).
  const reachFree = N.reachable(spawn, false);
  const zonesReached = new Set<string>(), roomsReached = new Map<string, string>();
  for (let i = 0; i < reachFree.length; i++) if (reachFree[i]) { const c = L.cells[R.cellOf[i]]; zonesReached.add(c.zone); roomsReached.set(c.room, L.rooms.find((r) => r.id === c.room)?.zone ?? c.zone); }
  const hideOk = L.hideSpots.filter((h) => { const i = R.at(h.exit.x, h.exit.z); return i >= 0 && (reachFree[i] || reachFree[N.raster.at(N.nearestWalkable(h.exit).x, N.nearestWalkable(h.exit).z)]); });
  const perZone = new Map<string, number>(), perRoom = new Map<string, number>();
  for (const h of hideOk) { perZone.set(h.zone, (perZone.get(h.zone) ?? 0) + 1); perRoom.set(h.room, (perRoom.get(h.room) ?? 0) + 1); }
  const need = P.minHideSpotsPerZone;
  const hideShort: string[] = [], hideRoomShort: string[] = [];
  let minZone = Infinity, minRoom = Infinity;
  for (const z of [...zonesReached].sort()) {
    if (ZONES[z]?.hideExempt) continue;
    const have = perZone.get(z) ?? 0;
    minZone = Math.min(minZone, have);
    if (have < need) hideShort.push(`${z} ${have}/${need}`);
  }
  for (const [room, zone] of [...roomsReached.entries()].sort()) {
    if (ZONES[zone]?.hideExempt) continue;
    const have = perRoom.get(room) ?? 0;
    minRoom = Math.min(minRoom, have);
    if (have < need) hideRoomShort.push(`${room} ${have}/${need}`);
  }
  // 5. worst walking distance from a circulation cell to the nearest reachable hide spot, and from ANY cell reachable
  //    without keys to its 2nd-nearest hide spot ("at least N hiding spots per area", N = minHideSpotsPerZone = 2)
  const hf = N.distanceField(hideOk.map((h) => h.exit));
  let maxHide = 0;
  for (let i = 0; i < hf.length; i++) {
    if (!reachFree[i] || !N.passable(i)) continue;
    if (!ZONES[L.cells[R.cellOf[i]].zone]?.circulation) continue;
    maxHide = Math.max(maxHide, hf[i]);
  }
  const h2 = secondNearest(N, hideOk.map((h) => h.exit));
  let maxHide2 = 0;
  for (let i = 0; i < h2.length; i++) if (reachFree[i] && N.passable(i) && R.gate[i] < 0) maxHide2 = Math.max(maxHide2, h2[i]);
  // 6. objective items and distances. An item counts from its standing cell: the nearest raster cell reachable
  //    without keys within reach (items lie on furniture, so the cell under them is blocked).
  const standOf = (p: Vec3): Vec3 | null => {
    let best: Vec3 | null = null, bd = Infinity;
    const R0 = Math.ceil(1.6 / R.res);
    const ix0 = Math.floor(p.x / R.res), iz0 = Math.floor(p.z / R.res);
    for (let dz2 = -R0; dz2 <= R0; dz2++) for (let dx2 = -R0; dx2 <= R0; dx2++) {
      const ix = ix0 + dx2, iz = iz0 + dz2;
      if (ix < 0 || iz < 0 || ix >= R.nx || iz >= R.nz) continue;
      const i = iz * R.nx + ix;
      if (!reachFree[i]) continue;
      const c = R.centre(i);
      const d = Math.hypot(c.x - p.x, c.z - p.z);
      if (d < bd && C.lineOfSight({ x: c.x, y: 1.5, z: c.z }, { x: p.x, y: p.y + 0.06, z: p.z })) { bd = d; best = { x: c.x, y: 0, z: c.z }; }
    }
    return best;
  };
  const objKinds = new Set(objectiveKindsOf(L.floor).map((k) => k.item));
  const fuses = L.items.filter((i) => objKinds.has(i.kind));
  const stands = fuses.map((f) => standOf(f.pos));
  let fuseMin = Infinity;
  for (let a = 0; a < fuses.length; a++) for (let b = a + 1; b < fuses.length; b++) {
    const sa = stands[a], sb = stands[b];
    fuseMin = Math.min(fuseMin, sa && sb ? N.pathDistance(sa, sb) : Infinity);
  }
  const fusesReachable = stands.every((st) => st !== null && Number.isFinite(N.pathDistance(spawn, st)));
  const exitInside = { x: L.exit.pos.x + Math.sin(L.exit.yaw) * 0.8, y: 0, z: L.exit.pos.z + Math.cos(L.exit.yaw) * 0.8 };
  const panelStand = N.nearestWalkable({ x: L.panel.pos.x + Math.sin(L.panel.yaw) * 0.6, y: 0, z: L.panel.pos.z + Math.cos(L.panel.yaw) * 0.6 });
  const pSP = N.findPath(spawn, panelStand);
  const pPE = N.findPath(panelStand, exitInside);
  const pEO = N.findPath(exitInside, L.exit.outside, { allowLocked: true });
  const straight = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z);
  // room 214 (floors numbered 2xx)
  let room214: boolean | null = null;
  if (L.rooms.some((r) => r.number && r.number.startsWith('2'))) {
    const r = L.rooms.find((x) => x.number === '214');
    const d = L.doors.find((x) => x.id === 'door:214');
    room214 = !!r && !!d && !d.lockedAtStart && r.cells.some(([cx, cz]) => {
      const q = N.nearestWalkable({ x: (cx + 0.5) * CELL, y: 0, z: (cz + 0.5) * CELL });
      return N.zoneAt(q)?.room === r.id && Number.isFinite(N.pathDistance(spawn, q));
    });
  }
  // the reception bell (the finale's checkout target): somewhere to stand within reach of it, reachable without keys
  const bell = L.props.find((p) => p.kind === 'bell');
  const bellStand = bell ? standOf(bell.pos) : null;
  // pool basins: no nav path goes over a basin cell (sampled every 0.1 m along every straight piece)
  let basinCrossings = 0, basinPathsChecked = 0, basinClearM = Infinity, basinEndClearM = Infinity;
  if (L.cells.some((c) => isBasinZone(c.zone))) {
    const basinCells = L.cells.filter((c) => isBasinZone(c.zone));
    const basinAt = (x: number, z: number, inner: boolean): boolean => {
      const c = L.cells[Math.floor(z / CELL) * L.w + Math.floor(x / CELL)];
      let d = Infinity;
      for (const b of basinCells) d = Math.min(d, Math.hypot(Math.max(b.cx * CELL - x, 0, x - (b.cx + 1) * CELL), Math.max(b.cz * CELL - z, 0, z - (b.cz + 1) * CELL)));
      basinEndClearM = Math.min(basinEndClearM, d);
      if (inner) basinClearM = Math.min(basinClearM, d);
      return !!c && isBasinZone(c.zone);
    };
    const goals = [...L.patrol, ...L.items.map((i) => N.nearestWalkable(i.pos)), ...L.hideSpots.map((h) => h.exit)];
    for (const g of goals) {
      const p = N.findPath(spawn, g, { allowLocked: true });
      if (!p) continue;
      basinPathsChecked++;
      let bad = false;
      for (let i = 1; i < p.length && !bad; i++) {
        const n = Math.max(1, Math.ceil(straight(p[i - 1], p[i]) / 0.1));
        const inner = i >= 2 && i <= p.length - 2;
        for (let k = 0; k <= n; k++) if (basinAt(p[i - 1].x + (p[i].x - p[i - 1].x) * k / n, p[i - 1].z + (p[i].z - p[i - 1].z) * k / n, inner)) { bad = true; break; }
      }
      if (bad) basinCrossings++;
    }
  }
  return {
    seed: L.seed,
    unreachableCells: unreach,
    walkableCells: walk,
    loopCells: loop,
    maxDeadEnd: maxDead,
    hideShort,
    hideRoomShort,
    minHidePerZone: minZone,
    minHidePerRoom: minRoom,
    maxHideDistM: maxHide,
    maxHide2DistM: maxHide2,
    guestRooms: L.rooms.filter((r) => r.kind === 'guest_room').length,
    fuseCount: fuses.length,
    fuseMinSpacingM: fuseMin,
    exitDistM: N.pathDistance(spawn, exitInside),
    spawnPanelM: pathLen(pSP),
    panelExitM: pathLen(pPE),
    exitOutM: pathLen(pEO),
    fusesReachable,
    ratioSpawnPanel: pathLen(pSP) / straight(spawn, panelStand),
    ratioPanelExit: pathLen(pPE) / straight(panelStand, exitInside),
    requiredSkipped: lastGenStats.skipped.filter((s) => s.includes('REQUIRED')),
    fuseRelaxed: lastGenStats.relaxed.filter((s) => s.startsWith('fuse spacing')).length,
    attempts: 1 + lastGenStats.attemptFailures.length,
    room214,
    basinCrossings,
    basinPathsChecked,
    basinClearM,
    basinEndClearM,
    panelReachable: !!pSP,
    roomKeyIn214: L.items.some((i) => i.kind === 'room_key') ? L.items.filter((i) => i.kind === 'room_key').every((i) => i.room === 'room:214') : null,
    bellReachable: bell ? !!bellStand && Number.isFinite(N.pathDistance(spawn, bellStand)) : null,
  };
}

describe('level generator: skeletons and fallback', () => {
  it('the skeleton follows the seed; GenOptions.skeleton forces one; every floor builds ring, L and T', () => {
    for (const floor of ALL_FLOORS) {
      const seen = new Set<string>();
      for (let s = 1; s <= 12; s++) {
        generateLevel(floor, s);
        const k = lastGenStats.skeleton;
        generateLevel(floor, s);
        expect(lastGenStats.skeleton).toBe(k);
        seen.add(k);
      }
      for (const k of ['ring', 'L', 'T'] as SkeletonKind[]) {
        const L = generateLevel(floor, 5, { skeleton: k });
        expect(lastGenStats.skeleton, `${floor} forced ${k}`).toBe(k);
        // the wing's courtyard: void cells enclosed by the building (L and T only)
        const voidInside = L.cells.filter((c) => c.zone === 'void' && c.cx > 0 && c.cz > 0 && c.cx < L.w - 1 && c.cz < L.h - 1
          && [[0, -1], [1, 0], [0, 1], [-1, 0]].every(([dx, dz]) => { for (let x = c.cx + dx, z = c.cz + dz; x >= 0 && z >= 0 && x < L.w && z < L.h; x += dx, z += dz) if (L.cells[z * L.w + x].zone !== 'void') return true; return false; })).length;
        if (k === 'ring') expect(voidInside, `${floor} ring courtyard`).toBe(0);
        else expect(voidInside, `${floor} ${k} courtyard`).toBeGreaterThan(0);
      }
      console.log(`[skeletons] ${floor}: seeds 1..12 built ${[...seen].sort().join(', ')}`);
    }
  }, 600_000);

  it('wings read like a hotel: one stairwell at a wing junction (L / T), no service room repeated past params.maxSameRoom', () => {
    const N = 40;
    /** the most-repeated template on the floor other than guest rooms, the corridor and porches */
    const worst = (L: ReturnType<typeof generateLevel>): [string, number] => {
      const c = new Map<string, number>();
      for (const r of L.rooms) if (r.kind !== 'guest_room' && r.kind !== 'corridor' && r.kind !== 'porch') c.set(r.kind, (c.get(r.kind) ?? 0) + 1);
      return [...c.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? ['', 0];
    };
    let plantedCaught = 0;
    for (const floor of ALL_FLOORS) {
      const P = resolveFloor(floor).def.params;
      const stair = P.skeletons?.stair;
      const max = P.maxSameRoom ?? Infinity;
      const per: Record<string, { n: number; worst: number; tpl: string; stairs: number[] }> = {};
      for (let s = 1; s <= N; s++) {
        const L = generateLevel(floor, s);
        const k = lastGenStats.skeleton;
        const st = (per[k] ??= { n: 0, worst: 0, tpl: '', stairs: [] });
        st.n++;
        const [tpl, n] = worst(L);
        if (n > st.worst) { st.worst = n; st.tpl = tpl; }
        st.stairs.push(L.rooms.filter((r) => r.kind === stair).length);
        expect(n, `${floor} seed ${s} (${k}): ${tpl} x${n}`).toBeLessThanOrEqual(max);
        if (n > 4) plantedCaught++;
      }
      for (const [k, st] of Object.entries(per)) {
        // the wing's stairwell: exactly one on a winged plan, none on the ring
        for (const c of st.stairs) expect(c, `${floor} ${k} ${stair} rooms`).toBe(k === 'ring' ? 0 : 1);
      }
      console.log(`[variety] ${floor}: ${Object.entries(per).map(([k, st]) => `${k} ${st.n} seeds, most repeated ${st.tpl} x${st.worst}, ${stair} ${Math.min(...st.stairs)}..${Math.max(...st.stairs)}`).join('; ')} (max ${max})`);
    }
    // planted: the same check at maxSameRoom 4 must catch floors with up to 6 of a kind (it can fail)
    console.log(`[planted] maxSameRoom 4: ${plantedCaught} seeds over it`);
    expect(plantedCaught).toBeGreaterThan(0);
  }, 900_000);

  it('every floor\'s fallback plan passes its own self-check and the fairness measurements', () => {
    for (const floor of ALL_FLOORS) {
      const fb = fallbackLevel(floor);
      const f = measureFairness(fb.layout);
      const FP = resolveFloor(floor).def.params;
      console.log(`[fallback] ${floor}: seed ${FP.fallback?.seed} ${fb.skeleton}: self-check misses ${fb.selfCheck.length}, exit ${f.exitDistM.toFixed(1)} m, loop ${f.loopCells}, dead end ${f.maxDeadEnd}, 2nd hide ${f.maxHide2DistM.toFixed(1)} m`);
      expect(fb.selfCheck).toEqual([]);
      expect(f.unreachableCells).toBe(0);
      expect(f.exitDistM).toBeGreaterThanOrEqual(FP.minExitDistance);
      expect(f.loopCells).toBeGreaterThanOrEqual(FP.minLoopCells);
      expect(f.maxDeadEnd).toBeLessThanOrEqual(FP.maxDeadEnd);
      expect(f.maxHide2DistM).toBeLessThanOrEqual(FP.maxHideDistanceM);
    }
  }, 600_000);

  it('no attempt left (planted: maxAttempts 0) → the fallback plan under the requested seed, never a failing layout', () => {
    const L = generateLevel('lobby', 777, { maxAttempts: 0 });
    expect(lastGenStats.fallback).toBe(true);
    expect(L.seed).toBe(777);
    const fb = fallbackLevel('lobby').layout;
    expect(JSON.stringify({ ...L, seed: 0 })).toBe(JSON.stringify({ ...fb, seed: 0 }));
    // and a normal build of the same seed is not the fallback
    generateLevel('lobby', 777);
    expect(lastGenStats.fallback).toBe(false);
  }, 120_000);
});

describe('level generator: determinism', () => {
  it('same seed → byte-identical layout JSON on every floor; different seeds differ; the floor id is kept', () => {
    const seeds = [1, 2, 7, 42, 1234, 99991, 0xdeadbeef, 2 ** 31 + 5];
    for (const floor of ALL_FLOORS) {
      const sizes: number[] = [];
      for (const s of seeds) {
        const L = generateLevel(floor, s);
        const a = JSON.stringify(L);
        const b = JSON.stringify(generateLevel(floor, s));
        expect(a).toBe(b);
        expect(L.floor).toBe(floor);
        sizes.push(a.length);
      }
      const distinct = new Set(seeds.map((s) => JSON.stringify(generateLevel(floor, s)))).size;
      console.log(`[determinism] ${floor}: ${seeds.length} seeds × 2 runs identical; ${distinct} distinct layouts; ${summary('JSON bytes', sizes)}`);
      expect(distinct).toBe(seeds.length);
    }
  }, 600_000);

  it('opts.monster leaves out the dressing that would double the monster (boutique mannequins) and nothing else', () => {
    let checked = 0, dropped = 0;
    for (let s = 1; s <= 20; s++) {
      const L = generateLevel('lobby', s);
      const M = generateLevel('lobby', s, { monster: 'mannequins' });
      const C = generateLevel('lobby', s, { monster: 'clerk' });
      const marks = L.shotTargets.filter((t) => t.kind === 'dressing:mannequins').map((t) => t.id);
      for (const id of marks) expect(L.props.find((p) => p.id === id)?.kind).toBe('mannequin');
      expect(M.props.length).toBe(L.props.length - marks.length);
      expect(M.props.some((p) => marks.includes(p.id))).toBe(false);
      expect(JSON.stringify(C.props)).toBe(JSON.stringify(L.props));
      expect(JSON.stringify(M.hideSpots)).toBe(JSON.stringify(L.hideSpots));
      dropped += marks.length;
      checked++;
    }
    console.log(`[dressing:monster] ${checked} seeds: ${dropped} boutique / storage mannequins left out for the Mannequins, none for the Clerk`);
    expect(dropped).toBeGreaterThan(0);
  }, 600_000);
});

for (const floor of FLOOR_LIST) {
  const FP = resolveFloor(floor).def.params;
  const want = objectiveKindsOf(floor).reduce((a, k) => a + k.count, 0);
  const guestFloor = floor === 'lobby' || floor === 'rooms' || floor === 'finale';
  describe(`level generator: ${floor}: fairness over ${SEEDS} seeds`, () => {
    it('SPEC acceptance: reachability, loop through start, dead ends, hide spots, item spacing, exit distance, paths', () => {
      const rows: Fairness[] = [];
      const genMs: number[] = [];
      const skel: SkeletonKind[] = [];
      let fallbacks = 0;
      const offSurface: string[][] = [];
      let itemsChecked = 0;
      const lights: Array<ReturnType<typeof lightStates>> = [];
      for (let seed = 1; seed <= SEEDS; seed++) {
        const t0 = performance.now();
        const L = generateLevel(floor, seed);
        genMs.push(performance.now() - t0);
        skel.push(lastGenStats.skeleton);
        if (lastGenStats.fallback) fallbacks++;
        rows.push(measureFairness(L));
        offSurface.push(itemsOffSurface(L));
        itemsChecked += L.items.length;
        lights.push(lightStates(L));
      }
      const col = <K extends keyof Fairness>(k: K): number[] => rows.map((r) => r[k] as unknown as number);
      const fails: string[] = [];
      for (const r of rows) {
        const bad: string[] = [];
        if (r.unreachableCells > 0) bad.push(`unreachable ${r.unreachableCells}/${r.walkableCells}`);
        if (r.loopCells < FP.minLoopCells) bad.push(`loop ${r.loopCells} < ${FP.minLoopCells}`);
        if (r.maxDeadEnd > FP.maxDeadEnd) bad.push(`deadEnd ${r.maxDeadEnd} > ${FP.maxDeadEnd}`);
        if (r.hideShort.length) bad.push(`hide ${r.hideShort.join(',')}`);
        if (r.hideRoomShort.length) bad.push(`hideRoom ${r.hideRoomShort.join(',')}`);
        if (r.maxHideDistM > FP.maxHideDistanceM) bad.push(`hideDist ${r.maxHideDistM.toFixed(1)} > ${FP.maxHideDistanceM}`);
        if (r.maxHide2DistM > FP.maxHideDistanceM) bad.push(`hide2Dist ${r.maxHide2DistM.toFixed(1)} > ${FP.maxHideDistanceM}`);
        if (guestFloor && (r.guestRooms < FP.guestRooms[0] || r.guestRooms > FP.guestRooms[1])) bad.push(`guestRooms ${r.guestRooms}`);
        if (r.fuseCount !== want) bad.push(`objective items ${r.fuseCount}/${want}`);
        if (want > 1 && !(r.fuseMinSpacingM >= FP.minItemSpacing)) bad.push(`itemSpacing ${r.fuseMinSpacingM.toFixed(1)} < ${FP.minItemSpacing}`);
        if (!(r.exitDistM >= FP.minExitDistance)) bad.push(`exitDist ${r.exitDistM.toFixed(1)} < ${FP.minExitDistance}`);
        if (!Number.isFinite(r.spawnPanelM) || !Number.isFinite(r.panelExitM) || !Number.isFinite(r.exitOutM)) bad.push(`path spawn→panel ${r.spawnPanelM} panel→exit ${r.panelExitM} exit→out ${r.exitOutM}`);
        if (!r.fusesReachable) bad.push('objective item unreachable');
        if (!r.panelReachable) bad.push('panel unreachable');
        if (r.roomKeyIn214 === false) bad.push('room key outside room 214');
        if (r.bellReachable === false) bad.push('reception bell out of reach');
        if (r.room214 === false) bad.push('room 214 missing, locked or unreachable');
        if (r.basinCrossings > 0) bad.push(`nav paths over the pool basin ${r.basinCrossings}/${r.basinPathsChecked}`);
        if (r.basinClearM < AGENT_RADIUS_M) bad.push(`nav path ${r.basinClearM.toFixed(2)} m from the basin edge`);
        if (r.basinEndClearM < TUNING.player.radius) bad.push(`nav path end ${r.basinEndClearM.toFixed(2)} m from the basin edge`);
        if (r.requiredSkipped.length) bad.push(`required skipped ${r.requiredSkipped.join(',')}`);
        // items lie where a searching player looks (surfaceBand), never on the floor (wave 3: half of them did)
        if (offSurface[r.seed - 1].length) bad.push(`items off the surfaces ${offSurface[r.seed - 1].join(',')}`);
        if (lights[r.seed - 1].minLitShort.length) bad.push(`zones below minLit ${lights[r.seed - 1].minLitShort.join(',')}`);
        if (bad.length) fails.push(`seed ${r.seed} (${skel[r.seed - 1]}): ${bad.join('; ')}`);
      }
      // real darkness: about 1 in 4 fixtures alive over the seeds (lightStates), most of them flickering
      const LS = FLOORS.lightStates;
      const sum = (k: 'n' | 'alive' | 'flicker' | 'em' | 'emAlive' | 'light' | 'full'): number => lights.reduce((a, l) => a + l[k], 0);
      const aliveShare = sum('alive') / Math.max(1, sum('n')), flickerShare = sum('flicker') / Math.max(1, sum('alive')), emShare = sum('emAlive') / Math.max(1, sum('em'));
      // the light the floor gets (weak old tubes count their share) over every fixture at full strength: wave 3 and the
      // first wave-4 pass gave ~0.25 (1 in 4 alive at full) and the pool wing still read 'a working hospital'
      const lightShare = sum('light') / Math.max(1e-9, sum('full'));
      const wantAlive = LS.default.working + LS.default.flicker;
      const lightLine = `lights: alive ${(100 * aliveShare).toFixed(1)} % of ${sum('n')} fixtures (want ${(100 * wantAlive).toFixed(0)} % +-6, zone overrides included), flickering ${(100 * flickerShare).toFixed(1)} % of the alive (want >= 80), light given ${(100 * lightShare).toFixed(1)} % of every fixture at full strength (want <= ${(100 * MAX_LIGHT_SHARE).toFixed(0)}), emergency boxes alive ${(100 * emShare).toFixed(1)} % of ${sum('em')}`;
      if (!(Math.abs(aliveShare - wantAlive) <= 0.06)) fails.push(`alive share ${aliveShare.toFixed(3)}`);
      if (!(flickerShare >= 0.8)) fails.push(`flicker share ${flickerShare.toFixed(3)}`);
      if (!(lightShare <= MAX_LIGHT_SHARE)) fails.push(`light share ${lightShare.toFixed(3)}`);
      if (sum('em') && !(Math.abs(emShare - (LS.emergency.working + LS.emergency.flicker)) <= 0.08)) fails.push(`emergency alive share ${emShare.toFixed(3)}`);
      const n214 = rows.filter((r) => r.room214 !== null);
      // corridor skeletons: every kind with a weight comes up, and each passes on its own seeds
      const kinds = Object.keys(FP.skeletons?.weights ?? { ring: 1 }).filter((k) => !k.startsWith('_') && (FP.skeletons?.weights[k] ?? 1) > 0).sort();
      const perKind = kinds.map((k) => {
        const idx = skel.map((x, i) => (x === k ? i : -1)).filter((i) => i >= 0);
        const failing = idx.filter((i) => fails.some((x) => x.startsWith(`seed ${i + 1} `))).length;
        return { k, n: idx.length, failing, exit: idx.map((i) => rows[i].exitDistM), loop: idx.map((i) => rows[i].loopCells), dead: idx.map((i) => rows[i].maxDeadEnd), hide2: idx.map((i) => rows[i].maxHide2DistM) };
      });
      const lines = [
        `[fairness:${floor}] seeds 1..${SEEDS}`,
        summary('generate ms', genMs),
        summary('walkable raster cells', col('walkableCells')),
        summary('unreachable cells', col('unreachableCells')),
        summary(`loop through start (cells, need ≥ ${FP.minLoopCells})`, col('loopCells')),
        summary(`max dead-end depth (cells, need ≤ ${FP.maxDeadEnd})`, col('maxDeadEnd')),
        summary(`hide spots per zone, smallest non-exempt zone (need ≥ ${FP.minHideSpotsPerZone})`, col('minHidePerZone')),
        summary(`hide spots per room, smallest non-exempt room (need ≥ ${FP.minHideSpotsPerZone})`, col('minHidePerRoom')),
        summary(`worst corridor→nearest hide spot walk (m, need ≤ ${FP.maxHideDistanceM})`, col('maxHideDistM'), ''),
        summary(`worst any reachable cell→2nd-nearest hide spot walk (m, need ≤ ${FP.maxHideDistanceM})`, col('maxHide2DistM'), ''),
        guestFloor ? summary(`guest rooms (need ${FP.guestRooms.join('..')})`, col('guestRooms')) : `guest rooms: ${summary('', col('guestRooms'))} (not a guest floor: no requirement)`,
        `objective items ${objectiveKindsOf(floor).map((k) => `${k.item}×${k.count}`).join(' + ')}: ${summary('count', col('fuseCount'))}`,
        want > 1 ? summary(`objective items pairwise min path (m, need ≥ ${FP.minItemSpacing})`, col('fuseMinSpacingM')) : 'objective items pairwise spacing: NOT EXERCISED (one item)',
        summary(`spawn→exit path (m, need ≥ ${FP.minExitDistance})`, col('exitDistM')),
        summary('spawn→panel path (m)', col('spawnPanelM')),
        summary('panel→exit path (m)', col('panelExitM')),
        summary('path/straight spawn→panel', col('ratioSpawnPanel')),
        summary('path/straight panel→exit', col('ratioPanelExit')),
        n214.length ? `room 214 present, unlocked and reachable: ${n214.filter((r) => r.room214).length}/${n214.length}` : 'room 214: NOT EXERCISED (no 2xx rooms on this floor)',
        rows.some((r) => r.basinPathsChecked) ? `nav paths checked against the pool basin: ${rows.reduce((a, r) => a + r.basinPathsChecked, 0)}, crossing it: ${rows.reduce((a, r) => a + r.basinCrossings, 0)}; ${summary(`closest inner path point to the basin edge (m, need ≥ the largest agent radius ${AGENT_RADIUS_M})`, col('basinClearM'))}; ${summary(`closest path point incl. end pieces (m, need ≥ player radius ${TUNING.player.radius})`, col('basinEndClearM'))}` : 'pool basin paths: NOT EXERCISED (no basin on this floor)',
        rows.some((r) => r.roomKeyIn214 !== null) ? `room key inside room 214: ${rows.filter((r) => r.roomKeyIn214).length}/${rows.filter((r) => r.roomKeyIn214 !== null).length}` : 'room key in 214: NOT EXERCISED (no room_key on this floor)',
        rows.some((r) => r.bellReachable !== null) ? `reception bell within reach from the spawn: ${rows.filter((r) => r.bellReachable).length}/${rows.filter((r) => r.bellReachable !== null).length}` : 'reception bell: NOT EXERCISED (no bell on this floor)',
        `seeds with item spacing relaxed by the generator: ${rows.filter((r) => r.fuseRelaxed > 0).length}`,
        itemsChecked ? `items checked for a surface height in [${FLOORS.surfaceBand.join(', ')}] m: ${itemsChecked} over ${rows.length} seeds, off it: ${offSurface.reduce((a, o) => a + o.length, 0)}` : 'item heights: NOT EXERCISED (no items)',
        lightLine,
        summary('generator attempts per seed', col('attempts')),
        `seeds built from the fallback plan (every attempt missed its self-check): ${fallbacks}`,
        ...perKind.map((p) => `skeleton ${p.k}: ${p.n} seeds, failing ${p.failing}; ${summary('exit walk m', p.exit)}; ${summary('loop cells', p.loop)}; ${summary('dead end', p.dead)}; ${summary('2nd hide m', p.hide2)}`),
        `FAILING SEEDS: ${fails.length}${fails.length ? '\n  ' + fails.slice(0, 30).join('\n  ') : ''}`,
      ];
      console.log(lines.join('\n'));
      // zero seeds measured is NOT EXERCISED, never a pass
      expect(rows.length).toBeGreaterThan(0);
      // every weighted skeleton is built (at least a tenth of its fair share of the seeds) on this floor
      const wsum = kinds.reduce((a, k) => a + (FP.skeletons?.weights[k] ?? 1), 0);
      for (const p of perKind) expect(p.n, `skeleton ${p.k} on ${floor}`).toBeGreaterThanOrEqual(Math.max(1, Math.floor(SEEDS * (FP.skeletons?.weights[p.k] ?? 1) / wsum / 10)));
      expect(kinds.length, `skeleton kinds on ${floor}`).toBeGreaterThanOrEqual(3);
      expect(fails).toEqual([]);
    }, 3_600_000);
  });

  describe(`level generator: ${floor}: dressing over ${SEEDS} seeds (signs, light boxes, hide exits, exit wayfinding)`, () => {
    it('no sign inside a prop, no emergency box on a sign, every hide exit fits the player, exit signs ≤ exitSignEvery cells apart', () => {
      const rows: Dressing[] = [];
      const escape: number[] = [];
      let stuck = 0, escChecked = 0;
      const r = TUNING.player.radius, h = TUNING.player.height;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const L = generateLevel(floor, seed);
        const C = CollisionWorld.fromLayout(L);
        rows.push(measureDressing(L, C));
        if (seed <= 100) {
          // leaving a hide spot: from the exit point, the best of 8 walking directions over 0.5 s at walk speed
          for (const hs of L.hideSpots) {
            let best = 0;
            for (let k = 0; k < 8; k++) {
              let p = hs.exit;
              for (let f = 0; f < 15; f++) p = C.moveCapsule(p, { x: Math.cos(k * Math.PI / 4) * TUNING.player.speedWalk / 30, y: 0, z: Math.sin(k * Math.PI / 4) * TUNING.player.speedWalk / 30 }, r, h).pos;
              best = Math.max(best, Math.hypot(p.x - hs.exit.x, p.z - hs.exit.z));
            }
            escape.push(best);
            escChecked++;
            if (best < 0.5) stuck++;
          }
        }
      }
      const fails: string[] = [];
      for (const d of rows) {
        const bad: string[] = [];
        if (d.signsInProps.length) bad.push(`signs in props ${d.signsInProps.join(',')}`);
        if (d.emergencyOnSigns.length) bad.push(`emergency on signs ${d.emergencyOnSigns.join(',')}`);
        if (d.hideExitOverlaps) bad.push(`hide exits overlapping ${d.hideExitOverlaps}`);
        if (!d.exitDoorSign) bad.push('no sign over the exit');
        if (d.directionSigns < 1) bad.push('no direction sign');
        if (!(d.maxSignGap <= FP.exitSignEvery)) bad.push(`exit sign gap ${d.maxSignGap}`);
        if (d.hideViewShort.length) bad.push(`hide views blocked ${d.hideViewShort.join(',')}`);
        if (bad.length) fails.push(`seed ${d.seed}: ${bad.join('; ')}`);
      }
      const col = (k: keyof Dressing): number[] => rows.map((x) => (Array.isArray(x[k]) ? (x[k] as unknown[]).length : Number(x[k])));
      console.log([
        `[dressing:${floor}] seeds 1..${SEEDS}`,
        summary('sign faces inside a prop body', col('signsInProps')),
        summary('emergency light boxes on a sign', col('emergencyOnSigns')),
        summary(`hide exits overlapping a solid (capsule r ${r}, h ${h})`, col('hideExitOverlaps')),
        summary('hide spots', col('hideSpots')),
        `hide exits checked for escape (seeds 1..100): ${escChecked}; stuck (best of 8 directions < 0.5 m in 0.5 s): ${stuck}; ${summary('best escape (m)', escape)}`,
        summary('direction exit signs', col('directionSigns')),
        `seeds with the sign over the exit door: ${rows.filter((x) => x.exitDoorSign).length}/${rows.length}`,
        summary(`max corridor cells between exit signs on start→exit and panel room→exit (need ≤ ${FP.exitSignEvery})`, col('maxSignGap')),
        summary('door / wall signs skipped (slot taken)', col('doorSignsSkipped')),
        summary(`hide spot view depth, median of 9 rays to a wall / door / other prop (m, need ≥ ${hideViewMinM(floor).toFixed(2)})`, rows.flatMap((x) => x.hideViewM)),
        `FAILING SEEDS: ${fails.length}${fails.length ? '\n  ' + fails.slice(0, 30).join('\n  ') : ''}`,
      ].join('\n'));
      expect(rows.length).toBeGreaterThan(0);
      expect(escChecked).toBeGreaterThan(0);
      expect(stuck).toBe(0);
      expect(fails).toEqual([]);
    }, 3_600_000);
  });
}

/** How far each sign stands in front of the wall face behind it (m), and how far it must: in front of every kit trim
 *  band its height crosses (floors.json signDefaults.trims, + clearM) and, over an opening, of the casing head
 *  (overOpeningProudM + clearM). Computed here from the layout and the config, not from the generator's signProud. */
export function signStandoff(L: LevelLayout): Array<{ id: string; key: string; at: number; need: number }> {
  const D = FLOORS.signDefaults;
  const out: Array<{ id: string; key: string; at: number; need: number }> = [];
  for (const sg of L.signs) {
    const nx = Math.round(Math.sin(sg.yaw)), nz = Math.round(Math.cos(sg.yaw));
    const cx = Math.floor(sg.pos.x / CELL), cz = Math.floor(sg.pos.z / CELL);
    const back = (nz === 1 ? 0 : nx === -1 ? 1 : nz === -1 ? 2 : 3) as Side;
    const c = L.cells[cz * L.w + cx];
    // the wall behind may hold an opening (a sign over a door): only an open edge has no wall
    if (!c || c.edges[back] === 'open') continue;
    // wall face behind: the cell edge on the back side, WALL_T into the cell
    const edge = back === 0 ? cz * CELL : back === 2 ? (cz + 1) * CELL : back === 3 ? cx * CELL : (cx + 1) * CELL;
    const at = (back === 0 || back === 2 ? (sg.pos.z - edge) * nz : (sg.pos.x - edge) * nx) - WALL_T;
    let need = D.proudM;
    for (const t of D.trims) if (sg.pos.y - sg.height / 2 < t.y[1] && sg.pos.y + sg.height / 2 > t.y[0]) need = Math.max(need, t.proudM + D.clearM);
    if (overOpening(L, sg)) need = Math.max(need, D.overOpeningProudM + D.clearM);
    out.push({ id: sg.id, key: sg.textKey, at, need });
  }
  return out;
}
/** a sign centred over a door / elevator opening of the wall it hangs on (its door within 0.3 m) with its bottom below
 *  the top of the door casing's head (kit doorH + signDefaults.casingHeadM) */
function overOpening(L: LevelLayout, sg: LevelLayout['signs'][number]): boolean {
  return sg.pos.y - sg.height / 2 < DOOR_H + FLOORS.signDefaults.casingHeadM && L.doors.some((d) => Math.hypot(d.pos.x - sg.pos.x, d.pos.z - sg.pos.z) < 0.3);
}

describe('signs stand clear of the wall trims (the hotel name and the signs over doors hung behind the picture rail)', () => {
  it('every sign over 30 seeds per floor stands at least its required distance in front of the wall; a sign put back to 6 mm is caught', () => {
    let checked = 0, rail = 0, over = 0;
    const short: string[] = [];
    for (const floor of ALL_FLOORS) for (let seed = 1; seed <= 30; seed++) {
      for (const r of signStandoff(generateLevel(floor, seed))) {
        checked++;
        if (r.need > FLOORS.signDefaults.proudM) rail++;
        if (r.need >= FLOORS.signDefaults.overOpeningProudM) over++;
        if (r.at < r.need - 1e-4) short.push(`${floor}#${seed} ${r.id} ${r.key} ${(r.at * 1000).toFixed(1)} mm < ${(r.need * 1000).toFixed(1)} mm`);
      }
    }
    console.log(`[signs] ${checked} wall signs on 6 floors x 30 seeds: ${rail} cross a trim band or hang over an opening (${over} over an opening); too close: ${short.length}${short.length ? ' ' + short.slice(0, 5).join(', ') : ''}`);
    expect(checked).toBeGreaterThan(0);
    expect(rail).toBeGreaterThan(0);
    expect(short).toEqual([]);
    // planted: the hotel name and every sign over a door back at the old 6 mm
    const L = JSON.parse(JSON.stringify(generateLevel('lobby', 1))) as LevelLayout;
    for (const r of signStandoff(L)) {
      if (r.need <= FLOORS.signDefaults.proudM) continue;
      const sg = L.signs.find((x) => x.id === r.id)!;
      const back = r.at - FLOORS.signDefaults.proudM;
      sg.pos.x -= Math.round(Math.sin(sg.yaw)) * back;
      sg.pos.z -= Math.round(Math.cos(sg.yaw)) * back;
    }
    const planted = signStandoff(L).filter((r) => r.at < r.need - 1e-4);
    console.log(`[planted] signs put back to 6 mm: ${planted.length} reported (${planted.map((r) => r.key).slice(0, 4).join(', ')})`);
    expect(planted.length).toBeGreaterThan(0);
    expect(planted.some((r) => r.key === 'sign.hotel_name')).toBe(true);
  }, 600_000);
});

describe('fairness measurements catch planted violations', () => {
  it('an item dropped on the floor, a fully lit floor and a start room left dark are reported', () => {
    const L = JSON.parse(JSON.stringify(generateLevel('basement', 3))) as LevelLayout;
    expect(itemsOffSurface(L)).toEqual([]);
    const base = lightStates(L);
    expect(base.minLitShort).toEqual([]);
    L.items[0].pos.y = 0;
    expect(itemsOffSurface(L).length).toBe(1);
    expect(base.light / base.full).toBeLessThanOrEqual(MAX_LIGHT_SHARE);
    // wave 3's states: 1 in 4 alive, 57 % of them steady, every one at full strength (the 'working hospital')
    const old = JSON.parse(JSON.stringify(L)) as LevelLayout;
    const kindCd = new Map(Object.values(FLOORS.fixtures).map((f) => [f.light, f.intensity] as const));
    old.lights.forEach((l, i) => { l.intensity = kindCd.get(l.kind) ?? l.intensity; l.working = i % 4 === 0; l.flicker = i % 8 === 0; });
    const ol = lightStates(old);
    expect(ol.light / ol.full).toBeGreaterThan(MAX_LIGHT_SHARE);
    expect(ol.flicker / ol.alive).toBeLessThan(0.8);
    for (const l of L.lights) { l.working = true; l.flicker = false; }
    const lit = lightStates(L);
    const want = FLOORS.lightStates.default.working + FLOORS.lightStates.default.flicker;
    expect(lit.alive / lit.n - want).toBeGreaterThan(0.06);
    expect(lit.flicker / lit.alive).toBeLessThan(0.6);
    // the start room's zone (minLit 1) with every fixture dead
    const sp = L.spawn.players[0];
    const zone = L.cells[Math.floor(sp.z / CELL) * L.w + Math.floor(sp.x / CELL)].zone;
    for (const l of L.lights) if (L.cells[Math.floor(l.pos.z / CELL) * L.w + Math.floor(l.pos.x / CELL)]?.zone === zone) l.working = false;
    expect(lightStates(L).minLitShort).toContain(zone);
  });

  it('a hide spot that stares at a wall (the bar counter\'s old hide block: eye behind the bar, yaw pi) is reported', () => {
    const L = JSON.parse(JSON.stringify(generateLevel('penthouse', 1))) as LevelLayout;
    const before = measureDressing(L);
    const hs = L.hideSpots.find((h) => L.props.find((p) => p.id === h.propId)?.kind === 'bar_counter')!;
    const bar = L.props.find((p) => p.id === hs.propId)!;
    hs.eye = localToWorld(bar, [0.6, 0.75, -0.5]);
    hs.yaw = cameraYaw(bar.yaw + Math.PI);
    const after = measureDressing(L);
    console.log(`[planted] bar counter hide view: before ${before.hideViewShort.length} short, planted old block: ${after.hideViewShort.join(',')}`);
    expect(before.hideViewShort).toEqual([]);
    expect(after.hideViewShort.some((x) => x.startsWith(hs.id))).toBe(true);
  });

  it('an office desk turned back to face the wall from 0.95 m (the old desk rule: its knee-hole and hide view toward the wall) is reported', () => {
    let caught = 0, checked = 0;
    const depths: string[] = [];
    for (const [floor, seed] of [['lobby', 1], ['penthouse', 1], ['pool', 3]] as const) {
      const L = JSON.parse(JSON.stringify(generateLevel(floor, seed))) as LevelLayout;
      const before = measureDressing(L);
      expect(before.hideViewShort).toEqual([]);
      for (const hs of L.hideSpots) {
        const desk = L.props.find((p) => p.id === hs.propId && p.kind === 'desk_office');
        if (!desk) continue;
        // the desk's local +Z faces the wall now: move it 0.93 m into the room and turn it back (local -Z to the wall)
        desk.pos = { x: desk.pos.x - Math.sin(desk.yaw) * 0.93, y: desk.pos.y, z: desk.pos.z - Math.cos(desk.yaw) * 0.93 };
        desk.yaw += Math.PI;
        const hw = hideSpotWorld(desk)!;
        hs.eye = hw.eye; hs.yaw = hw.yaw; hs.exit = hw.exit;
        checked++;
      }
      const after = measureDressing(L);
      const short = after.hideViewShort.filter((x) => x.includes('(desk_office)'));
      depths.push(...short);
      caught += short.length;
    }
    console.log(`[planted] office desks turned to face the wall: ${caught}/${checked} reported: ${depths.join(', ')}`);
    expect(checked).toBeGreaterThan(0);
    expect(caught).toBe(checked);
  });

  it('a pool basin without its barrier lets paths through; with it none (planted on the nav raster)', () => {
    const L = generateLevel('pool', 2);
    const f = measureFairness(L);
    // plant: the basin cells become ordinary deck (no void, no barrier): paths now cut across the water
    const P2 = JSON.parse(JSON.stringify(L)) as LevelLayout;
    const basin = new Set(P2.cells.filter((c) => isBasinZone(c.zone)).map((c) => `${c.cx},${c.cz}`));
    for (const c of P2.cells) if (isBasinZone(c.zone)) c.zone = 'pool';
    const N = NavGrid.fromLayout(P2, CollisionWorld.fromLayout(P2));
    let crossing = 0;
    for (const a of P2.patrol) for (const b of P2.patrol) {
      const p = N.findPath(a, b);
      if (p && p.some((q) => basin.has(`${Math.floor(q.x / CELL)},${Math.floor(q.z / CELL)}`))) crossing++;
    }
    console.log(`[planted] pool seed 2: real basin ${f.basinCrossings}/${f.basinPathsChecked} paths over it; basin turned to deck: ${crossing} patrol-to-patrol paths over it`);
    expect(f.basinCrossings).toBe(0);
    expect(f.basinPathsChecked).toBeGreaterThan(20);
    expect(crossing).toBeGreaterThan(0);
  });

  it('finale: the key of 214 moved to the corridor and the bell walled into a void are both reported', () => {
    const L = JSON.parse(JSON.stringify(generateLevel('finale', 2))) as LevelLayout;
    const before = measureFairness(L);
    const key = L.items.find((i) => i.kind === 'room_key')!;
    const corr = L.rooms.find((r) => r.id === 'corridor')!.cells[0];
    key.pos = { x: (corr[0] + 0.5) * CELL, y: 0, z: (corr[1] + 0.5) * CELL };
    key.room = 'corridor';
    const bell = L.props.find((p) => p.kind === 'bell')!;
    bell.pos = { x: -20, y: 1.1, z: -20 }; // outside the building: nowhere to stand within reach
    const after = measureFairness(L);
    console.log(`[planted] finale seed 2: key in 214 ${before.roomKeyIn214} -> ${after.roomKeyIn214}; bell reachable ${before.bellReachable} -> ${after.bellReachable}`);
    expect(before.roomKeyIn214).toBe(true);
    expect(before.bellReachable).toBe(true);
    expect(after.roomKeyIn214).toBe(false);
    expect(after.bellReachable).toBe(false);
  });

  const fresh = (): LevelLayout => JSON.parse(JSON.stringify(generateLevel('lobby', 3))) as LevelLayout;
  const wallUp = (L: LevelLayout, cx: number, cz: number, s: Side): void => {
    const [dx, dz] = DIRS[s];
    L.cells[cz * L.w + cx].edges[s] = 'wall';
    L.cells[(cz + dz) * L.w + cx + dx].edges[((s + 2) % 4) as Side] = 'wall';
    L.doors = L.doors.filter((d) => edgeKey(d.cx, d.cz, d.side) !== edgeKey(cx, cz, s));
  };

  it('baseline seed passes', () => {
    const f = measureFairness(fresh());
    expect(f.unreachableCells).toBe(0);
    expect(f.loopCells).toBeGreaterThanOrEqual(P.minLoopCells);
    expect(f.maxDeadEnd).toBeLessThanOrEqual(P.maxDeadEnd);
    expect(f.hideShort).toEqual([]);
  });

  it('a walled-up guest room door → unreachable cells', () => {
    const L = fresh();
    const d = L.doors.find((x) => x.label && !x.id.endsWith('b'))!;
    wallUp(L, d.cx, d.cz, d.side);
    const f = measureFairness(L);
    console.log(`[planted] walled ${d.id}: unreachable ${f.unreachableCells}`);
    expect(f.unreachableCells).toBeGreaterThan(0);
  });

  it('start area reduced to a dead end (lounge arch walled, corridor cell outside the doors keeps one exit) → no loop', () => {
    const L = fresh();
    const rd = L.doors.find((x) => x.id === 'door:reception')!;
    const [dx, dz] = DIRS[rd.side];
    const cx = rd.cx + dx, cz = rd.cz + dz;
    const back = ((rd.side + 2) % 4) as Side;
    let kept = false;
    for (const s of SIDES) {
      if (s === back || SOLID_EDGES.has(L.cells[cz * L.w + cx].edges[s])) continue;
      if (!kept && L.cells[cz * L.w + cx].edges[s] === 'open') { kept = true; continue; }
      wallUp(L, cx, cz, s);
    }
    for (const c of L.cells) for (const s of SIDES) {
      if (c.room !== 'reception' || c.edges[s] !== 'arch') continue;
      wallUp(L, c.cx, c.cz, s);
    }
    const f = measureFairness(L);
    console.log(`[planted] start area made a dead end: loop ${f.loopCells}`);
    expect(f.loopCells).toBeLessThan(P.minLoopCells);
  });

  it('north corridor cut in the middle → dead ends deeper than maxDeadEnd', () => {
    const L = fresh();
    const corr = L.rooms.find((r) => r.id === 'corridor')!;
    const zN = Math.min(...corr.cells.map((c) => c[1]));
    const xs = corr.cells.filter((c) => c[1] === zN).map((c) => c[0]).sort((a, b) => a - b);
    const mid = xs[Math.floor(xs.length / 2)];
    wallUp(L, mid, zN, 1);
    const f = measureFairness(L);
    console.log(`[planted] north corridor cut: max dead end ${f.maxDeadEnd}`);
    expect(f.maxDeadEnd).toBeGreaterThan(P.maxDeadEnd);
  });

  it('corridor hide spots removed → hide shortage', () => {
    const L = fresh();
    L.hideSpots = L.hideSpots.filter((h) => h.zone !== 'corridor');
    const f = measureFairness(L);
    console.log(`[planted] corridor hides removed: ${f.hideShort.join(', ')}`);
    expect(f.hideShort.some((s) => s.startsWith('corridor'))).toBe(true);
  });

  it('two fuses on the same spot → spacing violation; exit moved to the spawn → exit distance violation', () => {
    const L = fresh();
    const fz = L.items.filter((i) => i.kind === 'fuse');
    fz[1].pos = { ...fz[0].pos };
    L.exit.pos = { ...L.spawn.players[0] };
    const f = measureFairness(L);
    console.log(`[planted] fuse spacing ${f.fuseMinSpacingM.toFixed(2)} m, exit distance ${f.exitDistM.toFixed(2)} m`);
    expect(f.fuseMinSpacingM).toBeLessThan(P.minItemSpacing);
    expect(f.exitDistM).toBeLessThan(P.minExitDistance);
  });

  it('dressing checks catch: a portrait on a room number, an emergency box on a sign, an armchair on a hide exit, missing exit signs', () => {
    const L = fresh();
    const num = L.signs.find((x) => x.textKey.startsWith('raw:'))!;
    const portrait = L.props.find((p) => p.kind === 'portrait')!;
    portrait.pos = { x: num.pos.x - Math.sin(num.yaw) * 0.02, y: num.pos.y - 0.4, z: num.pos.z - Math.cos(num.yaw) * 0.02 };
    portrait.yaw = num.yaw;
    const above = L.signs.find((x) => x.textKey === 'sign.reception' && x.pos.y > 2)!;
    const em = L.lights.find((l) => l.kind === 'emergency') ?? L.lights[0];
    em.kind = 'emergency';
    em.pos = { x: above.pos.x, y: above.pos.y - 0.08, z: above.pos.z };
    const hs = L.hideSpots[0];
    L.props.push({ id: 'prop:planted', kind: 'armchair', pos: { ...hs.exit }, yaw: 0, room: hs.room });
    const before = measureDressing(fresh());
    L.signs = L.signs.filter((x) => !x.textKey.startsWith('sign.exit_'));
    const d = measureDressing(L);
    console.log(`[planted] signs in props ${d.signsInProps.join(',')}; emergency on signs ${d.emergencyOnSigns.join(',')}; hide exit overlaps ${d.hideExitOverlaps}; exit sign gap ${before.maxSignGap} → ${d.maxSignGap}, direction signs ${before.directionSigns} → ${d.directionSigns}`);
    expect(d.signsInProps.length).toBeGreaterThan(0);
    expect(d.emergencyOnSigns.length).toBeGreaterThan(0);
    expect(d.hideExitOverlaps).toBeGreaterThan(0);
    expect(d.maxSignGap).toBeGreaterThan(P.exitSignEvery);
  });

  it('a lounge without its hide spots → per-zone and per-room shortage; guestRooms out of reach → the generator refuses', () => {
    const L = fresh();
    L.hideSpots = L.hideSpots.filter((h) => h.zone !== 'lounge');
    const f = measureFairness(L);
    console.log(`[planted] lounge hides removed: zones ${f.hideShort.join(', ')}; rooms ${f.hideRoomShort.join(', ')}`);
    expect(f.hideShort.some((x) => x.startsWith('lounge'))).toBe(true);
    expect(f.hideRoomShort.some((x) => x.startsWith('lounge'))).toBe(true);
    const keep = P.guestRooms;
    P.guestRooms = [30, 40];
    let err = '';
    try { generateLevel('lobby', 3); } catch (e) { err = (e as Error).message; }
    P.guestRooms = keep;
    console.log(`[planted] guestRooms 30..40: ${err}`);
    expect(err).toContain('guestRooms');
  });
}, 600_000);
