// Procedural, code-driven skeletal animation for the two humanoid rigs (no clips).
//
// Model space = the character node's local space (three axes): +Y up, +Z forward, +X = the character's LEFT,
// floor at y = 0. A pose is a set of MODEL-SPACE rotation deltas D[b] (bone orientation = D[b] * rest orientation,
// pivot at the bone head) plus a pelvis offset. Nothing here depends on the bones' own axes or rolls in the GLB.
// Chain of authority per frame: gait cycle → pelvis/spine/head (FK) → pelvis height clamp (leg reach) → leg IK to
// the planted/swinging ankle targets (sole contact computed from the shoe's own vertices) → arm IK to hand/item
// targets → bones written → matrices updated. The floor check (SkinSampler) skins every vertex on the CPU,
// independently of the contact solver.
import * as THREE from 'three';

export const BONE_NAMES = [
  'root', 'pelvis', 'spine', 'chest', 'neck', 'head',
  'shoulder_L', 'shoulder_R', 'upperarm_L', 'upperarm_R', 'forearm_L', 'forearm_R', 'hand_L', 'hand_R',
  'thigh_L', 'thigh_R', 'shin_L', 'shin_R', 'foot_L', 'foot_R', 'toe_L', 'toe_R',
] as const;
export type BoneName = (typeof BONE_NAMES)[number];
export type Side = 'L' | 'R';
export const SIDES: readonly Side[] = ['L', 'R'];

export const PARENT: Readonly<Record<BoneName, BoneName | null>> = {
  root: null, pelvis: 'root', spine: 'pelvis', chest: 'spine', neck: 'chest', head: 'neck',
  shoulder_L: 'chest', shoulder_R: 'chest', upperarm_L: 'shoulder_L', upperarm_R: 'shoulder_R',
  forearm_L: 'upperarm_L', forearm_R: 'upperarm_R', hand_L: 'forearm_L', hand_R: 'forearm_R',
  thigh_L: 'pelvis', thigh_R: 'pelvis', shin_L: 'thigh_L', shin_R: 'thigh_R', foot_L: 'shin_L', foot_R: 'shin_R',
  toe_L: 'foot_L', toe_R: 'foot_R',
};

export const sideSign = (s: Side): number => (s === 'L' ? 1 : -1);
export const sb = (name: 'shoulder' | 'upperarm' | 'forearm' | 'hand' | 'thigh' | 'shin' | 'foot' | 'toe', s: Side): BoneName =>
  `${name}_${s}` as BoneName;

/** GLTFLoader makes node names unique (second 'root' → 'root_1'); the original name is kept in userData.name. */
export function originalName(o: THREE.Object3D): string {
  const n = (o.userData as { name?: unknown }).name;
  return typeof n === 'string' ? n : o.name;
}
/** Blender suffixes duplicate material names ('M_skin.001'); the slot name is the part before the suffix. */
export function slotName(m: THREE.Material): string { return m.name.replace(/\.\d+$/, ''); }

export const DEG = Math.PI / 180;
export const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);
export const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
/** frame-rate independent exponential approach */
export const approach = (cur: number, target: number, rate: number, dt: number): number =>
  cur + (target - cur) * (1 - Math.exp(-rate * dt));

