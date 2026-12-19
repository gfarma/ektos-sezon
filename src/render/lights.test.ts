// LightPool invariants (SPEC "Lights"), run in Node (three.js needs no WebGL for this):
//   - a fixture is served by at most one pool light (no double intensity), at any moment, under random light events
//   - cross-fades never jump (weight moves at most fadePerS * dt per frame), light count never changes
//   - with setOcclusion, fixtures behind a wall get no pool light; furniture you hide behind does not black out a room
//   - the camcorder IR illuminator only shines in camcorder/hunter camera mode, also at render time
//   - a pool light hidden by someone else is reported and restored
//   - reassign / audit (every lights.assignIntervalS) allocate nothing once optimised
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { QUALITY, TUNING } from '../core/config';
import type { LightMode, Vec3 } from '../sim/types';
import { LightPool, layoutRoomOf, withLayoutRooms, type FixtureLike, type OcclusionTest } from './lights';
import { KIT } from '../core/config';
import type { LevelLayout } from '../level/layout';
import { setCameraMode } from './layers';
import RCFG from './render.json';

beforeAll(() => {
  // createFlashlightCookie() paints a 2D canvas; its pixels are not under test here.
  const ctx = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => undefined };
  (globalThis as { document?: unknown }).document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
});
afterEach(() => vi.restoreAllMocks());

const fx = (id: string, z: number, mode: LightMode = 'on', x = 0): FixtureLike => ({ id, pos: { x, y: 2.6, z }, color: 0xffffff, intensity: 9, range: 7, mode });
const sceneLightCount = (s: THREE.Scene): number => { let n = 0; s.traverse((o) => { if ((o as THREE.Light).isLight) n++; }); return n; };

interface Violation { t: number; what: string }

/** Every invariant of one frame; returns the violations (empty = fine). */
function checkFrame(pool: LightPool, byId: Map<string, FixtureLike>, prevWeights: number[] | null, dt: number, t: number): Violation[] {
  const out: Violation[] = [];
  const a = pool.assignment();
  const curs = a.map((s) => s.fixture).filter((x): x is string => x !== null);
  const nexts = a.map((s) => s.next).filter((x): x is string => x !== null);
  if (new Set(curs).size !== curs.length) out.push({ t, what: `fixture in two slots: ${curs.join(',')}` });
  if (new Set(nexts).size !== nexts.length) out.push({ t, what: `fixture pending in two slots: ${nexts.join(',')}` });
  for (const n of nexts) if (curs.includes(n)) out.push({ t, what: `fixture ${n} pending while another slot serves it` });
  const sum = new Map<string, number>();
  for (const s of a) if (s.fixture) sum.set(s.fixture, (sum.get(s.fixture) ?? 0) + s.intensity);
  for (const [id, v] of sum) {
    const f = byId.get(id)!;
    if (v > f.intensity * RCFG.lights.fixtureIntensityScale + 1e-6) out.push({ t, what: `fixture ${id} at ${v} > ${f.intensity}` });
  }
  if (prevWeights) {
    a.forEach((s, i) => {
      const step = Math.abs(s.weight - prevWeights[i]);
      if (step > RCFG.lights.fadePerS * dt + 1e-9) out.push({ t, what: `slot ${i} weight jumped ${prevWeights[i]} -> ${s.weight}` });
    });
  }
  return out;
}

