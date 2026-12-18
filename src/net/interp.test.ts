import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import type { MonsterSnap, PlayerSnap, Snapshot } from '../sim/types';
import { SnapshotInterpolator, angleDelta, createInterpSample, lerpAngle, wrapAngle } from './interp';
import { NET } from './protocol';

const P = (x: number, over: Partial<PlayerSnap> = {}): PlayerSnap => ({
  id: 'p2', pos: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, stance: 'stand', gait: 'walk', life: 'alive', role: 'survivor', flashlight: false,
  flashFlicker: false, camcorder: false, hiddenIn: null, carrying: [], flashBattery: 1, camBattery: 1, stamina: 1, reviveProgress: 0,
  reviveNeeded: 0, bleedout: 1, downs: 0, ...over,
});
const M = (x: number, over: Partial<MonsterSnap> = {}): MonsterSnap => ({
  id: 'm1', kind: 'clerk', pos: { x, y: 0, z: 0 }, yaw: 0, headYaw: 0, headPitch: 0, pose: 'walk', ai: 'patrol', targetId: null,
  controlledBy: null, dragging: null, ...over,
});
const S = (tick: number, time: number, players: PlayerSnap[], monsters: MonsterSnap[] = []): Snapshot => ({
  tick, time, phase: 'play', timeLeft: 100 - time, players, monsters, tension: 0,
});
/** server clock == local clock (ms), so sample(nowMs) renders nowMs − delay exactly */
const identity = (ms: number) => ms;

describe('interp: angles', () => {
  it('shortest arc across +-pi', () => {
    expect(angleDelta(3.0, -3.0)).toBeCloseTo(2 * Math.PI - 6.0, 12);
    expect(wrapAngle(3 * Math.PI)).toBeCloseTo(Math.PI, 12);
    const mid = lerpAngle(3.0, -3.0, 0.5);
    expect(Math.abs(angleDelta(mid, Math.PI))).toBeLessThan(1e-12);
    // planted: the naive lerp lands on the opposite side of the circle (≈ 0 rad); the check tells them apart
    const naive = 3.0 + (-3.0 - 3.0) * 0.5;
    expect(Math.abs(angleDelta(naive, Math.PI))).toBeGreaterThan(3);
  });
});

describe('SnapshotInterpolator', () => {
  const make = () => {
    const it = new SnapshotInterpolator({ delayMs: 100, extrapolateMs: 100, clock: identity });
    it.push(S(1, 0.0, [P(0, { gait: 'walk' })], [M(10)]), 0);
    it.push(S(2, 0.1, [P(1, { gait: 'run', yaw: 3.0 })], [M(11)]), 100);
    it.push(S(3, 0.2, [P(2, { gait: 'idle', yaw: -3.0, life: 'downed' })], [M(12, { headYaw: -3.1 })]), 200);
    return it;
  };

  it('lerps positions at known times', () => {
    const it = make();
    const a = it.sample(250); // render 0.15
    expect(a.mode).toBe('interp');
    expect(a.renderTime).toBeCloseTo(0.15, 12);
    expect(a.players.get('p2')!.pos.x).toBeCloseTo(1.5, 9);
    expect(a.monsters.get('m1')!.pos.x).toBeCloseTo(11.5, 9);
    const b = it.sample(260); // render 0.16
    expect(b.players.get('p2')!.pos.x).toBeCloseTo(1.6, 9);
  });

  it('discrete fields come from the newer snapshot; yaw takes the short way round', () => {
    const it = make();
    const s = it.sample(205); // render 0.105: 5 % of the way from t=0.1 to t=0.2
    const p = s.players.get('p2')!;
    expect(p.gait).toBe('idle');
    expect(p.life).toBe('downed');
    // 3.0 → −3.0 the short way passes through pi; 5 % of 0.283 rad past 3.0
    expect(p.yaw).toBeCloseTo(wrapAngle(3.0 + 0.05 * (2 * Math.PI - 6)), 9);
    expect(Math.abs(p.yaw)).toBeGreaterThan(3.0);
  });

  it('extrapolates up to extrapolateMs past the newest snapshot, then holds', () => {
    const it = make();
    const e = it.sample(350); // render 0.25: 50 ms past newest, velocity 10 m/s
    expect(e.mode).toBe('extrap');
    expect(e.players.get('p2')!.pos.x).toBeCloseTo(2.5, 9);
    const h = it.sample(700); // 400 ms past newest → capped at 100 ms
    expect(h.mode).toBe('hold');
    expect(h.players.get('p2')!.pos.x).toBeCloseTo(3.0, 9);
    expect(h.monsters.get('m1')!.pos.x).toBeCloseTo(13.0, 9);
  });

  it('before the oldest snapshot it holds the oldest', () => {
    const it = make();
    const s = it.sample(50); // render −0.05
    expect(s.mode).toBe('early');
    expect(s.players.get('p2')!.pos.x).toBe(0);
  });

  it('accepts out-of-order arrival and drops duplicates', () => {
    const it = new SnapshotInterpolator({ delayMs: 100, clock: identity });
    it.push(S(3, 0.2, [P(2)]), 200);
    it.push(S(1, 0.0, [P(0)]), 210);
    it.push(S(2, 0.1, [P(1)]), 220);
    it.push(S(2, 0.1, [P(99)]), 230);
    expect(it.stats.dropped).toBe(1);
    expect(it.sample(150).players.get('p2')!.pos.x).toBeCloseTo(0.5, 9);
    expect(it.sample(250).players.get('p2')!.pos.x).toBeCloseTo(1.5, 9);
  });

  it('snaps instead of sliding across a teleport (net.json:teleportM)', () => {
    const it = new SnapshotInterpolator({ delayMs: 0, clock: identity });
    it.push(S(1, 0.0, [P(0)]), 0);
    it.push(S(2, 0.1, [P(20)]), 100);
    expect(it.sample(50).players.get('p2')!.pos.x).toBe(20);
  });

  it('a new round (time going back) resets the buffer', () => {
    const it = new SnapshotInterpolator({ delayMs: 0, clock: identity });
    it.push(S(900, 30.0, [P(5)]), 0);
    it.push(S(1, 0.0, [P(1)]), 10);
    expect(it.stats.resets).toBe(1);
    expect(it.sample(0).players.get('p2')!.pos.x).toBe(1);
  });

  it('default clock: renders delayMs behind the least-delayed arrival', () => {
    const it = new SnapshotInterpolator({ delayMs: 100 });
    // server time 1.0 s arrived at local 5000 ms; 1.1 s arrived 30 ms late at 5130 ms
    it.push(S(30, 1.0, [P(0)]), 5000);
    it.push(S(33, 1.1, [P(1)]), 5130);
    // offset = max(1000−5000, 1100−5130) = −4000 → server(5150) = 1150 → render 1.05
    const s = it.sample(5150);
    expect(s.renderTime).toBeCloseTo(1.05, 9);
    expect(s.players.get('p2')!.pos.x).toBeCloseTo(0.5, 9);
  });
});

