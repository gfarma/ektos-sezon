// Pure parts of the wave-4 UI ("fear and fairness"): the honest round clock, the objective coming back when the
// player stands still, solo and Hunt-monster wording in the debrief, capped unlock notices, first-round help data,
// and the persisted "seen" list. (The DOM and the real game are checked in the browser: see the ui report.)
import { describe, expect, it } from 'vitest';
import { stillWakes, timerFace, timerLabelKey, walkingNow } from './hud';
import { capNotices, catchesOf, debriefColumns, debriefHeadline, debriefSolo, localHunter } from './screens/debrief';
import { cardLabelKey, cardRows, helpPhase, hintDef, hintRead } from './help';
import { lobbyIsSolo } from './ui';
import { hasString, t } from '../core/strings';
import { defaultProgress, helpSeen, loadProgress, markHelpSeen, sanitizeProgress, setStorage } from '../persist/store';
import type { DebriefModel, DebriefPlayer, HudModel, LobbyModel } from './models';
import type { PlayerRoundStats } from '../sim/types';
import UI_CFG from './ui.json';
import CONTROLS from '../config/controls.json';

const H = UI_CFG.hud;

function clock(over: Partial<Pick<HudModel, 'phase' | 'life' | 'timeLeft' | 'timerReason'>>): Pick<HudModel, 'phase' | 'life' | 'timeLeft' | 'timerReason'> {
  return { phase: 'play', life: 'alive', timeLeft: 252.4, ...over };
}

describe('round clock (wave-3 playtest: a red "the hotel is closing 0:00:00" after a catch with minutes left)', () => {
  it('a solo catch ends the round with time left: the clock stops at that time and says "caught", never red', () => {
    // the judges' case: state().timeLeft 287 s while the HUD read 0:00:00 in red
    const f = timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: 287.3 }), true);
    expect(f).toEqual({ label: 'caught', seconds: 287, warn: false, closing: false, stopped: true });
    expect(t(timerLabelKey(f.label))).toBe(t('ui.hud.timer.caught'));
  });

  it('escaping (round over) keeps the time and says so; co-op down says "you fell", out says "lost"', () => {
    expect(timerFace(clock({ phase: 'ended', life: 'escaped', timeLeft: 256 }), true).label).toBe('escaped');
    expect(timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: 140 }), false).label).toBe('downed');
    expect(timerFace(clock({ phase: 'ended', life: 'spectator', timeLeft: 140 }), false).label).toBe('spectator');
    // the monster player when the round ends early
    expect(timerFace(clock({ phase: 'ended', life: 'alive', timeLeft: 140 }), false).label).toBe('ended');
  });

  it("the client's reason wins (e.g. everyone down) and is drawn as given, plain", () => {
    const f = timerFace(clock({ phase: 'play', life: 'downed', timeLeft: 133.9, timerReason: 'all_down' }), false);
    expect(f).toEqual({ label: 'all_down', seconds: 133, warn: false, closing: false, stopped: true });
    // even under the last minute a stopped clock is not the warning colour
    expect(timerFace(clock({ timeLeft: 20, timerReason: 'downed' }), false).warn).toBe(false);
  });

  it('the red closing face only when the time is really up', () => {
    expect(timerFace(clock({ phase: 'closing', timeLeft: 0 }), false)).toMatchObject({ label: 'closing', closing: true, seconds: 0 });
    // a round that ended with (almost) nothing left ran out of time
    expect(timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: H.endedTimeEpsS }), true)).toMatchObject({ label: 'closing', closing: true });
    expect(timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: H.endedTimeEpsS + 1 }), true)).toMatchObject({ label: 'caught', closing: false });
  });

  it('during the round: "closes in", the warn colour only in the last timerWarnBelowS seconds', () => {
    expect(timerFace(clock({ timeLeft: 252.4 }), false)).toEqual({ label: 'closes_in', seconds: 252, warn: false, closing: false, stopped: false });
    expect(timerFace(clock({ timeLeft: H.timerWarnBelowS - 0.5 }), false).warn).toBe(true);
    // a downed co-op player whose client gives no reason still reads the running clock
    expect(timerFace(clock({ life: 'downed', timeLeft: 100 }), false).label).toBe('closes_in');
  });

  it('one survivor (solo, or a host alone: the Sim plays it as solo) is never "down" or "everyone fell": caught', () => {
    // the review's case: a host alone, the client's RoundClock says all_down (RoundStart.solo is false for a room)
    expect(timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: 328.4, timerReason: 'all_down' }), true).label).toBe('caught');
    expect(timerFace(clock({ phase: 'play', life: 'downed', timeLeft: 328.4, timerReason: 'downed' }), true).label).toBe('caught');
    // co-op keeps them; escapes and outs are not touched
    expect(timerFace(clock({ phase: 'ended', life: 'downed', timeLeft: 328.4, timerReason: 'all_down' }), false).label).toBe('all_down');
    expect(timerFace(clock({ phase: 'ended', life: 'escaped', timeLeft: 328.4, timerReason: 'escaped' }), true).label).toBe('escaped');
  });

  it('the solo catch is said once: the clock label is not the line in the middle', () => {
    const norm = (s: string) => s.replace(/[.\s]+$/, '').toLowerCase();
    expect(norm(t('ui.hud.timer.caught'))).not.toBe(norm(t('ui.hud.downed.solo')));
    expect(norm(t('ui.hud.timer.caught'))).not.toBe(norm(t('ui.hud.downed.title')));
  });

  it('every reason has its words', () => {
    for (const r of ['downed', 'caught', 'escaped', 'spectator', 'all_down', 'ended'] as const) expect(hasString(timerLabelKey(r)), r).toBe(true);
  });
});

