// Test double for INavGrid: a 0.5 m node grid over the layout, walkable where the cell is not void and a capsule of
// NAV_R clears the static boxes (walls, props). Door leaves are dynamic: closed doors are passable (bodies open them),
// locked doors block unless allowLocked. 8-connected A* (no corner cutting) + string-pulling smoothing.
import type { LevelLayout } from '../../level/layout';
import type { INavGrid } from '../../level/api';
import type { Rng } from '../../core/rng';
import type { EntityId, Vec3 } from '../types';
import { KIT } from '../../core/config';
import type { GridCollision } from './gridcollision';

const NAV_R = 0.34;
const STEP_UP = 0.25;
const NAV_H = 2.05; // tallest body (the Clerk): lintels above this do not block

export class GridNav implements INavGrid {
  readonly res: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly walk: Uint8Array;
  private readonly doorAt: Array<EntityId | null>;
  private readonly locked = new Map<EntityId, boolean>();
  private readonly walkList: number[] = [];

  constructor(private readonly layout: LevelLayout, collision: GridCollision, res = 0.5) {
    this.res = res;
    this.nx = Math.round((layout.w * KIT.cell) / res);
    this.nz = Math.round((layout.h * KIT.cell) / res);
    this.walk = new Uint8Array(this.nx * this.nz);
    this.doorAt = new Array(this.nx * this.nz).fill(null);
    const statics = collision.boxes.filter((b) => b.kind !== 'door' && b.max.y > STEP_UP && b.min.y < NAV_H);
    const doors = collision.boxes.filter((b) => b.kind === 'door');
    for (let iz = 0; iz < this.nz; iz++) for (let ix = 0; ix < this.nx; ix++) {
      const p = this.center(ix, iz);
      const z = this.zoneAt(p);
      if (!z) continue;
      let ok = true;
      for (const b of statics) {
        if (p.x < b.min.x - NAV_R || p.x > b.max.x + NAV_R || p.z < b.min.z - NAV_R || p.z > b.max.z + NAV_R) continue;
        const cx = Math.max(b.min.x, Math.min(p.x, b.max.x)), cz = Math.max(b.min.z, Math.min(p.z, b.max.z));
        if (Math.hypot(p.x - cx, p.z - cz) < NAV_R) { ok = false; break; }
      }
      if (!ok) continue;
      const i = iz * this.nx + ix;
      this.walk[i] = 1;
      this.walkList.push(i);
      for (const b of doors) {
        const cx = Math.max(b.min.x, Math.min(p.x, b.max.x)), cz = Math.max(b.min.z, Math.min(p.z, b.max.z));
        if (Math.hypot(p.x - cx, p.z - cz) < NAV_R) { this.doorAt[i] = b.door!; break; }
      }
    }
    for (const d of layout.doors) this.locked.set(d.id, d.lockedAtStart);
  }

  static fromLayout(layout: LevelLayout, collision: GridCollision): GridNav { return new GridNav(layout, collision); }

  private center(ix: number, iz: number): Vec3 { return { x: (ix + 0.5) * this.res, y: 0, z: (iz + 0.5) * this.res }; }
  private idx(p: Vec3): number {
    const ix = Math.floor(p.x / this.res), iz = Math.floor(p.z / this.res);
    if (ix < 0 || iz < 0 || ix >= this.nx || iz >= this.nz) return -1;
    return iz * this.nx + ix;
  }
  private passable(i: number, allowLocked: boolean): boolean {
    if (i < 0 || !this.walk[i]) return false;
    const d = this.doorAt[i];
    return !d || allowLocked || !this.locked.get(d);
  }

