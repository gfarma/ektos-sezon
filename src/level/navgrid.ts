// Navigation grid (pure, Node + browser): the walkability raster of catalog.ts (NAV.res, solids in the height band
// [bandMin, bandMax] inflated by NAV.inflate, void cells blocked) built from the same boxes as the CollisionWorld.
// Doorways are gated cells: passable when the door is open or unlocked (the monster opens closed doors), a locked
// door blocks unless allowLocked. A* (8-connected, octile heuristic, no corner cutting) + line-of-sight string pulling.
import type { Rng } from '../core/rng';
import type { EntityId, Vec3 } from '../sim/types';
import type { INavGrid } from './api';
import type { CollisionWorld } from './collision';
import type { LevelLayout } from './layout';
import { CELL, Raster, cellAt, layoutRaster, stampGates, type SolidBox } from './catalog';

const SQRT2 = Math.SQRT2;

class Heap {
  ids = new Int32Array(1024);
  ks = new Float64Array(1024);
  size = 0;
  clear(): void { this.size = 0; }
  push(id: number, k: number): void {
    if (this.size === this.ids.length) {
      const ni = new Int32Array(this.ids.length * 2); ni.set(this.ids); this.ids = ni;
      const nk = new Float64Array(this.ks.length * 2); nk.set(this.ks); this.ks = nk;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.ks[p] <= k) break;
      this.ids[i] = this.ids[p]; this.ks[i] = this.ks[p];
      i = p;
    }
    this.ids[i] = id; this.ks[i] = k;
  }
  /** pops the min id (key in this.lastKey) */
  lastKey = 0;
  pop(): number {
    const top = this.ids[0];
    this.lastKey = this.ks[0];
    const n = --this.size;
    if (n > 0) {
      const lid = this.ids[n], lk = this.ks[n];
      let i = 0;
      while (true) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = lk;
        if (l < n && this.ks[l] < mk) { m = l; mk = this.ks[l]; }
        if (r < n && this.ks[r] < mk) m = r;
        if (m === i) break;
        this.ids[i] = this.ids[m]; this.ks[i] = this.ks[m];
        i = m;
      }
      this.ids[i] = lid; this.ks[i] = lk;
    }
    return top;
  }
}

export class NavGrid implements INavGrid {
  readonly res: number;
  readonly raster: Raster;
  private readonly layout: LevelLayout;
  private readonly doorOpen: Uint8Array;
  private readonly doorLocked: Uint8Array;
  private readonly doorIdx = new Map<EntityId, number>();
  private readonly g: Float64Array;
  private readonly from: Int32Array;
  private readonly stamp: Uint32Array;
  private readonly closed: Uint32Array;
  private gen = 0;
  private readonly heap = new Heap();
  private walkList: Int32Array | null = null;
  /** walkable cells reachable from the players' spawn with the current locks (randomPoint default), lazily rebuilt */
  private openList: Int32Array | null = null;
  /** expansions of the last findPath (debug / budget) */
  lastExpanded = 0;

  /** Build from a layout; `collision` (optional) supplies the exact static boxes it collides with. */
  static fromLayout(layout: LevelLayout, collision?: CollisionWorld | null): NavGrid { return new NavGrid(layout, collision ?? null); }

  private constructor(layout: LevelLayout, collision: CollisionWorld | null) {
    this.layout = layout;
    if (collision && typeof collision.staticBoxes === 'function') {
      const r = new Raster(layout.w, layout.h);
      r.markVoid(layout);
      for (const b of collision.staticBoxes()) r.stamp(b as SolidBox);
      stampGates(r, layout);
      this.raster = r;
    } else this.raster = layoutRaster(layout);
    this.res = this.raster.res;
    const n = this.raster.nx * this.raster.nz;
    this.g = new Float64Array(n);
    this.from = new Int32Array(n);
    this.stamp = new Uint32Array(n);
    this.closed = new Uint32Array(n);
    this.doorOpen = new Uint8Array(layout.doors.length);
    this.doorLocked = new Uint8Array(layout.doors.length);
    layout.doors.forEach((d, i) => {
      this.doorIdx.set(d.id, i);
      this.doorOpen[i] = d.openAtStart ? 1 : 0;
      this.doorLocked[i] = d.lockedAtStart ? 1 : 0;
    });
  }

  setDoorState(id: EntityId, open: boolean, locked: boolean): void {
    const i = this.doorIdx.get(id);
    if (i === undefined) return;
    if ((this.doorLocked[i] === 1) !== locked) this.openList = null;
    this.doorOpen[i] = open ? 1 : 0;
    this.doorLocked[i] = locked ? 1 : 0;
  }

  /** Passable raster cell. Gates follow the door: open or unlocked = passable; locked only with allowLocked. */
  passable(i: number, allowLocked = false): boolean {
    const r = this.raster;
    if (i < 0 || r.voids[i] !== 0 || r.block[i] !== 0) return false;
    const gt = r.gate[i];
    if (gt < 0) return true;
    return allowLocked || this.doorOpen[gt] === 1 || this.doorLocked[gt] === 0;
  }

