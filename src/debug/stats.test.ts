import { describe, expect, it } from 'vitest';
import { FrameStatsLog } from './stats';
import { CLIENT } from '../client/config';

describe('FrameStatsLog', () => {
  it('averages over a time window and carries the sample count', () => {
    const log = new FrameStatsLog();
    // 2 s at 60 Hz: 100 frames of 16 ms with 150 draw calls, then 20 frames of 40 ms with 300
    let t = 0;
    for (let i = 0; i < 100; i++) { t += 16; log.push({ t, ms: 16, cpuMs: 4, calls: 150, triangles: 1000, programs: 20 }); }
    for (let i = 0; i < 20; i++) { t += 40; log.push({ t, ms: 40, cpuMs: 9, calls: 300, triangles: 2000, programs: 21 }); }
    const s = log.window(10)!;
    expect(s.samples).toBe(120);
    expect(s.meanMs).toBeCloseTo((100 * 16 + 20 * 40) / 120, 9);
    expect(s.p95Ms).toBe(40);
    expect(s.calls).toBeCloseTo((100 * 150 + 20 * 300) / 120, 9);
    expect(s.cpuMeanMs).toBeCloseTo((100 * 4 + 20 * 9) / 120, 9);
    expect(s.programsMax).toBe(21);
    // the 20 frames of 40 ms are hitches (> debug.hitchMs), the 16 ms ones are not
    expect(CLIENT.debug.hitchMs).toBeLessThan(40);
    expect(s.hitches).toBe(20);
    // a window that only covers the slow tail: 0.8 s = 20 frames < min samples → withheld, not returned
    expect(log.window(0.8)).toBeNull();
    expect(log.window(0.8, undefined, 10)!.meanMs).toBe(40);
  });
  it('withholds a window with fewer than frameStatsMinSamples', () => {
    const log = new FrameStatsLog();
    for (let i = 1; i < CLIENT.debug.frameStatsMinSamples; i++) log.push({ t: i * 16, ms: 16, cpuMs: 1, calls: 1, triangles: 1, programs: 1 });
    expect(log.window(60)).toBeNull();
    log.push({ t: 10_000, ms: 16, cpuMs: 1, calls: 1, triangles: 1, programs: 1 });
    expect(log.window(60)?.samples).toBe(CLIENT.debug.frameStatsMinSamples);
  });
});
