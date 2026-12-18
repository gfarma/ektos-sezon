// Replay log + frame sampling. Each check states the number it measured; planted cases prove the checks can fail.
import { describe, expect, it } from 'vitest';
import type { MonsterSnap, PlayerSnap, Snapshot } from '../sim/types';
import { frameFromSnapshot, frameIndexAt, sampleFrames, speedAt } from './frames';
import { ReplayRecorder, reelCovers } from './log';
import { reelClips, reelEyeY } from './reel';
import { CLIENT } from '../client/config';
import { TUNING } from '../core/config';

function player(id: string, x: number, z: number, yaw = 0): PlayerSnap {
  return {
    id, pos: { x, y: 0, z }, yaw, pitch: 0, stance: 'stand', gait: 'walk', life: 'alive', role: 'survivor', flashlight: true,
    flashFlicker: false, camcorder: false, hiddenIn: null, carrying: [], flashBattery: 1, camBattery: 1, stamina: 1,
    reviveProgress: 0, reviveNeeded: 0, bleedout: 1, downs: 0,
  };
}
function monster(x: number, z: number): MonsterSnap {
  return { id: 'm1', kind: 'clerk', pos: { x, y: 0, z }, yaw: 0, headYaw: 0, headPitch: 0, pose: 'walk', ai: 'patrol', targetId: null, controlledBy: null, dragging: null };
}
function snap(t: number, x: number): Snapshot {
  return { tick: Math.round(t * 30), time: t, phase: 'play', timeLeft: 100, players: [player('p1', x, 0)], monsters: [monster(x + 5, 1)], tension: 0 };
}

describe('ReplayRecorder', () => {
  it('thins 15 Hz snapshots to about 10 Hz frames', () => {
    const rec = new ReplayRecorder(10);
    for (let i = 0; i <= 150; i++) rec.pushSnapshot(snap(i / 15, i * 0.1)); // 10 s at 15 Hz
    const n = rec.frames.length;
    // 10 s at 10 Hz = 100 frames (+1 for t = 0)
    expect(n).toBeGreaterThanOrEqual(99);
    expect(n).toBeLessThanOrEqual(102);
    const gaps = rec.frames.slice(1).map((f, i) => f.t - rec.frames[i].t);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(0.134);
  });

  it('ignores duplicate and out-of-order snapshots', () => {
    const rec = new ReplayRecorder(10);
    rec.pushSnapshot(snap(1, 0));
    rec.pushSnapshot(snap(1, 0));
    rec.pushSnapshot(snap(0.5, 0));
    expect(rec.frames.length).toBe(1);
  });

  it('extracts only the clip windows (+ pad) and keeps the events inside them', () => {
    const rec = new ReplayRecorder(10);
    for (let i = 0; i <= 300; i++) rec.pushSnapshot(snap(i / 15, 0)); // 20 s
    rec.pushEvent(3, { e: 'door', door: { id: 'door:1', open: true, locked: false, by: 'p1' } });
    rec.pushEvent(15, { e: 'door', door: { id: 'door:1', open: false, locked: false, by: 'p1' } });
    rec.pushEvent(4, { e: 'noise', pos: { x: 0, y: 0, z: 0 }, radius: 1, kind: 'step_walk', src: 'p1' }); // not kept
    const data = rec.extract([{ player: 'p1', t0: 2, t1: 5, score: 30, tags: [] }], { seed: 7, floor: 'lobby', roster: [] }, 1);
    const ts = data.frames.map((f) => f.t);
    expect(Math.min(...ts)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...ts)).toBeLessThanOrEqual(6);
    expect(data.frames.length).toBeGreaterThanOrEqual(49);
    expect(data.events.map((e) => e.t)).toEqual([3]);
    expect(reelCovers(data, { player: 'p1', t0: 2, t1: 5, score: 1, tags: [] })).toBe(true);
    // planted: a clip outside the recorded windows is not covered
    expect(reelCovers(data, { player: 'p1', t0: 12, t1: 14, score: 1, tags: [] })).toBe(false);
  });

  it('a full round fits the M4 budget (bytes measured, 330 s x 10 Hz x 5 entities)', () => {
    const rec = new ReplayRecorder(10);
    for (let i = 0; i <= 330 * 15; i++) {
      const t = i / 15;
      const s = snap(t, Math.sin(t) * 10);
      s.players.push(player('p2', 3, Math.cos(t) * 7), player('p3', 4.123, 1.5), player('p4', 2, 2));
      rec.pushSnapshot(s);
    }
    const bytes = rec.bytes();
    console.log(`[replay] full round log: ${rec.frames.length} frames, ${bytes} bytes JSON`);
    expect(rec.frames.length).toBeGreaterThan(3290);
    expect(bytes).toBeLessThan(5_000_000);
  });
});

