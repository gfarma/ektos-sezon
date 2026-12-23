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

interface Surface { dim: number; pallor: number; mottle: number; detail: number }
interface KindCfg {
  skin: Surface; body: Surface | null;
  face: { eyeHalf: number; wide: number; smile: number; mouthDrop: number; mouthHalf: number; jaw: number; hollow: number };
  handScale: number; headLock: boolean; eyes: boolean; pin: number; stretchM: number;
}
type Part = 'skin' | 'body' | 'eye';

const RIG_KEY: Record<PresenterName, RigKey> = { clerk: 'clerk', lady: 'lady', mannequin: 'mannequin', guest: 'survivor' };
const SKIN = /^M_(skin|plastic|seam|mouth)/;
const EYE = /^M_eye/;
const HAIR = /^M_hair/;
const CLOTH = /^M_(uniform|shirt|trousers|pants|jacket|robe|swim)/;
/** the centre an eyeball turns about, behind its visible front */
const EYE_RADIUS = 0.012;

const COMMON = /* glsl */ `
varying vec3 vBind;
varying float vLip;
uniform vec3 uEye, uMouth;
uniform float uEyeHalf, uMouthHalf, uJaw, uWide, uSmile, uPin;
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
uniform float uDim, uPallor, uMottle, uHollow, uDetail;
float dreadDark = 0.0;
float dHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float dNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(dHash(i), dHash(i + vec3(1, 0, 0)), f.x), mix(dHash(i + vec3(0, 1, 0)), dHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(dHash(i + vec3(0, 0, 1)), dHash(i + vec3(1, 0, 1)), f.x), mix(dHash(i + vec3(0, 1, 1)), dHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
/** height of the surface relief at p (m); the finest grain fades where a pixel is coarser than it (no sparkle) */
float dreadHeight(vec3 p) {
  float px = length(fwidth(p));
#if defined(DREAD_SKIN)
  float pores = (dNoise(p * 900.0) - 0.5) * 0.00045 * (1.0 - smoothstep(0.0006, 0.0016, px));
  float grain = (dNoise(p * 340.0) - 0.5) * 0.0006 * (1.0 - smoothstep(0.0015, 0.004, px));
  float lines = -abs(dNoise(vec3(p.x * 110.0, p.y * 430.0, p.z * 110.0)) - 0.5) * 0.0009;
  float lumps = (dNoise(p * 85.0) - 0.5) * 0.0016;
  return uDetail * (pores + grain + lines + lumps);
#elif defined(DREAD_CLOTH)
  float weave = sin(p.x * 2100.0 + p.z * 2100.0) * sin(p.y * 2100.0) * 0.00008 * (1.0 - smoothstep(0.0005, 0.0014, px));
  float folds = (dNoise(vec3(p.x * 34.0, p.y * 17.0, p.z * 34.0)) - 0.5) * 0.007;
  float nap = (dNoise(p * 300.0) - 0.5) * 0.0008 * (1.0 - smoothstep(0.0015, 0.004, px));
  return uDetail * (weave + folds + nap);
#elif defined(DREAD_HAIR)
  float strands = (dNoise(vec3(p.x * 800.0, p.y * 75.0, p.z * 800.0)) - 0.5) * 0.0024;
  float locks = (dNoise(vec3(p.x * 160.0, p.y * 30.0, p.z * 160.0)) - 0.5) * 0.004;
  return uDetail * (strands + locks);
#else
  float grain = (dNoise(p * 420.0) - 0.5) * 0.0005 * (1.0 - smoothstep(0.001, 0.003, px));
  float dents = (dNoise(p * 55.0) - 0.5) * 0.0016;
  return uDetail * (grain + dents);
#endif
}
`;
/** how shiny each part is, unevenly: a single even shine is what reads as plastic */
const FRAG_ROUGH = /* glsl */ `
#if defined(DREAD_SKIN)
roughnessFactor = clamp(0.66 + 0.34 * (dNoise(vBind * 55.0) - 0.5) + 0.2 * (dNoise(vBind * 600.0) - 0.5), 0.46, 0.92);
#elif defined(DREAD_CLOTH)
roughnessFactor = 0.97;
#elif defined(DREAD_HAIR)
roughnessFactor = 0.62 + 0.3 * dNoise(vec3(vBind.x * 800.0, vBind.y * 75.0, vBind.z * 800.0));
#else
roughnessFactor = clamp(0.74 + 0.3 * (dNoise(vBind * 40.0) - 0.5), 0.55, 0.9);
#endif
`;
/** bends the normal by the relief (the screen-space method three uses for bump maps) */
const FRAG_BUMP = /* glsl */ `
{
  float h = dreadHeight(vBind);
  vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
  vec3 r1 = cross(sy, normal), r2 = cross(normal, sx);
  float det = dot(sx, r1) * faceDirection;
  normal = normalize(abs(det) * normal - sign(det) * (dFdx(h) * r1 + dFdy(h) * r2));
}
`;
const FRAG_SURFACE = /* glsl */ `
{
  vec3 p = vBind;
  float grey = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  diffuseColor.rgb = mix(diffuseColor.rgb, grey * vec3(0.96, 1.0, 1.03), uPallor);
  float blotch = smoothstep(0.35, 0.8, 0.65 * dNoise(p * 21.0) + 0.35 * dNoise(p * 57.0));
  diffuseColor.rgb *= uDim * (1.0 - uMottle * blotch);
#if defined(DREAD_SKIN)
  diffuseColor.rgb *= mix(vec3(1.0), vec3(1.13, 0.82, 0.8), uDetail * smoothstep(0.45, 0.8, dNoise(p * 31.0 + 3.0)));
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.82, 0.88, 1.02), uDetail * smoothstep(0.52, 0.85, dNoise(p * 17.0 + 9.0)));
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.72, 0.56, 0.45), uDetail * smoothstep(0.76, 0.88, dNoise(p * 290.0 + 1.0)));
  diffuseColor.rgb *= 1.0 + uDetail * 0.22 * (dNoise(p * 620.0) - 0.5);
#elif defined(DREAD_CLOTH)
  float fold = dNoise(vec3(p.x * 34.0, p.y * 17.0, p.z * 34.0));
  float thread = dNoise(vec3(p.x * 1400.0, p.y * 260.0, p.z * 1400.0)) + dNoise(vec3(p.x * 260.0, p.y * 1400.0, p.z * 260.0)) - 1.0;
  diffuseColor.rgb *= 1.0 + uDetail * (0.75 * (fold - 0.55) + 0.55 * (dNoise(p * 11.0 + 2.0) - 0.5) + 0.45 * thread + 0.35 * (dNoise(p * 420.0) - 0.5));
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.58, 0.52, 0.42), uDetail * smoothstep(0.18, 0.5, dot(diffuseColor.rgb, vec3(0.3333))));
  // worn pale at the high spots, dark where hands and years have been
  diffuseColor.rgb *= mix(1.0, 0.55, uDetail * smoothstep(0.58, 0.78, dNoise(p * 19.0 + 13.0)));
#elif defined(DREAD_PLASTIC)
  // an old doll: yellowed unevenly, pitted, dirt in the low places
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.84, 0.74, 0.56), uDetail * smoothstep(0.4, 0.75, dNoise(p * 9.0 + 4.0)));
  diffuseColor.rgb *= 1.0 - uDetail * 0.45 * smoothstep(0.55, 0.85, 0.6 * dNoise(p * 30.0) + 0.4 * dNoise(p * 95.0));
  diffuseColor.rgb *= 1.0 - uDetail * 0.5 * smoothstep(0.78, 0.86, dNoise(p * 260.0));
#elif defined(DREAD_HAIR)
  diffuseColor.rgb *= 1.0 + uDetail * 1.1 * (dNoise(vec3(p.x * 800.0, p.y * 75.0, p.z * 800.0)) - 0.4);
#endif
#ifdef DREAD_FACE
  // the eyes sit a little too deep in shadow
  vec3 q = vec3(abs(p.x) - uEyeHalf, p.y - uEye.y, p.z - uEye.z);
  float socket = (1.0 - smoothstep(0.35, 1.5, length(q / vec3(0.022, 0.017, 0.04)))) * step(uEye.z - 0.045, p.z);
  diffuseColor.rgb *= mix(vec3(1.0), vec3(1.0 - uHollow, 1.0 - uHollow * 1.12, 1.0 - uHollow * 0.95), socket);
  // lips: darker, redder, wetter than the skin round them
  float lips = (1.0 - smoothstep(0.6, 1.2, length(vec2(p.x / (uMouthHalf * 1.1), (p.y - uMouth.y) / 0.007)))) * step(uMouth.z - 0.04, p.z);
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.86, 0.5, 0.5), uDetail * lips);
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
  private headWeight = 0;
  private headYaw = 0;
  private headPitch = 0;
  private tilt = 0;
  private readonly tiltSign: number;
  private readonly headRest: THREE.Vector3;
  private stretch = 0;
  private caught: { t: number; q: THREE.Quaternion; p: THREE.Vector3; eye: THREE.Vector3; smile: number } | null = null;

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
    this.headRest = body.rig.bone('head').position.clone();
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
      // what it is made of decides its relief and shine
      const name = source.name;
      const stuff = part === 'eye' ? null : this.cfg.eyes ? 'PLASTIC' : part === 'skin' ? 'SKIN' : HAIR.test(name) ? 'HAIR' : CLOTH.test(name) ? 'CLOTH' : null;
      const f = this.cfg.face;
      const uniforms = {
        ...this.shared,
        uEye: { value: this.eye }, uEyeHalf: { value: f.eyeHalf }, uMouthHalf: { value: f.mouthHalf },
        uMouth: { value: new THREE.Vector3(0, this.eye.y - f.mouthDrop, this.eye.z) },
        uPin: { value: f && this.cfg.pin }, uDim: { value: s.dim }, uPallor: { value: s.pallor }, uMottle: { value: s.mottle }, uDetail: { value: s.detail }, uHollow: { value: f.hollow },
      };
      const vert = part === 'eye' ? VERT_EYE : part === 'skin' && !this.cfg.eyes ? VERT_FACE : 'vBind = position; vLip = 0.0;';
      m.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', `#include <common>\nuniform vec2 uGaze;\n${COMMON}`)
          .replace('#include <begin_vertex>', `#include <begin_vertex>\n${vert}`)
          .replace('#include <uv_vertex>', `#include <uv_vertex>\n${part === 'eye' ? '#ifdef USE_MAP\nvMapUv = (vMapUv - 0.5) * uPin + 0.5;\n#endif' : ''}`);
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>\n${part === 'skin' ? '#define DREAD_FACE\n' : ''}${stuff ? `#define DREAD_${stuff}\n` : ''}${COMMON}${FRAG_COMMON}`)
          .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${stuff ? FRAG_ROUGH : ''}`)
          .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${stuff ? FRAG_BUMP : ''}`)
          .replace('#include <color_fragment>', `#include <color_fragment>\n${part === 'eye' ? '' : FRAG_SURFACE}`)
          // no light comes back out of the mouth: neither colour nor shine
          .replace('#include <opaque_fragment>', 'outgoingLight *= 1.0 - 0.97 * dreadDark;\n#include <opaque_fragment>');
      };
      const variant = `es-dread:${part}:${stuff ?? 'plain'}`;
      m.customProgramCacheKey = () => variant;
      mesh.material = m;
      this.materials.push(m);
    }
  }

  /**
   * Every frame of the catch, while the client holds the body still. All of it slow: the smile goes, the mouth sinks
   * open, the head tips to one side about the eyes (so they stay framed) and drifts a little nearer.
   */
  catching(dt: number, viewer: THREE.Vector3): void {
    const C = D.catch, head = this.body.rig.bone('head'), parent = head.parent!;
    if (!this.caught) {
      this.body.root.updateMatrixWorld(true);
      const eye = head.worldToLocal(this.body.eye(new THREE.Vector3()).applyMatrix4(this.body.model.matrixWorld));
      this.caught = { t: 0, q: head.quaternion.clone(), p: head.position.clone(), eye, smile: this.shared.uSmile.value };
    }
    const c = this.caught;
    c.t += dt;
    const k = THREE.MathUtils.smootherstep(c.t / C.s, 0, 1);
    this.jawLevel = 1;
    this.shared.uJaw.value = this.cfg.face.jaw * (C.jawFrom + (C.jawTo - C.jawFrom) * k);
    this.shared.uSmile.value = c.smile * (1 - k);
    this.shared.uWide.value = this.cfg.face.wide;
    if (this.cfg.headLock) {
      head.quaternion.copy(c.q);
      head.position.copy(c.p);
      head.updateWorldMatrix(true, true);
      const before = head.localToWorld(c.eye.clone());
      const world = head.getWorldQuaternion(new THREE.Quaternion());
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(this.body.rig.restQuat.head.clone().invert()).applyQuaternion(world);
      const roll = new THREE.Quaternion().setFromAxisAngle(fwd, this.tiltSign * THREE.MathUtils.degToRad(C.rollDeg) * k);
      head.quaternion.copy(parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(roll).multiply(world));
      head.updateWorldMatrix(false, true);
      const move = before.addScaledVector(fwd, C.creepM * k).sub(head.localToWorld(c.eye.clone()));
      head.position.copy(parent.worldToLocal(head.getWorldPosition(new THREE.Vector3()).add(move)));
      head.updateWorldMatrix(false, true);
    }
    this.look(dt, viewer);
  }

  /** Every frame, AFTER the presenter has posed the bones (the head is posed anew each frame, so this adds up once). */
  update(dt: number, s: MonsterSnap | null, viewer: THREE.Vector3): void {
    this.patch(); // the Guest changes outfits, and with them materials
    this.caught = null;
    this.body.rig.bone('head').position.copy(this.headRest);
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

  /** The eyes glide after you, slowly and without a flicker, whatever the body does. */
  private look(dt: number, viewer: THREE.Vector3): void {
    const head = this.body.rig.bone('head');
    head.updateWorldMatrix(true, false);
    const local = head.worldToLocal(viewer.clone()).applyMatrix4(this.restInModel).sub(this.eye);
    const yaw = THREE.MathUtils.degToRad(D.gaze.yawDeg), pitch = THREE.MathUtils.degToRad(D.gaze.pitchDeg);
    const gaze = this.shared.uGaze.value, max = THREE.MathUtils.degToRad(D.gaze.speedDegPerS) * dt;
    const k = 1 - Math.exp(-D.gaze.ease * dt);
    const wx = THREE.MathUtils.clamp(Math.atan2(local.x, local.z), -yaw, yaw);
    const wy = THREE.MathUtils.clamp(Math.atan2(local.y, Math.hypot(local.x, local.z)), -pitch, pitch);
    gaze.x += THREE.MathUtils.clamp((wx - gaze.x) * k, -max, max);
    gaze.y += THREE.MathUtils.clamp((wy - gaze.y) * k, -max, max);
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
      this.headWeight = THREE.MathUtils.clamp(this.headWeight + (tracking ? dt * 0.45 : -dt * 0.35), 0, 1);
      if (tracking) {
        const to = viewer.clone().sub(head.getWorldPosition(new THREE.Vector3())).applyQuaternion(bodyQ.clone().invert());
        const max = rad(H.maxDeg), turn = rad(H.turnDegPerS) * dt;
        const yaw = THREE.MathUtils.clamp(Math.atan2(to.x, to.z), -max, max);
        const pitch = THREE.MathUtils.clamp(Math.atan2(to.y, Math.hypot(to.x, to.z)), -rad(35), rad(35));
        const k = 1 - Math.exp(-H.ease * dt); // eases in and out: it never starts or stops with a jerk
        this.headYaw += THREE.MathUtils.clamp((yaw - this.headYaw) * k, -turn, turn);
        this.headPitch += THREE.MathUtils.clamp((pitch - this.headPitch) * k, -turn, turn);
      }
      this.tilt = THREE.MathUtils.clamp(this.tilt + (tracking ? 1 : -1.5) * rad(H.tiltDegPerS) * dt, 0, rad(H.tiltDeg));
      this.stretch = THREE.MathUtils.clamp(this.stretch + (tracking ? 1 : -1.5) * H.stretchPerS * dt, 0, 1);
    }
    if (this.stretch > 0 && this.cfg.stretchM > 0) {
      // up and forward: it cranes at you on a neck that keeps getting longer
      const out = new THREE.Vector3(0, 0.8, 0.6).applyQuaternion(bodyQ).multiplyScalar(this.cfg.stretchM * THREE.MathUtils.smootherstep(this.stretch, 0, 1));
      head.position.copy(parent.worldToLocal(head.getWorldPosition(new THREE.Vector3()).add(out)));
      head.updateWorldMatrix(false, true);
    }
    if (this.headWeight === 0 && this.tilt === 0) return;
    const world = head.getWorldQuaternion(new THREE.Quaternion());
    const rest = this.body.rig.restQuat.head.clone().invert();
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(rest).applyQuaternion(world);
    const want = new THREE.Vector3(Math.sin(this.headYaw) * Math.cos(this.headPitch), Math.sin(this.headPitch), Math.cos(this.headYaw) * Math.cos(this.headPitch))
      .applyQuaternion(bodyQ);
    const aim = new THREE.Quaternion().slerp(new THREE.Quaternion().setFromUnitVectors(fwd, want), THREE.MathUtils.smootherstep(this.headWeight, 0, 1));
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
