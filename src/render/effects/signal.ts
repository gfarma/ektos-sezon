// SignalEffect: the ONE effect of the merged EffectPass that samples the input image at other positions.
// postprocessing allows a single convolution effect per pass (and no mainUv effects next to it), so every
// "where do I read the image from" feature lives here and is driven by shared uniforms:
//   - tape glitch (monster proximity / catch): horizontal warp, per-line jitter, tearing inside tracking bands; the
//     proximity part (uEdgeGlitch) is masked out of the middle of the screen (edgeMaskOf: the monster you look at
//     stays readable), the catch burst and the reel's tracking (uGlitch) are not
//   - chroma: radial lens aberration (Medium/High) + horizontal VHS split (proximity, scare)
//   - camcorder: barrel distortion, macroblock compression artefacts, chroma bleed (plain, non-NV look)
//   - hunter vision: depth-dependent blur (sharp near, blurry far): a FIXED 16-tap disc (a per-pixel random rotation
//     turned the blur into fine noise, which measured as sharper than a survivor's view)
//   - camcorder PLAYBACK (highlight reel): head-switching noise at the bottom of the frame, slight horizontal softness
// The colour treatments of those modes are separate effects (camcorder.ts, proximity.ts, hunter.ts, grade.ts).
import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute } from 'postprocessing';
import { GLSL_BAND, GLSL_COMMON, glslFloat as f } from './glsl';
import RCFG from '../render.json';

const T = RCFG.post.tape;
const C = RCFG.post.camcorder;

const frag = /* glsl */ `
uniform float uTime;
uniform float uGlitch;
uniform float uEdgeGlitch;
uniform vec4 uBandCfg;
uniform vec4 uTapeCfg;   // warpAmp, warpFreq, bandShift, lineJitter
uniform vec4 uChroma;    // split (uv), radial CA (uv), barrel k, bleed (uv)
uniform vec4 uBlocks;    // probability, block px, bleed mix, _
uniform vec4 uHuntBlur;  // on, sharp m, blur m, blur px
uniform vec4 uPlay;      // playback: soft px, head-switch height (uv), head-switch shift (uv), _
${GLSL_COMMON}
${GLSL_BAND}
vec2 barrelUv(vec2 uv, float k) {
  vec2 c = (uv - 0.5) * vec2(aspect, 1.0);
  float r2 = dot(c, c);
  float norm = 1.0 + k * (0.25 * aspect * aspect + 0.25);
  return 0.5 + (uv - 0.5) * (1.0 + k * r2) / norm;
}
void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  vec2 st = uv;
  float ge = uEdgeGlitch > 0.0 ? uEdgeGlitch * edgeMaskOf(uv) : 0.0;
  float g = uGlitch + ge;
  if (g > 0.0) {
    float line = floor(st.y * resolution.y);
    float lineN = hash12(vec2(line, floor(uTime * ${f(T.lineRateHz)})));
    float band = tapeBand(st.y, uTime, uBandCfg);
    float wob = sin(st.y * uTapeCfg.y + uTime * ${f(T.wobbleRate[0])}) * ${f(T.wobbleMix)}
              + sin(st.y * uTapeCfg.y * ${f(T.wobbleFreq2)} - uTime * ${f(T.wobbleRate[1])}) * ${f(1 - T.wobbleMix)};
    st.x += wob * uTapeCfg.x * g;
    st.x += (lineN - 0.5) * uTapeCfg.w * g * g;
    st.x += band * (${f(T.tearMin)} + ${f(1 - T.tearMin)} * lineN) * uTapeCfg.z * g;
  }
  if (uPlay.y > 0.0 && st.y < uPlay.y) { // VHS head switching: the bottom lines skew and jitter
    float k = 1.0 - st.y / uPlay.y;
    float hn = hash12(vec2(floor(st.y * resolution.y), floor(uTime * ${f(RCFG.post.playback.headSwitchHz)})));
    st.x += uPlay.z * k * k * (${f(1 - RCFG.post.playback.headSwitchJitter)} + ${f(RCFG.post.playback.headSwitchJitter)} * 2.0 * hn);
  }
  if (uChroma.z > 0.0) st = barrelUv(st, uChroma.z);
  if (uBlocks.x > 0.0) {
    vec2 bs = uBlocks.y * texelSize;
    vec2 blk = floor(st / bs);
    float r = hash12(blk + vec2(floor(uTime * ${f(C.blockHz)}) * 7.31, 3.7));
    if (r < uBlocks.x) st = (blk + 0.5) * bs + (vec2(hash12(blk * 1.7), hash12(blk * 2.3)) - 0.5) * bs * ${f(C.blockJitter)};
  }
  float inside = step(0.0, st.x) * step(st.x, 1.0) * step(0.0, st.y) * step(st.y, 1.0);
  vec3 col = texture2D(inputBuffer, st).rgb;
  if (uPlay.x > 0.0) { // playback softness: a 3-tap horizontal blur (tape resolution)
    vec2 sd = vec2(uPlay.x * texelSize.x, 0.0);
    col = col * 0.5 + (texture2D(inputBuffer, st - sd).rgb + texture2D(inputBuffer, st + sd).rgb) * 0.25;
  }
  if (uHuntBlur.x > 0.0) {
    float dist = -getViewZ(depth);
    float rad = smoothstep(uHuntBlur.y, uHuntBlur.z, dist) * uHuntBlur.w * uHuntBlur.x;
    if (rad > ${f(RCFG.post.hunter.blurMinPx)}) {
      vec3 acc = col;
      for (int i = 0; i < 16; i++) {
        float fi = float(i) + 0.5;
        float a = fi * 2.39996323;
        acc += textureLod(inputBuffer, st + vec2(cos(a), sin(a)) * sqrt(fi / 16.0) * rad * texelSize, 0.0).rgb;
      }
      col = acc / 17.0;
    }
  } else {
    vec2 off = (st - 0.5) * uChroma.y + vec2(uChroma.x + ${f(T.split)} * ge, 0.0);
    if (dot(off, off) > 1e-10) {
      col.r = texture2D(inputBuffer, st + off).r;
      col.b = texture2D(inputBuffer, st - off).b;
    }
    if (uChroma.w > 0.0) {
      vec3 l1 = texture2D(inputBuffer, st - vec2(uChroma.w, 0.0)).rgb;
      vec3 l2 = texture2D(inputBuffer, st - vec2(uChroma.w * 2.0, 0.0)).rgb;
      float y0 = lumaOf(col);
      vec3 chroma = ((l1 - lumaOf(l1)) + (l2 - lumaOf(l2))) * 0.5;
      col = vec3(y0) + mix(col - y0, chroma, uBlocks.z);
    }
  }
  outputColor = vec4(col * inside, inputColor.a);
}
`;

