// Water for the pool basin (M5 floor 'pool'): a cheap animated surface for the level view.
//
// A lit MeshStandardMaterial (so the flashlight, the pool lights and the camcorder's IR make specular glints on the
// ripples, with the flashlight cookie and shadow) plus three shader changes:
//   - scrolling normals: ONE tileable normal map (painted once on a canvas, seeded) sampled twice at different
//     scales, drifting in different directions, blended (UDN). No geometry animation, no extra pass.
//   - fresnel: looking straight down you see INTO the murky water (base colour, partly transparent, the basin floor
//     faintly through it); toward grazing angles it turns into a mirror of a dark room: darker and opaque.
//   - nothing else: no reflection/refraction render targets (Intel UHD budget).
// One shared clock for every water material: call updateWater(dt) (or setWaterTime(t)) once per frame.
// Nothing below the floor applies to characters and props; the basin and this surface are level geometry below
// y = 0 on purpose (nothing walks in it).
import * as THREE from 'three';
import { Rng } from '../core/rng';
import RCFG from './render.json';

const W = RCFG.water;
const uTime: THREE.IUniform<number> = { value: 0 };
let normalCache: THREE.CanvasTexture | null = null;

/**
 * Tileable ripple normal map (render.json water.normalPx): a height field of sines with INTEGER frequencies on the
 * torus (so it wraps), normals by central differences. Tangent-space, linear (NoColorSpace).
 */
export function createWaterNormalMap(): THREE.CanvasTexture {
  if (normalCache) return normalCache;
  const n = W.normalPx;
  const rng = new Rng(W.seed);
  const waves = Array.from({ length: W.waves }, () => ({
    kx: rng.int(-W.maxFreq, W.maxFreq), ky: rng.int(-W.maxFreq, W.maxFreq), ph: rng.float(0, Math.PI * 2), a: rng.float(0.3, 1),
  })).filter((w) => w.kx !== 0 || w.ky !== 0);
  const h = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v = 0;
      for (const w of waves) v += (w.a / Math.hypot(w.kx, w.ky)) * Math.sin(((w.kx * x + w.ky * y) / n) * Math.PI * 2 + w.ph);
      h[y * n + x] = v;
    }
  }
  const at = (x: number, y: number): number => h[((y + n) % n) * n + ((x + n) % n)];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = n;
  const g = canvas.getContext('2d')!;
  const img = g.createImageData(n, n);
  const k = W.slope;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * k, dy = (at(x, y + 1) - at(x, y - 1)) * k;
      const l = Math.hypot(dx, dy, 1);
      const i = (y * n + x) * 4;
      img.data[i] = Math.round((-dx / l * 0.5 + 0.5) * 255);
      img.data[i + 1] = Math.round((dy / l * 0.5 + 0.5) * 255);
      img.data[i + 2] = Math.round((1 / l * 0.5 + 0.5) * 255);
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.name = 'waterNormal';
  normalCache = tex;
  return tex;
}

/**
 * The water material. Geometry UVs are in WORLD metres / water.tileM (WaterSurface does this; a level-built mesh
 * should do the same so ripple size does not depend on the basin size).
 */
export function createWaterMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(W.color), roughness: W.roughness, metalness: 0,
    normalMap: createWaterNormalMap(), normalScale: new THREE.Vector2(W.normalScale, W.normalScale),
    transparent: true, opacity: 1, depthWrite: true,
  });
  mat.name = 'water';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uWaterTime = uTime;
    sh.uniforms.uWaterA = { value: new THREE.Vector4(W.layerA.scale, W.layerA.dir[0] * W.layerA.speed, W.layerA.dir[1] * W.layerA.speed, 0) };
    sh.uniforms.uWaterB = { value: new THREE.Vector4(W.layerB.scale, W.layerB.dir[0] * W.layerB.speed, W.layerB.dir[1] * W.layerB.speed, 0) };
    sh.uniforms.uWaterF = { value: new THREE.Vector4(W.fresnel.f0, W.fresnel.power, W.fresnel.grazingDark, W.fresnel.opacityNear) };
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uWaterTime;\nuniform vec4 uWaterA;\nuniform vec4 uWaterB;\nuniform vec4 uWaterF;')
      .replace('#include <normal_fragment_maps>', /* glsl */ `
        vec3 wn1 = texture2D(normalMap, vNormalMapUv * uWaterA.x + uWaterTime * uWaterA.yz).xyz * 2.0 - 1.0;
        vec3 wn2 = texture2D(normalMap, vNormalMapUv * uWaterB.x + uWaterTime * uWaterB.yz).xyz * 2.0 - 1.0;
        vec3 mapN = normalize(vec3(wn1.xy + wn2.xy, wn1.z * wn2.z));
        mapN.xy *= normalScale;
        normal = normalize(tbn * mapN);
        // fresnel (Schlick): see into the water when looking down, a dark mirror toward grazing
        float wNdV = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
        float wF = uWaterF.x + (1.0 - uWaterF.x) * pow(1.0 - wNdV, uWaterF.y);
        diffuseColor.rgb *= mix(1.0, uWaterF.z, wF);
        diffuseColor.a = mix(uWaterF.w, 1.0, wF);
      `);
  };
  mat.customProgramCacheKey = () => 'es-render-water-1'; // unique: a shared key would hand this shader to another patched material
  return mat;
}

/** Advance the shared water clock (once per frame, any caller). */
export function updateWater(dt: number): void { uTime.value += dt; }
/** Set the shared water clock (deterministic captures). */
export function setWaterTime(t: number): void { uTime.value = t; }

export interface WaterRect { x0: number; z0: number; x1: number; z1: number }

/**
 * A rectangular water surface at height y (below the pool edge), UVs in world metres / tileM. Add `mesh` to the
 * level root; it receives shadows and casts none.
 */
export class WaterSurface {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;

  constructor(rect: WaterRect, y: number, material: THREE.MeshStandardMaterial = createWaterMaterial()) {
    const w = Math.abs(rect.x1 - rect.x0), d = Math.abs(rect.z1 - rect.z0);
    const segX = Math.max(1, Math.round(w / W.segmentM)), segZ = Math.max(1, Math.round(d / W.segmentM));
    const geo = new THREE.PlaneGeometry(w, d, segX, segZ);
    geo.rotateX(-Math.PI / 2); // +Z normal -> +Y
    const cx = (rect.x0 + rect.x1) / 2, cz = (rect.z0 + rect.z1) / 2;
    geo.translate(cx, y, cz);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / W.tileM, -pos.getZ(i) / W.tileM);
    uv.needsUpdate = true;
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = 'water';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    this.mesh = mesh;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