describe('SnapshotInterpolator: caller-owned output (no per-frame allocation)', () => {
  /** 4 players + 4 monsters walking, 15 Hz, entity order shuffled in one snapshot (the id lookup must not rely on it) */
  const feed = (it: SnapshotInterpolator) => {
    for (let k = 0; k < 10; k++) {
      const t = k / 15;
      const players = [1, 2, 3, 4].map((i) => P(i + t * 3, { id: `p${i}`, yaw: 3.0 + k * 0.05, gait: k % 2 ? 'run' : 'walk' }));
      const monsters = [1, 2, 3, 4].map((i) => M(10 * i + t * 2, { id: `m${i}`, headYaw: -3.1 + k * 0.03, pose: k % 2 ? 'run' : 'walk' }));
      if (k === 5) { players.reverse(); monsters.reverse(); }
      it.push(S(k * 2, t, players, monsters), t * 1000);
    }
  };

  it('same values as the allocating path; the same Maps and entity objects are reused frame after frame', () => {
    const a = new SnapshotInterpolator({ delayMs: 100, clock: identity });
    const b = new SnapshotInterpolator({ delayMs: 100, clock: identity });
    feed(a);
    feed(b);
    const out = createInterpSample();
    const seen = new Set<object>();
    let frames = 0;
    for (let now = 150; now <= 800; now += 1000 / 60) {
      const fresh = a.sample(now);
      const reused = b.sample(now, out);
      expect(reused).toBe(out);
      expect(reused.mode).toBe(fresh.mode);
      expect(reused.renderTime).toBe(fresh.renderTime);
      expect([...reused.players.keys()].sort()).toEqual([...fresh.players.keys()].sort());
      for (const [id, p] of fresh.players) expect(reused.players.get(id)).toEqual(p);
      for (const [id, m] of fresh.monsters) expect(reused.monsters.get(id)).toEqual(m);
      for (const p of reused.players.values()) { seen.add(p); seen.add(p.pos); }
      for (const m of reused.monsters.values()) { seen.add(m); seen.add(m.pos); }
      frames++;
    }
    // with out: one object per entity per NEW snapshot (10 snapshots x 8 entities) and one Vec3 per entity for the
    // whole run; the allocating path makes 2 new objects per entity per FRAME (16 per frame)
    const bound = 10 * 8 + 8 + 8;
    console.log(`[interp] ${frames} frames, distinct entity objects handed out with out: ${seen.size} (bound ${bound}); allocating path: ${frames * 16}`);
    expect(seen.size).toBeLessThanOrEqual(bound);
    expect(frames).toBeGreaterThan(30);
  });

  it('pooled entities never keep a field from another id or an older frame', () => {
    const it = new SnapshotInterpolator({ delayMs: 0, clock: identity });
    it.push(S(1, 0.0, [P(0, { id: 'p1', gait: 'walk', carrying: ['fuse'] }), P(5, { id: 'p2', gait: 'run' })]), 0);
    it.push(S(2, 0.1, [P(1, { id: 'p1', gait: 'idle', carrying: [] }), P(6, { id: 'p2', gait: 'sneak' })]), 100);
    const out = createInterpSample();
    const s = it.sample(50, out);
    expect(s.players.get('p1')).toMatchObject({ id: 'p1', gait: 'idle', carrying: [] });
    expect(s.players.get('p2')).toMatchObject({ id: 'p2', gait: 'sneak' });
    expect(s.players.get('p1')!.pos.x).toBeCloseTo(0.5, 9);
    expect(s.players.get('p2')!.pos.x).toBeCloseTo(5.5, 9);
    // p2 leaves: it must vanish from the reused map
    it.push(S(3, 0.2, [P(2, { id: 'p1' })]), 200);
    const s2 = it.sample(150, out);
    expect([...s2.players.keys()]).toEqual(['p1']);
  });
});

