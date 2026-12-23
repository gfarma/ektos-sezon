// Monster avatars: presentation of MonsterSnap (pose, head, variant, disguise). MonsterView is the one class the client
// uses for every kind; it delegates to the presenter anim.json monsterViews names for the kind's model:
//   clerk      ProcMonster with anim.json clerk   (CHR_clerk; also any model characters.glb lacks, scaled to height)
//   lady       ProcMonster with anim.json lady    (CHR_pool_lady)
//   mannequin  MannequinPresenter, mannequin.ts   (CHR_mannequin: frozen variant poses, stop-motion glide)
//   guest      GuestPresenter, guest.ts           (a survivor HumanoidView in the disguise outfit, wrong face CAM_ONLY)
// ProcMonster's uncanny motion: the Clerk's 'still' is perfectly motionless (no breathing at all, ever), walking is too
// regular and stiff, running keeps the arms almost still, the head holds then snaps to where the AI looks. The Lady
// keeps her head hanging (posture), drips while standing (small head drops at random intervals) and, when she stops,
// freezes mid-stride for a too-long moment before settling (strideHold). Every difference is a number in anim.json.
// Faces: <node>_face_wrong on LAYER.CAM_ONLY (camcorder only), <node>_face_normal on LAYER.EYE_ONLY (monster.ts).
import * as THREE from 'three';
import type { MonsterKind, MonsterPose, MonsterSnap } from '../../sim/types';
import { Rng, hashString } from '../../core/rng';
import ANIM from './anim.json';
import RIG from './rig.json';
import { loadAvatarAssets, type CharacterNode } from './assets';
import { Dread } from './dread';
import { bodyContact } from '../../render/contactshadow';
import { LAYER } from '../../render/layers';
import { AvatarBody, type BodyLimits, type RigKey } from './body';
import { approach, clamp, DEG, qX, qY, qZ, SIDES, sb, sideSign, vec, type GaitParams, type Side } from './procedural';
import {
  applyMonsterLayers, modelNode, monsterDef, monsterMaxSpeed, presenterOf, wrapAngle,
  type MonsterFaces, type MonsterPresenter, type PresenterName,
} from './monster';
import { MannequinPresenter } from './mannequin';
import { GuestPresenter, setDisguiseRoster, type DisguiseRosterEntry } from './guest';

export { monsterMaxSpeed } from './monster';
export type { MonsterPresenter } from './monster';
export { setDisguiseRoster, disguiseSeed, type DisguiseRosterEntry } from './guest';

type ProcGait = 'idle' | 'walk' | 'run' | 'lunge' | 'drag';
interface Range { 0: number; 1: number }
/** anim.json clerk / lady */
interface ProcAnim {
  gaits: Record<ProcGait, GaitParams>;
  styleBySpeed: { walkAbove: number; runAbove: number };
  limits: BodyLimits;
  spine: { leanSpine: number; leanChest: number; counterNeck: number; counterHead: number };
  legReach: number;
  look: { chest: number; neck: number; head: number; maxDownDeg: number; maxUpDeg: number };
  head: { holdS: number; snapDeg: number; deadbandDeg: number; snapRate: number; pitchRate: number };
  arm: { hangReach: number; hangOut: number; hangFwd: number; elbowPole: number[] };
  grab: { hand: number[]; elbowPole: number[]; lean: number };
  lunge: { hand: number[]; elbowPole: number[] };
  drag: { hand: number[]; elbowPole: number[] };
  search: { sweepDeg: number; period: number; chestFollow: number };
  twitch: { rollDeg: Range; yawDeg: Range; pitchDeg: Range; snapRate: number; returnRate: number; shoulderRise: number };
  posture: { headDeg: number; neckDeg: number; chestDeg: number; shoulderDrop: number };
  drip: { everyS: Range; headDropDeg: number; rollDeg: number; snapRate: number; returnRate: number };
  strideHold: { stopSpeed: number; holdS: number; minMoveS: number };
}

