// Minimal ICollisionWorld for unit tests: an axis-aligned box room with a floor at y = 0 and optional
// interior wall segments along Z. Not used at runtime.
import type { CapsuleMoveResult, ICollisionWorld, RayHit } from '../../level/api';
import type { EntityId, Vec3 } from '../../sim/types';

export class BoxRoomWorld implements ICollisionWorld {
  calls = 0;
  constructor(public minX = 0, public maxX = 10, public minZ = 0, public maxZ = 10, public wallsX: number[] = []) {}

  moveCapsule(pos: Vec3, delta: Vec3, radius: number): CapsuleMoveResult {
    this.calls++;
    let x = pos.x + delta.x, z = pos.z + delta.z, y = pos.y + delta.y;
    let blocked = false;
    const cx = Math.max(this.minX + radius, Math.min(this.maxX - radius, x));
    const cz = Math.max(this.minZ + radius, Math.min(this.maxZ - radius, z));
    if (cx !== x || cz !== z) blocked = true;
    x = cx; z = cz;
    for (const w of this.wallsX) {
      if (pos.x <= w - radius && x > w - radius) { x = w - radius; blocked = true; }
      if (pos.x >= w + radius && x < w + radius) { x = w + radius; blocked = true; }
    }
    let grounded = false;
    if (y <= 0) { y = 0; grounded = true; }
    return { pos: { x, y, z }, grounded, blocked };
  }

  overlapsCapsule(pos: Vec3, radius: number): boolean {
    return pos.x < this.minX + radius || pos.x > this.maxX - radius || pos.z < this.minZ + radius || pos.z > this.maxZ - radius;
  }

  lineOfSight(a: Vec3, b: Vec3): boolean {
    for (const w of this.wallsX) if ((a.x - w) * (b.x - w) < 0) return false;
    return true;
  }

  raycast(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null {
    let best: RayHit | null = null;
    for (const w of this.wallsX) {
      if (Math.abs(dir.x) < 1e-9) continue;
      const t = (w - origin.x) / dir.x;
      if (t > 0 && t <= maxDist && (!best || t < best.dist)) {
        best = { dist: t, point: { x: w, y: origin.y + dir.y * t, z: origin.z + dir.z * t }, normal: { x: -Math.sign(dir.x), y: 0, z: 0 } };
      }
    }
    return best;
  }

  occluders(a: Vec3, b: Vec3, max = 4): number {
    let n = 0;
    for (const w of this.wallsX) if ((a.x - w) * (b.x - w) < 0) n++;
    return Math.min(n, max);
  }

  setDoorOpen(_id: EntityId, _open: boolean): void { /* no doors */ }
}
