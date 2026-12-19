// CollisionWorld: fast moves never end inside or beyond a wall (with a planted tunnelling build that must be
// caught), LOS through walls / closed / open doors, occluder counts, raycast normals.
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../sim/types';
import { CollisionWorld } from './collision';
import { generateLevel } from './generator';
import type { LevelLayout } from './layout';
import { CELL, edgeFrame } from './catalog';

const R = 0.3, H = 1.75, DT = 1 / 30, SPEED = 10;

interface RunStats { moves: number; inside: number; crossed: number; minClear: number }

/** Run capsules from walkable cell centres in 8 directions at SPEED for 1.5 s; count overlaps and wall crossings. */
function runMoves(L: LevelLayout, C: CollisionWorld): RunStats {
  const st: RunStats = { moves: 0, inside: 0, crossed: 0, minClear: Infinity };
  const dirs = Array.from({ length: 8 }, (_, k) => [Math.cos((k * Math.PI) / 4), Math.sin((k * Math.PI) / 4)]);
  for (const c of L.cells) {
    if (c.zone === 'void' || (c.cx + c.cz) % 3 !== 0) continue;
    const start = { x: (c.cx + 0.5) * CELL, y: 0, z: (c.cz + 0.5) * CELL };
    if (C.overlapsCapsule(start, R, H)) continue;
    for (const [dx, dz] of dirs) {
      let p: Vec3 = start;
      for (let f = 0; f < 45; f++) {
        const q = C.moveCapsule(p, { x: dx * SPEED * DT, y: 0, z: dz * SPEED * DT }, R, H).pos;
        st.moves++;
        if (C.overlapsCapsule(q, R, H)) st.inside++;
        // a crossing = the straight segment between consecutive feet positions passes through a solid at knee height
        if (!C.lineOfSight({ x: p.x, y: 0.5, z: p.z }, { x: q.x, y: 0.5, z: q.z })) st.crossed++;
        p = q;
      }
    }
  }
  return st;
}

