// The Mannequins: a rigged featureless shop dummy (CHR_mannequin, the same 22 bones). It never moves like a body.
// MonsterSnap.variant picks a frozen pose from anim.json mannequin.poses (standing straight, an arm reaching toward
// the viewer, head tilted over, pointing, crouched, hand over face, arms behind the back, mid-stride); the pose is
// a statue, bit-identical frame to frame. Moving (a moving pose, or displaced faster than glide.moveSpeed) it keeps the
// pose and glides: the drawn position and yaw are sampled and held at glide.hz with a small yaw/tilt jitter (stop-motion;
// a sample comes early when the true position gets more than glide.maxLagM ahead), a motion only camcorder viewers ever
// see. Looked at (a glide.holdPoses pose: 'frozen', the Sim's observed) NOTHING drawn changes: position, yaw, jitter,
// arm and variant stay exactly as the last unobserved frame left them, until it is unobserved again ('still' catches up
// with the true position at once). The reaching arm aims at the local camera, re-aimed at every glide sample and when it
// comes to rest unobserved (never while held), off-axis by reach.aim so the arm reads from the camera it points at.
import * as THREE from 'three';
import type { MonsterKind, MonsterPose, MonsterSnap } from '../../sim/types';
import { Rng, hashString } from '../../core/rng';
import ANIM from './anim.json';
import RIG from './rig.json';
import { AvatarBody, type BodyLimits } from './body';
import {
  clamp, composeAnkle, DEG, qX, qY, qZ, SIDES, sb, sideSign, soleMinY, vec, type GaitParams, type Side,
} from './procedural';
import { applyMonsterLayers, monsterDef, monsterMaxSpeed, type MonsterFaces, type MonsterPresenter } from './monster';

type ArmDef = 'hang' | { hand: number[]; pole: number[] } | { reachViewer: boolean; pole: number[] };
export interface MannequinPose {
  name: string;
  pelvis: number[]; spine: number[]; chest: number[]; neck: number[]; head: number[];
  feet: Record<Side, number[]>;
  knee: number;
  arms: Record<Side, ArmDef>;
}
const M = ANIM.mannequin as unknown as {
  gaits: { idle: GaitParams }; styleBySpeed: { walkAbove: number; runAbove: number }; limits: BodyLimits; legReach: number;
  arm: { hangReach: number; hangOut: number; hangFwd: number; elbowPole: number[] };
  reach: { armFrac: number; maxYawDeg: number; maxUpDeg: number; maxDownDeg: number; aimYawDeg: number; aimPitchDeg: number };
  glide: {
    hz: number; moveSpeed: number; maxLagM: number; yawJitterDeg: number; tiltJitterDeg: number;
    movingPoses: string[]; holdPoses: string[]; holdSnapM: number;
  };
  twitchHeadRollDeg: number;
  poses: MannequinPose[];
};
export const MANNEQUIN_POSES: readonly MannequinPose[] = M.poses;

const POLE_REST_ARM = new THREE.Vector3(0, 0, -1);
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _pole = new THREE.Vector3(), _m = new THREE.Matrix4();
const _q = new THREE.Quaternion(), _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();
const _r = new THREE.Quaternion(), _rz = new THREE.Quaternion();

/** rotation from [pitch (+ = forward/down), yaw (+ = toward its left), roll] degrees, in rest model axes */
function euler(a: number[], out: THREE.Quaternion): THREE.Quaternion {
  return out.copy(qY(a[1] * DEG, _qa)).multiply(qX(a[0] * DEG, _qb)).multiply(qZ(a[2] * DEG, _q));
}

export class MannequinPresenter implements MonsterPresenter {
  readonly root: THREE.Group;
  readonly body: AvatarBody;
  readonly faces: MonsterFaces = { normal: null, wrong: null };
  readonly style = { ...M.styleBySpeed };
  private snap: MonsterSnap | null = null;
  private variant = -1;
  private moving = false;
  /** looked at (a glide.holdPoses pose): nothing drawn changes */
  private held = false;
  /** the drawn position has been set from a snapshot at least once */
  private placed = false;
  private glideAcc = 0;
  private readonly jitter = { yaw: 0, tilt: 0 };
  /** the yaw drawn (sampled with the position while gliding, held while looked at) */
  private drawnYaw = 0;
  private twitchRoll = 0;
  private lastPose: MonsterPose = 'still';
  private readonly lastPos = new THREE.Vector3();
  private hasLast = false;
  private speed = 0;
  private latchPending = true;
  /** inputs of the last pose solve (variant, reach, twitch roll, tilt): unchanged = the same bones, skip the solve */
  private readonly poseKey = [NaN, NaN, NaN, NaN, NaN, NaN];
  /** latched reach direction (model space, unit) */
  private readonly reachDir = new THREE.Vector3(0, 0, 1);
  /** per body (seeded from the snapshot id once known): bodies that glide together do not jitter in step */
  private rng: Rng;
  private rngId = '';