export interface SignalUniforms {
  time: THREE.Uniform<number>;
  /** tape glitch over the whole frame (catch burst, reel tracking) */
  glitch: THREE.Uniform<number>;
  /** tape glitch from monster proximity: masked out of the middle of the screen */
  edgeGlitch: THREE.Uniform<number>;
  bandCfg: THREE.Uniform<THREE.Vector4>;
}

export class SignalEffect extends Effect {
  readonly tapeCfg: THREE.Vector4;
  /** split, radial CA, barrel, bleed */
  readonly chroma: THREE.Vector4;
  /** block probability, block px, bleed mix */
  readonly blocks: THREE.Vector4;
  /** on, sharp m, blur m, blur px */
  readonly huntBlur: THREE.Vector4;
  /** playback: soft px, head-switch height, head-switch shift, _ (all 0 = off) */
  readonly play: THREE.Vector4;

  constructor(shared: SignalUniforms) {
    const tapeCfg = new THREE.Vector4();
    const chroma = new THREE.Vector4();
    const blocks = new THREE.Vector4();
    const huntBlur = new THREE.Vector4();
    const play = new THREE.Vector4();
    super('SignalEffect', frag, {
      attributes: EffectAttribute.CONVOLUTION | EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uTime', shared.time],
        ['uGlitch', shared.glitch],
        ['uEdgeGlitch', shared.edgeGlitch],
        ['uBandCfg', shared.bandCfg],
        ['uTapeCfg', new THREE.Uniform(tapeCfg)],
        ['uChroma', new THREE.Uniform(chroma)],
        ['uBlocks', new THREE.Uniform(blocks)],
        ['uHuntBlur', new THREE.Uniform(huntBlur)],
        ['uPlay', new THREE.Uniform(play)],
      ]),
    });
    this.tapeCfg = tapeCfg;
    this.chroma = chroma;
    this.blocks = blocks;
    this.huntBlur = huntBlur;
    this.play = play;
  }
}
