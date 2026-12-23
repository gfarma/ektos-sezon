// The flashlight beam up close: two changes to three's spot light shading, for lights with a cookie (SpotLight.map =
// the flashlights; the camcorder IR and the fixtures have none and stay as they are).
//   - Outside the cookie three leaves the light unmasked. The cookie is looked up at the point moved by the shadow's
//     normalBias, so against a wall it covers less than the cone, and bare arcs of light showed around the beam.
//     Outside the cookie there is no light.
//   - 1 / d^2 has no ceiling: a pale wall a few steps away was pure white. The light ARRIVING on a surface is held under
//     maxIrradiance (render.json flashlight) with a soft knee, E / (1 + (E / max)^4)^(1/4): under about half the ceiling it
//     changes nothing (far walls, the dimmer catch light), above it the surface keeps its texture.
// The chunk is patched once, before any program compiles (flashlight.ts calls this when it loads).
import * as THREE from 'three';
import RCFG from './render.json';

/** three's cookie line (r187). A three update that changes it must fail loudly, not bring the arcs back. */
export const COOKIE_LINE = 'directLight.color = inSpotLightMap ? directLight.color * spotColor.rgb : directLight.color;';

/** The factor the shader applies to a cookie light arriving with irradiance e (the same formula, for tests). */
export function kneeFactor(e: number, max: number = RCFG.flashlight.maxIrradiance): number {
  return (1 + (e / max) ** 4) ** -0.25;
}

export function patchBeamChunk(chunk: string, max: number = RCFG.flashlight.maxIrradiance): string {
  if (chunk.split(COOKIE_LINE).length !== 2) throw new Error('beamshader: three\'s cookie line is not there once (three updated?)');
  return chunk.replace(COOKIE_LINE, `directLight.color = inSpotLightMap ? directLight.color * spotColor.rgb : vec3( 0.0 );
			directLight.color *= pow( 1.0 + pow( max( directLight.color.r, max( directLight.color.g, directLight.color.b ) ) / ${max.toFixed(4)}, 4.0 ), - 0.25 );`);
}

let installed = false;
export function installBeamShader(): void {
  if (installed) return;
  installed = true;
  THREE.ShaderChunk.lights_fragment_begin = patchBeamChunk(THREE.ShaderChunk.lights_fragment_begin);
}
