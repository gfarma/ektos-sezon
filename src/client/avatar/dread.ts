// What makes a monster frightening, on top of the generated bodies (numbers: dread.json). Presentation only.
//  - skin and clothes: darker (the flashlight no longer burns them to white), grimy, stained, veined; cracked plastic
//  - face: hollow eye sockets, a pinpoint glint in black eyes, a mouth that opens far too wide, with teeth
//  - motion: the head tilts while it stares, and shakes when it comes for you
// Everything is painted and displaced in the model's bind space, so no asset is rebaked. The Guest in 214 keeps its
// friendly face until it attacks: then the normal face is gone and the camcorder's face is there for the naked eye.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { MonsterPose, MonsterSnap } from '../../sim/types';
import { LAYER, setLayer } from '../../render/layers';
import D from './dread.json';
import RIG from './rig.json';
import type { AvatarBody, RigKey } from './body';
import type { PresenterName, MonsterFaces } from './monster';

interface Surface { dim: number; grime: number; stain: number; veins: number; cracks: number }
interface KindCfg {
  skin: Surface; body: Surface | null;
  face: { eyeHalf: number; socket: number; mouthDrop: number; mouthHalf: number; grin: number; jaw: number; slit: number };
  glint: { radius: number; power: number };
  teeth: { count: number; length: number };
  handScale: number; stare: boolean; jitter: boolean;
}
type Part = 'skin' | 'body' | 'eye';

const RIG_KEY: Record<PresenterName, RigKey> = { clerk: 'clerk', lady: 'lady', mannequin: 'mannequin', guest: 'survivor' };
const SKIN = /^M_(skin|plastic|seam|mouth)/;
const EYE = /^M_eye/;

const VERT_HEAD = /* glsl */ `
varying vec3 vBind;
varying float vLip;
uniform vec3 uMouth;
uniform float uMouthHalf, uGrin, uJaw;
float dreadLip(float x) { float t = clamp(x / uMouthHalf, -1.0, 1.0); return uMouth.y + uGrin * t * t; }
`;
const VERT_JAW = /* glsl */ `
vBind = position;
{
  float lip = dreadLip(position.x);
  float under = 1.0 - smoothstep(lip - 0.004, lip + 0.001, position.y);
  float below = under * smoothstep(uMouth.y - 0.13, uMouth.y - 0.07, position.y);
  float front = smoothstep(uMouth.z - 0.07, uMouth.z - 0.025, position.z);
  float side = 1.0 - smoothstep(uMouthHalf * 0.75, uMouthHalf * 1.5, abs(position.x));
  transformed.y -= uJaw * below * front * side;
  vLip = under * front * side;
}
`;
const FRAG_HEAD = /* glsl */ `
varying vec3 vBind;
varying float vLip;
uniform vec3 uEye, uMouth;
uniform float uMouthHalf, uGrin, uSlit, uSocket, uEyeHalf, uJaw;
uniform float uDim, uGrime, uStain, uVeins, uCracks, uGlintR, uGlint;
float dHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float dNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(dHash(i), dHash(i + vec3(1, 0, 0)), f.x), mix(dHash(i + vec3(0, 1, 0)), dHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(dHash(i + vec3(0, 0, 1)), dHash(i + vec3(1, 0, 1)), f.x), mix(dHash(i + vec3(0, 1, 1)), dHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float dFbm(vec3 p) { return 0.55 * dNoise(p) + 0.3 * dNoise(p * 2.13) + 0.15 * dNoise(p * 4.37); }
`;
const FRAG_SURFACE = /* glsl */ `
{
  vec3 p = vBind;
  float mottle = smoothstep(0.42, 0.72, dFbm(p * 26.0));
  float bright = dot(diffuseColor.rgb, vec3(0.3333));
  diffuseColor.rgb *= uDim * (1.0 - 0.7 * uGrime * mottle) * (1.0 - 0.3 * uGrime * dNoise(p * 160.0)) * mix(1.0, 0.45, smoothstep(0.25, 0.6, bright) * step(0.05, uGrime));
  float run = dFbm(vec3(p.x * 34.0, p.y * 7.0, p.z * 34.0) + 3.1);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.045, 0.012, 0.008), uStain * smoothstep(0.56, 0.68, run));
  float vein = (1.0 - smoothstep(0.0, 0.018, abs(dFbm(p * 46.0 + 7.0) - 0.5))) * smoothstep(0.4, 0.65, dNoise(p * 14.0 + 5.0));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.028, 0.07), uVeins * vein);
  vec3 jag = p + 0.012 * vec3(dNoise(p * 90.0), dNoise(p * 90.0 + 4.0), dNoise(p * 90.0 + 8.0));
  float crack = (1.0 - smoothstep(0.0, 0.008, abs(dFbm(jag * 17.0 + 11.0) - 0.5))) * smoothstep(0.3, 0.55, dNoise(p * 9.0 + 2.0));
  float craze = (1.0 - smoothstep(0.0, 0.006, abs(dNoise(jag * 70.0) - 0.5))) * smoothstep(0.55, 0.75, dNoise(p * 11.0));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.012, 0.009, 0.008), uCracks * max(crack, 0.6 * craze));
#ifdef DREAD_FACE
  vec3 q = vec3(abs(p.x) - uEyeHalf, p.y - uEye.y, p.z - uEye.z);
  float ragged = 1.0 + 0.35 * (dNoise(p * 240.0) - 0.5);
  float socket = (1.0 - smoothstep(0.75, 1.3, length(q / vec3(1.15, 0.95, 1.9)) * ragged / uSocket)) * step(uEye.z - 0.045, p.z);
  diffuseColor.rgb *= 1.0 - 0.96 * socket;
  float t = clamp(p.x / uMouthHalf, -1.0, 1.0);
  float lip = uMouth.y + uGrin * t * t;
  float wide = (1.0 - smoothstep(0.85, 1.05, abs(p.x) / uMouthHalf)) * step(uMouth.z - 0.06, p.z);
  float gape = (1.0 - smoothstep(uSlit * 0.6, uSlit * 1.6, abs(p.y - lip + 0.0015) * ragged)) * wide;
  // open: the skin stretched between the lip that stays and the one that dropped is the dark inside of the mouth
  float inside = smoothstep(0.03, 0.12, vLip) * (1.0 - smoothstep(0.88, 0.97, vLip)) * smoothstep(0.004, 0.015, uJaw) * step(abs(p.y - lip), 0.025) * wide;
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.004, 0.0, 0.0), max(gape, inside));
#endif
}
`;
const FRAG_EYE = /* glsl */ `
{
  float d = length(vec2(abs(vBind.x) - uEyeHalf, vBind.y - uEye.y));
  totalEmissiveRadiance += vec3(0.85, 0.9, 0.78) * uGlint * (1.0 - smoothstep(uGlintR * 0.55, uGlintR, d));
}
`;

