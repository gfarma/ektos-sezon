// NoiseRings, DecalPool and the water normal map, in Node (no WebGL): fixed allocation, placement, never under the
// floor, the right layer, fade bookkeeping, tileable ripples.
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { NoiseRings } from './noiseRings';
import { DecalPool } from './decals';
import { createWaterMaterial, createWaterNormalMap, WaterSurface } from './water';
import { LAYER } from './layers';
import RCFG from './render.json';

let lastImage: { data: Uint8ClampedArray; width: number; height: number } | null = null;
beforeAll(() => {
  // the atlas / normal map paint a 2D canvas: keep the pixels so tests can read them
  const ctx = {
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData: (img: { data: Uint8ClampedArray; width: number; height: number }) => { lastImage = img; },
  };
  (globalThis as { document?: unknown }).document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
});

describe('NoiseRings', () => {
  it('fixed pool on HUNTER_ONLY, seen through walls; adding never allocates; the oldest is overwritten', () => {
    const r = new NoiseRings({ capacity: 4, lifeS: 2 });
    const geo = r.mesh.geometry;
    const arrays = ['aCenter', 'aParams', 'aColor'].map((k) => (geo.getAttribute(k) as THREE.InstancedBufferAttribute).array);
    expect(geo.instanceCount).toBe(8); // ring + marker per noise
    expect(r.mesh.layers.mask).toBe(1 << LAYER.HUNTER_ONLY);
    expect(r.mesh.material.depthTest).toBe(false);
    expect(r.mesh.material.depthWrite).toBe(false);
    expect(r.mesh.visible).toBe(false); // idle: no draw call
    for (let i = 0; i < 10; i++) { r.update(0.1); r.add({ x: i, y: 0, z: 0 }, 5.5, 'step_walk'); }
    expect(['aCenter', 'aParams', 'aColor'].map((k) => (geo.getAttribute(k) as THREE.InstancedBufferAttribute).array)).toEqual(arrays);
    expect(arrays.every((a, k) => a === (geo.getAttribute(['aCenter', 'aParams', 'aColor'][k]) as THREE.InstancedBufferAttribute).array)).toBe(true);
    expect(r.live).toBe(4);
    // the four live slots hold the four newest noises (x = 6..9)
    const c = geo.getAttribute('aCenter') as THREE.InstancedBufferAttribute;
    const xs = [0, 1, 2, 3].map((i) => c.getX(i * 2)).sort((a, b) => a - b);
    expect(xs).toEqual([6, 7, 8, 9]);
    // only the written slot is uploaded
    const p = geo.getAttribute('aParams') as THREE.InstancedBufferAttribute;
    expect(p.updateRanges).toEqual([{ start: ((10 - 1) % 4) * 2 * 4, count: 2 * 4 }]);
    r.update(2.5);
    expect(r.live).toBe(0);
    expect(r.mesh.visible).toBe(false);
    r.dispose();
  });

  it('loudness reads in size and opacity (not only colour); the ring stays above the floor', () => {
    const r = new NoiseRings({ capacity: 3 });
    r.add({ x: 0, y: 0, z: 0 }, 0.8, 'step_sneak');
    r.add({ x: 0, y: 0, z: 0 }, 20, 'door_slam');
    const p = r.mesh.geometry.getAttribute('aParams') as THREE.InstancedBufferAttribute;
    const quiet = { radius: p.getY(0), strength: p.getZ(0) };
    const loud = { radius: p.getY(2), strength: p.getZ(2) };
    expect(loud.radius).toBeGreaterThan(quiet.radius * 5);
    expect(loud.strength).toBeGreaterThan(quiet.strength * 2);
    expect(loud.radius).toBeLessThanOrEqual(RCFG.noiseRings.maxRadiusM);
    expect(RCFG.noiseRings.liftM).toBeGreaterThan(0);
    r.dispose();
  });
});

