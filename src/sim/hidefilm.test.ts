// Filming and watching out of a hide spot (wave 3). The Sim's camcorder for a hidden player sees what the client draws:
// the hide spot's eye (layout), the intent's look, the client's per-kind overlay and the hiding furniture's drawn parts
// (objectives.json hideView: overlays, openings; camview CamPose.hide). A hidden OBSERVER (statue rule) and the Guest's
// face trigger use the same eye, the observer leaving out only the furniture's collision boxes (conservative).
// Oracles that do not read hideView.props: the furniture's own drawn triangles (public/assets/models/props.glb, the door
// ajar as the client shows it while the spot is occupied, floors.json view.hideAjarRad) and, for the rest of the level,
// line of sight in a collision world built WITHOUT the hiding prop. The overlay part of the oracle is
// hideView.overlays itself: it is checked against the client's own canvas in the browser (pixel by pixel, wave 3 report).
// Both directions are planted: without the hide frame the eye-inside spots go blind (too few clips), with the wave-3
// first fix (own boxes left out, no openings, no overlay) a bed or a wardrobe films through its slats (too many).
// NOT EXERCISED (skipped with the reason) when the level modules or props.glb are missing.
import { describe, expect, it } from 'vitest';
import propsJson from '../config/props.json';
import floorsJson from '../config/floors.json';
import clientJson from '../config/client.json';
import { CAMCORDER, HIDE_VIEW, MIMIC, AI, TUNING, monsterConfig, OBJECTIVES } from './params';
import type { FloorId, Intent, MonsterKind, PlayerId, Vec3 } from './types';
import type { HideSpotDef, LevelLayout, PropDef } from '../level/layout';
import type { ICollisionWorld } from '../level/api';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { IdleBot, makeStart, memoryHost, runRound } from './testing/bots';
import { skipArrival } from './testing/scenarios';
import { boxWorld, propTriangles, rayTris } from './testing/propglb';
import { dot, forward, right, sub, withY, dist2 } from './geom';
import { camView, losSlack, overlayCovers, type CamPose, type OverlayMask, type OwnBox } from './camview';
import { bodyPoints, bodySpansOnScreen, observedHow, observeRules } from './ai/observe';
import type { SurvivorView } from './ai/world';
import type { SimLevel } from './state';

const log = (...a: unknown[]) => console.log('[hidefilm]', ...a);
const probe = await realLevel('lobby' as FloorId, 1);
if (!probe.level) console.log(`[hidefilm] NOT EXERCISED: real level unavailable (${probe.reason})`);
const live = probe.level ? describe : describe.skip;
// node:fs without @types/node in tsconfig: untyped dynamic import (vitest runs in Node)
const fs = (await import(/* @vite-ignore */ `node:${'fs'}`)) as { readFileSync(p: string): Uint8Array; existsSync(p: string): boolean };
const GLB_PATH = 'public/assets/models/props.glb';
const glb = fs.existsSync(GLB_PATH) ? fs.readFileSync(GLB_PATH) : null;
if (!glb) console.log(`[hidefilm] NOT EXERCISED: ${GLB_PATH} missing (the drawn-furniture oracle)`);
const withGlb = glb ? describe : describe.skip;

type PropCfg = { size: number[]; placement: string; col?: number[][]; hide?: { kind: string; eye: number[]; yaw: number; exit: number[] } };
const PROPS = propsJson.props as unknown as Record<string, PropCfg>;
const HIDE_KINDS = Object.keys(PROPS).filter((k) => PROPS[k].hide).sort();
const AJAR = (floorsJson as unknown as { view: { hideAjarRad: number } }).view.hideAjarRad;
const LIMITS = (clientJson as unknown as { hide: { limits: Record<string, { yawDeg: number; pitchDeg: number }> } }).hide.limits;
const FLOORS: FloorId[] = ['lobby', 'rooms', 'basement', 'pool', 'penthouse'];
const CLERK: MonsterKind = 'clerk';
const DEG = Math.PI / 180;

const tris = new Map<string, Float32Array>();
function trisOf(kind: string): Float32Array {
  let t = tris.get(kind);
  if (!t) { t = propTriangles(glb!, kind, AJAR); tris.set(kind, t); }
  return t;
}
function localBounds(c: PropCfg): number[] {
  const [sx, sy, sz] = c.size;
  return c.placement === 'wall' ? [-sx / 2, 0, 0, sx / 2, sy, sz] : [-sx / 2, 0, -sz / 2, sx / 2, sy, sz / 2];
}
const box = (b: readonly number[]): OwnBox => ({ cx: (b[0] + b[3]) / 2, cy: (b[1] + b[4]) / 2, cz: (b[2] + b[5]) / 2, hx: (b[3] - b[0]) / 2, hy: (b[4] - b[1]) / 2, hz: (b[5] - b[2]) / 2, yaw: 0 });
const inBox = (p: Vec3, b: OwnBox) => Math.abs(p.x - b.cx) <= b.hx && Math.abs(p.y - b.cy) <= b.hy && Math.abs(p.z - b.cz) <= b.hz;

