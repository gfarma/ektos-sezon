// What makes a monster uncanny, on top of the generated bodies (numbers: dread.json). Presentation only.
// Almost a person, with a few things wrong, and nothing drawn on it:
//  - the body can stand perfectly still while only the eyes follow you
//  - lids held a little too open; a small smile that creeps wider for as long as you stay near
//  - coming toward you, the head stays fixed on you and slowly tilts
//  - when it takes you, the mouth falls slack, too far: no teeth, no grin
//  - a Mannequin's blank face has a person's eyes in it
// Everything is moved in the model's bind space, so no asset is rebaked. The Guest in 214 keeps its friendly face:
// only its eyes, its smile and its mouth give it away.
import * as THREE from 'three';
import type { MonsterPose, MonsterSnap } from '../../sim/types';
import D from './dread.json';
import RIG from './rig.json';
import { cloneCharacter } from './assets';
import type { AvatarBody, RigKey } from './body';
import type { PresenterName, MonsterFaces } from './monster';

interface Surface { dim: number; pallor: number; mottle: number }
interface KindCfg {
  skin: Surface; body: Surface | null;
  face: { eyeHalf: number; wide: number; smile: number; mouthDrop: number; mouthHalf: number; jaw: number; hollow: number };
  handScale: number; headLock: boolean; eyes: boolean;
}
type Part = 'skin' | 'body' | 'eye';

const RIG_KEY: Record<PresenterName, RigKey> = { clerk: 'clerk', lady: 'lady', mannequin: 'mannequin', guest: 'survivor' };
const SKIN = /^M_(skin|plastic|seam|mouth)/;
const EYE = /^M_eye/;
/** the centre an eyeball turns about, behind its visible front */
const EYE_RADIUS = 0.012;

const COMMON = /* glsl */ `
varying vec3 vBind;
varying float vLip;
uniform vec3 uEye, uMouth;
uniform float uEyeHalf, uMouthHalf, uJaw, uWide, uSmile;
`;
const VERT_FACE = /* glsl */ `
vBind = position;
{
  float front = smoothstep(uMouth.z - 0.07, uMouth.z - 0.025, position.z);
  // lids held open: the skin just above and below each eye pulls away from it
  vec2 e = vec2((abs(position.x) - uEyeHalf) / 0.019, (position.y - uEye.y) / 0.013);
  float lid = (1.0 - smoothstep(0.7, 1.6, length(e))) * smoothstep(0.0008, 0.0045, abs(position.y - uEye.y)) * front;
  transformed.y += sign(position.y - uEye.y) * uWide * lid;
  // the smile: the corners creep up and out
  vec2 c = vec2(abs(position.x) - uMouthHalf, position.y - uMouth.y) / 0.014;
  float corner = exp(-dot(c, c)) * front;
  transformed.y += uSmile * corner;
  transformed.x += sign(position.x) * uSmile * 0.7 * corner;
  // the slack jaw
  float under = 1.0 - smoothstep(uMouth.y - 0.003, uMouth.y + 0.001, position.y);
  float side = 1.0 - smoothstep(uMouthHalf * 0.7, uMouthHalf * 1.7, abs(position.x));
  transformed.y -= uJaw * under * smoothstep(uMouth.y - 0.13, uMouth.y - 0.07, position.y) * front * side;
  vLip = under;
}
`;
/** an eyeball turns toward uGaze (yaw, pitch) about its own centre */
const VERT_EYE = /* glsl */ `
vBind = position;
vLip = 0.0;
{
  vec3 c = vec3(sign(position.x) * uEyeHalf, uEye.y, uEye.z - ${EYE_RADIUS.toFixed(3)});
  vec3 r = position - c;
  float cp = cos(uGaze.y), sp = sin(uGaze.y), cy = cos(uGaze.x), sy = sin(uGaze.x);
  r = vec3(r.x, r.y * cp + r.z * sp, -r.y * sp + r.z * cp);
  r = vec3(r.x * cy + r.z * sy, r.y, -r.x * sy + r.z * cy);
  transformed = c + r;
}
`;
const FRAG_COMMON = /* glsl */ `
uniform float uDim, uPallor, uMottle, uHollow;
float dreadDark = 0.0;
float dHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float dNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(dHash(i), dHash(i + vec3(1, 0, 0)), f.x), mix(dHash(i + vec3(0, 1, 0)), dHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(dHash(i + vec3(0, 0, 1)), dHash(i + vec3(1, 0, 1)), f.x), mix(dHash(i + vec3(0, 1, 1)), dHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
`;
const FRAG_SURFACE = /* glsl */ `
{
  vec3 p = vBind;
  float grey = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  diffuseColor.rgb = mix(diffuseColor.rgb, grey * vec3(0.96, 1.0, 1.03), uPallor);
  float blotch = smoothstep(0.35, 0.8, 0.65 * dNoise(p * 21.0) + 0.35 * dNoise(p * 57.0));
  diffuseColor.rgb *= uDim * (1.0 - uMottle * blotch);
#ifdef DREAD_FACE
  // the eyes sit a little too deep in shadow
  vec3 q = vec3(abs(p.x) - uEyeHalf, p.y - uEye.y, p.z - uEye.z);
  float socket = (1.0 - smoothstep(0.35, 1.5, length(q / vec3(0.022, 0.017, 0.04)))) * step(uEye.z - 0.045, p.z);
  diffuseColor.rgb *= 1.0 - uHollow * socket;
  // the dark inside of the fallen mouth
  // an oval opening: across the mouth, and from the lip that stayed (vLip 0) to the one that fell (1)
  float oval = 1.0 - smoothstep(0.82, 1.12, length(vec2(p.x / uMouthHalf, (vLip - 0.5) / 0.52)));
  dreadDark = oval * smoothstep(0.003, 0.014, uJaw) * step(abs(p.y - uMouth.y), 0.02) * step(uMouth.z - 0.05, p.z);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.004, 0.001, 0.001), dreadDark);
#endif
}
`;

