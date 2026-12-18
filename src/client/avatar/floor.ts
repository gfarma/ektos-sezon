// Floor rule harness (SPEC ACCEPTANCE / GAME.md 6): drive the avatars through every procedural state for N seconds
// at a fixed frame rate and record the lowest skinned VERTEX (world Y, floor at 0) per frame. Also measures foot
// sliding independently of the gait solver: a shoe vertex touching the floor (y < contactY) in two consecutive
// frames must not move horizontally. Used by floor.test.ts (Node) and the Playwright sandbox (browser).
import * as THREE from 'three';
import type { HumanoidState } from './humanoid';
import type { HumanoidView } from './humanoid';
import type { MonsterView } from './clerk';
import type { MonsterKind, MonsterPose, MonsterSnap } from '../../sim/types';
import { TUNING, MONSTERS } from '../../core/config';
import { Rng } from '../../core/rng';
import { DEG, originalName, type Side } from './procedural';
import type { LegDiag } from './body';
import { presenterOf } from './monster';
import ANIM from './anim.json';
import OUTFITS from './outfits.json';

export const FLOOR_MIN = -0.005;
export const FLOOR_MAX = 0.03;
const CONTACT_Y = 0.004;
export const SLIDE_SETTLE_S = 0.6;

export interface SweepRow {
  /** 'survivor' or the monster kind */
  kind: string;
  name: string;
  samples: number;
  min: number;
  max: number;
  pass: boolean;
  /** foot slide (m/s) of floor-contact vertices, steady window (after SLIDE_SETTLE_S of the state) */
  slideSamples: number;
  slideMean: number;
  slideP95: number;
  slideMax: number;
  /** max slide over the whole state including the transition from the previous one */
  slideMaxAll: number;
  eyeY?: number;
  /** legs pass, worst frame: pelvis drop asked for / applied (m), foot pulled in (m), knee splay (deg), anchor slide (m) */
  need: number; drop: number; pull: number; splay: number; raise: number; anchorSlide: number;
}

interface DiagAcc { need: number; drop: number; pull: number; splay: number; raise: number; anchorSlide: number }
const newAcc = (): DiagAcc => ({ need: 0, drop: 0, pull: 0, splay: 0, raise: 0, anchorSlide: 0 });
function accDiag(a: DiagAcc, d: LegDiag): void {
  a.need = Math.max(a.need, d.need); a.drop = Math.max(a.drop, d.drop); a.pull = Math.max(a.pull, d.pull);
  a.splay = Math.max(a.splay, d.splay); a.raise = Math.max(a.raise, d.raise); a.anchorSlide = Math.max(a.anchorSlide, d.anchorSlide);
}

export interface SweepOpts { fps?: number; seconds?: number; plantRootDrop?: number; onFrame?: (row: string, frame: number) => void }

interface ShoeVerts { mesh: THREE.SkinnedMesh; idx: number[] }

function shoeVertices(root: THREE.Object3D, side: Side): ShoeVerts[] {
  const out: ShoeVerts[] = [];
  root.traverse((o) => {
    const m = o as THREE.SkinnedMesh;
    if (!m.isSkinnedMesh) return;
    const names = m.skeleton.bones.map((b) => originalName(b));
    const si = m.geometry.getAttribute('skinIndex'), sw = m.geometry.getAttribute('skinWeight');
    const idx: number[] = [];
    for (let i = 0; i < si.count; i++) {
      let w = 0;
      for (let k = 0; k < 4; k++) {
        const n = names[si.getComponent(i, k)];
        if (n === `foot_${side}` || n === `toe_${side}`) w += sw.getComponent(i, k);
      }
      if (w > 0.99) idx.push(i);
    }
    if (idx.length) out.push({ mesh: m, idx });
  });
  return out;
}

const _p = new THREE.Vector3();
function worldVertex(m: THREE.SkinnedMesh, i: number, out: THREE.Vector3): THREE.Vector3 {
  m.getVertexPosition(i, out);
  return out.applyMatrix4(m.matrixWorld);
}

