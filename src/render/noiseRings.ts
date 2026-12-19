// NoiseRings: Hunt mode (M3). What the monster player HEARS, drawn as expanding rings on the floor at each noise
// plus a pulsing marker above it, seen through walls (depthTest off), on LAYER.HUNTER_ONLY (only the hunter camera
// renders them; survivors never see them).
//
// One draw call, fixed size: an InstancedBufferGeometry with 2 x capacity quads (floor ring + marker per noise),
// allocated once. add() writes one slot (the oldest is overwritten when full) and queues that slot's range for upload
// next to the ranges queued earlier in the same frame (SlotUploads: several noises of one host tick all reach the
// GPU; add() allocates nothing); update() only moves the clock uniform. Dead slots collapse in the vertex shader; with no live noise the mesh is
// hidden, so an idle hunter pays no draw call.
//
// Readable without colour (GAME.md §9): loudness = ring size AND opacity AND marker size; colour per noise kind is a
// third, optional channel (render.json noiseRings.colors). The hunter post effect fades far shapes to black but lets
// bright pixels through (post.hunter.lightPierce), so rings are drawn additive and bright (HDR) to stay visible at
// any distance.
//
// Nothing below the floor: the ring lies at the noise's floor height + liftM, the marker above it.
import * as THREE from 'three';
import type { Vec3 } from '../sim/types';
import { LAYER } from './layers';
import RCFG from './render.json';
import { glslFloat as f } from './effects/glsl';
import { SlotUploads } from './uploads';

const R = RCFG.noiseRings;

/** Seconds a noise ring lives (render.json noiseRings.lifeS): the single owner, for anyone who draws the same noises. */
export const NOISE_RING_LIFE_S: number = R.lifeS;

const vert = /* glsl */ `
attribute vec3 aCenter;   // noise position (floor height)
attribute vec4 aParams;   // birth time, ring radius (m), strength 0..1, part (0 = floor ring, 1 = marker)
attribute vec3 aColor;
uniform float uTime;
uniform float uLife;
varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;
varying float vPart;
varying float vAge;
varying float vRingPx;
void main() {
  float age = (uTime - aParams.x) / uLife;
  vUv = position.xy;
  vColor = aColor;
  vPart = aParams.w;
  vAge = age;
  if (age < 0.0 || age >= 1.0 || aParams.z <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vAlpha = 0.0; vRingPx = 1.0; return; }
  float grow = 1.0 - pow(1.0 - min(age / ${f(R.expandFrac)}, 1.0), ${f(R.expandPow)});
  float fade = pow(1.0 - age, ${f(R.fadePow)});
  vAlpha = aParams.z * fade;
  vec4 mv;
  if (aParams.w < 0.5) {
    float r = max(aParams.y * grow, ${f(R.minRadiusM)});
    mv = viewMatrix * vec4(aCenter + vec3(position.x * r, ${f(R.liftM)}, position.y * r), 1.0);
    vRingPx = ${f(R.ringWidthM)} / r; // ring width as a fraction of the radius
  } else {
    float s = ${f(R.markerM)} * (${f(R.markerMinScale)} + (1.0 - ${f(R.markerMinScale)}) * aParams.z);
    mv = viewMatrix * vec4(aCenter + vec3(0.0, ${f(R.liftM)} + ${f(R.markerHeightM)}, 0.0), 1.0);
    mv.xy += position.xy * s;
    vRingPx = 0.0;
  }
  gl_Position = projectionMatrix * mv;
}
`;

const frag = /* glsl */ `
uniform float uIntensity;
varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;
varying float vPart;
varying float vAge;
varying float vRingPx;
void main() {
  float d = length(vUv);
  if (d > 1.0 || vAlpha <= 0.0) discard;
  float a;
  if (vPart < 0.5) {
    float w = clamp(vRingPx, ${f(R.ringWidthClamp[0])}, ${f(R.ringWidthClamp[1])});
    float edge = 1.0 - smoothstep(0.0, w, abs(d - (1.0 - w)));
    float fill = ${f(R.fill)} * smoothstep(1.0 - w * ${f(R.fillWidths)}, 1.0, d);
    a = max(edge, fill);
  } else {
    float core = 1.0 - smoothstep(${f(R.markerCore)} * 0.5, ${f(R.markerCore)}, d);
    float pulseR = fract(vAge * ${f(R.markerPulses)});
    float halo = (1.0 - smoothstep(0.0, ${f(R.markerHaloWidth)}, abs(d - pulseR))) * (1.0 - pulseR);
    a = max(core, halo * ${f(R.markerHalo)});
  }
  gl_FragColor = vec4(vColor * (uIntensity * a * vAlpha), 1.0);
}
`;

