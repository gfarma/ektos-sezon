// Pure parts of the wave-2 UI: reel caption and progress strip, ending timeline, note reader numbers, hunt HUD
// helpers, finale visibility. (The DOM parts are checked in the browser: see the ui report.)
import { describe, expect, it } from 'vitest';
import { clockMS } from './format';
import { reelCaption, segmentFractions, tapeOrder } from './screens/debrief';
import { endingSchedule, holdSeconds, skipFadeSeconds } from './screens/ending';
import { playingNow } from './screens/lobby';
import { readerState } from './reader';
import { abilityName, cooldownSeconds } from './hud';
import { abilityReaches, catalog, FINALE, hitReachM, hunterHints, monsterAbilities, NOTES } from './catalog';
import HUNT from '../config/hunt.json';
import { t } from '../core/strings';
import { TUNING } from '../core/config';
import { defaultProgress } from '../persist/store';
import UI_CFG from './ui.json';
import MONSTERS from '../config/monsters.json';

describe('debrief reel', () => {
  // points on purpose unlike score x tuning.scoring.clip: the caption must show the Sim's number, not a recomputation
  const clip = { player: 'p2', t0: 134.6, t1: 141, score: 380, points: 123.6, tags: ['monster_close'] };

  it('caption: shot i/n, name, padded tape time, the points the Sim gave the clip (ClipRef.points)', () => {
    expect(clockMS(134.6)).toBe('02:14');
    expect(clockMS(5)).toBe('00:05');
    expect(Math.round(clip.score * TUNING.scoring.clip)).not.toBe(124);
    const s = reelCaption(clip, 1, 5, 'Maria');
    expect(s).toBe(t('ui.reel.caption', { n: 2, total: 5, name: 'Maria', time: '02:14', points: '124' }));
    expect(s).toContain('2/5');
    expect(s).toContain('02:14');
    // singular: a 1-point clip uses the _one string
    const one = reelCaption({ ...clip, points: 1 }, 0, 1, 'X');
    expect(one).toBe(t('ui.reel.caption_one', { n: 1, total: 1, name: 'X', time: '02:14', points: '1' }));
    // a clip without points (a host that does not send them): no number at all, never a guess
    const none = reelCaption({ player: 'p2', t0: 134.6, t1: 141, score: 380, tags: [] }, 0, 2, 'X');
    expect(none).toBe(t('ui.reel.caption_nopoints', { n: 1, total: 2, name: 'X', time: '02:14' }));
    expect(reelCaption({ ...clip, points: NaN }, 0, 2, 'X')).toBe(none);
  });

  it('strip: each clip its share of the running time, short clips lifted to the floor, sums to 1', () => {
    const f = segmentFractions([{ t0: 0, t1: 9 }, { t0: 10, t1: 19 }, { t0: 20, t1: 20.2 }]);
    expect(f.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(f[0]).toBeCloseTo(f[1], 9);
    // 0.2 s of 18.2 s would be 1.1 %; the floor is minSegmentFrac of an equal share
    expect(f[2]).toBeGreaterThanOrEqual(UI_CFG.reel.minSegmentFrac / 3 / 1.01);
    expect(f[2]).toBeLessThan(f[0]);
    expect(segmentFractions([])).toEqual([]);
    expect(segmentFractions([{ t0: 3, t1: 3 }, { t0: 5, t1: 5 }])).toEqual([0.5, 0.5]);
  });
});

describe('ending', () => {
  it('lines follow each other: fade in, a hold that grows with length, fade out, gap', () => {
    const c = UI_CFG.ending;
    const lines = FINALE.ending;
    expect(lines.length).toBeGreaterThan(0);
    const s = endingSchedule(lines);
    expect(s.length).toBe(lines.length);
    expect(s[0].inAt).toBeCloseTo(c.firstDelayS, 9);
    for (let i = 0; i < s.length; i++) {
      expect(s[i].outAt - s[i].inAt).toBeCloseTo(c.fadeInS + holdSeconds(lines[i]), 9);
      expect(s[i].endAt - s[i].outAt).toBeCloseTo(c.fadeOutS, 9);
      if (i) expect(s[i].inAt - s[i - 1].endAt).toBeCloseTo(c.gapS, 9);
    }
    expect(holdSeconds('x'.repeat(100))).toBeGreaterThan(holdSeconds('x'));
    // the whole sequence is slow but not endless: report it (seconds)
    const total = s[s.length - 1].endAt;
    expect(total).toBeGreaterThan(30);
    expect(total).toBeLessThan(180);
  });

  it('a skipped line fades out in ui.json skipFadeFrac x fadeOutS, bounded by skipFadeMinS and fadeOutS', () => {
    const c = UI_CFG.ending;
    expect(skipFadeSeconds()).toBeCloseTo(Math.min(c.fadeOutS, Math.max(c.skipFadeMinS, c.fadeOutS * c.skipFadeFrac)), 9);
    expect(skipFadeSeconds({ ...c, fadeOutS: 0.2 })).toBeCloseTo(Math.min(0.2, c.skipFadeMinS), 9);
    expect(skipFadeSeconds({ ...c, skipFadeFrac: 5 })).toBe(c.fadeOutS);
  });
});

describe('debrief tape and lobby during a round', () => {
  it('the tape: the clips the reel really plays, valid and once each, in the given order', () => {
    expect(tapeOrder(null, 4)).toEqual([0, 1, 2, 3]);
    expect(tapeOrder([0, 2, 3], 4)).toEqual([0, 2, 3]);
    expect(tapeOrder([2, 2, 7, -1, 1.5, 0], 4)).toEqual([2, 0]);
    expect(tapeOrder([], 4)).toEqual([]);
  });

  it('cards while a round runs: the per-slot flag LobbyState.players[i].inRound says who plays (wave 3)', () => {
    const lobby = { inRound: true };
    expect(playingNow(lobby, { inRound: true })).toBe(true);
    expect(playingNow(lobby, { inRound: false })).toBe(false);
    // no flag: not counted as playing (nothing is guessed from ready any more)
    expect(playingNow(lobby, {})).toBe(false);
    // no round running: nobody is "playing now", whatever a slot says
    expect(playingNow({ inRound: false }, { inRound: true })).toBe(false);
    expect(playingNow({}, { inRound: true })).toBe(false);
  });
});

describe('note reader numbers', () => {
  const ids = NOTES.map((n) => n.id);

  it('a note not stored yet is new and adds one to the Archive count', () => {
    const st = readerState(ids[12], { notes: ids.slice(0, 12), unseen: [] });
    expect(st).toMatchObject({ isNew: true, found: 13, total: NOTES.length, allFound: false });
  });

  it('a note stored in an earlier round is not new; one picked earlier this round (unseen) still is', () => {
    expect(readerState(ids[3], { notes: ids.slice(0, 12), unseen: [] })).toMatchObject({ isNew: false, found: 12 });
    expect(readerState(ids[3], { notes: ids.slice(0, 12), unseen: [ids[3]] })).toMatchObject({ isNew: true, found: 12 });
  });

  it('the last missing note completes the Archive (and only then)', () => {
    const last = ids[ids.length - 1];
    expect(readerState(last, { notes: ids.slice(0, -1), unseen: [] })).toMatchObject({ isNew: true, found: NOTES.length, allFound: true });
    expect(readerState(last, { notes: ids, unseen: [] })).toMatchObject({ isNew: false, allFound: false });
    // unknown ids in storage do not count
    expect(readerState(ids[0], { notes: ['bogus', ids[0]], unseen: [] }).found).toBe(1);
  });
});

describe('hunt HUD helpers', () => {
  it('ability names: ui.ability.<id> wins over a caller label (one name in the lobby and on the HUD)', () => {
    expect(abilityName({ id: 'cut_lights' })).toBe(t('ui.ability.cut_lights'));
    expect(abilityName({ id: 'cut_lights', label: 'L' })).toBe(t('ui.ability.cut_lights'));
    expect(abilityName({ id: 'no_such_ability', label: 'L' })).toBe('L');
    expect(abilityName({ label: 'L' })).toBe('L');
    expect(abilityName({})).toBe('');
  });

  it('a survivor line reaches only survivors within the ability reach (ui.json hunt.hitReach)', () => {
    const cut = HUNT.abilities.cut_lights.radiusM + UI_CFG.hunt.hitReach.cut_lights.plusM;
    expect(hitReachM('cut_lights')).toBe(cut);
    expect(hitReachM('slam_door')).toBe(TUNING.noise.door_slam);
    expect(hitReachM('bell')).toBe(Infinity);
    expect(hitReachM('lunge')).toBeNull();
    expect(hitReachM('fake_ping')).toBeNull();
    const at = (d: number) => ({ pos: { x: 18.75, z: 10.1 }, listener: { x: 18.75 + d * 0.6, z: 10.1 + d * 0.8 } });
    expect(abilityReaches('cut_lights', at(cut - 0.05))).toBe(true);
    expect(abilityReaches('cut_lights', at(cut + 0.05))).toBe(false);
    // the reviewer's case: a survivor 25.7 m from the aim point
    expect(abilityReaches('cut_lights', { pos: { x: 18.75, z: 10.1 }, listener: { x: 30.7, z: 32.8 } })).toBe(false);
    expect(abilityReaches('slam_door', at(TUNING.noise.door_slam - 0.05))).toBe(true);
    expect(abilityReaches('slam_door', at(TUNING.noise.door_slam + 0.05))).toBe(false);
    // ranged without both positions: no line (it would tell the survivor where the monster is)
    expect(abilityReaches('cut_lights')).toBe(false);
    expect(abilityReaches('cut_lights', { pos: { x: 0, z: 0 } })).toBe(false);
    expect(abilityReaches('cut_lights', { pos: { x: 0, z: 0 }, listener: { x: NaN, z: 0 } })).toBe(false);
    // the bell reaches everyone, positions or not
    expect(abilityReaches('bell')).toBe(true);
    expect(abilityReaches('bell', at(500))).toBe(true);
    expect(abilityReaches('lunge', at(0))).toBe(false);
  });

  it('seconds shown while cooling: ceil, none when ready or unknown', () => {
    expect(cooldownSeconds(0.5, 12.2)).toBe(13);
    expect(cooldownSeconds(0.01, 0.2)).toBe(1);
    expect(cooldownSeconds(0, 5)).toBe(-1);
    expect(cooldownSeconds(0.5, undefined)).toBe(-1);
  });

  it('reminders derive from monster fields (no per-monster code)', () => {
    const cam = Object.entries(MONSTERS).filter(([k, m]) => !k.startsWith('_') && (m as { visibleTo?: string }).visibleTo === 'camcorder').map(([k]) => k);
    expect(cam.length).toBeGreaterThan(0);
    const keyOf = (a: string) => `<${a}>`;
    for (const k of cam) expect(hunterHints(k, keyOf)).toContain(t('ui.hunt.hint.camcorder'));
    // every monster: the E line (doors, hide spots, the grab), with the key bound to 'use'
    const use = t('ui.hunt.hint.use', { key: '<use>' });
    expect(use).toContain('<use>');
    expect(hunterHints('clerk', keyOf)).toEqual([use]);
    for (const k of Object.keys(MONSTERS).filter((x) => !x.startsWith('_'))) expect(hunterHints(k, keyOf)).toContain(use);
    expect(hunterHints('mannequins', keyOf)).toContain(t('ui.hunt.hint.observed_freeze'));
    expect(hunterHints('no_such_monster', keyOf)).toEqual([]);
  });

  it('abilities on keys 1..4: monsters.json list + hunt.json extras, without the always-allowed grab', () => {
    expect(monsterAbilities('clerk')).toEqual(MONSTERS.clerk.hunt.abilities);
    expect(monsterAbilities('clerk')).not.toContain('grab');
    expect(monsterAbilities('mannequins').length).toBeLessThanOrEqual(4);
  });
});

describe('finale visibility', () => {
  it('the finale needs every note; the lobby filter (needsNotes) hides it until then', () => {
    const p = defaultProgress();
    p.notes = NOTES.slice(0, NOTES.length - 1).map((n) => n.id);
    expect(catalog('floors', p).find((f) => f.id === 'finale')?.needsNotes).toBe(true);
    p.notes = NOTES.map((n) => n.id);
    const fin = catalog('floors', p).find((f) => f.id === 'finale');
    expect(fin?.needsNotes).toBe(false);
    expect(fin?.owned).toBe(true);
    expect(fin?.name).toBe(FINALE.title);
    expect(fin?.desc).toBe(FINALE.intro);
  });
});