/** per-foot contact tracker: same vertex, consecutive frames, both on the floor → horizontal speed is slide */
class SlideMeter {
  private feet: Record<Side, ShoeVerts[]>;
  private last: Record<Side, { mesh: THREE.SkinnedMesh; i: number; pos: THREE.Vector3 } | null> = { L: null, R: null };
  samples: number[] = [];
  all: number[] = [];
  constructor(root: THREE.Object3D) { this.feet = { L: shoeVertices(root, 'L'), R: shoeVertices(root, 'R') }; }
  reset(): void { this.last = { L: null, R: null }; this.samples = []; this.all = []; }
  frame(dt: number, floorY: number, steady: boolean): void {
    for (const s of ['L', 'R'] as Side[]) {
      const prev = this.last[s];
      if (prev) {
        worldVertex(prev.mesh, prev.i, _p);
        if (_p.y - floorY < CONTACT_Y) {
          const v = Math.hypot(_p.x - prev.pos.x, _p.z - prev.pos.z) / dt;
          this.all.push(v);
          if (steady) this.samples.push(v);
        }
      }
      // the lowest shoe vertex now (if touching) becomes the tracked contact
      let best: { mesh: THREE.SkinnedMesh; i: number; pos: THREE.Vector3 } | null = null;
      let by = Infinity;
      for (const sv of this.feet[s]) for (const i of sv.idx) {
        worldVertex(sv.mesh, i, _p);
        if (_p.y < by) { by = _p.y; best = { mesh: sv.mesh, i, pos: _p.clone() }; }
      }
      this.last[s] = best && by - floorY < CONTACT_Y ? best : null;
    }
  }
}

function stats(xs: number[]): { mean: number; p95: number; max: number } {
  if (!xs.length) return { mean: NaN, p95: NaN, max: NaN };
  const s = [...xs].sort((a, b) => a - b);
  return { mean: s.reduce((a, b) => a + b, 0) / s.length, p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], max: s[s.length - 1] };
}

export interface SurvivorCase { name: string; state: Partial<HumanoidState>; fwd?: number; side?: number; measureSlide?: boolean; hidden?: boolean }

/** Every survivor state; speeds from tuning.json so the test follows the game's numbers. */
export function survivorCases(): SurvivorCase[] {
  const p = TUNING.player;
  const over = p.speedRun * TUNING.net.speedTolerance;
  return [
    { name: 'idle', state: { gait: 'idle' } },
    { name: 'idle flashlight+camcorder', state: { gait: 'idle', flashlight: true, camcorder: true } },
    { name: 'idle look up', state: { gait: 'idle', flashlight: true, pitch: 1.2 } },
    { name: 'idle look down', state: { gait: 'idle', flashlight: true, pitch: -1.2 } },
    { name: 'sneak 0.6', state: { gait: 'sneak' }, fwd: 0.6, measureSlide: true },
    { name: `sneak ${p.speedSneak}`, state: { gait: 'sneak' }, fwd: p.speedSneak, measureSlide: true },
    { name: 'crouch idle', state: { gait: 'idle', stance: 'crouch' } },
    { name: 'crouch sneak 0.6', state: { gait: 'sneak', stance: 'crouch' }, fwd: 0.6, measureSlide: true },
    { name: `crouch sneak ${p.speedSneak}`, state: { gait: 'sneak', stance: 'crouch', flashlight: true }, fwd: p.speedSneak, measureSlide: true },
    { name: 'walk 0.8', state: { gait: 'walk' }, fwd: 0.8, measureSlide: true },
    { name: 'walk 1.6', state: { gait: 'walk', flashlight: true }, fwd: 1.6, measureSlide: true },
    { name: `walk ${p.speedWalk}`, state: { gait: 'walk' }, fwd: p.speedWalk, measureSlide: true },
    { name: `walk ${p.speedWalk} camcorder`, state: { gait: 'walk', camcorder: true, flashlight: true }, fwd: p.speedWalk, measureSlide: true },
    { name: 'walk backwards 1.5', state: { gait: 'walk' }, fwd: -1.5, measureSlide: true },
    { name: 'strafe left 1.5', state: { gait: 'walk' }, side: 1.5, measureSlide: true },
    { name: 'run 3.2', state: { gait: 'run' }, fwd: 3.2, measureSlide: true },
    { name: `run ${p.speedRun}`, state: { gait: 'run', flashlight: true }, fwd: p.speedRun, measureSlide: true },
    { name: `run ${over.toFixed(2)} (speed tolerance)`, state: { gait: 'run' }, fwd: over, measureSlide: true },
    { name: 'stop', state: { gait: 'idle' } },
    { name: 'downed', state: { life: 'downed' } },
    { name: 'downed crawl 0.4', state: { life: 'downed' }, fwd: 0.4 },
    { name: 'hidden', state: { hidden: true }, hidden: true },
    { name: 'idle after hidden', state: { gait: 'idle' } },
  ];
}

const BASE: HumanoidState = { gait: 'idle', stance: 'stand', life: 'alive', speed: 0, yaw: 0.3, pitch: 0, flashlight: false, camcorder: false, hidden: false };