describe('SnapshotInterpolator: arrival clock (sim time falls behind / the receiving tab stalls / the network jitters)', () => {
  const HZ = 15, IV = 1000 / HZ, LAT = 30, FRAME = 1000 / 60;
  const CONFIRM = NET.interpClockConfirmS * 1000;
  interface Arrival { simT: number; recv: number }
  interface Run { resets: number; holdMsAfter: number; firstInterpAfter: number; maxRewindMs: number; maxLagMs: number; maxErr: number; modes: Record<string, number> }
  /** Feeds arrivals (handled in recv order) and samples at `samples` local times (arrivals first on a tie).
   *  The remote player stands at x = sim time (1 m/s), so an interpolated position must equal the rendered time.
   *  `after`: local ms from which hold time, the first interpolated frame and the lag are measured. Lag: how far the
   *  rendered time is behind where it belongs (snapshots sent at sim time, received LAT ms later: now - LAT - delay). */
  function drive(arrivals: Arrival[], samples: number[], after: number): Run {
    const it = new SnapshotInterpolator({ delayMs: 120, extrapolateMs: 100 });
    const ev = [...arrivals.map((a) => ({ at: a.recv, a })), ...samples.map((t) => ({ at: t, a: null as Arrival | null }))]
      .sort((x, y) => x.at - y.at || (x.a ? 0 : 1) - (y.a ? 0 : 1));
    const modes: Record<string, number> = {};
    let hold = 0, first = -1, prevT: number | null = null, maxRewind = 0, maxLag = 0, maxErr = 0, tick = 0;
    for (const e of ev) {
      if (e.a) { it.push(S(++tick, e.a.simT, [P(e.a.simT)], [M(e.a.simT, { variant: 2, disguise: { outfit: 'coat', name: 'Maria' } })]), e.a.recv); continue; }
      const smp = it.sample(e.at);
      modes[smp.mode] = (modes[smp.mode] ?? 0) + 1;
      if (smp.mode !== 'empty') { // 'empty' reports renderTime 0
        if (prevT !== null && prevT - smp.renderTime > maxRewind) maxRewind = prevT - smp.renderTime;
        prevT = smp.renderTime;
      }
      if (smp.mode === 'interp') maxErr = Math.max(maxErr, Math.abs(smp.players.get('p2')!.pos.x - smp.renderTime));
      if (e.at >= after) {
        if (smp.mode !== 'empty') maxLag = Math.max(maxLag, (e.at - LAT - 120) / 1000 - smp.renderTime);
        if (smp.mode === 'hold') hold += FRAME;
        if (smp.mode === 'interp' && first < 0) first = e.at - after;
      }
      const m = smp.monsters.get('m1');
      if (m) { expect(m.variant).toBe(2); expect(m.disguise).toEqual({ outfit: 'coat', name: 'Maria' }); } // wave-2 fields survive blending
    }
    return { resets: it.stats.clockResets, holdMsAfter: Math.round(hold), firstInterpAfter: Math.round(first), maxRewindMs: Math.round(maxRewind * 1e4) / 10, maxLagMs: Math.round(maxLag * 1e4) / 10, maxErr, modes };
  }
  const frames = (from: number, to: number) => { const out: number[] = []; for (let t = from; t <= to; t += FRAME) out.push(t); return out; };

  /** 3 s of 15 Hz snapshots, then sim time stands still for gapS of local time (a paused solo round; a host stall
   *  beyond maxCatchUpSteps), then 3 s more. Measured from the first snapshot after the gap. */
  function simGap(gapS: number): Run {
    const arr: Arrival[] = [];
    for (let i = 0; i <= 45; i++) arr.push({ simT: i / HZ, recv: i * IV + LAT });
    const resume = 45 * IV + gapS * 1000;
    for (let i = 1; i <= 45; i++) arr.push({ simT: (45 + i) / HZ, recv: resume + i * IV + LAT });
    return drive(arr, frames(LAT, resume + 46 * IV + LAT), resume + IV + LAT);
  }

  it('a sim-time gap of 0.15 s .. 5 s: remote entities move again within interpClockConfirmS + 1 snapshot, not ~2 s later (planted: threshold 0.5 s)', () => {
    for (const g of [0.15, 0.2, 0.3, 0.5, 1, 5]) {
      const r = simGap(g);
      console.log(`[interp] sim-time gap ${g} s: hold ${r.holdMsAfter} ms and first interpolated frame at +${r.firstInterpAfter} ms after the first snapshot past the gap, clock rebuilds ${r.resets}, max error ${r.maxErr.toFixed(4)} m, modes ${JSON.stringify(r.modes)}`);
      expect(r.resets, `gap ${g}`).toBe(1);
      expect(r.holdMsAfter, `gap ${g}`).toBeLessThanOrEqual(CONFIRM + IV + FRAME);
      expect(r.firstInterpAfter, `gap ${g}`).toBeGreaterThanOrEqual(0);
      expect(r.firstInterpAfter, `gap ${g}`).toBeLessThanOrEqual(CONFIRM + IV + FRAME);
      expect(r.maxErr).toBeLessThan(1e-9);
    }
    const tiny = simGap(0.05); // below interpClockLateS: no rebuild, nothing held
    console.log(`[interp] sim-time gap 0.05 s: hold ${tiny.holdMsAfter} ms, clock rebuilds ${tiny.resets}`);
    expect(tiny.resets).toBe(0);
    expect(tiny.holdMsAfter).toBe(0);
  });

  it('a stall of the RECEIVING tab (queued snapshots handled in one burst) never rebuilds the clock or drops the view behind (planted: no confirmation)', () => {
    for (const stallS of [0.3, 0.6, 1.5]) {
      const arr: Arrival[] = [];
      const s0 = 3000, s1 = s0 + stallS * 1000;
      let burst = 0;
      for (let i = 0; i <= 120; i++) {
        let recv = i * IV + LAT;
        if (recv >= s0 && recv < s1) recv = s1 + 0.3 * burst++; // handled back to back once the tab runs again
        arr.push({ simT: i / HZ, recv });
      }
      // no frame runs during the stall; one frame squeezes in right after the first queued snapshot (worst case)
      const smp = [...frames(LAT, s0), s1 + 0.1, ...frames(s1 + 0.3 * burst + 1, 120 * IV + LAT)];
      const r = drive(arr, smp, s1);
      console.log(`[interp] receiving tab stalled ${stallS} s (${burst} snapshots in one burst): clock rebuilds ${r.resets}, rendered time at most ${r.maxLagMs} ms behind where it belongs after the stall, largest rewind ${r.maxRewindMs} ms, max error ${r.maxErr.toFixed(4)} m, modes ${JSON.stringify(r.modes)}`);
      expect(r.resets, `stall ${stallS}`).toBe(0);
      expect(r.maxRewindMs, `stall ${stallS}`).toBeLessThanOrEqual(1);
      expect(r.maxLagMs, `stall ${stallS}`).toBeLessThanOrEqual(1); // the old single-arrival reset: about the stall length
    }
  });

  it('network jitter (0..40 ms; a lone +150 ms spike every 2 s; two in a row once) never rebuilds the clock (planted: an on-time arrival does not end a run)', () => {
    const rng = new Rng(77);
    const arr: Arrival[] = [];
    for (let i = 0; i <= 900; i++) {
      let recv = i * IV + LAT + rng.float(0, 40);
      if (i % 30 === 15 || i === 466) recv += 150;
      arr.push({ simT: i / HZ, recv });
    }
    const r = drive(arr, frames(LAT, 900 * IV + LAT), 0);
    const total = Object.values(r.modes).reduce((a, b) => a + b, 0);
    console.log(`[interp] 60 s of jitter with spikes: clock rebuilds ${r.resets}, interpolated ${((100 * (r.modes.interp ?? 0)) / total).toFixed(1)} % of frames, largest rewind ${r.maxRewindMs} ms, modes ${JSON.stringify(r.modes)}`);
    expect(r.resets).toBe(0);
    expect((r.modes.interp ?? 0) / total).toBeGreaterThan(0.95);
  });
});
