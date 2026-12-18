// Floor rule (SPEC ACCEPTANCE): lowest skinned vertex of both characters in every procedural state, 2 s at 30 fps,
// within [FLOOR_MIN, FLOOR_MAX] in every frame (hidden excluded). Run in Node: three's GLTFLoader parses the GLB,
// the skinning is done on the CPU. A planted violation (root 5 cm low) must fail.
// Then what the network and the AI really deliver (snapshot jumps, pose/speed mismatch, speed steps, turns, seeded
// random sequences at 10..144 fps); with the floor guards switched off the same cases must fail again.
// Foot slide while turning: the planted contact vertex must not slide; without world anchoring it must.
import { describe, expect, it } from 'vitest';
import { NodeIO } from '@gltf-transform/core';
import { parseGLB, setAvatarAssets } from './assets';
import { HumanoidView, outfitTable } from './humanoid';
import { MonsterView } from './clerk';
import {
  clerkStressCases, formatRows, fuzzClerkCase, fuzzMonsterCase, fuzzSurvivorCase, monsterStressCases, runClerkCase,
  runMonsterCase, runSurvivorCase, survivorStressCases, survivorTurnCases, sweepClerk, sweepMonster, sweepSurvivor,
  type SweepRow,
} from './floor';
import type { MonsterKind } from '../../sim/types';
import type { AvatarBody } from './body';

