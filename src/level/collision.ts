// Level collision (pure, Node + browser): analytic boxes from the layout (half-walls with openings, pillars, prop
// collision boxes) merged into two BVHs (architecture, props) with three-mesh-bvh; doors are dynamic boxes kept
// outside the BVH. Capsule movement follows three-mesh-bvh's characterMovement example (shapecast the capsule,
// push out of every triangle closer than the radius, iterate) but resolves only horizontally: floors are flat at
// y = 0. Moves are split into sub-steps no longer than half the radius, so no wall can be tunnelled.
// Rays (raycast, lineOfSight, occluders) also stop at the floor plane y = 0 and the ceiling plane y = WALL_H, so a
// ray aimed down or up never leaves the level.
// Pool basins are barrier boxes: capsules stop at the basin's edge (exact 2D pass), the walk raster keeps clear of it,
// but they are not in the ray BVHs: sight, rays and sound cross the water.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { EntityId, Vec3 } from '../sim/types';
import type { CapsuleMoveResult, ICollisionWorld, RayHit } from './api';
import type { LevelLayout } from './layout';
import { CELL, NAV, WALL_H, architectureBoxes, basinBarrierBoxes, cellAt, doorSlab, pointBoxDistXZ, propBoxes, type SolidBox } from './catalog';

interface DynDoor { id: EntityId; box: SolidBox; open: boolean }
const NO_BOXES: SolidBox[] = [];

const _seg = new THREE.Line3();
const _triPt = new THREE.Vector3();
const _capPt = new THREE.Vector3();
const _box = new THREE.Box3();
const _ray = new THREE.Ray();
const _n = new THREE.Vector3();
const _v = new THREE.Vector3();

