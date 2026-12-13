// Client assumptions about real generated levels (level workstream output), checked on several seeds, and the
// client's movement prediction against the REAL host validation (Sim.applyIntent): a correction is a rubber-band
// the player feels, so prediction and validation must agree while walking, running and sliding along walls.
import { describe, expect, it } from 'vitest';
import { generateLevel } from '../level/generator';
import { CollisionWorld } from '../level/collision';
import { Sim } from '../sim/sim';
import { TUNING } from '../core/config';
import type { GameEvent, RoundStart } from '../sim/types';
import { CLIENT } from './config';
import { cellAt, stepSoundFor } from './present';
import { clampHideLook, hideViewYaw } from './player/hiding';
import { LocalPlayerController, NO_MOVE, type MoveInput } from './player/controller';

const SEEDS = [1, 1234, 777, 4242, 99991];

describe('generated levels vs client', () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: spawns are free and walkable with a step sound; hide spots have view limits`, () => {
      const L = generateLevel('lobby', seed);
      const W = CollisionWorld.fromLayout(L);
      expect(L.spawn.players.length).toBeGreaterThanOrEqual(4);
      for (const p of L.spawn.players) {
        const c = cellAt(L, p);
        expect(c, `spawn ${JSON.stringify(p)} outside the grid`).not.toBeNull();
        expect(c!.zone).not.toBe('void');
        expect(stepSoundFor(c!.floorMat)).toMatch(/^step_/);
        expect(W.overlapsCapsule(p, TUNING.player.radius, TUNING.player.height), `spawn ${JSON.stringify(p)} inside geometry`).toBe(false);
      }
      expect(Number.isFinite(L.spawn.yaw)).toBe(true);
      expect(L.hideSpots.length).toBeGreaterThan(0);
      const limits = CLIENT.hide.limits as Record<string, unknown>;
      for (const h of L.hideSpots) {
        expect(limits[h.kind], `no hide limits for ${h.kind}`).toBeTruthy();
        const base = hideViewYaw(h);
        expect(clampHideLook(base, 0, base, h.kind).yaw).toBeCloseTo(base, 9);
      }
    });
  }

  it('prediction vs host validation: 4 players walk/run/strafe/turn for 25 s with zero corrections', () => {
    const r = runPrediction(1);
    console.log(`[prediction] corrections ${r.corrections.length}; net displacement sum ${r.moved.toFixed(1)} m; final host-vs-client drift ${r.drift.map((d) => d.toFixed(3)).join(' ')} m`);
    for (const c of r.corrections.slice(0, 10)) console.log('  ' + c);
    expect(r.moved).toBeGreaterThan(4); // they really moved (a frozen run would pass the next line trivially)
    expect(r.corrections).toEqual([]);
    for (const d of r.drift) expect(d).toBeLessThan(0.35);
  });

  // The host validates against the run speed (gait-agnostic) x speedTolerance, so a walker at 1.6x is still legal;
  // 2.5x exceeds even running and must be corrected.
  it('planted: a client predicting 2.5x too fast IS corrected by the host (the check above can fail)', () => {
    const r = runPrediction(2.5);
    console.log(`[prediction planted x2.5] corrections ${r.corrections.length}`);
    expect(r.corrections.length).toBeGreaterThan(0);
  });
});

function runPrediction(speedMult: number): { corrections: string[]; moved: number; drift: number[] } {
  {
    const seed = 4242;
    const roster = ['p1', 'p2', 'p3', 'p4'].map((id) => ({ id, name: id, outfit: 'raincoat', gear: [], role: 'survivor' as const }));
    const start: RoundStart = { seed, floor: 'lobby', mode: 'coop', monster: 'clerk', roster, solo: false, durationSeconds: 330 };
    const host = { loadAIMemory: () => ({ hideKindUse: {}, zoneUse: {}, rounds: 0 }), saveAIMemory: () => undefined };
    const sim = new Sim({ start, host, flags: { monsterDisabled: true, directorDisabled: true } });
    const world = CollisionWorld.fromLayout(sim.layout);
    const tp = { ...TUNING.player, speedSneak: TUNING.player.speedSneak * speedMult, speedWalk: TUNING.player.speedWalk * speedMult, speedRun: TUNING.player.speedRun * speedMult };
    const ctrls = roster.map((_r, i) => new LocalPlayerController(sim.layout.spawn.players[i], sim.layout.spawn.yaw, tp));
    const seqs = [0, 0, 0, 0];
    const corrections: string[] = [];
    const dt = 1 / 60;
    const intentEvery = Math.round(60 / TUNING.net.intentHz);
    const simEvery = Math.round(60 * (1 / TUNING.sim.hz));
    let moved = 0;
    const before = ctrls.map((c) => ({ ...c.pos }));
    for (let f = 0; f < 60 * 25; f++) {
      const t = f * dt;
      ctrls.forEach((c, i) => {
        // scripted input: a different pattern per player, with turns so everybody meets walls
        const phase = Math.floor(t / 1.5 + i) % 5;
        const inp: MoveInput = { ...NO_MOVE, forward: phase === 3 ? -1 : 1, strafe: phase === 1 ? 1 : phase === 2 ? -1 : 0, run: phase === 4 || (i % 2 === 1 && phase === 0) };
        c.look(i % 2 ? 0.9 * dt : -0.7 * dt, 0);
        c.update(dt, inp, world, { frozen: false });
        if (f % intentEvery === 0) {
          sim.applyIntent(roster[i].id, { seq: ++seqs[i], pos: { ...c.pos }, yaw: c.yaw, pitch: c.pitch, stance: c.stance, gait: c.gait, flashlight: true, camcorder: false, holdBreath: false });
        }
      });
      if (f % simEvery === 0) {
        sim.step(1 / TUNING.sim.hz);
        for (const { ev } of sim.drainEvents()) {
          const e = ev as GameEvent;
          if (e.e === 'correct') {
            corrections.push(`t=${t.toFixed(2)} ${e.id} → ${e.pos.x.toFixed(2)},${e.pos.z.toFixed(2)}`);
            ctrls[roster.findIndex((r) => r.id === e.id)].correct(e.pos);
          }
        }
      }
    }
    ctrls.forEach((c, i) => { moved += Math.hypot(c.pos.x - before[i].x, c.pos.z - before[i].z); });
    const snap = sim.snapshot();
    const drift = ctrls.map((c, i) => { const p = snap.players.find((x) => x.id === roster[i].id)!; return Math.hypot(p.pos.x - c.pos.x, p.pos.z - c.pos.z); });
    return { corrections, moved, drift };
  }
}
