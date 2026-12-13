// Monster avatar: presentation of MonsterSnap (pose, head). The Clerk is the only body so far; other kinds use it
// until they have their own (MONSTERS[kind].model names a node characters.glb does not have → clerk fallback, scaled
// to MONSTERS[kind].height, on the layers MONSTERS[kind].visibleTo / camcorderLayer ask for).
// Uncanny motion lives here: 'still' is perfectly motionless (no breathing at all, ever), walking is too regular and
// stiff, running keeps the arms almost still, the head holds then snaps to where the AI looks.
// Faces: CHR_clerk_face_wrong on LAYER.CAM_ONLY (camcorder only), CHR_clerk_face_normal on LAYER.EYE_ONLY.
import * as THREE from 'three';
import type { MonsterKind, MonsterPose, MonsterSnap } from '../../sim/types';
import { MONSTERS } from '../../core/config';
import { Rng, hashString } from '../../core/rng';
import { LAYER, setLayer } from '../../render/layers';
import ANIM from './anim.json';
import RIG from './rig.json';
import { loadAvatarAssets, type CharacterNode } from './assets';
import { AvatarBody, type BodyLimits } from './body';
import { approach, clamp, DEG, qX, qY, qZ, SIDES, sb, sideSign, vec, type GaitParams, type Side } from './procedural';

const C = ANIM.clerk;
const GAITS = C.gaits as Record<'idle' | 'walk' | 'run' | 'lunge' | 'drag', GaitParams>;
const LIMITS = C.limits as BodyLimits;
const KNOWN_NODES: readonly CharacterNode[] = ['CHR_clerk'];
const POLE_REST_ARM = new THREE.Vector3(0, 0, -1);

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _pole = new THREE.Vector3();
const _q = new THREE.Quaternion(), _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();

