// MonsterProximityEffect: colour side of the "something is close" tape distortion (after tone mapping):
// desaturation, darkening, a cold/magenta tape tint, white noise and streaks inside the rolling tracking bands and a
// faint whole-frame luminance flutter. The image-space side (warp, tearing, chroma split) is SignalEffect, driven by
// the same `glitch` uniforms and the same band function, so the noise sits exactly where the picture tears.
// The middle of the screen stays clean (edgeMaskOf, render.json post.proximity.centre): the noise, streaks and
// darken flutter live toward the edges, the colour keeps centreColour of its strength in the middle, so the monster
// the player looks at is never buried. Only the catch burst / reel tracking part of the glitch (uGlitch) is unmasked.
import * as THREE from 'three';
import { BlendFunction, Effect } from 'postprocessing';
import { GLSL_BAND, GLSL_COMMON, glslFloat as f } from './glsl';
import RCFG from '../render.json';

const P = RCFG.post.proximity;

const frag = /* glsl */ `
uniform float uTime;
uniform float uGlitch;
uniform float uEdgeGlitch;
uniform vec4 uBandCfg;
uniform vec4 uProx;      // amount 0..1 (already curved), desaturate, darken, band noise
uniform vec3 uProxTint;
${GLSL_COMMON}
${GLSL_BAND}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  if (uProx.x <= 0.0 && uGlitch <= 0.0 && uEdgeGlitch <= 0.0) { outputColor = inputColor; return; }
  float m = edgeMaskOf(uv);
  float a = uProx.x * mix(${f(P.centre.centreColour)}, 1.0, m);
  float g = uGlitch + uEdgeGlitch * m;
  vec3 c = inputColor.rgb;
  float l = lumaOf(c);
  c = mix(c, vec3(l), uProx.y * a);
  c *= mix(vec3(1.0), uProxTint, a);
  float frame = floor(uTime * ${f(RCFG.post.tape.lineRateHz)});
  c *= 1.0 - uProx.z * uProx.x * m * (${f(P.flutterMin)} + ${f(1 - P.flutterMin)} * hash12(vec2(frame, 9.1)));
  float band = tapeBand(uv.y, uTime, uBandCfg);
  vec2 fc = uv * resolution;
  float n = hash12(vec2(floor(fc.x / 2.0), floor(fc.y)) + vec2(frame * 3.17, frame));
  float lineN = hash12(vec2(floor(fc.y), frame));
  float g2 = g * g;
  float speck = n * n * n * n;
  float streak = step(1.0 - ${f(P.streakChance)} * band, lineN) * n;
  c += vec3((band * speck * uProx.w + streak * ${f(P.streakGain)}) * g2);
  c = mix(c, vec3(lumaOf(c)), band * g * ${f(P.bandDesaturate)});
  outputColor = vec4(max(c, 0.0), inputColor.a);
}
`;

export interface ProximityUniforms {
  time: THREE.Uniform<number>;
  glitch: THREE.Uniform<number>;
  edgeGlitch: THREE.Uniform<number>;
  bandCfg: THREE.Uniform<THREE.Vector4>;
}

export class MonsterProximityEffect extends Effect {
  /** amount (curved), desaturate, darken, band noise */
  readonly prox: THREE.Vector4;
  readonly tint: THREE.Vector3;

  constructor(shared: ProximityUniforms) {
    const prox = new THREE.Vector4();
    const tint = new THREE.Vector3(1, 1, 1);
    super('MonsterProximityEffect', frag, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uTime', shared.time],
        ['uGlitch', shared.glitch],
        ['uEdgeGlitch', shared.edgeGlitch],
        ['uBandCfg', shared.bandCfg],
        ['uProx', new THREE.Uniform(prox)],
        ['uProxTint', new THREE.Uniform(tint)],
      ]),
    });
    this.prox = prox;
    this.tint = tint;
  }
}