describe('objective line comes back when the player stands still (ui.json hud.fade.stillWakeS)', () => {
  const w = H.fade.stillWakeS;
  it('numbers: back after ~4 s still; the objective fades after ~8 s without change', () => {
    expect(w).toBe(4);
    expect(H.fade.objectiveHoldS).toBe(8);
  });
  it('wakes after stillWakeS of no movement, only for a player who is up', () => {
    expect(stillWakes(100 + w, 100, 'alive')).toBe(true);
    expect(stillWakes(100 + w - 0.05, 100, 'alive')).toBe(false);
    expect(stillWakes(100 + w + 5, 100, 'downed')).toBe(false);
    expect(stillWakes(100 + w + 5, 100, 'escaped')).toBe(false);
    // no movement ever recorded (-Infinity) is still
    expect(stillWakes(3, -Infinity, 'alive')).toBe(true);
  });
  it('looking around is standing still: the body walks only with a walking key held (the review: mouse look kept it away)', () => {
    // the client's moving flag also counts mouse look; no walking key held: still
    expect(walkingNow(true, false)).toBe(false);
    expect(walkingNow(true, true)).toBe(true);
    // a walking key held against a wall / in a hide spot (the body does not move): still
    expect(walkingNow(false, true)).toBe(false);
    // no flag: the keys decide; no key tracking (a Hud outside UI): the flag decides
    expect(walkingNow(undefined, true)).toBe(true);
    expect(walkingNow(undefined, false)).toBe(false);
    expect(walkingNow(true, null)).toBe(true);
    expect(walkingNow(undefined, null)).toBe(false);
  });
  it('the walking keys are the controls that move the body', () => {
    for (const a of H.moveActions) expect(a in CONTROLS.bindings, a).toBe(true);
    expect(H.moveActions).not.toContain('scoreboard');
  });
});

const stat = (over: Partial<PlayerRoundStats> = {}): PlayerRoundStats => ({ shots: 0, downs: 0, revives: 0, timeAlive: 100, escaped: false, points: 0, itemsDelivered: 0, ...over });
const player = (id: string, role: 'survivor' | 'monster', isLocal: boolean, s: Partial<PlayerRoundStats> = {}): DebriefPlayer =>
  ({ id, name: id, outfit: 'bomber', role, isLocal, stats: stat(s) });
const progress = defaultProgress();
function debrief(over: Partial<DebriefModel>): DebriefModel {
  return {
    outcome: 'none_escaped', mode: 'coop', monsterWon: false, shotDone: false, players: [player('p1', 'survivor', true)], clips: [],
    points: { before: 0, earned: 0, after: 0 }, progress, ...over,
  };
}

describe('debrief: solo wording', () => {
  it('one survivor in co-op is solo (the Sim\'s rule); an explicit flag wins', () => {
    expect(debriefSolo(debrief({}))).toBe(true);
    expect(debriefSolo(debrief({ players: [player('p1', 'survivor', true), player('p2', 'survivor', false)] }))).toBe(false);
    expect(debriefSolo(debrief({ solo: false }))).toBe(false);
  });

  it('the judges\' case: one player escaped without the shot reads the singular outcome, not the plural', () => {
    const h = debriefHeadline(debrief({ outcome: 'escaped_no_shot', players: [player('p1', 'survivor', true, { escaped: true })] }));
    expect(h.title).toBe('outcome.escaped_no_shot.solo');
    expect(t(h.title)).toBe(t('outcome.escaped_no_shot.solo'));
    expect(t(h.title)).not.toBe(t('outcome.escaped_no_shot'));
  });

  it('co-op keeps the plural; an outcome without a solo form keeps its own', () => {
    const two = [player('p1', 'survivor', true), player('p2', 'survivor', false)];
    expect(debriefHeadline(debrief({ outcome: 'escaped_no_shot', players: two })).title).toBe('outcome.escaped_no_shot');
    expect(debriefHeadline(debrief({ outcome: 'finale_complete' })).title).toBe('outcome.finale_complete');
  });

  it('solo has no revives column; co-op does', () => {
    expect(debriefColumns(debrief({}))).not.toContain('revives');
    expect(debriefColumns(debrief({ players: [player('p1', 'survivor', true), player('p2', 'survivor', false)] }))).toContain('revives');
  });
});

