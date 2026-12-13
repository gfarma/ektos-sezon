// LightPool: every dynamic light of a round, created ONCE (SPEC "Lights": three.js recompiles every material when
// the number of lights changes). Never toggles light.visible, never adds/removes a light; only intensity changes.
//   local      Flashlight with shadow (quality.shadowMap) + cookie
//   remote 0-2 Flashlight, shadow only if quality.remoteShadows (fixed for the preset)
//   ir         SpotLight for the camcorder's night vision (no shadow, no cookie). Gated by the camera mode at render
//              time: it only shines in a frame rendered through a camcorder or hunter camera, so setIR(true) can
//              never flood the naked-eye view with white light (e.g. while the camcorder is still being raised).
//   points     quality.lightPool PointLights, re-assigned every lights.assignIntervalS to the nearest working /
//              flickering fixtures (optionally only those not behind a wall: setOcclusion), cross-faded (a slot fades
//              out before it jumps to another fixture: no pops). A fixture is served by at most ONE slot.
// Fixture flicker comes from flicker.ts fixtureFlicker(), the same function the level view uses for the emissive
// tube so the glow and the light agree.
import * as THREE from 'three';
import { TUNING, type QualityPreset } from '../core/config';
import type { ICollisionWorld } from '../level/api';
import type { LightMode, Vec3 } from '../sim/types';
import { Flashlight, createFlashlightCookie, flashlightConeDeg } from './flashlight';
import { fixtureFlicker, flickerSeed } from './flicker';
import { cameraModeOf } from './layers';
import RCFG from './render.json';

/** Structurally identical to level/view.ts FixtureInfo (kept local so render does not depend on level/view). */
export interface FixtureLike {
  id: string;
  pos: Vec3;
  color: number;
  intensity: number;
  range: number;
  mode: LightMode;
  kind?: string;
}

/** What LightPool.setOcclusion needs: level/collision.ts CollisionWorld satisfies it. */
export type OcclusionTest = Pick<ICollisionWorld, 'lineOfSight'>;

interface FixtureState { f: FixtureLike; seed: number }

interface Slot {
  light: THREE.PointLight;
  cur: FixtureState | null;
  next: FixtureState | null;
  /** cur is one of the desired fixtures and this slot is the one serving it (fade in / stay lit). */
  held: boolean;
  weight: number;
}

export interface PoolSlotInfo { slot: number; fixture: string | null; next: string | null; weight: number; intensity: number }

const L = RCFG.lights;
const FL = RCFG.flashlight;

/** Camera modes in which the IR illuminator may shine (camcorder night vision; the Hunt-mode monster's dark sight). */
function irAllowed(camera: THREE.Camera): boolean {
  const m = cameraModeOf(camera);
  return m === 'camcorder' || m === 'hunter';
}

export class LightPool {
  readonly local: Flashlight;
  readonly ir: THREE.SpotLight;
  private readonly scene: THREE.Scene;
  private readonly remotes: Flashlight[];
  private readonly slots: Slot[];
  private fixtures = new Map<string, FixtureState>();
  private assignTimer = 0;
  private clock = 0;
  private irOn = false;
  private irFollow: THREE.Object3D | null = null;
  private occlusion: OcclusionTest | null = null;
  private losTests = 0;
  private warned = new Set<string>();
  private readonly tmp = new THREE.Vector3();
  private readonly eye = { x: 0, y: 0, z: 0 };
  private readonly probe = { x: 0, y: 0, z: 0 };
  private readonly target = { x: 0, y: 0, z: 0 };
  private readonly prevBeforeRender: THREE.Scene['onBeforeRender'];
  private readonly onBeforeRender: THREE.Scene['onBeforeRender'];

