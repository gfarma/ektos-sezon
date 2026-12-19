import { describe, expect, it } from 'vitest';
import { CLIENT } from './config';
import { proximity01, smoothProximity, stepSoundFor } from './present';
import { parseParams } from './params';

describe('proximity curve', () => {
  const p = CLIENT.proximity;
  it('1 at nearM, 0 at farM, monotone, reduced without LOS', () => {
    expect(proximity01(p.nearM * 0.5, true)).toBe(1);
    expect(proximity01(p.farM, true)).toBe(0);
    expect(proximity01(p.farM * 2, true)).toBe(0);
    let prev = 2;
    for (let d = 0; d <= p.farM; d += 0.25) { const v = proximity01(d, true); expect(v).toBeLessThanOrEqual(prev); prev = v; }
    expect(proximity01(p.nearM, false)).toBeCloseTo(p.noLosFactor, 9);
    expect(proximity01(Infinity, true)).toBe(0);
  });
  it('rises faster than it falls', () => {
    const up = smoothProximity(0, 1, 0.1);
    const down = 1 - smoothProximity(1, 0, 0.1);
    expect(up).toBeGreaterThan(down);
  });
});

describe('footstep surface', () => {
  it('maps floor materials to step sounds, default otherwise', () => {
    expect(stepSoundFor('carpet_red')).toBe('step_carpet');
    expect(stepSoundFor('tile_bath')).toBe('step_tile');
    expect(stepSoundFor('marble_lobby')).toBe('step_tile');
    expect(stepSoundFor('wood_parquet')).toBe('step_wood');
    expect(stepSoundFor('something_else')).toBe(CLIENT.footsteps.default);
    expect(stepSoundFor(undefined)).toBe(CLIENT.footsteps.default);
  });
});

describe('url params', () => {
  it('parses test and deep-link params', () => {
    const p = parseParams('?net=local&autostart=host&code=ABC123&players=4&seed=42&debug=1&quality=low&nomonster=1', '#join=XYZ');
    expect(p).toMatchObject({ net: 'local', autostart: 'host', code: 'ABC123', players: 4, seed: 42, debug: true, quality: 'low', nomonster: true, joinCode: 'XYZ', test: true });
    const q = parseParams('', '');
    expect(q).toMatchObject({ net: 'peer', autostart: null, seed: null, debug: false, quality: null, players: 1, test: false, joinCode: null });
    expect(parseParams('?quality=ultra&seed=abc&players=9', '').quality).toBeNull();
    expect(parseParams('?seed=abc', '').seed).toBeNull();
    expect(parseParams('?players=9', '').players).toBe(4);
  });

  it('parses the lobby-choice params (floor, monster, mode, hunter) and rejects unknown ids', () => {
    const p = parseParams('?autostart=host&floor=pool&monster=pool_lady&mode=hunt&hunter=p2', '');
    expect(p).toMatchObject({ floor: 'pool', monster: 'pool_lady', mode: 'hunt', hunter: 'p2' });
    const bad = parseParams('?floor=attic&monster=ghost&mode=pvp&hunter=p9', '');
    expect(bad).toMatchObject({ floor: null, monster: null, mode: null, hunter: null });
    expect(parseParams('?hunter=random', '').hunter).toBe('random');
  });

  it('parses the Sim test flags (nodirector, nocatch); absent or 0 = off', () => {
    expect(parseParams('?nodirector=1&nocatch=1', '')).toMatchObject({ nodirector: true, nocatch: true });
    expect(parseParams('?nodirector=0', '')).toMatchObject({ nodirector: false, nocatch: false });
  });

  it('parses ?gear= as a list; absent = null (the profile decides), empty = no gear', () => {
    expect(parseParams('?autostart=solo&gear=strong_flashlight,first_aid', '').gear).toEqual(['strong_flashlight', 'first_aid']);
    expect(parseParams('?autostart=solo', '').gear).toBeNull();
    expect(parseParams('?gear=', '').gear).toEqual([]);
  });
});