export class Dread {
  private readonly cfg: KindCfg;
  private readonly eye: THREE.Vector3;
  private readonly jaw = { value: 0 };
  private readonly meshes: Array<{ mesh: THREE.Mesh; part: Part }> = [];
  private readonly materials: THREE.Material[] = [];
  private readonly teeth: { upper: THREE.Group; lower: THREE.Group } | null = null;
  private level = 0;
  private roll = 0;
  private rollSign = 1;
  private time = 0;
  private unmasked = false;
  private readonly baseLayers = new Map<THREE.Object3D, number>();

  constructor(
    private readonly name: PresenterName,
    private readonly body: AvatarBody,
    private readonly faces: MonsterFaces,
  ) {
    this.cfg = (D.kinds as unknown as Record<PresenterName, KindCfg>)[name];
    const e = RIG[RIG_KEY[name]].eye;
    this.eye = new THREE.Vector3(e[0], e[1], e[2]);
    this.collect();
    this.patch();
    if (this.cfg.teeth.count > 0) this.teeth = this.buildTeeth();
    for (const s of ['hand_L', 'hand_R'] as const) body.rig.bone(s).scale.y = this.cfg.handScale;
  }

  /** how frightening it is right now: 0 calm .. 1 attacking (the jaw follows it) */
  get intensity(): number { return this.level; }
  get jawOpenM(): number { return this.jaw.value; }