describe('CollisionWorld', () => {
  it('10 m/s moves never end inside or beyond a wall (20 seeds); a planted tunnelling build is caught', () => {
    const totals: RunStats = { moves: 0, inside: 0, crossed: 0, minClear: Infinity };
    const buildMs: number[] = [];
    for (let seed = 1; seed <= 20; seed++) {
      const L = generateLevel('lobby', seed);
      const t0 = performance.now();
      const C = CollisionWorld.fromLayout(L);
      buildMs.push(performance.now() - t0);
      const s = runMoves(L, C);
      totals.moves += s.moves; totals.inside += s.inside; totals.crossed += s.crossed;
    }
    // planted: sub-steps 20 radii long (6 m) → walls are tunnelled
    const L = generateLevel('lobby', 1);
    const bad = CollisionWorld.fromLayout(L);
    bad.stepFraction = 20;
    const planted = runMoves(L, bad);
    console.log(`[collision] ${totals.moves} moves at ${SPEED} m/s: inside ${totals.inside}, wall crossings ${totals.crossed}; build ms ${Math.min(...buildMs).toFixed(1)}..${Math.max(...buildMs).toFixed(1)}`);
    console.log(`[collision][planted stepFraction=20] ${planted.moves} moves: inside ${planted.inside}, crossings ${planted.crossed}`);
    expect(totals.moves).toBeGreaterThan(10000);
    expect(totals.inside).toBe(0);
    expect(totals.crossed).toBe(0);
    expect(planted.inside + planted.crossed).toBeGreaterThan(0);
  }, 1_200_000);

  it('LOS: blocked by a wall and a closed door, clear through an open door; occluders count walls', () => {
    const L = generateLevel('lobby', 4);
    const C = CollisionWorld.fromLayout(L);
    const d = L.doors.find((x) => x.label && !x.id.endsWith('b'))!;
    const f = edgeFrame(d.cx, d.cz, d.side);
    const a = { x: d.pos.x + f.nx * 1.0, y: 1.2, z: d.pos.z + f.nz * 1.0 };
    const b = { x: d.pos.x - f.nx * 1.0, y: 1.2, z: d.pos.z - f.nz * 1.0 };
    C.setDoorOpen(d.id, false);
    const closed = C.lineOfSight(a, b), occClosed = C.occluders(a, b);
    C.setDoorOpen(d.id, true);
    const open = C.lineOfSight(a, b), occOpen = C.occluders(a, b);
    // through the solid wall beside the doorway (1.0 m along the edge from the door centre)
    const wa = { x: a.x + f.tx * 1.0, y: 1.2, z: a.z + f.tz * 1.0 }, wb = { x: b.x + f.tx * 1.0, y: 1.2, z: b.z + f.tz * 1.0 };
    const wall = C.lineOfSight(wa, wb), occWall = C.occluders(wa, wb);
    // across two parallel walls: 1 cell beyond b
    const wc = { x: wb.x - f.nx * CELL, y: 1.2, z: wb.z - f.nz * CELL };
    const occTwo = C.occluders(wa, wc);
    console.log(`[los] ${d.id}: closed LOS ${closed} (occ ${occClosed}), open LOS ${open} (occ ${occOpen}), wall LOS ${wall} (occ ${occWall}), two cells occ ${occTwo}`);
    expect(closed).toBe(false);
    expect(occClosed).toBe(1);
    expect(open).toBe(true);
    expect(occOpen).toBe(0);
    expect(wall).toBe(false);
    expect(occWall).toBe(1);
    expect(occTwo).toBeGreaterThanOrEqual(1);
  }, 600_000);

  it('rays aimed down / up stop at the floor and the ceiling: no ray endpoint leaves [0, wallH] (planted: planes off)', () => {
    interface Sweep { rays: number; down: number; downHit: number; up: number; upHit: number; outside: number; minY: number; maxY: number; losUnder: number }
    const sweep = (L: LevelLayout, C: CollisionWorld): Sweep => {
      const s: Sweep = { rays: 0, down: 0, downHit: 0, up: 0, upHit: 0, outside: 0, minY: Infinity, maxY: -Infinity, losUnder: 0 };
      const wallH = 2.8;
      for (const c of L.cells) {
        if (c.zone === 'void' || (c.cx + c.cz) % 4 !== 0) continue;
        const o = { x: (c.cx + 0.5) * CELL, y: 1.62, z: (c.cz + 0.5) * CELL };
        if (C.overlapsCapsule({ ...o, y: 0 }, R, H)) continue;
        for (const el of [-90, -60, -30, -10, 10, 30, 60, 90]) {
          for (let az = 0; az < 8; az++) {
            const e = (el * Math.PI) / 180, a = (az * Math.PI) / 4;
            const dir = { x: Math.cos(e) * Math.cos(a), y: Math.sin(e), z: Math.cos(e) * Math.sin(a) };
            const h = C.raycast(o, dir, 30);
            s.rays++;
            if (el < 0) { s.down++; if (h) s.downHit++; } else { s.up++; if (h) s.upHit++; }
            // the client ping falls back to origin + dir * 30 when nothing is hit
            const p = h ? h.point : { x: o.x + dir.x * 30, y: o.y + dir.y * 30, z: o.z + dir.z * 30 };
            s.minY = Math.min(s.minY, p.y); s.maxY = Math.max(s.maxY, p.y);
            if (p.y < -1e-6 || p.y > wallH + 1e-6) s.outside++;
          }
        }
        // a point 3 m under the floor, 20 m away, must not be visible
        if (!C.lineOfSight(o, { x: o.x + 20, y: -3, z: o.z })) continue;
        s.losUnder++;
      }
      return s;
    };
    const tot: Sweep = { rays: 0, down: 0, downHit: 0, up: 0, upHit: 0, outside: 0, minY: Infinity, maxY: -Infinity, losUnder: 0 };
    for (const seed of [1, 2, 3, 4, 5]) {
      const L = generateLevel('lobby', seed);
      const s = sweep(L, CollisionWorld.fromLayout(L));
      tot.rays += s.rays; tot.down += s.down; tot.downHit += s.downHit; tot.up += s.up; tot.upHit += s.upHit; tot.outside += s.outside; tot.losUnder += s.losUnder;
      tot.minY = Math.min(tot.minY, s.minY); tot.maxY = Math.max(tot.maxY, s.maxY);
    }
    const L1 = generateLevel('lobby', 1);
    const bad = CollisionWorld.fromLayout(L1);
    bad.floorAndCeiling = false;
    const planted = sweep(L1, bad);
    console.log(`[rays] 5 seeds, ${tot.rays} rays from eye height: down ${tot.downHit}/${tot.down} hit, up ${tot.upHit}/${tot.up} hit, endpoints outside [0, 2.8]: ${tot.outside} (y ${tot.minY.toFixed(3)}..${tot.maxY.toFixed(3)}), LOS to a point under the floor: ${tot.losUnder}`);
    console.log(`[rays][planted floorAndCeiling=false] ${planted.rays} rays: down ${planted.downHit}/${planted.down} hit, endpoints outside: ${planted.outside} (min y ${planted.minY.toFixed(2)}), LOS under the floor: ${planted.losUnder}`);
    expect(tot.rays).toBeGreaterThan(1000);
    expect(tot.downHit).toBe(tot.down);
    expect(tot.upHit).toBe(tot.up);
    expect(tot.outside).toBe(0);
    expect(tot.losUnder).toBe(0);
    expect(planted.outside).toBeGreaterThan(0);
    expect(planted.losUnder).toBeGreaterThan(0);
    // straight down from the eye: the floor at 1.62 m, normal up
    const C1 = CollisionWorld.fromLayout(L1);
    const sp = L1.spawn.players[0];
    const hd = C1.raycast({ x: sp.x, y: 1.62, z: sp.z }, { x: 0, y: -1, z: 0 }, 25)!;
    const hu = C1.raycast({ x: sp.x, y: 1.62, z: sp.z }, { x: 0, y: 1, z: 0 }, 25)!;
    expect(hd.dist).toBeCloseTo(1.62, 5);
    expect(hd.normal.y).toBe(1);
    expect(hu.point.y).toBeCloseTo(2.8, 5);
    expect(hu.normal.y).toBe(-1);
    expect(C1.occluders({ x: sp.x, y: 1.6, z: sp.z }, { x: sp.x, y: -1, z: sp.z })).toBe(1);
  }, 600_000);

  it('raycast hits the nearest surface with a normal facing the ray; spawn capsules are clear', () => {
    const L = generateLevel('lobby', 9);
    const C = CollisionWorld.fromLayout(L);
    const sp = L.spawn.players[0];
    let hits = 0;
    for (let k = 0; k < 16; k++) {
      const dir = { x: Math.cos(k * 0.39), y: 0, z: Math.sin(k * 0.39) };
      const h = C.raycast({ x: sp.x, y: 1.5, z: sp.z }, dir, 60);
      if (!h) continue;
      hits++;
      expect(h.normal.x * dir.x + h.normal.z * dir.z).toBeLessThanOrEqual(1e-6);
      expect(Math.hypot(h.point.x - sp.x, h.point.z - sp.z)).toBeCloseTo(h.dist, 3);
    }
    expect(hits).toBe(16);
    for (const p of L.spawn.players) expect(C.overlapsCapsule(p, R, H)).toBe(false);
    expect(C.overlapsCapsule(L.spawn.monster, 0.34, 2.05)).toBe(false);
  }, 600_000);
});