const AX = new THREE.Vector3(1, 0, 0);
const AY = new THREE.Vector3(0, 1, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();

export function qAxis(axis: THREE.Vector3, angle: number, out = new THREE.Quaternion()): THREE.Quaternion {
  return out.setFromAxisAngle(axis, angle);
}
export const qX = (a: number, out = new THREE.Quaternion()): THREE.Quaternion => out.setFromAxisAngle(AX, a);
export const qY = (a: number, out = new THREE.Quaternion()): THREE.Quaternion => out.setFromAxisAngle(AY, a);
export const qZ = (a: number, out = new THREE.Quaternion()): THREE.Quaternion => out.setFromAxisAngle(AZ, a);

/** Orthonormal basis matrix with Y = a (primary), Z = b orthogonalised against a. */
function basis(a: THREE.Vector3, b: THREE.Vector3, out: THREE.Matrix4): THREE.Matrix4 {
  const y = _v.copy(a).normalize();
  const z = _v2.copy(b).addScaledVector(y, -b.dot(y));
  if (z.lengthSq() < 1e-10) {
    z.set(0, 0, 1).addScaledVector(y, -y.z);
    if (z.lengthSq() < 1e-10) z.set(1, 0, 0).addScaledVector(y, -y.x);
  }
  z.normalize();
  const x = _v3.crossVectors(y, z);
  return out.makeBasis(x, y, z);
}

/** Rotation taking frame (a0 primary, p0 secondary) onto frame (a1, p1). */
export function alignQuat(a0: THREE.Vector3, p0: THREE.Vector3, a1: THREE.Vector3, p1: THREE.Vector3, out: THREE.Quaternion): THREE.Quaternion {
  basis(a0, p0, _m);
  basis(a1, p1, _m2);
  _m2.multiply(_m.transpose());
  return out.setFromRotationMatrix(_m2);
}

export interface Anchor { pos: THREE.Vector3; fwd: THREE.Vector3; up: THREE.Vector3 }

/** One foot's shoe vertices in the sagittal plane, relative to the ankle (z forward, y up), with foot/toe weights. */
export interface SoleProfile {
  z: Float32Array; y: Float32Array; wf: Float32Array; wt: Float32Array;
  ballZ: number; ballY: number;   // toe joint relative to the ankle
  heelZ: number; heelY: number;   // rear contact point at rest
  ankleY: number;                 // ankle height above the floor at rest
}

export class Rig {
  readonly model: THREE.Object3D;
  readonly bones = {} as Record<BoneName, THREE.Bone>;
  readonly meshes: THREE.SkinnedMesh[] = [];
  readonly restPos = {} as Record<BoneName, THREE.Vector3>;
  readonly restQuat = {} as Record<BoneName, THREE.Quaternion>;
  private readonly restLocalPos = {} as Record<BoneName, THREE.Vector3>;
  private readonly rootParentQuatInv = new THREE.Quaternion();
  /** current model-space deltas and joint positions */
  readonly D = {} as Record<BoneName, THREE.Quaternion>;
  readonly P = {} as Record<BoneName, THREE.Vector3>;
  readonly pelvisOffset = new THREE.Vector3();
  readonly sole = {} as Record<Side, SoleProfile>;
  private readonly boneVertCache = new Map<BoneName, Float32Array>();
  private readonly legVertCache: Partial<Record<Side, { p: Float32Array; wt: Float32Array; ws: Float32Array }>> = {};
  readonly legLength: number;   // hip joint to floor at rest
  readonly height: number;      // top of the head at rest (from the head bone + headLength)
  readonly shoulderLength: number; // shoulder joint to upper-arm joint (turns a shoulder rise in metres into an angle)

  constructor(model: THREE.Object3D, headLength: number) {
    this.model = model;
    model.updateMatrixWorld(true);
    const inv = _m.copy(model.matrixWorld).invert();
    model.traverse((o) => {
      const n = originalName(o) as BoneName;
      if ((o as THREE.Bone).isBone && (BONE_NAMES as readonly string[]).includes(n)) this.bones[n] = o as THREE.Bone;
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) this.meshes.push(o as THREE.SkinnedMesh);
    });
    for (const b of BONE_NAMES) {
      const bone = this.bones[b];
      if (!bone) throw new Error(`rig ${originalName(model)}: missing bone ${b}`);
      const mm = _m2.multiplyMatrices(inv, bone.matrixWorld);
      const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
      mm.decompose(p, q, s);
      this.restPos[b] = p;
      this.restQuat[b] = q;
      this.restLocalPos[b] = bone.position.clone();
      this.D[b] = new THREE.Quaternion();
      this.P[b] = p.clone();
    }
    const rp = this.bones.root.parent!;
    const rpm = _m2.multiplyMatrices(inv, rp.matrixWorld);
    rpm.decompose(_v, this.rootParentQuatInv, _v2);
    this.rootParentQuatInv.invert();
    this.legLength = this.restPos.thigh_L.y;
    this.shoulderLength = this.restPos.upperarm_L.distanceTo(this.restPos.shoulder_L);
    const headTop = _v.set(0, headLength, 0).applyQuaternion(this.restQuat.head).add(this.restPos.head);
    this.height = headTop.y;
    for (const s of SIDES) this.sole[s] = this.buildSole(s);
  }

  reset(): void {
    for (const b of BONE_NAMES) this.D[b].identity();
    this.pelvisOffset.set(0, 0, 0);
  }

  /** model-space head position of bone b under the current deltas (parents must be set) */
  joint(b: BoneName): THREE.Vector3 {
    const out = this.P[b];
    if (b === 'root') return out.copy(this.restPos.root);
    if (b === 'pelvis') return out.copy(this.restPos.pelvis).add(this.pelvisOffset);
    const p = PARENT[b]!;
    const pp = this.joint(p);
    return out.copy(this.restPos[b]).sub(this.restPos[p]).applyQuaternion(this.D[p]).add(pp);
  }

  /** where a point fixed to bone b (given at rest, model space) is now */
  pointOn(b: BoneName, restPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const j = this.joint(b);
    return out.copy(restPoint).sub(this.restPos[b]).applyQuaternion(this.D[b]).add(j);
  }

  /** D[b] = D[parent] * rel (rel is expressed in rest model axes, carried along by the parent) */
  rel(b: BoneName, rel: THREE.Quaternion): void {
    const p = PARENT[b];
    if (p) this.D[b].copy(this.D[p]).multiply(rel);
    else this.D[b].copy(rel);
  }

  follow(b: BoneName): void { const p = PARENT[b]; if (p) this.D[b].copy(this.D[p]); }

  bone(b: BoneName): THREE.Bone { return this.bones[b]; }

  /**
   * Two-bone IK: upper→lower→end reaches `target` with the middle joint bent toward `pole`. `poleRest` is the
   * direction the middle joint points at rest (fixes the twist). Returns the reach ratio d / (L1 + L2) (1 = clamped).
   */
  solveLimb(upper: BoneName, lower: BoneName, end: BoneName, target: THREE.Vector3, pole: THREE.Vector3,
    poleRest: THREE.Vector3, maxReach = 0.999): number {
    const A = _tA.copy(this.joint(upper));
    const rA = this.restPos[upper], rB = this.restPos[lower], rC = this.restPos[end];
    const L1 = rB.distanceTo(rA), L2 = rC.distanceTo(rB);
    const dv = _tD.copy(target).sub(A);
    let d = dv.length();
    const want = d;
    d = clamp(d, Math.abs(L1 - L2) + 1e-4, (L1 + L2) * maxReach);
    const u = dv.lengthSq() > 1e-12 ? dv.normalize() : dv.set(0, -1, 0);
    const pv = _tP.copy(pole).addScaledVector(u, -pole.dot(u));
    if (pv.lengthSq() < 1e-10) pv.copy(poleRest).addScaledVector(u, -poleRest.dot(u));
    pv.normalize();
    const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const B = _tB.copy(A).addScaledVector(u, L1 * cosA).addScaledVector(pv, L1 * sinA);
    const C = _tC.copy(A).addScaledVector(u, d);
    alignQuat(_tR0.copy(rB).sub(rA), poleRest, _tR1.copy(B).sub(A), pv, this.D[upper]);
    alignQuat(_tR0.copy(rC).sub(rB), poleRest, _tR1.copy(C).sub(B), pv, this.D[lower]);
    return want / (L1 + L2);
  }

  /** Write the pose into the bones (local quaternions; pelvis translation) and update world matrices. */
  apply(): void {
    for (const b of BONE_NAMES) {
      const mq = _q.copy(this.D[b]).multiply(this.restQuat[b]);
      const p = PARENT[b];
      if (p) {
        const pq = _q2.copy(this.D[p]).multiply(this.restQuat[p]).invert();
        this.bones[b].quaternion.copy(pq.multiply(mq));
      } else {
        this.bones[b].quaternion.copy(_q2.copy(this.rootParentQuatInv).multiply(mq));
      }
    }
    const off = _v.copy(this.pelvisOffset).applyQuaternion(_q.copy(this.restQuat.root).invert());
    this.bones.pelvis.position.copy(this.restLocalPos.pelvis).add(off);
    this.model.updateMatrixWorld(true);
  }

  /** Anchor at rest (model space) → its matrix in the bone's local space. */
  anchorLocal(b: BoneName, a: Anchor): THREE.Matrix4 {
    const z = _v.copy(a.fwd).normalize();
    const y = _v2.copy(a.up).addScaledVector(z, -a.up.dot(z)).normalize();
    const x = _v3.crossVectors(y, z);
    const am = new THREE.Matrix4().makeBasis(x, y, z).setPosition(a.pos);
    const bm = new THREE.Matrix4().compose(this.restPos[b], this.restQuat[b], new THREE.Vector3(1, 1, 1));
    return bm.invert().multiply(am);
  }

  /** Rest offsets (from the bone head, model space) of every vertex skinned only to `b` (cached). */
  boneVerts(b: BoneName): Float32Array {
    const cached = this.boneVertCache.get(b);
    if (cached) return cached;
    const out: number[] = [];
    const inv = _m.copy(this.model.matrixWorld).invert();
    for (const mesh of this.meshes) {
      const g = mesh.geometry;
      const pos = g.getAttribute('position'), si = g.getAttribute('skinIndex'), sw = g.getAttribute('skinWeight');
      const names = mesh.skeleton.bones.map((bn) => originalName(bn));
      const toModel = _m2.multiplyMatrices(inv, mesh.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        let w = 0;
        for (let k = 0; k < 4; k++) if (names[si.getComponent(i, k)] === b) w += sw.getComponent(i, k);
        if (w < 0.99) continue;
        _v.fromBufferAttribute(pos, i).applyMatrix4(toModel).sub(this.restPos[b]);
        out.push(_v.x, _v.y, _v.z);
      }
    }
    const arr = Float32Array.from(out);
    this.boneVertCache.set(b, arr);
    return arr;
  }

  /**
   * Lowest model y of every vertex skinned to the thigh and shin of one leg only (weights summing to 1 over the two,
   * the blended knee included), by exact linear-blend skinning with the current deltas. The knee floor guard uses it.
   */
  legLowY(s: Side): number {
    const th = sb('thigh', s), sh = sb('shin', s);
    let lv = this.legVertCache[s];
    if (!lv) {
      const ps: number[] = [], wts: number[] = [], wss: number[] = [];
      const inv = _m.copy(this.model.matrixWorld).invert();
      for (const mesh of this.meshes) {
        const g = mesh.geometry;
        const pos = g.getAttribute('position'), si = g.getAttribute('skinIndex'), sw = g.getAttribute('skinWeight');
        const names = mesh.skeleton.bones.map((bn) => originalName(bn));
        const toModel = _m2.multiplyMatrices(inv, mesh.matrixWorld);
        for (let i = 0; i < pos.count; i++) {
          let wt = 0, ws = 0;
          for (let k = 0; k < 4; k++) {
            const n = names[si.getComponent(i, k)], w = sw.getComponent(i, k);
            if (n === th) wt += w; else if (n === sh) ws += w;
          }
          if (wt + ws < 0.99) continue;
          _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
          ps.push(_v.x, _v.y, _v.z); wts.push(wt); wss.push(ws);
        }
      }
      lv = { p: Float32Array.from(ps), wt: Float32Array.from(wts), ws: Float32Array.from(wss) };
      this.legVertCache[s] = lv;
    }
    const jt = this.joint(th).y, js = this.joint(sh).y;
    const rt = this.restPos[th], rs = this.restPos[sh];
    const yRow = (q: THREE.Quaternion): [number, number, number] =>
      [2 * (q.x * q.y + q.w * q.z), 1 - 2 * (q.x * q.x + q.z * q.z), 2 * (q.y * q.z - q.w * q.x)];
    const [a0, a1, a2] = yRow(this.D[th]);
    const [b0, b1, b2] = yRow(this.D[sh]);
    let min = Infinity;
    const P = lv.p;
    for (let i = 0, j = 0; i < P.length; i += 3, j++) {
      const yt = jt + a0 * (P[i] - rt.x) + a1 * (P[i + 1] - rt.y) + a2 * (P[i + 2] - rt.z);
      const ys = js + b0 * (P[i] - rs.x) + b1 * (P[i + 1] - rs.y) + b2 * (P[i + 2] - rs.z);
      const y = lv.wt[j] * yt + lv.ws[j] * ys;
      if (y < min) min = y;
    }
    return min;
  }

  /** Lowest y, relative to the bone head, of the bone's own vertices under rotation q (model space). */
  lowestRel(b: BoneName, q: THREE.Quaternion, origin = this.restPos[b]): number {
    const vs = this.boneVerts(b);
    // y-row of the rotation matrix
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const r0 = 2 * (x * y + w * z), r1 = 1 - 2 * (x * x + z * z), r2 = 2 * (y * z - w * x);
    const ox = origin.x - this.restPos[b].x, oy = origin.y - this.restPos[b].y, oz = origin.z - this.restPos[b].z;
    let min = Infinity;
    for (let i = 0; i < vs.length; i += 3) {
      const yy = r0 * (vs[i] - ox) + r1 * (vs[i + 1] - oy) + r2 * (vs[i + 2] - oz);
      if (yy < min) min = yy;
    }
    return min;
  }

  private buildSole(s: Side): SoleProfile {
    const foot = sb('foot', s), toe = sb('toe', s);
    const ank = this.restPos[foot], ball = this.restPos[toe];
    const zs: number[] = [], ys: number[] = [], wfs: number[] = [], wts: number[] = [];
    const inv = _m.copy(this.model.matrixWorld).invert();
    for (const mesh of this.meshes) {
      const g = mesh.geometry;
      const pos = g.getAttribute('position'), si = g.getAttribute('skinIndex'), sw = g.getAttribute('skinWeight');
      const names = mesh.skeleton.bones.map((bn) => originalName(bn));
      const toModel = _m2.multiplyMatrices(inv, mesh.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        let wf = 0, wt = 0;
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w === 0) continue;
          const n = names[si.getComponent(i, k)];
          if (n === foot) wf += w; else if (n === toe) wt += w;
        }
        if (wf + wt < 0.99) continue;
        _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
        if (_v.y > ank.y) continue; // only the lower half matters for contact
        zs.push(_v.z - ank.z); ys.push(_v.y - ank.y); wfs.push(wf); wts.push(wt);
      }
    }
    if (zs.length < 8) throw new Error(`rig: no shoe vertices for ${foot}`);
    // rear contact point: the vertex lowest when the foot is pitched toe-up
    let hi = 0, best = Infinity;
    const a = -0.3;
    for (let i = 0; i < zs.length; i++) {
      const y = ys[i] * Math.cos(a) - zs[i] * Math.sin(a);
      if (y < best) { best = y; hi = i; }
    }
    return {
      z: Float32Array.from(zs), y: Float32Array.from(ys), wf: Float32Array.from(wfs), wt: Float32Array.from(wts),
      ballZ: ball.z - ank.z, ballY: ball.y - ank.y, heelZ: zs[hi], heelY: ys[hi], ankleY: ank.y,
    };
  }
}

