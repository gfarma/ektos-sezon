// DepthAOEffect: screen-space ambient occlusion from the depth buffer only (normals from derivatives), merged into the
// main EffectPass — no NormalPass, so no second render of the scene (draw-call budget). High preset only.
// SAO-style estimator (McGuire et al. 2012) with a Vogel-disk kernel rotated per pixel.
import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute } from 'postprocessing';
import { GLSL_COMMON } from './glsl';

const frag = /* glsl */ `
uniform mat4 uProjInv;
uniform vec4 uAO;        // radius m, intensity, bias, max distance m
uniform float uPxPerM;   // pixels per metre at view depth 1
${GLSL_COMMON}
vec3 viewPosAt(vec2 st, float d) {
  vec4 v = uProjInv * vec4(st * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return v.xyz / v.w;
}
// Explicit LOD 0: sampled inside a loop under non-uniform control flow (no implicit derivatives).
float depthAt(vec2 st) { return textureLod(depthBuffer, st, 0.0).r; }
vec3 posAt(vec2 st) { return viewPosAt(st, depthAt(st)); }
void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  if (uAO.y <= 0.0 || depth >= 0.99999) { outputColor = inputColor; return; }
  vec3 p = viewPosAt(uv, depth);
  float z = -p.z;
  if (z > uAO.w) { outputColor = inputColor; return; }
  // Robust normal: per axis take the neighbour on the same surface (smaller depth step), so creases do not
  // average two planes (derivative normals there made dark speckles along every wall/ceiling corner).
  vec2 ex = vec2(texelSize.x, 0.0);
  vec2 ey = vec2(0.0, texelSize.y);
  vec3 pR = posAt(uv + ex);
  vec3 pL = posAt(uv - ex);
  vec3 pU = posAt(uv + ey);
  vec3 pD = posAt(uv - ey);
  vec3 ddx = abs(pR.z - p.z) < abs(p.z - pL.z) ? pR - p : p - pL;
  vec3 ddy = abs(pU.z - p.z) < abs(p.z - pD.z) ? pU - p : p - pD;
  vec3 n = normalize(cross(ddx, ddy));
  float rPx = min(uAO.x * uPxPerM / z, 90.0);
  float r2 = uAO.x * uAO.x;
  float phi = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853;
  float occ = 0.0;
  for (int i = 0; i < AO_SAMPLES; i++) {
    float fi = float(i) + 0.5;
    float a = fi * 2.39996323 + phi;
    vec2 suv = uv + vec2(cos(a), sin(a)) * sqrt(fi / float(AO_SAMPLES)) * rPx * texelSize;
    vec3 s = posAt(suv);
    vec3 v = s - p;
    float vv = dot(v, v);
    float f = max(r2 - vv, 0.0);
    occ += f * f * f * max((dot(v, n) - uAO.z) / (vv + 0.01), 0.0);
  }
  float ao = max(0.0, 1.0 - occ * uAO.y * 5.0 / (r2 * r2 * r2 * float(AO_SAMPLES)));
  ao = mix(ao, 1.0, smoothstep(uAO.w * 0.6, uAO.w, z));
  outputColor = vec4(inputColor.rgb * ao, inputColor.a);
}
`;

export class DepthAOEffect extends Effect {
  readonly ao: THREE.Vector4;
  private readonly projInv: THREE.Matrix4;
  private readonly pxPerM: THREE.Uniform<number>;
  private camera: THREE.PerspectiveCamera;
  private height = 1;

  constructor(camera: THREE.PerspectiveCamera, samples: number) {
    const ao = new THREE.Vector4();
    const projInv = new THREE.Matrix4();
    const pxPerM = new THREE.Uniform(1);
    super('DepthAOEffect', frag, {
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      defines: new Map([['AO_SAMPLES', String(Math.max(1, Math.round(samples)))]]),
      uniforms: new Map<string, THREE.Uniform>([
        ['uProjInv', new THREE.Uniform(projInv)],
        ['uAO', new THREE.Uniform(ao)],
        ['uPxPerM', pxPerM],
      ]),
    });
    this.ao = ao;
    this.projInv = projInv;
    this.pxPerM = pxPerM;
    this.camera = camera;
  }

  /** EffectComposer.setMainCamera / EffectPass.mainCamera reach every effect: follow the new camera, no rebuild. */
  override set mainCamera(camera: THREE.Camera) {
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) this.camera = camera as THREE.PerspectiveCamera;
  }

  /** The camera the AO reconstructs view positions with. */
  get viewCamera(): THREE.PerspectiveCamera { return this.camera; }

  override setSize(_width: number, height: number): void {
    this.height = height;
  }

  override update(): void {
    this.projInv.copy(this.camera.projectionMatrixInverse);
    this.pxPerM.value = this.camera.projectionMatrix.elements[5] * 0.5 * this.height;
  }
}