describe('LightPool assignment', () => {
  it('reviewer scenario: fewer lit fixtures than slots never doubles a fixture', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.low); // 3 point slots
    const list = [fx('X', -2), fx('Z', -4), fx('Y', -6, 'off'), fx('W', -8)];
    const byId = new Map(list.map((f) => [f.id, f]));
    const v = new THREE.Vector3(0, 1.6, 0);
    const lights0 = sceneLightCount(scene);
    const bad: Violation[] = [];
    let t = 0;
    let prev: number[] | null = null;
    const run = (s: number): void => {
      for (let i = 0; i < Math.round(s / 0.016); i++) {
        pool.update(0.016, v, 10 + t); // the shared clock runs: mode changes are latched on the flicker grid
        t += 0.016;
        bad.push(...checkFrame(pool, byId, prev, 0.016, t));
        prev = pool.assignment().map((x) => x.weight);
      }
    };
    pool.setFixtures(list); run(0.6);
    expect(pool.assignment().map((s) => s.fixture).sort()).toEqual(['W', 'X', 'Z']);
    pool.setFixtureMode('Y', 'on'); byId.set('Y', { ...byId.get('Y')!, mode: 'on' }); run(0.1);
    // switched off: each keeps its slot while its light fades on the grid (<= one slot to the event + offRampS, then
    // dark at the next slot), then the slot is freed
    pool.setFixtureMode('X', 'off'); pool.setFixtureMode('W', 'off'); run(0.3);
    const held = pool.assignment().map((s) => s.fixture);
    expect(held).toContain('X'); // not dropped at once: a slot falling to 0 in one frame was a cut to black
    run(2.2);
    const per: Record<string, number> = {};
    for (const s of pool.assignment()) if (s.fixture) per[s.fixture] = (per[s.fixture] ?? 0) + s.intensity;
    expect(bad).toEqual([]);
    expect(per).toEqual({ Y: 9 * RCFG.lights.fixtureIntensityScale, Z: 9 * RCFG.lights.fixtureIntensityScale });
    expect(sceneLightCount(scene)).toBe(lights0);
    pool.dispose();
  });

  it('random light events and a moving viewer: invariants hold for 60 s, and the pool settles on the nearest fixtures', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.medium); // 5 point slots
    let seed = 7;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const modes: LightMode[] = ['on', 'off', 'flicker', 'dying'];
    const list = Array.from({ length: 30 }, (_, i) => fx(`L${i}`, -i * 2.2, modes[i % 4], (i % 3) - 1));
    const byId = new Map(list.map((f) => [f.id, f]));
    pool.setFixtures(list);
    const lights0 = sceneLightCount(scene);
    const v = new THREE.Vector3(0, 1.6, 0);
    const bad: Violation[] = [];
    let prev: number[] | null = null;
    const dt = 1 / 60;
    let frames = 0;
    for (let k = 0; k < 60 * 60; k++) {
      const t = k * dt;
      v.z = -30 + 30 * Math.cos(t * 0.21); // walks the corridor back and forth
      if (rnd() < 0.08) { // ~5 light events per second
        const f = list[Math.floor(rnd() * list.length)];
        const m = modes[Math.floor(rnd() * modes.length)];
        byId.set(f.id, { ...f, mode: m });
        if (rnd() < 0.5) pool.setFixtureMode(f.id, m); else pool.setFixtures([...byId.values()]);
      }
      pool.update(dt, v, t);
      bad.push(...checkFrame(pool, byId, prev, dt, t));
      prev = pool.assignment().map((x) => x.weight);
      frames++;
    }
    expect(frames).toBe(3600);
    expect(bad.slice(0, 5)).toEqual([]);
    expect(sceneLightCount(scene)).toBe(lights0);
    // settle: everything 'on', viewer still → exactly the 5 nearest, at full weight
    for (const f of list) pool.setFixtureMode(f.id, 'on');
    v.set(0, 1.6, -11);
    for (let k = 0; k < 120; k++) pool.update(dt, v, 0);
    const nearest = [...list].sort((p, q) => Math.hypot(p.pos.x - v.x, p.pos.y - v.y, p.pos.z - v.z) - Math.hypot(q.pos.x - v.x, q.pos.y - v.y, q.pos.z - v.z) || (p.id < q.id ? -1 : 1)).slice(0, 5).map((f) => f.id);
    expect(pool.assignment().map((s) => s.fixture).sort()).toEqual([...nearest].sort());
    expect(pool.assignment().every((s) => s.weight === 1 && Math.abs(s.intensity - 9 * RCFG.lights.fixtureIntensityScale) < 1e-9)).toBe(true);
    pool.dispose();
  });
});

