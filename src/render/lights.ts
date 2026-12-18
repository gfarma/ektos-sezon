// LightPool: every dynamic light of a round, created ONCE (SPEC "Lights": three.js recompiles every material when
// the number of lights changes). Never toggles light.visible, never adds/removes a light; only intensity changes.
//   local      Flashlight with shadow (quality.shadowMap) + cookie
//   remote 0-2 Flashlight, shadow only if quality.remoteShadows (fixed for the preset)
//   ir         SpotLight for the camcorder's night vision (no shadow, no cookie). Gated by the camera mode at render
//              time: it only shines in a frame rendered through a camcorder or hunter camera, so setIR(true) can
//              never flood the naked-eye view with white light (e.g. while the camcorder is still being raised).
//   ambient    ONE HemisphereLight (the level's constant fill), intensity 0 until setAmbient(): the level view no
//              longer builds its own, so the light set of a round is complete the moment the pool exists.
//   points     quality.lightPool PointLights, re-assigned every lights.assignIntervalS to the nearest ELIGIBLE working
//              / flickering fixtures, cross-faded (a slot fades out before it jumps to another fixture: no pops). A
//              fixture is served by at most ONE slot. Pool lights cast no shadows, so eligibility keeps them from
//              lighting a room through its wall (setVisibility): a fixture is eligible if it is in the viewer's room
//              and within its range (a long corridor wraps around rooms), or the viewer can see it. Minor kinds (render.json lights.minorKinds: exit signs, dim and small) only
//              get the slots that eligible working fixtures leave free.
// Fixture flicker comes from flicker.ts fixtureFlicker(), the same function the level view uses for the emissive
// tube so the glow and the light agree.
import * as THREE from 'three';
import { KIT, TUNING, type QualityPreset } from '../core/config';
import type { ICollisionWorld } from '../level/api';
import type { LevelLayout } from '../level/layout';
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
  /** Room id (layout LightDef.room). Without it the pool asks setVisibility's roomOf(pos). */
  room?: string;
}

/** What LightPool.setOcclusion needs: level/collision.ts CollisionWorld satisfies it. */
export type OcclusionTest = Pick<ICollisionWorld, 'lineOfSight'>;
/** Clear line between two points (walls and closed doors block): (a, b) => collision.lineOfSight(a, b). */
export type VisibilityFn = (from: Vec3, to: Vec3) => boolean;
/** Room id of a point, null outside every room: (p) => navGrid.zoneAt(p)?.room ?? null. */
export type RoomFn = (p: Vec3) => string | null;

/** Why the last reassign picked what it picked (debug overlay, tests). */
export interface PoolPickStats {
  /** fixtures not 'off' */
  candidates: number;
  /** eligible because they are in the viewer's room and within sameRoomRangeFrac of their range (no ray cast) */
  sameRoom: number;
  /** eligible because a ray reached them */
  seen: number;
  /** tested and rejected (behind a wall) */
  hidden: number;
  /** not tested: the maxTests budget ran out */
  untested: number;
  /** slots given to minor kinds (exit signs) */
  minor: number;
  viewerRoom: string | null;
}

interface FixtureState { f: FixtureLike; seed: number; minor: boolean; room: string | null | undefined }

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
const MINOR = new Set<string>(L.minorKinds);

/** RoomFn over a layout's cell grid (SPEC grid: cell = floor(x / CELL), floor(z / CELL)); null outside / 'void'. */
export function layoutRoomOf(layout: Pick<LevelLayout, 'w' | 'h' | 'cells'>): RoomFn {
  return (p) => {
    const cx = Math.floor(p.x / KIT.cell), cz = Math.floor(p.z / KIT.cell);
    if (cx < 0 || cz < 0 || cx >= layout.w || cz >= layout.h) return null;
    const c = layout.cells[cz * layout.w + cx];
    return c && c.zone !== 'void' ? c.room : null;
  };
}

/** The fixtures with their room from layout.lights (LightDef.room: exact for wall-mounted fixtures). */
export function withLayoutRooms<T extends FixtureLike>(list: readonly T[], layout: Pick<LevelLayout, 'lights'>): T[] {
  const rooms = new Map(layout.lights.map((l) => [l.id, l.room]));
  return list.map((f) => ({ ...f, room: rooms.get(f.id) ?? f.room }));
}

/** Camera modes in which the IR illuminator may shine (camcorder night vision; the Hunt-mode monster's dark sight). */
function irAllowed(camera: THREE.Camera): boolean {
  const m = cameraModeOf(camera);
  return m === 'camcorder' || m === 'hunter';
}

export class LightPool {
  readonly local: Flashlight;
  readonly ir: THREE.SpotLight;
  /** The round's ambient fill (setAmbient). Never hidden or removed: intensity 0 = none. */
  readonly ambient: THREE.HemisphereLight;
  private readonly scene: THREE.Scene;
  private readonly remotes: Flashlight[];
  private readonly slots: Slot[];
  private fixtures = new Map<string, FixtureState>();
  private assignTimer = 0;
  private clock = 0;
  private irOn = false;
  private irFollow: THREE.Object3D | null = null;
  private visible: VisibilityFn | null = null;
  private roomOf: RoomFn | null = null;
  private losTests = 0;
  private picks: PoolPickStats = { candidates: 0, sameRoom: 0, seen: 0, hidden: 0, untested: 0, minor: 0, viewerRoom: null };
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

