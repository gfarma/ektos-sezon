// Runtime PBR material factory (owner: textures workstream).
// Definitions come from src/config/materials.json; textures from public/<root> (KTX2, made by tools/fetch_textures.mjs).
//
// - getMaterial(id, quality): shared MeshStandardMaterial per id + texture size. Returned immediately with the scalar
//   fallback colour; maps are loaded lazily and bound when they arrive (call preloadMaterials during the loading
//   screen so no shader program changes happen mid-round).
// - Missing/broken texture files never throw: the material keeps its scalar colour and warns once per id.
// - Kit and props are UV-mapped in metres, so texture.repeat = 1 / tiling.
// - KTX2 textures are flipY = false (glTF convention), so the normal map Y is negated (normalScale.y < 0), as
//   GLTFLoader does for meshes without a TANGENT attribute. Export GLBs without tangents.
// - ORM: AO in R, roughness in G, metalness in B; aoMap, roughnessMap and metalnessMap are the same texture.
//   A material may list only some maps (e.g. water: a normal map only; colour/roughness stay scalar).
// - applyAO(): baked AO on uv channel 1 that also darkens DIRECT light (three's aoMap only touches indirect light).
// - 'scroll' (metres per second) moves a material's maps; updateMaterials(timeS) sets the offsets (call per frame).
// - 'macro' = large-scale world-space variation of albedo/roughness that breaks visible texture repetition. Every
//   material made here carries the same shader patch (define ES_MACRO when the preset's textureSize >= the json's
//   macro.minTextureSize); per-material amounts are a uniform, so materials of one map family share ONE program.
import * as THREE from 'three';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import materialsJson from '../config/materials.json';
import type { QualityPreset } from '../core/config';

export interface MaterialSource { site: string; id: string; url: string }
export interface MaterialDef {
  source: MaterialSource | null;
  /** any subset of the three maps (paths under the textures root); null = scalar-only */
  maps: { color?: string; normal?: string; orm?: string } | null;
  /** metres covered by one texture repeat: square, or [u, v] */
  tiling: number | number[];
  /** texture rotation in degrees (e.g. vertical planks from a horizontal-plank texture) */
  rotation?: number;
  /** fallback albedo (no maps, or maps missing); the albedo itself when there is no colour map */
  color: string;
  /** albedo multiplier applied when the colour map is bound */
  tint?: string;
  roughness: number; roughMin?: number;
  metalness: number;
  normalScale: number;
  emissive?: string;
  emissiveIntensity?: number;
  transparent?: boolean;
  opacity?: number;
  /** map scroll in metres per second [u, v] (UV metres); applied by updateMaterials(timeS) */
  scroll?: number[];
  /**
   * world-space macro variation [periodM, albedoAmount, roughnessAmount, patch?] (amounts 0..1, 0 = off). Without
   * 'patch': smooth +/- variation of albedo and roughness. With patch (0..1 threshold on the noise): patches above
   * the threshold get darker by albedoAmount and smoother by roughnessAmount (damp patches that never repeat).
   */
  macro?: number[];
}
interface MaterialsConfig {
  root: string;
  lowSuffix: string;
  macro?: { minTextureSize: number };
  materials: Record<string, MaterialDef>;
}

const CONFIG = materialsJson as unknown as MaterialsConfig;
const DEFS = CONFIG.materials;
const UNKNOWN: MaterialDef = { source: null, maps: null, tiling: 1, color: '#808080', roughness: 0.9, metalness: 0, normalScale: 1 };
const AO_CACHE_KEY = 'es-direct-ao-1';
const STD_CACHE_KEY = 'es-std-1';
const KINDS = ['color', 'normal', 'orm'] as const;
type Kind = (typeof KINDS)[number];

interface BoundMaps { color: THREE.Texture | null; normal: THREE.Texture | null; orm: THREE.Texture | null }
interface Entry {
  id: string;
  def: MaterialDef;
  size: number;
  anisotropy: number;
  base: THREE.MeshStandardMaterial;
  instances: Set<THREE.MeshStandardMaterial>;
  variants: Map<string, THREE.MeshStandardMaterial>;
  maps: BoundMaps | null;
  ready: Promise<void>;
}
/** Per-material shader-patch state, captured by the material's onBeforeCompile closure (survives the level view's
 * practice of copying onBeforeCompile/customProgramCacheKey onto clones). */
