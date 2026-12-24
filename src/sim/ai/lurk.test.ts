import { describe, expect, it } from 'vitest';
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type { Vec3 } from '../types';
import { forward } from '../geom';
import { cover, findLurk, lurkQuality } from './lurk';

// a 10 x 10 room with walls at 0 and 10
const inside = (p: Vec3) => p.x > 0 && p.x < 10 && p.z > 0 && p.z < 10;
const collision = { lineOfSight: (_a: Vec3, b: Vec3) => inside(b) } as ICollisionWorld;
const nav = { isWalkable: (p: Vec3) => p.x > 0.3 && p.x < 9.7 && p.z > 0.3 && p.z < 9.7 } as INavGrid;

describe('lurk spots', () => {
  it('open floor is no cover; a wall is some; a corner is the best, facing out of it', () => {
    expect(cover(collision, { x: 5, y: 0, z: 5 }).n).toBe(0);
    expect(lurkQuality(0)).toBe(0);
    const wall = cover(collision, { x: 0.4, y: 0, z: 5 }), corner = cover(collision, { x: 0.4, y: 0, z: 0.4 });
    expect(wall.n).toBe(3);
    expect(corner.n).toBeGreaterThan(wall.n);
    expect(lurkQuality(corner.n)).toBeGreaterThan(lurkQuality(wall.n));
    const f = forward(corner.openYaw!);
    expect(f.x).toBeGreaterThan(0.5);
    expect(f.z).toBeGreaterThan(0.5);
    expect(lurkQuality(8)).toBe(0); // walled in: nothing to see it in
  });

  it('near a wall it goes to it; in the middle of the room there is nowhere to go', () => {
    const p = findLurk(nav, collision, { x: 1.8, y: 0, z: 1.8 })!;
    expect(cover(collision, p).n).toBeGreaterThanOrEqual(3);
    expect(findLurk(nav, collision, { x: 5, y: 0, z: 5 })).toBeNull();
  });
});