  constructor(kind: MonsterKind) {
    const def = monsterDef(kind);
    this.body = new AvatarBody('CHR_mannequin', 'mannequin', M.gaits.idle, M.limits, monsterMaxSpeed(kind));
    this.root = this.body.root;
    const k = def.height ? def.height / RIG.mannequin.height : 1;
    this.root.scale.setScalar(k);
    this.body.scale = k;
    this.rng = new Rng(hashString(`mannequin:${kind}`));
    applyMonsterLayers(this.body.model, this.faces, def);
    this.pose(0);
    this.body.commit();
  }

  /** current pose index (MonsterSnap.variant mod the number of poses), whether it glides / is held, the smoothed speed */
  get state(): { variant: number; moving: boolean; held: boolean; speed: number } {
    return { variant: this.variant, moving: this.moving, held: this.held, speed: this.speed };
  }

  setState(s: MonsterSnap, dt: number): void {
    this.snap = s;
    if (s.id !== this.rngId) { this.rngId = s.id; this.rng = new Rng(hashString(`mannequin:${s.id}`)); }
    const G = M.glide, px = s.pos.x, py = s.pos.y, pz = s.pos.z;
    const disp = this.hasLast ? Math.hypot(px - this.lastPos.x, pz - this.lastPos.z) : 0;
    const raw = dt > 0 ? disp / dt : 0;
    if (this.hasLast && dt > 0) this.speed += (raw - this.speed) * (1 - Math.exp(-dt / ANIM.smoothing.velTau));
    this.lastPos.set(px, py, pz);
    this.hasLast = true;
    const pos = this.root.position;
    const off = Math.hypot(px - pos.x, py - pos.y, pz - pos.z);
    // looked at: hold everything the last unobserved frame drew (a body moved farther than holdSnapM is a teleport)
    if (this.placed && G.holdPoses.includes(s.pose) && off <= G.holdSnapM) {
      this.held = true;
      this.moving = false;
      this.glideAcc = 0;
      this.lastPose = s.pose;
      return;
    }
    const wasHeld = this.held;
    this.held = false;
    const moving = G.movingPoses.includes(s.pose) || raw > G.moveSpeed;
    if (moving) {
      // stop-motion: the drawn position/yaw jump to the true ones glide.hz times a second (or early, past maxLagM)
      this.glideAcc += dt;
      const step = 1 / G.hz;
      const due = this.glideAcc >= step;
      if (!this.moving || !this.placed || due || off > G.maxLagM) {
        this.glideAcc = this.moving && due ? this.glideAcc % step : 0;
        pos.set(px, py, pz);
        this.jitter.yaw = this.rng.float(-1, 1) * G.yawJitterDeg * DEG;
        this.jitter.tilt = this.rng.float(-1, 1) * G.tiltJitterDeg * DEG;
        this.drawnYaw = s.yaw + this.jitter.yaw;
        this.latchPending = true; // re-aim the reaching arm at this sample (unobserved)
      }
    } else {
      // at rest and unobserved: exactly where it is (catches up with a glide lag or a hold at once)
      if (this.moving || wasHeld || !this.placed) this.latchPending = true;
      pos.set(px, py, pz);
      this.jitter.yaw = 0;
      this.jitter.tilt = 0;
      this.drawnYaw = s.yaw;
      this.glideAcc = 0;
    }
    this.placed = true;
    this.moving = moving;
    this.body.setYaw(this.drawnYaw);
    if (s.pose === 'twitch' && this.lastPose !== 'twitch') this.twitchRoll = (this.rng.chance(0.5) ? 1 : -1) * M.twitchHeadRollDeg * DEG;
    this.lastPose = s.pose;
  }

  update(_dt: number, viewer: THREE.Vector3): void {
    if (this.held && this.variant >= 0) return; // looked at: the pose, arm and variant stay as they were
    const n = M.poses.length;
    const v = (((this.snap?.variant ?? 0) % n) + n) % n;
    if (v !== this.variant) { this.variant = v; this.latchPending = true; this.twitchRoll = 0; }
    this.root.updateMatrixWorld(true);
    if (this.latchPending) { this.latchReach(viewer); this.latchPending = false; }
    // the pose is a pure function of these: unchanged inputs = the same bones, so skip the solve (frozen is free)
    const d = this.reachDir, k = this.poseKey;
    if (k[0] === v && k[1] === d.x && k[2] === d.y && k[3] === d.z && k[4] === this.twitchRoll && k[5] === this.jitter.tilt) return;
    k[0] = v; k[1] = d.x; k[2] = d.y; k[3] = d.z; k[4] = this.twitchRoll; k[5] = this.jitter.tilt;
    this.pose(v);
    this.body.commit();
  }

