// Flashlight: a SpotLight with a generated cookie (SpotLight.map), low-battery flicker, battery dimming/warming,
// and an optional soft additive volumetric cone (High).
// Photosensitivity (DECISIONS 18): the flicker amount is latched on the shared flicker grid (flicker.ts FlickerLatch:
// the scare flicker starting or stopping is a ramped change at a slot event, never a cut off the grid), and switching
// the lamp on or off is a short ramp (render.json flashlight.switchRampS), never a one-frame cut to dark.
//
// Lights are never re-parented, added or removed after construction (SPEC "Lights"): attachTo() makes the light
// FOLLOW an object (camera, avatar hand anchor) by copying its world transform every update(). The light and its
// target stay children of the scene, so an avatar leaving the scene cannot change the light count.
import * as THREE from 'three';
import { TUNING } from '../core/config';
import { Rng } from '../core/rng';
import type { Vec3 } from '../sim/types';
import { installBeamShader } from './beamshader';
import { FlickerLatch } from './flicker';
import RCFG from './render.json';

const FL = RCFG.flashlight;
installBeamShader();
const FLOOR_Y = RCFG.atmosphere.floorY;
const FLOOR_MARGIN = RCFG.atmosphere.floorMargin;

let cookieCache: THREE.CanvasTexture | null = null;

function approach01(cur: number, target: number, step: number): number {
  return cur < target ? Math.min(target, cur + step) : Math.max(target, cur - step);
}

/** The SpotLight's full cone: the wider of the core beam (tuning) and the render spill angle. */
export function flashlightConeDeg(coreDeg: number): number {
  return Math.max(coreDeg, FL.spillAngleDeg);
}

/** Cookie UV radius of the core beam edge (perspective projection: radius is linear in tan(angle)). */
export function cookieRingRadius(): number {
  const core = TUNING.equipment.flashlight.angleDeg;
  return Math.tan(THREE.MathUtils.degToRad(core)) / Math.tan(THREE.MathUtils.degToRad(flashlightConeDeg(core)));
}

/**
 * Realistic beam cookie: hot centre, bright reflector ring, dim spill to the cone edge, soft dark blotches (dirty
 * lens) and fine scratches. Greyscale, linear values (NoColorSpace) used as a multiplier on the light colour.
 * Deterministic (seeded): every client sees the same beam.
 */