describe('debrief: the Hunt monster player', () => {
  const survivors = (s: Array<Partial<PlayerRoundStats>>) => s.map((x, i) => player(`p${i + 1}`, 'survivor', false, x));
  const hunt = (monsterWon: boolean, s: Array<Partial<PlayerRoundStats>>, localIsMonster = true): DebriefModel => debrief({
    mode: 'hunt', monsterWon, outcome: monsterWon ? 'none_escaped' : 'some_escaped',
    players: [...survivors(s), player('p9', 'monster', localIsMonster, { points: 680 })],
  });

  it('is told in the second person: won and caught them all', () => {
    const m = hunt(true, [{ downs: 1 }, { downs: 2 }]);
    expect(localHunter(m)).toBe(true);
    const h = debriefHeadline(m);
    expect(h.title).toBe('debrief.hunter.won');
    expect(h.subs.map((x) => x.key)).toEqual(['debrief.hunter.won.all']);
  });

  it('won on the clock (someone never caught) says the hotel closed on them', () => {
    expect(debriefHeadline(hunt(true, [{ downs: 1 }, { downs: 0 }])).subs[0].key).toBe('debrief.hunter.won.closed');
  });

  it('lost: one, some or all got away; the line says how many it caught; never the shot line', () => {
    expect(debriefHeadline(hunt(false, [{ escaped: true }, { downs: 1 }])).title).toBe('debrief.hunter.lost.one');
    expect(debriefHeadline(hunt(false, [{ escaped: true }, { escaped: true }])).title).toBe('debrief.hunter.lost.all');
    const some = debriefHeadline(hunt(false, [{ escaped: true }, { escaped: true }, { downs: 2 }]));
    expect(some.title).toBe('debrief.hunter.lost');
    expect(some.subs).toEqual([{ key: 'debrief.hunter.caught', params: { n: 1, total: 3 } }]);
    for (const x of [hunt(false, [{ escaped: true }]), hunt(true, [{ downs: 1 }])]) {
      expect(debriefHeadline(x).subs.map((s) => s.key)).not.toContain('debrief.shot.missed');
    }
  });

  it('its table counts catches, not survivor columns; survivors keep theirs', () => {
    const m = hunt(true, [{ downs: 1 }, { downs: 2 }]);
    expect(debriefColumns(m)).toEqual(['player', 'caught', 'points']);
    expect(catchesOf(m.players)).toBe(3);
    const asSurvivor = hunt(true, [{ downs: 1 }, { downs: 2 }], false);
    asSurvivor.players[0].isLocal = true;
    expect(localHunter(asSurvivor)).toBe(false);
    expect(debriefColumns(asSurvivor)).toEqual(['player', 'shots', 'downs', 'revives', 'time', 'points']);
    expect(debriefHeadline(asSurvivor).subs[0].key).toBe('debrief.hunt.monster_won');
  });

  it('every headline key has words', () => {
    for (const k of ['debrief.hunter.won', 'debrief.hunter.won.all', 'debrief.hunter.won.closed', 'debrief.hunter.lost', 'debrief.hunter.lost.one', 'debrief.hunter.lost.all', 'debrief.hunter.caught', 'debrief.col.caught', 'debrief.monster_caught']) {
      expect(hasString(k), k).toBe(true);
    }
  });
});