interface PatchState { macro: THREE.Vector4; roughMin: { value: number }; directAO: boolean }

let ktx2: KTX2Loader | null = null;
let maxAnisotropy = 1;
let resolveInit: () => void = () => {};
const initDone = new Promise<void>((r) => { resolveInit = r; });
let initCalled = false;
const entries = new Map<string, Entry>();
const sourceTextures = new Map<string, Promise<THREE.Texture | null>>(); // url -> loaded base texture
const ownTextures = new WeakSet<THREE.Texture>();
const patchStates = new WeakMap<THREE.Material, PatchState>();
const warned = new Set<string>();

function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[materials] ${msg}`);
}

/** Call once after the renderer exists. Pass an existing KTX2Loader to share its transcoder workers. */
export function initMaterials(renderer: THREE.WebGLRenderer, shared?: KTX2Loader): void {
  ktx2 = shared ?? new KTX2Loader().setTranscoderPath(`${import.meta.env.BASE_URL}libs/basis/`).detectSupport(renderer);
  maxAnisotropy = Math.max(1, renderer.capabilities.getMaxAnisotropy());
  initCalled = true;
  resolveInit();
}

export function materialIds(): string[] { return Object.keys(DEFS).sort(); }
export function materialDef(id: string): MaterialDef | undefined { return DEFS[id]; }

function texSize(quality: QualityPreset): number { return quality.textureSize <= 512 ? 512 : 1024; }
function macroEnabled(size: number): boolean { return CONFIG.macro !== undefined && size >= CONFIG.macro.minTextureSize; }

function urlFor(file: string, size: number): string {
  const name = size === 512 ? lowName(file, CONFIG.lowSuffix) : file;
  return `${import.meta.env.BASE_URL}${CONFIG.root}${name}`;
}
function lowName(file: string, suffix: string): string {
  const dot = file.lastIndexOf('.');
  return file.slice(0, dot) + suffix + file.slice(dot);
}
function tilingUV(def: MaterialDef): [number, number] {
  return Array.isArray(def.tiling) ? [def.tiling[0], def.tiling[1]] : [def.tiling, def.tiling];
}

function loadSourceTexture(url: string): Promise<THREE.Texture | null> {
  let p = sourceTextures.get(url);
  if (!p) {
    p = initDone.then(async () => {
      try {
        if (url.endsWith('.ktx2')) return await ktx2!.loadAsync(url);
        const t = await new THREE.TextureLoader().loadAsync(url);
        t.flipY = false; // same orientation convention as KTX2 / glTF
        return t;
      } catch {
        return null;
      }
    });
    sourceTextures.set(url, p);
  }
  return p;
}

function prepare(base: THREE.Texture, def: MaterialDef, srgb: boolean, anisotropy: number): THREE.Texture {
  const t = base.clone(); // shares the Source: one GPU upload for every material using this file
  const [tu, tv] = tilingUV(def);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1 / tu, 1 / tv);
  t.rotation = THREE.MathUtils.degToRad(def.rotation ?? 0);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = Math.min(anisotropy, maxAnisotropy);
  t.needsUpdate = true;
  ownTextures.add(t);
  return t;
}

// ---------------------------------------------------------------- shader patch (macro variation + direct-light AO)

const MACRO_VERT_DECL = `
#ifdef ES_MACRO
varying vec3 vEsWorld;
#endif`;
const MACRO_VERT_MAIN = `
#ifdef ES_MACRO
	vec4 esWorld = vec4( transformed, 1.0 );
	#ifdef USE_BATCHING
		esWorld = batchingMatrix * esWorld;
	#endif
	#ifdef USE_INSTANCING
		esWorld = instanceMatrix * esWorld;
	#endif
	vEsWorld = ( modelMatrix * esWorld ).xyz;
#endif`;
const MACRO_FRAG_DECL = `
#ifdef ES_MACRO
varying vec3 vEsWorld;
uniform vec4 esMacro; // x: cycles per metre, y: albedo amount, z: roughness amount, w: patch threshold (0 = smooth)
float esHash( vec3 p ) {
	p = fract( p * 0.3183099 + 0.1 );
	p *= 17.0;
	return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) );
}
float esNoise( vec3 x ) {
	vec3 i = floor( x );
	vec3 f = fract( x );
	f = f * f * ( 3.0 - 2.0 * f );
	return mix( mix( mix( esHash( i ), esHash( i + vec3( 1.0, 0.0, 0.0 ) ), f.x ),
	                 mix( esHash( i + vec3( 0.0, 1.0, 0.0 ) ), esHash( i + vec3( 1.0, 1.0, 0.0 ) ), f.x ), f.y ),
	            mix( mix( esHash( i + vec3( 0.0, 0.0, 1.0 ) ), esHash( i + vec3( 1.0, 0.0, 1.0 ) ), f.x ),
	                 mix( esHash( i + vec3( 0.0, 1.0, 1.0 ) ), esHash( i + vec3( 1.0, 1.0, 1.0 ) ), f.x ), f.y ), f.z );
}
#endif`;
const MACRO_FRAG_ALBEDO = `
#ifdef ES_MACRO
	float esMacroR = 1.0;
	if ( esMacro.y + esMacro.z > 0.0 ) {
		vec3 esP = vEsWorld * esMacro.x;
		float esN = esNoise( esP ) * 0.65 + esNoise( esP * 2.31 + 11.7 ) * 0.35;
		if ( esMacro.w > 0.0 ) {
			esN += ( esNoise( esP * 7.3 + 3.1 ) - 0.5 ) * 0.12; // ragged patch edges
			float esM = smoothstep( esMacro.w - 0.02, esMacro.w + 0.02, esN );
			diffuseColor.rgb *= 1.0 - esMacro.y * esM;
			esMacroR = 1.0 - esMacro.z * esM;
		} else {
			diffuseColor.rgb *= 1.0 + esMacro.y * ( esN - 0.5 ) * 2.0;
			esMacroR = 1.0 + esMacro.z * ( esN - 0.5 ) * 2.0;
		}
	}
#endif`;
// materials.json roughMin: worn floors never mirror the flashlight as a small white spot that looks like a pickup
const ROUGH_MIN_FRAG = `
	roughnessFactor = max( roughnessFactor, esRoughMin );`;
