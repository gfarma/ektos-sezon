// Pure parts of the wave-3 UI: the fading of non-critical HUD lines, the debrief's shot line on the finale, the
// Hunt minimum named on the error screen.
// (The DOM and the real game are checked in the browser: see the ui report.)
import { describe, expect, it } from 'vitest';
import { fadedAt } from './hud';
import { shotLineKey } from './screens/debrief';
import { HUNT_MIN_PLAYERS } from './screens/lobby';
import { t } from '../core/strings';
import HUNT from '../config/hunt.json';
import UI_CFG from './ui.json';

describe('HUD fade (ui.json hud.fade)', () => {
  const hold = UI_CFG.hud.fade.holdS;

  it('a line stays up holdS after its last change, then fades', () => {
    expect(hold).toBeGreaterThan(0);
    expect(fadedAt(100, 100, hold, false)).toBe(false);
    expect(fadedAt(100 + hold - 0.01, 100, hold, false)).toBe(false);
    expect(fadedAt(100 + hold, 100, hold, false)).toBe(false);
    expect(fadedAt(100 + hold + 0.01, 100, hold, false)).toBe(true);
  });

  it('a line that never changed is faded; a pinned line never fades', () => {
    expect(fadedAt(5, -Infinity, hold, false)).toBe(true);
    expect(fadedAt(1e6, 0, hold, true)).toBe(false);
    expect(fadedAt(5, -Infinity, hold, true)).toBe(false);
  });

  it('a bad clock reads as faded (never a line stuck on screen)', () => {
    expect(fadedAt(NaN, 0, hold, false)).toBe(true);
  });

  it('the fade numbers are sane: out slower than in, hold longer than both', () => {
    const f = UI_CFG.hud.fade;
    expect(f.outS).toBeGreaterThan(f.inS);
    expect(f.holdS).toBeGreaterThan(f.outS);
    // the objective is the longest text: it is never up for less time than a one-word line
    expect(f.objectiveHoldS).toBeGreaterThanOrEqual(f.holdS);
  });
});

describe("debrief: the line about the round's shot", () => {
  it('a round that asked for a shot says whether it was taken (absent shotAsked = asked)', () => {
    expect(shotLineKey({ outcome: 'some_escaped', shotDone: true })).toBe('debrief.shot.done');
    expect(shotLineKey({ outcome: 'none_escaped', shotDone: false })).toBe('debrief.shot.missed');
    expect(shotLineKey({ outcome: 'none_escaped', shotDone: false, shotAsked: true })).toBe('debrief.shot.missed');
  });

  it('a round that asked for none (the finale, shotAsked false) and the true ending say nothing', () => {
    expect(shotLineKey({ outcome: 'none_escaped', shotDone: false, shotAsked: false })).toBeNull();
    expect(shotLineKey({ outcome: 'some_escaped', shotDone: true, shotAsked: false })).toBeNull();
    expect(shotLineKey({ outcome: 'finale_complete', shotDone: false })).toBeNull();
  });
});

describe('Hunt minimum: one number (hunt.json minPlayers) in the lobby and on the error screen', () => {
  it('the lobby reason and the error body name the same number, filled (no raw placeholder)', () => {
    expect(HUNT_MIN_PLAYERS).toBe(HUNT.minPlayers);
    const n = String(HUNT.minPlayers);
    // the error screen fills {min} from the same constant (menus.ts errorScreen defaults)
    const body = t('err.hunt_needs_players', { min: HUNT_MIN_PLAYERS });
    const lobby = t('lobby.hunt_min', { n: HUNT_MIN_PLAYERS });
    for (const s of [body, lobby]) { expect(s).toContain(n); expect(s).not.toMatch(/\{\w+\}/); }
  });
});