const _tA = new THREE.Vector3(), _tB = new THREE.Vector3(), _tC = new THREE.Vector3(), _tD = new THREE.Vector3();
const _tP = new THREE.Vector3(), _tR0 = new THREE.Vector3(), _tR1 = new THREE.Vector3();

/**
 * Lowest point (relative to the ankle) of the shoe skinned with foot pitch thf (about the ankle, + = toes down)
 * and toe pitch tht (about the ball, relative to the foot). Exact linear-blend skinning in the sagittal plane.
 */
export function soleMinY(p: SoleProfile, thf: number, tht: number): number {
  const cf = Math.cos(thf), sf = Math.sin(thf), ct = Math.cos(tht), st = Math.sin(tht);
  let min = Infinity;
  for (let i = 0; i < p.z.length; i++) {
    const z = p.z[i], y = p.y[i];
    const fy = y * cf - z * sf;
    const rz = z - p.ballZ, ry = y - p.ballY;
    const qz = p.ballZ + rz * ct + ry * st;
    const qy = p.ballY + ry * ct - rz * st;
    const ty = qy * cf - qz * sf;
    const yy = p.wf[i] * fy + p.wt[i] * ty;
    if (yy < min) min = yy;
  }
  return min;
}

// ───────────────────────────── gait cycle ─────────────────────────────