describe('CollisionWorld: open door leaves (the client view puts them in)', () => {
  // a leaf box (as LevelView makes it) standing in the open start hall, 1 m ahead of the spawn, across the way (+X)
  const L = generateLevel('lobby', 4);
  const d = L.doors.find((x) => x.label && !x.id.endsWith('b'))!;
  const sp = L.spawn.players[0];
  const leaf = { cx: sp.x + 1.0, cy: 1.05, cz: sp.z, hx: 0.48, hy: 1.04, hz: 0.06, yaw: Math.PI / 2, tag: 'door' as const, ref: d.id };
  const distToLeaf = (p: Vec3): number => {
    const c = Math.cos(leaf.yaw), s = Math.sin(leaf.yaw), dx = p.x - leaf.cx, dz = p.z - leaf.cz;
    const lx = dx * c - dz * s, lz = dx * s + dz * c;
    return Math.hypot(Math.max(0, Math.abs(lx) - leaf.hx), Math.max(0, Math.abs(lz) - leaf.hz));
  };
  /** walk 2 m toward +X through where the leaf stands: the closest the capsule axis (the camera) comes to it */
  const walk = (C: CollisionWorld): number => {
    let p: Vec3 = { ...sp };
    let minDist = Infinity;
    for (let k = 0; k < 40; k++) { p = C.moveCapsule(p, { x: 0.05, y: 0, z: 0 }, R, H).pos; minDist = Math.min(minDist, distToLeaf(p)); }
    return minDist;
  };
  it('a standing leaf stops the capsule a radius away (the camera never enters it); none set or the door shut: it walks through', () => {
    const C = CollisionWorld.fromLayout(L);
    C.setDoorOpen(d.id, true);
    C.setDoorLeaves(d.id, [leaf]);
    const withLeaf = walk(C);
    const planted = CollisionWorld.fromLayout(L); // the wave-3 client: no leaves
    planted.setDoorOpen(d.id, true);
    const without = walk(planted);
    const shut = CollisionWorld.fromLayout(L);
    shut.setDoorLeaves(d.id, [leaf]);
    shut.setDoorOpen(d.id, false);
    const shutWalk = walk(shut);
    console.log(`[leaves] camera's closest approach to the open leaf: ${withLeaf.toFixed(3)} m with the leaf set, ${without.toFixed(3)} m without (planted), ${shutWalk.toFixed(3)} m with its door shut (the leaf is in the doorway then)`);
    expect(withLeaf).toBeGreaterThanOrEqual(R - 0.01);
    expect(without).toBe(0);
    expect(shutWalk).toBe(0);
  });
  it('a leaf opened onto a body does not push it (it walks out), never blocks rays', () => {
    const C = CollisionWorld.fromLayout(L);
    C.setDoorOpen(d.id, true);
    C.setDoorLeaves(d.id, [leaf]);
    const inLeaf = { x: leaf.cx, y: 0, z: leaf.cz };
    const stay = C.moveCapsule(inLeaf, { x: 0, y: 0, z: 0 }, R, H).pos;
    const out = C.moveCapsule(inLeaf, { x: -0.2, y: 0, z: 0 }, R, H).pos;
    const a = { x: leaf.cx - 0.8, y: 1.2, z: leaf.cz }, b = { x: leaf.cx + 0.8, y: 1.2, z: leaf.cz };
    const los = C.lineOfSight(a, b), losBase = CollisionWorld.fromLayout(L).lineOfSight(a, b);
    console.log(`[leaves] standing in the leaf: moved ${Math.hypot(stay.x - inLeaf.x, stay.z - inLeaf.z).toFixed(3)} m by it; walking out moved ${Math.hypot(out.x - inLeaf.x, out.z - inLeaf.z).toFixed(3)} m; a ray through the leaf clear ${los} (without it ${losBase})`);
    expect(Math.hypot(stay.x - inLeaf.x, stay.z - inLeaf.z)).toBeLessThan(1e-6);
    expect(Math.hypot(out.x - inLeaf.x, out.z - inLeaf.z)).toBeGreaterThan(0.15);
    expect(losBase).toBe(true);
    expect(los).toBe(true);
  });
});
