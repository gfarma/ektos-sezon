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
        pool.update(0.016, v, 10);
        t += 0.016;
        bad.push(...checkFrame(pool, byId, prev, 0.016, t));
        prev = pool.assignment().map((x) => x.weight);
      }
    };
    pool.setFixtures(list); run(0.6);
    expect(pool.assignment().map((s) => s.fixture).sort()).toEqual(['W', 'X', 'Z']);
    pool.setFixtureMode('Y', 'on'); byId.set('Y', { ...byId.get('Y')!, mode: 'on' }); run(0.1);
    pool.setFixtureMode('X', 'off'); pool.setFixtureMode('W', 'off'); run(1.5);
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
  const lit = (pool: LightPool, v: THREE.Vector3): string[] => {
    for (let k = 0; k < 120; k++) pool.update(1 / 60, v, 0);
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
    const run = (): void => { for (const f of lights) f.setOn(true); pool.update(0.016, v, 1); };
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