export class Dread {
  private readonly cfg: KindCfg;
  private readonly eye: THREE.Vector3;
  private readonly shared = { uJaw: { value: 0 }, uWide: { value: 0 }, uSmile: { value: 0 }, uGaze: { value: new THREE.Vector2() } };
  private readonly meshes: Array<{ mesh: THREE.Mesh; part: Part }> = [];
  private readonly materials: THREE.Material[] = [];
  private readonly restInModel = new THREE.Matrix4();
  private jawLevel = 0;
  private smileLevel = 0;
  private readonly gazeWant = new THREE.Vector2();
  private gazeT = 0;
  private headWeight = 0;
  private headYaw = 0;
  private headPitch = 0;
  private tilt = 0;
  private readonly tiltSign: number;

  constructor(
    private readonly name: PresenterName,
    private readonly body: AvatarBody,
    private readonly faces: MonsterFaces,
  ) {
    this.cfg = (D.kinds as unknown as Record<PresenterName, KindCfg>)[name];
    const e = RIG[RIG_KEY[name]].eye;
    this.eye = new THREE.Vector3(e[0], e[1], e[2]);
    this.tiltSign = name === 'lady' ? -1 : 1;
    body.root.updateMatrixWorld(true);
    this.restInModel.copy(body.model.matrixWorld).invert().multiply(body.rig.bone('head').matrixWorld);
    this.collect();
    if (this.cfg.eyes) this.addEyes();
    this.patch();
    for (const s of ['hand_L', 'hand_R'] as const) body.rig.bone(s).scale.y = this.cfg.handScale;
    this.shared.uWide.value = name === 'guest' ? 0 : this.cfg.face.wide;
  }

  /** how far the mouth has fallen, how wide the smile is, where the eyes point (tests and debugging) */
  get jawOpenM(): number { return this.shared.uJaw.value; }
  get smileM(): number { return this.shared.uSmile.value; }
  get gazeRad(): THREE.Vector2 { return this.shared.uGaze.value; }