/** the procedural bodies and their numbers (a presenter name -> node, rig, anim.json block) */
const PROC: Record<'clerk' | 'lady', { node: CharacterNode; rig: RigKey; anim: ProcAnim }> = {
  clerk: { node: 'CHR_clerk', rig: 'clerk', anim: ANIM.clerk as unknown as ProcAnim },
  lady: { node: 'CHR_pool_lady', rig: 'lady', anim: ANIM.lady as unknown as ProcAnim },
};
const POLE_REST_ARM = new THREE.Vector3(0, 0, -1);

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _pole = new THREE.Vector3();
const _q = new THREE.Quaternion(), _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();

/** gait style per pose (legs are always driven by the measured ground velocity) */
const POSE_GAIT: Record<MonsterPose, ProcGait> = {
  still: 'idle', frozen: 'idle', walk: 'walk', search: 'walk', twitch: 'idle', grab: 'idle', run: 'run', lunge: 'lunge', drag: 'drag',
};

/** The Clerk and the Lady: one procedural body, its numbers from anim.json. */
export class ProcMonster implements MonsterPresenter {
  readonly root: THREE.Group;
  readonly body: AvatarBody;
  readonly faces: MonsterFaces;
  readonly style: { walkAbove: number; runAbove: number };
  private readonly C: ProcAnim;
  private snap: MonsterSnap | null = null;
  private pose: MonsterPose = 'still';
  private headYaw = 0;
  private headPitch = 0;
  private headWait = 0;
  private headSnapping = false;
  private twitch = { yaw: 0, roll: 0, pitch: 0, cur: 0, rise: 0 };
  private drip = { wait: 0, level: 0, target: 0, sign: 1 };
  private hold = { moving: 0, held: 0 };
  /** per body, seeded from the snapshot id once known (two bodies of a kind do not drip or twitch in step) */
  private rng: Rng;
  private rngId = '';

  constructor(kind: MonsterKind, which: 'clerk' | 'lady') {
    const def = monsterDef(kind);
    const own = modelNode(kind);
    const p = PROC[which];
    // a kind whose model is not in characters.glb borrows the clerk body (presenterOf falls back to 'clerk')
    const node: CharacterNode = own === p.node ? own : PROC.clerk.node;
    const rigKey: RigKey = node === p.node ? p.rig : PROC.clerk.rig;
    this.C = p.anim;
    this.style = { ...this.C.styleBySpeed };
    this.body = new AvatarBody(node, rigKey, this.C.gaits.idle, this.C.limits, monsterMaxSpeed(kind));
    this.root = this.body.root;
    // scaled about the floor to monsters.json height (1 for a body built at that height): the floor rule still holds
    const k = def.height ? def.height / RIG[rigKey].height : 1;
    this.root.scale.setScalar(k);
    this.body.scale = k;
    this.rng = new Rng(hashString(`monster:${kind}`));
    this.drip.wait = this.nextDrip();
    let normal: THREE.Object3D | null = null, wrong: THREE.Object3D | null = null;
    this.body.model.traverse((o) => {
      const n = (o.userData as { name?: string }).name ?? o.name;
      if (n === `${node}_face_normal`) normal = o;
      if (n === `${node}_face_wrong`) wrong = o;
    });
    this.faces = { normal, wrong };
    applyMonsterLayers(this.body.model, this.faces, def);
    this.update(0, new THREE.Vector3());
  }

  private nextDrip(): number {
    const e = this.C.drip.everyS;
    return e[1] > 0 ? this.rng.float(e[0], e[1]) : Infinity;
  }

  /** Interpolated snapshot. Position/yaw are applied here; the ground velocity comes from pos changes over dt. */
  setState(s: MonsterSnap, dt: number): void {
    this.snap = s;
    if (s.id !== this.rngId) { this.rngId = s.id; this.rng = new Rng(hashString(`monster:${s.id}`)); this.drip.wait = this.nextDrip(); }
    this.root.position.set(s.pos.x, s.pos.y, s.pos.z);
    this.body.setYaw(s.yaw);
    this.body.trackVelocity(dt, 0);
    if (s.pose !== this.pose) {
      if (s.pose === 'twitch') this.startTwitch();
      this.pose = s.pose;
    }
  }

