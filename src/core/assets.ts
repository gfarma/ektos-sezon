// Asset loading (browser only): GLB through GLTFLoader with KTX2 (Basis), Meshopt and Draco decoders, textures
// through KTX2Loader / TextureLoader. Everything is cached per URL. Decoder files are served from public/libs/
// (basis/ is shipped by the textures workstream; draco/ is only fetched if a GLB actually uses Draco).
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export type { GLTF };

let gltfLoader: GLTFLoader | null = null;
let ktx2Loader: KTX2Loader | null = null;
let texLoader: THREE.TextureLoader | null = null;
const glbCache = new Map<string, Promise<GLTF>>();
const texCache = new Map<string, Promise<THREE.Texture>>();

/** URL of a file under public/, prefixed with the deploy base (works under any GitHub Pages sub-path). */
export function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL ?? '/';
  if (/^(https?:|data:|blob:)/.test(path)) return path;
  return base.replace(/\/?$/, '/') + path.replace(/^\/+/, '');
}

/** Call once after the renderer exists (KTX2 needs it to pick a GPU format). Idempotent. */
export function initAssets(renderer: THREE.WebGLRenderer): void {
  if (gltfLoader) return;
  ktx2Loader = new KTX2Loader().setTranscoderPath(assetUrl('libs/basis/')).detectSupport(renderer);
  const draco = new DRACOLoader().setDecoderPath(assetUrl('libs/draco/'));
  gltfLoader = new GLTFLoader().setKTX2Loader(ktx2Loader).setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
  texLoader = new THREE.TextureLoader();
}

/** The shared KTX2 loader (e.g. for render/materials.ts initMaterials(renderer, shared)). Null before initAssets. */
export function sharedKTX2(): KTX2Loader | null { return ktx2Loader; }

function need(): GLTFLoader {
  if (!gltfLoader) throw new Error('assets: call initAssets(renderer) first');
  return gltfLoader;
}

/** Load (once) and cache a GLB. The cached GLTF is shared: clone what you mutate. */
export function loadGLB(url: string): Promise<GLTF> {
  let p = glbCache.get(url);
  if (!p) {
    const loader = need();
    p = loader.loadAsync(url);
    p.catch(() => glbCache.delete(url)); // a failed load may be retried
    glbCache.set(url, p);
  }
  return p;
}

/** Load (once) and cache a texture: .ktx2 through Basis, anything else through TextureLoader. */
export function loadTexture(url: string, srgb: boolean): Promise<THREE.Texture> {
  const key = `${url}|${srgb ? 's' : 'l'}`;
  let p = texCache.get(key);
  if (!p) {
    need();
    p = (url.endsWith('.ktx2') ? ktx2Loader!.loadAsync(url) : texLoader!.loadAsync(url)).then((t) => {
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      if (!url.endsWith('.ktx2')) t.flipY = false; // glTF / KTX2 orientation everywhere
      t.needsUpdate = true;
      return t;
    });
    p.catch(() => texCache.delete(key));
    texCache.set(key, p);
  }
  return p;
}

/** Drop cached entries (quality change, tests). GPU resources stay with whoever holds them. */
export function clearAssetCache(): void {
  glbCache.clear();
  texCache.clear();
}
