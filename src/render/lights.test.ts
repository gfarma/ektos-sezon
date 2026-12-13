// LightPool invariants (SPEC "Lights"), run in Node (three.js needs no WebGL for this):
//   - a fixture is served by at most one pool light (no double intensity), at any moment, under random light events
//   - cross-fades never jump (weight moves at most fadePerS * dt per frame), light count never changes
//   - with setOcclusion, fixtures behind a wall get no pool light; furniture you hide behind does not black out a room
//   - the camcorder IR illuminator only shines in camcorder/hunter camera mode, also at render time
//   - a pool light hidden by someone else is reported and restored
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { QUALITY, TUNING } from '../core/config';
import type { LightMode, Vec3 } from '../sim/types';
import { LightPool, type FixtureLike, type OcclusionTest } from './lights';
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
    expect(per).toEqual({ Y: 9, Z: 9 });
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
    expect(pool.assignment().every((s) => s.weight === 1 && s.intensity === 9)).toBe(true);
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
