// Test double for ICollisionWorld built from any LevelLayout: axis-aligned boxes for half-walls (per cell side, with a
// door opening for doorway/exit edges), door leaves (dynamic) and prop collision boxes (props.json). A uniform grid
// broadphase + DDA keeps line-of-sight queries cheap enough for 100 headless rounds.
import type { LevelLayout, Side } from '../../level/layout';
import type { CapsuleMoveResult, ICollisionWorld, RayHit } from '../../level/api';
import type { EntityId, Vec3 } from '../types';
import { KIT, propConfig } from '../../core/config';

export interface Box { min: Vec3; max: Vec3; kind: 'wall' | 'door' | 'prop'; door?: EntityId; edge?: string }

const C = KIT.cell;
const STEP_UP = 0.25; // boxes lower than this are stepped over (rugs)
const DOOR_HALF_T = 0.04;

function rotY(l: number[], yaw: number): { x: number; z: number } {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return { x: l[0] * c + l[2] * s, z: -l[0] * s + l[2] * c };
}

export function edgeKey(cx: number, cz: number, side: Side): string {
  // The shared edge between two cells has one key regardless of which cell names it.
  if (side === 0) return `h${cx},${cz}`;
  if (side === 2) return `h${cx},${cz + 1}`;
  if (side === 3) return `v${cx},${cz}`;
  return `v${cx + 1},${cz}`;
}

export class GridCollision implements ICollisionWorld {
  readonly boxes: Box[] = [];
  private readonly doorOpen = new Map<EntityId, boolean>();
  private readonly grid = new Map<number, number[]>();
  private readonly gw: number;
  private readonly gh: number;

  constructor(readonly layout: LevelLayout) {
    this.gw = layout.w + 2;
    this.gh = layout.h + 2;
    const H = KIT.wallH, T = KIT.wallT;
    const doorOnEdge = new Map<string, { id: EntityId; width: number }>();
    for (const d of layout.doors) doorOnEdge.set(edgeKey(d.cx, d.cz, d.side), { id: d.id, width: d.kind === 'double' ? KIT.doubleDoorW : KIT.doorW });
    for (const cell of layout.cells) {
      if (cell.zone === 'void') continue;
      const x0 = cell.cx * C, z0 = cell.cz * C;
      cell.edges.forEach((kind, s) => {
        const side = s as Side;
        if (kind === 'open' || kind === 'arch') return;
        const key = edgeKey(cell.cx, cell.cz, side);
        // half-wall slab owned by this cell
        const slab = (a0: number, a1: number, y0 = 0, y1 = H) => {
          let min: Vec3, max: Vec3;
          if (side === 0) { min = { x: x0 + a0, y: y0, z: z0 }; max = { x: x0 + a1, y: y1, z: z0 + T }; }
          else if (side === 2) { min = { x: x0 + a0, y: y0, z: z0 + C - T }; max = { x: x0 + a1, y: y1, z: z0 + C }; }
          else if (side === 3) { min = { x: x0, y: y0, z: z0 + a0 }; max = { x: x0 + T, y: y1, z: z0 + a1 }; }
          else { min = { x: x0 + C - T, y: y0, z: z0 + a0 }; max = { x: x0 + C, y: y1, z: z0 + a1 }; }
          this.add({ min, max, kind: 'wall', edge: key });
        };
        if (kind === 'doorway' || kind === 'exit') {
          const dw = doorOnEdge.get(key)?.width ?? KIT.doorW;
          const a = (C - dw) / 2, b = (C + dw) / 2;
          slab(0, a); slab(b, C); slab(a, b, KIT.doorH, H);
        } else slab(0, C);
      });
    }
    for (const d of layout.doors) {
      const w = (d.kind === 'double' ? KIT.doubleDoorW : KIT.doorW) / 2;
      const along = d.side === 0 || d.side === 2;
      const min = along ? { x: d.pos.x - w, y: 0, z: d.pos.z - DOOR_HALF_T } : { x: d.pos.x - DOOR_HALF_T, y: 0, z: d.pos.z - w };
      const max = along ? { x: d.pos.x + w, y: KIT.doorH, z: d.pos.z + DOOR_HALF_T } : { x: d.pos.x + DOOR_HALF_T, y: KIT.doorH, z: d.pos.z + w };
      this.add({ min, max, kind: 'door', door: d.id, edge: edgeKey(d.cx, d.cz, d.side) });
      this.doorOpen.set(d.id, d.openAtStart);
    }
    for (const p of layout.props) {
      const cfg = propConfig(p.kind);
      const size = cfg.size;
      const wall = cfg.placement === 'wall';
      const mount = cfg.mount ?? 0;
      const boxes = cfg.col ?? [wall ? [-size[0] / 2, 0, 0, size[0] / 2, size[1], size[2]] : [-size[0] / 2, 0, -size[2] / 2, size[0] / 2, size[1], size[2] / 2]];
      if (cfg.placement === 'ceiling' || cfg.placement === 'surface') continue;
      for (const b of boxes) {
        const corners = [rotY([b[0], 0, b[2]], p.yaw), rotY([b[3], 0, b[5]], p.yaw), rotY([b[0], 0, b[5]], p.yaw), rotY([b[3], 0, b[2]], p.yaw)];
        const xs = corners.map((c) => c.x), zs = corners.map((c) => c.z);
        this.add({
          min: { x: p.pos.x + Math.min(...xs), y: p.pos.y + mount + b[1], z: p.pos.z + Math.min(...zs) },
          max: { x: p.pos.x + Math.max(...xs), y: p.pos.y + mount + b[4], z: p.pos.z + Math.max(...zs) },
          kind: 'prop',
        });
      }
    }
  }