/** World -> prop-local (inverse of level/catalog localToWorld: rotXZ by the prop's yaw, then its position). */
function toLocal(p: Pick<PropDef, 'pos' | 'yaw'>, w: Vec3): Vec3 {
  const dx = w.x - p.pos.x, dz = w.z - p.pos.z, c = Math.cos(p.yaw), s = Math.sin(p.yaw);
  return { x: dx * c - dz * s, y: w.y - p.pos.y, z: dx * s + dz * c };
}

/** Signed camcorder frame coordinates (h right, v up, -1..1 inside) of a world point, or null behind / beyond near. */
function frame(pose: Pick<CamPose, 'eye' | 'yaw' | 'pitch'>, q: Vec3): { h: number; v: number } | null {
  const TAN_V = Math.tan((CAMCORDER.fovDeg * DEG) / 2), TAN_H = TAN_V * CAMCORDER.aspect;
  const rel = sub(q, pose.eye);
  const f = forward(pose.yaw, pose.pitch), r = right(pose.yaw);
  const u = { x: r.y * f.z - r.z * f.y, y: r.z * f.x - r.x * f.z, z: r.x * f.y - r.y * f.x };
  const lf = dot(rel, f);
  if (lf <= CAMCORDER.nearM) return null;
  return { h: dot(rel, r) / lf / TAN_H, v: dot(rel, u) / lf / TAN_V };
}

// ───────────────────────────── 1. the openings vs the drawn furniture ─────────────────────────────

interface GridStat { kind: string; inside: boolean; closed: boolean; n: number; both: number; none: number; over: number; under: number }
/** Every look direction a hidden camcorder can have (view yaw +- limit + half frame, pitch likewise), 1 degree apart:
 *  the model (camView with the hide frame, the prop alone, a wall behind a wall prop) vs the drawn triangles. */
function gridCompare(kind: string, data: Record<string, number[][]>, mode: 'model' | 'noHide' = 'model'): GridStat {
  const c = PROPS[kind], h = c.hide!;
  const t = trisOf(kind);
  const own = (c.col ?? [localBounds(c)]).map(box);
  const open = (data[kind] ?? []).map(box);
  const eye = { x: h.eye[0], y: h.eye[1], z: h.eye[2] };
  const inside = own.some((b) => inBox(eye, b));
  const wall = c.placement === 'wall';
  const world = boxWorld(wall ? [...own, box([-50, -1, -2, 50, 50, 0])] : own);
  const lim = LIMITS[h.kind] ?? LIMITS.default;
  const hf = Math.atan(Math.tan((CAMCORDER.fovDeg * DEG) / 2) * CAMCORDER.aspect) / DEG, vf = CAMCORDER.fovDeg / 2;
  const base = h.yaw + Math.PI; // the camera yaw of a prop at yaw 0 (level/catalog cameraYaw)
  const s: GridStat = { kind, inside, closed: Array.isArray(data[kind]) && data[kind].length === 0, n: 0, both: 0, none: 0, over: 0, under: 0 };
  for (let dy = -(lim.yawDeg + hf); dy <= lim.yawDeg + hf; dy += 1) {
    for (let dp = -(lim.pitchDeg + vf); dp <= lim.pitchDeg + vf; dp += 1) {
      const yaw = base + dy * DEG, pitch = dp * DEG;
      const f = forward(yaw, pitch);
      const tgt = { x: eye.x + f.x * 8, y: eye.y + f.y * 8, z: eye.z + f.z * 8 };
      if (tgt.y < 0.02) continue; // into the floor: nothing to film there
      const pose: CamPose = mode === 'noHide' ? { eye, yaw, pitch } : { eye, yaw, pitch, hide: { own, open, overlay: null } };
      const model = camView(pose, tgt, world).inView;
      const drawn = rayTris(eye, f, t) === Infinity && !(wall && tgt.z < 0);
      s.n++;
      if (model && drawn) s.both++; else if (!model && !drawn) s.none++; else if (model) s.over++; else s.under++;
    }
  }
  return s;
}
const pct = (a: number, n: number) => (100 * a / Math.max(1, n)).toFixed(1) + '%';

