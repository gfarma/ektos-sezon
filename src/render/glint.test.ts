// Pickup glint (render/glint.ts): the patch, its program key, the shared uniforms and the beam in view space.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLINT_CACHE_KEY, GLINT_UNIFORMS, applyPickupGlint, isGlinted, updateGlint } from './glint';

function compile(mat: THREE.Material): { uniforms: Record<string, unknown>; fragmentShader: string; vertexShader: string } {
  const lib = THREE.ShaderLib.physical;
  const shader = { uniforms: THREE.UniformsUtils.clone(lib.uniforms) as Record<string, unknown>, fragmentShader: lib.fragmentShader, vertexShader: lib.vertexShader };
  mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
  return shader;
}

describe('applyPickupGlint', () => {
  it('adds the beam-gated term after the emissive map, with the shared uniforms', () => {
    const m = applyPickupGlint(new THREE.MeshStandardMaterial({ color: 0xc08040 }));
    const sh = compile(m);
    expect(sh.fragmentShader).toContain('uGlintLevel');
    expect(sh.fragmentShader.indexOf('uGlintLevel > 0.0')).toBeGreaterThan(sh.fragmentShader.indexOf('#include <emissivemap_fragment>'));
    expect(sh.uniforms.uGlintLevel).toBe(GLINT_UNIFORMS.uGlintLevel); // shared: one write per frame lights every item
    expect(isGlinted(m)).toBe(true);
  });

  it('keeps the material\'s own patch and program key, and is idempotent', () => {
    const m = new THREE.MeshStandardMaterial();
    m.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n// own-patch'); };
    m.customProgramCacheKey = () => 'es-own';
    applyPickupGlint(m);
    applyPickupGlint(m);
    const sh = compile(m);
    expect(sh.fragmentShader).toContain('// own-patch');
    expect(sh.fragmentShader.split('uniform float uGlintLevel;').length - 1).toBe(1);
    expect(m.customProgramCacheKey()).toBe(`es-own${GLINT_CACHE_KEY}`);
  });

  it('materials with three\'s default key and different own patches keep different program keys', () => {
    const a = new THREE.MeshStandardMaterial();
    a.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n// patch A'); };
    const b = new THREE.MeshStandardMaterial();
    b.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n// patch B'); };
    applyPickupGlint(a);
    applyPickupGlint(b);
    expect(a.customProgramCacheKey()).not.toBe(b.customProgramCacheKey()); // else one program for two shaders
    expect(a.customProgramCacheKey().endsWith(GLINT_CACHE_KEY)).toBe(true);
    // PLANTED (the first version: prevKey.call(mat), i.e. the wrapper's own source for every glinted material)
    const wrapperKey = (m: THREE.Material): string => m.onBeforeCompile.toString() + GLINT_CACHE_KEY;
    expect(wrapperKey(a)).toBe(wrapperKey(b));
  });

  it('a clone of a glinted material: patched once whichever way it was cloned (no second uniform block, one key suffix)', () => {
    const m = applyPickupGlint(new THREE.MeshStandardMaterial({ color: 0x804020 }));
    // the level's ownedClone: copies onBeforeCompile and customProgramCacheKey (view.ts) -> already glinted
    const owned = m.clone();
    owned.onBeforeCompile = m.onBeforeCompile;
    owned.customProgramCacheKey = m.customProgramCacheKey;
    expect(isGlinted(owned)).toBe(true);
    applyPickupGlint(owned);
    expect(compile(owned).fragmentShader.split('uniform float uGlintLevel;').length - 1).toBe(1);
    expect(owned.customProgramCacheKey()).toBe(m.customProgramCacheKey()); // the same program
    // Material.clone() copies neither: a plain clone, patched once when asked
    const plain = m.clone();
    expect(isGlinted(plain)).toBe(false);
    applyPickupGlint(plain);
    expect(compile(plain).fragmentShader.split('uniform float uGlintLevel;').length - 1).toBe(1);
    // a clone that copied only the patch (not the key) and is patched again: the shader guard keeps it single
    const half = m.clone();
    half.onBeforeCompile = m.onBeforeCompile;
    const wrapped = new THREE.MeshStandardMaterial();
    wrapped.onBeforeCompile = (sh, r) => half.onBeforeCompile(sh, r);
    applyPickupGlint(wrapped);
    expect(compile(wrapped).fragmentShader.split('uniform float uGlintLevel;').length - 1).toBe(1);
    expect(wrapped.customProgramCacheKey().split(GLINT_CACHE_KEY).length - 1).toBe(1);
  });

  it('PLANTED: a material without the emissive stage is refused at compile', () => {
    const m = applyPickupGlint(new THREE.MeshBasicMaterial());
    const lib = THREE.ShaderLib.basic;
    expect(() => m.onBeforeCompile({ uniforms: {}, fragmentShader: lib.fragmentShader, vertexShader: lib.vertexShader } as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer)).toThrow(/emissivemap/);
  });
});

describe('updateGlint', () => {
  it('puts the beam in the camera\'s view space, with its cone and level', () => {
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(1, 1.6, 2);
    cam.lookAt(1, 1.6, -5);
    cam.updateMatrixWorld();
    const light = new THREE.SpotLight(0xffffff, 1, 10, THREE.MathUtils.degToRad(38));
    light.position.set(1.2, 1.4, 1.9);
    light.target.position.set(1.2, 1.4, -5);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    updateGlint(light, cam, 0.7, THREE.MathUtils.degToRad(20), 12.5);
    const u = GLINT_UNIFORMS;
    expect(u.uGlintPos.value.x).toBeCloseTo(0.2, 5);
    expect(u.uGlintPos.value.y).toBeCloseTo(-0.2, 5);
    expect(u.uGlintPos.value.z).toBeCloseTo(-0.1, 5);
    expect(u.uGlintDir.value.z).toBeCloseTo(-1, 5);
    expect(u.uGlintCos.value.x).toBeCloseTo(Math.cos(THREE.MathUtils.degToRad(38)), 6);
    expect(u.uGlintCos.value.y).toBeGreaterThan(u.uGlintCos.value.x);
    expect(u.uGlintLevel.value).toBe(0.7);
    expect(u.uGlintTime.value).toBe(12.5);
    updateGlint(light, cam, -1, 0.3, 0);
    expect(u.uGlintLevel.value).toBe(0); // flashlight off: nothing glints
  });
});