export function sweepSurvivor(view: HumanoidView, opts: SweepOpts = {}): SweepRow[] {
  const fps = opts.fps ?? 30, seconds = opts.seconds ?? 2, dt = 1 / fps, n = Math.round(fps * seconds);
  const drop = opts.plantRootDrop ?? 0;
  const rows: SweepRow[] = [];
  const meter = new SlideMeter(view.root);
  const pos = new THREE.Vector3(0, -drop, 0);
  view.root.position.copy(pos);
  for (const c of survivorCases()) {
    const st: HumanoidState = { ...BASE, ...c.state };
    const fwd = c.fwd ?? 0, lat = c.side ?? 0;
    st.speed = Math.hypot(fwd, lat);
    // model forward (+Z model) in world for yaw: the view faces -Z rotated by yaw
    const fx = -Math.sin(st.yaw), fz = -Math.cos(st.yaw);
    const lx = -Math.cos(st.yaw), lz = Math.sin(st.yaw); // character's left in world
    let min = Infinity, max = -Infinity, samples = 0;
    meter.reset();
    let eyeSum = 0;
    const acc = newAcc();
    for (let f = 0; f < n; f++) {
      pos.x += (fx * fwd + lx * lat) * dt;
      pos.z += (fz * fwd + lz * lat) * dt;
      view.root.position.copy(pos);
      view.setState(st);
      view.update(dt);
      opts.onFrame?.(c.name, f);
      // the floor is y = 0; a planted drop lowers the character, not the floor
      const y = view.lowestPointY();
      if (!c.hidden && Number.isFinite(y)) { min = Math.min(min, y); max = Math.max(max, y); samples++; }
      if (c.measureSlide) meter.frame(dt, 0, f * dt >= SLIDE_SETTLE_S);
      if (!c.hidden) eyeSum += view.eyeWorld(_p).y;
      if (!c.hidden) accDiag(acc, view.body.diag);
    }
    const sl = stats(meter.samples);
    rows.push({
      kind: 'survivor', name: c.name, samples, min, max,
      pass: c.hidden ? samples === 0 : samples > 0 && min >= FLOOR_MIN && max <= FLOOR_MAX,
      slideSamples: meter.samples.length, slideMean: sl.mean, slideP95: sl.p95, slideMax: sl.max,
      slideMaxAll: stats(meter.all).max, eyeY: c.hidden ? undefined : eyeSum / n, ...acc,
    });
  }
  return rows;
}

export interface ClerkCase {
  name: string; pose: MonsterPose; fwd?: number; headYaw?: (t: number) => number; measureSlide?: boolean;
  /** MonsterSnap.variant (mannequin pose) and disguise outfit (Guest in 214) */
  variant?: number; disguise?: string;
}

interface SpeedDef { patrol: number; investigate: number; stalk: number; chase: number; search: number; lunge: number; turnRateDeg: number }
const speedsOf = (kind: MonsterKind): SpeedDef => (MONSTERS as unknown as Record<string, { speed: SpeedDef }>)[kind].speed;

/** Every state of a monster kind, at its own monsters.json speeds; the presenter decides which states exist. */
export function monsterCases(kind: MonsterKind): ClerkCase[] {
  const sp = speedsOf(kind);
  const steps = (t: number): number => (t < 0.5 ? 0 : t < 1.2 ? 1.1 : -0.6);
  const p = presenterOf(kind);
  if (p === 'mannequin') {
    const poses = ANIM.mannequin.poses;
    const out: ClerkCase[] = [];
    poses.forEach((ps, i) => out.push({ name: `frozen variant ${i} (${ps.name})`, pose: 'frozen', variant: i }));
    out.push({ name: 'twitch variant 2', pose: 'twitch', variant: 2 });
    for (const [v, speed, pose] of [[0, sp.search, 'search'], [3, sp.stalk, 'walk'], [4, sp.chase, 'run'], [7, sp.investigate, 'walk']] as const) {
      out.push({ name: `glide variant ${v} ${pose} ${speed}`, pose, fwd: speed, variant: v });
    }
    out.push({ name: 'still after glide (variant 1)', pose: 'still', variant: 1 });
    return out;
  }
  const base: ClerkCase[] = [
    { name: 'still (head turns)', pose: 'still', headYaw: steps },
    { name: `walk ${sp.patrol}`, pose: 'walk', fwd: sp.patrol, measureSlide: true },
    { name: `walk ${sp.investigate}`, pose: 'walk', fwd: sp.investigate, measureSlide: true },
    { name: `search ${sp.search}`, pose: 'search', fwd: sp.search, measureSlide: true },
    { name: 'search standing', pose: 'search' },
    { name: 'twitch', pose: 'twitch' },
    { name: `run ${sp.chase}`, pose: 'run', fwd: sp.chase, measureSlide: true },
    { name: `lunge ${sp.lunge}`, pose: 'lunge', fwd: sp.lunge, measureSlide: true },
    { name: 'grab', pose: 'grab' },
    { name: 'grab walking 1.0', pose: 'grab', fwd: 1.0, measureSlide: true },
    { name: `drag backwards ${TUNING.catch.dragSpeed}`, pose: 'drag', fwd: -TUNING.catch.dragSpeed, measureSlide: true },
    { name: 'frozen', pose: 'frozen' },
    { name: 'still after', pose: 'still' },
  ];
  if (p === 'guest') {
    const ids = OUTFITS.outfits.map((o) => o.id);
    return base.map((c, i) => ({ ...c, disguise: ids[i % ids.length] }));
  }
  return base;
}

