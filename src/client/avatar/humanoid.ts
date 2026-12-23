// Survivor avatar (remote players, spectator view, debrief reel). Procedural bone animation, no clips.
// The client sets `root.position` (feet on the floor) every frame and calls setState() + update(); the view sets
// the root's yaw itself (the BODY yaw: it lags the look yaw, spine/neck/head take up the difference, so a mouse turn
// does not swing the planted feet). Ground velocity is measured from how root.position moves, so strides match the
// real displacement in any direction (strafing, backwards); `speed` is only a fallback until the root first moves.
// Visibility: the view hides its inner model while hidden/spectating/escaped; root.visible stays the client's.
import * as THREE from 'three';
import type { Gait, PlayerLife, Stance } from '../../sim/types';
import { TUNING } from '../../core/config';
import { LAYER, setLayer } from '../../render/layers';
import { bodyContact } from '../../render/contactshadow';
import { hashString } from '../../core/rng';
import ANIM from './anim.json';
import OUTFIT_FALLBACK from './outfits.json';
import RIG from './rig.json';
import { cloneHeld, loadAvatarAssets } from './assets';
import { AvatarBody, type BodyLimits } from './body';
import {
  alignQuat, approach, BONE_NAMES, clamp, DEG, qX, qY, qZ, SIDES, sb, sideSign, slotName, smoothstep, solveArmToAnchor, vec,
  type BoneName, type GaitParams, type Side,
} from './procedural';

export interface HumanoidState {
  gait: Gait; stance: Stance; life: PlayerLife; speed: number; yaw: number; pitch: number;
  flashlight: boolean; camcorder: boolean; hidden: boolean;
}

export type OutfitSlot = 'skin' | 'jacket' | 'pants' | 'shoes' | 'hair' | 'accent';
export interface OutfitDef { id: string; colours: Partial<Record<OutfitSlot, string>>; parts: string[] }

const A = ANIM.survivor;
const GAITS = A.gaits as Record<'idle' | 'sneak' | 'walk' | 'run', GaitParams>;
const LIMITS = A.limits as BodyLimits;
/** fastest legal ground speed of a survivor (sim: run x net speed tolerance); faster root motion is a teleport */
const MAX_LEGAL_SPEED = TUNING.player.speedRun * TUNING.net.speedTolerance;

// unlocks.json (owner: ui) is optional at build time: a glob that matches nothing is an empty object.
const UNLOCKS = import.meta.glob('../../config/unlocks.json', { eager: true, import: 'default' }) as Record<string, unknown>;

function parseOutfits(src: unknown): OutfitDef[] {
  const list = (src as { outfits?: unknown })?.outfits;
  const arr = Array.isArray(list) ? list : list && typeof list === 'object'
    ? Object.entries(list as Record<string, object>).map(([id, v]) => ({ id, ...v })) : [];
  const out: OutfitDef[] = [];
  for (const o of arr as Array<Record<string, unknown>>) {
    if (typeof o?.id !== 'string') continue;
    const c = (o.colours ?? o.colors ?? {}) as Record<string, unknown>;
    const colours: Partial<Record<OutfitSlot, string>> = {};
    for (const k of ['skin', 'jacket', 'pants', 'shoes', 'hair', 'accent'] as OutfitSlot[]) {
      const v = c[k];
      if (typeof v === 'string') colours[k] = v;
      else if (typeof v === 'number') colours[k] = `#${v.toString(16).padStart(6, '0')}`;
    }
    out.push({ id: o.id, colours, parts: Array.isArray(o.parts) ? (o.parts as unknown[]).filter((p): p is string => typeof p === 'string') : [] });
  }
  return out;
}

let outfitCache: Map<string, OutfitDef> | null = null;
/** unlocks.json outfits first; the local table fills ids it does not define. */
export function outfitTable(): Map<string, OutfitDef> {
  if (outfitCache) return outfitCache;
  const m = new Map<string, OutfitDef>();
  for (const mod of Object.values(UNLOCKS)) for (const o of parseOutfits(mod)) m.set(o.id, o);
  for (const o of parseOutfits(OUTFIT_FALLBACK)) if (!m.has(o.id)) m.set(o.id, o);
  outfitCache = m;
  return m;
}
export function resolveOutfit(id: string): OutfitDef {
  const t = outfitTable();
  return t.get(id) ?? t.get('default') ?? [...t.values()][0];
}

