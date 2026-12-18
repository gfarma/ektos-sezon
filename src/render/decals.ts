// DecalPool: a fixed-size pool of surface decals that fade over time, in ONE draw call (InstancedMesh).
// Uses: the Lady at the Pool's wet footprints and drips (M5: her body is camcorder-only; the prints give her away to
// everyone), handprints for anomalies (a second pool on LAYER.CAM_ONLY).
//
// - One pool = one look (render.json decals.looks: colour, roughness, opacity): a lit MeshStandardMaterial, so a wet
//   print is dark and glossy and catches the flashlight / the camcorder's IR as a glint, and stays dark when unlit.
// - Kinds (render.json decals.kinds) pick the atlas tile, size, life and fade; the atlas is painted once on a canvas
//   (seeded: every client draws the same prints).
// - add() writes one instance (the oldest is overwritten when full) and queues only that range for upload, next to
//   the ranges queued earlier in the same frame (SlotUploads); update() only moves the clock uniform: the fade runs
//   in the shader. With no live decal the mesh is hidden (no draw call).
// - Placement follows GAME.md §8: the basis comes from the surface normal with cross products (never a fixed world
//   up), the decal sits liftM (1 mm) above the surface along the normal: never under the floor.
import * as THREE from 'three';
import { Rng } from '../core/rng';
import type { Vec3 } from '../sim/types';
import { LAYER, type LayerId } from './layers';
import RCFG from './render.json';
import { SlotUploads } from './uploads';

const D = RCFG.decals;

export interface DecalKind { tile: number; sizeM: number[]; lifeS: number; fadeS: number; sideM: number }
export interface DecalLook { color: string; roughness: number; metalness: number; opacity: number }
const KINDS = D.kinds as Record<string, DecalKind>;
const LOOKS = D.looks as Record<string, DecalLook>;

let atlasCache: THREE.CanvasTexture | null = null;

const S = D.shape;
const EDGE_REACH = 1 + S.edgeWeight.reduce((a, w) => a + Math.abs(w), 0); // farthest edge / radius at rough = 1

/**
 * Paint a blob: an ellipse with a noisy (wet, uneven) edge (render.json decals.shape: edgeFreq / edgeWeight harmonics
 * scaled by `rough`, a soft rim over 1/edgeSoft of the radius), value v into the green channel buffer.
 */
function blob(buf: Float32Array, n: number, cx: number, cy: number, rx: number, ry: number, rot: number, v: number, rng: Rng, rough: number): void {
  const c = Math.cos(rot), s = Math.sin(rot);
  const r = Math.max(rx, ry) * (1 + (EDGE_REACH - 1) * rough) + 1; // every pixel the edge can reach
  const k0 = rng.float(0, 6.28), k1 = rng.float(0, 6.28), k2 = rng.float(0, 6.28);
  const [f0, f1, f2] = S.edgeFreq, [w0, w1, w2] = S.edgeWeight;
  for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(n, Math.ceil(cy + r)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(n, Math.ceil(cx + r)); x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const u = (dx * c + dy * s) / rx, w = (-dx * s + dy * c) / ry;
      const a = Math.atan2(w, u);
      const edge = 1 + rough * (Math.sin(a * f0 + k0) * w0 + Math.sin(a * f1 + k1) * w1 + Math.sin(a * f2 + k2) * w2);
      const d = Math.hypot(u, w) / edge;
      if (d < 1) buf[y * n + x] = Math.max(buf[y * n + x], v * Math.min(1, (1 - d) * S.edgeSoft));
    }
  }
}

/**
 * The decal atlas (2 x 2 tiles of render.json decals.atlasPx / 2): 0 = bare foot (sole), 1 = hand, 2 = drips,
 * 3 = smear. Greyscale in the green channel (three's alphaMap reads .g). Each tile points along +V (toes / fingers up).
 */
