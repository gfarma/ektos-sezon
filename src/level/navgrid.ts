// Navigation grid (pure, Node + browser): the walkability raster of catalog.ts (NAV.res, solids in the height band
// [bandMin, bandMax] inflated by NAV.inflate, void cells blocked) built from the same boxes as the CollisionWorld.
// Doorways are gated cells: passable when the door is open or unlocked (the monster opens closed doors), a locked
// door blocks unless allowLocked. A* (8-connected, octile heuristic, no corner cutting) + line-of-sight string pulling
// that also keeps every smoothed segment NAV.pathClearM from the solid boxes (raster LOS alone lets a shortcut pass a
// corner or the pool's edge closer than an agent's radius): exact segment-to-box distances against the boxes listed
// for the raster cells the segment crosses, no sampling.
import type { Rng } from '../core/rng';
import type { EntityId, Vec3 } from '../sim/types';
import type { INavGrid } from './api';
import type { CollisionWorld } from './collision';
import type { LevelLayout } from './layout';
import { CELL, NAV, Raster, architectureBoxes, basinBarrierBoxes, cellAt, dSinCos, layoutRaster, propBoxes, stampGates, type SolidBox } from './catalog';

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
  /** solid boxes (walking band) as flat arrays [cx, cz, hx, hz, cos, sin] and, per raster cell, the indices of those
   *  that come within clearM of some point of the cell (CSR lists) for the smoothing clearance test */
  private readonly clearBox: Float64Array;
  private readonly clearStart: Int32Array;
  private readonly clearList: Int32Array;
  private readonly clearSeen: Uint32Array;
  private clearGen = 0;
  /** clearance kept by smoothed path segments (NAV.pathClearM when built) */
  readonly clearM: number;
  /** smoothing keeps segments clearM from solids; tests set false to plant the raster-only smoothing */
  clearanceSmoothing = true;

  /** Build from a layout; `collision` (optional) supplies the exact static boxes it collides with. */
  static fromLayout(layout: LevelLayout, collision?: CollisionWorld | null): NavGrid { return new NavGrid(layout, collision ?? null); }

  private constructor(layout: LevelLayout, collision: CollisionWorld | null) {
    this.layout = layout;
    let solids: SolidBox[];
    if (collision && typeof collision.staticBoxes === 'function') {
      const r = new Raster(layout.w, layout.h);
      r.markVoid(layout);
      solids = collision.staticBoxes() as SolidBox[];
      for (const b of solids) r.stamp(b);
      stampGates(r, layout);
      this.raster = r;
    } else {
      this.raster = layoutRaster(layout);
      solids = [...architectureBoxes(layout), ...basinBarrierBoxes(layout), ...layout.props.flatMap((p) => propBoxes(p))].filter((b) => this.raster.inBand(b));
    }
    // for every raster cell, the solids that come within clearM of some point of it (CSR lists): the smoothing
    // clearance test then only looks at the few boxes listed for the cells a segment crosses; open floor costs nothing
    this.clearM = NAV.pathClearM;
    this.clearBox = new Float64Array(solids.length * 6);
    solids.forEach((b, k) => { const [sn, cs] = dSinCos(b.yaw); this.clearBox.set([b.cx, b.cz, b.hx, b.hz, cs, sn], k * 6); });
    this.clearSeen = new Uint32Array(solids.length);
    const reach = this.clearM + this.raster.res * Math.SQRT1_2 + 1e-3;
    const per = solids.map((b) => this.raster.cellsNear(b, reach));
    const nR = this.raster.nx * this.raster.nz;
    const start = new Int32Array(nR + 1);
    for (const cells of per) for (const i of cells) start[i + 1]++;
    for (let i = 0; i < nR; i++) start[i + 1] += start[i];
    const fill = start.slice(0, nR);
    const list = new Int32Array(start[nR]);
    per.forEach((cells, bi) => { for (const i of cells) list[fill[i]++] = bi; });
    this.clearStart = start;
    this.clearList = list;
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

  /** The straight segment between two raster cell centres keeps clearM from every solid box in the walking band. */
  private segmentClear(a: number, b: number): boolean {
    return this.pointsClear(this.raster.centre(a), this.raster.centre(b));
  }

  /** The straight segment pa-pb keeps clearM from every solid box in the walking band: walks the raster cells the
   *  segment crosses (both side cells at a corner crossing) and measures the exact segment-to-box distance of every
   *  box listed for them, once each. A box not listed for any crossed cell is farther than clearM from all of them. */
  private pointsClear(pa: { x: number; z: number }, pb: { x: number; z: number }): boolean {
    if (!this.clearanceSmoothing) return true;
    const r = this.raster, res = r.res, nx = r.nx, nz = r.nz;
    const gen = ++this.clearGen;
    if (gen === 0xffffffff) { this.clearSeen.fill(0); this.clearGen = 1; }
    const g = this.clearGen;
    const m2 = this.clearM * this.clearM;
    const st = this.clearStart, ls = this.clearList, seen = this.clearSeen;
    const check = (ix: number, iz: number): boolean => {
      if (ix < 0 || iz < 0 || ix >= nx || iz >= nz) return false;
      const i = iz * nx + ix;
      for (let j = st[i]; j < st[i + 1]; j++) {
        const bi = ls[j];
        if (seen[bi] === g) continue;
        seen[bi] = g;
        if (this.segBoxDist2(pa.x, pa.z, pb.x, pb.z, bi) < m2) return false;
      }
      return true;
    };
    // Amanatides-Woo grid walk from pa to pb
    let ix = Math.floor(pa.x / res), iz = Math.floor(pa.z / res);
    const jx = Math.floor(pb.x / res), jz = Math.floor(pb.z / res);
    if (!check(ix, iz)) return false;
    const dx = pb.x - pa.x, dz = pb.z - pa.z;
    const sx = dx > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
    const tdx = dx !== 0 ? res / Math.abs(dx) : Infinity, tdz = dz !== 0 ? res / Math.abs(dz) : Infinity;
    let tmx = dx !== 0 ? ((sx > 0 ? (ix + 1) * res : ix * res) - pa.x) / dx : Infinity;
    let tmz = dz !== 0 ? ((sz > 0 ? (iz + 1) * res : iz * res) - pa.z) / dz : Infinity;
    for (let guard = 0; guard < 2 * (nx + nz) && (ix !== jx || iz !== jz) && Math.min(tmx, tmz) <= 1 + 1e-9; guard++) {
      if (Math.abs(tmx - tmz) < 1e-9) {
        // through a cell corner: both side cells, then the diagonal one
        if (!check(ix + sx, iz) || !check(ix, iz + sz)) return false;
        ix += sx; iz += sz; tmx += tdx; tmz += tdz;
      } else if (tmx < tmz) { ix += sx; tmx += tdx; } else { iz += sz; tmz += tdz; }
      if (!check(ix, iz)) return false;
    }
    return check(jx, jz);
  }

  /** Squared XZ distance between the segment a-b and solid box k (0 when they cross): in the box frame, the distance
   *  of two disjoint convex shapes is reached at a vertex of one of them (the segment's ends, the box corners). */
  private segBoxDist2(ax: number, az: number, bx: number, bz: number, k: number): number {
    const B = this.clearBox, o = k * 6;
    const cx = B[o], cz = B[o + 1], hx = B[o + 2], hz = B[o + 3], c = B[o + 4], s = B[o + 5];
    // into the box frame (the same rotation as catalog.pointBoxDistXZ)
    const pax = (ax - cx) * c - (az - cz) * s, paz = (ax - cx) * s + (az - cz) * c;
    const pbx = (bx - cx) * c - (bz - cz) * s, pbz = (bx - cx) * s + (bz - cz) * c;
    // crossing: Liang-Barsky clip of the segment against the box
    const ux = pbx - pax, uz = pbz - paz;
    let t0 = 0, t1 = 1;
    const clip = (pp: number, q: number): boolean => {
      if (pp === 0) return q >= 0;
      const t = q / pp;
      if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
      return true;
    };
    if (clip(-ux, pax + hx) && clip(ux, hx - pax) && clip(-uz, paz + hz) && clip(uz, hz - paz)) return 0;
    let ex = Math.max(Math.abs(pax) - hx, 0), ez = Math.max(Math.abs(paz) - hz, 0);
    let d = ex * ex + ez * ez;
    ex = Math.max(Math.abs(pbx) - hx, 0); ez = Math.max(Math.abs(pbz) - hz, 0);
    if (ex * ex + ez * ez < d) d = ex * ex + ez * ez;
    const ll = ux * ux + uz * uz;
    if (ll > 0) {
      for (let k2 = 0; k2 < 4; k2++) {
        const qx = k2 === 0 || k2 === 3 ? -hx : hx, qz = k2 < 2 ? -hz : hz;
        let t = ((qx - pax) * ux + (qz - paz) * uz) / ll;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const fx = pax + ux * t - qx, fz = paz + uz * t - qz;
        const e = fx * fx + fz * fz;
        if (e < d) d = e;
      }
    }
    return d;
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
      if (!this.gridLos(cells[anchor], cells[k], allowLocked) || !this.segmentClear(cells[anchor], cells[k])) { anchor = k - 1; keep.push(cells[anchor]); }
    }
    if (cells.length > 1) keep.push(cells[cells.length - 1]);
    const out: Vec3[] = keep.map((i) => { const c = r.centre(i); return { x: c.x, y: 0, z: c.z }; });
    // the caller's own end points replace the end cell centres when the first / last straight piece stays clear;
    // otherwise the centre stays a waypoint and the end point is added beside it (a hop inside one raster cell)
    if (r.at(from.x, from.z) === s) {
      const p = { x: from.x, y: 0, z: from.z };
      if (out.length < 2 || this.pointsClear(p, out[1])) out[0] = p; else out.unshift(p);
    }
    if (r.at(to.x, to.z) === t) {
      const p = { x: to.x, y: 0, z: to.z }, n = out.length;
      if (n < 2 || this.pointsClear(out[n - 2], p)) out[n - 1] = p; else out.push(p);
    }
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
