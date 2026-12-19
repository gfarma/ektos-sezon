// Pickup glint: objective items read at 3-5 m in the local flashlight's beam (wave-3 playtest: items were tiny,
// dimmer than the floor's glare, never found unaided).
//
// A shader term on the item's OWN material (an emissive add after <emissivemap_fragment>): its own colour lifted
// face-on (base x albedo: it keeps its hue) blending to a pale sheen toward the silhouette (rim x fresnel), a slow breath (render.json glint.pulseHz, far under any flash rate), and ONLY inside the local
// flashlight's beam: cone (spill edge → core), the lamp's level (flicker, battery), a distance falloff. In the dark
// nothing glints (no radar); under the beam the item's edges catch the light like metal and plastic do.
//
// Cost: one program per patched material kind (compiled at PostChain.prewarm, like every material: apply it while the
// level is built), one shared uniform set written once per frame by LightPool.update (from the local flashlight and
// the camera it is attached to). Values only afterwards: no recompiles, no extra light.
//
// Usage (level / client): items share batched materials with props, so patch an OWNED clone of each item material:
//   const m = applyPickupGlint(ownedClone(stdMat(...)));   // before prewarm
// The term is computed in VIEW space with the uniforms of the camera the pool follows (LightPool.attachToCamera).
import * as THREE from 'three';
import RCFG from './render.json';

const G = RCFG.glint;

/** customProgramCacheKey suffix of every glinted material (appended to the material's own key). */
export const GLINT_CACHE_KEY = 'es-render-glint-1';

/** The shared uniforms (one write per frame for every glinted material). */
export interface GlintUniforms {
  /** the flashlight in view space */
  uGlintPos: { value: THREE.Vector3 };
  uGlintDir: { value: THREE.Vector3 };
  /** cos of the beam's outer (spill) and inner (core) half-angles */
  uGlintCos: { value: THREE.Vector2 };
  /** the lamp's level now (0 = off), times the beam's brightness gear */
  uGlintLevel: { value: number };
  uGlintTime: { value: number };
}

export const GLINT_UNIFORMS: GlintUniforms = {
  uGlintPos: { value: new THREE.Vector3() },
  uGlintDir: { value: new THREE.Vector3(0, 0, -1) },
  uGlintCos: { value: new THREE.Vector2(0.8, 0.9) },
  uGlintLevel: { value: 0 },
  uGlintTime: { value: 0 },
};

function num(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`glint: not a finite number ${n}`);
  const s = String(n);
  return /[.eE]/.test(s) ? `(${s})` : `(${s}.0)`;
}

const color = new THREE.Color(G.color);
const DECL = /* glsl */ `
uniform vec3 uGlintPos;
uniform vec3 uGlintDir;
uniform vec2 uGlintCos;
uniform float uGlintLevel;
uniform float uGlintTime;
`;
const MAIN = /* glsl */ `
  if (uGlintLevel > 0.0) {
    vec3 gP = -vViewPosition;
    vec3 gL = gP - uGlintPos;
    float gD = length(gL);
    float gCone = smoothstep(uGlintCos.x, uGlintCos.y, dot(gL / max(gD, 1e-4), uGlintDir));
    float gFall = 1.0 / (1.0 + (gD / ${num(G.refM)}) * (gD / ${num(G.refM)})) * (1.0 - smoothstep(${num(G.maxM * 0.8)}, ${num(G.maxM)}, gD));
    float gFres = pow(1.0 - clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), ${num(G.rimPow)});
    float gPulse = 1.0 - ${num(G.pulseDepth)} + ${num(G.pulseDepth)} * (0.5 + 0.5 * sin(uGlintTime * ${num(G.pulseHz * Math.PI * 2)}));
    // face-on: the item's own colour lifted (it keeps its hue); toward the silhouette: a pale sheen
    vec3 gCol = mix(diffuseColor.rgb * ${num(G.base)}, vec3(${num(color.r)}, ${num(color.g)}, ${num(color.b)}) * ${num(G.rim)}, gFres);
    totalEmissiveRadiance += gCol * (gCone * gFall * gPulse * uGlintLevel);
  }
`;

/** The glint's onBeforeCompile wrappers. A material is glinted when its onBeforeCompile is one of them: a clone that
 *  copies onBeforeCompile and customProgramCacheKey (level view.ts ownedClone) is glinted already (same program),
 *  Material.clone() copies neither, so its clone is plain and may be patched. */
const wrappers = new WeakSet<object>();
const DECL_MARK = 'uniform float uGlintLevel;';
const defaultKey = THREE.Material.prototype.customProgramCacheKey;

/**
 * Make `mat` glint in the local flashlight's beam. Patch only a material the item owns (a clone): every mesh drawn
 * with it glints. Keeps the material's own onBeforeCompile (runs it first) and its program key: its explicit
 * customProgramCacheKey, or (three's default key) its own onBeforeCompile source, then GLINT_CACHE_KEY. Two materials
 * with different own patches never share a program. Idempotent, also on a clone that copied the patch (never injected
 * twice). Call before PostChain.prewarm().
 */
export function applyPickupGlint<T extends THREE.Material>(mat: T): T {
  if (isGlinted(mat)) return mat;
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  // three's default key is onBeforeCompile.toString(), which would be this wrapper for every glinted material
  const ownKey = prevKey === defaultKey ? prevCompile.toString() : null;
  const wrapper: THREE.Material['onBeforeCompile'] = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    if (shader.fragmentShader.includes(DECL_MARK)) return; // already glinted (a patch chain copied by a clone)
    const at = '#include <emissivemap_fragment>';
    if (!shader.fragmentShader.includes(at)) throw new Error('glint: no emissivemap_fragment in the shader (not a lit standard material?)');
    Object.assign(shader.uniforms, GLINT_UNIFORMS);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>${DECL}`)
      .replace(at, `${at}${MAIN}`);
  };
  wrappers.add(wrapper);
  mat.onBeforeCompile = wrapper;
  mat.customProgramCacheKey = () => {
    const k = ownKey ?? prevKey.call(mat);
    return k.endsWith(GLINT_CACHE_KEY) ? k : k + GLINT_CACHE_KEY;
  };
  mat.needsUpdate = true;
  return mat;
}

/** Is this material patched by applyPickupGlint (itself, or a clone that copied its onBeforeCompile)? */
export function isGlinted(mat: THREE.Material): boolean {
  return wrappers.has(mat.onBeforeCompile);
}

const tmpP = new THREE.Vector3();
const tmpT = new THREE.Vector3();

/**
 * Per frame (LightPool.update does it): the beam from `light` (world transform current) as seen from `camera`
 * (matrixWorldInverse current), at `level` (0 = off), the core beam's half-angle `coreRad`, time `t` (s).
 */
export function updateGlint(light: THREE.SpotLight, camera: THREE.Camera, level: number, coreRad: number, t: number): void {
  const u = GLINT_UNIFORMS;
  const view = camera.matrixWorldInverse;
  tmpP.setFromMatrixPosition(light.matrixWorld).applyMatrix4(view);
  tmpT.setFromMatrixPosition(light.target.matrixWorld).applyMatrix4(view);
  u.uGlintPos.value.copy(tmpP);
  u.uGlintDir.value.subVectors(tmpT, tmpP).normalize();
  const outer = Math.max(light.angle, coreRad);
  const inner = Math.max(0, Math.min(coreRad, outer) * (1 - G.edgeSoft));
  u.uGlintCos.value.set(Math.cos(outer), Math.cos(inner));
  u.uGlintLevel.value = Math.max(0, level);
  u.uGlintTime.value = t;
}
