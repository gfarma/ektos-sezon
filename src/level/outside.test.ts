// The outside behind the emergency exit stands only on empty ground (wave-4 review: a fixed terrace rectangle cut into
// the guest rooms beside the exit, its parapet a stone strip through their carpet and rain falling inside): no terrace
// slab, parapet or rain streak in a building cell (the exit porch included), on every floor and seed (LEVEL_SEEDS,
// default 500; LEVEL_FLOORS). Planted: the old fixed rectangle (planOutside ignoreCells) is caught.
import { describe, expect, it } from 'vitest';
import type { FloorId } from '../sim/types';
import { CELL, FLOORS, WALL_T } from './catalog';
import { generateLevel } from './generator';
import type { LevelLayout } from './layout';
import { planOutside, rainFeet, type OutsidePlan } from './outside';

const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const SEEDS = Number(ENV.LEVEL_SEEDS ?? 500);
const ALL_FLOORS: FloorId[] = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const FLOOR_LIST = (ENV.LEVEL_FLOORS ? ENV.LEVEL_FLOORS.split(',') : ALL_FLOORS) as FloorId[];
const OUT = (FLOORS as unknown as { view: { outside: { rain: { windM: number } } } }).view.outside;

/** Every piece of the outside that lies inside a building cell (the porch too), as 'what in room@cx,cz'. */
export function outsideIntrusions(L: LevelLayout, P: OutsidePlan, seed: number): string[] {
  const out: string[] = [];
  const e = 1e-3;
  const test = (x0: number, x1: number, z0: number, z1: number, what: string): void => {
    for (let cz = Math.floor((z0 + e) / CELL); cz <= Math.floor((z1 - e) / CELL); cz++) {
      for (let cx = Math.floor((x0 + e) / CELL); cx <= Math.floor((x1 - e) / CELL); cx++) {
        const c = cx >= 0 && cz >= 0 && cx < L.w && cz < L.h ? L.cells[cz * L.w + cx] : null;
        if (c && c.zone !== 'void') out.push(`${what} in ${c.room}@${cx},${cz}`);
      }
    }
  };
  for (const r of P.slabs) { const w = P.rectWorld(r); test(w.x0, w.x1, w.z0, w.z1, 'terrace'); }
  for (const r of P.parapets) { const w = P.rectWorld(r); test(w.x0, w.x1, w.z0, w.z1, 'parapet'); }
  // a streak from its foot to its top (drifted windM out), and a wall's outer half beyond the cell edge
  const m = WALL_T / 2, wx = P.o.x * OUT.rain.windM, wz = P.o.z * OUT.rain.windM;
  for (const f of rainFeet(P, seed ^ 0x4a1)) {
    test(Math.min(f.x, f.x + wx) - m, Math.max(f.x, f.x + wx) + m, Math.min(f.z, f.z + wz) - m, Math.max(f.z, f.z + wz) + m, 'rain');
  }
  return out;
}

const area = (P: OutsidePlan): number => P.slabs.reduce((s, r) => s + (r.a1 - r.a0) * (r.l1 - r.l0), 0);

describe('the outside behind the exit stands on empty ground', () => {
  for (const floor of FLOOR_LIST) {
    it(`${floor}: no terrace, parapet or rain in a building cell over ${SEEDS} seeds`, () => {
      const bad: string[] = [];
      let plans = 0, cut = 0, rain = 0, minArea = Infinity, sumArea = 0, sumFull = 0, parapets = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const L = generateLevel(floor, seed);
        const P = planOutside(L);
        if (!P) continue;
        plans++;
        const hits = outsideIntrusions(L, P, L.seed);
        if (hits.length) bad.push(`seed ${seed}: ${hits.length} (${[...new Set(hits)].slice(0, 3).join('; ')})`);
        const a = area(P), full = area(planOutside(L, { ignoreCells: true })!);
        minArea = Math.min(minArea, a); sumArea += a; sumFull += full; parapets += P.parapets.length;
        if (a < full - 1) cut++;
        rain += rainFeet(P, L.seed ^ 0x4a1).length;
        // the foot of the steps is always outside: the terrace is never empty
        expect(P.cells.some(([j, k]) => j === 0 && k === 1), `${floor} seed ${seed}: the steps lead into the building`).toBe(true);
      }
      console.log(`[outside] ${floor}: ${plans}/${SEEDS} seeds with an exit porch; terrace m2 min ${minArea.toFixed(1)} mean ${(sumArea / Math.max(1, plans)).toFixed(1)} (the fixed rectangle ${(sumFull / Math.max(1, plans)).toFixed(1)}), cut short by the building in ${cut}; parapet pieces mean ${(parapets / Math.max(1, plans)).toFixed(1)}; rain streaks mean ${(rain / Math.max(1, plans)).toFixed(0)}; intruding seeds ${bad.length}`);
      expect(plans).toBe(SEEDS);
      expect(bad, bad.slice(0, 8).join('\n')).toEqual([]);
    }, 3_600_000);
  }

  it('planted: the old fixed rectangle (whatever stands there) is caught', () => {
    const n = Math.max(20, Math.min(SEEDS, 40));
    let caught = 0;
    const kinds = new Set<string>();
    for (let seed = 1; seed <= n; seed++) {
      const L = generateLevel('lobby', seed);
      const P = planOutside(L, { ignoreCells: true })!;
      const hits = outsideIntrusions(L, P, L.seed);
      if (hits.length) caught++;
      for (const h of hits) kinds.add(h.split(' ')[0]);
    }
    console.log(`[outside] planted fixed rectangle, lobby: intrudes in ${caught}/${n} seeds (${[...kinds].join(', ')})`);
    expect(caught).toBeGreaterThan(0);
    expect(kinds.has('parapet') && kinds.has('rain') && kinds.has('terrace')).toBe(true);
  });
});
