// Test oracle: the triangles the client draws for a prop (public/assets/models/props.glb), in the prop's local frame
// (props.json frame), so a test can ask "does a ray from the hide eye hit the furniture's own drawn parts?" without
// the Sim's collision boxes or hideView openings. The caller reads the file (Node) and passes the bytes; this parser is
// pure. Plain glTF 2.0 binary: float32 POSITION, uint16/uint32 indices, node TRS; the prop node's own transform is
// ignored (the runtime places the node at PropDef.pos), its children (a hide prop's PROP_<kind>_door) keep theirs, with
// an optional extra rotation about the child's Y (the door ajar while the spot is occupied: floors.json view.hideAjarRad).
import type { ICollisionWorld, RayHit } from '../../level/api';
import type { Vec3 } from '../types';
import type { OwnBox } from '../camview';

interface GltfNode { name?: string; mesh?: number; children?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }
interface Gltf {
  nodes: GltfNode[];
  meshes: Array<{ primitives: Array<{ attributes: { POSITION: number }; indices?: number; mode?: number }> }>;
  accessors: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number; byteStride?: number }>;
}

/** Triangles (9 floats each: a, b, c) of every prop node named PROP_<kind> with its children. */
export function propTriangles(glb: Uint8Array, kind: string, childYawRad = 0): Float32Array {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as Gltf;
  const binStart = 20 + jsonLen + 8;
  const node = json.nodes.find((n) => n.name === `PROP_${kind}`);
  if (!node) throw new Error(`props.glb has no PROP_${kind}`);
  const out: number[] = [];
  const emit = (n: GltfNode, m: number[]) => {
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives) {
        if ((prim.mode ?? 4) !== 4) continue;
        const pos = readVec3(dv, json, binStart, prim.attributes.POSITION);
        const idx = prim.indices !== undefined ? readIndices(dv, json, binStart, prim.indices) : [...Array(pos.length / 3).keys()];
        for (const i of idx) {
          const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
          out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
      }
    }
    for (const c of n.children ?? []) {
      const child = json.nodes[c];
      emit(child, mul(m, mul(trs(child), rotY(childYawRad))));
    }
  };
  emit(node, ident());
  return new Float32Array(out);
}

function readVec3(dv: DataView, g: Gltf, bin: number, ai: number): Float32Array {
  const a = g.accessors[ai];
  const bv = g.bufferViews[a.bufferView];
  if (a.componentType !== 5126 || a.type !== 'VEC3') throw new Error('POSITION must be float32 VEC3');
  const stride = bv.byteStride ?? 12;
  const base = bin + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const out = new Float32Array(a.count * 3);
  for (let i = 0; i < a.count; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = dv.getFloat32(base + i * stride + k * 4, true);
  return out;
}
function readIndices(dv: DataView, g: Gltf, bin: number, ai: number): number[] {
  const a = g.accessors[ai];
  const bv = g.bufferViews[a.bufferView];
  const base = bin + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const out: number[] = [];
  for (let i = 0; i < a.count; i++) {
    if (a.componentType === 5123) out.push(dv.getUint16(base + i * 2, true));
    else if (a.componentType === 5125) out.push(dv.getUint32(base + i * 4, true));
    else if (a.componentType === 5121) out.push(dv.getUint8(base + i));
    else throw new Error('unknown index type');
  }
  return out;
}
// column-major 4x4 (glTF / three.js)
function ident(): number[] { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function rotY(a: number): number[] { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]; }
function trs(n: GltfNode): number[] {
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx, (2 * (x * y + z * w)) * sx, (2 * (x * z - y * w)) * sx, 0,
    (2 * (x * y - z * w)) * sy, (1 - 2 * (x * x + z * z)) * sy, (2 * (y * z + x * w)) * sy, 0,
    (2 * (x * z + y * w)) * sz, (2 * (y * z - x * w)) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/** Nearest hit distance of a ray (unit dir) with the triangles (Moller-Trumbore, both faces), or Infinity. */
export function rayTris(o: Vec3, d: Vec3, tris: Float32Array, maxT = Infinity): number {
  let best = maxT;
  for (let i = 0; i < tris.length; i += 9) {
    const e1x = tris[i + 3] - tris[i], e1y = tris[i + 4] - tris[i + 1], e1z = tris[i + 5] - tris[i + 2];
    const e2x = tris[i + 6] - tris[i], e2y = tris[i + 7] - tris[i + 1], e2z = tris[i + 8] - tris[i + 2];
    const px = d.y * e2z - d.z * e2y, py = d.z * e2x - d.x * e2z, pz = d.x * e2y - d.y * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const tx = o.x - tris[i], ty = o.y - tris[i + 1], tz = o.z - tris[i + 2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (d.x * qx + d.y * qy + d.z * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t > 1e-6 && t < best) best = t;
  }
  return best;
}

/** A collision world of oriented boxes only (lineOfSight / raycast), for probing one prop alone. */
export function boxWorld(boxes: readonly OwnBox[]): ICollisionWorld {
  const raycast = (o: Vec3, d: Vec3, maxDist: number): RayHit | null => {
    let best: number | null = null;
    for (const b of boxes) {
      const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
      const px = o.x - b.cx, pz = o.z - b.cz;
      const lo = [px * c - pz * s, o.y - b.cy, px * s + pz * c];
      const ld = [d.x * c - d.z * s, d.y, d.x * s + d.z * c];
      const h = [b.hx, b.hy, b.hz];
      let t0 = -Infinity, t1 = Infinity, ok = true;
      for (let a = 0; a < 3 && ok; a++) {
        if (Math.abs(ld[a]) < 1e-12) { if (lo[a] < -h[a] || lo[a] > h[a]) ok = false; continue; }
        let ta = (-h[a] - lo[a]) / ld[a], tb = (h[a] - lo[a]) / ld[a];
        if (ta > tb) [ta, tb] = [tb, ta];
        t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
        if (t0 > t1) ok = false;
      }
      if (!ok || t1 < 0) continue;
      const t = Math.max(0, t0);
      if (t <= maxDist && (best === null || t < best)) best = t;
    }
    return best === null ? null : { dist: best, point: { x: o.x + d.x * best, y: o.y + d.y * best, z: o.z + d.z * best }, normal: { x: 0, y: 0, z: 0 } };
  };
  return {
    raycast,
    lineOfSight(a: Vec3, b: Vec3) {
      const L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      if (L < 1e-9) return true;
      return raycast(a, { x: (b.x - a.x) / L, y: (b.y - a.y) / L, z: (b.z - a.z) / L }, L) === null;
    },
    moveCapsule() { throw new Error('boxWorld: lineOfSight/raycast only'); },
    overlapsCapsule() { return false; },
    occluders() { return 0; },
    setDoorOpen() { /* no doors */ },
  };
}