withGlb('hidden camcorder: the openings of the hiding furniture (objectives.json hideView.props) vs what the client draws (props.glb)', () => {
  it(`every hide prop kind (${HIDE_KINDS.length}): over every look the spot allows, a ray the model lets out is not blocked by the drawn furniture and vice versa (<= 5 % each way); closed kinds (louvres, slits) let nothing out; planted (an opening too high / a knee hole closed / the frame left out): caught`, () => {
    const rows: string[] = [];
    const LIMIT = 0.05;
    for (const kind of HIDE_KINDS) {
      const s = gridCompare(kind, HIDE_VIEW.props);
      rows.push(`${kind.padEnd(15)} eye ${s.inside ? 'inside ' : 'outside'} ${s.closed ? 'CLOSED' : 'open  '} rays ${s.n}: both open ${s.both}, both closed ${s.none}, model only ${s.over} (${pct(s.over, s.n)}), drawn only ${s.under} (${pct(s.under, s.n)})`);
      expect(s.n).toBeGreaterThan(1000);
      if (s.closed) { expect(s.both + s.over).toBe(0); continue; }
      expect(s.over / s.n).toBeLessThanOrEqual(LIMIT);
      expect(s.under / s.n).toBeLessThanOrEqual(LIMIT);
      if (s.inside) expect(s.both).toBeGreaterThan(0);
    }
    // plants: the bed's foot opening up to the mattress; the office desk's knee hole closed; no hide frame at all
    const tall = JSON.parse(JSON.stringify(HIDE_VIEW.props)) as Record<string, number[][]>;
    tall.bed_double[0][4] = 0.6;
    const pBed = gridCompare('bed_double', tall);
    const shut = { ...HIDE_VIEW.props, desk_office: [] };
    const pDesk = gridCompare('desk_office', shut);
    const pCounter = gridCompare('counter_steel', HIDE_VIEW.props, 'noHide');
    rows.push(`planted bed_double foot opening 0.6 m: model only ${pct(pBed.over, pBed.n)}; desk_office closed: drawn only ${pct(pDesk.under, pDesk.n)}; counter_steel without the hide frame: drawn only ${pct(pCounter.under, pCounter.n)}`);
    log(`\n  ${rows.join('\n  ')}`);
    expect(pBed.over / pBed.n).toBeGreaterThan(LIMIT);
    expect(pDesk.under / pDesk.n).toBeGreaterThan(LIMIT);
    expect(pCounter.under / pCounter.n).toBeGreaterThan(LIMIT);
  }, 120_000);
});

// ───────────────────────────── 2. real levels: the Sim's camcorder vs the oracle ─────────────────────────────

const levels = new Map<string, Promise<SimLevel>>();
function level(floor: FloorId, seed: number, monster: MonsterKind): Promise<SimLevel> {
  const k = `${floor}/${seed}/${monster}`;
  let p = levels.get(k);
  if (!p) { p = realLevel(floor, seed, monster).then((r) => { if (!r.level) throw new Error(r.reason); return r.level; }); levels.set(k, p); }
  return p;
}
async function worldWithout(L: LevelLayout, propId: string): Promise<ICollisionWorld> {
  const col = await import(/* @vite-ignore */ '../level/' + 'collision');
  return col.CollisionWorld.fromLayout({ ...L, props: L.props.filter((p) => p.id !== propId) });
}
interface Spot { floor: FloorId; seed: number; level: SimLevel; spot: HideSpotDef; prop: PropDef; without: ICollisionWorld }
/** Up to n spots per hide prop kind over the real floors (seeds 9101..). */
async function spotsPerKind(n: number, monster: MonsterKind): Promise<Spot[]> {
  const out: Spot[] = [];
  const found = new Map<string, number>();
  for (const floor of FLOORS) {
    for (let seed = 9101; seed <= 9104 && HIDE_KINDS.some((k) => (found.get(k) ?? 0) < n); seed++) {
      const L = await level(floor, seed, monster);
      for (const spot of L.layout.hideSpots) {
        const prop = L.layout.props.find((p) => p.id === spot.propId)!;
        if ((found.get(prop.kind) ?? 0) >= n) continue;
        found.set(prop.kind, (found.get(prop.kind) ?? 0) + 1);
        out.push({ floor, seed, level: L, spot, prop, without: await worldWithout(L.layout, prop.id) });
      }
    }
  }
  return out;
}

/** Oracle: the client shows q on the hidden camcorder (in frame, not under the overlay, no drawn part of the furniture
 *  in the way, line of sight through the rest of the level). */
function clientShows(sp: Spot, pose: Pick<CamPose, 'eye' | 'yaw' | 'pitch'>, q: Vec3): boolean {
  const fr = frame(pose, q);
  if (!fr || Math.abs(fr.h) > 1 || Math.abs(fr.v) > 1) return false;
  const ov = (HIDE_VIEW.overlays as Record<string, OverlayMask>)[sp.spot.kind] ?? (HIDE_VIEW.overlays as Record<string, OverlayMask>)[HIDE_VIEW.defaultOverlay];
  if (overlayCovers(ov, fr.h, fr.v)) return false;
  const e = toLocal(sp.prop, pose.eye), t = toLocal(sp.prop, q);
  const d = Math.hypot(t.x - e.x, t.y - e.y, t.z - e.z);
  if (rayTris(e, { x: (t.x - e.x) / d, y: (t.y - e.y) / d, z: (t.z - e.z) / d }, trisOf(sp.prop.kind), d) < d) return false;
  return losSlack(sp.without, pose.eye, q, CAMCORDER.losSlackM, true);
}

/** Oracle for an observer's eye (independent of camview.leaveOwn): line of sight in the world without the hiding prop,
 *  and the segment (sampled every 2 cm) never enters the prop's own collision boxes once it is outside them (from an
 *  eye outside them: never at all; a desk seen across from beside it blocks). */