export interface NoiseRingsOptions {
  /** Noises kept at once (default render.json noiseRings.max). The oldest is overwritten when full. */
  capacity?: number;
  // No lifetime option: render.json noiseRings.lifeS is the one owner of the number (NOISE_RING_LIFE_S).
}

export class NoiseRings {
  /** Add this to the round scene once (before PostChain.prewarm). */
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  readonly capacity: number;
  /** Seconds a ring lives: render.json noiseRings.lifeS, the one owner of the number (no override). */
  readonly lifeS: number;
  private readonly center: THREE.InstancedBufferAttribute;
  private readonly params: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  private readonly centerUp: SlotUploads;
  private readonly paramsUp: SlotUploads;
  private readonly colorUp: SlotUploads;
  private readonly births: Float64Array;
  private readonly uTime: THREE.IUniform<number>;
  private next = 0;
  private time = 0;
  /** render.json noiseRings.colors parsed once (Color.set(string) allocates: not per noise) */
  private readonly colors = new Map<string, THREE.Color>();
  private readonly defaultColor: THREE.Color;

  constructor(opts: NoiseRingsOptions = {}) {
    this.capacity = Math.max(1, Math.floor(opts.capacity ?? R.max));
    this.lifeS = NOISE_RING_LIFE_S;
    const n = this.capacity * 2;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.center = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.params = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.color = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < n; i++) this.params.setXYZW(i, -1e9, 0, 0, i % 2); // dead; even = ring, odd = marker
    geo.setAttribute('aCenter', this.center);
    geo.setAttribute('aParams', this.params);
    geo.setAttribute('aColor', this.color);
    geo.instanceCount = n;
    this.centerUp = new SlotUploads(this.center, this.capacity);
    this.paramsUp = new SlotUploads(this.params, this.capacity);
    this.colorUp = new SlotUploads(this.color, this.capacity);
    this.uTime = { value: 0 };
    const mat = new THREE.ShaderMaterial({
      vertexShader: vert,
      fragmentShader: frag,
      uniforms: { uTime: this.uTime, uLife: { value: this.lifeS }, uIntensity: { value: R.intensity } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'NoiseRings';
    mesh.frustumCulled = false;
    mesh.renderOrder = R.renderOrder;
    mesh.layers.set(LAYER.HUNTER_ONLY);
    mesh.visible = false;
    this.mesh = mesh;
    this.births = new Float64Array(this.capacity).fill(-Infinity);
    for (const [k, v] of Object.entries(R.colors as Record<string, string>)) this.colors.set(k, new THREE.Color(v));
    this.defaultColor = this.colors.get('default') ?? new THREE.Color(1, 1, 1);
  }

  /** Clock (seconds). Pass the same clock to every update() (game time or an internal accumulation, see update). */
  get now(): number { return this.time; }

  /**
   * A noise the hunter hears (GameEvent 'noise' to the hunter): `pos` at floor height, `radius` its carry in metres
   * (tuning.noise × modifiers, as the Sim sent it). `kind` picks the colour (render.json noiseRings.colors).
   */
  add(pos: Vec3, radius: number, kind?: string): void {
    const i = this.next;
    this.next = (this.next + 1) % this.capacity;
    const ringR = Math.min(Math.max(radius, 0) * R.radiusScale, R.maxRadiusM);
    const strength = Math.min(1, Math.max(R.minStrength, radius / R.loudRadiusM));
    const c = (kind !== undefined ? this.colors.get(kind) : undefined) ?? this.defaultColor;
    this.births[i] = this.time;
    for (let part = 0; part < 2; part++) {
      const k = i * 2 + part;
      this.center.setXYZ(k, pos.x, pos.y, pos.z);
      this.params.setXYZW(k, this.time, ringR, strength, part);
      this.color.setXYZ(k, c.r, c.g, c.b);
    }
    // ADD this slot's range: three uploads every range queued since the last render, then clears them
    this.centerUp.queueItems(i * 2, 2);
    this.paramsUp.queueItems(i * 2, 2);
    this.colorUp.queueItems(i * 2, 2);
    this.mesh.visible = true;
  }

  /** Per frame: advance the clock by dt, or set it (`time`, e.g. sim time for deterministic captures). */
  update(dt: number, time?: number): void {
    this.time = time ?? this.time + dt;
    this.uTime.value = this.time;
    this.mesh.visible = this.live > 0;
  }

  /** Noises still drawn. */
  get live(): number {
    let n = 0;
    for (const b of this.births) if (this.time - b < this.lifeS && this.time >= b) n++;
    return n;
  }

  clear(): void {
    this.births.fill(-Infinity);
    for (let k = 0; k < this.capacity * 2; k++) this.params.setX(k, -1e9);
    this.paramsUp.queueAll();
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