export interface GaitParams {
  duty: number; reachFrac: number; periodMin: number; periodMax: number; lift: number; liftFullSpeed: number;
  bob: number; bobSign: number; lean: number; pelvisYaw: number; pelvisRoll: number; sway: number; armSwing: number;
  heelStrike: number; toeOff: number; toeOut: number; stanceHalfWidth: number; kneePole: number;
}

/** Shape of the foot roll and swing (anim.json gaitShape): fractions of stance / swing, exponents. */
export interface GaitShape {
  heelStrikeDur: number; toeOffDur: number; swingLiftPow: number; swingRollStart: number; swingRollEnd: number;
  swingToeFlatEnd: number; footstepMinActivity: number;
}

/** Floor guarantees of the cycle (anim.json <character>.limits). */
export interface GaitLimits { strideMaxFrac: number; periodHardMin: number; turnStanceYawDeg: number }

export interface GaitStepOpts {
  /** scales the reach (crouch) */
  reachScale: number;
  /** 0..1: how much the reach limit may override periodMin, down to periodFloor (deep crouch) */
  strict01: number;
  periodFloor: number;
  /** body yaw rate (rad/s): a stance covers at most turnStanceYawDeg of rotation */
  turnRate: number;
}

export function blendParams(cur: GaitParams, target: GaitParams, t: number): void {
  for (const k of Object.keys(target) as (keyof GaitParams)[]) cur[k] = cur[k] + (target[k] - cur[k]) * t;
}

