// GLSL snippets shared by the custom effects. postprocessing prefixes every function name per effect when it merges
// effects into one EffectPass, so each effect can include its own copy without clashes.
// Feel numbers come from render.json: either as uniforms (values that change while playing) or baked into the shader
// source at module load with glslFloat() (values fixed for the session; no extra uniforms, no recompiles).
// Numbers left inline are math/decorrelation constants (luma weights, hash constants, 2*pi), not feel numbers.
import RCFG from '../render.json';

/** A config number as a GLSL float literal, parenthesised so negative values are safe inside expressions. */
export function glslFloat(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`glslFloat: not a finite number: ${n}`);
  const s = String(n);
  return /[.eE]/.test(s) ? `(${s})` : `(${s}.0)`;
}

export const GLSL_COMMON = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float lumaOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float vignetteOf(vec2 uv, float radius, float strength) {
  vec2 d = (uv - 0.5) * 2.0;
  d.x *= mix(1.0, aspect, 0.35);
  float len = length(d);
  return 1.0 - clamp(strength, 0.0, 1.0) * smoothstep(radius * 0.45, radius * 1.55, len);
}
// 0 in the middle of the screen, 1 toward the edges (render.json post.proximity.centre): the monster you look at
// is never hidden by the proximity distortion. r in screen heights from the centre (0.5 = top edge).
float edgeMaskOf(vec2 uv) {
  vec2 d = (uv - 0.5) * vec2(aspect, 1.0);
  return smoothstep(${glslFloat(RCFG.post.proximity.centre.clearR)}, ${glslFloat(RCFG.post.proximity.centre.fullR)}, length(d));
}
`;

/**
 * sRGB transfer functions (the exact piecewise curves three.js uses for the output encode), so display-space work
 * (brightness gamma, film grain) can be done inside the linear pipeline: encode → work → decode → EffectMaterial
 * encodes again on output.
 */
export const GLSL_SRGB = /* glsl */ `
vec3 linearToSrgb(vec3 c) {
  c = max(c, 0.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
vec3 srgbToLinear(vec3 c) {
  c = max(c, 0.0);
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
`;

const T = RCFG.post.tape;

/**
 * Rolling VHS tracking bands. cfg = (count, height, speed, _). Returns 0..1 (1 = band centre).
 * Used by SignalEffect (line tearing) and MonsterProximityEffect (noise inside the band) with the SAME uniforms,
 * so the noise sits exactly where the image tears.
 */
export const GLSL_BAND = /* glsl */ `
float tapeBand(float y, float t, vec4 cfg) {
  float m = 0.0;
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    if (fi >= cfg.x) break;
    float c = fract(-t * cfg.z * (1.0 + fi * ${glslFloat(T.bandSpeedSpread)}) + fi * ${glslFloat(T.bandPhaseStep)});
    float d = abs(y - c);
    d = min(d, 1.0 - d);
    m = max(m, 1.0 - smoothstep(0.0, cfg.y, d));
  }
  return m;
}
`;
