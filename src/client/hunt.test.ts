// Hunt mode client logic: tuning derived from monsters.json, ability keys, cooldowns, drift check (with plants).
import { describe, expect, it } from 'vitest';
import { MONSTERS, TUNING } from '../core/config';
import { AbilityClock, DriftCheck, abilityKeys, hunterTuning, lungeOf } from './hunt';
import { CLIENT } from './config';

describe('hunterTuning', () => {
  it('uses the monster capsule, eye under the head top and monster speeds x speedMult', () => {
    for (const kind of ['clerk', 'mannequins', 'pool_lady', 'guest214'] as const) {
      const m = MONSTERS[kind];
      const tp = hunterTuning(kind);
      expect(tp.radius).toBe(m.radius);
      expect(tp.height).toBe(m.height);
      expect(tp.eyeStand).toBeCloseTo(m.height - CLIENT.hunter.eyeBelowTopM, 9);
      expect(tp.speedRun).toBeCloseTo(m.speed.chase * m.hunt.speedMult, 9);
      // the Sim clamps at chase x speedMult x speedTolerance: the predicted run must stay under it
      expect(tp.speedRun).toBeLessThanOrEqual(m.speed.chase * m.hunt.speedMult * TUNING.net.speedTolerance);
      expect(tp.staminaRunDrain).toBe(0);
    }
    // planted: a survivor tuning would not pass the eye check for the clerk (1.62 vs 1.90)
    expect(TUNING.player.eyeStand).not.toBeCloseTo(MONSTERS.clerk.height - CLIENT.hunter.eyeBelowTopM, 2);
  });

  it('lunge speed comes from monsters.json speed.lunge', () => {
    expect(lungeOf('clerk').speed).toBeCloseTo(MONSTERS.clerk.speed.lunge * MONSTERS.clerk.hunt.speedMult, 9);
    expect(lungeOf('clerk').seconds).toBeGreaterThan(0);
  });
});

describe('abilityKeys', () => {
  it('lists up to 4 abilities from monsters.json (+ hunt.json extras), never grab', () => {
    expect(abilityKeys('clerk')).toEqual(MONSTERS.clerk.hunt.abilities.slice(0, 4));
    const mk = abilityKeys('mannequins');
    expect(mk).toContain('swap');
    expect(mk.length).toBeLessThanOrEqual(4);
    for (const k of ['clerk', 'mannequins', 'pool_lady', 'guest214']) expect(abilityKeys(k)).not.toContain('grab');
  });
});

describe('AbilityClock', () => {
  it('counts down from the cooldown the host reported', () => {
    const c = new AbilityClock();
    expect(c.ready('bell', 0)).toBe(true);
    c.used('bell', 10, 100);
    expect(c.left('bell', 104)).toBeCloseTo(6, 9);
    expect(c.fraction('bell', 104)).toBeCloseTo(0.6, 9);
    expect(c.ready('bell', 109.9)).toBe(false);
    expect(c.ready('bell', 110)).toBe(true);
  });
});

describe('DriftCheck', () => {
  it('does not snap a lagging host position on a straight run, snaps a real divergence', () => {
    const d = new DriftCheck(0.5, 0.9, 0.4);
    // predicted body runs at 5 m/s; the host reports where it was 0.25 s ago (1.25 m behind)
    let snaps = 0;
    for (let i = 0; i < 120; i++) {
      const t = i / 60;
      d.record(t, { x: 5 * t, y: 0, z: 0 });
      if (d.check({ x: Math.max(0, 5 * (t - 0.25)), y: 0, z: 0 }, 1 / 60)) snaps++;
    }
    expect(snaps).toBe(0);
    // planted: the host refused the move (wall) and the body stays at x = 0 while prediction runs ahead
    const e = new DriftCheck(0.5, 0.9, 0.4);
    let first = -1;
    for (let i = 0; i < 180; i++) {
      const t = i / 60;
      e.record(t, { x: 5 * t, y: 0, z: 0 });
      if (e.check({ x: 0, y: 0, z: 0 }, 1 / 60) && first < 0) first = t;
    }
    expect(first).toBeGreaterThan(0);
    // bound: history window + time to run out of reconcile range + hold, plus a frame
    expect(first).toBeLessThanOrEqual(0.5 + 0.9 / 5 + 0.4 + 2 / 60);
  });
});