const MACRO_FRAG_ROUGH = `
#ifdef ES_MACRO
	roughnessFactor = clamp( roughnessFactor * esMacroR, 0.0, 1.0 );
#endif`;
const AO_FRAG = `
#ifdef USE_AOMAP
	float esAO = ambientOcclusion;
	#if defined( ES_ORM_AO ) && defined( USE_ROUGHNESSMAP )
		float esMicroAO = mix( 1.0, texture2D( roughnessMap, vRoughnessMapUv ).r, aoMapIntensity );
		reflectedLight.indirectDiffuse *= esMicroAO;
		esAO *= esMicroAO;
	#endif
	reflectedLight.directDiffuse *= esAO;
	reflectedLight.directSpecular *= esAO;
#endif`;

function patchShader(shader: THREE.WebGLProgramParametersWithUniforms, s: PatchState): void {
  shader.uniforms.esMacro = { value: s.macro };
  shader.uniforms.esRoughMin = s.roughMin;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>${MACRO_VERT_DECL}`)
    .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>${MACRO_VERT_MAIN}`);
  let frag = shader.fragmentShader
    .replace('#include <common>', `#include <common>\nuniform float esRoughMin;${MACRO_FRAG_DECL}`)
    .replace('#include <map_fragment>', `#include <map_fragment>${MACRO_FRAG_ALBEDO}`)
    .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>${MACRO_FRAG_ROUGH}${ROUGH_MIN_FRAG}`);
  if (s.directAO) frag = frag.replace('#include <aomap_fragment>', `#include <aomap_fragment>${AO_FRAG}`);
  shader.fragmentShader = frag;
}

/** Install the shared patch on a material (idempotent); returns its state. */
function patchState(mat: THREE.MeshStandardMaterial): PatchState {
  let s = patchStates.get(mat);
  if (!s) {
    const st: PatchState = { macro: new THREE.Vector4(), roughMin: { value: 0 }, directAO: false };
    s = st;
    patchStates.set(mat, st);
    mat.onBeforeCompile = (shader) => patchShader(shader, st);
    mat.customProgramCacheKey = () => (st.directAO ? AO_CACHE_KEY : STD_CACHE_KEY);
  }
  return s;
}