// node:fs without @types/node in tsconfig: untyped dynamic import (vitest runs in Node)
const fs = (await import(/* @vite-ignore */ `node:${'fs'}`)) as { readFileSync(p: string): Uint8Array };
const fsx = fs as unknown as { existsSync(p: string): boolean };
const load = async (p: string) => {
  const b = fs.readFileSync(p);
  return parseGLB(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
};
// held.glb (kit-props) carries an AO texture GLTFLoader cannot decode in Node: strip textures, keep the geometry.
// Placeholders are used (and checked) when the file is missing.
const HELD = 'public/assets/models/held.glb';
async function loadHeldGeometry(): Promise<Awaited<ReturnType<typeof parseGLB>> | null> {
  if (!fsx.existsSync(HELD)) return null;
  const io = new NodeIO();
  const doc = await io.read(HELD);
  for (const t of doc.getRoot().listTextures()) t.dispose();
  const bytes = await io.writeBinary(doc);
  return parseGLB(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}
setAvatarAssets(await load('public/assets/models/characters.glb'), await loadHeldGeometry());
console.log(`[floor] held items: ${fsx.existsSync(HELD) ? HELD : 'placeholders'}`);

function report(title: string, rows: SweepRow[]): void {
  console.log(`[floor] ${title}\n${formatRows(rows)}`);
}
const failing = (rows: SweepRow[]): string[] => rows.filter((r) => !r.pass).map((r) => `${r.kind} ${r.name} min=${r.min.toFixed(4)} max=${r.max.toFixed(4)}`);

/** PLANTED: the floor guards of one view off (stride cap, period floor, bounded drop, knee splay/raise, hand floor, teleport, style upgrade) */
function guardsOff(body: AvatarBody, style: { walkAbove: number; runAbove: number }): void {
  Object.assign(body.limits, { strideMaxFrac: 99, periodHardMin: 0, maxReachDrop: 99, kneeSplayMaxDeg: 0, kneeRaiseMax: 0, teleportMargin: 99 });
  body.handReach.L = -1; body.handReach.R = -1;
  style.walkAbove = Infinity; style.runAbove = Infinity;
}

describe('floor rule: lowest skinned vertex in [-0.005, +0.03] m in every frame', () => {
  it('survivor, default outfit, every state', () => {
    const rows = sweepSurvivor(new HumanoidView('default', 'p1'));
    report('survivor default', rows);
    expect(rows.filter((r) => r.samples > 0).length).toBeGreaterThan(10);
    expect(failing(rows)).toEqual([]);
  });
  it('survivor, every outfit (parts change the lowest point when lying down)', () => {
    const bad: string[] = [];
    for (const id of outfitTable().keys()) {
      const rows = sweepSurvivor(new HumanoidView(id, id));
      for (const r of rows) if (!r.pass) bad.push(`${id}: ${r.name} min=${r.min.toFixed(4)} max=${r.max.toFixed(4)}`);
    }
    console.log(`[floor] outfits checked: ${outfitTable().size}, failures: ${bad.length}`);
    expect(bad).toEqual([]);
  }, 180_000); // 12 outfits x every state: about 15 s alone, past 30 s on a loaded machine
  it('clerk, every pose', () => {
    const rows = sweepClerk(new MonsterView('clerk'));
    report('clerk', rows);
    expect(failing(rows)).toEqual([]);
  });
  it('PLANTED: root 5 cm under the floor is caught in every state', () => {
    const s = sweepSurvivor(new HumanoidView('default', 'p1'), { plantRootDrop: 0.05 });
    const c = sweepClerk(new MonsterView('clerk'), { plantRootDrop: 0.05 });
    const measured = [...s, ...c].filter((r) => r.samples > 0);
    const caught = measured.filter((r) => !r.pass);
    console.log(`[floor] PLANTED root -0.05: ${caught.length}/${measured.length} states FAIL (expected all); ` +
      `worst minY=${Math.min(...measured.map((r) => r.min)).toFixed(4)}`);
    expect(caught.length).toBe(measured.length);
  });
});

describe('floor rule under snapshot jumps, pose/speed mismatch, speed steps and turns', () => {
  it('scripted cases (reviewer reports included), both characters', () => {
    const rows = [
      ...survivorStressCases().map((c) => runSurvivorCase(new HumanoidView('winter', 'p1'), c)),
      ...survivorTurnCases().map((c) => runSurvivorCase(new HumanoidView('winter', 'p1'), c)),
      ...clerkStressCases().map((c) => runClerkCase(new MonsterView('clerk'), c)),
    ];
    report('stress', rows);
    console.log(`[floor] stress: ${rows.length} cases, ${rows.reduce((a, r) => a + r.samples, 0)} frames, ${failing(rows).length} FAIL`);
    expect(failing(rows)).toEqual([]);
  });
  it('PLANTED: the reviewer cases with the floor guards switched off fail', () => {
    const want = ['jump idle 1.0 m (hide exit) @60', 'jump idle 0.5 m / 66 ms @60', 'idle gait at 4.0 m/s', 'crouch walk 2.3'];
    const rows = survivorStressCases().filter((c) => want.includes(c.name)).map((c) => {
      const v = new HumanoidView('winter', 'p1');
      guardsOff(v.body, v.style);
      return runSurvivorCase(v, c);
    });
    const cw = ['run -> twitch at 4 m/s', 'run -> grab at chase 4.35', 'still + 1.4 m jump / 66 ms @60'];
    for (const c of clerkStressCases().filter((x) => cw.includes(x.name))) {
      const m = new MonsterView('clerk');
      guardsOff(m.body, m.style);
      rows.push(runClerkCase(m, c));
    }
    report('PLANTED guards off', rows);
    console.log(`[floor] PLANTED guards off: ${rows.filter((r) => !r.pass).length}/${rows.length} FAIL (expected all)`);
    expect(rows.length).toBe(want.length + cw.length);
    expect(rows.filter((r) => r.pass).map((r) => r.name)).toEqual([]);
  });
  it('fuzz: seeded random sequences (every state, speeds beyond legal, turns, jumps, 10..144 fps)', { timeout: 240000 }, () => {
    const N = 60, S = 20;
    const rows: SweepRow[] = [];
    for (let i = 0; i < N; i++) {
      rows.push(runSurvivorCase(new HumanoidView(i % 2 ? 'winter' : 'default', `p${i}`), fuzzSurvivorCase(1000 + i, S)));
      rows.push(runClerkCase(new MonsterView('clerk'), fuzzClerkCase(5000 + i, S)));
    }
    const bad = failing(rows);
    console.log(`[floor] fuzz: ${rows.length} sequences x ${S} s, ${rows.reduce((a, r) => a + r.samples, 0)} frames, ${bad.length} FAIL, ` +
      `min=${Math.min(...rows.map((r) => r.min)).toFixed(4)} max=${Math.max(...rows.map((r) => r.max)).toFixed(4)}`);
    expect(bad).toEqual([]);
  });
});

describe('planted feet do not slide while the body turns', () => {
  const SLIDE_P95 = 0.06; // m/s, same instrument as the straight-line sweep (contact vertex, consecutive frames)
  it(`turning cases: contact vertex slide p95 <= ${SLIDE_P95} m/s`, () => {
    const rows = [
      ...survivorTurnCases().map((c) => runSurvivorCase(new HumanoidView('default', 'p1'), c)),
      ...clerkStressCases().filter((c) => c.measureSlide).map((c) => runClerkCase(new MonsterView('clerk'), c)),
    ];
    report('turning slide', rows);
    const bad = rows.filter((r) => !(r.slideSamples > 10 && r.slideP95 <= SLIDE_P95)).map((r) => `${r.name} n=${r.slideSamples} p95=${r.slideP95.toFixed(3)}`);
    expect(bad).toEqual([]);
  });
  it('PLANTED: without world anchoring (anchor error 0) the feet slide when turning', () => {
    const c = survivorTurnCases().find((x) => x.name.startsWith('walk 2.3 turning 1.5'))!;
    const v = new HumanoidView('default', 'p1');
    Object.assign(v.body.limits, { anchorMaxErr: 0, anchorMaxYawDeg: 0 });
    const r = runSurvivorCase(v, c);
    console.log(`[floor] PLANTED no anchoring: ${c.name} slide p95=${r.slideP95.toFixed(3)} max=${r.slideMax.toFixed(3)} (n=${r.slideSamples})`);
    expect(r.slideP95).toBeGreaterThan(SLIDE_P95);
  });
});

// Wave 2 bodies: the Lady at the Pool, the Mannequins (8 frozen variant poses + the stop-motion glide) and the Guest
// in 214 (a survivor body in a disguise). Same rule, same instrument, every state of each.
const NEW_KINDS: MonsterKind[] = ['pool_lady', 'mannequins', 'guest214'];

describe('floor rule: wave-2 monsters, every pose / variant / disguise', () => {
  for (const kind of NEW_KINDS) {
    it(`${kind}: every state`, { timeout: 120000 }, () => {
      const rows = sweepMonster(new MonsterView(kind));
      report(kind, rows);
      expect(rows.filter((r) => r.samples > 0).length).toBeGreaterThan(8);
      expect(failing(rows)).toEqual([]);
    });
  }
  it('PLANTED: root 5 cm under the floor is caught in every state of every wave-2 kind', { timeout: 120000 }, () => {
    const measured = NEW_KINDS.flatMap((k) => sweepMonster(new MonsterView(k), { plantRootDrop: 0.05 })).filter((r) => r.samples > 0);
    const caught = measured.filter((r) => !r.pass);
    console.log(`[floor] PLANTED root -0.05 (wave 2): ${caught.length}/${measured.length} states FAIL (expected all); ` +
      `worst minY=${Math.min(...measured.map((r) => r.min)).toFixed(4)}`);
    expect(caught.length).toBe(measured.length);
  });
  it('stress (jumps, pose/speed mismatch, stride hold, turns) and fuzz', { timeout: 300000 }, () => {
    const rows: SweepRow[] = [];
    for (const kind of NEW_KINDS) {
      for (const c of monsterStressCases(kind)) rows.push(runMonsterCase(new MonsterView(kind), c));
      for (let i = 0; i < 12; i++) rows.push(runMonsterCase(new MonsterView(kind), fuzzMonsterCase(7000 + i, 15, kind)));
    }
    report('wave-2 stress + fuzz', rows);
    const bad = failing(rows);
    console.log(`[floor] wave-2 stress+fuzz: ${rows.length} sequences, ${rows.reduce((a, r) => a + r.samples, 0)} frames, ${bad.length} FAIL, ` +
      `min=${Math.min(...rows.map((r) => r.min)).toFixed(4)} max=${Math.max(...rows.map((r) => r.max)).toFixed(4)}`);
    expect(bad).toEqual([]);
  });
});