describe('LightPool occlusion', () => {
  // A wall across the corridor at z = -5 (floor to ceiling), and a wardrobe (y < 2.1) between the viewer and fixture A.
  const crosses = (a: Vec3, b: Vec3, z: number): Vec3 | null => {
    if ((a.z - z) * (b.z - z) >= 0) return null;
    const k = (z - a.z) / (b.z - a.z);
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z };
  };
  const world: OcclusionTest & { rays: number } = {
    rays: 0,
    lineOfSight(a: Vec3, b: Vec3): boolean {
      this.rays++;
      if (crosses(a, b, -5)) return false;
      const w = crosses(a, b, -0.5); // wardrobe front plane, 2.1 m tall
      return !(w && w.y < 2.1);
    },
  };
  const list = [fx('A', -1), fx('B', -3), fx('C', -5.5), fx('D', 6)];
  const settle = (pool: LightPool, v: THREE.Vector3): string[] => {
    for (let k = 0; k < 90; k++) pool.update(1 / 60, v, 0);
    return pool.assignment().filter((s) => s.weight > 0).map((s) => s.fixture!).sort();
  };

  it('without a test the next room leaks in; with it the far side of the wall is skipped', () => {
    const v = new THREE.Vector3(0, 1.6, 0);
    const p1 = new LightPool(new THREE.Scene(), QUALITY.low);
    p1.setFixtures(list);
    expect(settle(p1, v)).toEqual(['A', 'B', 'C']); // C is behind the wall: the leak
    p1.dispose();
    const p2 = new LightPool(new THREE.Scene(), QUALITY.low);
    p2.setFixtures(list);
    p2.setOcclusion(world);
    expect(settle(p2, v)).toEqual(['A', 'B', 'D']);
    expect(p2.lastLosTests).toBeLessThanOrEqual(2 * RCFG.lights.occlusion.maxTests);
    // hiding behind the wardrobe (eye low, ray to A blocked) does not black out the room: the ceiling probe sees A
    expect(settle(p2, new THREE.Vector3(0, 0.6, 0))).toEqual(['A', 'B', 'D']);
    p2.dispose();
  });
});