function makeScalar(def: MaterialDef, name: string, size: number): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    name,
    color: new THREE.Color(def.color),
    roughness: def.roughness,
    metalness: def.metalness,
  });
  if (def.emissive) { m.emissive.set(def.emissive); m.emissiveIntensity = def.emissiveIntensity ?? 1; }
  if (def.transparent) { m.transparent = true; m.opacity = def.opacity ?? 1; m.depthWrite = false; }
  const s = patchState(m);
  s.roughMin.value = def.roughMin ?? 0;
  if (macroEnabled(size)) {
    m.defines = { ...m.defines, ES_MACRO: '' };
    const [period, albedo, rough, patch] = def.macro ?? [1, 0, 0, 0];
    s.macro.set(1 / Math.max(1e-3, period), albedo, rough, patch ?? 0);
  }
  return m;
}

function bind(mat: THREE.MeshStandardMaterial, e: Entry): void {
  const t = e.maps;
  if (!t) return;
  const def = e.def;
  if (t.color) { mat.map = t.color; mat.color.set(def.tint ?? '#ffffff'); }
  if (t.normal) { mat.normalMap = t.normal; mat.normalScale.set(def.normalScale, -def.normalScale); }
  if (t.orm) {
    mat.roughnessMap = t.orm;
    mat.metalnessMap = t.orm;
    if (mat.userData.esBakedAO) mat.defines = { ...mat.defines, ES_ORM_AO: '' };
    else mat.aoMap = t.orm;
  }
  mat.needsUpdate = true;
}

function startLoading(e: Entry): Promise<void> {
  const def = e.def;
  const maps = def.maps;
  if (!maps) return Promise.resolve();
  if (!initCalled) warnOnce('init', 'getMaterial() before initMaterials(): textures load once initMaterials() runs');
  const kinds = KINDS.filter((k) => typeof maps[k] === 'string');
  return Promise.all(kinds.map((k) => loadSourceTexture(urlFor(maps[k]!, e.size)))).then((loaded) => {
    const missing = kinds.filter((_, i) => !loaded[i]);
    if (missing.length) warnOnce(`tex:${e.id}`, `${e.id}: missing ${missing.join(', ')} (${e.size} px); using fallback colour where needed`);
    const got = (k: Kind): THREE.Texture | null => {
      const i = kinds.indexOf(k);
      return i >= 0 && loaded[i] ? prepare(loaded[i]!, def, k === 'color', e.anisotropy) : null;
    };
    e.maps = { color: got('color'), normal: got('normal'), orm: got('orm') };
    for (const m of e.instances) bind(m, e);
  });
}

function entryFor(id: string, quality: QualityPreset): Entry {
  const size = texSize(quality);
  const key = `${id}@${size}`;
  let e = entries.get(key);
  if (!e) {
    let def = DEFS[id];
    if (!def) { warnOnce(`id:${id}`, `unknown material id "${id}": grey fallback`); def = UNKNOWN; }
    const base = makeScalar(def, id, size);
    e = { id, def, size, anisotropy: quality.anisotropy, base, instances: new Set([base]), variants: new Map(), maps: null, ready: Promise.resolve() };
    entries.set(key, e);
    e.ready = startLoading(e);
  } else if (e.anisotropy !== quality.anisotropy) {
    e.anisotropy = quality.anisotropy;
    if (e.maps) for (const t of [e.maps.color, e.maps.normal, e.maps.orm]) if (t) { t.anisotropy = Math.min(e.anisotropy, maxAnisotropy); t.needsUpdate = true; }
  }
  return e;
}

/** Shared material for a materials.json id at the preset's texture size. Never throws. */
export function getMaterial(id: string, quality: QualityPreset): THREE.MeshStandardMaterial {
  return entryFor(id, quality).base;
}

/**
 * A variant of getMaterial(id) carrying a baked AO texture (uv channel 1), cached per (id, size, aoMap).
 * Tracked like the base material, so maps bound later reach it too (unlike a caller-side .clone()).
 */