  constructor(scene: THREE.Scene, quality: QualityPreset) {
    this.scene = scene;
    const E = TUNING.equipment;
    const cookie = createFlashlightCookie();
    const color = new THREE.Color(FL.color).getHex();
    this.local = new Flashlight({
      intensity: E.flashlight.intensity, distance: E.flashlight.distance, angleDeg: flashlightConeDeg(E.flashlight.angleDeg),
      penumbra: FL.spillPenumbra, decay: E.flashlight.decay, color,
      shadow: true, shadowMapSize: quality.shadowMap, cookie, volumetric: quality.lightShafts, seed: 1,
    });
    this.local.addTo(scene);
    this.remotes = [0, 1, 2].map((i) => {
      const f = new Flashlight({
        intensity: E.flashlight.remoteIntensity, distance: E.flashlight.distance, angleDeg: flashlightConeDeg(E.flashlight.angleDeg),
        penumbra: FL.spillPenumbra, decay: E.flashlight.decay, color,
        shadow: quality.remoteShadows, shadowMapSize: FL.remoteShadowMap, cookie, volumetric: quality.lightShafts, seed: 2 + i,
      });
      f.addTo(scene);
      return f;
    });

    const ir = new THREE.SpotLight(0xffffff, 0, E.ir.distance, THREE.MathUtils.degToRad(E.ir.angleDeg), E.ir.penumbra, E.ir.decay);
    ir.castShadow = false;
    ir.name = 'CamcorderIR';
    scene.add(ir, ir.target);
    this.ir = ir;

    this.slots = [];
    for (let i = 0; i < quality.lightPool; i++) {
      const p = new THREE.PointLight(0xffffff, 0, 1, L.fixtureDecay);
      p.castShadow = quality.fixtureShadows;
      p.name = `PoolLight${i}`;
      scene.add(p);
      this.slots.push({ light: p, cur: null, next: null, held: false, weight: 0 });
    }

    // IR gate at render time (WebGLRenderer calls scene.onBeforeRender before it collects the lights), with the
    // camera the frame is actually rendered through: no frame of lag whatever order the caller sets modes in.
    this.prevBeforeRender = scene.onBeforeRender;
    const prev = this.prevBeforeRender;
    this.onBeforeRender = (...args: Parameters<THREE.Scene['onBeforeRender']>): void => {
      prev.apply(scene, args);
      this.ir.intensity = this.irOn && irAllowed(args[2]) ? TUNING.equipment.ir.intensity : 0;
    };
    scene.onBeforeRender = this.onBeforeRender;
  }

  remote(i: 0 | 1 | 2): Flashlight {
    return this.remotes[i];
  }

  /** Point the local flashlight and the IR light out of the camera (render.json flashlight.offset). */
  attachToCamera(camera: THREE.Camera): void {
    const o = FL.offset;
    this.local.attachTo(camera, { x: o[0], y: o[1], z: o[2] });
    this.irFollow = camera;
  }

  /**
   * Request the camcorder IR illuminator (camcorder raised with night vision, or the Hunt-mode monster's dark sight).
   * It only actually lights frames rendered in 'camcorder' or 'hunter' camera mode (see the header).
   */
  setIR(on: boolean): void { this.irOn = on; }

  /**
   * Line-of-sight test for fixture selection (pass the level's CollisionWorld; null = nearest fixtures regardless of
   * walls). Pool lights cast no shadows, so without it a fixture in the next room lights this room through the wall.
   */
  setOcclusion(test: OcclusionTest | null): void {
    this.occlusion = test;
    this.assignTimer = 0;
  }

  /** Line-of-sight rays cast by the last reassign (debug overlay / cost checks). */
  get lastLosTests(): number { return this.losTests; }

  /**
   * The fixtures of the level (LevelView.fixtures()). Call again whenever a fixture changes mode (light events):
   * state is kept per id, so re-sending the list never pops a light.
   */
  setFixtures(list: FixtureLike[]): void {
    const next = new Map<string, FixtureState>();
    for (const f of list) {
      const prev = this.fixtures.get(f.id);
      if (prev) { prev.f = f; next.set(f.id, prev); } else next.set(f.id, { f, seed: flickerSeed(f.id) });
    }
    this.fixtures = next;
    this.assignTimer = 0; // reassign on the next update
  }