describe('LightPool visibility, rooms and minor kinds', () => {
  // Two rooms split by a wall at z = -5 with a doorway at x in [2, 3] (the ray passes only through the doorway).
  const crossesWall = (a: Vec3, b: Vec3): boolean => {
    if ((a.z + 5) * (b.z + 5) >= 0) return false;
    const k = (-5 - a.z) / (b.z - a.z);
    const x = a.x + (b.x - a.x) * k;
    return !(x >= 2 && x <= 3);
  };
  let rays = 0;
  const visible = (a: Vec3, b: Vec3): boolean => { rays++; return !crossesWall(a, b); };
  const roomOf = (p: Vec3): string | null => (p.z > -5 ? 'A' : 'B');
  const fk = (id: string, x: number, z: number, kind = 'fluo', mode: LightMode = 'on'): FixtureLike => ({ ...fx(id, z, mode, x), kind });
  let clock = 0; // the shared flicker clock runs (a mode change shows at a grid event, an 'off' fixture fades first)
  const lit = (pool: LightPool, v: THREE.Vector3): string[] => {
    for (let k = 0; k < 180; k++) pool.update(1 / 60, v, (clock += 1 / 60));
    return pool.assignment().filter((s) => s.weight > 0).map((s) => s.fixture!).sort();
  };

  it('exit signs never take a slot before an eligible working fixture; they fill what is left', () => {
    const pool = new LightPool(new THREE.Scene(), QUALITY.low); // 3 slots
    const v = new THREE.Vector3(0, 1.6, 0);
    // the two exit signs are the nearest fixtures; three working tubes further away
    pool.setFixtures([fk('S1', 0, -0.5, 'exit_sign'), fk('S2', 0.5, 0.5, 'exit_sign'), fk('T1', 0, -2), fk('T2', 0, 2.5), fk('T3', 1, -3.5)]);
    pool.setVisibility(visible, roomOf);
    expect(lit(pool, v)).toEqual(['T1', 'T2', 'T3']);
    expect(pool.lastPicks.minor).toBe(0);
    // one tube dies: the nearest sign gets the free slot
    pool.setFixtureMode('T3', 'off');
    expect(lit(pool, v)).toEqual(['S1', 'T1', 'T2']);
    expect(pool.lastPicks.minor).toBe(1);
    pool.dispose();
  });

  it('same-room fixtures need no ray; the next room only through the doorway', () => {
    const pool = new LightPool(new THREE.Scene(), QUALITY.medium); // 5 slots
    const list = [fk('A1', 0, -1), fk('A2', 0, -4), fk('B1', 0, -6), fk('B2', 3.5, -6.5), fk('B3', 0, -9)];
    pool.setFixtures(list);
    pool.setVisibility(visible, roomOf);
    rays = 0;
    // viewer in room A at x = 0: B1 is behind the wall, B2 is seen through the doorway, B3 is behind the wall
    expect(lit(pool, new THREE.Vector3(0, 1.6, -2))).toEqual(['A1', 'A2', 'B2']);
    expect(pool.lastPicks).toMatchObject({ sameRoom: 2, seen: 1, hidden: 2, viewerRoom: 'A' });
    expect(rays).toBeGreaterThan(0);
    expect(pool.lastLosTests).toBeLessThanOrEqual(2 * 3); // only the three room-B fixtures were ray-tested
    // without visibility (wave-1 behaviour) the wall leaks: all five
    pool.setVisibility(null);
    expect(lit(pool, new THREE.Vector3(0, 1.6, -2))).toEqual(['A1', 'A2', 'B1', 'B2', 'B3']);
    pool.dispose();
  });

  it('a same-room fixture beyond its range needs a ray (a corridor wraps around rooms)', () => {
    const pool = new LightPool(new THREE.Scene(), QUALITY.low);
    // both in room A; F is 9 m away (range 7) behind the wall stub: rejected; N is near: free
    pool.setFixtures([{ ...fk('N', 0, -3), room: 'A' }, { ...fk('F', 0, 7), room: 'A' }]);
    pool.setVisibility(() => false, roomOf);
    expect(lit(pool, new THREE.Vector3(0, 1.6, -2))).toEqual(['N']);
    expect(pool.lastPicks).toMatchObject({ sameRoom: 1, hidden: 1 });
    pool.dispose();
  });

  it('a fixture with its own room id is matched without roomOf on its position', () => {
    const pool = new LightPool(new THREE.Scene(), QUALITY.low);
    // the sconce sits on the wall plane (z = -5.0): its position alone is ambiguous, its room id is not
    pool.setFixtures([{ ...fk('W', 0, -5.0, 'sconce'), room: 'A' }]);
    pool.setVisibility(() => false, roomOf);
    expect(lit(pool, new THREE.Vector3(0, 1.6, -2))).toEqual(['W']);
    expect(pool.lastPicks).toMatchObject({ sameRoom: 1, seen: 0 });
    pool.dispose();
  });
});

describe('layout helpers', () => {
  it('layoutRoomOf reads the cell grid; withLayoutRooms takes LightDef.room for every fixture', () => {
    // 3 x 2 cells: row 0 = corridor corridor void, row 1 = room:101 room:101 room:102
    const C = KIT.cell;
    const zones = [['corridor', 'corridor'], ['corridor', 'corridor'], ['void', ''], ['guest_room', 'room:101'], ['guest_room', 'room:101'], ['guest_room', 'room:102']];
    const cells = zones.map(([zone, room], i) => ({ cx: i % 3, cz: Math.floor(i / 3), zone, room })) as unknown as LevelLayout['cells'];
    const layout = { w: 3, h: 2, cells };
    const roomOf = layoutRoomOf(layout);
    const at = (cx: number, cz: number): string | null => roomOf({ x: (cx + 0.5) * C, y: 1, z: (cz + 0.5) * C });
    expect([at(0, 0), at(1, 0), at(2, 0), at(0, 1), at(1, 1), at(2, 1)]).toEqual(['corridor', 'corridor', null, 'room:101', 'room:101', 'room:102']);
    expect(roomOf({ x: -0.1, y: 0, z: 1 })).toBeNull();
    expect(roomOf({ x: 3 * C + 0.1, y: 0, z: 1 })).toBeNull();
    // a sconce on the corridor side of the wall between z-rows sits exactly on the cell boundary: the id map decides
    const lights = [{ id: 'light:1', room: 'corridor' }, { id: 'light:2', room: 'room:102' }] as unknown as LevelLayout['lights'];
    const list = [{ ...fx('light:1', C, 'on', 0.5 * C) }, { ...fx('light:2', 1.5 * C, 'on', 2.5 * C) }, fx('light:9', 0)];
    expect(withLayoutRooms(list, { lights }).map((f) => f.room)).toEqual(['corridor', 'room:102', undefined]);
  });
});

