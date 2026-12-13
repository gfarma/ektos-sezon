// GradeEffect: the last effect of the chain (display-referred, after tone mapping and the camcorder look).
//   downed look (desaturate, darken, tint, slow pulse vignette) → flashes (static noise, scare exposure pop)
//   → lens vignette → [display space] brightness gamma → film grain (Medium/High) → back to linear for the output
//   encode.
// Brightness: out = in^(1/g) on sRGB-encoded values, the SAME curve the calibration screen previews
// (ui/screens/menus.ts calibratedLevel). Applied in linear light it brightened the deep shadows far more than the
// preview showed (symbol at 9/255: 54 in game vs 40 previewed at g = 1.8).
// Grain: zero-mean, in display space, after the gamma, amplitude proportional to display luma below lens.grainKnee
// (0 at black). Added in linear light with a floor, it turned black into grey speckle (mean 4.95/255, max 18) and
// hid dark silhouettes on Medium/High.
import * as THREE from 'three';
import { BlendFunction, Effect } from 'postprocessing';
import { GLSL_COMMON, GLSL_SRGB, glslFloat as f } from './glsl';
import RCFG from '../render.json';

const F = RCFG.post.flash;
const D = RCFG.post.downed;

const frag = /* glsl */ `
uniform float uTime;
uniform vec4 uDown;      // amount 0..1, desaturate, darken, pulse depth
uniform vec4 uDown2;     // pulse Hz, vignette, _, _
uniform vec3 uDownTint;
uniform vec4 uFlash;     // static 0..1, scare 0..1, scare gain, scare lift
uniform vec4 uLens;      // vignette strength, vignette radius, grain (display, peak-to-peak), grain knee (display luma)
uniform float uGamma;
${GLSL_COMMON}
${GLSL_SRGB}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = inputColor.rgb;
  vec2 fc = uv * resolution;
  float frame = floor(uTime * ${f(F.noiseFps)});
  if (uDown.x > 0.0) {
    float pulse = 0.5 + 0.5 * sin(uTime * uDown2.x * 6.2831853);
    vec3 d = mix(c, vec3(lumaOf(c)) * uDownTint, uDown.y);
    d *= 1.0 - uDown.z;
    d *= vignetteOf(uv, ${f(D.vignetteRadius)} - ${f(D.pulseRadius)} * pulse * uDown.w, uDown2.y);
    c = mix(c, d, uDown.x);
  }
  if (uFlash.x > 0.0) {
    float row = floor(fc.y / ${f(F.staticPx)});
    float bandAmt = hash12(vec2(floor(fc.y / ${f(F.staticBandPx)}), frame * 1.3));
    float s = hash12(vec2(floor(fc.x / ${f(F.staticPx)}), row) + vec2(frame * 13.1, frame * 7.7));
    s = s * s * ${f(F.staticGain)} + ${f(F.staticRowNoise)} * hash12(vec2(row, frame));
    float amt = clamp(uFlash.x * (${f(F.staticBandMin)} + ${f(F.staticBandVar)} * bandAmt), 0.0, 1.0);
    c = mix(c, vec3(s), amt);
  }
  c = c * (1.0 + uFlash.y * uFlash.z) + uFlash.y * uFlash.w;
  c *= vignetteOf(uv, uLens.y, uLens.x);
  vec3 s = pow(linearToSrgb(c), vec3(1.0 / uGamma));
  if (uLens.z > 0.0) {
    float gn = hash12(fc + vec2(frame * 11.7, frame * 5.1)) - 0.5;
    s += gn * uLens.z * min(lumaOf(s) / uLens.w, 1.0);
  }
  outputColor = vec4(srgbToLinear(s), inputColor.a);
}
`;

export class GradeEffect extends Effect {
  readonly down: THREE.Vector4;
  readonly down2: THREE.Vector4;
  readonly downTint: THREE.Vector3;
  readonly flash: THREE.Vector4;
  readonly lens: THREE.Vector4;
  readonly gamma: THREE.Uniform<number>;

  constructor(time: THREE.Uniform<number>) {
    const down = new THREE.Vector4();
    const down2 = new THREE.Vector4();
    const downTint = new THREE.Vector3(1, 1, 1);
    const flash = new THREE.Vector4();
    const lens = new THREE.Vector4();
    const gamma = new THREE.Uniform(1);
    super('GradeEffect', frag, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uTime', time],
        ['uDown', new THREE.Uniform(down)],
        ['uDown2', new THREE.Uniform(down2)],
        ['uDownTint', new THREE.Uniform(downTint)],
        ['uFlash', new THREE.Uniform(flash)],
        ['uLens', new THREE.Uniform(lens)],
        ['uGamma', gamma],
      ]),
    });
    this.down = down;
    this.down2 = down2;
    this.downTint = downTint;
    this.flash = flash;
    this.lens = lens;
    this.gamma = gamma;
  }
}
