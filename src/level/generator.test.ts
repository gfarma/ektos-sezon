// Generator: determinism and the SPEC fairness acceptance over many seeds (LEVEL_SEEDS, default 500).
// Every criterion prints min / mean / max with its sample count; a failing seed is listed with its numbers.
import { describe, expect, it } from 'vitest';
import { TUNING } from '../core/config';
import type { Vec3 } from '../sim/types';
import { CollisionWorld } from './collision';
import { generateLevel, lastGenStats } from './generator';
import type { LevelLayout, Side } from './layout';
import { NavGrid } from './navgrid';
import { CELL, FLOORS, SIDES, SOLID_EDGES, edgeKey, localBoxToWorld, propLocalBounds, resolveFloor, type SolidBox } from './catalog';

const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const SEEDS = Number(ENV.LEVEL_SEEDS ?? 500);
const FLOOR = resolveFloor('lobby');
const P = FLOOR.def.params;
const ZONES = FLOOR.def.zones;
const DIRS: ReadonlyArray<readonly [number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];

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
}

/** Cell-level circulation graph: circulation-zone cells joined through non-solid edges (no locked doors). */
function circulationGraph(L: LevelLayout): Map<number, number[]> {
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
}

/** Signs and light boxes vs props, hide exits vs solids, exit-sign wayfinding gaps. */
export function measureDressing(L: LevelLayout, C?: CollisionWorld): Dressing {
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
  for (const id of ['door:reception', 'door:electrical']) {
    const d = L.doors.find((x) => x.id === id);
    if (!d) continue;
    const o = L.cells[d.cz * L.w + d.cx];
    const [dx, dz] = DIRS[d.side];
    const start = o.room === 'corridor' ? d.cz * L.w + d.cx : (d.cz + dz) * L.w + d.cx + dx;
    const pth = path(start, exitCell);
    if (!pth) { maxGap = Infinity; continue; }
    let last = 0;
    pth.forEach((ci, k) => { if (signCells.has(ci) || k === pth.length - 1) { maxGap = Math.max(maxGap, k - last); last = k; } });
  }
  return {
    seed: L.seed, signsInProps, emergencyOnSigns, hideExitOverlaps, hideSpots: L.hideSpots.length, directionSigns: direction, exitDoorSign,
    maxSignGap: maxGap, doorSignsSkipped: lastGenStats.skipped.filter((x) => x.includes(':sign:')).length,
  };
}

export function measureFairness(L: LevelLayout): Fairness {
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
  const rd = L.doors.find((d) => d.id === 'door:reception')!;
  const [dx, dz] = DIRS[rd.side];
  const c0 = (rd.cz + dz) * L.w + (rd.cx + dx);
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
  const fuses = L.items.filter((i) => i.kind === 'fuse');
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
  };
}

describe('level generator: determinism', () => {
  it('same seed → byte-identical layout JSON; different seeds differ', () => {
    const seeds = [1, 2, 7, 42, 1234, 99991, 0xdeadbeef, 2 ** 31 + 5];
    const sizes: number[] = [];
    for (const s of seeds) {
      const a = JSON.stringify(generateLevel('lobby', s));
      const b = JSON.stringify(generateLevel('lobby', s));
      expect(a).toBe(b);
      sizes.push(a.length);
    }
    const distinct = new Set(seeds.map((s) => JSON.stringify(generateLevel('lobby', s)))).size;
    console.log(`[determinism] ${seeds.length} seeds × 2 runs identical; ${distinct} distinct layouts; ${summary('JSON bytes', sizes)}`);
    expect(distinct).toBe(seeds.length);
  });

  it('stub floors fall back to a built generator; the floor id is kept', () => {
    const L = generateLevel('rooms', 5);
    expect(L.floor).toBe('rooms');
    expect(L.rooms.length).toBeGreaterThan(10);
  });
});