function plainView(sp: Spot, q: Vec3): boolean {
  const eye = sp.spot.eye;
  if (!sp.without.lineOfSight(eye, q)) return false;
  const c = PROPS[sp.prop.kind];
  const own = (c.col ?? [localBounds(c)]).map(box);
  const d = Math.hypot(q.x - eye.x, q.y - eye.y, q.z - eye.z);
  const n = Math.ceil(d / 0.02);
  let left = false;
  for (let i = 0; i <= n; i++) {
    const k = i / n;
    const p = toLocal(sp.prop, { x: eye.x + (q.x - eye.x) * k, y: eye.y + (q.y - eye.y) * k, z: eye.z + (q.z - eye.z) * k });
    const inOwn = own.some((b) => inBox(p, b));
    if (!inOwn) left = true;
    else if (left) return false;
  }
  return true;
}

/** A SimCore with p1 hidden in the spot (monster disabled); returns it and p1's camcorder pose for a look. */
function hiddenSim(sp: Spot, monster: MonsterKind, players = 1): SimCore {
  const s = new SimCore({ start: makeStart({ seed: sp.seed, floor: sp.floor, monster, players }), host: memoryHost(), level: sp.level, flags: { monsterDisabled: true, directorDisabled: true, noCatch: true } });
  s.step(1 / 30);
  s.players.get('p1')!.pos = { ...sp.spot.exit };
  s.applyAction('p1', { a: 'use', id: sp.spot.id });
  s.step(1 / 30);
  return s;
}
type Internals = { camPose(p: unknown): CamPose; survivorViews(): SurvivorView[]; aiWorld: { survivors: () => readonly SurvivorView[] } };
const internals = (s: SimCore) => s as unknown as Internals;

const monsterPts = (pos: Vec3, kind: MonsterKind = CLERK): Vec3[] => OBJECTIVES.shotEval.monsterPointsFrac.map((f: number) => withY(pos, pos.y + monsterConfig(kind).height * f));
/** Walkable monster positions in front of a look (distance x angle), not overlapping solids. */
function positions(L: SimLevel, eye: Vec3, yaw: number, kind: MonsterKind = CLERK): Vec3[] {
  const cfg = monsterConfig(kind);
  const out: Vec3[] = [];
  for (const d of [2.5, 4, 6, 9, 13]) for (const da of [-25, -10, 0, 10, 25]) {
    const a = yaw + da * DEG;
    const p = { x: eye.x - Math.sin(a) * d, y: 0, z: eye.z - Math.cos(a) * d };
    if (L.nav.isWalkable(p) && !L.collision.overlapsCapsule(p, cfg.radius, cfg.height)) out.push(p);
  }
  return out;
}

/** Hide p1, the Clerk standing still at `at`; film for 4 s, camera down 2 s; clips of p1 with the monster. */
function filmFromSpot(sp: Spot, at: Vec3, plant?: (s: SimCore) => void): number {
  const s = new SimCore({ start: makeStart({ seed: sp.seed, floor: sp.floor, monster: CLERK }), host: memoryHost(), level: sp.level, flags: { monsterDisabled: true, directorDisabled: true, noCatch: true } });
  plant?.(s);
  s.step(1 / 30);
  s.players.get('p1')!.pos = { ...sp.spot.exit };
  s.applyAction('p1', { a: 'use', id: sp.spot.id });
  s.step(1 / 30);
  expect(s.players.get('p1')!.hiddenIn).toBe(sp.spot.id);
  s.monsters[0].pos = { ...at };
  let seq = 1;
  const intent = (cam: boolean): Intent => ({ seq: ++seq, pos: { ...s.players.get('p1')!.pos }, yaw: sp.spot.yaw, pitch: 0, stance: 'stand', gait: 'idle', flashlight: false, camcorder: cam, holdBreath: false });
  for (let i = 0; i < 30 * 6; i++) { s.applyIntent('p1', intent(i < 30 * 4)); s.monsters[0].pos = { ...at }; s.step(1 / 30); }
  return s.debug().clips.filter((k) => k.player === 'p1' && k.tags.includes('monster')).length;
}
/** The planted first wave-3 fix: the furniture's own boxes left out, any way out, no overlay. */
const plantV1 = (s: SimCore) => {
  const I = internals(s);
  const orig = I.camPose.bind(s);
  I.camPose = (p) => { const c = orig(p); return c.hide ? { ...c, hide: { own: c.hide.own, open: c.hide.own, overlay: null } } : c; };
};
/** The planted wave-2 eye: no hide frame (the line of sight from the eye, blocked by its own furniture). */
const plantNoHide = (s: SimCore) => {
  const I = internals(s);
  const orig = I.camPose.bind(s);
  I.camPose = (p) => { const c = orig(p); return { eye: c.eye, yaw: c.yaw, pitch: c.pitch }; };
};