/** the clerk's states (kept name) */
export function clerkCases(): ClerkCase[] { return monsterCases('clerk'); }

function monsterSnap(kind: MonsterKind, pos: { x: number; y: number; z: number }, yaw: number, headYaw: number, pose: MonsterPose,
  ai: MonsterSnap['ai'], variant?: number, disguise?: string): MonsterSnap {
  return {
    id: 'm1', kind, pos: { ...pos }, yaw, headYaw, headPitch: 0, pose, ai, targetId: null, controlledBy: null, dragging: null,
    variant, disguise: disguise ? { outfit: disguise, name: 'p2' } : null,
  };
}

/** Every case of the view's kind, each `seconds` at `fps`, one continuous run (transitions included). */
export function sweepMonster(view: MonsterView, opts: SweepOpts = {}): SweepRow[] {
  const fps = opts.fps ?? 30, seconds = opts.seconds ?? 2, dt = 1 / fps, n = Math.round(fps * seconds);
  const drop = opts.plantRootDrop ?? 0;
  const rows: SweepRow[] = [];
  const meter = new SlideMeter(view.root);
  const yaw = -0.4;
  const pos = { x: 0, y: -drop, z: 0 };
  const viewer = new THREE.Vector3(3, 1.6, 3);
  for (const c of monsterCases(view.kind)) {
    const fwd = c.fwd ?? 0;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let min = Infinity, max = -Infinity, samples = 0;
    meter.reset();
    const acc = newAcc();
    for (let f = 0; f < n; f++) {
      pos.x += fx * fwd * dt;
      pos.z += fz * fwd * dt;
      view.setState(monsterSnap(view.kind, pos, yaw, c.headYaw ? c.headYaw(f * dt) : 0, c.pose, 'patrol', c.variant, c.disguise), dt);
      view.update(dt, viewer);
      opts.onFrame?.(c.name, f);
      const y = view.lowestPointY();
      if (Number.isFinite(y)) { min = Math.min(min, y); max = Math.max(max, y); samples++; }
      if (c.measureSlide) meter.frame(dt, 0, f * dt >= SLIDE_SETTLE_S);
      accDiag(acc, view.body.diag);
    }
    const sl = stats(meter.samples);
    rows.push({
      kind: view.kind, ...acc, name: c.name, samples, min, max, pass: samples > 0 && min >= FLOOR_MIN && max <= FLOOR_MAX,
      slideSamples: meter.samples.length, slideMean: sl.mean, slideP95: sl.p95, slideMax: sl.max, slideMaxAll: stats(meter.all).max,
    });
  }
  return rows;
}

/** the clerk sweep (kept name): sweepMonster on a clerk view */
export function sweepClerk(view: MonsterView, opts: SweepOpts = {}): SweepRow[] { return sweepMonster(view, opts); }

export function formatRows(rows: SweepRow[]): string {
  const f = (x: number, d = 4): string => (Number.isFinite(x) ? x.toFixed(d) : '   -  ');
  return rows.map((r) => `${r.pass ? 'PASS' : 'FAIL'} ${r.kind.padEnd(10)} ${r.name.padEnd(30)} n=${String(r.samples).padStart(3)} ` +
    `minY=${f(r.min)} maxY=${f(r.max)}  slide n=${String(r.slideSamples).padStart(3)} mean=${f(r.slideMean, 3)} p95=${f(r.slideP95, 3)} max=${f(r.slideMax, 3)} maxAll=${f(r.slideMaxAll, 3)}` +
    (r.eyeY !== undefined ? ` eyeY=${r.eyeY.toFixed(3)}` : '') +
    ` | need=${r.need.toFixed(3)} drop=${r.drop.toFixed(3)} pull=${r.pull.toFixed(3)} splay=${(r.splay / DEG).toFixed(0)} raise=${r.raise.toFixed(3)} aslide=${r.anchorSlide.toFixed(3)}`).join('\n');
}