export interface FootPlan {
  /** contact anchor offset from the neutral foot spot along the move direction (m) */
  along: number;
  lift: number;
  thf: number;
  tht: number;
  stance: boolean;
  /** progress 0..1 within the current stance or swing */
  u: number;
}

/**
 * Phase-driven stepping. Planted foot moves backward in model space at exactly the body speed (so it is still in
 * the world); swing uses a cubic Hermite with the same end velocities (no slide at toe-off or touchdown).
 */
const _fpPure: FootPlan = { along: 0, lift: 0, thf: 0, tht: 0, stance: true, u: 0 };

export class GaitCycle {
  phase = 0;
  period = 1;
  stride = 0;   // contact travel per stance (m)
  activity = 0; // 0 standing .. 1 full gait (scales lift, roll, bob, swing)
  steps = 0;    // footfalls so far
  private lastStance: Record<Side, boolean> = { L: true, R: true };
  onStep: ((side: Side) => void) | null = null;
  private readonly shape: GaitShape;

  constructor(shape: GaitShape) { this.shape = shape; }

  /**
   * Period and stride for this frame. The preferred period keeps the planted foot within reachFrac x leg length,
   * clamped to [periodMin, periodMax] (strict01 lets the reach override periodMin down to periodFloor: in a deep
   * crouch a long stride puts the trailing knee on the floor). Two hard limits follow, whatever the pose asks for:
   * while turning a stance covers at most turnStanceYawDeg of rotation, and the stride never exceeds
   * strideMaxFrac x leg length x reachScale (cadence gives way down to periodHardMin; beyond that the planted feet
   * slide instead of the pelvis sinking through the floor).
   */
  update(dt: number, speed: number, g: GaitParams, legLength: number, lim: GaitLimits, o: GaitStepOpts): void {
    const reach = g.reachFrac * legLength * o.reachScale;
    const s = Math.max(0, speed);
    const tmin = g.periodMin + (Math.min(o.periodFloor, g.periodMin) - g.periodMin) * o.strict01;
    let period = s > 1e-3 ? clamp((2 * reach) / (s * g.duty), tmin, g.periodMax) : g.periodMax;
    const tr = Math.abs(o.turnRate);
    if (tr > 1e-3) period = Math.min(period, (lim.turnStanceYawDeg * DEG) / (tr * g.duty));
    const strideMax = lim.strideMaxFrac * legLength * o.reachScale;
    if (s * g.duty * period > strideMax) period = strideMax / (s * g.duty);
    period = Math.max(period, lim.periodHardMin);
    this.period = period;
    this.stride = Math.min(s * g.duty * period, strideMax);
    this.activity = clamp(s / Math.max(1e-3, g.liftFullSpeed), 0, 1);
    this.phase = (this.phase + dt / this.period) % 1;
  }