export function getMaterialWithAO(id: string, quality: QualityPreset, bakedAO: THREE.Texture, strength: number): THREE.MeshStandardMaterial {
  const e = entryFor(id, quality);
  let m = e.variants.get(bakedAO.uuid);
  if (!m) {
    m = makeScalar(e.def, `${id}+ao`, e.size);
    applyAO(m, strength, bakedAO);
    e.variants.set(bakedAO.uuid, m);
    e.instances.add(m);
    bind(m, e);
  } else m.aoMapIntensity = strength;
  return m;
}

/**
 * Ambient occlusion that also darkens direct lighting (flashlight, fixtures), with the given strength (0..1).
 * - bakedAO given: it becomes mat.aoMap on uv channel 1 (aoMap.channel = 1); a tiled ORM micro-AO, if this material
 *   has one, is multiplied in by the shader patch.
 * - no bakedAO: a foreign mat.aoMap (e.g. from a GLB) is moved to channel 1; this module's own ORM aoMap stays on
 *   channel 0 (tiled) and only gains strength + direct-light darkening.
 * One shared program per material configuration (constant customProgramCacheKey).
 */
export function applyAO(mat: THREE.MeshStandardMaterial, strength: number, bakedAO?: THREE.Texture): void {
  if (bakedAO) mat.aoMap = bakedAO;
  if (mat.aoMap && !ownTextures.has(mat.aoMap)) {
    mat.aoMap.channel = 1;
    mat.userData.esBakedAO = true;
    if (mat.roughnessMap && ownTextures.has(mat.roughnessMap)) mat.defines = { ...mat.defines, ES_ORM_AO: '' };
  }
  mat.aoMapIntensity = strength;
  patchState(mat).directAO = true;
  mat.needsUpdate = true;
}

/**
 * Advance scrolling maps ('scroll' in materials.json, metres per second) to absolute time timeS (seconds).
 * Absolute, not incremental: every client shows the same phase for the same clock. Offsets wrap at one repeat, and
 * only the uv transform uniform changes (no program or texture upload). Call once per frame.
 */
export function updateMaterials(timeS: number): void {
  for (const e of entries.values()) {
    const sc = e.def.scroll;
    if (!sc || !e.maps) continue;
    const [tu, tv] = tilingUV(e.def);
    const ou = ((sc[0] * timeS) / tu) % 1, ov = ((sc[1] * timeS) / tv) % 1;
    for (const t of [e.maps.color, e.maps.normal, e.maps.orm]) if (t) t.offset.set(ou, ov);
  }
}

/** Resolve when every listed material has its maps bound (or has fallen back). Never rejects. */
export async function preloadMaterials(ids: string[], quality: QualityPreset, onProgress?: (f01: number) => void): Promise<void> {
  const uniq = [...new Set(ids)];
  if (uniq.length === 0) { onProgress?.(1); return; }
  let done = 0;
  await Promise.all(uniq.map((id) => entryFor(id, quality).ready.then(() => { done++; onProgress?.(done / uniq.length); })));
}

/** Exact bytes of compressed texture data loaded (what is uploaded to the GPU) and counts, for debug overlays. */
export function materialStats(): { materials: number; textures: number; gpuBytes: number } {
  let materials = 0;
  for (const e of entries.values()) materials += e.instances.size;
  const seen = new Set<unknown>();
  let gpuBytes = 0;
  for (const e of entries.values()) {
    if (!e.maps) continue;
    for (const t of [e.maps.color, e.maps.normal, e.maps.orm]) {
      if (!t || seen.has(t.source)) continue;
      seen.add(t.source);
      const mips = t.mipmaps as Array<{ data?: ArrayBufferView }> | undefined;
      if (mips && mips.length) for (const m of mips) gpuBytes += m.data?.byteLength ?? 0;
      else {
        const img = t.image as { width?: number; height?: number } | null;
        gpuBytes += Math.round((img?.width ?? 0) * (img?.height ?? 0) * 4 * 4 / 3);
      }
    }
  }
  return { materials, textures: seen.size, gpuBytes };
}

/** Free every material and texture made here (e.g. after a quality change). Later getMaterial calls rebuild. */
export function disposeMaterials(): void {
  for (const e of entries.values()) {
    for (const m of e.instances) m.dispose();
    if (e.maps) for (const t of [e.maps.color, e.maps.normal, e.maps.orm]) t?.dispose();
  }
  entries.clear();
  for (const p of sourceTextures.values()) void p.then((t) => t?.dispose());
  sourceTextures.clear();
}