// ───────────────────── stress: snapshot jumps, pose/speed mismatch, turning, fuzz ─────────────────────
// The steady sweep above only drives states whose pose matches the speed. These cases drive what the network and the
// AI really deliver: interpolated position jumps (hide exit, corrections, respawn), a gait/pose that does not match
// the measured speed (monster 'twitch' during a burst, a survivor's declared gait vs a correction), instant speed and
// direction steps, mouse turns, and seeded random sequences of all of it at frame rates from 10 to 144 fps.

/** one segment of a scripted sequence; v = [forward, left] m/s along the LOOK yaw; jump = world [dx, dz] spread over n frames */
export interface Seg {
  s: number; st?: Partial<HumanoidState>; v?: [number, number]; yawRate?: number; jump?: [number, number, number];
  pose?: MonsterPose; headYaw?: number; variant?: number; disguise?: string;
}
export interface StressCase { name: string; fps: number; segs: Seg[]; measureSlide?: boolean }

interface Frame { dt: number; dx: number; dz: number; yaw: number; seg: Seg; segT: number; steady: boolean }

function* frames(c: StressCase, yaw0: number): Generator<Frame> {
  const dt = 1 / c.fps;
  let yaw = yaw0;
  for (let si = 0; si < c.segs.length; si++) {
    const seg = c.segs[si];
    const n = Math.max(1, Math.round(seg.s * c.fps));
    for (let f = 0; f < n; f++) {
      yaw += (seg.yawRate ?? 0) * dt;
      const [vf, vl] = seg.v ?? [0, 0];
      let dx = (-Math.sin(yaw) * vf - Math.cos(yaw) * vl) * dt;
      let dz = (-Math.cos(yaw) * vf + Math.sin(yaw) * vl) * dt;
      if (seg.jump && f < seg.jump[2]) { dx += seg.jump[0] / seg.jump[2]; dz += seg.jump[1] / seg.jump[2]; }
      yield { dt, dx, dz, yaw, seg, segT: f * dt, steady: si === c.segs.length - 1 && f * dt >= SLIDE_SETTLE_S };
    }
  }
}

function finishRow(kind: string, name: string, min: number, max: number, samples: number, meter: SlideMeter, acc: DiagAcc): SweepRow {
  const sl = stats(meter.samples);
  return {
    kind, name, samples, min, max, pass: samples > 0 && min >= FLOOR_MIN && max <= FLOOR_MAX,
    slideSamples: meter.samples.length, slideMean: sl.mean, slideP95: sl.p95, slideMax: sl.max, slideMaxAll: stats(meter.all).max, ...acc,
  };
}

/** Run one scripted survivor case on a fresh view (the caller makes it). Every frame is floor-checked. */
export function runSurvivorCase(view: HumanoidView, c: StressCase, drop = 0): SweepRow {
  const meter = new SlideMeter(view.root);
  const acc = newAcc();
  const pos = new THREE.Vector3(0, -drop, 0);
  let min = Infinity, max = -Infinity, samples = 0;
  const st: HumanoidState = { ...BASE };
  for (const fr of frames(c, BASE.yaw)) {
    pos.x += fr.dx; pos.z += fr.dz;
    Object.assign(st, BASE, fr.seg.st ?? {});
    st.yaw = fr.yaw;
    st.speed = Math.hypot(fr.dx, fr.dz) / fr.dt;
    view.root.position.copy(pos);
    view.setState(st);
    view.update(fr.dt);
    const y = view.lowestPointY();
    if (Number.isFinite(y)) { min = Math.min(min, y); max = Math.max(max, y); samples++; accDiag(acc, view.body.diag); }
    if (c.measureSlide) meter.frame(fr.dt, 0, fr.steady);
  }
  return finishRow('survivor', c.name, min, max, samples, meter, acc);
}