describe('debrief: unlock notices after cheaper prices (DECISIONS 19)', () => {
  it('at most ui.json debrief.maxAffordable lines: the first ones, then "and n more"', () => {
    const max = UI_CFG.debrief.maxAffordable;
    expect(capNotices([1, 2], max)).toEqual({ shown: [1, 2], more: 0 });
    expect(capNotices([1, 2, 3], 3)).toEqual({ shown: [1, 2, 3], more: 0 });
    expect(capNotices([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 3)).toEqual({ shown: [1, 2], more: 9 });
  });
});

describe('first-round help data', () => {
  it('every card row names a real action with a label; keys come from the caller', () => {
    const rows = cardRows((a) => `<${a}>`);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const flat = rows.flat();
    for (const row of UI_CFG.help.card.rows) for (const a of row) {
      expect(a in CONTROLS.bindings, a).toBe(true);
      expect(cardLabelKey(a), a).not.toBeNull();
    }
    expect(flat.find((p) => p.key === '<camcorder>')?.text).toBe(t('ui.card.camcorder'));
    // no card label of its own: the settings label (one source)
    expect(flat.find((p) => p.key === '<crouch>')?.text).toBe(t('controls.crouch'));
  });

  it('every hint in ui.json has words; unknown ids none', () => {
    for (const id of Object.keys(UI_CFG.help.hints.list)) expect(hintDef(id), id).not.toBeNull();
    expect(hintDef('no_such_hint')).toBeNull();
    // a hint that names a key has the {key} slot
    for (const [id, d] of Object.entries(UI_CFG.help.hints.list as Record<string, { keyAction?: string }>)) {
      if (d.keyAction) expect(t(`ui.hint.${id}`, { key: 'X' }), id).toContain('X');
    }
  });

  it('timing: up for holdS, out over outS; a dismissal ends it early, never late', () => {
    expect(helpPhase(5, 0, 10, 1, null)).toBe('in');
    expect(helpPhase(10.5, 0, 10, 1, null)).toBe('out');
    expect(helpPhase(11.01, 0, 10, 1, null)).toBe('gone');
    expect(helpPhase(6.5, 0, 10, 1, 6)).toBe('out');
    expect(helpPhase(12, 0, 10, 1, 30)).toBe('gone');
    // a 'once' hint counts as seen only after its whole hold (one replaced sooner is shown again later)
    expect(hintRead(10 + UI_CFG.help.hints.holdS - 0.1, 10)).toBe(false);
    expect(hintRead(10 + UI_CFG.help.hints.holdS, 10)).toBe(true);
  });
});

describe('persist: what a profile has seen (progress.seen)', () => {
  it('marks once, survives a reload, junk is cleaned', () => {
    setStorage(null);
    expect(helpSeen('card')).toBe(false);
    expect(markHelpSeen('card')).toBe(true);
    expect(markHelpSeen('card')).toBe(false);
    expect(helpSeen('card')).toBe(true);
    expect(loadProgress().seen).toEqual(['card']);
    expect(sanitizeProgress({ v: 1, seen: ['hint.hide', 3, '', 'hint.hide'] } as unknown as Record<string, unknown>).seen).toEqual(['hint.hide']);
    // a record written before wave 4 has none
    expect(sanitizeProgress({ v: 1, points: 10 }).seen).toEqual([]);
  });
});

describe('solo from the lobby', () => {
  const lobby = (role: LobbyModel['role'], n: number, mode: 'coop' | 'hunt' = 'coop'): LobbyModel => ({
    role, localId: 'p1', joinLink: null, progress,
    lobby: { code: 'X', players: Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: 'a', outfit: 'bomber', gear: [], role: 'survivor' as const, ready: true, connected: true })), mode, floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1' },
  });
  it('a solo session, or a co-op room with one player, is solo; Hunt never', () => {
    expect(lobbyIsSolo(lobby('solo', 1))).toBe(true);
    expect(lobbyIsSolo(lobby('host', 1))).toBe(true);
    expect(lobbyIsSolo(lobby('host', 2))).toBe(false);
    expect(lobbyIsSolo(lobby('host', 2, 'hunt'))).toBe(false);
  });
  it('the loading step about "the others" has a solo form', () => {
    expect(hasString('ui.loading.step.players.solo')).toBe(true);
    expect(t('ui.loading.step.players.solo')).not.toBe(t('ui.loading.step.players'));
    expect(hasString('ui.hud.downed.solo')).toBe(true);
  });
});

describe('objective counts never break in the middle (hud objectiveParts)', () => {
  it('splits at the last colon when the counts are short', async () => {
    const { objectiveParts } = await import('./hud');
    const line = t('obj.exit.fuses', { found: 2, inserted: 1, required: 3 });
    const p = objectiveParts(line);
    if (line.includes(': ')) {
      expect(p.tail).not.toBeNull();
      expect(`${p.head} ${p.tail}`).toBe(line);
      expect(p.tail!.length).toBeLessThanOrEqual(UI_CFG.hud.objTailChars);
    }
    expect(objectiveParts('a: b')).toEqual({ head: 'a:', tail: 'b' });
    expect(objectiveParts('no colon here')).toEqual({ head: 'no colon here', tail: null });
    expect(objectiveParts(`a: ${'x'.repeat(UI_CFG.hud.objTailChars + 1)}`).tail).toBeNull();
  });
});