  private startTwitch(): void {
    const t = this.C.twitch;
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
    return this.C.gaits[g];
  }

  /** too-long pause: after moving for minMoveS, coming to a stop freezes the stride for holdS (the cycle does not advance) */
  private holding(dt: number): boolean {
    const H = this.C.strideHold, h = this.hold;
    if (H.holdS <= 0) return false;
    if (this.body.speed > H.stopSpeed) { h.moving += dt; h.held = 0; return false; }
    if (h.moving < H.minMoveS) return false;
    h.held += dt;
    if (h.held >= H.holdS) { h.moving = 0; h.held = 0; return false; }
    return true;
  }

  /** viewer: world position of the local camera (unused by these bodies) */
  update(dt: number, _viewer: THREE.Vector3): void {
    const C = this.C, b = this.body, rig = b.rig, pose = this.pose, s = this.snap, SP = C.spine, PO = C.posture;
    b.time += dt;
    // head: hold, then snap (presentation on top of the AI's own lag)
    const hc = C.head;
    const search = pose === 'search' ? C.search.sweepDeg * DEG * Math.sin((2 * Math.PI * b.time) / C.search.period) : 0;
    const targetYaw = (s?.headYaw ?? 0);
    const err = wrapAngle(targetYaw - this.headYaw);
    if (Math.abs(err) < hc.deadbandDeg * DEG) { this.headWait = 0; this.headSnapping = false; } else {
      this.headWait += dt;
      if (this.headWait > hc.holdS || Math.abs(err) > hc.snapDeg * DEG) this.headSnapping = true;
    }
    if (this.headSnapping) {
      const stepMax = hc.snapRate * dt;
      this.headYaw += clamp(err, -stepMax, stepMax);
      if (Math.abs(wrapAngle(targetYaw - this.headYaw)) < 1e-3) { this.headSnapping = false; this.headWait = 0; }
    }
    this.headPitch = approach(this.headPitch, clamp(s?.headPitch ?? 0, -C.look.maxDownDeg * DEG, C.look.maxUpDeg * DEG), hc.pitchRate, dt);
    const tw = C.twitch;
    this.twitch.cur = pose === 'twitch' ? Math.min(1, this.twitch.cur + tw.snapRate * dt) : approach(this.twitch.cur, 0, tw.returnRate, dt);
    // dripping: standing still, the head drops a little at random intervals and comes back slowly
    const D = C.drip, dr = this.drip;
    const standing = pose === 'still' || pose === 'frozen';
    if (standing && Number.isFinite(dr.wait)) {
      dr.wait -= dt;
      if (dr.wait <= 0) { dr.target = 1; dr.sign = this.rng.chance(0.5) ? 1 : -1; dr.wait = this.nextDrip(); }
    }
    if (dr.target > 0 && dr.level > 0.95) dr.target = 0;
    dr.level = dr.target > dr.level ? Math.min(1, dr.level + D.snapRate * dt) : approach(dr.level, 0, D.returnRate, dt);
    if (dr.level < 1e-4 && dr.target === 0) dr.level = 0;

    if (!this.holding(dt)) b.stepGait(dt, this.gaitFor(pose), 1);
    const g = b.params, k = b.gait.activity;
    rig.reset();
    // body: no breathing, no sway. Lean per gait, plus grab lean; posture offsets (the Lady's hanging head).
    const lean = (g.lean + (pose === 'grab' ? C.grab.lean : 0)) * DEG;
    rig.follow('pelvis');
    rig.rel('spine', qX(lean * SP.leanSpine, _q));
    rig.rel('chest', qX(lean * SP.leanChest + PO.chestDeg * DEG, _q).multiply(qY(search * C.search.chestFollow, _qa)));
    const hy = this.headYaw + search * (1 - C.search.chestFollow) + this.twitch.yaw * this.twitch.cur;
    const hp = this.headPitch + this.twitch.pitch * this.twitch.cur;
    const drip = dr.level * D.headDropDeg * DEG;
    rig.rel('neck', qY(hy * C.look.neck, _q).multiply(qX(-lean * SP.counterNeck - hp * C.look.neck + PO.neckDeg * DEG, _qa)));
    rig.rel('head', qY(hy * C.look.head, _q).multiply(qX(-lean * SP.counterHead - hp * C.look.head + PO.headDeg * DEG + drip, _qa))
      .multiply(qZ(this.twitch.roll * this.twitch.cur + dr.sign * dr.level * D.rollDeg * DEG, _qb)));
    for (const sd of SIDES) {
      const rise = pose === 'twitch' && this.twitch.rise === sideSign(sd) ? tw.shoulderRise * this.twitch.cur : 0;
      rig.rel(sb('shoulder', sd), qZ(sideSign(sd) * (rise - PO.shoulderDrop) / rig.shoulderLength, _q));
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
    const b = this.body, rig = b.rig, g = b.params, ac = this.C.arm;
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
    const b = this.body, rig = b.rig;
    const cfg = this.C[pose];
    vec(cfg.hand, _v);
    _v.x *= sideSign(sd);
    b.guardHand(sd, _v);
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

/** presenter registry: anim.json monsterViews names the entry for a kind's model */
const PRESENTERS: Record<PresenterName, (kind: MonsterKind) => MonsterPresenter> = {
  clerk: (k) => new ProcMonster(k, 'clerk'),
  lady: (k) => new ProcMonster(k, 'lady'),
  mannequin: (k) => new MannequinPresenter(k),
  guest: (k) => new GuestPresenter(k),
};

function makePresenter(kind: MonsterKind): MonsterPresenter { return PRESENTERS[presenterOf(kind)](kind); }

/**
 * Every monster the client draws. Construct per monster id, then every frame: setState(interpolated snap, real dt)
 * and update(dt, camera position). The root is stable (add it to the scene once); the client may write
 * root.visible. Faces are already on their layers (CAM_ONLY / EYE_ONLY).
 */
export class MonsterView {
  static load(_kind: MonsterKind): Promise<void> { return loadAvatarAssets(); }
  /**
   * The round's roster (RosterEntry[] fits), so the Guest in 214 copies its player's skin and hair too, not only the
   * outfit: the disguise names a player by outfit + name, the roster gives the id the client seeds that player with.
   */
  static setRoster(roster: readonly DisguiseRosterEntry[] | null): void { setDisguiseRoster(roster); }

  readonly kind: MonsterKind;
  /** the presenter drawing this kind (anim.json monsterViews) */
  readonly presenter: MonsterPresenter;
  /** grime, face, jaw and the head's unease (dread.ts) */
  readonly dread: Dread;
  private snap: MonsterSnap | null = null;

  constructor(kind: MonsterKind) {
    this.kind = kind;
    this.presenter = makePresenter(kind);
    this.dread = new Dread(presenterOf(kind), this.presenter.body, this.presenter.faces);
    // the floor under it, seen by whoever sees the body; the Guest's survivor body brings its own (humanoid.ts)
    if (presenterOf(kind) !== 'guest') {
      this.presenter.root.add(bodyContact(monsterDef(kind).visibleTo === 'camcorder' ? LAYER.CAM_ONLY : LAYER.WORLD));
    }
  }

  get root(): THREE.Group { return this.presenter.root; }
  get body(): AvatarBody { return this.presenter.body; }
  get faces(): MonsterFaces { return this.presenter.faces; }
  get style(): { walkAbove: number; runAbove: number } { return this.presenter.style; }

  setState(s: MonsterSnap, dt: number): void { this.snap = s; this.presenter.setState(s, dt); }
  update(dt: number, viewer: THREE.Vector3): void {
    this.presenter.update(dt, viewer);
    this.dread.update(dt, this.snap, viewer);
  }
  lowestPointY(): number { return this.presenter.lowestPointY(); }
  dispose(): void { this.dread.dispose(); this.presenter.dispose(); }
}