describe('DecalPool', () => {
  const corners = (pool: DecalPool, i: number): THREE.Vector3[] => {
    const m = new THREE.Matrix4();
    pool.mesh.getMatrixAt(i, m);
    return [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].map(([x, y]) => new THREE.Vector3(x, y, 0).applyMatrix4(m));
  };

  it('floor prints lie liftM above the floor at any yaw (never under it), keep winding, and the oldest is reused', () => {
    const pool = new DecalPool('wet', { capacity: 8 });
    const im = pool.mesh.instanceMatrix.array;
    let minY = Infinity, maxY = -Infinity, checked = 0;
    for (let k = 0; k < 40; k++) {
      const floorY = (k % 3) * 1.5; // ground floor, a raised deck, another level
      const i = pool.addStep('wet_foot', k * 0.3, floorY, -k * 0.2, k * 0.7, k % 2 === 0);
      const m = new THREE.Matrix4();
      pool.mesh.getMatrixAt(i, m);
      expect(m.determinant()).toBeGreaterThan(0); // mirrored prints flip the texture, not the triangles
      for (const c of corners(pool, i)) {
        minY = Math.min(minY, c.y - floorY); maxY = Math.max(maxY, c.y - floorY);
        checked++;
      }
    }
    expect(checked).toBe(160);
    expect(minY).toBeGreaterThan(0); // above the floor, whatever the config says
    expect(minY).toBeCloseTo(RCFG.decals.liftM, 6);
    expect(maxY).toBeCloseTo(RCFG.decals.liftM, 6);
    expect(pool.mesh.instanceMatrix.array).toBe(im); // no reallocation
    expect(pool.mesh.count).toBe(8);
    expect(pool.live).toBe(8);
    pool.dispose();
  });

  it('a left step lands left of the walking line, mirrored; a wall decal sits on the wall, facing out', () => {
    const pool = new DecalPool('wet', { capacity: 4 });
    // walking toward +Z (object yaw 0): left is +X
    const L = pool.addStep('wet_foot', 0, 0, 0, 0, true);
    const R = pool.addStep('wet_foot', 0, 0, 0, 0, false);
    const cx = (i: number): number => corners(pool, i).reduce((s, c) => s + c.x, 0) / 4;
    expect(cx(L)).toBeCloseTo(RCFG.decals.kinds.wet_foot.sideM, 6);
    expect(cx(R)).toBeCloseTo(-RCFG.decals.kinds.wet_foot.sideM, 6);
    const a = pool.mesh.geometry.getAttribute('aDecal') as THREE.InstancedBufferAttribute;
    expect(Math.sign(a.getX(L))).toBe(-1); // mirrored
    expect(Math.sign(a.getX(R))).toBe(1);
    // a handprint on a wall facing -X at x = 1.25: every corner 1 mm in front of it, the normal column = -X
    const W = pool.add('hand', { x: 1.25, y: 1.4, z: -3 }, { x: 0, y: 1, z: 0 }, { x: -1, y: 0, z: 0 });
    for (const c of corners(pool, W)) expect(c.x).toBeCloseTo(1.25 - RCFG.decals.liftM, 6);
    const m = new THREE.Matrix4();
    pool.mesh.getMatrixAt(W, m);
    const n = new THREE.Vector3().setFromMatrixColumn(m, 2);
    expect(n.x).toBeCloseTo(-1, 6);
    // forward along the normal is degenerate: any tangent, still a valid frame
    const D = pool.add('wet_drip', { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
    pool.mesh.getMatrixAt(D, m);
    expect(Math.abs(m.determinant())).toBeGreaterThan(0);
    pool.dispose();
  });

  it('fades by kind: lifeS decals stop counting after their life, lifeS 0 stays', () => {
    const pool = new DecalPool('grime', { capacity: 4, layer: LAYER.CAM_ONLY });
    expect(pool.mesh.layers.mask).toBe(1 << LAYER.CAM_ONLY);
    pool.add('wet_foot', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
    pool.add('hand', { x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 });
    expect(pool.live).toBe(2);
    pool.update(RCFG.decals.kinds.wet_foot.lifeS + 0.1);
    expect(pool.live).toBe(1);
    expect(pool.mesh.visible).toBe(true);
    pool.clear();
    expect(pool.live).toBe(0);
    expect(pool.mesh.visible).toBe(false);
    expect(() => new DecalPool('nope')).toThrow();
    pool.dispose();
  });
});

describe('water', () => {
  it('ripple normal map tiles: the wrap seam is as smooth as the inside', () => {
    lastImage = null;
    const tex = createWaterNormalMap();
    expect(tex.wrapS).toBe(THREE.RepeatWrapping);
    const img = lastImage!;
    expect(img.width).toBe(RCFG.water.normalPx);
    const n = img.width;
    const px = (x: number, y: number, c: number): number => img.data[(y * n + x) * 4 + c];
    // tilt of a column (mean |normal.xy - flat|): a height jump at the wrap would tilt the edge columns hard
    const tilt = (x: number): number => { let t = 0; for (let y = 0; y < n; y++) t += Math.abs(px(x, y, 0) - 128) + Math.abs(px(x, y, 1) - 128); return t / n; };
    const inside = (tilt(n / 4) + tilt(n / 2) + tilt((3 * n) / 4)) / 3;
    const seam = (tilt(0) + tilt(n - 1)) / 2;
    expect(inside).toBeGreaterThan(5); // not a flat map (the first version was: slope too low)
    expect(seam / inside).toBeLessThan(1.6);
    expect(seam / inside).toBeGreaterThan(1 / 1.6);
  });

  it('a surface at the basin height, UVs in world metres', () => {
    const mat = createWaterMaterial();
    expect(mat.customProgramCacheKey()).toBe('es-render-water-1');
    const w = new WaterSurface({ x0: 10, z0: -4, x1: 14, z1: 2 }, -0.3, mat);
    const pos = w.mesh.geometry.getAttribute('position');
    const uv = w.mesh.geometry.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      expect(pos.getY(i)).toBeCloseTo(-0.3, 6);
      expect(uv.getX(i)).toBeCloseTo(pos.getX(i) / RCFG.water.tileM, 6);
    }
    expect(w.mesh.castShadow).toBe(false);
    w.dispose();
  });
});
