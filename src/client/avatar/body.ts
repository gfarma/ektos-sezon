// Shared avatar body: one cloned character, its Rig, gait cycle, velocity tracking and the CPU floor sampler.
// HumanoidView and MonsterView own one each and decide the style (which gait params, arms, head).
//
// Legs, per frame: the gait cycle plans both feet in model space; planted feet are then anchored in the WORLD (a
// stance foot does not move when the body turns or the path curves; the error is stepped out during the next swing);
// the pelvis drops (bounded) until both are reachable; an unreachable foot is pulled in along the floor; leg IK; a
// knee that would touch the floor is splayed outward. Root displacements faster than any legal speed are teleports.
import * as THREE from 'three';
import ANIM from './anim.json';
import RIG from './rig.json';
import { cloneCharacter, type CharacterNode } from './assets';
import {
  blendParams, clampPelvisForReach, composeAnkle, DEG, GaitCycle, kneeGuard, kneeLowY, newLegState, planFeet, reachGuard, Rig,
  SIDES, SkinSampler, smoothstep, solveLegs, vec,
  type Anchor, type GaitLimits, type GaitParams, type GaitShape, type LegState, type Side,
} from './procedural';

export type RigKey = 'survivor' | 'clerk' | 'lady' | 'mannequin';

export interface LocomotionOpts {
  halfWidth: number;
  reachScale: number;
  kneeOut: number;
  maxReach: number;
}

/** anim.json <character>.limits */
export interface BodyLimits extends GaitLimits {
  teleportMargin: number; teleportYawRate: number; maxReachDrop: number; anchorMaxErr: number; anchorMaxYawDeg: number;
  turnStepLift: number; turnStepErr: number[]; turnStepYawDeg: number[];
  floorClearance: number; kneeSplayClearance: number; kneeSplayMaxDeg: number; kneeSplaySteps: number; kneeRaiseIters: number; kneeRaiseGain: number;
  kneeRaiseMax: number; boundsRadius: number;
}

/** per-frame numbers of the legs pass (tests and debug overlays read them) */
export interface LegDiag { need: number; drop: number; pull: number; float: number; splay: number; raise: number; anchorSlide: number }

interface FootAnchor {
  planted: boolean;
  wx: number; wz: number; wyaw: number;   // world contact reference and foot yaw while planted
  ex: number; ez: number; eyaw: number;   // model-space error vs the plan (last stance frame / at lift-off)
  need: number;                           // 0..1 turn-step lift for the current swing
}

const SM = ANIM.smoothing;
const SHAPE: GaitShape = ANIM.gaitShape;
const _vw = new THREE.Vector3(), _target = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4(), _c = new THREE.Vector3();