export function runClerkCase(view: MonsterView, c: StressCase, drop = 0): SweepRow {
  const meter = new SlideMeter(view.root);
  const acc = newAcc();
  const pos = { x: 0, y: -drop, z: 0 };
  let min = Infinity, max = -Infinity, samples = 0;
  for (const fr of frames(c, -0.4)) {
    pos.x += fr.dx; pos.z += fr.dz;
    view.setState(monsterSnap(view.kind, pos, fr.yaw, fr.seg.headYaw ?? 0, fr.seg.pose ?? 'still', 'chase', fr.seg.variant, fr.seg.disguise), fr.dt);
    view.update(fr.dt, new THREE.Vector3(3, 1.6, 3));
    const y = view.lowestPointY();
    if (Number.isFinite(y)) { min = Math.min(min, y); max = Math.max(max, y); samples++; accDiag(acc, view.body.diag); }
    if (c.measureSlide) meter.frame(fr.dt, 0, fr.steady);
  }
  return finishRow(view.kind, c.name, min, max, samples, meter, acc);
}

/** any monster kind (same driver as the clerk's) */
export const runMonsterCase = runClerkCase;

/** Reviewer-reported and derived cases: jumps, pose/speed mismatch, speed/direction steps. Speeds from the configs. */
export function survivorStressCases(): StressCase[] {
  const p = TUNING.player, tol = TUNING.net.speedTolerance;
  const W = (s: number, st: Partial<HumanoidState> = {}): Seg => ({ s, st });
  return [
    { name: 'jump idle 0.5 m / 66 ms @60', fps: 60, segs: [W(1), { s: 1, jump: [0.5, 0, 4] }] },
    { name: 'jump idle 1.0 m (hide exit) @60', fps: 60, segs: [W(1), { s: 1, jump: [1.0, 0, 4] }] },
    { name: 'jump idle 1.6 m @60', fps: 60, segs: [W(1), { s: 1, jump: [1.6, 0, 4] }] },
    { name: `jump walk ${p.speedWalk} + 1.0 m side @60`, fps: 60, segs: [{ s: 1, st: { gait: 'walk' }, v: [p.speedWalk, 0] }, { s: 1, st: { gait: 'walk' }, v: [p.speedWalk, 0], jump: [1.0, 0, 4] }] },
    { name: 'teleport 2 m in one frame @10', fps: 10, segs: [W(1), { s: 1, jump: [2, 0, 1] }] },
    { name: 'idle gait at 4.0 m/s', fps: 30, segs: [W(0.5), { s: 2, st: { gait: 'idle' }, v: [4, 0] }] },
    { name: 'sneak gait at 4.0 m/s', fps: 30, segs: [W(0.5), { s: 2, st: { gait: 'sneak' }, v: [4, 0] }] },
    { name: `walk gait at ${(p.speedRun * tol).toFixed(2)} m/s`, fps: 30, segs: [W(0.5), { s: 2, st: { gait: 'walk' }, v: [p.speedRun * tol, 0] }] },
    { name: `crouch walk ${p.speedWalk}`, fps: 30, segs: [{ s: 2.5, st: { gait: 'walk', stance: 'crouch' }, v: [p.speedWalk, 0] }], measureSlide: true },
    { name: `crouch sneak ${(p.speedWalk * tol).toFixed(2)} (crouch limit x tol)`, fps: 30, segs: [{ s: 2.5, st: { gait: 'sneak', stance: 'crouch' }, v: [p.speedWalk * tol, 0] }], measureSlide: true },
    { name: `crouch run ${p.speedRun}`, fps: 30, segs: [{ s: 2.5, st: { gait: 'run', stance: 'crouch' }, v: [p.speedRun, 0] }], measureSlide: true },
    { name: 'speed step 0 -> run 6.35 in one frame', fps: 60, segs: [W(1), { s: 1.5, st: { gait: 'run' }, v: [p.speedRun * tol, 0] }] },
    { name: 'speed step run 6.35 -> 0 in one frame', fps: 60, segs: [{ s: 1.5, st: { gait: 'run' }, v: [p.speedRun * tol, 0] }, W(1.5)] },
    { name: `reverse walk ${p.speedWalk} -> -${p.speedWalk}`, fps: 30, segs: [{ s: 1.5, st: { gait: 'walk' }, v: [p.speedWalk, 0] }, { s: 1.5, st: { gait: 'walk' }, v: [-p.speedWalk, 0] }] },
    { name: 'crouch <-> stand while running 4.7', fps: 30, segs: [{ s: 1, st: { gait: 'run' }, v: [p.speedRun, 0] }, { s: 0.4, st: { gait: 'run', stance: 'crouch' }, v: [p.speedRun, 0] }, { s: 1, st: { gait: 'run' }, v: [p.speedRun, 0] }] },
    { name: 'downed -> alive running 4.7', fps: 30, segs: [{ s: 1, st: { life: 'downed' } }, { s: 1.5, st: { gait: 'run' }, v: [p.speedRun, 0] }] },
    { name: 'hidden -> visible at 1.0 m jump @60', fps: 60, segs: [{ s: 0.5, st: { hidden: true } }, { s: 1, jump: [1.0, 0.3, 4] }] },
  ];
}

