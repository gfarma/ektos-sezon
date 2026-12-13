// CamcorderEffect: colour side of the camcorder view, applied AFTER tone mapping (display-referred values).
// Night vision: luminance → gain curve min(L·gain, 1)^curve so dark areas open up (a power curve keeps detail in
// IR-lit faces up close, where an exponential knee went flat white), noise floor, heavy grain,
// green-grey tint. Plain (no NV): slight desaturation, lifted blacks, grain. Both: scanlines, interlace, vignette,
// battery flicker (level multiplier computed on the CPU). Geometry side (barrel, blocks, bleed) is in SignalEffect.
import * as THREE from 'three';
import { BlendFunction, Effect } from 'postprocessing';
import { GLSL_COMMON, glslFloat as f } from './glsl';
import RCFG from '../render.json';

const C = RCFG.post.camcorder;

const frag = /* glsl */ `
uniform float uTime;
uniform vec4 uCamA;   // on 0..1, nightVision 0..1, level (battery flicker multiplier), _
uniform vec4 uNV;     // gain, curve, floor, grain
uniform vec3 uNVTint;
uniform vec4 uPlain;  // grain, desaturate, lift, _
uniform vec4 uScan;   // scanline strength, scanline count, interlace, vignette
${GLSL_COMMON}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  if (uCamA.x <= 0.0) { outputColor = inputColor; return; }
  vec3 c = clamp(inputColor.rgb, 0.0, 1.0);
  vec2 fc = uv * resolution;
  float frame = floor(uTime * ${f(C.noiseFps)});
  float n = (hash12(fc + vec2(frame * 17.13, frame * 3.71)) - 0.5) * ${f(C.grainFineMix)}
          + (hash12(floor(fc * 0.5) + vec2(frame * 5.3, 1.7)) - 0.5) * ${f(1 - C.grainFineMix)};
  float l = lumaOf(c);
  float v = pow(clamp(l * uNV.x, 0.0, 1.0), uNV.y) + uNV.z; // power gain: opens the darks, keeps highlight detail
  v += n * uNV.w * (${f(C.nvGrainShape)} - min(v, 1.0));
  vec3 nv = clamp(v, 0.0, ${f(C.nvMax)}) * uNVTint;
  vec3 p = mix(c, vec3(l), uPlain.y) * (1.0 - uPlain.z) + uPlain.z;
  p += n * uPlain.x;
  vec3 cc = mix(p, nv, uCamA.y);
  float line = uv.y * uScan.y;
  cc *= 1.0 - uScan.x * (0.5 + 0.5 * cos(line * 6.2831853));
  cc *= 1.0 - uScan.z * mod(floor(line) + frame, 2.0);
  cc *= vignetteOf(uv, 1.0, uScan.w);
  cc *= uCamA.z;
  outputColor = vec4(mix(inputColor.rgb, max(cc, 0.0), uCamA.x), inputColor.a);
}
`;

export class CamcorderEffect extends Effect {
  /** on, nightVision, level, _ */
  readonly a: THREE.Vector4;
  readonly nv: THREE.Vector4;
  readonly nvTint: THREE.Vector3;
  readonly plain: THREE.Vector4;
  readonly scan: THREE.Vector4;

  constructor(time: THREE.Uniform<number>) {
    const a = new THREE.Vector4(0, 1, 1, 0);
    const nv = new THREE.Vector4();
    const nvTint = new THREE.Vector3();
    const plain = new THREE.Vector4();
    const scan = new THREE.Vector4();
    super('CamcorderEffect', frag, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uTime', time],
        ['uCamA', new THREE.Uniform(a)],
        ['uNV', new THREE.Uniform(nv)],
        ['uNVTint', new THREE.Uniform(nvTint)],
        ['uPlain', new THREE.Uniform(plain)],
        ['uScan', new THREE.Uniform(scan)],
      ]),
    });
    this.a = a;
    this.nv = nv;
    this.nvTint = nvTint;
    this.plain = plain;
    this.scan = scan;
  }
}