  isWalkable(p: Vec3): boolean { return this.passable(this.raster.at(p.x, p.z)); }

  private nearestIndex(x: number, z: number, allowLocked: boolean, maxR = 4): number {
    const r = this.raster;
    const i0 = r.at(x, z);
    if (this.passable(i0, allowLocked)) return i0;
    const ix0 = Math.floor(x / r.res), iz0 = Math.floor(z / r.res);
    const R = Math.ceil(maxR / r.res);
    for (let ring = 1; ring <= R; ring++) {
      let best = -1, bd = Infinity;
      for (let dz = -ring; dz <= ring; dz++) {
        for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const ix = ix0 + dx, iz = iz0 + dz;
          if (ix < 0 || iz < 0 || ix >= r.nx || iz >= r.nz) continue;
          const i = iz * r.nx + ix;
          if (!this.passable(i, allowLocked)) continue;
          const d = (r.cx(ix) - x) ** 2 + (r.cz(iz) - z) ** 2;
          if (d < bd) { bd = d; best = i; }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  nearestWalkable(p: Vec3): Vec3 {
    const i = this.nearestIndex(p.x, p.z, false);
    if (i < 0) return { x: p.x, y: 0, z: p.z };
    if (i === this.raster.at(p.x, p.z)) return { x: p.x, y: 0, z: p.z };
    const c = this.raster.centre(i);
    return { x: c.x, y: 0, z: c.z };
  }

  zoneAt(p: Vec3): { zone: string; room: string } | null {
    const c = cellAt(this.layout, Math.floor(p.x / CELL), Math.floor(p.z / CELL));
    if (!c || c.zone === 'void') return null;
    return { zone: c.zone, room: c.room };
  }

  /** A random walkable point (not in a doorway). By default only where the players can walk from their spawn with the
   *  doors as they are locked now (no point inside a locked room, nor outside the locked exit); includeLocked = any. */
  randomPoint(rng: Rng, filter?: (p: Vec3, zone: string, room: string) => boolean, opts: { includeLocked?: boolean } = {}): Vec3 {
    if (!this.walkList) {
      const out: number[] = [];
      for (let i = 0; i < this.raster.block.length; i++) if (this.raster.isFree(i) && this.raster.gate[i] < 0) out.push(i);
      this.walkList = Int32Array.from(out);
    }
    if (!opts.includeLocked && !this.openList) {
      const sp = this.layout.spawn.players[0];
      const seen = sp ? this.reachable(sp, false) : null;
      const out = seen ? Array.from(this.walkList).filter((i) => seen[i] === 1) : [];
      this.openList = out.length ? Int32Array.from(out) : this.walkList;
    }
    const list = opts.includeLocked ? this.walkList : this.openList!;
    const at = (i: number): { p: Vec3; zone: string; room: string } => {
      const c = this.raster.centre(i);
      const cell = this.layout.cells[this.raster.cellOf[i]];
      return { p: { x: c.x, y: 0, z: c.z }, zone: cell.zone, room: cell.room };
    };
    for (let t = 0; t < 400; t++) {
      const e = at(list[rng.int(0, list.length - 1)]);
      if (!filter || filter(e.p, e.zone, e.room)) return e.p;
    }
    const start = rng.int(0, list.length - 1);
    for (let k = 0; k < list.length; k++) {
      const e = at(list[(start + k) % list.length]);
      if (!filter || filter(e.p, e.zone, e.room)) return e.p;
    }
    return at(list[start]).p;
  }

  /** Grid line of sight between two raster cell centres: supercover walk; at an exact corner crossing both side
   *  cells must pass (no squeezing between two blocked diagonal cells). */
  private gridLos(a: number, b: number, allowLocked: boolean): boolean {
    const nxr = this.raster.nx;
    let x = a % nxr, z = Math.floor(a / nxr);
    const x1 = b % nxr, z1 = Math.floor(b / nxr);
    const ddx = x1 - x, ddz = z1 - z;
    const nx = Math.abs(ddx), nz = Math.abs(ddz);
    const sx = ddx > 0 ? 1 : -1, sz = ddz > 0 ? 1 : -1;
    let ix = 0, iz = 0;
    while (ix < nx || iz < nz) {
      const cmp = (1 + 2 * ix) * nz - (1 + 2 * iz) * nx;
      if (cmp === 0) {
        if (!this.passable(z * nxr + x + sx, allowLocked) || !this.passable((z + sz) * nxr + x, allowLocked)) return false;
        x += sx; z += sz; ix++; iz++;
      } else if (cmp < 0) { x += sx; ix++; } else { z += sz; iz++; }
      if (!this.passable(z * nxr + x, allowLocked)) return false;
    }
    return true;
  }

  findPath(from: Vec3, to: Vec3, opts: { allowLocked?: boolean; maxExpand?: number } = {}): Vec3[] | null {
    const allowLocked = !!opts.allowLocked;
    const maxExpand = opts.maxExpand ?? this.raster.block.length;
    const r = this.raster;
    const s = this.nearestIndex(from.x, from.z, allowLocked);
    const t = this.nearestIndex(to.x, to.z, allowLocked);
    if (s < 0 || t < 0) return null;
    const gen = ++this.gen;
    const nx = r.nx;
    const tx = t % nx, tz = Math.floor(t / nx);
    const hfun = (i: number): number => {
      const ddx = Math.abs(i % nx - tx), ddz = Math.abs(Math.floor(i / nx) - tz);
      return (ddx + ddz + (SQRT2 - 2) * Math.min(ddx, ddz)) * r.res;
    };
    const heap = this.heap;
    heap.clear();
    this.stamp[s] = gen;
    this.g[s] = 0;
    this.from[s] = -1;
    heap.push(s, hfun(s));
    let expanded = 0;
    let found = false;
    while (heap.size) {
      const i = heap.pop();
      if (this.closed[i] === gen) continue;
      this.closed[i] = gen;
      if (i === t) { found = true; break; }
      if (++expanded > maxExpand) break;
      const ix = i % nx, iz = Math.floor(i / nx);
      const gi = this.g[i];
      for (let dz = -1; dz <= 1; dz++) {
        const jz = iz + dz;
        if (jz < 0 || jz >= r.nz) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const jx = ix + dx;
          if (jx < 0 || jx >= nx) continue;
          const j = jz * nx + jx;
          if (this.closed[j] === gen || !this.passable(j, allowLocked)) continue;
          if (dx && dz && (!this.passable(iz * nx + jx, allowLocked) || !this.passable(jz * nx + ix, allowLocked))) continue;
          const ng = gi + (dx && dz ? SQRT2 : 1) * r.res;
          if (this.stamp[j] === gen && ng >= this.g[j]) continue;
          this.stamp[j] = gen;
          this.g[j] = ng;
          this.from[j] = i;
          heap.push(j, ng + hfun(j));
        }
      }
    }
    this.lastExpanded = expanded;
    if (!found) return null;
    const cells: number[] = [];
    for (let i = t; i !== -1; i = this.from[i]) cells.push(i);
    cells.reverse();
    // string pulling
    const keep: number[] = [cells[0]];
    let anchor = 0;
    for (let k = 2; k < cells.length; k++) {
      if (!this.gridLos(cells[anchor], cells[k], allowLocked)) { anchor = k - 1; keep.push(cells[anchor]); }
    }
    if (cells.length > 1) keep.push(cells[cells.length - 1]);
    const out: Vec3[] = keep.map((i) => { const c = r.centre(i); return { x: c.x, y: 0, z: c.z }; });
    if (r.at(from.x, from.z) === s) out[0] = { x: from.x, y: 0, z: from.z };
    if (r.at(to.x, to.z) === t) out[out.length - 1] = { x: to.x, y: 0, z: to.z };
    return out;
  }

  pathDistance(from: Vec3, to: Vec3): number {
    const p = this.findPath(from, to);
    if (!p) return Infinity;
    let d = 0;
    for (let i = 1; i < p.length; i++) d += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
    return d;
  }

  /** Walking distance (m) from the nearest of `sources` to every raster cell (Infinity if unreachable). */
  distanceField(sources: Vec3[], opts: { allowLocked?: boolean; maxDist?: number } = {}): Float64Array {
    const r = this.raster;
    const allowLocked = !!opts.allowLocked;
    const maxDist = opts.maxDist ?? Infinity;
    const dist = new Float64Array(r.nx * r.nz).fill(Infinity);
    const heap = new Heap();
    for (const p of sources) {
      const i = this.nearestIndex(p.x, p.z, allowLocked);
      if (i < 0 || dist[i] === 0) continue;
      dist[i] = 0;
      heap.push(i, 0);
    }
    const nx = r.nx;
    while (heap.size) {
      const i = heap.pop();
      const d = heap.lastKey;
      if (d > dist[i]) continue;
      if (d > maxDist) break;
      const ix = i % nx, iz = Math.floor(i / nx);
      for (let dz = -1; dz <= 1; dz++) {
        const jz = iz + dz;
        if (jz < 0 || jz >= r.nz) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const jx = ix + dx;
          if (jx < 0 || jx >= nx) continue;
          const j = jz * nx + jx;
          if (!this.passable(j, allowLocked)) continue;
          if (dx && dz && (!this.passable(iz * nx + jx, allowLocked) || !this.passable(jz * nx + ix, allowLocked))) continue;
          const nd = d + (dx && dz ? SQRT2 : 1) * r.res;
          if (nd < dist[j]) { dist[j] = nd; heap.push(j, nd); }
        }
      }
    }
    return dist;
  }

  /** Raster cells reachable from p (debug / fairness tests). */
  reachable(p: Vec3, allowLocked = true): Uint8Array {
    const r = this.raster;
    const seen = new Uint8Array(r.nx * r.nz);
    const s = this.nearestIndex(p.x, p.z, allowLocked);
    if (s < 0) return seen;
    const stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      const ix = i % r.nx;
      for (const j of [ix > 0 ? i - 1 : -1, ix < r.nx - 1 ? i + 1 : -1, i - r.nx, i + r.nx]) {
        if (j < 0 || j >= seen.length || seen[j] || !this.passable(j, allowLocked)) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    return seen;
  }
}