/**
 * Material slot colours (slot name without 'M_') for one outfit and per-player seed: the outfit's colours, skin and
 * hair from the variety palettes when the outfit gives none, and the camcorder-face mask (skin_wrong) derived from
 * the skin: desaturated toward its own luminance and darkened a little, ashen (anim.json survivor.wrongFace).
 */
export function outfitColours(o: OutfitDef, seed: number): Record<string, string | undefined> {
  const skins = OUTFIT_FALLBACK.skins, hairs = OUTFIT_FALLBACK.hairs;
  const skin = o.colours.skin ?? skins[seed % skins.length];
  const c = new THREE.Color().setStyle(skin, THREE.SRGBColorSpace);
  const l = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  const wf = A.wrongFace;
  const g = (x: number): number => Math.min(1, (x + (l - x) * wf.desaturate) * wf.lighten);
  const wrong = new THREE.Color(g(c.r), g(c.g), g(c.b));
  return {
    ...o.colours,
    skin,
    hair: o.colours.hair ?? hairs[(seed >>> 8) % hairs.length],
    skin_wrong: `#${wrong.getHexString(THREE.SRGBColorSpace)}`,
  };
}

/** Clone every material whose slot has a colour, recoloured; returns the clones (the caller owns and disposes them). */
export function recolour(root: THREE.Object3D, colours: Record<string, string | undefined>): THREE.Material[] {
  const owned: THREE.Material[] = [];
  const cloned = new Map<THREE.Material, THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const next = mats.map((mat) => {
      const hex = colours[slotName(mat).replace(/^M_/, '')];
      if (!hex) return mat;
      let c = cloned.get(mat);
      if (!c) {
        c = mat.clone();
        (c as THREE.MeshStandardMaterial).color?.setStyle(hex, THREE.SRGBColorSpace);
        cloned.set(mat, c);
        owned.push(c);
      }
      return c;
    });
    mesh.material = Array.isArray(mesh.material) ? next : next[0];
  });
  return owned;
}

/** Who wears the face: a player (normal face for everyone) or the Guest in 214 (normal face to the eye, wrong to the lens). */
export type FaceMode = 'player' | 'impostor';