  /** the viewer direction from the right shoulder in model space, turned by reach.aim, clamped to an arm's reach cone */
  private latchReach(viewer: THREE.Vector3): void {
    const rig = this.body.rig, R = M.reach;
    _v.copy(viewer).applyMatrix4(_m.copy(this.body.model.matrixWorld).invert());
    _v.sub(rig.restPos.upperarm_R);
    if (_v.lengthSq() < 1e-8) _v.set(0, 0, 1);
    _v.normalize();
    // off-axis by reach.aim (toward its right, and down): an arm aimed dead at the camera is foreshortened to a point
    const yaw = clamp(Math.atan2(_v.x, _v.z) + R.aimYawDeg * DEG, -R.maxYawDeg * DEG, R.maxYawDeg * DEG);
    const pitch = clamp(Math.asin(clamp(_v.y, -1, 1)) + R.aimPitchDeg * DEG, -R.maxDownDeg * DEG, R.maxUpDeg * DEG);
    this.reachDir.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
  }

  /** a pure function of (pose index, latched reach, twitch roll, glide tilt): a frozen mannequin does not change */
  private pose(v: number): void {
    const b = this.body, rig = b.rig, P = M.poses[v];
    rig.reset();
    rig.pelvisOffset.set(0, P.pelvis[0], 0);
    rig.rel('pelvis', euler(P.pelvis.slice(1), _r));
    rig.rel('spine', euler(P.spine, _r).multiply(qZ(this.jitter.tilt, _rz)));
    rig.rel('chest', euler(P.chest, _r));
    rig.rel('neck', euler(P.neck, _r));
    rig.rel('head', euler(P.head, _r).multiply(qZ(this.twitchRoll, _rz)));
    for (const sd of SIDES) rig.follow(sb('shoulder', sd));
    // feet where the pose puts them, soles on the floor for their heel lift (same contact model as the gait)
    for (const sd of SIDES) {
      const f = P.feet[sd], L = b.legs[sd], sole = rig.sole[sd];
      const thf = f[3] * DEG, tht = -Math.max(0, thf);
      const pz = thf < 0 ? sole.heelZ : sole.ballZ, py = thf < 0 ? sole.heelY : sole.ballY;
      L.thf = thf; L.tht = tht; L.yaw = f[2] * DEG; L.stance = true; L.u = 0; L.lift = 0;
      L.baseX = f[0]; L.baseZ = f[1];
      L.shift = pz + (-pz * Math.cos(thf) - py * Math.sin(thf));
      L.soleY = -soleMinY(sole, thf, tht);
      composeAnkle(L);
    }
    b.solveLegsGuarded({ halfWidth: 0, reachScale: 1, kneeOut: P.knee, maxReach: M.legReach });
    for (const sd of SIDES) this.arm(sd, P.arms[sd]);
  }

  private arm(sd: Side, a: ArmDef): void {
    const b = this.body, rig = b.rig;
    const sh = rig.joint(sb('upperarm', sd));
    const L = rig.restPos[sb('forearm', sd)].distanceTo(rig.restPos[sb('upperarm', sd)]) +
      rig.restPos[sb('hand', sd)].distanceTo(rig.restPos[sb('forearm', sd)]);
    if (a === 'hang') {
      const ac = M.arm;
      _v.set(sideSign(sd) * ac.hangOut, -1, ac.hangFwd).normalize().applyQuaternion(rig.D.chest);
      _v2.copy(sh).addScaledVector(_v, L * ac.hangReach);
      vec(ac.elbowPole, _pole);
      _pole.x *= sideSign(sd);
      _pole.applyQuaternion(rig.D.chest);
    } else if ('reachViewer' in a) {
      _v2.copy(sh).addScaledVector(this.reachDir, L * M.reach.armFrac);
      vec(a.pole, _pole);
    } else {
      vec(a.hand, _v2);
      vec(a.pole, _pole);
    }
    b.guardHand(sd, _v2);
    rig.solveLimb(sb('upperarm', sd), sb('forearm', sd), sb('hand', sd), _v2, _pole, POLE_REST_ARM, 0.999);
    rig.D[sb('hand', sd)].copy(rig.D[sb('forearm', sd)]);
  }

  lowestPointY(): number {
    if (!this.root.visible) return Infinity;
    return this.body.lowestY();
  }

  dispose(): void { this.body.dispose(); }
}