describe('LightPool ambient', () => {
  it('one fixed hemisphere light from the constructor: setAmbient changes colour and intensity, never the light count', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.low);
    const hemis = (): THREE.HemisphereLight[] => { const o: THREE.HemisphereLight[] = []; scene.traverse((x) => { if ((x as THREE.HemisphereLight).isHemisphereLight) o.push(x as THREE.HemisphereLight); }); return o; };
    const n0 = sceneLightCount(scene);
    expect(hemis()).toHaveLength(1);
    expect(pool.ambient.intensity).toBe(0);
    expect(pool.lights()).toContain(pool.ambient);
    pool.setAmbient('#5b6d8c', 0.05, '#0d0b09');
    expect(pool.ambient.intensity).toBe(0.05);
    expect(pool.ambient.color.getHexString()).toBe('5b6d8c');
    expect(pool.ambient.groundColor.getHexString()).toBe('0d0b09');
    pool.setAmbient(0x222222, 0.1); // ground defaults to the sky colour
    expect(pool.ambient.groundColor.getHex()).toBe(0x222222);
    expect(sceneLightCount(scene)).toBe(n0);
    pool.dispose();
    expect(sceneLightCount(scene)).toBe(0);
  });
});

describe('LightPool IR gate and audit', () => {
  it('IR shines only through camcorder/hunter cameras, at update and at render time', () => {
    const scene = new THREE.Scene();
    const own = scene.onBeforeRender;
    const pool = new LightPool(scene, QUALITY.low);
    expect(scene.onBeforeRender).not.toBe(own);
    const cam = new THREE.PerspectiveCamera();
    scene.add(cam);
    pool.attachToCamera(cam);
    const E = TUNING.equipment.ir.intensity;
    const v = new THREE.Vector3();
    const res: Record<string, number> = {};
    pool.setIR(true);
    for (const m of ['eye', 'camcorder', 'hunter'] as const) { setCameraMode(cam, m); pool.update(0.016, v); res[m] = pool.ir.intensity; }
    expect(res).toEqual({ eye: 0, camcorder: E, hunter: E });
    // mode switched AFTER update (the client's order): the render-time gate decides with the rendering camera
    setCameraMode(cam, 'camcorder'); pool.update(0.016, v);
    setCameraMode(cam, 'eye');
    const r = null as unknown as THREE.WebGLRenderer;
    scene.onBeforeRender(r, scene, cam, null as unknown as THREE.BufferGeometry, null as unknown as THREE.Material, null as unknown as THREE.Group);
    expect(pool.ir.intensity).toBe(0);
    setCameraMode(cam, 'camcorder');
    scene.onBeforeRender(r, scene, cam, null as unknown as THREE.BufferGeometry, null as unknown as THREE.Material, null as unknown as THREE.Group);
    expect(pool.ir.intensity).toBe(E);
    pool.setIR(false);
    scene.onBeforeRender(r, scene, cam, null as unknown as THREE.BufferGeometry, null as unknown as THREE.Material, null as unknown as THREE.Group);
    expect(pool.ir.intensity).toBe(0);
    pool.dispose();
    expect(scene.onBeforeRender).toBe(own); // the scene's own hook is restored
  });

  it('reassign and audit allocate nothing (4 Hz all round long: no GC churn)', () => {
    // Exact heap growth: collect, run K calls, read the heap; rounds with a collection inside are dropped (u1 < u0).
    // The first version allocated 22-30 KB per reassign (candidate objects, a sort closure, Sets, a Map, filter).
    // Node built-ins without @types/node (not in this project): process.getBuiltinModule (Node >= 22.3)
    const nodeProcess = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process;
    const v8 = nodeProcess.getBuiltinModule('node:v8') as { setFlagsFromString(f: string): void; getHeapStatistics(): { used_heap_size: number } };
    const vm = nodeProcess.getBuiltinModule('node:vm') as { runInNewContext(code: string): unknown };
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.medium);
    const list: FixtureLike[] = [];
    for (let i = 0; i < 150; i++) list.push({ ...fx(`L${i}`, Math.floor(i / 15) * 3.3, i % 11 === 0 ? 'off' : 'on', (i % 15) * 3.1), kind: i % 13 === 0 ? 'exit_sign' : 'tube' });
    pool.setFixtures(list);
    const rooms = ['a', 'b', 'c', 'd'];
    pool.setVisibility((a, b) => ((Math.floor(a.x) + Math.floor(b.z)) & 3) !== 0, (p) => rooms[(Math.floor(p.x / 6) + Math.floor(p.z / 6)) & 3]);
    const priv = pool as unknown as { reassign(v: THREE.Vector3): void; audit(): void };
    const v = new THREE.Vector3(10, 1.6, 10);
    let i = 0;
    const call = (): void => { v.set(5 + (i % 400) * 0.08, 1.6, 4 + ((i * 7) % 300) * 0.08); i++; priv.reassign(v); priv.audit(); };
    for (let k = 0; k < 20000; k++) call(); // JIT warm-up (interpreted code boxes every double: ~1.4 KB per call)
    const per: number[] = [];
    const K = 100;
    for (let round = 0; round < 30; round++) {
      gc();
      const u0 = v8.getHeapStatistics().used_heap_size;
      for (let k = 0; k < K; k++) call();
      const u1 = v8.getHeapStatistics().used_heap_size;
      if (u1 >= u0) per.push((u1 - u0) / K);
    }
    per.sort((a, b) => a - b);
    expect(per.length).toBeGreaterThan(10);
    expect(per[per.length >> 1]).toBeLessThan(200); // bytes per reassign + audit (measured: at the empty-call floor)
    expect(pool.lastPicks.candidates).toBeGreaterThan(100); // the calls did real work
    pool.dispose();
  });

  it('a pool light hidden or removed by someone else is reported once and restored', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.low);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const n0 = sceneLightCount(scene);
    pool.ir.visible = false;
    pool.lights()[5].removeFromParent();
    expect(sceneLightCount(scene)).toBe(n0 - 1);
    pool.update(0.3, new THREE.Vector3());
    pool.update(0.3, new THREE.Vector3());
    expect(pool.ir.visible).toBe(true);
    expect(sceneLightCount(scene)).toBe(n0);
    expect(err).toHaveBeenCalledTimes(2);
    pool.dispose();
  });
});

