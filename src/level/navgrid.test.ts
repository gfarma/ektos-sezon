// NavGrid: locked doors gate paths (allowLocked lifts it, an opened locked door passes), paths stay walkable and
// are string-pulled, distances are never shorter than straight lines, randomPoint is deterministic, zoneAt.
import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import type { Vec3 } from '../sim/types';
import { CollisionWorld } from './collision';
import { generateLevel } from './generator';
import { NavGrid } from './navgrid';
import { CELL } from './catalog';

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
  });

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
  }, 120_000);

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
  });
});