function boxesToGeometry(boxes: SolidBox[]): THREE.BufferGeometry {
  const pos = new Float32Array(boxes.length * 8 * 3);
  const idx = new Uint32Array(boxes.length * 36);
  // corner order: bit0 = +x, bit1 = +y, bit2 = +z
  const faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  boxes.forEach((b, k) => {
    const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
    for (let i = 0; i < 8; i++) {
      const lx = i & 1 ? b.hx : -b.hx, ly = i & 2 ? b.hy : -b.hy, lz = i & 4 ? b.hz : -b.hz;
      const o = (k * 8 + i) * 3;
      pos[o] = b.cx + lx * c + lz * s;
      pos[o + 1] = b.cy + ly;
      pos[o + 2] = b.cz - lx * s + lz * c;
    }
    let o = k * 36;
    for (const f of faces) {
      const v = f.map((i) => k * 8 + i);
      idx[o++] = v[0]; idx[o++] = v[1]; idx[o++] = v[2];
      idx[o++] = v[0]; idx[o++] = v[2]; idx[o++] = v[3];
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}

/** Ray vs oriented box (rotation about Y): entry/exit distances along a unit direction, or null. */
function rayBox(o: Vec3, d: Vec3, b: SolidBox): [number, number] | null {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const px = o.x - b.cx, pz = o.z - b.cz;
  const lo = [px * c - pz * s, o.y - b.cy, px * s + pz * c];
  const ld = [d.x * c - d.z * s, d.y, d.x * s + d.z * c];
  const h = [b.hx, b.hy, b.hz];
  let t0 = -Infinity, t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(ld[a]) < 1e-12) {
      if (lo[a] < -h[a] || lo[a] > h[a]) return null;
      continue;
    }
    let ta = (-h[a] - lo[a]) / ld[a], tb = (h[a] - lo[a]) / ld[a];
    if (ta > tb) { const t = ta; ta = tb; tb = t; }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

export class CollisionWorld implements ICollisionWorld {
  /** Sub-step length as a fraction of the capsule radius (tests may raise it to plant a tunnelling bug). */
  stepFraction = 0.5;
  /** Floor (y = 0) and ceiling (y = WALL_H) planes stop rays (tests switch them off to plant the old bug). */
  floorAndCeiling = true;
  readonly archBoxes: SolidBox[];
  readonly propBoxes: SolidBox[];
  /** pool basins: stop bodies, not rays */
  readonly barrierBoxes: SolidBox[];
  private readonly archBvh: MeshBVH;
  private readonly propBvh: MeshBVH | null;
  private readonly doors: DynDoor[] = [];
  private readonly doorById = new Map<EntityId, DynDoor>();
  /** open door leaves (only where a view put them: LevelView.bindCollision on the client) */
  private readonly leaves = new Map<EntityId, SolidBox[]>();
  /** leaves the current move started inside (a door opened onto the body): they do not push it out */
  private leafSkip: Set<SolidBox> | null = null;
  private readonly buckets: Map<number, SolidBox[]> = new Map();
  private readonly w: number;
  private readonly h: number;

  static fromLayout(layout: LevelLayout): CollisionWorld { return new CollisionWorld(layout); }

  private constructor(layout: LevelLayout) {
    this.w = layout.w;
    this.h = layout.h;
    this.archBoxes = architectureBoxes(layout);
    this.propBoxes = layout.props.flatMap((p) => propBoxes(p));
    this.barrierBoxes = basinBarrierBoxes(layout);
    this.archBvh = new MeshBVH(boxesToGeometry(this.archBoxes));
    this.propBvh = this.propBoxes.length ? new MeshBVH(boxesToGeometry(this.propBoxes)) : null;
    for (const d of layout.doors) {
      const c = cellAt(layout, d.cx, d.cz);
      if (!c) continue;
      const box = doorSlab(d, c.edges[d.side]);
      if (!box) continue;
      const dd: DynDoor = { id: d.id, box, open: d.openAtStart };
      this.doors.push(dd);
      this.doorById.set(d.id, dd);
    }
    for (const b of [...this.archBoxes, ...this.propBoxes, ...this.barrierBoxes]) this.bucketBox(b);
  }

  private bucketBox(b: SolidBox): void {
    const r = Math.hypot(b.hx, b.hz) + 0.5;
    const x0 = Math.floor((b.cx - r) / CELL), x1 = Math.floor((b.cx + r) / CELL);
    const z0 = Math.floor((b.cz - r) / CELL), z1 = Math.floor((b.cz + r) / CELL);
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const k = this.bucketKey(x, z);
      let l = this.buckets.get(k);
      if (!l) { l = []; this.buckets.set(k, l); }
      l.push(b);
    }
  }
  private bucketKey(cx: number, cz: number): number { return (cz + 2) * (this.w + 4) + (cx + 2); }
  private near(x: number, z: number): SolidBox[] {
    return this.buckets.get(this.bucketKey(Math.floor(x / CELL), Math.floor(z / CELL))) ?? [];
  }

  /** Closed door boxes (for debug / navgrid). */
  closedDoors(): SolidBox[] { return this.doors.filter((d) => !d.open).map((d) => d.box); }
  isDoorOpen(id: EntityId): boolean { return this.doorById.get(id)?.open ?? false; }

  setDoorOpen(id: EntityId, open: boolean): void {
    const d = this.doorById.get(id);
    if (d) d.open = open;
  }

  /**
   * The leaves of a door where they rest when it is open (world boxes, padded), or null. They stop capsules only while
   * their door is open (so a leaf never comes into the camera), never push a capsule that already stands in them (a
   * door opened onto someone) and never block rays: sight, sound and the host's own checks are unchanged (the host's
   * world has no leaves, so it accepts every move the client's allows). Set by the level view on the client.
   */
  setDoorLeaves(id: EntityId, boxes: SolidBox[] | null): void {
    if (boxes && boxes.length) this.leaves.set(id, boxes);
    else this.leaves.delete(id);
  }
  /** The leaf boxes that stand now (open doors). */
  openLeafBoxes(): SolidBox[] {
    const out: SolidBox[] = [];
    for (const [id, list] of this.leaves) if (this.doorById.get(id)?.open) out.push(...list);
    return out;
  }
  private activeLeaves(x: number, z: number, reach: number): SolidBox[] {
    if (!this.leaves.size) return NO_BOXES;
    let out: SolidBox[] | null = null;
    for (const [id, list] of this.leaves) {
      if (!this.doorById.get(id)?.open) continue;
      for (const b of list) {
        if (this.leafSkip?.has(b)) continue;
        if (Math.abs(b.cx - x) > reach + b.hx + b.hz || Math.abs(b.cz - z) > reach + b.hx + b.hz) continue;
        (out ??= []).push(b);
      }
    }
    return out ?? NO_BOXES;
  }

  moveCapsule(pos: Vec3, delta: Vec3, radius: number, height: number): CapsuleMoveResult {
    const x = pos.x, z = pos.z;
    const len = Math.hypot(delta.x, delta.z);
    const maxStep = Math.max(0.01, radius * this.stepFraction);
    const steps = Math.max(1, Math.ceil(len / maxStep));
    // leaves the body already stands in do not push it (it walks out of them; they stop it once it is out)
    this.leafSkip = null;
    if (this.leaves.size) {
      for (const b of this.activeLeaves(x, z, radius)) if (b.cy - b.hy < height && b.cy + b.hy > 0 && pointBoxDistXZ(x, z, b) < radius) (this.leafSkip ??= new Set()).add(b);
    }
    try {
      return this.moveFrom(x, z, delta, radius, height, steps);
    } finally {
      this.leafSkip = null;
    }
  }

  private moveFrom(x: number, z: number, delta: Vec3, radius: number, height: number, steps: number): CapsuleMoveResult {
    const sx = delta.x / steps, sz = delta.z / steps;
    // resolve the start too (a client corrected into a wall, a door that closed on the player)
    [x, z] = this.resolve(x, z, radius, height);
    const x0 = x, z0 = z;
    for (let k = 0; k < steps; k++) {
      const px = x, pz = z;
      [x, z] = this.resolve(x + sx, z + sz, radius, height);
      // no valid spot (a slot narrower than the capsule): stay at the last valid position
      if (this.overlapsCapsule({ x, y: 0, z }, radius, height)) { x = px; z = pz; }
    }
    const blocked = Math.hypot(x - x0 - delta.x, z - z0 - delta.z) > 1e-4;
    return { pos: { x, y: 0, z }, grounded: true, blocked };
  }

  /** Push a vertical capsule (feet at y = 0) horizontally out of every solid within the radius. */
  private resolve(px: number, pz: number, r: number, h: number): [number, number] {
    let x = px, z = pz;
    const y0 = r, y1 = Math.max(r, h - r);
    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      // a capsule whose axis ended up inside a box (start positions only): out along the shallowest face
      for (const b of this.near(x, z)) {
        if (b.cy - b.hy >= h || b.cy + b.hy <= 0) continue;
        if (pointBoxDistXZ(x, z, b) > 0) continue;
        const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
        const dx = x - b.cx, dz = z - b.cz;
        const lx = dx * c - dz * s, lz = dx * s + dz * c;
        const px2 = b.hx - Math.abs(lx), pz2 = b.hz - Math.abs(lz);
        let nlx = 0, nlz = 0;
        if (px2 < pz2) nlx = (Math.sign(lx) || 1) * (px2 + r); else nlz = (Math.sign(lz) || 1) * (pz2 + r);
        x += nlx * c + nlz * s;
        z += -nlx * s + nlz * c;
        moved = true;
      }
      for (const bvh of this.propBvh ? [this.archBvh, this.propBvh] : [this.archBvh]) {
        _seg.start.set(x, y0, z);
        _seg.end.set(x, y1, z);
        _box.min.set(x - r, 0, z - r);
        _box.max.set(x + r, h, z + r);
        bvh.shapecast({
          intersectsBounds: (bb) => bb.intersectsBox(_box),
          intersectsTriangle: (tri) => {
            const d = tri.closestPointToSegment(_seg, _triPt, _capPt);
            if (d >= r) return false;
            const dy = _capPt.y - _triPt.y;
            const need = Math.sqrt(Math.max(0, r * r - dy * dy));
            let hx = _capPt.x - _triPt.x, hz = _capPt.z - _triPt.z;
            let hl = Math.hypot(hx, hz);
            if (hl < 1e-7) {
              tri.getNormal(_n);
              const nl = Math.hypot(_n.x, _n.z);
              if (nl < 1e-6) return false;
              hx = _n.x / nl; hz = _n.z / nl; hl = 0;
            } else { hx /= hl; hz /= hl; }
            const push = need - hl;
            if (push <= 1e-7) return false;
            x += hx * push;
            z += hz * push;
            _seg.start.x = _seg.end.x = x;
            _seg.start.z = _seg.end.z = z;
            _box.min.set(x - r, 0, z - r);
            _box.max.set(x + r, h, z + r);
            moved = true;
            return false;
          },
        });
      }
      for (const d of this.doors) {
        if (d.open) continue;
        const b = d.box;
        if (b.cy - b.hy >= h || b.cy + b.hy <= 0) continue;
        const dist = pointBoxDistXZ(x, z, b);
        if (dist >= r) continue;
        // closest point on the door rectangle (axis aligned) and push out along it
        const qx = Math.max(b.cx - b.hx, Math.min(b.cx + b.hx, x));
        const qz = Math.max(b.cz - b.hz, Math.min(b.cz + b.hz, z));
        let nx = x - qx, nz = z - qz;
        let nl = Math.hypot(nx, nz);
        if (nl < 1e-7) {
          // centre inside the slab: out through the thin axis
          if (b.hx < b.hz) { nx = Math.sign(x - b.cx) || 1; nz = 0; nl = 0; x = b.cx + nx * b.hx; }
          else { nz = Math.sign(z - b.cz) || 1; nx = 0; nl = 0; z = b.cz + nz * b.hz; }
        } else { nx /= nl; nz /= nl; }
        x += nx * (r - nl);
        z += nz * (r - nl);
        moved = true;
      }
      if (!moved) break;
    }
    return this.project(x, z, r, h);
  }

  /** Exact 2D finish: push the capsule (as a cylinder of radius r, height h) out of every box and closed door it
   *  still overlaps, with the same model as overlapsCapsule, so a resolved position never reports an overlap. */
  private project(px: number, pz: number, r: number, h: number): [number, number] {
    let x = px, z = pz;
    const eps = 2e-4;
    for (let iter = 0; iter < 12; iter++) {
      let moved = false;
      const list = this.near(x, z);
      const nd = this.doors.length;
      const lv = this.activeLeaves(x, z, r);
      for (let k = 0; k < list.length + nd + lv.length; k++) {
        let b: SolidBox;
        if (k < list.length) b = list[k];
        else if (k >= list.length + nd) b = lv[k - list.length - nd];
        else { const d = this.doors[k - list.length]; if (d.open) continue; b = d.box; }
        if (b.cy - b.hy >= h || b.cy + b.hy <= 0) continue;
        const dist = pointBoxDistXZ(x, z, b);
        if (dist >= r) continue;
        const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
        const dx = x - b.cx, dz = z - b.cz;
        const lx = dx * c - dz * s, lz = dx * s + dz * c;
        let qx = Math.max(-b.hx, Math.min(b.hx, lx)), qz = Math.max(-b.hz, Math.min(b.hz, lz));
        let nx = lx - qx, nz = lz - qz;
        const nl = Math.hypot(nx, nz);
        if (nl < 1e-9) {
          // inside the footprint: leave through the nearest face
          const px2 = b.hx - Math.abs(lx), pz2 = b.hz - Math.abs(lz);
          if (px2 < pz2) { qx = (Math.sign(lx) || 1) * b.hx; nx = Math.sign(lx) || 1; nz = 0; }
          else { qz = (Math.sign(lz) || 1) * b.hz; nz = Math.sign(lz) || 1; nx = 0; }
          const tx = qx + nx * (r + eps), tz = (nx ? lz : qz) + nz * (r + eps);
          const wx = nx ? tx : lx, wz = nz ? tz : lz;
          x = b.cx + wx * c + wz * s;
          z = b.cz - wx * s + wz * c;
        } else {
          nx /= nl; nz /= nl;
          const push = r - nl + eps;
          const wx = nx * push, wz = nz * push;
          x += wx * c + wz * s;
          z += -wx * s + wz * c;
        }
        moved = true;
      }
      if (!moved) break;
    }
    return [x, z];
  }

  overlapsCapsule(pos: Vec3, radius: number, height: number): boolean {
    const r = radius - 1e-3;
    const y0 = pos.y, y1 = pos.y + height;
    for (const b of this.near(pos.x, pos.z)) {
      if (b.cy - b.hy >= y1 || b.cy + b.hy <= y0) continue;
      if (pointBoxDistXZ(pos.x, pos.z, b) < r) return true;
    }
    for (const d of this.doors) {
      if (d.open) continue;
      if (pointBoxDistXZ(pos.x, pos.z, d.box) < r) return true;
    }
    for (const b of this.activeLeaves(pos.x, pos.z, radius)) {
      if (b.cy - b.hy >= y1 || b.cy + b.hy <= y0) continue;
      if (pointBoxDistXZ(pos.x, pos.z, b) < r) return true;
    }
    return false;
  }

  private firstHit(origin: Vec3, dir: Vec3, far: number): RayHit | null {
    _ray.origin.set(origin.x, origin.y, origin.z);
    _ray.direction.set(dir.x, dir.y, dir.z).normalize();
    let best: RayHit | null = null;
    for (const bvh of this.propBvh ? [this.archBvh, this.propBvh] : [this.archBvh]) {
      const hit = bvh.raycastFirst(_ray, THREE.DoubleSide, 1e-5, far);
      if (hit && (!best || hit.distance < best.dist)) {
        const n = hit.face ? _v.copy(hit.face.normal) : _v.set(0, 1, 0);
        if (n.dot(_ray.direction) > 0) n.negate();
        best = { dist: hit.distance, point: { x: hit.point.x, y: hit.point.y, z: hit.point.z }, normal: { x: n.x, y: n.y, z: n.z } };
      }
    }
    const d = { x: _ray.direction.x, y: _ray.direction.y, z: _ray.direction.z };
    for (const dd of this.doors) {
      if (dd.open) continue;
      const t = rayBox(origin, d, dd.box);
      if (!t || t[1] < 1e-5 || t[0] > far) continue;
      const tt = Math.max(t[0], 0);
      if (best && best.dist <= tt) continue;
      const p = { x: origin.x + d.x * tt, y: origin.y + d.y * tt, z: origin.z + d.z * tt };
      const b = dd.box;
      const ex = Math.abs(p.x - b.cx) / b.hx, ez = Math.abs(p.z - b.cz) / b.hz;
      const normal = ex > ez ? { x: Math.sign(p.x - b.cx), y: 0, z: 0 } : { x: 0, y: 0, z: Math.sign(p.z - b.cz) };
      best = { dist: tt, point: p, normal };
    }
    if (this.floorAndCeiling) {
      const t = this.planeHit(origin.y, d.y, far);
      if (t !== null && (!best || t < best.dist)) {
        best = { dist: t, point: { x: origin.x + d.x * t, y: d.y < 0 ? 0 : WALL_H, z: origin.z + d.z * t }, normal: { x: 0, y: d.y < 0 ? 1 : -1, z: 0 } };
      }
    }
    return best;
  }

  /** Distance along a unit direction to the floor (going down) or the ceiling (going up), or null. */
  private planeHit(oy: number, dy: number, far: number): number | null {
    if (dy < -1e-12 && oy > 0) { const t = -oy / dy; return t <= far ? t : null; }
    if (dy > 1e-12 && oy < WALL_H) { const t = (WALL_H - oy) / dy; return t <= far ? t : null; }
    return null;
  }

  lineOfSight(a: Vec3, b: Vec3): boolean {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return true;
    return this.firstHit(a, { x: dx / dist, y: dy / dist, z: dz / dist }, dist - 1e-4) === null;
  }

  raycast(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null {
    const l = Math.hypot(dir.x, dir.y, dir.z);
    if (l < 1e-9) return null;
    return this.firstHit(origin, { x: dir.x / l, y: dir.y / l, z: dir.z / l }, maxDist);
  }

  occluders(a: Vec3, b: Vec3, max = 4): number {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return 0;
    const d = { x: dx / dist, y: dy / dist, z: dz / dist };
    _ray.origin.set(a.x, a.y, a.z);
    _ray.direction.set(d.x, d.y, d.z);
    const ts: number[] = [];
    for (const h of this.archBvh.raycast(_ray, THREE.DoubleSide, 0, dist)) ts.push(h.distance);
    for (const dd of this.doors) {
      if (dd.open) continue;
      const t = rayBox(a, d, dd.box);
      if (!t || t[1] < 0 || t[0] > dist) continue;
      ts.push(Math.max(0, t[0]), Math.min(dist, t[1]));
    }
    if (this.floorAndCeiling) {
      // a segment that leaves the walkable volume crosses the floor or the ceiling slab
      if (a.y > 0 && b.y < 0) ts.push(a.y / (a.y - b.y) * dist);
      if (a.y < WALL_H && b.y > WALL_H) ts.push((WALL_H - a.y) / (b.y - a.y) * dist);
    }
    if (!ts.length) return 0;
    ts.sort((p, q) => p - q);
    // one occluder per cluster of surfaces (a wall = two back-to-back half-walls = up to 4 faces within 0.2 m)
    let n = 1;
    for (let i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] > 0.25) n++;
    return Math.min(max, n);
  }

  /** Static boxes in the nav height band (navgrid rasterisation), pool basin barriers included. */
  staticBoxes(): SolidBox[] {
    return [...this.archBoxes, ...this.propBoxes, ...this.barrierBoxes].filter((b) => b.cy + b.hy > NAV.bandMin && b.cy - b.hy < NAV.bandMax);
  }

  get gridSize(): { w: number; h: number } { return { w: this.w, h: this.h }; }
}