/** Turning: the look yaw rotates (mouse). Slide is measured on the planted contact vertex in the last segment. */
export function survivorTurnCases(): StressCase[] {
  const p = TUNING.player;
  return [
    { name: `walk ${p.speedWalk} turning 1.5 rad/s`, fps: 30, segs: [{ s: 3, st: { gait: 'walk' }, v: [p.speedWalk, 0], yawRate: 1.5 }], measureSlide: true },
    { name: `walk ${p.speedWalk} turning 0.5 rad/s`, fps: 30, segs: [{ s: 3, st: { gait: 'walk' }, v: [p.speedWalk, 0], yawRate: 0.5 }], measureSlide: true },
    { name: `run ${p.speedRun} turning 1 rad/s`, fps: 30, segs: [{ s: 3, st: { gait: 'run' }, v: [p.speedRun, 0], yawRate: 1 }], measureSlide: true },
    { name: 'strafe 1.5 circling 1 rad/s', fps: 30, segs: [{ s: 3, st: { gait: 'walk' }, v: [0, 1.5], yawRate: 1 }], measureSlide: true },
    { name: 'idle turning 1 rad/s', fps: 30, segs: [{ s: 3, yawRate: 1 }], measureSlide: true },
    { name: 'idle turning 3 rad/s', fps: 30, segs: [{ s: 3, yawRate: 3 }], measureSlide: true },
    { name: 'idle look +-30 deg sweep (dead band)', fps: 30, segs: [{ s: 0.5, yawRate: 1 }, { s: 1, yawRate: -1 }, { s: 1.5, yawRate: 0.66 }], measureSlide: true },
    { name: 'idle flick 90 deg in 0.1 s', fps: 60, segs: [{ s: 0.5 }, { s: 0.1, yawRate: Math.PI / 2 / 0.1 }, { s: 2 }], measureSlide: true },
    { name: `walk ${p.speedWalk} flick 90 deg in 0.1 s`, fps: 60, segs: [{ s: 0.8, st: { gait: 'walk' }, v: [p.speedWalk, 0] }, { s: 0.1, st: { gait: 'walk' }, v: [p.speedWalk, 0], yawRate: Math.PI / 2 / 0.1 }, { s: 2, st: { gait: 'walk' }, v: [p.speedWalk, 0] }], measureSlide: true },
    { name: `crouch sneak ${p.speedSneak} turning 1 rad/s`, fps: 30, segs: [{ s: 3, st: { gait: 'sneak', stance: 'crouch' }, v: [p.speedSneak, 0], yawRate: 1 }], measureSlide: true },
  ];
}

export function clerkStressCases(): StressCase[] { return monsterStressCases('clerk'); }

/** Snapshot jumps, pose/speed mismatch and turns at a kind's own speeds (closing and hunt multipliers included). */
export function monsterStressCases(kind: MonsterKind): StressCase[] {
  const sp = speedsOf(kind);
  const def = (MONSTERS as unknown as Record<string, { behaviour: { closingSpeedMult?: number } }>)[kind];
  const k = def.behaviour.closingSpeedMult ?? 1;
  const turn = (sp.turnRateDeg * Math.PI) / 180;
  const P = (pose: MonsterPose, s: number, v = 0, extra: Partial<Seg> = {}): Seg => ({ s, pose, v: [v, 0], ...extra });
  const lunge = sp.lunge > 0 ? sp.lunge : sp.chase;
  return [
    ...[2.0, 3.3, 4.0, sp.chase].map((v) => ({ name: `run -> twitch at ${v} m/s`, fps: 30, segs: [P('run', 1.5, v), P('twitch', 0.6, v)] })),
    { name: `still 1 s -> twitch burst ${(sp.investigate * 1.25 * 1.9).toFixed(2)} m/s`, fps: 30, segs: [P('still', 1), P('twitch', 0.4, sp.investigate * 1.25 * 1.9), P('run', 0.5, sp.investigate * 1.25 * 1.9)] },
    { name: `run -> grab at chase ${sp.chase}`, fps: 30, segs: [P('run', 1.5, sp.chase), P('grab', 0.6, sp.chase)] },
    { name: `still pose moving at chase ${sp.chase}`, fps: 30, segs: [P('still', 2, sp.chase)] },
    { name: `search pose moving at chase ${sp.chase}`, fps: 30, segs: [P('search', 2, sp.chase)] },
    { name: 'still + 1.4 m jump / 66 ms @60', fps: 60, segs: [P('still', 1), P('still', 1, 0, { jump: [1.4, 0, 4] })] },
    { name: 'teleport 2 m in one frame @10', fps: 10, segs: [P('still', 1), P('still', 1, 0, { jump: [2, 0, 1] })] },
    { name: `run at chase x closing ${(sp.chase * k).toFixed(2)}`, fps: 30, segs: [P('walk', 1, sp.investigate), P('run', 2, sp.chase * k)] },
    { name: `lunge at lunge x closing ${(lunge * k).toFixed(2)}`, fps: 30, segs: [P('run', 1, sp.chase * k), P('lunge', 1, lunge * k)] },
    { name: `walk ${sp.investigate} -> stop (stride hold)`, fps: 30, segs: [P('walk', 1.5, sp.investigate), P('still', 2.5)] },
    { name: `turn in place ${Math.min(sp.turnRateDeg, 720)} deg/s (walk pose)`, fps: 30, segs: [P('walk', 3, 0, { yawRate: Math.min(turn, 4 * Math.PI) })], measureSlide: true },
    { name: `walk ${sp.investigate} turning 1.5 rad/s`, fps: 30, segs: [P('walk', 3, sp.investigate, { yawRate: 1.5 })], measureSlide: true },
    { name: `run ${sp.chase} turning 1 rad/s`, fps: 30, segs: [P('run', 3, sp.chase, { yawRate: 1 })], measureSlide: true },
  ];
}