describe('sampleFrames', () => {
  const frames = [frameFromSnapshot(snap(0, 0)), frameFromSnapshot(snap(0.1, 1)), frameFromSnapshot(snap(0.2, 2))];

  it('interpolates positions between frames', () => {
    const s = sampleFrames(frames, 0.15);
    expect(s.get('p1')!.pos.x).toBeCloseTo(1.5, 6);
    expect(s.get('m1')!.pos.x).toBeCloseTo(6.5, 6);
    // planted: sampling exactly on a frame returns that frame, not a neighbour
    expect(sampleFrames(frames, 0.1).get('p1')!.pos.x).toBeCloseTo(1, 6);
  });

  it('turns the short way round across +-pi', () => {
    const a = frameFromSnapshot({ ...snap(0, 0), players: [player('p1', 0, 0, 3.1)] });
    const b = frameFromSnapshot({ ...snap(0.1, 0), players: [player('p1', 0, 0, -3.1)] });
    const y = sampleFrames([a, b], 0.05).get('p1')!.yaw;
    // halfway between 3.1 and -3.1 the short way is +-pi, not 0
    expect(Math.abs(Math.abs(y) - Math.PI)).toBeLessThan(0.01);
  });

  it('does not interpolate across a gap between two clip windows', () => {
    const a = frameFromSnapshot(snap(1, 0));
    const b = frameFromSnapshot(snap(9, 10));
    expect(sampleFrames([a, b], 5).get('p1')!.pos.x).toBe(0);
    expect(speedAt([a, b], 'p1', 5)).toBe(0);
  });

  it('frameIndexAt finds the last frame at or before t', () => {
    expect(frameIndexAt(frames, -1)).toBe(-1);
    expect(frameIndexAt(frames, 0)).toBe(0);
    expect(frameIndexAt(frames, 0.19)).toBe(1);
    expect(frameIndexAt(frames, 5)).toBe(2);
  });

  it('measures speed from frame deltas', () => {
    expect(speedAt(frames, 'p1', 0.05)).toBeCloseTo(10, 6);
  });
});

describe('reel clip choice and camera height', () => {
  const rec = new ReplayRecorder(10);
  for (let i = 0; i <= 150; i++) rec.pushSnapshot(snap(i / 15, 0)); // 10 s of p1
  const data = rec.extract([{ player: 'p1', t0: 1, t1: 3, score: 1, tags: [] }], { seed: 1, floor: 'lobby', roster: [] });

  it('plays only clips the frames cover, best first, at most reel.maxClips', () => {
    const clips = [
      { player: 'p1', t0: 1, t1: 3, score: 90, tags: [] },
      { player: 'p2', t0: 1, t1: 3, score: 80, tags: [] }, // nobody filmed as p2 in the frames
      { player: 'p1', t0: 20, t1: 22, score: 70, tags: [] }, // outside the recorded windows
    ];
    expect(reelClips(clips, data).map((c) => c.index)).toEqual([0]);
    const many = Array.from({ length: CLIENT.reel.maxClips + 3 }, () => ({ player: 'p1', t0: 1, t1: 3, score: 1, tags: [] }));
    expect(reelClips(many, data).length).toBe(CLIENT.reel.maxClips);
  });

  it('the replayed camera sits at the same eye heights as the live game', () => {
    expect(reelEyeY({ stance: 'stand', life: 'alive' })).toBe(TUNING.player.eyeStand);
    expect(reelEyeY({ stance: 'crouch', life: 'alive' })).toBe(TUNING.player.eyeCrouch);
    expect(reelEyeY({ stance: 'stand', life: 'downed' })).toBe(CLIENT.downed.eyeY);
  });
});
