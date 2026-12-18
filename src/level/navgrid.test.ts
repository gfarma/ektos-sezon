// NavGrid: locked doors gate paths (allowLocked lifts it, an opened locked door passes), paths stay walkable and
// are string-pulled, distances are never shorter than straight lines, randomPoint is deterministic, zoneAt.
import { describe, expect, it } from 'vitest';
import { MONSTERS, TUNING } from '../core/config';
import { Rng } from '../core/rng';
import type { Vec3 } from '../sim/types';
import { CollisionWorld } from './collision';
import { generateLevel } from './generator';
import { NavGrid } from './navgrid';
import { CELL, NAV, pointBoxDistXZ } from './catalog';

function bedroomCentre(L: ReturnType<typeof generateLevel>, roomId: string): Vec3 {
  const r = L.rooms.find((x) => x.id === roomId)!;
  const far = r.cells.slice(-2);
  const x = far.reduce((a, c) => a + (c[0] + 0.5) * CELL, 0) / far.length;
  const z = far.reduce((a, c) => a + (c[1] + 0.5) * CELL, 0) / far.length;
  return { x, y: 0, z };
}

describe('NavGrid', () => {
  it('a locked guest room is unreachable without allowLocked, reachable with it, and once the door is opened', () => {
    let checked = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const L = generateLevel('lobby', seed);
      const N = NavGrid.fromLayout(L, CollisionWorld.fromLayout(L));
      const d = L.doors.find((x) => x.lockedAtStart && x.label)!;
      const goal = N.nearestWalkable(bedroomCentre(L, `room:${d.label}`));
      const sp = L.spawn.players[0];
      expect(N.findPath(sp, goal)).toBeNull();
      expect(N.findPath(sp, goal, { allowLocked: true })).not.toBeNull();
      N.setDoorState(d.id, true, true);
      expect(N.findPath(sp, goal)).not.toBeNull();
      N.setDoorState(d.id, false, false);
      expect(N.findPath(sp, goal)).not.toBeNull();
      checked++;
    }
    expect(checked).toBe(10);
  }, 600_000);

  it('paths: walkable points, string-pulled, length ≥ straight line; stats over 50 seeds', () => {
    const ratios: number[] = [], pts: number[] = [], ms: number[] = [], expanded: number[] = [];
    for (let seed = 1; seed <= 50; seed++) {
      const L = generateLevel('lobby', seed);
      const N = NavGrid.fromLayout(L, CollisionWorld.fromLayout(L));
      const rng = new Rng(seed);
      for (let k = 0; k < 10; k++) {
        const a = N.randomPoint(rng), b = N.randomPoint(rng);
        const t0 = performance.now();
        const p = N.findPath(a, b);
        ms.push(performance.now() - t0);
        expanded.push(N.lastExpanded);
        if (!p) continue; // e.g. inside a locked room
        for (const q of p) expect(N.isWalkable(q) || N.passable(N.raster.at(q.x, q.z), true)).toBe(true);
        const len = p.reduce((acc, q, i) => (i ? acc + Math.hypot(q.x - p[i - 1].x, q.z - p[i - 1].z) : 0), 0);
        const straight = Math.hypot(a.x - b.x, a.z - b.z);
        expect(len + 1e-6).toBeGreaterThanOrEqual(straight);
        if (straight > 1) ratios.push(len / straight);
        pts.push(p.length);
      }
    }
    const st = (xs: number[]): string => `min ${Math.min(...xs).toFixed(2)} mean ${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)} max ${Math.max(...xs).toFixed(2)} (n=${xs.length})`;
    console.log(`[nav] path/straight ${st(ratios)}; points per path ${st(pts)}; findPath ms ${st(ms)}; expanded ${st(expanded)}`);
    expect(ratios.length).toBeGreaterThan(300);
  }, 600_000);

  it('randomPoint is deterministic and honours the filter; zoneAt reads the cell grid', () => {
    const L = generateLevel('lobby', 11);
    const N = NavGrid.fromLayout(L);
    const a = [0, 1, 2, 3, 4].map(() => 0).map((_, i) => N.randomPoint(new Rng(100 + i)));
    const b = [0, 1, 2, 3, 4].map(() => 0).map((_, i) => N.randomPoint(new Rng(100 + i)));
    expect(a).toEqual(b);
    const rng = new Rng(5);
    for (let k = 0; k < 20; k++) {
      const p = N.randomPoint(rng, (_p, zone) => zone === 'corridor');
      expect(N.zoneAt(p)?.zone).toBe('corridor');
      expect(N.isWalkable(p)).toBe(true);
    }
    expect(N.zoneAt({ x: -5, y: 0, z: -5 })).toBeNull();
    expect(N.zoneAt({ x: 1, y: 0, z: 1 })).toBeNull(); // margin cell is void
  }, 600_000);
});