live('hidden camcorder on real levels: the Sim films what the client shows', () => {
  it(`every hide prop kind, 2 spots each, the Clerk at 5 distances x 5 angles, 3 looks: per scored point (head, chest) the Sim's camcorder agrees with the oracle (closed kinds: nothing, by rule; the slivers the client shows between their slats are counted); end to end a clip exactly when the oracle shows the Clerk; planted wave-2 eye: too few, planted first wave-3 fix: too many`, async () => {
    if (!glb) { log('NOT EXERCISED: props.glb missing'); return; }
    const spots = await spotsPerKind(2, CLERK);
    const byKind = new Map<string, { n: number; agree: number; over: number; under: number; pv1: number; pNo: number; seen: number; slivers: number; ex: string[] }>();
    const e2e: Array<{ sp: Spot; at: Vec3; expect: boolean }> = [];
    for (const sp of spots) {
      const s = hiddenSim(sp, CLERK);
      expect(s.players.get('p1')!.hiddenIn).toBe(sp.spot.id);
      const p = s.players.get('p1')!;
      const lim = LIMITS[sp.spot.kind] ?? LIMITS.default;
      const st = byKind.get(sp.prop.kind) ?? { n: 0, agree: 0, over: 0, under: 0, pv1: 0, pNo: 0, seen: 0, slivers: 0, ex: [] };
      // closed by rule (hideView.props [] : louvred doors, vent slits): the camcorder scores nothing through them
      const closed = Array.isArray(HIDE_VIEW.props[sp.prop.kind]) && HIDE_VIEW.props[sp.prop.kind].length === 0;
      let clear: Vec3 | null = null, covered: Vec3 | null = null;
      for (const [fy, fp] of [[0, 0], [-0.6, 0.6], [0.6, -0.6]]) {
        p.yaw = sp.spot.yaw + fy * lim.yawDeg * DEG; p.pitch = fp * lim.pitchDeg * DEG;
        const pose = internals(s).camPose(p);
        expect(pose.hide).toBeDefined();
        const v1: CamPose = { ...pose, hide: { own: pose.hide!.own, open: pose.hide!.own, overlay: null } };
        const noHide: CamPose = { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch };
        for (const at of positions(sp.level, pose.eye, pose.yaw)) {
          const pts = monsterPts(at);
          let anyShown = false, anyPlain = false;
          for (const q of pts) {
            const drawn = clientShows(sp, pose, q);
            if (closed && drawn) st.slivers++;
            const oracle = drawn && !closed;
            const model = camView(pose, q, sp.level.collision).inView;
            st.n++;
            if (oracle) st.seen++;
            if (oracle === model) st.agree++;
            else if (model) { st.over++; if (st.ex.length < 4) st.ex.push(`over ${sp.floor}/${sp.seed} ${sp.spot.id} (${q.x.toFixed(2)}, ${q.y.toFixed(2)}, ${q.z.toFixed(2)})`); }
            else { st.under++; if (st.ex.length < 4) st.ex.push(`under ${sp.floor}/${sp.seed} ${sp.spot.id} (${q.x.toFixed(2)}, ${q.y.toFixed(2)}, ${q.z.toFixed(2)})`); }
            if (camView(v1, q, sp.level.collision).inView && !drawn) st.pv1++;
            if (!camView(noHide, q, sp.level.collision).inView && oracle) st.pNo++;
            anyShown ||= oracle;
            anyPlain ||= losSlack(sp.without, pose.eye, q, CAMCORDER.losSlackM, true) && camView(v1, q, sp.level.collision).inView;
          }
          if (fy === 0 && fp === 0) {
            if (anyShown && !clear) clear = at;
            if (!anyShown && anyPlain && !covered) covered = at; // in plain view of the eye, but the client hides it
          }
        }
      }
      byKind.set(sp.prop.kind, st);
      if (clear) e2e.push({ sp, at: clear, expect: true });
      if (covered) e2e.push({ sp, at: covered, expect: false });
    }
    const rows: string[] = [];
    let N = 0, A = 0, O = 0, U = 0, PV1 = 0, PNO = 0;
    for (const [k, st] of [...byKind].sort()) {
      rows.push(`${k.padEnd(15)} points ${st.n}: shown by the client ${st.seen}${st.slivers ? ` (+ ${st.slivers} between slats, closed by rule)` : ''}, Sim agrees ${st.agree}, Sim only ${st.over}, client only ${st.under} | planted first fix: Sim only ${st.pv1}; planted wave-2 eye: client only ${st.pNo}${st.ex.length ? ' | ' + st.ex.join('; ') : ''}`);
      N += st.n; A += st.agree; O += st.over; U += st.under; PV1 += st.pv1; PNO += st.pNo;
    }
    // end to end through the clip recorder: one clear and one covered position per spot (where the level has them)
    let e2eOk = 0, e2eV1 = 0, e2eNo = 0, nClear = 0, nCovered = 0;
    const kindsClear = new Set<string>(), kindsCovered = new Set<string>();
    for (const c of e2e) {
      const clips = filmFromSpot(c.sp, c.at);
      if ((clips > 0) === c.expect) e2eOk++;
      else rows.push(`END TO END MISMATCH ${c.sp.prop.kind} ${c.sp.floor}/${c.sp.seed} ${c.sp.spot.id} expected ${c.expect ? 'a clip' : 'none'}, got ${clips}`);
      if (c.expect) { nClear++; kindsClear.add(c.sp.prop.kind); if (filmFromSpot(c.sp, c.at, plantNoHide) === 0 && insideOwn(c.sp)) e2eNo++; }
      else { nCovered++; kindsCovered.add(c.sp.prop.kind); if (filmFromSpot(c.sp, c.at, plantV1) > 0) e2eV1++; }
    }
    rows.push(`total points ${N}: agree ${A} (${pct(A, N)}), Sim only ${O}, client only ${U}; planted first fix: Sim only ${PV1}; planted wave-2 eye: client only ${PNO}`);
    rows.push(`end to end: ${e2eOk}/${e2e.length} as the oracle says (clear ${nClear}: ${[...kindsClear].sort().join(', ')}; covered ${nCovered}: ${[...kindsCovered].sort().join(', ')}); planted wave-2 eye: ${e2eNo} clear eye-inside spots lose their clip; planted first fix: ${e2eV1}/${nCovered} covered positions give a clip`);
    log(`\n  ${rows.join('\n  ')}`);
    expect([...byKind.keys()].sort()).toEqual(HIDE_KINDS);
    expect(O / N).toBeLessThanOrEqual(0.02);
    expect(U / N).toBeLessThanOrEqual(0.02);
    expect(e2eOk).toBe(e2e.length);
    expect(nClear).toBeGreaterThan(0);
    expect(nCovered).toBeGreaterThan(0);
    // the check can fail both ways
    expect(PV1).toBeGreaterThan(O * 5 + 20);
    expect(PNO).toBeGreaterThan(U * 5 + 20);
    expect(e2eV1).toBeGreaterThan(0);
    expect(e2eNo).toBeGreaterThan(0);
  }, 900_000);

  it('the reported case: lobby seed 1234, desk spots hide:1 and hide:3 (eye y 0.85), the Clerk in front where the client shows it: a clip each (planted wave-2 opening rule: none)', async () => {
    if (!glb) { log('NOT EXERCISED: props.glb missing'); return; }
    const L = await level('lobby', 1234, CLERK);
    const out: string[] = [];
    for (const id of ['hide:1', 'hide:3']) {
      const spot = L.layout.hideSpots.find((h) => h.id === id)!;
      const prop = L.layout.props.find((p) => p.id === spot.propId)!;
      const sp: Spot = { floor: 'lobby', seed: 1234, level: L, spot, prop, without: await worldWithout(L.layout, prop.id) };
      const pose = { eye: spot.eye, yaw: spot.yaw, pitch: 0 };
      const at = [6, 5, 4, 7, 8].flatMap((d) => [0, 10, -10].map((da) => ({ x: spot.eye.x - Math.sin(spot.yaw + da * DEG) * d, y: 0, z: spot.eye.z - Math.cos(spot.yaw + da * DEG) * d })))
        .find((p) => L.nav.isWalkable(p) && !L.collision.overlapsCapsule(p, monsterConfig(CLERK).radius, monsterConfig(CLERK).height) && monsterPts(p).every((q) => clientShows(sp, pose, q)));
      expect(at).toBeDefined();
      const now = filmFromSpot(sp, at!);
      const e = spot.eye, x = spot.exit, f = 0.8;
      const opening = { x: e.x + (x.x - e.x) * f, y: e.y, z: e.z + (x.z - e.z) * f };
      const old = filmFromSpot(sp, at!, (s) => { internals(s).camPose = (p) => ({ eye: opening, yaw: (p as { yaw: number }).yaw, pitch: (p as { pitch: number }).pitch }); });
      out.push(`${id} ${prop.kind} eye (${e.x.toFixed(2)}, ${e.y.toFixed(2)}, ${e.z.toFixed(2)}), Clerk at ${Math.hypot(at!.x - e.x, at!.z - e.z).toFixed(1)} m: clips now ${now}, planted opening rule ${old}`);
      expect(now).toBeGreaterThan(0);
      expect(old).toBe(0);
    }
    log(`\n  ${out.join('\n  ')}`);
  }, 300_000);
});

