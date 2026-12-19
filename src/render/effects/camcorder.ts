// CamcorderEffect: colour side of the camcorder view, applied AFTER tone mapping (display-referred values).
// Night vision: luminance → gain curve min(L·gain, 1)^curve so dark areas open up (a power curve keeps detail in
// IR-lit faces up close, where an exponential knee went flat white), noise floor, heavy grain,
// green-grey tint. NV REACH (depth): the signal fades from nvClearM to black at nvBlackM (clear to ~6 m, murky by ~10,
// black by ~14: the camcorder is a tool, not daylight), except bright pixels (nvPierce: a lamp far away still shows);
// close subjects get less gain (nvNearGain at nvNearM[0]: an auto-iris by depth, so a face at 0.4 m keeps detail).
// Plain (no NV): slight desaturation, lifted blacks, grain. Both: scanlines, interlace, vignette,
// battery flicker (level multiplier computed on the CPU). Geometry side (barrel, blocks, bleed) is in SignalEffect.
// PLAYBACK (highlight reel, PostChain.setPlayback): the tape played back: slightly washed (desaturate, lifted
// blacks) and, at each clip start (PostChain.playbackCue), tracking noise: bright streak lines inside the rolling
// tracking bands that settle within post.playback.trackingS. REC / PLAY text and the timestamp are the UI's.
import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute } from 'postprocessing';
import { GLSL_BAND, GLSL_COMMON, glslFloat as f } from './glsl';
import RCFG from '../render.json';

const C = RCFG.post.camcorder;
const PB = RCFG.post.playback;

const frag = /* glsl */ `
uniform float uTime;
uniform vec4 uCamA;   // on 0..1, nightVision 0..1, level (battery flicker multiplier), _
uniform vec4 uNV;     // gain, curve, floor, grain
uniform vec3 uNVTint;
uniform vec4 uPlain;  // grain, desaturate, lift, _
uniform vec4 uScan;   // scanline strength, scanline count, interlace, vignette
uniform vec4 uPlay;   // playback: tracking 0..1, lift, desaturate, streak density
uniform vec4 uBandCfg;
${GLSL_COMMON}
${GLSL_BAND}
void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  if (uCamA.x <= 0.0) { outputColor = inputColor; return; }
  vec3 c = clamp(inputColor.rgb, 0.0, 1.0);
  vec2 fc = uv * resolution;
  float frame = floor(uTime * ${f(C.noiseFps)});
  float n = (hash12(fc + vec2(frame * 17.13, frame * 3.71)) - 0.5) * ${f(C.grainFineMix)}
          + (hash12(floor(fc * 0.5) + vec2(frame * 5.3, 1.7)) - 0.5) * ${f(1 - C.grainFineMix)};
  float l = lumaOf(c);
  float v = 0.0;
  if (uCamA.y > 0.0) {
    float dist = -getViewZ(depth);
    float iris = mix(${f(C.nvNearGain)}, 1.0, smoothstep(${f(C.nvNearM[0])}, ${f(C.nvNearM[1])}, dist));
    v = pow(clamp(l * uNV.x * iris, 0.0, 1.0), uNV.y); // power gain: opens the darks, keeps highlight detail
    float reach = pow(1.0 - smoothstep(${f(C.nvClearM)}, ${f(C.nvBlackM)}, dist), ${f(C.nvFallPow)});
    float seen = max(reach, smoothstep(${f(C.nvPierce[0])}, ${f(C.nvPierce[1])}, l));
    v *= seen;
    v += uNV.z;
    v += n * uNV.w * (${f(C.nvGrainShape)} - min(v, 1.0)) * mix(${f(C.nvFarGrain)}, 1.0, seen);
  }
  vec3 nv = clamp(v, 0.0, ${f(C.nvMax)}) * uNVTint;
  vec3 p = mix(c, vec3(l), uPlain.y) * (1.0 - uPlain.z) + uPlain.z;
  p += n * uPlain.x;
  vec3 cc = mix(p, nv, uCamA.y);
  float line = uv.y * uScan.y;
  cc *= 1.0 - uScan.x * (0.5 + 0.5 * cos(line * 6.2831853));
  cc *= 1.0 - uScan.z * mod(floor(line) + frame, 2.0);
  cc *= vignetteOf(uv, 1.0, uScan.w);
  if (uPlay.y + uPlay.z > 0.0) { // playback: a copy of a copy (washed, blacks lifted)
    cc = mix(cc, vec3(lumaOf(cc)), uPlay.z);
    cc = cc * (1.0 - uPlay.y) + uPlay.y;
  }
  if (uPlay.x > 0.0) { // tracking at clip start: streak lines concentrated in the rolling bands
    float row = floor(fc.y / ${f(PB.streakPx)});
    float band = tapeBand(uv.y, uTime, uBandCfg);
    float p = uPlay.x * uPlay.w * (${f(PB.streakOutside)} + (1.0 - ${f(PB.streakOutside)}) * band);
    float on = step(1.0 - p, hash12(vec2(row, frame * 1.7)));
    float x0 = hash12(vec2(row * 1.31, frame + 4.1));
    float len = ${f(PB.streakLen[0])} + ${f(PB.streakLen[1] - PB.streakLen[0])} * hash12(vec2(row * 2.07, frame + 9.3));
    float span = smoothstep(x0, x0 + ${f(PB.streakEdge[0])}, uv.x) * (1.0 - smoothstep(x0 + len - ${f(PB.streakEdge[1])}, x0 + len, uv.x));
    float seg = hash12(vec2(floor(fc.x / ${f(PB.streakSegPx)}), row + frame * 3.1));
    float val = ${f(PB.streakMin)} + (1.0 - ${f(PB.streakMin)}) * seg;
    cc = mix(cc, vec3(val), on * span * step(${f(PB.streakDark)}, seg) * uPlay.x);
  }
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
  /** playback: tracking 0..1, lift, desaturate, streak density (all 0 = recording look) */
  readonly play: THREE.Vector4;

  constructor(time: THREE.Uniform<number>, bandCfg: THREE.Uniform<THREE.Vector4>) {
    const a = new THREE.Vector4(0, 1, 1, 0);
    const nv = new THREE.Vector4();
    const nvTint = new THREE.Vector3();
    const plain = new THREE.Vector4();
    const scan = new THREE.Vector4();
    const play = new THREE.Vector4();
    super('CamcorderEffect', frag, {
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uTime', time],
        ['uCamA', new THREE.Uniform(a)],
        ['uNV', new THREE.Uniform(nv)],
        ['uNVTint', new THREE.Uniform(nvTint)],
        ['uPlain', new THREE.Uniform(plain)],
        ['uScan', new THREE.Uniform(scan)],
        ['uPlay', new THREE.Uniform(play)],
        ['uBandCfg', bandCfg],
      ]),
    });
    this.a = a;
    this.nv = nv;
    this.nvTint = nvTint;
    this.plain = plain;
    this.scan = scan;
    this.play = play;
  }
}