    const amb = new THREE.HemisphereLight(0xffffff, 0xffffff, 0);
    amb.name = 'PoolAmbient';
    scene.add(amb);
    this.ambient = amb;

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
   * The level's ambient fill (floors.json view.ambient through LevelView.ambient()): sky colour, intensity, ground
   * colour (default: the sky colour, i.e. a flat ambient). Intensity only: free at any time (e.g. dimmed at closing).
   */
  setAmbient(sky: THREE.ColorRepresentation, intensity: number, ground?: THREE.ColorRepresentation): void {
    this.ambient.color.set(sky);
    this.ambient.groundColor.set(ground ?? sky);
    this.ambient.intensity = Math.max(0, intensity);
  }

  /**
   * Fixture eligibility (pool lights cast no shadows: without this, a fixture in the next room lights this room
   * through the wall). `visible(from, to)`: a clear line, e.g. (a, b) => collision.lineOfSight(a, b). `roomOf(p)`:
   * the room of a point, e.g. (p) => navGrid.zoneAt(p)?.room ?? null; a fixture in the viewer's room is eligible
   * without a ray. Pass null to go back to the nearest fixtures regardless of walls.
   */
  setVisibility(visible: VisibilityFn | null, roomOf: RoomFn | null = null): void {
    this.visible = visible;
    this.roomOf = roomOf;
    for (const s of this.fixtures.values()) s.room = undefined; // re-resolved with the new roomOf
    this.assignTimer = 0;
  }

  /** Wave-1 form of setVisibility (CollisionWorld or anything with lineOfSight), no room shortcut. */
  setOcclusion(test: OcclusionTest | null): void {
    this.setVisibility(test ? (a, b) => test.lineOfSight(a, b) : null, null);
  }

  /** What the last reassign picked and why (debug overlay, tests). */
  get lastPicks(): Readonly<PoolPickStats> { return this.picks; }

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
      const minor = f.kind !== undefined && MINOR.has(f.kind);
      if (prev) {
        const a = prev.f.pos, b = f.pos;
        if (prev.f.room !== f.room || a.x !== b.x || a.y !== b.y || a.z !== b.z) prev.room = undefined;
        prev.f = f;
        prev.minor = minor;
        next.set(f.id, prev);
      } else next.set(f.id, { f, seed: flickerSeed(f.id), minor, room: undefined });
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

  /** The fixture's room: its own `room`, else roomOf(pos) once (fixtures do not move), else null. */
  private fixtureRoom(s: FixtureState): string | null {
    if (s.room === undefined) s.room = s.f.room ?? (this.roomOf ? this.roomOf(s.f.pos) : null);
    return s.room;
  }

  /** Can the viewer see this fixture's light point (not on the far side of a wall)? At most two rays. */
  private reaches(viewer: THREE.Vector3, s: FixtureState): boolean {
    const vis = this.visible!;
    const t = this.target;
    t.x = s.f.pos.x; t.y = s.f.pos.y - L.fixtureDrop; t.z = s.f.pos.z;
    const e = this.eye;
    e.x = viewer.x; e.y = viewer.y; e.z = viewer.z;
    this.losTests++;
    if (vis(e, t)) return true;
    const p = this.probe; // at the light's height straight above the viewer: furniture below the ceiling does not block
    p.x = viewer.x; p.y = t.y; p.z = viewer.z;
    this.losTests++;
    return vis(p, t);
  }

  /**
   * Which fixtures the slots should serve: eligible ones (same room, or seen) nearest first, working kinds before
   * minor kinds. Without setVisibility every fixture is eligible (wave-1 behaviour).
   */
  private pick(viewer: THREE.Vector3): FixtureState[] {
    const cands: Array<{ s: FixtureState; d: number }> = [];
    for (const s of this.fixtures.values()) {
      if (s.f.mode === 'off') continue;
      const dx = s.f.pos.x - viewer.x, dy = s.f.pos.y - viewer.y, dz = s.f.pos.z - viewer.z;
      cands.push({ s, d: dx * dx + dy * dy + dz * dz });
    }
    cands.sort((a, b) => Number(a.s.minor) - Number(b.s.minor) || a.d - b.d || (a.s.f.id < b.s.f.id ? -1 : 1));
    const n = this.slots.length;
    const vRoom = this.roomOf ? this.roomOf(viewer) : null;
    const st: PoolPickStats = { candidates: cands.length, sameRoom: 0, seen: 0, hidden: 0, untested: 0, minor: 0, viewerRoom: vRoom };
    this.losTests = 0;
    const want: FixtureState[] = [];
    let tested = 0;
    for (const c of cands) {
      if (want.length >= n) break;
      if (this.visible) {
        const near = c.d <= (c.s.f.range * L.occlusion.sameRoomRangeFrac) ** 2;
        if (vRoom !== null && near && this.fixtureRoom(c.s) === vRoom) st.sameRoom++;
        else if (tested >= L.occlusion.maxTests) { st.untested++; continue; }
        else {
          tested++;
          if (this.reaches(viewer, c.s)) st.seen++;
          else { st.hidden++; continue; }
        }
      }
      if (c.s.minor) st.minor++;
      want.push(c.s);
    }
    this.picks = st;
    return want;
  }

  private reassign(viewer: THREE.Vector3): void {
    const want = this.pick(viewer);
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
    return [this.local.light, ...this.remotes.map((r) => r.light), this.ir, this.ambient, ...this.slots.map((s) => s.light)];
  }

  dispose(): void {
    if (this.scene.onBeforeRender === this.onBeforeRender) this.scene.onBeforeRender = this.prevBeforeRender;
    this.local.dispose();
    for (const r of this.remotes) r.dispose();
    this.ir.target.removeFromParent();
    this.ir.removeFromParent();
    this.ir.dispose();
    this.ambient.removeFromParent();
    this.ambient.dispose();
    for (const s of this.slots) { s.light.removeFromParent(); s.light.dispose(); }
  }
}