describe('NavGrid: randomPoint keeps out of locked rooms; pool basins', () => {
  it('default randomPoint never lands in a room behind a locked door (nor outside the locked exit); includeLocked does', () => {
    let inLockedDefault = 0, inLockedIncl = 0, samples = 0, unlockedLater = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const L = generateLevel('lobby', seed);
      const N = NavGrid.fromLayout(L, CollisionWorld.fromLayout(L));
      const locked = new Set(L.rooms.filter((r) => { const d = L.doors.find((x) => x.id === `door:${r.number ?? r.id}`); return d?.lockedAtStart; }).map((r) => r.id));
      locked.add('exit_porch');
      const rng = new Rng(seed), rng2 = new Rng(seed);
      for (let k = 0; k < 200; k++) {
        samples++;
        if (locked.has(N.zoneAt(N.randomPoint(rng))!.room)) inLockedDefault++;
        if (locked.has(N.zoneAt(N.randomPoint(rng2, undefined, { includeLocked: true }))!.room)) inLockedIncl++;
      }
      // unlocking a door makes its room eligible again (the cache follows the locks)
      const d = L.doors.find((x) => x.lockedAtStart && x.label)!;
      N.setDoorState(d.id, false, false);
      const r3 = new Rng(99);
      for (let k = 0; k < 400; k++) if (N.zoneAt(N.randomPoint(r3))!.room === `room:${d.label}`) { unlockedLater++; break; }
    }
    console.log(`[nav] randomPoint over 20 seeds x 200: in a locked room / outside the exit: default ${inLockedDefault}/${samples}, includeLocked ${inLockedIncl}/${samples}; a room unlocked mid-round sampled again in ${unlockedLater}/20 seeds`);
    expect(inLockedDefault).toBe(0);
    expect(inLockedIncl).toBeGreaterThan(0); // the planted case: without the filter they are there
    expect(unlockedLater).toBeGreaterThan(10);
  }, 600_000);

  it('pool basin: not walkable, capsules stop at its edge, sight crosses the water', () => {
    let checked = 0, minGap = Infinity, entered = 0, losBlocked = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const L = generateLevel('pool', seed);
      const C = CollisionWorld.fromLayout(L);
      const N = NavGrid.fromLayout(L, C);
      const basin = L.cells.filter((c) => c.zone === 'pool_basin');
      expect(basin.length).toBeGreaterThan(4);
      for (const b of basin) expect(N.isWalkable({ x: (b.cx + 0.5) * CELL, y: 0, z: (b.cz + 0.5) * CELL })).toBe(false);
      // walk from the deck straight at the water from every side of the basin
      const xs = basin.map((b) => b.cx), zs = basin.map((b) => b.cz);
      const x0 = Math.min(...xs) * CELL, x1 = (Math.max(...xs) + 1) * CELL, z0 = Math.min(...zs) * CELL, z1 = (Math.max(...zs) + 1) * CELL;
      const mid = { x: (x0 + x1) / 2, z: (z0 + z1) / 2 };
      const starts = [{ x: mid.x, z: z0 - 1.2, dx: 0, dz: 1 }, { x: mid.x, z: z1 + 1.2, dx: 0, dz: -1 }, { x: x0 - 1.2, z: mid.z, dx: 1, dz: 0 }, { x: x1 + 1.2, z: mid.z, dx: -1, dz: 0 }];
      for (const s of starts) {
        let p = { x: s.x, y: 0, z: s.z };
        if (C.overlapsCapsule(p, 0.3, 1.75)) continue;
        for (let f = 0; f < 90; f++) p = C.moveCapsule(p, { x: s.dx * 0.1, y: 0, z: s.dz * 0.1 }, 0.3, 1.75).pos;
        const inside = p.x > x0 && p.x < x1 && p.z > z0 && p.z < z1;
        if (inside) entered++;
        const gap = Math.max(x0 - p.x, p.x - x1, z0 - p.z, p.z - z1);
        minGap = Math.min(minGap, gap);
        checked++;
      }
      // eye-height sight across the water (only the barrier could block it there): along both axes of the basin
      if (!C.lineOfSight({ x: mid.x, y: 1.6, z: z0 + 0.4 }, { x: mid.x, y: 1.6, z: z1 - 0.4 })) losBlocked++;
      if (!C.lineOfSight({ x: x0 + 0.4, y: 1.6, z: mid.z }, { x: x1 - 0.4, y: 1.6, z: mid.z })) losBlocked++;
    }
    console.log(`[collision] pool basin: ${checked} walks at the water from the deck; ended inside the basin: ${entered}; closest capsule centre to the edge ${minGap.toFixed(3)} m (radius 0.3); sight across the water blocked ${losBlocked}/20`);
    // planted: the same walk with the basin re-zoned as deck (no barrier) must end in the water
    const P = JSON.parse(JSON.stringify(generateLevel('pool', 1))) as ReturnType<typeof generateLevel>;
    const bc = P.cells.filter((c) => c.zone === 'pool_basin');
    for (const c of bc) c.zone = 'pool';
    const C2 = CollisionWorld.fromLayout(P);
    const bx0 = Math.min(...bc.map((c) => c.cx)) * CELL, bz0 = Math.min(...bc.map((c) => c.cz)) * CELL, bz1 = (Math.max(...bc.map((c) => c.cz)) + 1) * CELL;
    let q = { x: bx0 + 1.25, y: 0, z: bz0 - 1.2 };
    for (let f = 0; f < 90; f++) q = C2.moveCapsule(q, { x: 0, y: 0, z: 0.1 }, 0.3, 1.75).pos;
    console.log(`[collision] planted (basin as deck): the walk ends at z ${q.z.toFixed(2)}, basin z ${bz0}..${bz1}`);
    expect(q.z).toBeGreaterThan(bz0 + 1);
    expect(checked).toBeGreaterThan(20);
    expect(entered).toBe(0);
    expect(minGap).toBeGreaterThan(0.29);
    expect(losBlocked).toBe(0);
  }, 600_000);

  it('NAV.pathClearM covers the largest body that walks the paths (player and every monster in monsters.json)', () => {
    const radii = Object.entries(MONSTERS).filter(([k]) => !k.startsWith('_')).map(([k, m]) => [k, (m as { radius: number }).radius] as const);
    const largest = Math.max(TUNING.player.radius, ...radii.map(([, r]) => r));
    console.log(`[nav] pathClearM ${NAV.pathClearM}; radii: player ${TUNING.player.radius}, ${radii.map(([k, r]) => `${k} ${r}`).join(', ')}`);
    expect(radii.length).toBeGreaterThan(0);
    expect(NAV.pathClearM).toBeGreaterThanOrEqual(largest);
  });

  it('smoothed paths keep NAV.pathClearM from walls, props and the pool edge; raster-only smoothing (planted) cuts closer', () => {
    // every straight piece of every path (spawn -> patrol nodes, items, hide exits), sampled every 2 cm, against the
    // same static boxes the raster is built from; the first and last points are the caller's own (not the grid's)
    const solidsOf = (C: CollisionWorld): ReturnType<CollisionWorld['staticBoxes']> => C.staticBoxes();
    const measure = (N: NavGrid, L: ReturnType<typeof generateLevel>, solids: ReturnType<CollisionWorld['staticBoxes']>): { min: number; segs: number } => {
      let min = Infinity, segs = 0;
      const sp = L.spawn.players[0];
      const goals = [...L.patrol, ...L.items.map((i) => N.nearestWalkable(i.pos)), ...L.hideSpots.map((h) => N.nearestWalkable(h.exit))];
      for (const g of goals) {
        const p = N.findPath(sp, g, { allowLocked: true });
        if (!p || p.length < 4) continue;
        for (let i = 2; i < p.length - 1; i++) {
          const a = p[i - 1], b = p[i];
          const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.02));
          for (let k = 0; k <= n; k++) {
            const x = a.x + ((b.x - a.x) * k) / n, z = a.z + ((b.z - a.z) * k) / n;
            for (const s of solids) {
              if (Math.abs(s.cx - x) > 3 || Math.abs(s.cz - z) > 3) continue;
              min = Math.min(min, pointBoxDistXZ(x, z, s));
            }
          }
          segs++;
        }
      }
      return { min, segs };
    };
    const rows: string[] = [];
    let worst = Infinity, worstPlanted = Infinity, segs = 0;
    for (const [floor, seed] of [['pool', 164], ['pool', 2], ['lobby', 3], ['basement', 5], ['penthouse', 7]] as const) {
      const L = generateLevel(floor, seed);
      const C = CollisionWorld.fromLayout(L);
      const solids = solidsOf(C);
      const N = NavGrid.fromLayout(L, C);
      const a = measure(N, L, solids);
      N.clearanceSmoothing = false;
      const b = measure(N, L, solids);
      rows.push(`${floor}/${seed}: ${a.min.toFixed(3)} m over ${a.segs} segments (raster-only smoothing ${b.min.toFixed(3)} m)`);
      worst = Math.min(worst, a.min);
      worstPlanted = Math.min(worstPlanted, b.min);
      segs += a.segs;
    }
    console.log(`[nav] closest smoothed path point to a solid (need >= ${NAV.pathClearM} m): ${rows.join('; ')}`);
    expect(segs).toBeGreaterThan(500);
    expect(worst).toBeGreaterThanOrEqual(NAV.pathClearM - 1e-6);
    expect(worstPlanted).toBeLessThan(NAV.pathClearM); // the check can fail: without the clearance test paths cut closer
  }, 600_000);
});
