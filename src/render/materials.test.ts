// Unit tests for render/materials.ts (owner: textures workstream). Node, no WebGL: a fake KTX2 loader hands back
// plain textures so the binding rules (colour spaces, tiling, ORM sharing, normal Y sign, fallbacks) are checked.
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import materialsJson from '../config/materials.json';
import { QUALITY } from '../core/config';
import type { QualityPreset } from '../core/config';
import { applyAO, getMaterial, getMaterialWithAO, initMaterials, materialDef, materialIds, preloadMaterials } from './materials';

const requested: string[] = [];
const fakeLoader = {
  loadAsync: async (url: string) => {
    requested.push(url);
    if (url.includes('/brick/normal')) throw new Error('404'); // planted missing file
    return new THREE.Texture();
  },
} as unknown as KTX2Loader;
const fakeRenderer = { capabilities: { getMaxAnisotropy: () => 8 } } as unknown as THREE.WebGLRenderer;
const medium = QUALITY.medium as QualityPreset;
const low = QUALITY.low as QualityPreset;
const warnings: string[] = [];
vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warnings.push(String(a[0])); });
const ids = Object.keys((materialsJson as unknown as { materials: Record<string, unknown> }).materials);

describe('materials', () => {
  it('every id builds a material with its fallback colour before textures arrive', () => {
    for (const id of ids) {
      const m = getMaterial(id, medium);
      expect(m).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect('#' + m.color.getHexString()).toBe(materialDef(id)!.color.toLowerCase());
    }
    expect(materialIds().length).toBe(ids.length);
  });

  it('unknown id falls back to grey and warns once', () => {
    const a = getMaterial('no_such_material', medium);
    getMaterial('no_such_material', medium);
    expect(a.color.getHexString()).toBe('808080');
    expect(warnings.filter((w) => w.includes('no_such_material')).length).toBe(1);
  });

  it('binds maps: sRGB colour, linear normal/orm, ORM shared by ao/roughness/metalness, tiling, normal Y negated', async () => {
    initMaterials(fakeRenderer, fakeLoader);
    await preloadMaterials(['carpet_hotel', 'fabric_bed'], medium);
    const m = getMaterial('carpet_hotel', medium);
    const def = materialDef('carpet_hotel')!;
    expect(m.map?.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(m.normalMap?.colorSpace).toBe(THREE.NoColorSpace);
    expect(m.roughnessMap).toBe(m.metalnessMap);
    expect(m.aoMap).toBe(m.roughnessMap);
    expect(m.aoMap?.channel).toBe(0);
    expect(m.map?.wrapS).toBe(THREE.RepeatWrapping);
    expect(m.map?.repeat.x).toBeCloseTo(1 / (def.tiling as number));
    expect(m.normalScale.x).toBeCloseTo(def.normalScale);
    expect(m.normalScale.y).toBeCloseTo(-def.normalScale);
    expect('#' + m.color.getHexString()).toBe(def.tint);
    expect(m.map?.anisotropy).toBe(Math.min(medium.anisotropy, 8));
    const bed = getMaterial('fabric_bed', medium);
    const t = materialDef('fabric_bed')!.tiling as number[];
    expect(bed.map?.repeat.x).toBeCloseTo(1 / t[0]);
    expect(bed.map?.repeat.y).toBeCloseTo(1 / t[1]);
    expect(requested.some((u) => u.endsWith('carpet_hotel/color.ktx2'))).toBe(true);
  });

  it('textureSize 512 loads the _512 files and is cached separately', async () => {
    await preloadMaterials(['carpet_hotel'], low);
    expect(requested.some((u) => u.endsWith('carpet_hotel/color_512.ktx2'))).toBe(true);
    expect(getMaterial('carpet_hotel', low)).not.toBe(getMaterial('carpet_hotel', medium));
    expect(getMaterial('carpet_hotel', low)).toBe(getMaterial('carpet_hotel', low));
  });

  it('a missing file never throws: other maps bind, one warning per id', async () => {
    await preloadMaterials(['brick'], medium);
    await preloadMaterials(['brick'], low);
    await preloadMaterials(['brick'], medium);
    const m = getMaterial('brick', medium);
    expect(m.normalMap).toBeNull();
    expect(m.map).not.toBeNull();
    expect(getMaterial('brick', low).normalMap).toBeNull();
    expect(warnings.filter((w) => w.includes('brick:')).length).toBe(1);
  });

  it('applyAO: baked AO on uv1, ORM micro-AO kept via define, direct light patched, one shared program key', async () => {
    await preloadMaterials(['concrete', 'terrazzo'], medium);
    const baked = new THREE.Texture();
    const a = getMaterialWithAO('concrete', medium, baked, 0.7);
    const b = getMaterialWithAO('terrazzo', medium, new THREE.Texture(), 0.7);
    expect(a.aoMap).toBe(baked);
    expect(baked.channel).toBe(1);
    expect(a.aoMapIntensity).toBeCloseTo(0.7);
    expect(a.defines?.ES_ORM_AO).toBe('');
    expect(a.roughnessMap).toBe(getMaterial('concrete', medium).roughnessMap);
    expect(a.customProgramCacheKey()).toBe(b.customProgramCacheKey());
    expect(getMaterialWithAO('concrete', medium, baked, 0.7)).toBe(a);
    // The patch must actually land in three's fragment shader (fails if three renames the chunk).
    const shader = { fragmentShader: THREE.ShaderLib.physical.fragmentShader, vertexShader: '', uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms;
    a.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('reflectedLight.directDiffuse *= esAO;');
    expect(shader.fragmentShader).toContain('reflectedLight.directSpecular *= esAO;');
    // Own ORM aoMap without baked AO: stays tiled on channel 0.
    const own = getMaterial('parquet', medium).clone();
    await preloadMaterials(['parquet'], medium);
    const p = getMaterial('parquet', medium);
    applyAO(p, 0.5);
    expect(p.aoMap?.channel).toBe(0);
    expect(p.aoMapIntensity).toBeCloseTo(0.5);
    expect(own).toBeInstanceOf(THREE.MeshStandardMaterial);
  });
});