describe(`level generator: fairness over ${SEEDS} seeds`, () => {
  it('SPEC acceptance: reachability, loop through start, dead ends, hide spots, item spacing, exit distance, paths', () => {
    const rows: Fairness[] = [];
    const genMs: number[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const t0 = performance.now();
      const L = generateLevel('lobby', seed);
      genMs.push(performance.now() - t0);
      rows.push(measureFairness(L));
    }
    const col = <K extends keyof Fairness>(k: K): number[] => rows.map((r) => r[k] as unknown as number);
    const fails: string[] = [];
    for (const r of rows) {
      const bad: string[] = [];
      if (r.unreachableCells > 0) bad.push(`unreachable ${r.unreachableCells}/${r.walkableCells}`);
      if (r.loopCells < P.minLoopCells) bad.push(`loop ${r.loopCells} < ${P.minLoopCells}`);
      if (r.maxDeadEnd > P.maxDeadEnd) bad.push(`deadEnd ${r.maxDeadEnd} > ${P.maxDeadEnd}`);
      if (r.hideShort.length) bad.push(`hide ${r.hideShort.join(',')}`);
      if (r.hideRoomShort.length) bad.push(`hideRoom ${r.hideRoomShort.join(',')}`);
      if (r.maxHideDistM > P.maxHideDistanceM) bad.push(`hideDist ${r.maxHideDistM.toFixed(1)} > ${P.maxHideDistanceM}`);
      if (r.maxHide2DistM > P.maxHideDistanceM) bad.push(`hide2Dist ${r.maxHide2DistM.toFixed(1)} > ${P.maxHideDistanceM}`);
      if (r.guestRooms < P.guestRooms[0] || r.guestRooms > P.guestRooms[1]) bad.push(`guestRooms ${r.guestRooms}`);
      if (r.fuseCount !== P.fuses.count) bad.push(`fuses ${r.fuseCount}`);
      if (!(r.fuseMinSpacingM >= P.minItemSpacing)) bad.push(`fuseSpacing ${r.fuseMinSpacingM.toFixed(1)} < ${P.minItemSpacing}`);
      if (!(r.exitDistM >= P.minExitDistance)) bad.push(`exitDist ${r.exitDistM.toFixed(1)} < ${P.minExitDistance}`);
      if (!Number.isFinite(r.spawnPanelM) || !Number.isFinite(r.panelExitM) || !Number.isFinite(r.exitOutM)) bad.push(`path spawn→panel ${r.spawnPanelM} panel→exit ${r.panelExitM} exit→out ${r.exitOutM}`);
      if (!r.fusesReachable) bad.push('fuse unreachable');
      if (r.requiredSkipped.length) bad.push(`required skipped ${r.requiredSkipped.join(',')}`);
      if (bad.length) fails.push(`seed ${r.seed}: ${bad.join('; ')}`);
    }
    const lines = [
      `[fairness] seeds 1..${SEEDS}`,
      summary('generate ms', genMs),
      summary('walkable raster cells', col('walkableCells')),
      summary('unreachable cells', col('unreachableCells')),
      summary(`loop through start (cells, need ≥ ${P.minLoopCells})`, col('loopCells')),
      summary(`max dead-end depth (cells, need ≤ ${P.maxDeadEnd})`, col('maxDeadEnd')),
      summary(`hide spots per zone, smallest non-exempt zone (need ≥ ${P.minHideSpotsPerZone})`, col('minHidePerZone')),
      summary(`hide spots per room, smallest non-exempt room (need ≥ ${P.minHideSpotsPerZone})`, col('minHidePerRoom')),
      summary(`worst corridor→nearest hide spot walk (m, need ≤ ${P.maxHideDistanceM})`, col('maxHideDistM'), ''),
      summary(`worst any reachable cell→2nd-nearest hide spot walk (m, need ≤ ${P.maxHideDistanceM})`, col('maxHide2DistM'), ''),
      summary(`guest rooms (need ${P.guestRooms.join('..')})`, col('guestRooms')),
      summary(`fuse pairwise min path (m, need ≥ ${P.minItemSpacing})`, col('fuseMinSpacingM')),
      summary(`spawn→exit path (m, need ≥ ${P.minExitDistance})`, col('exitDistM')),
      summary('spawn→panel path (m)', col('spawnPanelM')),
      summary('panel→exit path (m)', col('panelExitM')),
      summary('path/straight spawn→panel', col('ratioSpawnPanel')),
      summary('path/straight panel→exit', col('ratioPanelExit')),
      `seeds with fuse spacing relaxed by the generator: ${rows.filter((r) => r.fuseRelaxed > 0).length}`,
      summary('generator attempts per seed', col('attempts')),
      `FAILING SEEDS: ${fails.length}${fails.length ? '\n  ' + fails.slice(0, 30).join('\n  ') : ''}`,
    ];
    console.log(lines.join('\n'));
    expect(fails).toEqual([]);
  }, 900_000);
});

describe(`level generator: dressing over ${SEEDS} seeds (signs, light boxes, hide exits, exit wayfinding)`, () => {
  it('no sign inside a prop, no emergency box on a sign, every hide exit fits the player, exit signs ≤ exitSignEvery cells apart', () => {
    const rows: Dressing[] = [];
    const escape: number[] = [];
    let stuck = 0, escChecked = 0;
    const r = TUNING.player.radius, h = TUNING.player.height;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const L = generateLevel('lobby', seed);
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
      if (!(d.maxSignGap <= P.exitSignEvery)) bad.push(`exit sign gap ${d.maxSignGap}`);
      if (bad.length) fails.push(`seed ${d.seed}: ${bad.join('; ')}`);
    }
    const col = (k: keyof Dressing): number[] => rows.map((x) => (Array.isArray(x[k]) ? (x[k] as unknown[]).length : Number(x[k])));
    console.log([
      `[dressing] seeds 1..${SEEDS}`,
      summary('sign faces inside a prop body', col('signsInProps')),
      summary('emergency light boxes on a sign', col('emergencyOnSigns')),
      summary(`hide exits overlapping a solid (capsule r ${r}, h ${h})`, col('hideExitOverlaps')),
      summary('hide spots', col('hideSpots')),
      `hide exits checked for escape (seeds 1..100): ${escChecked}; stuck (best of 8 directions < 0.5 m in 0.5 s): ${stuck}; ${summary('best escape (m)', escape)}`,
      summary('direction exit signs', col('directionSigns')),
      `seeds with the sign over the exit door: ${rows.filter((x) => x.exitDoorSign).length}/${rows.length}`,
      summary(`max corridor cells between exit signs on reception→exit and electrical→exit (need ≤ ${P.exitSignEvery})`, col('maxSignGap')),
      summary('door / wall signs skipped (slot taken)', col('doorSignsSkipped')),
      `FAILING SEEDS: ${fails.length}${fails.length ? '\n  ' + fails.slice(0, 30).join('\n  ') : ''}`,
    ].join('\n'));
    expect(stuck).toBe(0);
    expect(fails).toEqual([]);
  }, 900_000);
});

describe('fairness measurements catch planted violations', () => {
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
});
