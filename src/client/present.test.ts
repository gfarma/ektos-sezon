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
});