  private collect(): void {
    // the Guest wears a survivor's body: only its two faces are touched
    const roots = this.name === 'guest' ? [this.faces.normal, this.faces.wrong] : [this.body.model];
    for (const root of roots) root?.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const part: Part = EYE.test(mat.name) ? 'eye' : SKIN.test(mat.name) ? 'skin' : 'body';
      if (part === 'body' && !this.cfg.body) return;
      this.meshes.push({ mesh, part });
    });
  }

  /** A person's eyes in a blank face: the survivor's eyeballs, seated on the plastic by a ray. */
  private addEyes(): void {
    let source: THREE.Mesh | null = null;
    cloneCharacter('CHR_survivor').traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && /^M_eyeball$/.test((m.material as THREE.Material).name.replace(/\.\d+$/, ''))) source ??= m;
    });
    if (!source) return;
    const from = source as THREE.Mesh;
    const geo = from.geometry.clone();
    // skinning attributes would make it a half-skinned mesh
    geo.deleteAttribute('skinIndex');
    geo.deleteAttribute('skinWeight');
    geo.computeBoundingBox();
    const box = geo.boundingBox!;
    const toModel = this.body.model.matrixWorld;
    const ray = new THREE.Raycaster();
    ray.layers.enableAll();
    ray.set(new THREE.Vector3(this.cfg.face.eyeHalf, this.eye.y, this.eye.z + 0.5).applyMatrix4(toModel), new THREE.Vector3(0, 0, -1).transformDirection(toModel));
    const hit = ray.intersectObject(this.body.model, true)[0];
    const front = hit ? this.body.model.worldToLocal(hit.point.clone()).z : this.eye.z;
    const pos = geo.getAttribute('position');
    const cy = (box.min.y + box.max.y) / 2, grow = 1.35;
    for (let i = 0; i < pos.count; i++) {
      const cx = Math.sign(pos.getX(i)) * this.cfg.face.eyeHalf;
      pos.setXYZ(i, cx + (pos.getX(i) - cx) * grow, this.eye.y + (pos.getY(i) - cy) * grow, front + 0.0045 + (pos.getZ(i) - box.max.z) * grow);
    }
    this.eye.z = front + 0.0045;
    const mesh = new THREE.Mesh(geo, from.material);
    mesh.name = 'dread_eyes';
    mesh.userData.owned = false;
    const mask = this.body.model.getObjectByProperty('isMesh', true)?.layers.mask;
    if (mask !== undefined) mesh.layers.mask = mask;
    this.body.model.add(mesh);
    mesh.updateMatrixWorld(true);
    this.body.rig.bone('head').attach(mesh);
    this.meshes.push({ mesh, part: 'eye' });
  }

  /** Each mesh gets its own patched copy (the GLB's materials are shared with the survivors). */
  private patch(): void {
    for (const { mesh, part } of this.meshes) {
      const source = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
      if (source.userData.dread) continue;
      const m = source.clone();
      m.userData = { ...source.userData, dread: true };
      const s = part === 'skin' ? this.cfg.skin : this.cfg.body ?? this.cfg.skin;
      const f = this.cfg.face;
      const uniforms = {
        ...this.shared,
        uEye: { value: this.eye }, uEyeHalf: { value: f.eyeHalf }, uMouthHalf: { value: f.mouthHalf },
        uMouth: { value: new THREE.Vector3(0, this.eye.y - f.mouthDrop, this.eye.z) },
        uDim: { value: s.dim }, uPallor: { value: s.pallor }, uMottle: { value: s.mottle }, uHollow: { value: f.hollow },
      };
      const vert = part === 'eye' ? VERT_EYE : part === 'skin' && !this.cfg.eyes ? VERT_FACE : 'vBind = position; vLip = 0.0;';
      m.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', `#include <common>\nuniform vec2 uGaze;\n${COMMON}`)
          .replace('#include <begin_vertex>', `#include <begin_vertex>\n${vert}`);
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>\n${part === 'skin' ? '#define DREAD_FACE\n' : ''}${COMMON}${FRAG_COMMON}`)
          .replace('#include <color_fragment>', `#include <color_fragment>\n${part === 'eye' ? '' : FRAG_SURFACE}`)
          // no light comes back out of the mouth: neither colour nor shine
          .replace('#include <opaque_fragment>', 'outgoingLight *= 1.0 - 0.97 * dreadDark;\n#include <opaque_fragment>');
      };
      const variant = `es-dread:${part}:${this.cfg.eyes ? 'blank' : 'face'}`;
      m.customProgramCacheKey = () => variant;
      mesh.material = m;
      this.materials.push(m);
    }
  }

  /** The catch: the mouth is down at once (the client holds the body still and frames the face). */
  scream(): void {
    this.jawLevel = 1;
    this.shared.uJaw.value = this.cfg.face.jaw;
    this.shared.uWide.value = this.cfg.face.wide;
  }

  /** Every frame, AFTER the presenter has posed the bones (the head is posed anew each frame, so this adds up once). */
  update(dt: number, s: MonsterSnap | null, viewer: THREE.Vector3): void {
    this.patch(); // the Guest changes outfits, and with them materials
    const pose: MonsterPose = s?.pose ?? 'still';
    const dist = s ? Math.hypot(s.pos.x - viewer.x, s.pos.z - viewer.z) : Infinity;
    const attacking = D.attackPoses.includes(pose);
    const step = (v: number, to: number, up: number, down: number) => v + THREE.MathUtils.clamp(to - v, -down * dt, up * dt);

    this.jawLevel = step(this.jawLevel, attacking ? 1 : 0, D.jaw.openPerS, D.jaw.closePerS);
    this.smileLevel = step(this.smileLevel, !attacking && dist < D.smile.distM ? 1 : 0, D.smile.risePerS, D.smile.fallPerS);
    this.shared.uJaw.value = this.cfg.face.jaw * this.jawLevel;
    this.shared.uSmile.value = this.cfg.face.smile * this.smileLevel * (1 - this.jawLevel);
    if (this.name === 'guest') this.shared.uWide.value = step(this.shared.uWide.value, attacking ? this.cfg.face.wide : 0, 0.02, 0.01);

    this.turnHead(dt, pose, dist, viewer);
    this.look(dt, viewer);
  }

  /** The eyes jump to where you are and hold, whatever the body does. */
  private look(dt: number, viewer: THREE.Vector3): void {
    const head = this.body.rig.bone('head');
    head.updateWorldMatrix(true, false);
    this.gazeT -= dt;
    if (this.gazeT <= 0) {
      this.gazeT = D.gaze.everyS;
      const local = head.worldToLocal(viewer.clone()).applyMatrix4(this.restInModel).sub(this.eye);
      const yaw = THREE.MathUtils.degToRad(D.gaze.yawDeg), pitch = THREE.MathUtils.degToRad(D.gaze.pitchDeg);
      this.gazeWant.set(
        THREE.MathUtils.clamp(Math.atan2(local.x, local.z), -yaw, yaw),
        THREE.MathUtils.clamp(Math.atan2(local.y, Math.hypot(local.x, local.z)), -pitch, pitch),
      );
    }
    const gaze = this.shared.uGaze.value, max = THREE.MathUtils.degToRad(D.gaze.speedDegPerS) * dt;
    gaze.x += THREE.MathUtils.clamp(this.gazeWant.x - gaze.x, -max, max);
    gaze.y += THREE.MathUtils.clamp(this.gazeWant.y - gaze.y, -max, max);
  }

  /**
   * Coming toward you the head stays on you, smoothly, however the body moves. Standing still it keeps exactly what it
   * had: nothing turns.
   */
  private turnHead(dt: number, pose: MonsterPose, dist: number, viewer: THREE.Vector3): void {
    if (!this.cfg.headLock) return;
    const H = D.head, rad = THREE.MathUtils.degToRad;
    const head = this.body.rig.bone('head'), parent = head.parent!;
    head.updateWorldMatrix(true, false);
    const frozen = pose === 'still' || pose === 'frozen';
    const bodyQ = this.body.model.getWorldQuaternion(new THREE.Quaternion());
    if (!frozen) {
      const tracking = D.trackPoses.includes(pose) && dist < H.distM;
      this.headWeight = THREE.MathUtils.clamp(this.headWeight + (tracking ? dt * 1.4 : -dt * 0.8), 0, 1);
      if (tracking) {
        const to = viewer.clone().sub(head.getWorldPosition(new THREE.Vector3())).applyQuaternion(bodyQ.clone().invert());
        const max = rad(H.maxDeg), turn = rad(H.turnDegPerS) * dt;
        const yaw = THREE.MathUtils.clamp(Math.atan2(to.x, to.z), -max, max);
        const pitch = THREE.MathUtils.clamp(Math.atan2(to.y, Math.hypot(to.x, to.z)), -rad(35), rad(35));
        this.headYaw += THREE.MathUtils.clamp(yaw - this.headYaw, -turn, turn);
        this.headPitch += THREE.MathUtils.clamp(pitch - this.headPitch, -turn, turn);
      }
      this.tilt = THREE.MathUtils.clamp(this.tilt + (tracking ? 1 : -3) * rad(H.tiltDegPerS) * dt, 0, rad(H.tiltDeg));
    }
    if (this.headWeight === 0 && this.tilt === 0) return;
    const world = head.getWorldQuaternion(new THREE.Quaternion());
    const rest = this.body.rig.restQuat.head.clone().invert();
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(rest).applyQuaternion(world);
    const want = new THREE.Vector3(Math.sin(this.headYaw) * Math.cos(this.headPitch), Math.sin(this.headPitch), Math.cos(this.headYaw) * Math.cos(this.headPitch))
      .applyQuaternion(bodyQ);
    const aim = new THREE.Quaternion().slerp(new THREE.Quaternion().setFromUnitVectors(fwd, want), this.headWeight);
    const roll = new THREE.Quaternion().setFromAxisAngle(fwd.clone().applyQuaternion(aim), this.tilt * this.tiltSign);
    const pq = parent.getWorldQuaternion(new THREE.Quaternion());
    head.quaternion.copy(pq.invert().multiply(roll).multiply(aim).multiply(world));
    head.updateMatrixWorld(true);
  }

  dispose(): void {
    for (const m of this.materials) m.dispose();
    this.body.model.getObjectByName('dread_eyes')?.removeFromParent();
  }
}