  private collect(): void {
    // the Guest wears a survivor's body and, until it attacks, a friend's face: only its wrong face is touched
    const only = this.name === 'guest' ? this.faces.wrong : this.body.model;
    only?.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const part: Part = EYE.test(mat.name) ? 'eye' : SKIN.test(mat.name) ? 'skin' : 'body';
      if (part === 'body' && !this.cfg.body) return;
      this.meshes.push({ mesh, part });
    });
  }

  /** Each mesh gets its own patched copy (the GLB's materials are shared with the survivors). */
  private patch(): void {
    for (const { mesh, part } of this.meshes) {
      const source = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
      if (source.userData.dread) continue;
      const m = source.clone();
      m.userData = { ...source.userData, dread: true };
      if (part === 'eye') { m.color.setRGB(0.004, 0.004, 0.004); m.map = null; m.roughness = 0.08; }
      const s = part === 'skin' ? this.cfg.skin : this.cfg.body ?? this.cfg.skin;
      const f = this.cfg.face;
      const uniforms = {
        uEye: { value: this.eye }, uEyeHalf: { value: f.eyeHalf }, uSocket: { value: f.socket },
        uMouth: { value: new THREE.Vector3(0, this.eye.y - f.mouthDrop, this.eye.z) }, uMouthHalf: { value: f.mouthHalf },
        uGrin: { value: f.grin }, uSlit: { value: f.slit }, uJaw: this.jaw,
        uDim: { value: part === 'eye' ? 1 : s.dim }, uGrime: { value: part === 'eye' ? 0 : s.grime }, uStain: { value: part === 'eye' ? 0 : s.stain },
        uVeins: { value: part === 'eye' ? 0 : s.veins }, uCracks: { value: part === 'eye' ? 0 : s.cracks },
        uGlintR: { value: this.cfg.glint.radius }, uGlint: { value: this.cfg.glint.power },
      };
      const face = part === 'skin';
      m.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', `#include <common>\n${VERT_HEAD}`)
          .replace('#include <begin_vertex>', `#include <begin_vertex>\n${face ? VERT_JAW : 'vBind = position; vLip = 0.0;'}`);
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>\n${face ? '#define DREAD_FACE\n' : ''}${FRAG_HEAD}`)
          .replace('#include <color_fragment>', `#include <color_fragment>\n${part === 'eye' ? '' : FRAG_SURFACE}`)
          .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${part === 'eye' && this.cfg.glint.power > 0 ? FRAG_EYE : ''}`);
      };
      const variant = `es-dread:${part}`;
      m.customProgramCacheKey = () => variant;
      mesh.material = m;
      this.materials.push(m);
    }
  }

  /** Teeth along the grin, seated on the face by a ray; the lower row rides down with the jaw. Built at rest. */
  private buildTeeth(): { upper: THREE.Group; lower: THREE.Group } | null {
    const face = this.faces.normal && this.name !== 'guest' ? this.faces.normal : this.faces.wrong;
    if (!face) return null;
    this.body.root.updateMatrixWorld(true);
    const f = this.cfg.face, t = this.cfg.teeth, head = this.body.rig.bone('head');
    const ray = new THREE.Raycaster();
    ray.layers.enableAll();
    const mat = new THREE.MeshStandardMaterial({ color: 0xc2b595, roughness: 0.3 });
    mat.name = 'M_teeth';
    this.materials.push(mat);
    const upper = new THREE.Group(), lower = new THREE.Group();
    upper.name = 'dread_teeth_upper';
    lower.name = 'dread_teeth_lower';
    const toModel = this.body.model.matrixWorld;
    const cones: [THREE.BufferGeometry[], THREE.BufferGeometry[]] = [[], []];
    for (let i = 0; i < t.count; i++) {
      const u = ((i + 0.5) / t.count) * 2 - 1;
      const x = u * f.mouthHalf * 0.82, y = this.eye.y - f.mouthDrop + f.grin * (x / f.mouthHalf) ** 2;
      const from = new THREE.Vector3(x, y, this.eye.z + 0.5).applyMatrix4(toModel);
      const dir = new THREE.Vector3(0, 0, -1).transformDirection(toModel);
      ray.set(from, dir);
      const hit = ray.intersectObject(face, true)[0];
      const z = hit ? this.body.model.worldToLocal(hit.point.clone()).z : this.eye.z;
      for (const [row, sign] of [[0, -1], [1, 1]] as const) {
        const len = t.length * (0.6 + 0.4 * Math.abs(Math.sin(i * 2.7 + (sign > 0 ? 1.3 : 0))));
        const geo = new THREE.ConeGeometry((f.mouthHalf * 1.15) / t.count, len, 5);
        if (sign < 0) geo.rotateZ(Math.PI);
        cones[row].push(geo.translate(x, y - sign * len * 0.5, z - 0.0008));
      }
    }
    for (const [row, group] of [[0, upper], [1, lower]] as const) {
      const mesh = new THREE.Mesh(mergeGeometries(cones[row]), mat);
      mesh.userData.owned = true;
      group.add(mesh);
      for (const g of cones[row]) g.dispose();
    }
    for (const g of [upper, lower]) {
      this.body.model.add(g);
      g.updateMatrixWorld(true);
      head.attach(g);
      g.visible = false;
      // teeth are seen by whatever sees the face
      let mask = face.layers.mask;
      face.traverse((o) => { if ((o as THREE.Mesh).isMesh) mask = o.layers.mask; });
      g.traverse((o) => { o.layers.mask = mask; o.castShadow = false; });
    }
    return { upper, lower };
  }

  /** The Guest's mask drops while it attacks: the wrong face is what the naked eye sees. */
  private unmask(on: boolean): void {
    if (this.name !== 'guest' || on === this.unmasked) return;
    const { normal, wrong } = this.faces;
    if (!normal || !wrong) return;
    this.unmasked = on;
    if (on) {
      wrong.traverse((o) => { this.baseLayers.set(o, o.layers.mask); });
      setLayer(wrong, LAYER.WORLD);
    } else {
      for (const [o, mask] of this.baseLayers) o.layers.mask = mask;
    }
    normal.visible = !on;
    this.teeth?.upper.traverse((o) => { o.layers.mask = wrong.layers.mask; });
    this.teeth?.lower.traverse((o) => { o.layers.mask = wrong.layers.mask; });
  }

  private setJaw(): void {
    const max = this.cfg.face.jaw;
    this.jaw.value = max * this.level;
    if (!this.teeth) return;
    const open = this.level > 0.12;
    this.teeth.upper.visible = open;
    this.teeth.lower.visible = open;
    // the lower row hangs from the lip: moved down by the jaw along the head's own down axis
    const lower = this.teeth.lower;
    const base = (lower.userData.base ??= lower.position.clone()) as THREE.Vector3;
    const down = (lower.userData.down ??= new THREE.Vector3(0, -1, 0)
      .applyQuaternion(this.body.rig.restQuat.head.clone().invert())) as THREE.Vector3;
    lower.position.copy(base).addScaledVector(down, this.jaw.value);
  }

  /** The catch: fully open at once, held while the client frames the face (the body itself does not move then). */
  scream(): void {
    this.level = 1;
    this.unmask(true);
    this.setJaw();
  }

  /** Every frame, AFTER the presenter has posed the bones (the head is posed anew each frame, so this adds up once). */
  update(dt: number, s: MonsterSnap | null, viewer: THREE.Vector3): void {
    this.time += dt;
    this.patch(); // the Guest changes outfits, and with them materials
    const pose: MonsterPose = s?.pose ?? 'still';
    const dist = s ? Math.hypot(s.pos.x - viewer.x, s.pos.z - viewer.z) : Infinity;
    const attacking = D.attackPoses.includes(pose);
    const want = attacking ? 1 : pose === 'twitch' ? 0.7 : dist < D.near.distM ? D.near.level : 0;
    // standing still it stays perfectly still: nothing opens or turns, whatever it had stays as it was
    const frozen = pose === 'still' || pose === 'frozen';
    const rate = want > this.level ? D.openPerS : D.closePerS;
    if (!frozen) this.level += THREE.MathUtils.clamp(want - this.level, -rate * dt, rate * dt);
    this.setJaw();
    this.unmask(attacking);

    let roll = 0, yaw = 0;
    if (this.cfg.stare) {
      const staring = !attacking && dist < D.stare.distM;
      if (!staring && this.roll === 0) this.rollSign = Math.sin(this.time * 12.9898) < 0 ? -1 : 1;
      const target = staring ? this.rollSign * D.stare.rollDeg * THREE.MathUtils.DEG2RAD : 0;
      const step = frozen ? 0 : D.stare.perS * dt * (staring ? 1 : 6);
      this.roll += THREE.MathUtils.clamp(target - this.roll, -step, step);
      roll += this.roll;
    }
    if (this.cfg.jitter && this.level > D.jitter.from) {
      const k = Math.floor(this.time * D.jitter.hz);
      const r = (n: number) => { const v = Math.sin(k * 127.1 + n * 311.7) * 43758.5453; return (v - Math.floor(v)) * 2 - 1; };
      roll += r(1) * D.jitter.rollDeg * THREE.MathUtils.DEG2RAD;
      yaw += r(2) * D.jitter.yawDeg * THREE.MathUtils.DEG2RAD;
    }
    if (roll !== 0 || yaw !== 0) this.turnHead(roll, yaw);
  }

  /** roll about the face's forward axis and yaw about its up axis, on top of the pose */
  private turnHead(roll: number, yaw: number): void {
    const head = this.body.rig.bone('head'), parent = head.parent!;
    const world = head.getWorldQuaternion(new THREE.Quaternion());
    const rest = this.body.rig.restQuat.head;
    // the face's axes in the bone's own frame
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(rest.clone().invert()).applyQuaternion(world);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(rest.clone().invert()).applyQuaternion(world);
    const turn = new THREE.Quaternion().setFromAxisAngle(fwd, roll).multiply(new THREE.Quaternion().setFromAxisAngle(up, yaw));
    const pq = parent.getWorldQuaternion(new THREE.Quaternion());
    head.quaternion.copy(pq.invert().multiply(turn).multiply(world));
    head.updateMatrixWorld(true);
  }

  dispose(): void {
    for (const m of this.materials) m.dispose();
    this.teeth?.upper.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    this.teeth?.lower.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
  }
}
