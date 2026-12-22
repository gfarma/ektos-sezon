// The beam up close: the patch lands in three's chunk (planted: a chunk without the line throws), outside the cookie is
// dark, and the near limit changes nothing at playing distance while it holds the light at arm's length.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import RCFG from './render.json';
import { COOKIE_LINE, installBeamShader, nearFactor, patchBeamChunk } from './beamshader';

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

  it('the near limit: nothing changes from 2 x nearCapM on, and brightness never exceeds that at nearCapM without it', () => {
    const cap = RCFG.flashlight.nearCapM;
    expect(nearFactor(cap * 2)).toBeGreaterThan(0.99);
    let prev = Infinity;
    for (let d = 0.1; d < 6; d += 0.05) {
      const e = nearFactor(d) / d ** 2;
      expect(e).toBeLessThanOrEqual(1 / cap ** 2 + 1e-9);
      expect(e).toBeLessThanOrEqual(prev + 1e-9); // never darker when closer
      prev = e;
    }
    expect(1 / 0.25 ** 2).toBeGreaterThan(10 / cap ** 2); // planted: without the limit, arm's length is > 10 x the ceiling
  });
});