  static fromLayout(layout: LevelLayout): GridCollision { return new GridCollision(layout); }

  private gkey(gx: number, gz: number): number { return (gz + 1) * this.gw + (gx + 1); }

  private add(b: Box): void {
    const i = this.boxes.length;
    this.boxes.push(b);
    const e = 1e-6;
    const gx0 = Math.floor((b.min.x - e) / C), gx1 = Math.floor((b.max.x + e) / C);
    const gz0 = Math.floor((b.min.z - e) / C), gz1 = Math.floor((b.max.z + e) / C);
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      if (gx < -1 || gz < -1 || gx >= this.gw - 1 || gz >= this.gh - 1) continue;
      const k = this.gkey(gx, gz);
      let l = this.grid.get(k);
      if (!l) { l = []; this.grid.set(k, l); }
      l.push(i);
    }
  }

  private active(b: Box): boolean { return b.kind !== 'door' || !this.doorOpen.get(b.door!); }

  private near(minX: number, minZ: number, maxX: number, maxZ: number): number[] {
    const out = new Set<number>();
    const gx0 = Math.floor(minX / C), gx1 = Math.floor(maxX / C), gz0 = Math.floor(minZ / C), gz1 = Math.floor(maxZ / C);
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      if (gx < -1 || gz < -1 || gx >= this.gw - 1 || gz >= this.gh - 1) continue;
      const l = this.grid.get(this.gkey(gx, gz));
      if (l) for (const i of l) out.add(i);
    }
    return [...out].sort((a, b) => a - b);
  }

  /** Box indices in the grid cells a segment passes through (2D DDA). */
  private alongSegment(a: Vec3, b: Vec3): number[] {
    const out = new Set<number>();
    let gx = Math.floor(a.x / C), gz = Math.floor(a.z / C);
    const ex = Math.floor(b.x / C), ez = Math.floor(b.z / C);
    const dx = b.x - a.x, dz = b.z - a.z;
    const sx = Math.sign(dx), sz = Math.sign(dz);
    const tdx = sx !== 0 ? Math.abs(C / dx) : Infinity, tdz = sz !== 0 ? Math.abs(C / dz) : Infinity;
    let tx = sx > 0 ? ((gx + 1) * C - a.x) / dx : sx < 0 ? (gx * C - a.x) / dx : Infinity;
    let tz = sz > 0 ? ((gz + 1) * C - a.z) / dz : sz < 0 ? (gz * C - a.z) / dz : Infinity;
    for (let guard = 0; guard < 256; guard++) {
      if (gx >= -1 && gz >= -1 && gx < this.gw - 1 && gz < this.gh - 1) {
        const l = this.grid.get(this.gkey(gx, gz));
        if (l) for (const i of l) out.add(i);
      }
      if ((gx === ex && gz === ez) || Math.min(tx, tz) > 1 + 1e-9) break;
      if (tx < tz) { tx += tdx; gx += sx; } else { tz += tdz; gz += sz; }
    }
    return [...out].sort((x, y) => x - y);
  }

  private resolve(p: Vec3, r: number, h: number): boolean {
    let pushed = false;
    for (let iter = 0; iter < 4; iter++) {
      let any = false;
      for (const i of this.near(p.x - r, p.z - r, p.x + r, p.z + r)) {
        const b = this.boxes[i];
        if (!this.active(b) || b.max.y <= p.y + STEP_UP || b.min.y >= p.y + h) continue;
        const cx = Math.max(b.min.x, Math.min(p.x, b.max.x)), cz = Math.max(b.min.z, Math.min(p.z, b.max.z));
        const dx = p.x - cx, dz = p.z - cz;
        const d = Math.hypot(dx, dz);
        if (d >= r) continue;
        any = true; pushed = true;
        if (d > 1e-9) { p.x = cx + (dx / d) * r; p.z = cz + (dz / d) * r; }
        else {
          const opts = [[p.x - b.min.x + r, -1, 0], [b.max.x - p.x + r, 1, 0], [p.z - b.min.z + r, 0, -1], [b.max.z - p.z + r, 0, 1]];
          opts.sort((u, v) => u[0] - v[0]);
          p.x += opts[0][1] * opts[0][0]; p.z += opts[0][2] * opts[0][0];
        }
      }
      if (!any) break;
    }
    return pushed;
  }

  moveCapsule(pos: Vec3, delta: Vec3, radius: number, height: number): CapsuleMoveResult {
    const len = Math.hypot(delta.x, delta.z);
    const steps = Math.max(1, Math.ceil(len / (radius * 0.5)));
    const p = { x: pos.x, y: Math.max(0, pos.y + delta.y), z: pos.z };
    let blocked = false;
    for (let i = 0; i < steps; i++) {
      p.x += delta.x / steps; p.z += delta.z / steps;
      if (this.resolve(p, radius, height)) blocked = true;
    }
    const want = { x: pos.x + delta.x, z: pos.z + delta.z };
    if (Math.hypot(p.x - want.x, p.z - want.z) < 1e-4) blocked = false;
    return { pos: { x: p.x, y: Math.max(0, p.y), z: p.z }, grounded: true, blocked };
  }

  overlapsCapsule(pos: Vec3, radius: number, height: number): boolean {
    for (const i of this.near(pos.x - radius, pos.z - radius, pos.x + radius, pos.z + radius)) {
      const b = this.boxes[i];
      if (!this.active(b) || b.max.y <= pos.y + STEP_UP || b.min.y >= pos.y + height) continue;
      const cx = Math.max(b.min.x, Math.min(pos.x, b.max.x)), cz = Math.max(b.min.z, Math.min(pos.z, b.max.z));
      if (Math.hypot(pos.x - cx, pos.z - cz) < radius) return true;
    }
    return false;
  }

  /** Slab test; returns entry t in [0, 1] along a->b or null. */
  private segBox(a: Vec3, d: Vec3, b: Box): { t: number; axis: number; sign: number } | null {
    let t0 = 0, t1 = 1, axis = -1, sign = 0;
    const o = [a.x, a.y, a.z], dv = [d.x, d.y, d.z], mn = [b.min.x, b.min.y, b.min.z], mx = [b.max.x, b.max.y, b.max.z];
    for (let k = 0; k < 3; k++) {
      if (Math.abs(dv[k]) < 1e-12) { if (o[k] < mn[k] || o[k] > mx[k]) return null; continue; }
      let ta = (mn[k] - o[k]) / dv[k], tb = (mx[k] - o[k]) / dv[k];
      let s = -1;
      if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; s = 1; }
      if (ta > t0) { t0 = ta; axis = k; sign = s; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) return null;
    }
    return { t: t0, axis, sign };
  }

  lineOfSight(a: Vec3, b: Vec3): boolean {
    const d = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    for (const i of this.alongSegment(a, b)) {
      const box = this.boxes[i];
      if (!this.active(box)) continue;
      const hit = this.segBox(a, d, box);
      if (hit && hit.axis >= 0) return false; // starting inside a box does not block (axis -1)
    }
    return true;
  }

  raycast(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null {
    const b = { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist, z: origin.z + dir.z * maxDist };
    const d = { x: b.x - origin.x, y: b.y - origin.y, z: b.z - origin.z };
    let best: RayHit | null = null;
    for (const i of this.alongSegment(origin, b)) {
      const box = this.boxes[i];
      if (!this.active(box)) continue;
      const hit = this.segBox(origin, d, box);
      if (!hit || hit.axis < 0) continue;
      const dist = hit.t * maxDist;
      if (!best || dist < best.dist) {
        const n = { x: 0, y: 0, z: 0 };
        if (hit.axis === 0) n.x = hit.sign; else if (hit.axis === 1) n.y = hit.sign; else n.z = hit.sign;
        best = { dist, point: { x: origin.x + dir.x * dist, y: origin.y + dir.y * dist, z: origin.z + dir.z * dist }, normal: n };
      }
    }
    return best;
  }

  /** Physical walls crossed. A straight segment crosses each wall line (z = k*CELL or x = k*CELL) at most once, so
   *  hits are counted per wall line (both half-walls, the door leaf and a corner graze are one wall). */
  occluders(a: Vec3, b: Vec3, max = 4): number {
    const d = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    const lines = new Set<string>();
    for (const i of this.alongSegment(a, b)) {
      const box = this.boxes[i];
      if (box.kind === 'prop' || !this.active(box) || !box.edge) continue;
      const hit = this.segBox(a, d, box);
      if (!hit || hit.axis < 0) continue;
      lines.add(box.edge[0] + box.edge.slice(1).split(',')[box.edge[0] === 'h' ? 1 : 0]);
    }
    return Math.min(lines.size, max);
  }

  setDoorOpen(id: EntityId, open: boolean): void { this.doorOpen.set(id, open); }
  isDoorOpen(id: EntityId): boolean { return !!this.doorOpen.get(id); }
}