describe('Flashlight gear (strong_flashlight: unlocks.json flashIntensityMult / flashRangeMult)', () => {
  it('brighter and longer for local and remote lights; angle, cookie, shadows and the light count unchanged', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.high); // volumetric cones + remote shadows: every gear target exists
    const E = TUNING.equipment.flashlight;
    const cam = new THREE.PerspectiveCamera();
    scene.add(cam);
    pool.attachToCamera(cam);
    const lights = [pool.local, pool.remote(0), pool.remote(1), pool.remote(2)];
    const base = [E.intensity, E.remoteIntensity, E.remoteIntensity, E.remoteIntensity];
    const before = lights.map((f) => ({ angle: f.light.angle, map: f.light.map, cast: f.light.castShadow, len: f.cone!.material.uniforms.uLength.value as number }));
    const n0 = sceneLightCount(scene);
    const v = new THREE.Vector3();
    // four frames: switching on ramps over flashlight.switchRampS (45 ms)
    const run = (): void => { for (const f of lights) f.setOn(true); for (let i = 0; i < 4; i++) pool.update(0.016, v, 1); };
    run();
    lights.forEach((f, i) => {
      expect(f.gear).toEqual({ intensityMult: 1, rangeMult: 1 });
      expect(f.light.intensity).toBeCloseTo(base[i], 6);
      expect(f.light.distance).toBe(E.distance);
    });
    const coneScale0 = pool.local.cone!.scale.x; // camera looks level: no floor cut
    const g = { intensityMult: 1.35, rangeMult: 1.25 };
    for (const f of lights) f.setGear(g);
    run();
    lights.forEach((f, i) => {
      expect(f.light.intensity).toBeCloseTo(base[i] * g.intensityMult, 6);
      expect(f.light.distance).toBeCloseTo(E.distance * g.rangeMult, 6); // the Sim's reach: tuning distance x the same path's factor
      expect(f.light.angle).toBe(before[i].angle);
      expect(f.light.map).toBe(before[i].map);
      expect(f.light.castShadow).toBe(before[i].cast);
      expect(f.cone!.material.uniforms.uLength.value).toBeCloseTo(before[i].len * g.rangeMult, 6);
    });
    expect(pool.local.cone!.scale.x).toBeCloseTo(coneScale0 * g.rangeMult, 6);
    expect(pool.local.level).toBe(1); // gear never leaks into the 0..1 level (dust, audio)
    // a remote slot handed to a player without the gear: back to plain
    pool.remote(1).setGear({ intensityMult: 1, rangeMult: 1 });
    run();
    expect(pool.remote(1).light.intensity).toBeCloseTo(E.remoteIntensity, 6);
    expect(pool.remote(1).light.distance).toBe(E.distance);
    // clamped to render.json flashlight.gearRange; missing / non-finite = 1
    const [lo, hi] = RCFG.flashlight.gearRange;
    pool.local.setGear({ intensityMult: 50, rangeMult: Number.NaN });
    expect(pool.local.gear).toEqual({ intensityMult: hi, rangeMult: 1 });
    pool.local.setGear({ intensityMult: 0 });
    expect(pool.local.gear).toEqual({ intensityMult: lo, rangeMult: 1 });
    expect(sceneLightCount(scene)).toBe(n0);
    pool.dispose();
  });

  it('the floor cut still holds on a longer cone (nothing below the floor)', () => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.high);
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 1.6, 0);
    cam.lookAt(0, 0, -1.2); // steeply down
    scene.add(cam);
    pool.attachToCamera(cam);
    const f = pool.local;
    f.setOn(true);
    f.setGear({ intensityMult: 1.35, rangeMult: 1.25 });
    pool.update(0.016, new THREE.Vector3(), 1);
    const cone = f.cone!;
    cone.updateMatrixWorld(true);
    const pos = cone.geometry.getAttribute('position');
    const p = new THREE.Vector3();
    let minY = Infinity;
    for (let i = 0; i < pos.count; i++) { p.fromBufferAttribute(pos, i).applyMatrix4(cone.matrixWorld); minY = Math.min(minY, p.y); }
    expect(minY).toBeGreaterThanOrEqual(RCFG.atmosphere.floorY - 1e-3);
    pool.dispose();
  });
});