  /** Pure: where a foot is in its cycle this frame. */
  evaluate(side: Side, g: GaitParams, out: FootPlan): FootPlan {
    const off = side === 'L' ? 0 : 0.5;
    const psi = (this.phase + off) % 1;
    const S = this.stride, d = g.duty, k = this.activity, sh = this.shape;
    const hs = g.heelStrike * DEG * k, to = g.toeOff * DEG * k;
    if (psi < d) {
      const u = psi / d;
      out.stance = true;
      out.u = u;
      out.along = S * (0.5 - u);
      out.lift = 0;
      const hsDur = sh.heelStrikeDur, toDur = sh.toeOffDur;
      if (u < hsDur) out.thf = -hs * (1 - u / hsDur) ** 2;
      else if (u > 1 - toDur) out.thf = to * ((u - (1 - toDur)) / toDur) ** 2;
      else out.thf = 0;
      out.tht = -Math.max(0, out.thf);
    } else {
      const u = (psi - d) / (1 - d);
      out.stance = false;
      out.u = u;
      const m = -(1 - d) / d;   // end tangents = stance velocity (in units of S per swing)
      const u2 = u * u, u3 = u2 * u;
      const h = (-2 * u3 + 3 * u2) + m * (2 * u3 - 3 * u2 + u);
      out.along = S * (-0.5 + h);
      out.lift = g.lift * k * Math.sin(Math.PI * Math.pow(u, sh.swingLiftPow));
      const s = smoothstep(sh.swingRollStart, sh.swingRollEnd, u);
      out.thf = to * (1 - s) - hs * s;
      out.tht = -to * (1 - smoothstep(0, sh.swingToeFlatEnd, u));
    }
    return out;
  }

  /** -1..1: how far forward a foot is (contact travel units); pure */
  forwardness(side: Side, g: GaitParams): number {
    const p = this.evaluate(side, g, _fpPure);
    return this.stride > 1e-4 ? clamp(p.along / (this.stride * 0.5), -1.2, 1.2) : 0;
  }

  /** evaluate + footfall detection (call once per side per frame) */
  plan(side: Side, g: GaitParams, out: FootPlan): FootPlan {
    this.evaluate(side, g, out);
    if (out.stance && !this.lastStance[side] && this.activity > this.shape.footstepMinActivity) {
      this.steps++;
      this.onStep?.(side);
    }
    this.lastStance[side] = out.stance;
    return out;
  }
}

// ───────────────────────────── CPU skinning: the floor check ─────────────────────────────

interface SampledMesh { mesh: THREE.Mesh; skinned: boolean; pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute }

/** Lowest world-space VERTEX of every visible mesh under `root` (skinned on the CPU from the bone matrices). */
export class SkinSampler {
  private items: SampledMesh[] = [];
  private rows = new Float32Array(0);
  constructor(root: THREE.Object3D) {
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      this.items.push({ mesh: m, skinned: (m as THREE.SkinnedMesh).isSkinnedMesh === true, pos: m.geometry.getAttribute('position') });
    });
  }

  private static visible(o: THREE.Object3D): boolean {
    for (let c: THREE.Object3D | null = o; c; c = c.parent) if (!c.visible) return false;
    return true;
  }

  /** world Y of the lowest vertex (Infinity when nothing is visible); `where` receives the mesh name + index */
  lowestY(where?: { mesh: string; index: number }): number {
    let min = Infinity;
    for (const it of this.items) {
      if (!SkinSampler.visible(it.mesh)) continue;
      const pos = it.pos;
      if (!it.skinned) {
        const e = it.mesh.matrixWorld.elements;
        for (let i = 0; i < pos.count; i++) {
          const y = e[1] * pos.getX(i) + e[5] * pos.getY(i) + e[9] * pos.getZ(i) + e[13];
          if (y < min) { min = y; if (where) { where.mesh = it.mesh.name; where.index = i; } }
        }
        continue;
      }
      const sm = it.mesh as THREE.SkinnedMesh;
      const bones = sm.skeleton.bones, inv = sm.skeleton.boneInverses;
      if (this.rows.length < bones.length * 4) this.rows = new Float32Array(bones.length * 4);
      const pre = _m.multiplyMatrices(sm.matrixWorld, sm.bindMatrixInverse);
      for (let b = 0; b < bones.length; b++) {
        const full = _m2.multiplyMatrices(pre, bones[b].matrixWorld).multiply(inv[b]).multiply(sm.bindMatrix);
        const e = full.elements;
        this.rows[b * 4] = e[1]; this.rows[b * 4 + 1] = e[5]; this.rows[b * 4 + 2] = e[9]; this.rows[b * 4 + 3] = e[13];
      }
      const si = sm.geometry.getAttribute('skinIndex'), sw = sm.geometry.getAttribute('skinWeight');
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), yv = pos.getY(i), z = pos.getZ(i);
        let y = 0;
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w === 0) continue;
          const r = si.getComponent(i, k) * 4;
          y += w * (this.rows[r] * x + this.rows[r + 1] * yv + this.rows[r + 2] * z + this.rows[r + 3]);
        }
        if (y < min) { min = y; if (where) { where.mesh = sm.name; where.index = i; } }
      }
    }
    return min;
  }
}

// ───────────────────────────── shared body posing ─────────────────────────────

