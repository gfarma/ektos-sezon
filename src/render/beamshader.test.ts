// The beam up close: the patch lands in three's chunk (planted: a chunk without the line throws), outside the cookie is
// dark, and the ceiling on the arriving light changes nothing when it is dim while it holds it close up.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import RCFG from './render.json';
import { COOKIE_LINE, installBeamShader, kneeFactor, patchBeamChunk } from './beamshader';

describe('beam shader', () => {
  it('patches three\'s spot light chunk once: outside the cookie no light; a chunk without the line throws', () => {
    const before = THREE.ShaderChunk.lights_fragment_begin;
    if (before.includes(COOKIE_LINE)) expect(patchBeamChunk(before)).toContain(': vec3( 0.0 );');
    installBeamShader();
    installBeamShader();
    const after = THREE.ShaderChunk.lights_fragment_begin;
    expect(after).not.toContain(COOKIE_LINE);
    expect(after.split(': vec3( 0.0 );').length).toBe(2);
    expect(() => patchBeamChunk(after)).toThrow(/cookie line/);
  });

  it('the ceiling: dim light is left alone, no surface ever gets more than maxIrradiance, closer is never darker', () => {
    const max = RCFG.flashlight.maxIrradiance;
    expect(kneeFactor(max / 4)).toBeGreaterThan(0.99);
    let prev = 0;
    for (let d = 6; d > 0.1; d -= 0.05) {
      const raw = 34 / d ** 2, e = raw * kneeFactor(raw);
      expect(e).toBeLessThanOrEqual(max + 1e-9);
      expect(e).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = e;
    }
    expect(34 / 0.8 ** 2).toBeGreaterThan(5 * max); // planted: without the ceiling, a wall close up gets > 5 x as much
  });
});
