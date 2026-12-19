// HunterVisionEffect: the Hunt-mode monster player's eyes (BRIEF §11: blurry, dark, desaturated, heavy vignette,
// short sharp range). Colour side, on scene-referred values before tone mapping: desaturate + tint, exposure, fade to
// black with depth (fadeStartM..fadeEndM) except bright light (pierce: survivors' flashlights stay visible), heavy
// vignette, and a near roll-off (nearM / nearGain: the IR fill a hand's breadth from a wall does not blow out into a
// white oval brighter than a survivor's flashlight). The depth blur is in SignalEffect (uHuntBlur).
import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute } from 'postprocessing';
import { GLSL_COMMON } from './glsl';

const frag = /* glsl */ `
uniform vec4 uHuntA;   // on 0..1, fadeStart m, fadeEnd m, exposure
uniform vec4 uHuntB;   // desaturate, vignette, vignette radius, _
uniform vec3 uHuntTint;
uniform vec2 uHuntPierce;  // luminance range where bright light survives the depth fade (survivors' flashlights)
uniform vec3 uHuntNear;    // near roll-off: full gain from .y m, nearGain .z at .x m and nearer
${GLSL_COMMON}
void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  if (uHuntA.x <= 0.0) { outputColor = inputColor; return; }
  float dist = -getViewZ(depth);
  vec3 c = inputColor.rgb;
  c = mix(c, vec3(lumaOf(c)) * uHuntTint, uHuntB.x);
  c *= uHuntA.w;
  float fade = 1.0 - smoothstep(uHuntA.y, uHuntA.z, dist);
  c *= max(fade, smoothstep(uHuntPierce.x, uHuntPierce.y, lumaOf(inputColor.rgb)));
  c *= mix(uHuntNear.z, 1.0, smoothstep(uHuntNear.x, uHuntNear.y, dist));
  c *= vignetteOf(uv, uHuntB.z, uHuntB.y);
  outputColor = vec4(mix(inputColor.rgb, c, uHuntA.x), inputColor.a);
}
`;

export class HunterVisionEffect extends Effect {
  readonly a: THREE.Vector4;
  readonly b: THREE.Vector4;
  readonly tint: THREE.Vector3;
  readonly pierce: THREE.Vector2;
  readonly near: THREE.Vector3;

  constructor() {
    const a = new THREE.Vector4();
    const b = new THREE.Vector4();
    const tint = new THREE.Vector3(1, 1, 1);
    const pierce = new THREE.Vector2(1e3, 2e3);
    const near = new THREE.Vector3(0, 1e-3, 1);
    super('HunterVisionEffect', frag, {
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['uHuntA', new THREE.Uniform(a)],
        ['uHuntB', new THREE.Uniform(b)],
        ['uHuntTint', new THREE.Uniform(tint)],
        ['uHuntPierce', new THREE.Uniform(pierce)],
        ['uHuntNear', new THREE.Uniform(near)],
      ]),
    });
    this.a = a;
    this.b = b;
    this.tint = tint;
    this.pierce = pierce;
    this.near = near;
  }
}