export function createFlashlightCookie(): THREE.CanvasTexture {
  if (cookieCache) return cookieCache;
  const c = { ...FL.cookie, ringRadius: cookieRingRadius() };
  const n = c.size;
  const canvas = document.createElement('canvas');
  canvas.width = n;
  canvas.height = n;
  const g = canvas.getContext('2d')!;
  const img = g.createImageData(n, n);
  const rng = new Rng(c.seed);
  const blotches = Array.from({ length: c.blotches }, () => {
    const a = rng.float(0, Math.PI * 2);
    const r = Math.sqrt(rng.next()) * c.blotchSpread;
    return { x: Math.cos(a) * r, y: Math.sin(a) * r, rad: rng.float(c.blotchRadius[0], c.blotchRadius[1]), k: rng.float(c.blotchStrength[0], c.blotchStrength[1]) };
  });
  const scratches = Array.from({ length: c.scratches }, () => {
    const a = rng.float(0, Math.PI);
    const off = rng.float(-c.scratchOffset, c.scratchOffset);
    return {
      nx: Math.cos(a), ny: Math.sin(a), off, w: rng.float(c.scratchWidth[0], c.scratchWidth[1]), len: rng.float(c.scratchLength[0], c.scratchLength[1]),
      cx: rng.float(-c.scratchCentre, c.scratchCentre), k: rng.float(c.scratchStrength[0], c.scratchStrength[1]),
    };
  });
  const smooth = (e0: number, e1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  // Final multipliers (no normalisation): centre = 1, plateau = body, reflector ring on top, spill to the edge.
  const profile = (r: number): number => {
    const spill = c.spill * (1 - smooth(c.ringRadius, 1, r));
    const body = c.body * (1 - smooth(c.ringRadius - c.ringWidth * 2, c.ringRadius + c.ringWidth, r));
    const hot = (1 - c.body) * Math.exp(-((r / c.hotspot) ** 2));
    const ring = c.ringGain * Math.exp(-(((r - c.ringRadius) / c.ringWidth) ** 2));
    const edge = 1 - smooth(1 - c.edge * c.edgeFeather, 1, r);
    return (Math.max(spill, body) + hot + ring) * edge;
  };
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = ((x + 0.5) / n) * 2 - 1;
      const v = ((y + 0.5) / n) * 2 - 1;
      const r = Math.hypot(u, v);
      let val = profile(r);
      for (const b of blotches) {
        const d = Math.hypot(u - b.x, v - b.y) / b.rad;
        if (d < 1) val *= 1 - c.blotchDark * b.k * (1 - d * d) ** 2;
      }
      for (const s of scratches) {
        const dist = Math.abs(u * s.nx + v * s.ny - s.off);
        const along = u * -s.ny + v * s.nx - s.cx;
        if (dist < s.w && Math.abs(along) < s.len) val *= 1 - c.scratchDark * s.k * (1 - dist / s.w);
      }
      const ringWarm = Math.exp(-(((r - c.ringRadius) / (c.ringWidth * 2)) ** 2)) * c.ringWarm;
      const i = (y * n + x) * 4;
      const q = Math.max(0, Math.min(1, val));
      img.data[i] = Math.round(255 * Math.min(1, q * (1 + ringWarm)));
      img.data[i + 1] = Math.round(255 * q);
      img.data[i + 2] = Math.round(255 * q * (1 - ringWarm));
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.name = 'flashlightCookie';
  cookieCache = tex;
  return tex;
}

/**
 * Gear on a flashlight (unlocks.json flashIntensityMult / flashRangeMult, the product over the carrier's gear).
 * intensityMult scales the beam's brightness (the light and the volumetric cone); rangeMult scales its reach (the
 * light's cut-off distance, its shadow camera's far plane, which three takes from the distance, and the volumetric
 * cone's length). The cone ANGLE and the cookie do not change: the Sim's beam (what holds a Mannequin, what reveals a
 * monster) has the tuning angle whatever the gear, and the drawn beam must not promise more than the Sim does.
 */
export interface FlashlightGear {
  intensityMult: number;
  rangeMult: number;
}

export interface FlashlightOptions {
  intensity: number;
  distance: number;
  angleDeg: number;
  penumbra: number;
  decay: number;
  color: number;
  shadow: boolean;
  shadowMapSize: number;
  cookie: THREE.Texture | null;
  volumetric: boolean;
  seed: number;
}

const coneVert = /* glsl */ `
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
const coneFrag = /* glsl */ `
uniform vec3 uColor;
uniform float uIntensity;
uniform vec3 uApex;
uniform vec3 uDir;
uniform float uLength;
uniform float uEdgePower;
uniform float uNearFade;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
void main() {
  float along = clamp(dot(vWorldPos - uApex, uDir) / uLength, 0.0, 1.0);
  vec3 V = normalize(cameraPosition - vWorldPos);
  float facing = abs(dot(normalize(vWorldNormal), V));
  float edge = pow(facing, uEdgePower);
  float fall = (1.0 - along) * (1.0 - along);
  float nearF = smoothstep(0.0, uNearFade, along);
  gl_FragColor = vec4(uColor * (uIntensity * edge * fall * nearF), 1.0);
}
`;

export class Flashlight {
  readonly light: THREE.SpotLight;
  readonly cone: THREE.Mesh<THREE.ConeGeometry, THREE.ShaderMaterial> | null;
  private readonly opts: FlashlightOptions;
  private readonly baseColor: THREE.Color;
  private readonly warmColor: THREE.Color;
  private on = false;
  /** the switch's ramped level 0..1 (switchRampS) */
  private onLevel = 0;
  private flicker = 0;
  private readonly flickerLatch = new FlickerLatch();
  private battery = 1;
  private levelNow = 0;
  private follow: { obj: THREE.Object3D; offset: THREE.Vector3; aim: THREE.Vector3 } | null = null;
  private readonly gearNow: FlashlightGear = { intensityMult: 1, rangeMult: 1 };
  private readonly coneHalfAngle: number;
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();

  constructor(opts: FlashlightOptions) {
    this.opts = opts;
    const l = new THREE.SpotLight(opts.color, 0, opts.distance, THREE.MathUtils.degToRad(opts.angleDeg), opts.penumbra, opts.decay);
    // opts.angleDeg is the full cone (core + spill); the volumetric cone below follows the CORE beam.
    l.map = opts.cookie;
    l.castShadow = opts.shadow;
    l.shadow.mapSize.set(opts.shadowMapSize, opts.shadowMapSize);
    l.shadow.camera.near = FL.shadowNear;
    l.shadow.camera.far = opts.distance;
    l.shadow.bias = FL.shadowBias;
    l.shadow.normalBias = FL.shadowNormalBias;
    l.shadow.radius = FL.shadowRadius;
    l.shadow.autoUpdate = false;
    l.name = 'Flashlight';
    this.light = l;
    this.baseColor = new THREE.Color(opts.color);
    this.warmColor = new THREE.Color().setRGB(FL.batteryWarm[0], FL.batteryWarm[1], FL.batteryWarm[2]).multiply(this.baseColor);

    this.coneHalfAngle = THREE.MathUtils.degToRad(TUNING.equipment.flashlight.angleDeg);
    if (opts.volumetric) {
      const len = FL.cone.length;
      const rad = Math.tan(this.coneHalfAngle) * len;
      const geo = new THREE.ConeGeometry(rad, len, 28, 1, true);
      geo.translate(0, -len / 2, 0);
      geo.rotateX(-Math.PI / 2); // apex at the origin, opening toward +Z (Object3D.lookAt aims +Z)
      const mat = new THREE.ShaderMaterial({
        vertexShader: coneVert,
        fragmentShader: coneFrag,
        uniforms: {
          uColor: { value: new THREE.Color(opts.color) },
          uIntensity: { value: 0 },
          uApex: { value: new THREE.Vector3() },
          uDir: { value: new THREE.Vector3(0, 0, -1) },
          uLength: { value: len },
          uEdgePower: { value: FL.cone.edgePower },
          uNearFade: { value: FL.cone.nearFade },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        toneMapped: false,
      });
      const cone = new THREE.Mesh(geo, mat);
      cone.frustumCulled = false;
      cone.renderOrder = 10;
      cone.name = 'FlashlightCone';
      this.cone = cone;
    } else {
      this.cone = null;
    }
  }

  /** Add the light, its target and the cone to the scene. Called once by the LightPool. */
  addTo(scene: THREE.Scene): void {
    scene.add(this.light, this.light.target);
    if (this.cone) scene.add(this.cone);
  }

  setOn(on: boolean): void { this.on = on; }
  get isOn(): boolean { return this.on; }

  /** Low-battery flicker amount: 0 = steady, 1 = dying. Latched on the shared grid (a change shows at the next slot
   *  event, ramped). */
  setFlicker(f01: number): void { this.flicker = THREE.MathUtils.clamp(f01, 0, 1); }

  /** Battery 0..1: the beam dims and warms as it drains (render.json flashlight.batteryDim / batteryWarm). */
  setBattery(b01: number): void { this.battery = THREE.MathUtils.clamp(b01, 0, 1); }

  /** Current brightness multiplier 0..1 (on × flicker × battery), for dust and audio. Gear does not change it. */
  get level(): number { return this.levelNow; }

  /**
   * The carrier's gear (see FlashlightGear). Each multiplier is clamped to render.json flashlight.gearRange; a
   * missing or non-finite one counts as 1. Values only (intensity, distance, uniforms): no shader recompiles, free at
   * any time (e.g. when a remote flashlight slot is handed to another player).
   */
  setGear(g: Partial<FlashlightGear>): void {
    const [lo, hi] = FL.gearRange;
    const m = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? THREE.MathUtils.clamp(v, lo, hi) : 1);
    this.gearNow.intensityMult = m(g.intensityMult);
    this.gearNow.rangeMult = m(g.rangeMult);
    this.light.distance = this.opts.distance * this.gearNow.rangeMult;
    if (this.cone) this.cone.material.uniforms.uLength.value = FL.cone.length * this.gearNow.rangeMult;
  }

  /** The multipliers in use (one object, updated in place: copy it to keep it). */
  get gear(): Readonly<FlashlightGear> { return this.gearNow; }

  /**
   * Follow `obj`: the light sits at `offset` in obj's local space and points along `aim` (local, default −Z, the
   * camera's forward; avatar hand anchors face +Z in glTF so pass (0,0,1) for them).
   */
  attachTo(obj: THREE.Object3D, offset: Vec3 | THREE.Vector3, aim: Vec3 | THREE.Vector3 = { x: 0, y: 0, z: -1 }): void {
    this.follow = {
      obj,
      offset: new THREE.Vector3(offset.x, offset.y, offset.z),
      aim: new THREE.Vector3(aim.x, aim.y, aim.z).normalize(),
    };
  }

  detach(): void { this.follow = null; }

  /** Quality change only (recompiles materials once if castShadow flips). */
  setShadow(cast: boolean, mapSize: number): void {
    const l = this.light;
    if (l.shadow.mapSize.x !== mapSize) {
      l.shadow.mapSize.set(mapSize, mapSize);
      l.shadow.map?.dispose();
      l.shadow.map = null;
    }
    l.castShadow = cast;
  }

  update(dt: number, time: number): void {
    const l = this.light;
    if (this.follow) {
      const f = this.follow;
      f.obj.updateWorldMatrix(true, false);
      this.tmpA.copy(f.offset).applyMatrix4(f.obj.matrixWorld);
      this.tmpB.copy(f.offset).add(f.aim).applyMatrix4(f.obj.matrixWorld);
      l.position.copy(this.tmpA);
      l.target.position.copy(this.tmpB);
      l.updateMatrixWorld();
      l.target.updateMatrixWorld();
    }
    const drain = 1 - this.battery;
    const batteryMul = 1 - FL.batteryDim * drain * drain;
    const target = this.on ? 1 : 0;
    this.onLevel = dt > 0 ? approach01(this.onLevel, target, dt / FL.switchRampS) : target;
    // evaluated every frame, on or off: the latch keeps up with the flicker amount and the grid
    const flick = this.flickerLatch.amount(this.opts.seed, this.flicker, time);
    const lvl = this.onLevel > 0 ? flick * batteryMul * this.onLevel : 0;
    this.levelNow = lvl;
    const gi = this.gearNow.intensityMult, gr = this.gearNow.rangeMult;
    l.intensity = this.opts.intensity * gi * lvl;
    l.color.copy(this.baseColor).lerp(this.warmColor, drain * drain);
    // A dark light does not need its shadow map re-rendered (saves a scene pass while the flashlight is off).
    l.shadow.autoUpdate = l.castShadow && lvl > 0;
    if (this.cone) {
      const u = this.cone.material.uniforms;
      this.cone.position.copy(l.position);
      this.cone.lookAt(l.target.position);
      u.uApex.value.copy(l.position);
      const dir = (u.uDir.value as THREE.Vector3).subVectors(l.target.position, l.position).normalize();
      // Nothing below the floor: shorten the cone (uniform scale keeps its angle) so its lowest edge ends at the floor.
      // Gear reach lengthens it (uniform scale gr: same angle); the floor cut applies to the lengthened cone.
      const low = Math.sin(Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1)) - this.coneHalfAngle);
      const room = l.position.y - FLOOR_Y - FLOOR_MARGIN;
      const s = low < 0 ? THREE.MathUtils.clamp((room * Math.cos(this.coneHalfAngle)) / (-low * FL.cone.length * gr), 0, 1) : 1;
      this.cone.scale.setScalar(Math.max(s, 1e-3) * gr);
      (u.uColor.value as THREE.Color).copy(l.color);
      u.uIntensity.value = FL.cone.opacity * gi * lvl;
      this.cone.visible = lvl > 0;
    }
  }

  dispose(): void {
    this.light.shadow.map?.dispose();
    this.light.dispose();
    if (this.cone) {
      this.cone.geometry.dispose();
      this.cone.material.dispose();
      this.cone.removeFromParent();
    }
    this.light.target.removeFromParent();
    this.light.removeFromParent();
  }
}