/** Seeded random sequences: every gait/stance/pose, speeds beyond the legal ones, turns, jumps, frame rates 10..144. */
export function fuzzSurvivorCase(seed: number, seconds: number): StressCase {
  const r = new Rng(seed);
  const fps = r.pick([10, 20, 30, 60, 144]);
  const segs: Seg[] = [];
  let t = 0;
  while (t < seconds) {
    const s = r.float(0.15, 1.4);
    const life: HumanoidState['life'] = r.chance(0.06) ? 'downed' : 'alive';
    const st: Partial<HumanoidState> = {
      gait: r.pick(['idle', 'sneak', 'walk', 'run'] as const), stance: r.chance(0.3) ? 'crouch' : 'stand', life,
      hidden: r.chance(0.04), flashlight: r.chance(0.6), camcorder: r.chance(0.3), pitch: r.float(-1.3, 1.3),
    };
    const speed = life === 'downed' ? r.pick([0, 0, TUNING.catch.dragSpeed]) : r.chance(0.2) ? 0 : r.float(0, 7.5);
    const dir = r.float(-Math.PI, Math.PI);
    const seg: Seg = { s, st, v: [speed * Math.cos(dir), speed * Math.sin(dir)], yawRate: r.chance(0.5) ? r.float(-4, 4) : 0 };
    if (r.chance(0.15)) seg.jump = [r.float(-2, 2), r.float(-2, 2), r.int(1, 6)];
    segs.push(seg);
    t += s;
  }
  return { name: `fuzz survivor seed ${seed} @${fps}`, fps, segs };
}

export function fuzzClerkCase(seed: number, seconds: number): StressCase { return fuzzMonsterCase(seed, seconds, 'clerk'); }

/** Seeded random monster sequences: every pose, variant (0..9, beyond the pose count too), disguise switches. */
export function fuzzMonsterCase(seed: number, seconds: number, kind: MonsterKind): StressCase {
  const r = new Rng(seed);
  const fps = r.pick([10, 20, 30, 60, 144]);
  const poses: MonsterPose[] = ['still', 'frozen', 'walk', 'search', 'twitch', 'grab', 'run', 'lunge', 'drag'];
  const outfits = OUTFITS.outfits.map((o) => o.id);
  const segs: Seg[] = [];
  let t = 0;
  while (t < seconds) {
    const s = r.float(0.15, 1.4);
    const speed = r.chance(0.2) ? 0 : r.float(0, 10);
    const dir = r.float(-Math.PI, Math.PI);
    const seg: Seg = {
      s, pose: r.pick(poses), v: [speed * Math.cos(dir), speed * Math.sin(dir)], yawRate: r.chance(0.5) ? r.float(-4.2, 4.2) : 0,
      headYaw: r.float(-1.5, 1.5), variant: r.int(0, 9), disguise: r.chance(0.8) ? r.pick(outfits) : undefined,
    };
    if (r.chance(0.15)) seg.jump = [r.float(-2, 2), r.float(-2, 2), r.int(1, 6)];
    segs.push(seg);
    t += s;
  }
  return { name: `fuzz ${kind} seed ${seed} @${fps}`, fps, segs };
}