  setFixtureMode(id: string, mode: LightMode): void {
    const s = this.fixtures.get(id);
    if (s) { s.f = { ...s.f, mode }; this.assignTimer = 0; }
  }

  /** Quality change between rounds: shadow sizes only. The pool size (quality.lightPool) is fixed per LightPool. */
  setQuality(q: QualityPreset): void {
    this.local.setShadow(true, q.shadowMap);
    for (const r of this.remotes) r.setShadow(q.remoteShadows, FL.remoteShadowMap);
  }

  /** Can the viewer's surroundings receive this fixture's light (not on the far side of a wall)? */
  private reaches(viewer: THREE.Vector3, s: FixtureState): boolean {
    const occ = this.occlusion;
    if (!occ) return true;
    const t = this.target;
    t.x = s.f.pos.x; t.y = s.f.pos.y - L.fixtureDrop; t.z = s.f.pos.z;
    const e = this.eye;
    e.x = viewer.x; e.y = viewer.y; e.z = viewer.z;
    this.losTests++;
    if (occ.lineOfSight(e, t)) return true;
    const p = this.probe; // at the light's height straight above the viewer: furniture below the ceiling does not block
    p.x = viewer.x; p.y = t.y; p.z = viewer.z;
    this.losTests++;
    return occ.lineOfSight(p, t);
  }

  private reassign(viewer: THREE.Vector3): void {
    const cands: Array<{ s: FixtureState; d: number }> = [];
    for (const s of this.fixtures.values()) {
      if (s.f.mode === 'off') continue;
      const dx = s.f.pos.x - viewer.x, dy = s.f.pos.y - viewer.y, dz = s.f.pos.z - viewer.z;
      cands.push({ s, d: dx * dx + dy * dy + dz * dz });
    }
    cands.sort((a, b) => a.d - b.d || (a.s.f.id < b.s.f.id ? -1 : 1));
    const n = this.slots.length;
    const want: FixtureState[] = [];
    this.losTests = 0;
    let tested = 0;
    for (const c of cands) {
      if (want.length >= n) break;
      if (this.occlusion) {
        if (tested >= L.occlusion.maxTests) break;
        tested++;
        if (!this.reaches(viewer, c.s)) continue;
      }
      want.push(c.s);
    }
    const desired = new Set(want.map((s) => s.f.id));

    // 1. Every slot forgets its pending jump; a desired fixture is held by at most one slot (the first that has it).
    //    Stale `next` values from earlier reassigns were how one fixture ended up in two slots at double intensity.
    const held = new Set<string>();
    const prevNext = new Map<Slot, FixtureState>();
    for (const sl of this.slots) {
      if (sl.next) prevNext.set(sl, sl.next);
      sl.next = null;
      const id = sl.cur?.f.id;
      sl.held = id !== undefined && desired.has(id) && !held.has(id);
      if (sl.held) held.add(id!);
    }
    // 2. Fixtures without a slot go to free slots: a slot that was already heading for the same fixture first
    //    (stable), then empty slots (no fade-out needed), then slots fading out of an unwanted fixture.
    const pending = want.filter((s) => !held.has(s.f.id));
    if (pending.length === 0) return;
    const take = (s: FixtureState): boolean => {
      const i = pending.indexOf(s);
      if (i < 0) return false;
      pending.splice(i, 1);
      return true;
    };
    for (const sl of this.slots) {
      const pn = prevNext.get(sl);
      if (!sl.held && pn && take(pn)) sl.next = pn;
    }
    for (const sl of this.slots) if (pending.length && !sl.held && !sl.next && sl.cur === null) sl.next = pending.shift()!;
    for (const sl of this.slots) if (pending.length && !sl.held && !sl.next) sl.next = pending.shift()!;
  }

  private place(sl: Slot, s: FixtureState): void {
    sl.cur = s;
    sl.held = true;
    sl.light.position.set(s.f.pos.x, s.f.pos.y - L.fixtureDrop, s.f.pos.z); // below the tube: no hot spot on the ceiling
    sl.light.color.setHex(s.f.color);
    sl.light.distance = s.f.range;
    sl.light.updateMatrixWorld();
  }