export function createDecalAtlas(): THREE.CanvasTexture {
  if (atlasCache) return atlasCache;
  const N = D.atlasPx;
  const T = N / 2;
  const rng = new Rng(D.seed);
  const buf = new Float32Array(N * N);
  const tile = (i: number, paint: (b: Float32Array, n: number, ox: number, oy: number) => void): void => {
    const ox = (i % 2) * T, oy = Math.floor(i / 2) * T;
    paint(buf, N, ox, oy);
  };
  // Tile drawings: positions and radii are fractions of the tile (a sprite drawn in code); feel numbers are in
  // render.json decals.shape.
  // 0: a bare wet foot, toes up (canvas y grows down: toes at small y). Heel, arch, ball, five toes.
  tile(0, (b, n, ox, oy) => {
    blob(b, n, ox + T * 0.5, oy + T * 0.78, T * 0.15, T * 0.14, 0, 1, rng, S.edgeRough);
    blob(b, n, ox + T * 0.56, oy + T * 0.58, T * 0.09, T * 0.16, 0.12, 0.8, rng, S.edgeRough);
    blob(b, n, ox + T * 0.52, oy + T * 0.36, T * 0.19, T * 0.12, -0.1, 1, rng, S.edgeRough);
    const toes = [[0.38, 0.17, 0.065], [0.5, 0.15, 0.05], [0.59, 0.17, 0.045], [0.66, 0.2, 0.04], [0.72, 0.24, 0.035]];
    for (const [x, y, r] of toes) blob(b, n, ox + T * x, oy + T * y, T * r, T * r * 1.15, 0, 0.95, rng, S.edgeRough * 0.5);
  });
  // 1: a hand, fingers up: palm, four fingers, thumb to the side.
  tile(1, (b, n, ox, oy) => {
    blob(b, n, ox + T * 0.5, oy + T * 0.66, T * 0.17, T * 0.18, 0, 1, rng, S.edgeRough);
    const fingers = [[0.36, 0.3, 0.045, 0.14, -0.12], [0.46, 0.24, 0.048, 0.17, -0.04], [0.56, 0.25, 0.047, 0.16, 0.04], [0.65, 0.32, 0.042, 0.12, 0.14]];
    for (const [x, y, rx, ry, rot] of fingers) blob(b, n, ox + T * x, oy + T * y, T * rx, T * ry, rot, 0.95, rng, S.edgeRough * 0.4);
    blob(b, n, ox + T * 0.3, oy + T * 0.62, T * 0.05, T * 0.12, 0.9, 0.9, rng, S.edgeRough * 0.4);
  });
  // 2: drips: a cluster of round drops, a few larger splashes.
  tile(2, (b, n, ox, oy) => {
    for (let i = 0; i < S.drops; i++) {
      const a = rng.float(0, Math.PI * 2), r = Math.sqrt(rng.next()) * T * 0.36;
      const rad = T * rng.float(S.dropMin, S.dropMax);
      blob(b, n, ox + T * 0.5 + Math.cos(a) * r, oy + T * 0.5 + Math.sin(a) * r, rad, rad, 0, rng.float(0.6, 1), rng, S.edgeRough * 0.6);
    }
  });
  // 3: a smear (dragged wet hand / foot): a long uneven streak.
  tile(3, (b, n, ox, oy) => {
    for (let i = 0; i < S.smearBlobs; i++) blob(b, n, ox + T * (0.5 + rng.float(-0.05, 0.05)), oy + T * (0.2 + i * S.smearStepV), T * rng.float(0.08, 0.13), T * 0.06, 0, 1 - i * S.smearFade, rng, S.edgeRough);
  });
  // A clear border per tile so mipmaps never bleed one tile into its neighbour.
  const pad = Math.max(1, Math.round(T * 0.03));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = N;
  const g = canvas.getContext('2d')!;
  const img = g.createImageData(N, N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const tx = x % T, ty = y % T;
      const inside = tx >= pad && ty >= pad && tx < T - pad && ty < T - pad;
      const v = inside ? Math.round(255 * Math.min(1, buf[y * N + x])) : 0;
      const i = (y * N + x) * 4;
      img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true; // canvas row 0 (toes) ends up at V = 1
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.name = 'decalAtlas';
  atlasCache = tex;
  return tex;
}

export interface DecalPoolOptions {
  /** Decals kept at once (default render.json decals.capacity). */
  capacity?: number;
  /** Render layer (default WORLD; anomaly handprints: LAYER.CAM_ONLY). */
  layer?: LayerId;
}

const _m = new THREE.Matrix4();
const _n = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _p = new THREE.Vector3();
const UP = { x: 0, y: 1, z: 0 };
const _stepPos = { x: 0, y: 0, z: 0 };
const _stepFwd = { x: 0, y: 0, z: 1 };

export class DecalPool {
  /** Add to the round scene once (before PostChain.prewarm). */
  readonly mesh: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  readonly capacity: number;
  private readonly aDecal: THREE.InstancedBufferAttribute;
  private readonly matrixUp: SlotUploads;
  private readonly decalUp: SlotUploads;
  private readonly births: Float64Array;
  private readonly lives: Float32Array;
  private readonly uTime: THREE.IUniform<number> = { value: 0 };
  private next = 0;
  private used = 0;
  private time = 0;

  constructor(look: string, opts: DecalPoolOptions = {}) {
    const L = LOOKS[look];
    if (!L) throw new Error(`DecalPool: unknown look '${look}' (render.json decals.looks)`);
    this.capacity = Math.max(1, Math.floor(opts.capacity ?? D.capacity));
    const geo = new THREE.PlaneGeometry(1, 1);
    this.aDecal = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aDecal', this.aDecal);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(L.color), roughness: L.roughness, metalness: L.metalness,
      alphaMap: createDecalAtlas(), transparent: true, opacity: L.opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: D.polygonOffset[0], polygonOffsetUnits: D.polygonOffset[1],
    });
    mat.name = `decal:${look}`;
    const uTime = this.uTime;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uDecalTime = uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aDecal;\nvarying vec4 vDecal;')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\nvDecal = aDecal;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uDecalTime;\nvarying vec4 vDecal;')
        .replace('#include <alphamap_fragment>', /* glsl */ `
          // vDecal = (signed tile + 1: negative = mirrored, birth time, life s (0 = forever), fade s)
          float dTile = abs(vDecal.x) - 1.0;
          vec2 dUv = vAlphaMapUv;
          if (vDecal.x < 0.0) dUv.x = 1.0 - dUv.x;
          dUv = (dUv + vec2(mod(dTile, 2.0), 1.0 - floor(dTile / 2.0))) * 0.5;
          float dAge = uDecalTime - vDecal.y;
          float dLife = vDecal.z > 0.0 ? 1.0 - smoothstep(vDecal.z - vDecal.w, vDecal.z, dAge) : 1.0;
          diffuseColor.a *= texture2D(alphaMap, dUv).g * dLife * step(0.0, dAge) * step(0.0, dTile);
          if (diffuseColor.a < 0.004) discard;
        `);
    };
    mat.customProgramCacheKey = () => 'es-render-decal-1';
    const mesh = new THREE.InstancedMesh(geo, mat, this.capacity);
    mesh.name = `Decals:${look}`;
    mesh.count = 0;
    mesh.frustumCulled = false; // instances come and go anywhere in the level: a stale bounding sphere would cull them
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = D.renderOrder;
    mesh.layers.set(opts.layer ?? LAYER.WORLD);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.matrixUp = new SlotUploads(mesh.instanceMatrix, this.capacity);
    this.decalUp = new SlotUploads(this.aDecal, this.capacity);
    mesh.visible = false;
    this.mesh = mesh;
    this.births = new Float64Array(this.capacity).fill(-Infinity);
    this.lives = new Float32Array(this.capacity);
  }

  /**
   * A decal of `kind` (render.json decals.kinds) at `pos` on a surface with `normal` (default up: a floor), its tile's
   * up (+V: toes / fingers) pointing along `forward` projected onto the surface. `mirror` flips it (left foot / hand).
   * Returns the slot used.
   */
  add(kind: string, pos: Vec3, forward: Vec3, normal: Vec3 = UP, mirror = false): number {
    const k = KINDS[kind];
    if (!k) throw new Error(`DecalPool: unknown kind '${kind}' (render.json decals.kinds)`);
    _n.set(normal.x, normal.y, normal.z).normalize();
    _f.set(forward.x, forward.y, forward.z);
    _f.addScaledVector(_n, -_f.dot(_n)); // onto the surface
    if (_f.lengthSq() < 1e-8) { // forward along the normal: any tangent will do
      _f.set(1, 0, 0).addScaledVector(_n, -_n.x);
      if (_f.lengthSq() < 1e-8) _f.set(0, 0, 1).addScaledVector(_n, -_n.z);
    }
    _f.normalize();
    _r.crossVectors(_f, _n).normalize(); // right-handed: right x forward = normal
    const w = k.sizeM[0], h = k.sizeM[1];
    _p.set(pos.x, pos.y, pos.z).addScaledVector(_n, D.liftM);
    _m.set(
      _r.x * w, _f.x * h, _n.x, _p.x,
      _r.y * w, _f.y * h, _n.y, _p.y,
      _r.z * w, _f.z * h, _n.z, _p.z,
      0, 0, 0, 1,
    );
    const i = this.next;
    this.next = (this.next + 1) % this.capacity;
    this.used = Math.max(this.used, i + 1);
    this.mesh.count = this.used;
    this.mesh.setMatrixAt(i, _m);
    this.aDecal.setXYZW(i, (k.tile + 1) * (mirror ? -1 : 1), this.time, k.lifeS, Math.min(k.fadeS, k.lifeS || k.fadeS));
    this.births[i] = this.time;
    this.lives[i] = k.lifeS;
    // ADD this slot's range (never clear: a second decal in the same frame must not drop the first)
    this.matrixUp.queueItems(i, 1);
    this.decalUp.queueItems(i, 1);
    this.mesh.visible = true;
    return i;
  }

  /**
   * A footstep on a floor at height floorY: `yaw` = walking direction (object yaw: forward = (sin, cos)), `left`
   * picks the foot (mirrored tile, offset by the kind's sideM to that side of the walking line).
   */
  addStep(kind: string, x: number, floorY: number, z: number, yaw: number, left: boolean): number {
    const k = KINDS[kind];
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    // right of the walking direction on a floor: forward x up = (-fz, 0, fx) (facing +Z, right is -X)
    const rx = -fz, rz = fx;
    const side = (left ? -1 : 1) * (k?.sideM ?? 0);
    _stepPos.x = x + rx * side; _stepPos.y = floorY; _stepPos.z = z + rz * side;
    _stepFwd.x = fx; _stepFwd.y = 0; _stepFwd.z = fz;
    return this.add(kind, _stepPos, _stepFwd, UP, left);
  }

  /** Per frame: advance the clock by dt, or set it (`time`). */
  update(dt: number, time?: number): void {
    this.time = time ?? this.time + dt;
    this.uTime.value = this.time;
    this.mesh.visible = this.live > 0;
  }

  get now(): number { return this.time; }

  /** Decals not yet faded out. */
  get live(): number {
    let n = 0;
    for (let i = 0; i < this.used; i++) {
      const age = this.time - this.births[i];
      if (age >= 0 && (this.lives[i] <= 0 || age < this.lives[i])) n++;
    }
    return n;
  }

  clear(): void {
    this.births.fill(-Infinity);
    this.used = 0;
    this.next = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}