describe('LightPool photosensitivity (DECISIONS 18)', () => {
  /** WCAG 2.3.1 general flash count (see flicker.test.ts maxFlashesPerSecond): most flashes in any 1 s window. */
  function flashes(arr: number[], hz: number): number {
    const ev: number[] = [];
    let dir = 0, hi = arr[0], lo = arr[0];
    for (let i = 1; i < arr.length; i++) {
      const v = arr[i];
      if (dir >= 0) {
        if (v > hi) hi = v;
        else if (hi - v >= 0.1 && v < 0.8) { ev.push(i); dir = -1; lo = v; continue; }
      }
      if (dir <= 0) {
        if (v < lo) lo = v;
        else if (v - lo >= 0.1 && lo < 0.8) { ev.push(i); dir = 1; hi = v; }
      }
    }
    let best = 0;
    for (let i = 0, j = 0; i < ev.length; i++) { while (j < ev.length && ev[j] - ev[i] < hz) j++; best = Math.max(best, j - i); }
    return best / 2;
  }

  /** One fixture whose line of sight flips at every reassign (a head bobbing at a door edge), 30 s at 60 Hz: the
   *  pool light's level (its full intensity = luminance 1) and its WCAG flash count. */
  const losFlip = (): { f: number; max: number; min: number } => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.medium);
    pool.setFixtures([fx('A', -3)]);
    let k = 0;
    pool.setVisibility(() => (k & 1) === 0, () => null);
    const v = new THREE.Vector3(0, 1.6, 0);
    const hz = 60, out: number[] = [];
    let lastAssign = -1;
    for (let i = 0; i < 30 * hz; i++) {
      const t = i / hz;
      const slot = Math.floor(t / RCFG.lights.assignIntervalS);
      if (slot !== lastAssign) { lastAssign = slot; k++; }
      pool.update(1 / hz, v, t);
      const sum = pool.assignment().reduce((s, a) => s + a.intensity, 0);
      out.push(sum / (9 * RCFG.lights.fixtureIntensityScale));
    }
    pool.dispose();
    return { f: flashes(out, hz), max: Math.max(...out), min: Math.min(...out.slice(hz)) };
  };

  it('cross-fades cannot strobe: a fixture whose line of sight flips at every reassign gives at most 1 flash/s (minHoldS); PLANTED minHoldS 0 gives more', () => {
    const r = losFlip();
    const hold = RCFG.lights.minHoldS;
    let planted: { f: number; max: number; min: number };
    try {
      RCFG.lights.minHoldS = 0;
      planted = losFlip();
    } finally {
      RCFG.lights.minHoldS = hold;
    }
    console.log(`[lights] LOS flipping every ${RCFG.lights.assignIntervalS} s: light ${r.min.toFixed(2)}-${r.max.toFixed(2)}, ${r.f} flashes in the worst second; PLANTED minHoldS 0: ${planted.f}`);
    expect(r.max).toBeGreaterThan(0.3); // exercised: the light does come and go
    expect(r.f).toBeLessThanOrEqual(1);
    expect(planted.f).toBeGreaterThan(r.f);
  });

  /** Three fixtures whose power is flipped every 0.5 s (adversarial cut_lights), 40 s at 240 Hz: the pool's light level
   *  (1 = all three at full intensity), its largest step per sample and its WCAG flash count. */
  const powerFlip = (): { out: number[]; worst: number; f: number } => {
    const scene = new THREE.Scene();
    const pool = new LightPool(scene, QUALITY.medium);
    const ids = ['P1', 'P2', 'P3'];
    pool.setFixtures(ids.map((id, i) => fx(id, -2 - i)));
    const v = new THREE.Vector3(0, 1.6, 0);
    const hz = 240, dt = 1 / hz, full = 9 * RCFG.lights.fixtureIntensityScale;
    const out: number[] = [];
    let worst = 0, prev = -1, mode: LightMode = 'on';
    for (let i = 0; i < 40 * hz; i++) {
      const t = 700 + i * dt;
      const want: LightMode = Math.floor(i * dt / 0.5) % 2 ? 'off' : 'on';
      if (want !== mode) { mode = want; for (const id of ids) pool.setFixtureMode(id, mode); }
      pool.update(dt, v, t);
      const lvl = pool.assignment().reduce((s, a) => s + a.intensity, 0) / (ids.length * full);
      if (i > hz && prev >= 0) worst = Math.max(worst, Math.abs(lvl - prev));
      prev = lvl;
      out.push(lvl);
    }
    pool.dispose();
    return { out, worst, f: flashes(out, hz) };
  };

  it("a power cut (cut_lights, light_die) fades the pool light on the flicker grid: no step beyond the off ramp, toggled power <= 2.5 flashes/s; PLANTED a cut fails", () => {
    const r = powerFlip();
    const dt = 1 / 240;
    const rampBound = 1.5 * dt / RCFG.lights.flicker.grid.offRampS + RCFG.lights.fadePerS * dt + 1e-9;
    const grid = RCFG.lights.flicker.grid;
    const off = grid.offRampS;
    let planted: { worst: number };
    try {
      grid.offRampS = 1e-4; // PLANTED: a power cut in one sample
      planted = powerFlip();
    } finally {
      grid.offRampS = off;
    }
    console.log(`[lights] power flipped every 0.5 s: largest step per 1/240 s ${r.worst.toFixed(4)} (bound ${rampBound.toFixed(4)}), ${r.f} flashes in the worst second; PLANTED cut: step ${planted.worst.toFixed(3)}`);
    expect(Math.max(...r.out)).toBeGreaterThan(0.9); // exercised: full light and dark
    expect(Math.min(...r.out.slice(240))).toBeLessThan(0.05);
    expect(r.worst).toBeLessThanOrEqual(rampBound);
    expect(r.f).toBeLessThanOrEqual(2.5);
    expect(planted.worst).toBeGreaterThan(rampBound * 5);
  });
});