const _fp: FootPlan = { along: 0, lift: 0, thf: 0, tht: 0, stance: true, u: 0 };
const _tgt = new THREE.Vector3();
const _pole = new THREE.Vector3();
const _poleRestLeg = new THREE.Vector3(0, 0, 1);
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

/**
 * One foot this frame (model space). base = the contact reference on the floor (neutral spot + travel along the move
 * direction), shift = how far the ankle sits ahead of it along the foot because of the heel/ball roll, soleY = ankle
 * height that puts the lowest shoe vertex on the floor for this roll, lift = swing height. ankle = composeAnkle().
 */
export interface LegState {
  ankle: THREE.Vector3; thf: number; tht: number; yaw: number; stance: boolean;
  baseX: number; baseZ: number; shift: number; soleY: number; lift: number; u: number;
}

export function newLegState(): LegState {
  return { ankle: new THREE.Vector3(), thf: 0, tht: 0, yaw: 0, stance: true, baseX: 0, baseZ: 0, shift: 0, soleY: 0, lift: 0, u: 0 };
}

/** ankle target from base + roll shift along the foot's yaw + sole height + lift */
export function composeAnkle(L: LegState): void {
  L.ankle.set(L.baseX + Math.sin(L.yaw) * L.shift, L.soleY + L.lift, L.baseZ + Math.cos(L.yaw) * L.shift);
}

/**
 * Plans both feet for this frame in model space: ankle targets (sole contact from the shoe vertices), foot pitch,
 * toe pitch. `move` = unit move direction in model space (xz), `crouchWidth` widens the stance.
 */
export function planFeet(rig: Rig, gait: GaitCycle, g: GaitParams, move: THREE.Vector3, halfWidth: number,
  out: Record<Side, LegState>): void {
  const fwdSign = move.z >= 0 ? 1 : -1;
  for (const s of SIDES) {
    const p = gait.plan(s, g, _fp);
    const sole = rig.sole[s];
    // walking backwards: land on the toes, push off the heel (roll mirrored)
    const thf = p.thf * fwdSign;
    const tht = fwdSign > 0 ? p.tht : -Math.max(0, thf);
    const neutralX = sideSign(s) * halfWidth;
    const neutralZ = rig.restPos[sb('foot', s)].z;
    const st = out[s];
    // pivot shift: rolling on the heel (thf < 0) or on the ball with flat toes (thf > 0) keeps that point still
    let pz: number, py: number;
    if (thf < 0) { pz = sole.heelZ; py = sole.heelY; } else { pz = sole.ballZ; py = sole.ballY; }
    const c = Math.cos(thf), sn = Math.sin(thf);
    // ankle = pivot + R(thf)·(ankle - pivot), ankle at origin: R·(-p) = (-pz c - py s, -py c + pz s)
    const shiftZ = pz + (-pz * c - py * sn);
    st.yaw = g.toeOut * DEG * sideSign(s) * 0.5;
    st.baseX = neutralX + move.x * p.along;
    st.baseZ = neutralZ + move.z * p.along;
    st.shift = shiftZ;
    st.soleY = -soleMinY(sole, thf, tht);
    st.lift = p.lift;
    st.u = p.u;
    st.thf = thf; st.tht = tht; st.stance = p.stance;
    composeAnkle(st);
  }
}

/**
 * Lower the pelvis until every ankle target is within reach (legs never over-extend; feet never float), but by at
 * most maxDrop: a pelvis sinking without limit takes the knees and hands through the floor. Returns the drop the
 * feet asked for (need) and the one applied (drop); reachGuard() handles what is left.
 */
export function clampPelvisForReach(rig: Rig, legs: Record<Side, LegState>, maxReach: number, maxDrop = Infinity): { need: number; drop: number } {
  let drop = 0;
  for (const s of SIDES) {
    const hip = rig.joint(sb('thigh', s));
    const rA = rig.restPos[sb('thigh', s)], rB = rig.restPos[sb('shin', s)], rC = rig.restPos[sb('foot', s)];
    const L = (rB.distanceTo(rA) + rC.distanceTo(rB)) * maxReach;
    const dx = hip.x - legs[s].ankle.x, dz = hip.z - legs[s].ankle.z;
    const h2 = dx * dx + dz * dz;
    const v = Math.sqrt(Math.max(0, L * L - h2));
    const v0 = hip.y - legs[s].ankle.y;
    if (v0 > v) drop = Math.max(drop, v0 - v);
  }
  const applied = Math.min(drop, maxDrop);
  rig.pelvisOffset.y -= applied;
  return { need: drop, drop: applied };
}

/**
 * After the (bounded) pelvis drop: an ankle target still out of reach is pulled toward the hip along the floor, so
 * the foot stays on the floor and slides instead of hanging in the air. Returns the largest pull (m) and the largest
 * height the leg cannot reach even straight down (float, m; 0 unless maxDrop is too small for the pose).
 */