  private nearestIdx(p: Vec3, allowLocked: boolean): number {
    const i0 = this.idx(p);
    if (i0 >= 0 && this.passable(i0, allowLocked)) return i0;
    const ix0 = Math.floor(p.x / this.res), iz0 = Math.floor(p.z / this.res);
    let best = -1, bd = Infinity;
    for (let r = 1; r < 40; r++) {
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const ix = ix0 + dx, iz = iz0 + dz;
        if (ix < 0 || iz < 0 || ix >= this.nx || iz >= this.nz) continue;
        const i = iz * this.nx + ix;
        if (!this.passable(i, allowLocked)) continue;
        const c = this.center(ix, iz);
        const d = Math.hypot(c.x - p.x, c.z - p.z);
        if (d < bd) { bd = d; best = i; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  findPath(from: Vec3, to: Vec3, opts?: { allowLocked?: boolean; maxExpand?: number }): Vec3[] | null {
    const allow = !!opts?.allowLocked;
    const s = this.nearestIdx(from, allow), g = this.nearestIdx(to, allow);
    if (s < 0 || g < 0) return null;
    if (s === g) return [this.finalPoint(to, g)];
    const nodes = this.astar(s, g, allow, opts?.maxExpand ?? 20000);
    if (!nodes) return null;
    const pts = nodes.map((i) => this.center(i % this.nx, Math.floor(i / this.nx)));
    const out: Vec3[] = [];
    let cur = 0;
    while (cur < pts.length - 1) {
      let j = pts.length - 1;
      while (j > cur + 1 && !this.clear(pts[cur], pts[j], allow)) j--;
      out.push(pts[j]);
      cur = j;
    }
    out[out.length - 1] = this.finalPoint(to, g);
    return out;
  }

  private finalPoint(to: Vec3, g: number): Vec3 {
    return this.idx(to) === g ? { x: to.x, y: 0, z: to.z } : this.center(g % this.nx, Math.floor(g / this.nx));
  }

  private clear(a: Vec3, b: Vec3, allow: boolean): boolean {
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.ceil(d / (this.res * 0.25)));
    for (let k = 1; k < n; k++) {
      const t = k / n;
      const i = this.idx({ x: a.x + (b.x - a.x) * t, y: 0, z: a.z + (b.z - a.z) * t });
      if (!this.passable(i, allow)) return false;
    }
    return true;
  }

  private astar(s: number, g: number, allow: boolean, maxExpand: number): number[] | null {
    const n = this.nx * this.nz;
    const gs = new Float64Array(n).fill(Infinity);
    const from = new Int32Array(n).fill(-1);
    const closed = new Uint8Array(n);
    const gx = g % this.nx, gz = Math.floor(g / this.nx);
    const h = (i: number) => {
      const dx = Math.abs((i % this.nx) - gx), dz = Math.abs(Math.floor(i / this.nx) - gz);
      return (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)) * this.res;
    };
    const heap = new MinHeap();
    gs[s] = 0;
    heap.push(s, h(s));
    let expanded = 0;
    while (heap.size) {
      const cur = heap.pop();
      if (cur === g) break;
      if (closed[cur]) continue;
      closed[cur] = 1;
      if (++expanded > maxExpand) return null;
      const cx = cur % this.nx, cz = Math.floor(cur / this.nx);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const x = cx + dx, z = cz + dz;
        if (x < 0 || z < 0 || x >= this.nx || z >= this.nz) continue;
        const ni = z * this.nx + x;
        if (closed[ni] || !this.passable(ni, allow)) continue;
        if (dx && dz && (!this.passable(cz * this.nx + x, allow) || !this.passable(z * this.nx + cx, allow))) continue;
        const ng = gs[cur] + (dx && dz ? Math.SQRT2 : 1) * this.res;
        if (ng < gs[ni]) { gs[ni] = ng; from[ni] = cur; heap.push(ni, ng + h(ni)); }
      }
    }
    if (from[g] < 0) return null;
    const out: number[] = [];
    for (let c = g; c !== -1; c = from[c]) out.push(c);
    return out.reverse();
  }

  pathDistance(from: Vec3, to: Vec3): number {
    const p = this.findPath(from, to);
    if (!p) return Infinity;
    let l = 0, prev = from;
    for (const q of p) { l += Math.hypot(q.x - prev.x, q.z - prev.z); prev = q; }
    return l;
  }

  nearestWalkable(p: Vec3): Vec3 {
    const i0 = this.idx(p);
    if (i0 >= 0 && this.passable(i0, true)) return { x: p.x, y: 0, z: p.z };
    const i = this.nearestIdx(p, true);
    return i < 0 ? { x: p.x, y: 0, z: p.z } : this.center(i % this.nx, Math.floor(i / this.nx));
  }

  isWalkable(p: Vec3): boolean { return this.passable(this.idx(p), false); }

  randomPoint(rng: Rng, filter?: (p: Vec3, zone: string, room: string) => boolean): Vec3 {
    const pick = (i: number) => this.center(i % this.nx, Math.floor(i / this.nx));
    for (let k = 0; k < 64; k++) {
      const p = pick(rng.pick(this.walkList));
      const z = this.zoneAt(p)!;
      if (!filter || filter(p, z.zone, z.room)) return p;
    }
    for (const i of this.walkList) {
      const p = pick(i);
      const z = this.zoneAt(p)!;
      if (!filter || filter(p, z.zone, z.room)) return p;
    }
    return pick(this.walkList[0]);
  }

  zoneAt(p: Vec3): { zone: string; room: string } | null {
    const cx = Math.floor(p.x / KIT.cell), cz = Math.floor(p.z / KIT.cell);
    if (cx < 0 || cz < 0 || cx >= this.layout.w || cz >= this.layout.h) return null;
    const c = this.layout.cells[cz * this.layout.w + cx];
    return c.zone === 'void' ? null : { zone: c.zone, room: c.room };
  }

  setDoorState(id: EntityId, _open: boolean, locked: boolean): void { this.locked.set(id, locked); }
}

class MinHeap {
  private k: number[] = [];
  private v: number[] = [];
  get size(): number { return this.k.length; }
  push(key: number, val: number): void {
    const k = this.k, v = this.v;
    k.push(key); v.push(val);
    let i = k.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (v[p] <= v[i]) break;
      [k[p], k[i]] = [k[i], k[p]]; [v[p], v[i]] = [v[i], v[p]];
      i = p;
    }
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = k[0];
    const lk = k.pop()!, lv = v.pop()!;
    if (k.length) {
      k[0] = lk; v[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < k.length && v[l] < v[m]) m = l;
        if (r < k.length && v[r] < v[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]]; [v[m], v[i]] = [v[i], v[m]];
        i = m;
      }
    }
    return top;
  }
}
