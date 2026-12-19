// Monster proximity shaping (render/threat.ts, PostChain.setThreat): no through-wall radar, a fair build-up in view.
// Each rule is also run on a PLANTED shaping (the wave-3 client curve: farM 14, 0.4 of it through walls) that must
// fail it.
import { describe, expect, it } from 'vitest';
import { THREAT, stepThreat, threatTarget, type ThreatCfg } from './threat';

/** Run the eased amount for `seconds` at 60 Hz with a fixed distance / visibility; returns the trace. */
function run(dist: number, vis: number, seconds: number, from = 0, c: ThreatCfg = THREAT, step = stepThreat): number[] {
  const out: number[] = [];
  let cur = from;
  for (let i = 0; i < seconds * 60; i++) { cur = step(cur, dist, vis, 1 / 60, c); out.push(cur); }
  return out;
}

/** The wave-3 client shaping (client.json proximity: nearM 1.5, farM 14, exponent 1.6, noLosFactor 0.4, riseLerp 6). */
function wave3Step(cur: number, dist: number, vis: number, dt: number): number {
  const x = Math.max(0, Math.min(1, 1 - (dist - 1.5) / (14 - 1.5)));
  const target = Math.pow(x, 1.6) * (vis >= 0.5 ? 1 : 0.4);
  const rate = target > cur ? 6 : 1.5;
  return cur + (target - cur) * Math.min(1, rate * dt);
}

interface Verdict { problems: string[] }

function judge(step: (cur: number, d: number, v: number, dt: number) => number): Verdict {
  const problems: string[] = [];
  const s = (d: number, v: number, sec: number): number[] => { const o: number[] = []; let c = 0; for (let i = 0; i < sec * 60; i++) { c = step(c, d, v, 1 / 60); o.push(c); } return o; };
  // 1. behind a wall it never gives more than a faint unease, even right next to you
  for (const d of [0.8, 1.5, 3, 6, 10]) { const m = Math.max(...s(d, 0, 20)); if (m > 0.15 + 1e-9) problems.push(`no line of sight at ${d} m reaches ${m.toFixed(3)} > 0.15`); }
  // 2. and it builds slowly (no instant direction cue): under 0.06 after 1 s at 2 m behind a wall
  { const v = s(2, 0, 1).at(-1)!; if (v > 0.06) problems.push(`no line of sight at 2 m: ${v.toFixed(3)} after 1 s (> 0.06: an instant radar)`); }
  // 3. through walls it is silent beyond ~4 m (no wall-hack from the next room)
  { const v = Math.max(...s(6, 0, 20)); if (v > 0.01) problems.push(`no line of sight at 6 m: ${v.toFixed(3)} (> 0.01)`); }
  // 4. in view: nothing at 7 m, it builds from ~6 m and is full by ~1.5 m
  if (Math.max(...s(7, 1, 5)) > 0.01) problems.push('in view at 7 m: not zero');
  if (s(5, 1, 5).at(-1)! < 0.02) problems.push('in view at 5 m: nothing yet');
  if (s(1.5, 1, 5).at(-1)! < 0.95) problems.push('in view at 1.5 m: not full');
  // 5. in view the warning comes quickly: >= 0.5 within 0.4 s at 2 m
  if (s(2, 1, 0.4).at(-1)! < 0.5) problems.push(`in view at 2 m: ${s(2, 1, 0.4).at(-1)!.toFixed(3)} after 0.4 s (< 0.5)`);
  return { problems };
}

describe('threat shaping (setThreat)', () => {
  it('no radar through walls, a fair build-up in view', () => {
    const v = judge((c, d, vis, dt) => stepThreat(c, d, vis, dt));
    expect(v.problems).toEqual([]);
    console.log(`[threat] in view: 6 m ${threatTarget(6, 1).toFixed(2)}, 4 m ${threatTarget(4, 1).toFixed(2)}, 3 m ${threatTarget(3, 1).toFixed(2)}, 2 m ${threatTarget(2, 1).toFixed(2)}, 1.5 m ${threatTarget(1.5, 1).toFixed(2)}; behind a wall: 3 m ${threatTarget(3, 0).toFixed(3)}, 1.5 m ${threatTarget(1.5, 0).toFixed(3)}`);
  });

  it('PLANTED: the wave-3 client shaping fails the same rules (radar through walls)', () => {
    const v = judge(wave3Step);
    console.log(`[threat] wave-3 shaping problems: ${v.problems.join('; ')}`);
    expect(v.problems.length).toBeGreaterThan(0);
    expect(v.problems.some((p) => p.startsWith('no line of sight'))).toBe(true);
  });

  it('losing sight lets it fall back under the cap; no monster = 0; bounded in [0, 1]', () => {
    const seen = run(1.5, 1, 2);
    expect(seen.at(-1)!).toBeGreaterThan(0.95);
    const after = run(1.5, 0, 3, seen.at(-1)!);
    expect(after.at(-1)!).toBeLessThanOrEqual(THREAT.noLosMax + 1e-9);
    expect(run(Number.POSITIVE_INFINITY, 1, 2, 0.5).at(-1)!).toBe(0);
    for (const d of [0, 0.1, 1, 2, 5, 100]) for (const v of [-1, 0, 0.5, 1, 2]) {
      const t = threatTarget(d, v);
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(1);
    }
  });
});