export function reachGuard(rig: Rig, legs: Record<Side, LegState>, maxReach: number): { pull: number; float: number } {
  let pull = 0, float = 0;
  for (const s of SIDES) {
    const hip = rig.joint(sb('thigh', s));
    const rA = rig.restPos[sb('thigh', s)], rB = rig.restPos[sb('shin', s)], rC = rig.restPos[sb('foot', s)];
    const L = (rB.distanceTo(rA) + rC.distanceTo(rB)) * maxReach;
    const a = legs[s].ankle;
    const dx = a.x - hip.x, dz = a.z - hip.z, dy = hip.y - a.y;
    const h = Math.hypot(dx, dz);
    if (dy >= L) { float = Math.max(float, dy - L); continue; }
    const hmax = Math.sqrt(L * L - dy * dy);
    if (h <= hmax + 1e-6) continue;
    const k = hmax / h;
    const px = dx * (1 - k), pz = dz * (1 - k);
    a.x -= px; a.z -= pz;
    legs[s].baseX -= px; legs[s].baseZ -= pz;
    pull = Math.max(pull, h - hmax);
  }
  return { pull, float };
}

/** Leg IK to the planned ankles + absolute foot/toe orientation. `kneeOut` pushes the knees outward. */
export function solveLegs(rig: Rig, legs: Record<Side, LegState>, kneeOut: number, maxReach: number, baseYaw = 0): void {
  for (const s of SIDES) {
    const L = legs[s];
    _pole.set(sideSign(s) * kneeOut, 0, 1).applyAxisAngle(AY, baseYaw + L.yaw);
    rig.solveLimb(sb('thigh', s), sb('shin', s), sb('foot', s), L.ankle, _pole, _poleRestLeg, maxReach);
    qY(baseYaw + L.yaw, _qa).multiply(qX(L.thf, _qb));
    rig.D[sb('foot', s)].copy(_qa);
    rig.D[sb('toe', s)].copy(_qa).multiply(qX(L.tht, _qb));
  }
}

/** lowest point (model y) of the thigh/shin vertices of one leg (knee blend included), in the current pose */
export function kneeLowY(rig: Rig, s: Side): number { return rig.legLowY(s); }

const _axis = new THREE.Vector3();
/**
 * Knee floor guard (after solveLegs): a knee whose thigh/shin vertices would go below `clearance` (deep crouch,
 * long trailing stride) is splayed outward about the hip-ankle axis in `steps` increments up to maxSplay (rad); the
 * ankle and the foot orientation stay. Returns the largest splay used (rad).
 */
export function kneeGuard(rig: Rig, legs: Record<Side, LegState>, kneeOut: number, maxReach: number, clearance: number,
  maxSplay: number, steps: number, baseYaw = 0): number {
  let used = 0;
  for (const s of SIDES) {
    if (kneeLowY(rig, s) >= clearance) continue;
    const L = legs[s];
    const hip = rig.joint(sb('thigh', s));
    _axis.copy(L.ankle).sub(hip);
    if (_axis.lengthSq() < 1e-10) continue;
    _axis.normalize();
    for (let i = 1; i <= steps; i++) {
      const a = (maxSplay * i) / steps;
      // the leg axis points down: rotating by -side*a about it turns a forward pole toward the outside
      _pole.set(sideSign(s) * kneeOut, 0, 1).applyAxisAngle(AY, baseYaw + L.yaw).applyAxisAngle(_axis, -sideSign(s) * a);
      rig.solveLimb(sb('thigh', s), sb('shin', s), sb('foot', s), L.ankle, _pole, _poleRestLeg, maxReach);
      used = Math.max(used, a);
      if (kneeLowY(rig, s) >= clearance) break;
    }
  }
  return used;
}

/** Arm IK so that the hand's held-item anchor lands at `pos` facing `fwd` (up ≈ `up`). */
export function solveArmToAnchor(rig: Rig, s: Side, anchorRest: Anchor, pos: THREE.Vector3, fwd: THREE.Vector3,
  up: THREE.Vector3, pole: THREE.Vector3, maxReach = 0.995): number {
  const hand = sb('hand', s);
  alignQuat(anchorRest.fwd, anchorRest.up, fwd, up, rig.D[hand]);
  // wrist = anchor - D_hand·(anchorRest - wristRest)
  _tgt.copy(anchorRest.pos).sub(rig.restPos[hand]).applyQuaternion(rig.D[hand]);
  _tgt.subVectors(pos, _tgt);
  return rig.solveLimb(sb('upperarm', s), sb('forearm', s), hand, _tgt, pole, _poleRestArm, maxReach);
}
const _poleRestArm = new THREE.Vector3(0, 0, -1);

/** Arm IK to a wrist position; the hand keeps the forearm's orientation (relaxed). */
export function solveArmToWrist(rig: Rig, s: Side, wrist: THREE.Vector3, pole: THREE.Vector3, maxReach = 0.995): number {
  const r = rig.solveLimb(sb('upperarm', s), sb('forearm', s), sb('hand', s), wrist, pole, _poleRestArm, maxReach);
  rig.D[sb('hand', s)].copy(rig.D[sb('forearm', s)]);
  return r;
}

export function vec(a: readonly number[], out = new THREE.Vector3()): THREE.Vector3 { return out.set(a[0], a[1], a[2]); }
