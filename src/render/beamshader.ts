// The flashlight beam up close: two changes to three's spot light shading, for lights with a cookie (SpotLight.map =
// the flashlights; the camcorder IR and the fixtures have none and stay as they are).
//   - Outside the cookie three leaves the light unmasked. The cookie is looked up at the point moved by the shadow's
//     normalBias, so against a wall it covers less than the cone, and bare arcs of light showed around the beam.
//     Outside the cookie there is no light.
//   - 1 / d^2 has no ceiling: a wall at arm's length was pure white. A lamp has a size: from nearCapM (render.json
//     flashlight) inward the light stops growing. A soft limit, 1 / (d^6 + cap^6)^(1/3): farther out it changes nothing.
// The chunk is patched once, before any program compiles (flashlight.ts calls this when it loads).
import * as THREE from 'three';
import RCFG from './render.json';

/** three's cookie line (r187). A three update that changes it must fail loudly, not bring the arcs back. */
export const COOKIE_LINE = 'directLight.color = inSpotLightMap ? directLight.color * spotColor.rgb : directLight.color;';

/** The factor the shader applies to a cookie light at distance d (the same formula, for tests). */
export function nearFactor(d: number, capM: number = RCFG.flashlight.nearCapM): number {
  return (1 + (capM / d) ** 6) ** (-1 / 3);
}

export function patchBeamChunk(chunk: string, capM: number = RCFG.flashlight.nearCapM): string {
  if (chunk.split(COOKIE_LINE).length !== 2) throw new Error('beamshader: three\'s cookie line is not there once (three updated?)');
  return chunk.replace(COOKIE_LINE, `directLight.color = inSpotLightMap ? directLight.color * spotColor.rgb : vec3( 0.0 );
			directLight.color *= pow( 1.0 + pow( ${capM.toFixed(4)} / max( length( spotLight.position - geometryPosition ), 0.01 ), 6.0 ), - 1.0 / 3.0 );`);
}

let installed = false;
export function installBeamShader(): void {
  if (installed) return;
  installed = true;
  THREE.ShaderChunk.lights_fragment_begin = patchBeamChunk(THREE.ShaderChunk.lights_fragment_begin);
}