function wrap(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _fwd = new THREE.Vector3(), _up = new THREE.Vector3();
// the look frame must not share temporaries with hangArm (solved for the other hand in the same loop)
const _lookF = new THREE.Vector3(), _lookU = new THREE.Vector3(), _lookL = new THREE.Vector3();
const _pole = new THREE.Vector3(), _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion(), _qc = new THREE.Quaternion();
const _armDir = new THREE.Vector3();
const _qBlend = new THREE.Quaternion(), _vBlend = new THREE.Vector3();
const POLE_REST_ARM = new THREE.Vector3(0, 0, -1);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const ANIM_ARM_DOWN = RIG.armDownDeg * DEG;
const ARM_DOWN_REF = new THREE.Vector3(-Math.sin(ANIM_ARM_DOWN), -Math.cos(ANIM_ARM_DOWN), 0);

/** downed body height per set of visible parts (the calibration depends only on the geometry, not the instance) */
const DOWNED_LIFT = new Map<string, number>();

export class HumanoidView {
  static load(): Promise<void> { return loadAvatarAssets(); }

  readonly root: THREE.Group;
  readonly body: AvatarBody;
  /** the head meshes (CHR_survivor_face_normal / _wrong: textured head + eyes); layers follow setFaceMode() */
  readonly faces: { normal: THREE.Object3D | null; wrong: THREE.Object3D | null };
  private outfitDef: OutfitDef;
  /** the outfit currently worn (setOutfit() changes it) */
  get outfit(): OutfitDef { return this.outfitDef; }
  /** called on every footfall (side), from the same cycle that moves the feet: use it for remote footstep sounds */
  onFootstep: ((side: Side) => void) | null = null;
  /** gait style upgrade thresholds (anim.json styleBySpeed), per instance */
  readonly style = { ...A.styleBySpeed };

  private readonly state: HumanoidState = {
    gait: 'idle', stance: 'stand', life: 'alive', speed: 0, yaw: 0, pitch: 0, flashlight: false, camcorder: false, hidden: false,
  };
  private readonly anchorObj: Record<Side, THREE.Object3D>;
  private readonly flashItem: THREE.Object3D;
  private readonly camItem: THREE.Object3D;
  private readonly flashTip: THREE.Vector3;
  private ownedMaterials: THREE.Material[] = [];
  private partsKey: string;
  /** the GLB materials of every mesh before any recolouring (setOutfit starts from these) */
  private readonly baseMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private faceMode: FaceMode = 'player';
  private crouch = 0;
  private pitch = 0;
  /** body yaw (root); null until the first update. The look yaw minus this is the upper-body twist. */
  private bodyYaw: number | null = null;
  private turning = false;
  private downedHeadYaw = 0;
  private lastMode: 'alive' | 'downed' | 'hidden' | null = null;
  /** life-mode transition (fall / get up): the pose it starts from and its progress */
  private readonly blend = { from: {} as Record<BoneName, THREE.Quaternion>, off: new THREE.Vector3(), t: Infinity, dur: 0 };
  private readonly lastPose = { D: {} as Record<BoneName, THREE.Quaternion>, off: new THREE.Vector3(), valid: false };
  private seed: number;

  /**
   * @param outfit unlocks.json outfit id
   * @param variant per-player seed (skin and hair when the outfit gives none)
   * @param opts.maxLegalSpeed the fastest this body really moves (m/s); faster root motion is a teleport. Default: a
   *   survivor's run x the net speed tolerance (the Guest in 214 passes its monster speed).
   */
  constructor(outfit: string, variant: string | number = outfit, opts: { maxLegalSpeed?: number } = {}) {
    this.body = new AvatarBody('CHR_survivor', 'survivor', GAITS.idle, LIMITS, opts.maxLegalSpeed ?? MAX_LEGAL_SPEED);
    this.root = this.body.root;
    this.outfitDef = resolveOutfit(outfit);
    this.seed = typeof variant === 'number' ? variant >>> 0 : hashString(variant);
    this.partsKey = [...new Set(this.outfitDef.parts)].sort().join(',');
    let normal: THREE.Object3D | null = null, wrong: THREE.Object3D | null = null;
    this.body.model.traverse((o) => {
      const n = (o.userData as { name?: string }).name;
      if (n === 'CHR_survivor_face_normal') normal = o;
      if (n === 'CHR_survivor_face_wrong') wrong = o;
      const m = o as THREE.Mesh;
      if (m.isMesh) this.baseMaterials.set(m, m.material);
    });
    this.faces = { normal, wrong };
    // each face mesh is a whole head (skull, face, ears, neck): it casts the head's shadow. Exactly one of the two is
    // on any camera's layers (setFaceMode), and three draws a shadow caster only when the camera sees its layer.
    for (const f of [normal, wrong] as (THREE.Object3D | null)[]) f?.traverse((o) => { o.castShadow = true; });
    this.applyOutfit();
    this.setFaceMode('player');
    const rig = this.body.rig;
    this.anchorObj = { L: new THREE.Object3D(), R: new THREE.Object3D() };
    for (const s of SIDES) {
      const a = this.anchorObj[s];
      a.name = `ANCHOR_hand_${s}`;
      rig.anchorLocal(sb('hand', s), this.body.anchors[s]).decompose(a.position, a.quaternion, a.scale);
      rig.bone(sb('hand', s)).add(a);
    }
    const fl = cloneHeld('HELD_flashlight');
    this.flashItem = fl.obj;
    this.flashTip = fl.tip;
    this.camItem = cloneHeld('HELD_camcorder').obj;
    for (const item of [this.flashItem, this.camItem]) item.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = true; });
    this.anchorObj.R.add(this.flashItem);
    this.anchorObj.L.add(this.camItem);
    this.body.resample();
    this.body.gait.onStep = (side) => this.onFootstep?.(side);
    this.root.add(bodyContact(LAYER.WORLD));
    this.update(0);
  }

  private applyOutfit(): void {
    const o = this.outfitDef;
    const parts = new Set(o.parts);
    for (const [mesh, mat] of this.baseMaterials) mesh.material = mat;
    for (const m of this.ownedMaterials) m.dispose();
    // only GLB NODES carry userData.name; a multi-material part is a group whose primitive children are named
    // '<node>_1', '_2' (GLTFLoader) and must inherit the group's visibility, not be matched themselves
    this.body.model.traverse((obj) => {
      const name = (obj.userData as { name?: string }).name;
      const m = name ? /^CHR_survivor_part_(\w+)$/.exec(name) : null;
      if (m) obj.visible = parts.has(m[1]);
    });
    this.ownedMaterials = recolour(this.body.model, outfitColours(o, this.seed));
  }

  /**
   * Change the worn outfit in place (same root, bones and pose): the Guest in 214 takes another survivor's look.
   * Parts and colours are rebuilt from the GLB materials; the previous clones are disposed.
   */
  setOutfit(outfit: string, variant: string | number = outfit): void {
    this.outfitDef = resolveOutfit(outfit);
    this.seed = typeof variant === 'number' ? variant >>> 0 : hashString(variant);
    this.partsKey = [...new Set(this.outfitDef.parts)].sort().join(',');
    this.applyOutfit();
  }

  /**
   * 'player': the normal face on WORLD (everyone, eye and camcorder), the wrong face hidden.
   * 'impostor' (the Guest in 214): the normal face on EYE_ONLY, the wrong face (black hollows, the too-wide smile) on
   * CAM_ONLY, so only the camcorder shows what it is.
   */
  setFaceMode(mode: FaceMode): void {
    this.faceMode = mode;
    const { normal, wrong } = this.faces;
    if (normal) { setLayer(normal, mode === 'impostor' ? LAYER.EYE_ONLY : LAYER.WORLD); normal.visible = true; }
    if (wrong) { setLayer(wrong, LAYER.CAM_ONLY); wrong.visible = mode === 'impostor'; }
  }

  get faceModeNow(): FaceMode { return this.faceMode; }

  setState(s: HumanoidState): void {
    const d = this.state;
    d.gait = s.gait; d.stance = s.stance; d.life = s.life; d.speed = s.speed; d.yaw = s.yaw; d.pitch = s.pitch;
    d.flashlight = s.flashlight; d.camcorder = s.camcorder; d.hidden = s.hidden;
  }

  /** Object attached to the hand bone: +Z = held item forward (beam / lens), +Y = up, origin = grip. */
  handAnchor(side: 'L' | 'R'): THREE.Object3D { return this.anchorObj[side]; }

  /**
   * For render's Flashlight.attachTo(obj, offset, aim): the lens (held.glb ANCHOR_light_flashlight) in the right-hand
   * anchor's space, aiming along the anchor's +Z.
   */
  flashlightMount(): { obj: THREE.Object3D; offset: THREE.Vector3; aim: THREE.Vector3 } {
    return { obj: this.anchorObj.R, offset: this.flashTip.clone(), aim: new THREE.Vector3(0, 0, 1) };
  }

  /** world-space eye point (midpoint between the eyes) */
  eyeWorld(out = new THREE.Vector3()): THREE.Vector3 {
    return this.body.eye(out).applyMatrix4(this.body.model.matrixWorld);
  }

  /** current body yaw (root facing, Intent convention); the look yaw is the state's */
  get facingYaw(): number { return this.bodyYaw ?? this.state.yaw; }

  update(dt: number): void {
    const s = this.state;
    const b = this.body;
    const hidden = s.hidden || s.life === 'spectator' || s.life === 'escaped';
    const mode = hidden ? 'hidden' : s.life === 'downed' ? 'downed' : 'alive';
    b.model.visible = !hidden;
    if (mode !== this.lastMode) {
      // pose discontinuity: the feet re-plant; out of hiding the body faces the look
      b.resetFeet();
      if (this.lastMode === 'hidden' || this.bodyYaw === null) this.bodyYaw = s.yaw;
      this.turning = false;
      // falling down / getting up: blend from the last drawn pose (downed.fallS / riseS), lowest point kept on the floor
      const dur = mode === 'downed' ? A.downed.fallS : A.downed.riseS;
      const visibleBoth = (this.lastMode === 'alive' || this.lastMode === 'downed') && mode !== 'hidden';
      this.blend.t = visibleBoth && this.lastPose.valid && dur > 0 ? 0 : Infinity;
      this.blend.dur = dur;
      if (this.blend.t === 0) {
        for (const bn of BONE_NAMES) this.blend.from[bn] = (this.blend.from[bn] ?? new THREE.Quaternion()).copy(this.lastPose.D[bn]);
        this.blend.off.copy(this.lastPose.off);
      }
      this.lastMode = mode;
    }
    if (hidden) {
      this.bodyYaw = s.yaw;
      b.setYaw(s.yaw);
      b.trackVelocity(dt, 0);
      return;
    }
    this.updateBodyYaw(dt, mode === 'downed');
    b.setYaw(this.bodyYaw!);
    b.trackVelocity(dt, s.speed);
    b.time += dt;
    if (mode === 'downed') this.poseDowned(dt);
    else this.poseAlive(dt);
    this.applyBlend(dt);
    const rig = b.rig;
    for (const bn of BONE_NAMES) (this.lastPose.D[bn] ??= new THREE.Quaternion()).copy(rig.D[bn]);
    this.lastPose.off.copy(rig.pelvisOffset);
    this.lastPose.valid = true;
  }

  /** transition progress 0..1 into the current life mode (1 = settled); tests and debug read it */
  get transition(): number { return Math.min(1, this.blend.t / Math.max(1e-6, this.blend.dur)); }

  /**
   * Blend from the pose drawn when the life mode changed to the pose computed this frame. Every bone slerps (model
   * space), the pelvis offset lerps, then the whole body is moved vertically so its lowest point (skinned vertices and
   * held items) sits at downed.clearance: a falling or rising body always touches the floor, never dips under it.
   */
  private applyBlend(dt: number): void {
    const bl = this.blend;
    if (!(bl.t < bl.dur)) return;
    bl.t += dt;
    const k = smoothstep(0, 1, Math.min(1, bl.t / bl.dur));
    const b = this.body, rig = b.rig;
    for (const bn of BONE_NAMES) rig.D[bn].slerpQuaternions(bl.from[bn], _qBlend.copy(rig.D[bn]), k);
    rig.pelvisOffset.lerpVectors(bl.off, _vBlend.copy(rig.pelvisOffset), k);
    b.commit();
    rig.pelvisOffset.y += A.downed.clearance - b.lowestModelY();
    b.commit();
  }

  /**
   * Alive: the body follows the look yaw (fast while moving; standing, only once the twist passes the dead band),
   * never more than maxTwistDeg behind. Downed: the body keeps the yaw it fell with (looking around turns the head
   * only); while dragged it turns to lead head-first along the motion.
   */
  private updateBodyYaw(dt: number, downed: boolean): void {
    const s = this.state, b = this.body, T = A.turn;
    let yaw = this.bodyYaw ?? s.yaw;
    if (downed) {
      const d = A.downed;
      const drag = smoothstep(d.dragSpeed[0], d.dragSpeed[1], Math.hypot(b.velWorld.x, b.velWorld.z));
      if (drag > 0) {
        const target = Math.atan2(-b.velWorld.x, -b.velWorld.z);
        yaw += wrap(target - yaw) * (1 - Math.exp(-d.dragTurnRate * drag * dt));
      }
      const head = clamp(wrap(s.yaw - yaw), -d.headYawMaxDeg * DEG, d.headYawMaxDeg * DEG);
      this.downedHeadYaw = approach(this.downedHeadYaw, head, d.headYawRate, dt);
      this.bodyYaw = wrap(yaw);
      return;
    }
    this.downedHeadYaw = 0;
    let tw = wrap(s.yaw - yaw);
    if (b.speed > this.style.walkAbove) {
      this.turning = false;
      yaw += tw * (1 - Math.exp(-T.alignRateMoving * dt));
    } else {
      if (Math.abs(tw) > T.idleDeadbandDeg * DEG) this.turning = true;
      if (this.turning) {
        yaw += tw * (1 - Math.exp(-T.alignRateIdle * dt));
        if (Math.abs(wrap(s.yaw - yaw)) < T.idleDoneDeg * DEG) this.turning = false;
      }
    }
    tw = wrap(s.yaw - yaw);
    const max = T.maxTwistDeg * DEG;
    if (Math.abs(tw) > max) yaw = s.yaw - Math.sign(tw) * max;
    this.bodyYaw = wrap(yaw);
  }

  private gaitFor(s: HumanoidState): GaitParams {
    const sp = this.body.speed, st = this.style;
    let g: keyof typeof GAITS = GAITS[s.gait] ? s.gait : 'walk';
    if (g === 'idle' && sp > st.walkAbove) g = 'walk';
    // a speed the declared gait cannot step (corrections, interpolation) takes the faster style
    if (g !== 'run' && sp > st.runAbove) g = 'run';
    return GAITS[g];
  }

  private poseAlive(dt: number): void {
    const s = this.state, b = this.body, rig = b.rig;
    this.crouch = approach(this.crouch, s.stance === 'crouch' ? 1 : 0, ANIM.smoothing.crouchRate, dt);
    this.pitch = approach(this.pitch, clamp(s.pitch, -A.look.maxDownDeg * DEG, A.look.maxUpDeg * DEG), ANIM.smoothing.lookRate, dt);
    const c = this.crouch;
    b.stepGait(dt, this.gaitFor(s), 1 + (A.crouch.reachScale - 1) * c, c, A.crouch.periodFloor);
    const g = b.params, k = b.gait.activity, t = b.time;
    const phase2 = Math.sin(2 * Math.PI * (b.gait.phase * 2 - g.duty));
    // +1 when the left foot is forward, -1 when the right one is
    const legSwing = 0.5 * (b.gait.forwardness('L', g) - b.gait.forwardness('R', g));
    // upper-body twist: look yaw relative to the body, spread over spine, chest, neck and head (shares sum to 1)
    const tw = wrap(s.yaw - this.facingYaw);

    rig.reset();
    // pelvis: yaw toward the forward leg, roll, sway, idle weight shift
    const idleK = 1 - k;
    const sway = A.idleSway;
    const swayPhase = Math.sin((2 * Math.PI * t) / sway.period);
    const pelvisYaw = -g.pelvisYaw * DEG * k * legSwing;
    const pelvisRoll = g.pelvisRoll * DEG * k * phase2 + sway.pelvisRollDeg * DEG * idleK * swayPhase;
    rig.rel('pelvis', qY(pelvisYaw, _q).multiply(qZ(pelvisRoll, _qa)));
    rig.pelvisOffset.x = g.sway * k * Math.cos(2 * Math.PI * (b.gait.phase - g.duty / 2)) + sway.pelvisX * idleK * swayPhase;

    // spine: lean with speed and crouch, counter-rotate the chest, breathe, twist toward the look
    const lean = (g.lean + A.crouch.lean * c) * DEG;
    const br = A.breath;
    const breathAmp = 1 + (br.runFactor - 1) * clamp(b.speed / TUNING.player.speedRun, 0, 1);
    const breath = Math.sin((2 * Math.PI * t) / (br.period / breathAmp));
    // pelvis height: crouch puts the eye at tuning.player.eyeCrouch (same number as the first-person camera), measured
    // with the torso leaning but the head level, so looking up or down does not change how deep the body crouches
    rig.pelvisOffset.y = 0;
    this.torso(tw, lean, pelvisYaw, 0, 0);
    const eye0 = b.eye(_v).y;
    const crouchDy = TUNING.player.eyeCrouch - eye0;
    const p = this.pitch;
    this.torso(tw, lean, pelvisYaw, p, br.chestDeg * DEG * breath * breathAmp);
    for (const sd of SIDES) rig.rel(sb('shoulder', sd), qZ(sideSign(sd) * (br.shoulderRise * breath * breathAmp / rig.shoulderLength), _q));
    rig.pelvisOffset.y = crouchDy * c + g.bob * k * g.bobSign * Math.cos(2 * Math.PI * (b.gait.phase * 2 - g.duty));

    b.legsPass({
      halfWidth: g.stanceHalfWidth + (A.crouch.stanceHalfWidth - g.stanceHalfWidth) * c,
      reachScale: 1, kneeOut: g.kneePole + A.crouch.kneeSpread * c, maxReach: A.legReach,
    });

    // arms: the look frame in model space (pitch, and the yaw the body has not caught up with yet)
    const fwd = _lookF.set(Math.sin(tw) * Math.cos(p), Math.sin(p), Math.cos(tw) * Math.cos(p));
    const up = _lookU.set(-Math.sin(tw) * Math.sin(p), Math.cos(p), -Math.cos(tw) * Math.sin(p));
    const left = _lookL.set(Math.cos(tw), 0, -Math.sin(tw));
    for (const sd of SIDES) {
      const aiming = sd === 'R' ? s.flashlight : s.camcorder;
      if (aiming) {
        const cfg = sd === 'R' ? A.flashlight : A.camcorder;
        const base = sd === 'R' ? rig.joint(sb('upperarm', sd)) : b.eye(_v2);
        _v.copy(base).addScaledVector(fwd, cfg.fwd).addScaledVector(up, -cfg.down).addScaledVector(left, cfg.side);
        b.guardHand(sd, _v, b.anchors[sd].pos.distanceTo(b.rig.restPos[sb('hand', sd)]));
        vec(cfg.elbowPole, _pole);
        _pole.x *= sideSign(sd); // config x = outward
        _pole.applyAxisAngle(AXIS_Y, tw);
        solveArmToAnchor(rig, sd, b.anchors[sd], _v, fwd, up, _pole);
      } else {
        this.hangArm(sd, k, legSwing);
      }
    }
    this.flashItem.visible = true;
    this.camItem.visible = true;
    b.commit();
  }

  /** spine/chest/neck/head: twist toward the look (tw), lean, pelvis counter-yaw, look pitch p, breathing (rad) */
  private torso(tw: number, lean: number, pelvisYaw: number, p: number, breath: number): void {
    const rig = this.body.rig, T = A.turn, SP = A.spine;
    rig.rel('spine', qY(tw * T.twistSpine, _qc).multiply(qX(lean * SP.leanSpine, _q)).multiply(qY(-pelvisYaw * SP.pelvisYawSpine, _qb)));
    rig.rel('chest', qY(tw * T.twistChest, _qc).multiply(qX(lean * SP.leanChest - p * A.look.chest + breath, _q))
      .multiply(qY(-pelvisYaw * SP.pelvisYawChest, _qb)));
    rig.rel('neck', qY(tw * T.twistNeck, _qc).multiply(qX(-lean * SP.counterNeck - p * A.look.neck, _q)));
    rig.rel('head', qY(tw * T.twistHead, _qc).multiply(qX(-lean * SP.counterHead - p * A.look.head, _q)));
  }

  /** relaxed arm, swinging opposite to the same-side leg, the held item pointing forward-down */
  private hangArm(sd: Side, k: number, legSwing: number): void {
    const b = this.body, rig = b.rig, g = b.params, ac = A.arm;
    const sh = rig.joint(sb('upperarm', sd));
    const L = rig.restPos[sb('forearm', sd)].distanceTo(rig.restPos[sb('upperarm', sd)]) +
      rig.restPos[sb('hand', sd)].distanceTo(rig.restPos[sb('forearm', sd)]);
    const swing = g.armSwing * DEG * k * (sd === 'L' ? -legSwing : legSwing);
    // hanging direction in the chest's frame, swung about the shoulder's lateral axis
    _armDir.set(sideSign(sd) * ac.hangOut, -1, ac.hangFwd).normalize().applyQuaternion(qX(-swing, _q));
    _armDir.applyQuaternion(rig.D.chest);
    _v2.copy(sh).addScaledVector(_armDir, L * ac.hangReach);
    b.guardHand(sd, _v2);
    vec(ac.elbowPole, _pole);
    _pole.x *= sideSign(sd);
    _pole.applyQuaternion(rig.D.chest);
    rig.solveLimb(sb('upperarm', sd), sb('forearm', sd), sb('hand', sd), _v2, _pole, POLE_REST_ARM, 0.999);
    // hand: item forward tipped down, follows the swing
    const pitchDown = (sd === 'L' ? ac.hangItemPitchDegL : ac.hangItemPitchDegR) * DEG + swing * ac.itemSwingFollow;
    const f = _fwd.set(0, -Math.sin(pitchDown), Math.cos(pitchDown)).applyQuaternion(rig.D.chest);
    const u = _up.set(0, Math.cos(pitchDown), Math.sin(pitchDown)).applyQuaternion(rig.D.chest);
    alignQuat(b.anchors[sd].fwd, b.anchors[sd].up, f, u, rig.D[sb('hand', sd)]);
  }

  private poseDowned(dt: number): void {
    const b = this.body, d = A.downed;
    const t = b.time;
    // dragged (a downed player only moves when a monster drags them): arm reaching ahead, legs struggling a little
    const drag = smoothstep(d.dragSpeed[0], d.dragSpeed[1], b.speed);
    // calibrate once per set of parts: how high the pelvis must sit so the lying body rests on the floor (raise by
    // the worst penetration over the animation extremes until the lowest point sits at `clearance`)
    let lift = DOWNED_LIFT.get(this.partsKey);
    if (lift === undefined) {
      lift = 0;
      for (let it = 0; it < 6; it++) {
        let low = Infinity;
        for (const reach of [0, 1]) for (const crawl of [-1, 0, 1]) for (const breath of [-1, 1]) {
          this.layDowned(lift, reach, crawl, breath, 0);
          b.commit();
          low = Math.min(low, b.lowestModelY());
        }
        const corr = d.clearance - low;
        lift += corr;
        if (Math.abs(corr) < 1e-4) break;
      }
      DOWNED_LIFT.set(this.partsKey, lift);
    }
    const crawlPhase = (t / d.crawlPeriod) % 1;
    const reach = (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / d.reachPeriod)) * (1 - drag) + drag;
    const breath = Math.sin((2 * Math.PI * t) / A.breath.period);
    this.layDowned(lift, reach, drag * d.dragStruggle * Math.sin(2 * Math.PI * crawlPhase), breath, this.downedHeadYaw);
    void dt;
    b.commit();
  }

  /** Prone, head up, left arm reaching forward, right hand (flashlight) on the floor by the head. */
  private layDowned(lift: number, reach01: number, crawl: number, breath: number, headYaw: number): void {
    const b = this.body, rig = b.rig, d = A.downed;
    rig.reset();
    rig.rel('pelvis', qX(d.bodyPitchDeg * DEG, _q));
    rig.pelvisOffset.set(0, lift - rig.restPos.pelvis.y, d.pelvisZ);
    rig.rel('spine', qX(d.spineDeg * DEG, _q));
    rig.rel('chest', qX((d.chestDeg + d.breathDeg * breath) * DEG, _q));
    rig.rel('neck', qX(d.neckDeg * DEG, _q));
    // looking around: turn about the vertical (heights do not change, so the calibration holds)
    rig.D.neck.premultiply(qY(headYaw * d.headYawNeck, _q));
    rig.rel('head', qX(d.headDeg * DEG, _q));
    rig.D.head.premultiply(qY(headYaw * (1 - d.headYawNeck), _q));
    for (const sd of SIDES) {
      rig.follow(sb('shoulder', sd));
      const knee = (d.kneeDeg + d.crawlKneeDeg * Math.max(0, crawl * sideSign(sd))) * DEG;
      rig.rel(sb('thigh', sd), qZ(sideSign(sd) * d.legSpreadDeg * DEG, _q));
      rig.rel(sb('shin', sd), qX(knee, _q));
      rig.rel(sb('foot', sd), qX(d.footDeg * DEG, _q));
      rig.follow(sb('toe', sd));
    }
    // left: palm down, fingers ahead, reaching forward; the wrist height comes from the hand's own vertices so the
    // fingers rest on the floor, not in it
    const a = _v2.copy(rig.restPos.hand_L).sub(rig.restPos.forearm_L);
    alignQuat(a, ARM_DOWN_REF, vec(d.reachHandFwd, _fwd), vec(d.reachHandUp, _up), rig.D.hand_L);
    const reachL = vec(d.reachHand, _v);
    reachL.y = d.clearance - rig.lowestRel('hand_L', rig.D.hand_L) + d.reachLift * reach01;
    reachL.z += d.crawlReach * crawl;
    vec(d.reachElbowPole, _pole);
    const keep = _qa.copy(rig.D.hand_L);
    rig.solveLimb('upperarm_L', 'forearm_L', 'hand_L', reachL, _pole, POLE_REST_ARM, 0.995);
    rig.D.hand_L.copy(keep);
    // right: flashlight on the floor by the head, pointing ahead; grip height from the fist's own vertices
    const restR = vec(d.restHand, _v2);
    restR.z -= d.crawlReach * crawl;
    vec(d.restElbowPole, _pole);
    vec(d.flashFwd, _fwd).normalize();
    _up.set(0, 1, 0);
    alignQuat(b.anchors.R.fwd, b.anchors.R.up, _fwd, _up, _qb);
    restR.y = Math.max(restR.y, d.clearance - rig.lowestRel('hand_R', _qb, b.anchors.R.pos));
    solveArmToAnchor(rig, 'R', b.anchors.R, restR, _fwd, _up, _pole);
    this.camItem.visible = false;
    this.flashItem.visible = true;
  }

  /** Lowest skinned vertex (and held items) in world space; Infinity while hidden. */
  lowestPointY(): number {
    if (!this.body.model.visible || !this.root.visible) return Infinity;
    return this.body.lowestY();
  }

  dispose(): void {
    this.body.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedMaterials.length = 0;
  }
}
