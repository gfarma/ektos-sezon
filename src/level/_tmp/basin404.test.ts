import { it } from 'vitest';
import { generateLevel } from '../generator';
import { CollisionWorld } from '../collision';
import { NavGrid } from '../navgrid';
import { CELL, isBasinZone } from '../catalog';
it('basin404', () => {
  for (const seed of [404]) {
    const L = generateLevel('pool', seed);
    const N = NavGrid.fromLayout(L, CollisionWorld.fromLayout(L));
    const basinAt = (x: number, z: number): boolean => { const c = L.cells[Math.floor(z / CELL) * L.w + Math.floor(x / CELL)]; return !!c && isBasinZone(c.zone); };
    const sp = L.spawn.players[0];
    const goals = [...L.patrol.map((p) => ['patrol', p]), ...L.items.map((i) => [i.kind, N.nearestWalkable(i.pos)]), ...L.hideSpots.map((h) => ['hide ' + h.id, h.exit])] as Array<[string, { x: number; y: number; z: number }]>;
    for (const [name, g] of goals) {
      const p = N.findPath(sp, g, { allowLocked: true });
      if (!p) continue;
      for (let i = 0; i < p.length; i++) if (basinAt(p[i].x, p[i].z)) console.log('BASINPT', name, JSON.stringify(g), i, JSON.stringify(p[i]), p.length, 'walk', N.isWalkable(p[i]));
      for (let i = 1; i < p.length; i++) {
        const n = Math.ceil(Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z) / 0.1);
        for (let k = 0; k <= n; k++) { const x = p[i - 1].x + (p[i].x - p[i - 1].x) * k / n, z = p[i - 1].z + (p[i].z - p[i - 1].z) * k / n; if (basinAt(x, z)) { console.log('BASINSEG', name, JSON.stringify(p[i - 1]), JSON.stringify(p[i]), x.toFixed(3), z.toFixed(3)); break; } }
      }
    }
  }
});