  /** The pool's own invariant (SPEC "Lights"): its lights stay in the scene and visible. Logged once, then repaired. */
  private audit(): void {
    for (const l of this.lights()) {
      if (l.visible && l.parent === this.scene) continue;
      const key = `${l.name}:${l.visible ? 'parent' : 'visible'}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        console.error(`LightPool: ${l.name} was ${l.visible ? 'removed from the scene' : 'hidden'} by someone else (recompiles every material); restoring it. Use intensity.`);
      }
      l.visible = true;
      if (l.parent !== this.scene) this.scene.add(l);
    }
  }

  /**
   * Per frame, before rendering. `time` = shared clock for flicker (pass the session's server time in co-op so every
   * client flickers the same tube the same way); defaults to an internal clock.
   */
  update(dt: number, viewerPos: THREE.Vector3, time?: number): void {
    this.clock += dt;
    const t = time ?? this.clock;
    this.assignTimer -= dt;
    if (this.assignTimer <= 0) {
      this.assignTimer = L.assignIntervalS;
      this.reassign(viewerPos);
      this.audit();
    }
    const step = L.fadePerS * dt;
    for (const sl of this.slots) {
      if (sl.next) {
        if (sl.cur === null || sl.weight <= 0) { this.place(sl, sl.next); sl.next = null; sl.weight = 0; }
        else sl.weight = Math.max(0, sl.weight - step);
      } else if (sl.cur && sl.held && sl.cur.f.mode !== 'off') {
        sl.weight = dt > 0 ? Math.min(1, sl.weight + step) : 1;
      } else if (sl.cur) {
        sl.weight = Math.max(0, sl.weight - step);
        if (sl.weight <= 0) { sl.cur = null; sl.held = false; }
      }
      const s = sl.cur;
      sl.light.intensity = s ? s.f.intensity * L.fixtureIntensityScale * fixtureFlicker(s.seed, s.f.mode, t) * sl.weight : 0;
    }

    this.local.update(dt, t);
    for (const r of this.remotes) r.update(dt, t);

    const E = TUNING.equipment.ir;
    if (this.irFollow) {
      const o = this.irFollow;
      o.updateWorldMatrix(true, false);
      this.ir.position.setFromMatrixPosition(o.matrixWorld);
      this.tmp.set(0, 0, -1).applyMatrix4(o.matrixWorld);
      this.ir.target.position.copy(this.tmp);
      this.ir.updateMatrixWorld();
      this.ir.target.updateMatrixWorld();
    }
    // Pre-gate with the followed camera's current mode (dust reads this before rendering); the render-time gate in
    // scene.onBeforeRender has the final word.
    const camOk = this.irFollow instanceof THREE.Camera ? irAllowed(this.irFollow) : true;
    this.ir.intensity = this.irOn && camOk ? E.intensity : 0;
  }

  /** Debug overlay (SPEC DELIVER 7): which fixture each pool light serves. */
  assignment(): PoolSlotInfo[] {
    return this.slots.map((sl, i) => ({
      slot: i, fixture: sl.cur?.f.id ?? null, next: sl.next?.f.id ?? null, weight: sl.weight, intensity: sl.light.intensity,
    }));
  }

  /** All lights the pool owns (for tests: the count must never change during a round). */
  lights(): THREE.Light[] {
    return [this.local.light, ...this.remotes.map((r) => r.light), this.ir, ...this.slots.map((s) => s.light)];
  }

  dispose(): void {
    if (this.scene.onBeforeRender === this.onBeforeRender) this.scene.onBeforeRender = this.prevBeforeRender;
    this.local.dispose();
    for (const r of this.remotes) r.dispose();
    this.ir.target.removeFromParent();
    this.ir.removeFromParent();
    this.ir.dispose();
    for (const s of this.slots) { s.light.removeFromParent(); s.light.dispose(); }
  }
}