function wrapAngle(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

export class AvatarBody {
  readonly root = new THREE.Group();
  readonly model: THREE.Object3D;
  readonly rig: Rig;
  readonly gait = new GaitCycle(SHAPE);
  sampler: SkinSampler;
  readonly anchors: Record<Side, Anchor>;
  readonly eyeRest: THREE.Vector3;
  readonly params: GaitParams;
  readonly limits: BodyLimits;
  readonly legs: Record<Side, LegState> = { L: newLegState(), R: newLegState() };
  /** smoothed ground velocity in world space, and the same in model space (m/s) with its horizontal magnitude */
  readonly velWorld = new THREE.Vector3();
  readonly velModel = new THREE.Vector3();
  readonly moveDir = new THREE.Vector3(0, 0, 1);
  speed = 0;
  yaw = 0;
  /** smoothed body yaw rate (rad/s), drives the turning cadence */
  yawRate = 0;
  time = 0;
  /** root displacement this frame was faster than teleportSpeed (the feet re-planted, no stride) */
  teleported = false;
  readonly maxLegalSpeed: number;
  /** root speed above which a displacement is a teleport (teleportMargin x the fastest legal speed) */
  get teleportSpeed(): number { return this.maxLegalSpeed * this.limits.teleportMargin; }
  /** model scale (monsters of another height on the same body); world = model x scale */
  scale = 1;
  readonly diag: LegDiag = { need: 0, drop: 0, pull: 0, float: 0, splay: 0, raise: 0, anchorSlide: 0 };
  /** one Skeleton shared by every skinned primitive of this instance (one bone texture, disposed in dispose()) */
  readonly skeleton: THREE.Skeleton | null;
  private lastPos: THREE.Vector3 | null = null;
  private lastYaw: number | null = null;
  private movedEver = false;
  private replant = true;
  private readonly feet: Record<Side, FootAnchor> = {
    L: { planted: false, wx: 0, wz: 0, wyaw: 0, ex: 0, ez: 0, eyaw: 0, need: 0 },
    R: { planted: false, wx: 0, wz: 0, wyaw: 0, ex: 0, ez: 0, eyaw: 0, need: 0 },
  };

  /** maxLegalSpeed: the fastest the owner can really move (m/s); faster root motion is a teleport */
  constructor(node: CharacterNode, key: RigKey, initialGait: GaitParams, limits: BodyLimits, maxLegalSpeed: number) {
    const r = RIG[key];
    this.model = cloneCharacter(node);
    this.root.name = `${node}_view`;
    this.root.add(this.model);
    this.root.updateMatrixWorld(true);
    this.rig = new Rig(this.model, r.headLength);
    this.limits = { ...limits }; // per instance: a test may switch one view's guards off
    this.maxLegalSpeed = maxLegalSpeed;
    this.skeleton = this.shareSkeleton();
    this.fixBounds();
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; }
    });
    this.sampler = new SkinSampler(this.root);
    this.resample();
    this.eyeRest = vec(r.eye);
    this.anchors = {
      L: { pos: vec(r.grip.L.pos), fwd: vec(r.grip.L.fwd), up: vec(r.grip.L.up) },
      R: { pos: vec(r.grip.R.pos), fwd: vec(r.grip.R.fwd), up: vec(r.grip.R.up) },
    };
    this.params = { ...initialGait };
  }

  /** SkeletonUtils.clone gives every primitive its own Skeleton (one bone texture each); bind them all to one. */
  private shareSkeleton(): THREE.Skeleton | null {
    let shared: THREE.Skeleton | null = null;
    for (const m of this.rig.meshes) {
      if (!shared) { shared = m.skeleton; continue; }
      const a = m.skeleton, b = shared;
      let same = a.bones.length === b.bones.length;
      for (let i = 0; same && i < a.bones.length; i++) {
        same = a.bones[i] === b.bones[i];
        const ea = a.boneInverses[i].elements, eb = b.boneInverses[i].elements;
        for (let k = 0; same && k < 16; k++) same = Math.abs(ea[k] - eb[k]) < 1e-6;
      }
      if (same) m.skeleton = shared;
    }
    return shared;
  }

  /**
   * Skinned bounding spheres are computed once by three (first frustum test) and never again, so a pose far from
   * that one (lying down, bent over) gets culled while in view. Every skinned mesh gets one fixed sphere around the
   * whole body instead: centre at half height above the root, radius boundsRadius x height (checked in the tests
   * against every skinned vertex of every pose).
   */
  private fixBounds(): void {
    const h = this.rig.height;
    const inv = _m.copy(this.model.matrixWorld).invert();
    for (const m of this.rig.meshes) {
      const toModel = new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld);
      const local = _c.set(0, h / 2, 0).applyMatrix4(toModel.invert());
      m.boundingSphere = new THREE.Sphere(local.clone(), h * this.limits.boundsRadius);
    }
  }

  /** yaw: radians, 0 = facing −Z (Intent/MonsterSnap convention); the model faces +Z, hence + PI */
  setYaw(yaw: number): void {
    this.yaw = yaw;
    this.root.rotation.set(0, yaw + Math.PI, 0);
  }

  /** The feet re-plant where the gait puts them on the next legs pass (pose discontinuity: revive, unhide). */
  resetFeet(): void { this.replant = true; }

  /**
   * Ground velocity from how the root actually moved (the client positions root), so strides match the real
   * displacement in any direction. Until the root has ever moved, `fallbackSpeed` is used along the facing. Filtered
   * in WORLD space (a body turning over a straight path keeps a steady velocity), then expressed in model space.
   */
  trackVelocity(dt: number, fallbackSpeed: number): void {
    if (dt <= 0) return;
    const p = this.root.position;
    const vw = _vw.set(0, 0, 0);
    this.teleported = false;
    if (this.lastPos) {
      vw.subVectors(p, this.lastPos).divideScalar(dt);
      vw.y = 0;
      if (vw.lengthSq() > 1e-8) this.movedEver = true;
      if (vw.length() > this.teleportSpeed) {
        // faster than anything legal (hide exit, correction, respawn): move rigidly, keep the velocity, re-plant
        this.teleported = true;
        this.replant = true;
        vw.copy(this.velWorld);
      }
      this.lastPos.copy(p);
    } else {
      this.lastPos = p.clone();
    }
    const rot = this.yaw + Math.PI;
    if (this.movedEver) _target.copy(vw);
    else _target.set(0, 0, Math.max(0, fallbackSpeed)).applyAxisAngle(_up, rot);
    const k = 1 - Math.exp(-dt / SM.velTau);
    this.velWorld.lerp(_target, k);
    this.velModel.copy(this.velWorld).applyAxisAngle(_up, -rot).divideScalar(this.scale);
    // speed and direction come from ONE smoothed vector, so the stride vector (speed x dir) stays continuous even
    // when the direction reverses (two separate filters made planted feet jump 0.6 m in one frame)
    const sp = Math.hypot(this.velModel.x, this.velModel.z);
    this.speed = sp;
    if (sp > 0.02) this.moveDir.set(this.velModel.x / sp, 0, this.velModel.z / sp);
    // first real frame, or a yaw jump faster than any turn (snapshot snap, respawn): re-plant instead of pivoting
    if (this.lastYaw === null) this.replant = true;
    let rate = this.lastYaw === null ? 0 : wrapAngle(this.yaw - this.lastYaw) / dt;
    if (Math.abs(rate) > this.limits.teleportYawRate) { this.replant = true; rate = this.yawRate; }
    this.lastYaw = this.yaw;
    this.yawRate += (rate - this.yawRate) * (1 - Math.exp(-dt / SM.yawRateTau));
  }

  /** Blend gait params toward the target style, step the cycle. */
  stepGait(dt: number, target: GaitParams, reachScale: number, strict01 = 0, periodFloor = 0.3): void {
    blendParams(this.params, target, 1 - Math.exp(-SM.paramRate * dt));
    this.gait.update(dt, this.speed, this.params, this.rig.legLength, this.limits,
      { reachScale, strict01, periodFloor, turnRate: this.yawRate });
  }

  /** Feet: plan, anchor in the world, bounded pelvis drop, reach guard, leg IK, knee guard. Pelvis rotation must be set. */
  legsPass(o: LocomotionOpts): void {
    planFeet(this.rig, this.gait, this.params, this.moveDir, o.halfWidth, this.legs);
    this.diag.anchorSlide = this.anchorFeet();
    this.solveLegsGuarded(o);
  }

  /**
   * The legs pass after the ankle targets are set (by the gait plan or authored, e.g. a statue pose in `legs`):
   * bounded pelvis drop, reach guard, leg IK, knee splay, pelvis raise. Same floor guarantees either way.
   */
  solveLegsGuarded(o: LocomotionOpts): void {
    const lim = this.limits;
    const r = clampPelvisForReach(this.rig, this.legs, o.maxReach, lim.maxReachDrop);
    const g = reachGuard(this.rig, this.legs, o.maxReach);
    if (g.pull > 0) this.reanchor();
    solveLegs(this.rig, this.legs, o.kneeOut, o.maxReach);
    // knees splay outward to keep kneeSplayClearance (a squat-walk, not a kneel); the pelvis rises only for the floor
    let splay = kneeGuard(this.rig, this.legs, o.kneeOut, o.maxReach, lim.kneeSplayClearance, lim.kneeSplayMaxDeg * DEG, lim.kneeSplaySteps);
    // last resort (a crouch far faster than crouching allows): raise the pelvis until the knees clear the floor
    let raise = 0;
    for (let it = 0; it < lim.kneeRaiseIters; it++) {
      const low = Math.min(kneeLowY(this.rig, 'L'), kneeLowY(this.rig, 'R'));
      if (low >= lim.floorClearance || raise >= lim.kneeRaiseMax) break;
      const dy = Math.min(lim.kneeRaiseMax - raise, (lim.floorClearance - low) * lim.kneeRaiseGain);
      this.rig.pelvisOffset.y += dy;
      raise += dy;
      const g2 = reachGuard(this.rig, this.legs, o.maxReach);
      if (g2.pull > 0) { this.reanchor(); g.pull = Math.max(g.pull, g2.pull); }
      solveLegs(this.rig, this.legs, o.kneeOut, o.maxReach);
      splay = Math.max(splay, kneeGuard(this.rig, this.legs, o.kneeOut, o.maxReach, lim.kneeSplayClearance, lim.kneeSplayMaxDeg * DEG, lim.kneeSplaySteps));
    }
    this.diag.need = r.need; this.diag.drop = r.drop; this.diag.pull = g.pull; this.diag.float = g.float; this.diag.splay = splay;
    this.diag.raise = raise;
  }

  /**
   * World anchoring of the planted feet. A stance foot keeps the world spot (and yaw) it touched down at, within
   * anchorMaxErr / anchorMaxYawDeg of the plan (beyond: it slides with the plan). At lift-off the remaining error is
   * carried into the swing and decays to the planned landing; a large error lifts the foot (turn step).
   * Returns the anchor slide this frame (m, largest of both feet).
   */
  private anchorFeet(): number {
    const lim = this.limits;
    const rot = this.yaw + Math.PI, c = Math.cos(rot), s = Math.sin(rot), k = this.scale;
    const px = this.root.position.x, pz = this.root.position.z;
    const maxYaw = lim.anchorMaxYawDeg * DEG;
    let slide = 0;
    for (const side of SIDES) {
      const L = this.legs[side], A = this.feet[side];
      if (this.replant) { A.planted = false; A.ex = A.ez = A.eyaw = 0; A.need = 0; }
      if (L.stance) {
        if (!A.planted) {
          A.planted = true;
          A.ex = A.ez = A.eyaw = 0;
          this.toWorld(L, A, c, s, k, px, pz, rot);
          continue;
        }
        // where the world anchor is in model space now
        const dx = (A.wx - px) / k, dz = (A.wz - pz) / k;
        let ex = c * dx - s * dz - L.baseX, ez = s * dx + c * dz - L.baseZ;
        let eyaw = wrapAngle(A.wyaw - rot - L.yaw);
        // round-off of the world/model round trip: a body standing still must stay bit-identical ('still' pose)
        if (Math.abs(ex) < 1e-6 && Math.abs(ez) < 1e-6) { ex = 0; ez = 0; }
        if (Math.abs(eyaw) < 1e-6) eyaw = 0;
        const e = Math.hypot(ex, ez);
        let moved = 0;
        if (e > lim.anchorMaxErr) { const f = lim.anchorMaxErr / e; moved = e - lim.anchorMaxErr; ex *= f; ez *= f; }
        if (Math.abs(eyaw) > maxYaw) eyaw = Math.sign(eyaw) * maxYaw;
        L.baseX += ex; L.baseZ += ez; L.yaw += eyaw;
        A.ex = ex; A.ez = ez; A.eyaw = eyaw;
        if (moved > 0 || Math.abs(wrapAngle(A.wyaw - rot - L.yaw)) > 1e-9) this.toWorld(L, A, c, s, k, px, pz, rot);
        slide = Math.max(slide, moved);
      } else {
        if (A.planted) {
          A.planted = false;
          const e = Math.hypot(A.ex, A.ez);
          A.need = Math.max(smoothstep(lim.turnStepErr[0], lim.turnStepErr[1], e),
            smoothstep(lim.turnStepYawDeg[0] * DEG, lim.turnStepYawDeg[1] * DEG, Math.abs(A.eyaw)));
        }
        const f = 1 - smoothstep(0, 1, L.u);
        L.baseX += A.ex * f; L.baseZ += A.ez * f; L.yaw += A.eyaw * f;
        L.lift = Math.max(L.lift, lim.turnStepLift * A.need * Math.sin(Math.PI * L.u));
      }
      composeAnkle(L);
    }
    this.replant = false;
    return slide;
  }

  private toWorld(L: LegState, A: FootAnchor, c: number, s: number, k: number, px: number, pz: number, rot: number): void {
    A.wx = px + (c * L.baseX + s * L.baseZ) * k;
    A.wz = pz + (-s * L.baseX + c * L.baseZ) * k;
    A.wyaw = rot + L.yaw;
  }

  /** after reachGuard moved some targets: planted feet slide to where they now are */
  private reanchor(): void {
    const rot = this.yaw + Math.PI, c = Math.cos(rot), s = Math.sin(rot);
    for (const side of SIDES) {
      const A = this.feet[side];
      if (A.planted) this.toWorld(this.legs[side], A, c, s, this.scale, this.root.position.x, this.root.position.z, rot);
    }
  }

  eye(out: THREE.Vector3): THREE.Vector3 { return this.rig.pointOn('head', this.eyeRest, out); }

  /**
   * How far below the wrist each hand reaches (its own vertices and anything held in it), measured once from the
   * geometry at rest. Hand targets are kept at least floorClearance + this above the floor.
   */
  readonly handReach: Record<Side, number> = { L: 0, R: 0 };

  /** rebuild the floor sampler and the hand reach (after attaching held items, so they are checked too) */
  resample(): void {
    this.sampler = new SkinSampler(this.root);
    this.root.updateMatrixWorld(true);
    const inv = new THREE.Matrix4().copy(this.model.matrixWorld).invert();
    for (const side of SIDES) {
      const hb = side === 'L' ? 'hand_L' : 'hand_R';
      const wrist = this.rig.restPos[hb];
      let r = 0;
      const vs = this.rig.boneVerts(hb);
      for (let i = 0; i < vs.length; i += 3) r = Math.max(r, Math.hypot(vs[i], vs[i + 1], vs[i + 2]));
      this.rig.bone(hb).traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || (m as THREE.SkinnedMesh).isSkinnedMesh) return;
        const pos = m.geometry.getAttribute('position');
        const toModel = new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld);
        for (let i = 0; i < pos.count; i++) r = Math.max(r, _c.fromBufferAttribute(pos, i).applyMatrix4(toModel).distanceTo(wrist));
      });
      this.handReach[side] = r;
    }
  }

  /** keep a wrist (or grip) target high enough that the hand and its item stay above the floor */
  guardHand(side: Side, target: THREE.Vector3, extra = 0): void {
    const min = this.limits.floorClearance + this.handReach[side] + extra;
    if (target.y < min) target.y = min;
  }

  commit(): void {
    this.rig.apply();
    this.root.updateMatrixWorld(true);
  }

  lowestY(): number {
    this.root.updateMatrixWorld(true);
    return this.sampler.lowestY();
  }

  /** model-space y of the lowest vertex for the pose currently in the bones (calibration of lying poses) */
  lowestModelY(): number {
    this.root.updateMatrixWorld(true);
    return (this.sampler.lowestY() - this.root.position.y) / this.scale;
  }

  /** Detach and free per-instance GPU data (the shared skeleton's bone texture, owned placeholder meshes). */
  dispose(): void {
    this.root.removeFromParent();
    this.skeleton?.dispose();
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !(m.userData as { owned?: boolean }).owned) return;
      m.geometry.dispose();
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat.dispose();
    });
  }

  static readonly sides = SIDES;
}
