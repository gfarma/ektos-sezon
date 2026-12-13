import { describe, expect, it } from 'vitest';
import { clipTitle, extractJoinCode, groupCarried, keyLabel, minSec, multPercent, osdClock, splitPrompt, tapeCounter, tn } from './format';
import { pingSegmentAt, PING_ORDER } from './overlays';
import { calibratedLevel } from './screens/menus';
import { newlyAffordable, catalog, resolveText } from './catalog';
import { t } from '../core/strings';
import CLIENT from '../config/client.json';
import UI_CFG from './ui.json';

describe('format', () => {
  it('tape counter and clocks', () => {
    expect(tapeCounter(252.4)).toBe('0:04:12');
    expect(tapeCounter(3725)).toBe('1:02:05');
    expect(tapeCounter(-3)).toBe('0:00:00');
    expect(tapeCounter(Number.NaN)).toBe('0:00:00');
    expect(minSec(318)).toBe('5:18');
    expect(osdClock(0, [23, 41])).toBe('23:41');
    expect(osdClock(25 * 60, [23, 41])).toBe('00:06');
  });

  it('key labels: letters as typed, named keys from strings', () => {
    expect(keyLabel('KeyW')).toBe('W');
    expect(keyLabel('Digit1')).toBe('1');
    expect(keyLabel('F5')).toBe('F5');
    expect(keyLabel('Mouse0')).toBe(t('controls.key.mouse0'));
    expect(keyLabel('Mouse0', true)).toBe(t('controls.key.short.mouse0'));
    expect(keyLabel('ShiftLeft', true)).toBe('Shift');
    expect(keyLabel('Slash')).toBe('/');
    expect(keyLabel('SomethingNew')).toBe('SomethingNew');
  });

  it('join codes are pulled out of links', () => {
    expect(extractJoinCode('https://gfarma.github.io/ektos-sezon/#join=KRV482')).toBe('KRV482');
    expect(extractJoinCode('http://localhost:5180/?net=local#join=abc-123&x=1')).toBe('abc-123');
    expect(extractJoinCode('  krv-482 ')).toBe('krv-482');
  });

  it('prompts split into key cap and text', () => {
    expect(splitPrompt('[E] Take the fuse')).toEqual({ key: 'E', rest: 'Take the fuse' });
    expect(splitPrompt('No key')).toEqual({ key: null, rest: 'No key' });
  });

  it('carried items are grouped', () => {
    const g = groupCarried(['a', 'a', 'b']);
    expect(g).toHaveLength(2);
    expect(g[0]).toBe(t('ui.hud.carry_count', { label: 'a', n: 2 }));
    expect(g[1]).toBe('b');
  });

  it('clip titles follow the tag priority; anomaly:<id> counts as anomaly', () => {
    expect(clipTitle({ tags: ['objective', 'catch'] })).toBe(t('debrief.clip.catch'));
    expect(clipTitle({ tags: ['anomaly:anom:3'] })).toBe(t('debrief.clip.anomaly'));
    expect(clipTitle({ tags: ['weird'] })).toBe(t('debrief.clip.default'));
  });

  it('multipliers as signed percentages', () => {
    expect(multPercent(1.5)).toBe('+50%');
    expect(multPercent(0.7)).toBe('−30%');
    expect(multPercent(1)).toBe('+0%');
  });
});

describe('ping wheel geometry (drawn and picked with the same numbers)', () => {
  const n = PING_ORDER.length;
  const step = 360 / n;
  const vec = (deg: number, r = 100) => [r * Math.cos((deg * Math.PI) / 180), r * Math.sin((deg * Math.PI) / 180)] as const;

  it('each segment centre and both inner edges select that segment', () => {
    for (let i = 0; i < n; i++) {
      const c = CLIENT.ping.startAngleDeg + i * step;
      for (const off of [0, step / 2 - 1, -(step / 2 - 1)]) {
        const [dx, dy] = vec(c + off);
        expect(pingSegmentAt(dx, dy), `segment ${i} offset ${off}`).toBe(i);
      }
    }
  });

  it('straight up is the first entry, dead zone is -1', () => {
    expect(pingSegmentAt(0, -100)).toBe(0);
    expect(PING_ORDER[0]).toBe(CLIENT.ping.order[0]);
    expect(pingSegmentAt(1, 1)).toBe(-1);
  });
});

describe('count-dependent text', () => {
  it('uses the _one form for exactly 1', () => {
    expect(tn('ui.credits.licence_count', 1, { licence: 'CC0' })).toBe(t('ui.credits.licence_count_one', { n: 1, licence: 'CC0' }));
    expect(tn('ui.credits.licence_count', 3, { licence: 'CC0' })).toBe(t('ui.credits.licence_count', { n: 3, licence: 'CC0' }));
    expect(tn('ui.credits.licence_count', 1, { licence: 'CC0' })).not.toBe(t('ui.credits.licence_count', { n: 1, licence: 'CC0' }));
    expect(tn('ui.unlocks.short', 1, { n: '1' })).toBe(t('ui.unlocks.short_one', { n: '1' }));
  });
});

describe('brightness calibration curve', () => {
  // render/effects/grade.ts: pow(linearToSrgb(c), 1/g) on sRGB-encoded values. The same curve end to end is checked
  // in the browser against the real PostChain (rendered pixels); this pins the UI side.
  it('out = level^(1/g) on sRGB values', () => {
    const L = UI_CFG.brightness.symbolLevel;
    expect(calibratedLevel(1)).toBeCloseTo(L, 9);
    expect(calibratedLevel(2)).toBeCloseTo(Math.sqrt(L), 9);
    expect([1, 1.3, 1.6, 2, 2.15].map((g) => Math.round(calibratedLevel(g) * 255))).toEqual([9, 19, 31, 48, 54]);
    expect(calibratedLevel(0.5)).toBeLessThan(L);
  });
});

describe('catalog', () => {
  const owned = { unlocked: { floors: [], monsters: [], outfits: [], gear: [] }, notes: [] as string[] };
  it('newly affordable lists exactly the items whose cost was crossed', () => {
    const all = (['floors', 'monsters', 'outfits', 'gear'] as const).flatMap((k) => catalog(k, { ...owned, points: 0 }));
    // only what is sold in this build is announced
    const crossed = all.filter((c) => c.cost > 900 && c.cost <= 1500 && !c.requiresAllNotes && c.available).map((c) => c.id).sort();
    expect(newlyAffordable(900, 1500, owned).map((x) => x.id).sort()).toEqual(crossed);
    expect(crossed.length).toBeGreaterThan(0);
  });
  it('notes: keys resolve into notes.el.json', () => {
    expect(resolveText('notes:finale.title').length).toBeGreaterThan(3);
    expect(resolveText('notes:nope.nothing')).toBe('notes:nope.nothing');
  });
});