function wrap(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

interface MonsterDefLite {
  model?: string; height?: number; visibleTo?: string; camcorderLayer?: string;
  speed?: Record<string, number>; behaviour?: { closingSpeedMult?: number }; hunt?: { speedMult?: number };
}

/** fastest legal ground speed of a monster kind (any AI speed x closing multiplier x hunt multiplier) */
export function monsterMaxSpeed(kind: MonsterKind): number {
  const d = (MONSTERS as Record<string, MonsterDefLite>)[kind] ?? (MONSTERS as Record<string, MonsterDefLite>).clerk;
  let v = 0;
  for (const [k, x] of Object.entries(d.speed ?? {})) if (k !== 'turnRateDeg' && typeof x === 'number') v = Math.max(v, x);
  return Math.max(1, v) * (d.behaviour?.closingSpeedMult ?? 1) * (d.hunt?.speedMult ?? 1);
}

/** gait style per pose (legs are always driven by the measured ground velocity) */
const POSE_GAIT: Record<MonsterPose, keyof typeof GAITS> = {
  still: 'idle', frozen: 'idle', walk: 'walk', search: 'walk', twitch: 'idle', grab: 'idle', run: 'run', lunge: 'lunge', drag: 'drag',
};

export class MonsterView {
  static load(_kind: MonsterKind): Promise<void> { return loadAvatarAssets(); }

  readonly root: THREE.Group;
  readonly body: AvatarBody;
  readonly kind: MonsterKind;
  readonly faces: { normal: THREE.Object3D | null; wrong: THREE.Object3D | null };
  /** gait style upgrade thresholds (anim.json styleBySpeed), per instance */
  readonly style = { ...C.styleBySpeed };
  private snap: MonsterSnap | null = null;
  private pose: MonsterPose = 'still';
  private headYaw = 0;
  private headPitch = 0;
  private headWait = 0;
  private headSnapping = false;
  private twitch = { yaw: 0, roll: 0, pitch: 0, cur: 0, rise: 0 };
  private rng: Rng;
  private twitchCount = 0;

  constructor(kind: MonsterKind) {
    this.kind = kind;
    const def = (MONSTERS as Record<string, MonsterDefLite>)[kind] ?? {};
    const model = def.model as CharacterNode | undefined;
    const node: CharacterNode = model && KNOWN_NODES.includes(model) ? model : 'CHR_clerk';
    this.body = new AvatarBody(node, 'clerk', GAITS.idle, LIMITS, monsterMaxSpeed(kind));
    this.root = this.body.root;
    // a kind borrowing the clerk body keeps its own height (scaled about the floor: the floor rule still holds)
    const k = node === 'CHR_clerk' && def.height ? def.height / RIG.clerk.height : 1;
    this.root.scale.setScalar(k);
    this.body.scale = k;
    this.rng = new Rng(hashString(`monster:${kind}`));
    let normal: THREE.Object3D | null = null, wrong: THREE.Object3D | null = null;
    this.body.model.traverse((o) => {
      const n = (o.userData as { name?: string }).name ?? o.name;
      if (n === 'CHR_clerk_face_normal') normal = o;
      if (n === 'CHR_clerk_face_wrong') wrong = o;
    });
    this.faces = { normal, wrong };
    this.applyLayers(def);
    this.update(0, new THREE.Vector3());
  }

  /**
   * visibleTo 'camcorder': the whole body only through the lens (CAM_ONLY), the naked-eye face hidden.
   * camcorderLayer 'none': one face for every view (normal face on WORLD, wrong face hidden).
   * Otherwise: body on WORLD, wrong face CAM_ONLY, normal face EYE_ONLY. Faces cast no shadow (the head does).
   */
  private applyLayers(def: MonsterDefLite): void {
    const { normal, wrong } = this.faces;
    if (def.visibleTo === 'camcorder') setLayer(this.body.model, LAYER.CAM_ONLY);
    for (const f of [normal, wrong]) f?.traverse((o) => { o.castShadow = false; });
    if (def.visibleTo === 'camcorder') {
      if (wrong) setLayer(wrong, LAYER.CAM_ONLY);
      if (normal) normal.visible = false;
    } else if (def.camcorderLayer === 'none') {
      if (normal) setLayer(normal, LAYER.WORLD);
      if (wrong) wrong.visible = false;
    } else {
      if (normal) setLayer(normal, LAYER.EYE_ONLY);
      if (wrong) setLayer(wrong, LAYER.CAM_ONLY);
    }
  }

  /** Interpolated snapshot. Position/yaw are applied here; the ground velocity comes from pos changes over dt. */
  setState(s: MonsterSnap, dt: number): void {
    this.snap = s;
    this.root.position.set(s.pos.x, s.pos.y, s.pos.z);
    this.body.setYaw(s.yaw);
    this.body.trackVelocity(dt, 0);
    if (s.pose !== this.pose) {
      if (s.pose === 'twitch') this.startTwitch();
      this.pose = s.pose;
    }
  }

  private startTwitch(): void {
    const t = C.twitch;
    this.twitchCount++;
    const sign = this.rng.chance(0.5) ? 1 : -1;
    this.twitch.yaw = sign * this.rng.float(t.yawDeg[0], t.yawDeg[1]) * DEG;
    this.twitch.roll = -sign * this.rng.float(t.rollDeg[0], t.rollDeg[1]) * DEG;
    this.twitch.pitch = this.rng.float(t.pitchDeg[0], t.pitchDeg[1]) * DEG;
    this.twitch.rise = sign;
  }

  /** the pose's gait style, upgraded when the measured speed is more than that style can step */
  private gaitFor(pose: MonsterPose): GaitParams {
    let g = POSE_GAIT[pose];
    const sp = this.body.speed, st = this.style;
    if (g === 'idle' && sp > st.walkAbove) g = 'walk';
    if ((g === 'idle' || g === 'walk') && sp > st.runAbove) g = 'run';
    return GAITS[g];
  }

  /** viewer: world position of the local camera (reserved for view-dependent tricks; unused for the Clerk) */
  update(dt: number, _viewer: THREE.Vector3): void {
    const b = this.body, rig = b.rig, pose = this.pose, s = this.snap, SP = C.spine;
    b.time += dt;
    // head: hold, then snap (presentation on top of the AI's own lag)
    const hc = C.head;
    const search = pose === 'search' ? C.search.sweepDeg * DEG * Math.sin((2 * Math.PI * b.time) / C.search.period) : 0;
    const targetYaw = (s?.headYaw ?? 0);
    const err = wrap(targetYaw - this.headYaw);
    if (Math.abs(err) < hc.deadbandDeg * DEG) { this.headWait = 0; this.headSnapping = false; } else {
      this.headWait += dt;
      if (this.headWait > hc.holdS || Math.abs(err) > hc.snapDeg * DEG) this.headSnapping = true;
    }
    if (this.headSnapping) {
      const stepMax = hc.snapRate * dt;
      this.headYaw += clamp(err, -stepMax, stepMax);
      if (Math.abs(wrap(targetYaw - this.headYaw)) < 1e-3) { this.headSnapping = false; this.headWait = 0; }
    }
    this.headPitch = approach(this.headPitch, clamp(s?.headPitch ?? 0, -C.look.maxDownDeg * DEG, C.look.maxUpDeg * DEG), hc.pitchRate, dt);
    const tw = C.twitch;
    this.twitch.cur = pose === 'twitch' ? Math.min(1, this.twitch.cur + tw.snapRate * dt) : approach(this.twitch.cur, 0, tw.returnRate, dt);

    b.stepGait(dt, this.gaitFor(pose), 1);
    const g = b.params, k = b.gait.activity;
    rig.reset();
    // body: no breathing, no sway. Lean per gait, plus grab lean.
    const lean = (g.lean + (pose === 'grab' ? C.grab.lean : 0)) * DEG;
    rig.follow('pelvis');
    rig.rel('spine', qX(lean * SP.leanSpine, _q));
    rig.rel('chest', qX(lean * SP.leanChest, _q).multiply(qY(search * C.search.chestFollow, _qa)));
    const hy = this.headYaw + search * (1 - C.search.chestFollow) + this.twitch.yaw * this.twitch.cur;
    const hp = this.headPitch + this.twitch.pitch * this.twitch.cur;
    rig.rel('neck', qY(hy * C.look.neck, _q).multiply(qX(-lean * SP.counterNeck - hp * C.look.neck, _qa)));
    rig.rel('head', qY(hy * C.look.head, _q).multiply(qX(-lean * SP.counterHead - hp * C.look.head, _qa))
      .multiply(qZ(this.twitch.roll * this.twitch.cur, _qb)));
    for (const sd of SIDES) {
      const rise = pose === 'twitch' && this.twitch.rise === sideSign(sd) ? tw.shoulderRise * this.twitch.cur / rig.shoulderLength : 0;
      rig.rel(sb('shoulder', sd), qZ(sideSign(sd) * rise, _q));
    }
    rig.pelvisOffset.y = g.bob * k * g.bobSign * Math.cos(2 * Math.PI * (b.gait.phase * 2 - g.duty));
    b.legsPass({ halfWidth: g.stanceHalfWidth, reachScale: 1, kneeOut: g.kneePole, maxReach: C.legReach });

    for (const sd of SIDES) {
      if (pose === 'grab' || pose === 'lunge' || pose === 'drag') this.reachArm(sd, pose);
      else this.hangArm(sd, k);
    }
    b.commit();
  }

  private hangArm(sd: Side, k: number): void {
    const b = this.body, rig = b.rig, g = b.params, ac = C.arm;
    const sh = rig.joint(sb('upperarm', sd));
    const L = rig.restPos[sb('forearm', sd)].distanceTo(rig.restPos[sb('upperarm', sd)]) +
      rig.restPos[sb('hand', sd)].distanceTo(rig.restPos[sb('forearm', sd)]);
    const legSwing = 0.5 * (b.gait.forwardness('L', g) - b.gait.forwardness('R', g));
    const swing = g.armSwing * DEG * k * (sd === 'L' ? -legSwing : legSwing);
    _v.set(sideSign(sd) * ac.hangOut, -1, ac.hangFwd).normalize().applyQuaternion(qX(-swing, _q)).applyQuaternion(rig.D.chest);
    _v2.copy(sh).addScaledVector(_v, L * ac.hangReach);
    b.guardHand(sd, _v2);
    vec(ac.elbowPole, _pole);
    _pole.x *= sideSign(sd);
    _pole.applyQuaternion(rig.D.chest);
    rig.solveLimb(sb('upperarm', sd), sb('forearm', sd), sb('hand', sd), _v2, _pole, POLE_REST_ARM, 0.999);
    rig.D[sb('hand', sd)].copy(rig.D[sb('forearm', sd)]);
  }

  /** grab / lunge / drag: hands toward a target in front (model space, left arm; the right mirrors x) */
  private reachArm(sd: Side, pose: 'grab' | 'lunge' | 'drag'): void {
    const rig = this.body.rig;
    const cfg = C[pose];
    vec(cfg.hand, _v);
    _v.x *= sideSign(sd);
    vec(cfg.elbowPole, _pole);
    _pole.x *= sideSign(sd);
    rig.solveLimb(sb('upperarm', sd), sb('forearm', sd), sb('hand', sd), _v, _pole, POLE_REST_ARM, 0.999);
    rig.D[sb('hand', sd)].copy(rig.D[sb('forearm', sd)]); // open hand continues the forearm
  }

  lowestPointY(): number {
    if (!this.root.visible) return Infinity;
    return this.body.lowestY();
  }

  dispose(): void { this.body.dispose(); }
}
