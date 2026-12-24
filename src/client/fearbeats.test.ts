import { describe, expect, it } from 'vitest';
import CLIENT from '../config/client.json';
import { FearBeats, type BeatBody } from './fearbeats';

const C = CLIENT.fearBeats;
const body = (over: Partial<BeatBody>): BeatBody => ({ id: 'm', distM: 2.5, aheadCos: -0.9, los: true, hunting: false, ...over });
const run = (f: FearBeats, b: BeatBody, s: number, can = true, light = true) => {
  let breaths = 0, stutters = 0;
  for (let t = 0; t < s; t += 0.05) { const r = f.update(0.05, [b], can, light); if (r.breath) breaths++; if (r.stutter) stutters++; }
  return { breaths, stutters };
};

describe('fear beats', () => {
  it('a breath at the ear: once, after it has stood behind a moment, then not again for the cooldown', () => {
    const f = new FearBeats(C);
    expect(run(f, body({}), C.breath.holdS / 2).breaths).toBe(0);
    expect(run(f, body({}), 5).breaths).toBe(1);
    expect(run(f, body({}), C.breath.cooldownS + C.breath.holdS).breaths).toBe(1);
  });

  it('nothing through a wall, in a chase, from the front, or while hidden', () => {
    for (const b of [body({ los: false }), body({ hunting: true }), body({ aheadCos: 0.5 })]) expect(run(new FearBeats(C), b, 5).breaths).toBe(0);
    expect(run(new FearBeats(C), body({}), 5, false).breaths).toBe(0);
  });

  it('the beam falters only on a body held close in front with the light on', () => {
    const front = body({ aheadCos: 0.99, distM: 3 });
    expect(run(new FearBeats(C), front, 5).stutters).toBe(1);
    expect(run(new FearBeats(C), front, 5, true, false).stutters).toBe(0);
    expect(run(new FearBeats(C), body({ aheadCos: 0.99, distM: C.stutter.maxDistM + 1 }), 5).stutters).toBe(0);
  });
});