function insideOwn(sp: Spot): boolean {
  const c = PROPS[sp.prop.kind];
  const e = toLocal(sp.prop, sp.spot.eye);
  return (c.col ?? [localBounds(c)]).map(box).some((b) => inBox(e, b));
}

// ───────────────────────────── 3. hidden observers (statue rule) and the Guest's face ─────────────────────────────

live('hidden eyes on real levels: the statue rule and the Guest\'s face trigger', () => {
  it('every hide prop kind: a Mannequin body in plain view of the hidden eye (on screen, line of sight without the furniture) is observed; planted (the eye blocked by its own furniture, the wave-2 rule): the eye-inside spots observe nothing', async () => {
    const spots = await spotsPerKind(4, 'mannequins');
    const M = monsterConfig('mannequins');
    const rules = observeRules(M.behaviour.observerRangeM ?? 25, { bodyRadiusM: M.radius });
    let cases = 0, observed = 0, plantedMissed = 0, eyeInside = 0;
    const missing: string[] = [];
    const per = new Map<string, number>();
    for (const sp of spots) {
      const s = hiddenSim(sp, 'mannequins');
      const sv = internals(s).survivorViews().find((v) => v.id === 'p1')!;
      expect(sv.hiddenIn).toBe(sp.spot.id);
      expect(sv.hide).toBeDefined();
      const inside = insideOwn(sp);
      for (const at of positions(sp.level, sp.spot.eye, sp.spot.yaw, 'mannequins')) {
        const pts = bodyPoints(at, M.height);
        const vx = at.x - sv.eye.x, vz = at.z - sv.eye.z;
        const spans = bodySpansOnScreen(vx, vz, pts[pts.length - 1].y - sv.eye.y, pts[0].y - sv.eye.y, sv.yaw, sv.pitch, rules);
        const onScreen = pts.filter((q) => spans.some(([a, b]) => q.y - sv.eye.y >= a && q.y - sv.eye.y <= b));
        if (!onScreen.some((q) => plainView(sp, q))) continue; // not in plain view of the eye
        cases++;
        if (inside) eyeInside++;
        per.set(sp.prop.kind, (per.get(sp.prop.kind) ?? 0) + 1);
        if (observedHow(pts, sv, sp.level.collision, rules) === 'eye') observed++;
        else if (missing.length < 6) missing.push(`${sp.prop.kind} ${sp.floor}/${sp.seed} ${sp.spot.id} body (${at.x.toFixed(2)}, ${at.z.toFixed(2)})`);
        if (inside && observedHow(pts, { ...sv, hide: undefined }, sp.level.collision, rules) !== 'eye') plantedMissed++;
      }
    }
    log(`hidden observers: ${observed}/${cases} plain-view bodies observed over ${per.size} prop kinds (${[...per].map(([k, n]) => `${k} ${n}`).join(', ')})${missing.length ? '; MISSED ' + missing.join('; ') : ''}; planted wave-2 eye: ${plantedMissed}/${eyeInside} eye-inside cases unobserved`);
    expect([...per.keys()].sort()).toEqual(HIDE_KINDS);
    expect(observed).toBe(cases);
    expect(plantedMissed).toBeGreaterThan(eyeInside / 2);
  }, 900_000);

  it('a hidden watcher holds a Mannequin still (counter, bed, wardrobe): the body does not move a centimetre in 8 s while p2 stands in its sight facing away; planted (hidden eyes ignored): it walks', async () => {
    const want = ['counter_steel', 'bed_double', 'wardrobe'];
    const M = monsterConfig('mannequins');
    // per kind the first spot with a body position 3.5-6 m in front of the hidden eye, in plain view
    const all = await spotsPerKind(4, 'mannequins');
    const spots: Array<Spot & { body: Vec3 }> = [];
    for (const k of want) {
      for (const sp of all.filter((s) => s.prop.kind === k)) {
        const body = [4, 5, 3.5, 3, 6, 2.5].flatMap((d) => [0, 10, -10, 20, -20].map((da) => ({ x: sp.spot.eye.x - Math.sin(sp.spot.yaw + da * DEG) * d, y: 0, z: sp.spot.eye.z - Math.cos(sp.spot.yaw + da * DEG) * d })))
          .find((p) => sp.level.nav.isWalkable(p) && !sp.level.collision.overlapsCapsule(p, M.radius, M.height) && bodyPoints(p, M.height).some((q) => plainView(sp, q)));
        if (body) { spots.push({ ...sp, body }); break; }
      }
    }
    const rows: string[] = [];
    for (const sp of spots) {
      const body = sp.body;
      const run = (plant: boolean) => {
        const s = new SimCore({ start: makeStart({ seed: sp.seed, floor: sp.floor, monster: 'mannequins', players: 2 }), host: memoryHost(), level: sp.level, flags: { monsterCount: 1, monsterSpawn: body!, monsterNoBias: true, directorDisabled: true, noCatch: true } });
        const m = s.monsters[0] as unknown as { pos: Vec3; wakeS: number };
        s.players.get('p1')!.pos = { ...sp.spot.exit };
        s.applyAction('p1', { a: 'use', id: sp.spot.id });
        // p2 at the spot's exit, in the body's sight, facing away from it
        const p2 = { ...sp.spot.exit };
        s.players.get('p2')!.pos = p2;
        while (s.time - TUNING.round.arrivalSeconds < m.wakeS + 1 / 30) s.step(1 / 30);
        s.drainEvents();
        if (plant) {
          const w = internals(s).aiWorld;
          const orig = w.survivors.bind(w);
          w.survivors = () => orig().filter((v) => !v.hiddenIn);
        }
        const away = Math.atan2(-(body!.x - p2.x), -(body!.z - p2.z)) + Math.PI;
        let path = 0, prev = { ...m.pos };
        runRound(s, { p1: new IdleBot({ yaw: sp.spot.yaw }), p2: new IdleBot({ yaw: away }) }, { maxSeconds: 8, onTick: () => { path += dist2(prev, m.pos); prev = { ...m.pos }; } });
        return { path, hidden: s.players.get('p1')!.hiddenIn === sp.spot.id };
      };
      const now = run(false), planted = run(true);
      rows.push(`${sp.prop.kind} ${sp.floor}/${sp.seed} ${sp.spot.id}: body moved ${now.path.toFixed(3)} m (p1 hidden ${now.hidden}) | planted hidden eyes ignored: ${planted.path.toFixed(2)} m`);
      expect(now.hidden).toBe(true);
      expect(now.path).toBe(0);
      expect(planted.path).toBeGreaterThan(0.3);
    }
    log(`\n  ${rows.join('\n  ')}`);
    expect(spots.map((s) => s.prop.kind).sort()).toEqual([...want].sort());
  }, 600_000);

  it('the Guest\'s "wrong face on the camcorder" trigger films through the same hide frame as the clips: from under a steel counter (clear view) the face is caught, from a wardrobe (louvres) never; planted (no hide frame): the counter goes blind', async () => {
    const G: MonsterKind = 'guest214';
    const head = (p: Vec3) => withY(p, monsterConfig(G).height * AI.eyeHeightFrac);
    // per kind the first spot where the Guest's head is shown (counter) / in plain view of the eye (wardrobe), within faceRangeM
    const all = await spotsPerKind(4, G);
    const spots: Array<Spot & { at: Vec3 }> = [];
    for (const k of ['counter_steel', 'wardrobe']) {
      for (const sp of all.filter((s) => s.prop.kind === k)) {
        const pose = { eye: sp.spot.eye, yaw: sp.spot.yaw, pitch: 0 };
        const at = [6, 7, 8, 5, 9, 4].flatMap((d) => [0, 10, -10].map((da) => ({ x: sp.spot.eye.x - Math.sin(sp.spot.yaw + da * DEG) * d, y: 0, z: sp.spot.eye.z - Math.cos(sp.spot.yaw + da * DEG) * d })))
          .find((p) => sp.level.nav.isWalkable(p) && !sp.level.collision.overlapsCapsule(p, monsterConfig(G).radius, monsterConfig(G).height)
            && Math.hypot(p.x - sp.spot.eye.x, p.z - sp.spot.eye.z) < MIMIC.faceRangeM
            && (k === 'counter_steel' ? clientShows(sp, pose, head(p)) : plainView(sp, head(p))));
        if (at) { spots.push({ ...sp, at }); break; }
      }
    }
    const rows: string[] = [];
    for (const sp of spots) {
      const at: Vec3 | undefined = sp.at;
      const run = (plant: boolean) => {
        const s = new SimCore({ start: makeStart({ seed: sp.seed, floor: sp.floor, monster: G, players: 2 }), host: memoryHost(), level: sp.level, flags: { directorDisabled: true, noCatch: true, monsterNoBias: true } });
        s.players.get('p1')!.pos = { ...sp.spot.exit };
        s.applyAction('p1', { a: 'use', id: sp.spot.id });
        if (plant) {
          const w = internals(s).aiWorld;
          const orig = w.survivors.bind(w);
          w.survivors = () => orig().map((v) => ({ ...v, hide: undefined }));
        }
        skipArrival(s); // the Guest sleeps through the arrival
        const m = s.monsters[0] as unknown as { pos: Vec3; faceT: Record<PlayerId, number>; trigger: string | null };
        let seq = 1, best = 0, revealed = false;
        for (let i = 0; i < 30 * 6; i++) {
          m.pos = { ...at! };
          s.applyIntent('p1', { seq: ++seq, pos: { ...s.players.get('p1')!.pos }, yaw: sp.spot.yaw, pitch: 0, stance: 'stand', gait: 'idle', flashlight: false, camcorder: true, holdBreath: false });
          s.step(1 / 30);
          best = Math.max(best, m.faceT.p1 ?? 0);
          if (m.trigger === 'face') revealed = true;
        }
        return { best, revealed, hidden: s.players.get('p1')!.hiddenIn === sp.spot.id };
      };
      const now = run(false), planted = run(true);
      rows.push(`${sp.prop.kind} ${sp.floor}/${sp.seed} ${sp.spot.id}, Guest at ${Math.hypot(at!.x - sp.spot.eye.x, at!.z - sp.spot.eye.z).toFixed(1)} m: face filmed up to ${now.best.toFixed(2)} s, revealed ${now.revealed} (hidden ${now.hidden}) | planted no hide frame: ${planted.best.toFixed(2)} s, revealed ${planted.revealed}`);
      expect(now.hidden).toBe(true);
      if (sp.prop.kind === 'counter_steel') {
        expect(now.revealed).toBe(true);
        expect(planted.best).toBe(0);
        expect(planted.revealed).toBe(false);
      } else {
        expect(now.best).toBe(0);
        expect(now.revealed).toBe(false);
      }
    }
    log(`\n  ${rows.join('\n  ')}`);
    expect(spots.length).toBe(2);
  }, 600_000);
});

