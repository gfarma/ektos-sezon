// Wave 4 client logic: the honest round clock, first-round help timing, the escape camera path.
import { describe, expect, it } from 'vitest';
import { RoundClock, type ClockInput } from './roundclock';
import { CARD_SEEN, HelpDirector, hintSeenId, type HelpInput, type HelpStore } from './help';
import { escapeDuration, escapePath, escapePose, exitWaypoints, outsideWaypoints } from './escape';
import { CLIENT } from './config';

const base: ClockInput = { phase: 'play', timeLeft: 200, life: 'alive', solo: true, ended: false, survivors: ['alive'] };

describe('round clock (timer honesty)', () => {
  it('runs with the snapshot while the player plays', () => {
    const c = new RoundClock();
    expect(c.update(base)).toEqual({ timeLeft: 200, phase: 'play', reason: null });
    expect(c.update({ ...base, timeLeft: 150 })).toEqual({ timeLeft: 150, phase: 'play', reason: null });
  });

  it('solo catch: frozen at the time really left, "caught", never the closing face (the judges\' red 0:00:00)', () => {
    const c = new RoundClock();
    c.update({ ...base, timeLeft: 287 });
    const a = c.update({ ...base, timeLeft: 286.9, life: 'downed', survivors: ['downed'] });
    expect(a).toEqual({ timeLeft: 286.9, phase: 'play', reason: 'caught' });
    // the round ends (phase 'ended'); the snapshot clock may say anything now
    const b = c.update({ ...base, phase: 'ended', ended: true, timeLeft: 0, life: 'downed', survivors: ['downed'] });
    expect(b).toEqual({ timeLeft: 286.9, phase: 'play', reason: 'caught' });
  });

  it('co-op: downed freezes and says why; revived runs again; everyone down = all_down at the end time', () => {
    const c = new RoundClock();
    const co = { ...base, solo: false, survivors: ['alive', 'alive'] as const };
    c.update({ ...co, timeLeft: 120 });
    expect(c.update({ ...co, timeLeft: 119, life: 'downed', survivors: ['downed', 'alive'] })).toMatchObject({ timeLeft: 119, reason: 'downed' });
    expect(c.update({ ...co, timeLeft: 110, life: 'downed', survivors: ['downed', 'alive'] })).toMatchObject({ timeLeft: 119, reason: 'downed' });
    expect(c.update({ ...co, timeLeft: 100, life: 'alive', survivors: ['alive', 'alive'] })).toMatchObject({ timeLeft: 100, reason: null });
    c.update({ ...co, timeLeft: 90, life: 'downed', survivors: ['downed', 'alive'] });
    const all = c.update({ ...co, timeLeft: 80, life: 'downed', survivors: ['downed', 'downed'] });
    expect(all).toMatchObject({ timeLeft: 80, reason: 'all_down', phase: 'play' });
    expect(c.update({ ...co, phase: 'ended', ended: true, timeLeft: 79, life: 'downed', survivors: ['downed', 'downed'] })).toMatchObject({ timeLeft: 80, reason: 'all_down' });
  });

  it('escaped and spectator freeze; the monster player sees all_down; a round that ran out shows the closing face', () => {
    const c = new RoundClock();
    expect(c.update({ ...base, solo: false, life: 'escaped', survivors: ['escaped', 'alive'], timeLeft: 60 })).toMatchObject({ timeLeft: 60, reason: 'escaped' });
    const s = new RoundClock();
    expect(s.update({ ...base, solo: false, life: 'spectator', survivors: ['spectator', 'alive'], timeLeft: 50 })).toMatchObject({ reason: 'spectator' });
    const h = new RoundClock();
    expect(h.update({ ...base, solo: false, life: null, survivors: ['alive', 'downed'] })).toMatchObject({ reason: null });
    expect(h.update({ ...base, solo: false, life: null, survivors: ['downed', 'downed'], timeLeft: 33 })).toMatchObject({ reason: 'all_down', timeLeft: 33 });
    // the hotel closed on them: the red face is the truth
    const t = new RoundClock();
    t.update({ ...base, phase: 'closing', timeLeft: 0 });
    expect(t.update({ ...base, phase: 'ended', ended: true, timeLeft: 0 })).toEqual({ timeLeft: 0, phase: 'closing', reason: null });
    // the closing phase, but the time had not run out: a catch, an escape, everyone down keep their reason and time
    const cc = new RoundClock();
    cc.update({ ...base, phase: 'closing', timeLeft: 12.4 });
    expect(cc.update({ ...base, phase: 'closing', timeLeft: 12, life: 'downed', survivors: ['downed'] })).toEqual({ timeLeft: 12, phase: 'play', reason: 'caught' });
    expect(cc.update({ ...base, phase: 'ended', ended: true, timeLeft: 12, life: 'downed', survivors: ['downed'] })).toEqual({ timeLeft: 12, phase: 'play', reason: 'caught' });
    const ce = new RoundClock();
    ce.update({ ...base, solo: false, phase: 'closing', timeLeft: 10.2, survivors: ['alive', 'alive'] });
    ce.update({ ...base, solo: false, phase: 'closing', timeLeft: 10, life: 'escaped', survivors: ['escaped', 'alive'] });
    expect(ce.update({ ...base, solo: false, phase: 'ended', ended: true, timeLeft: 9.5, life: 'escaped', survivors: ['escaped', 'escaped'] })).toMatchObject({ timeLeft: 10, reason: 'escaped' });
    const ca = new RoundClock();
    ca.update({ ...base, solo: false, phase: 'closing', timeLeft: 18.3, survivors: ['alive', 'alive'] });
    expect(ca.update({ ...base, solo: false, phase: 'ended', ended: true, timeLeft: 18, life: 'downed', survivors: ['downed', 'downed'] })).toMatchObject({ timeLeft: 18, reason: 'all_down' });
    // co-op: downed earlier, the others ran out of time: the hotel closed (the red face)
    const cd = new RoundClock();
    cd.update({ ...base, solo: false, timeLeft: 40, life: 'downed', survivors: ['downed', 'alive'] });
    cd.update({ ...base, solo: false, phase: 'closing', timeLeft: 5, life: 'downed', survivors: ['downed', 'alive'] });
    expect(cd.update({ ...base, solo: false, phase: 'ended', ended: true, timeLeft: 0, life: 'downed', survivors: ['downed', 'alive'] })).toEqual({ timeLeft: 0, phase: 'closing', reason: null });
    // planted: the time-out judged by the phase alone (the review's bug) calls the catch at 12 s a time-out
    const phaseOnly = (live: string, ended: boolean) => ended && live === 'closing';
    expect(phaseOnly('closing', true)).toBe(true);
    // the planted opposite: a clock that passes the phase through would say 'ended' (the old red 0:00:00)
    const plain = (i: ClockInput) => ({ timeLeft: i.timeLeft, phase: i.phase });
    expect(plain({ ...base, phase: 'ended', ended: true, timeLeft: 0, life: 'downed', survivors: ['downed'] }).phase).toBe('ended');
  });
});

function memStore(): HelpStore & { ids: Set<string> } {
  const ids = new Set<string>();
  return { ids, seen: (id) => ids.has(id), mark: (id) => { ids.add(id); } };
}
const quiet: HelpInput = { dt: 0.1, control: true, cardUp: false, dark: false, flashOn: true, canLight: true, hidden: false, shotAsked: false, chased: false, nearHide: false, batteryLow: false };

describe('first-round help (when)', () => {
  it('the card once per profile, at the first moment of control; never again', () => {
    const st = memStore();
    const h = new HelpDirector(st);
    expect(h.update({ ...quiet, control: false })).toBeNull();
    expect(h.update(quiet)).toEqual({ k: 'card' });
    expect(st.ids.has(CARD_SEEN)).toBe(true);
    for (let i = 0; i < 50; i++) expect(h.update(quiet)).toBeNull();
    const again = new HelpDirector(st);
    expect(again.update(quiet)).toBeNull();
  });

  it('dark + flashlight off for holdS -> the flashlight hint, once; not over the card, gapS apart', () => {
    const st = memStore();
    st.mark(CARD_SEEN);
    const h = new HelpDirector(st);
    const dark = { ...quiet, dark: true, flashOn: false };
    let t = 0, got: string | null = null;
    while (t < 10 && !got) { const c = h.update(dark); t += dark.dt; if (c?.k === 'hint') got = c.id; }
    expect(got).toBe('flashlight');
    expect(t).toBeGreaterThanOrEqual(CLIENT.help.holdS.flashlight - 1e-9);
    expect(st.ids.has(hintSeenId('flashlight'))).toBe(true);
    for (let i = 0; i < 200; i++) expect(h.update(dark)?.k).not.toBe('hint');
    // a dead battery (F would do nothing): never "press F", and the line is not used up
    const st3 = memStore(); st3.mark(CARD_SEEN);
    const h3 = new HelpDirector(st3);
    for (let i = 0; i < 200; i++) expect(h3.update({ ...dark, canLight: false })).toBeNull();
    expect(st3.ids.has(hintSeenId('flashlight'))).toBe(false);
    // the card being up holds the hints back
    const st2 = memStore(); st2.mark(CARD_SEEN);
    const h2 = new HelpDirector(st2);
    for (let i = 0; i < 100; i++) expect(h2.update({ ...dark, cardUp: true })).toBeNull();
  });

  it('chased near a hiding place: the hide hint at once (even over the card); the battery warns each round', () => {
    const st = memStore();
    const h = new HelpDirector(st);
    expect(h.update(quiet)).toEqual({ k: 'card' });
    let c = null;
    for (let i = 0; i < 5 && !c; i++) c = h.update({ ...quiet, cardUp: true, chased: true, nearHide: true });
    expect(c).toEqual({ k: 'hint', id: 'hide' });
    expect(h.update({ ...quiet, batteryLow: true })).toEqual({ k: 'hint', id: 'battery_low' });
    expect(h.update({ ...quiet, batteryLow: true })).toBeNull();
    const next = new HelpDirector(st);
    expect(next.update({ ...quiet, batteryLow: true })).toEqual({ k: 'hint', id: 'battery_low' });
  });
});

describe('escape camera path (DECISIONS 23)', () => {
  it('leaves through the door to outside and beyond, ends looking out and a little up, in escape.seconds', () => {
    const eye = { x: 10, y: 1.62, z: 10 };
    const door = { x: 10, y: 0, z: 8.8 };
    const outside = { x: 10, y: 0, z: 7.6 };
    const p = escapePath(eye, exitWaypoints(eye, door, outside, Math.PI / 2), Math.PI / 2, 0);
    const a = escapePose(0, p);
    expect(a.pos).toEqual(eye);
    expect(a.yaw).toBeCloseTo(Math.PI / 2, 6);
    const mid = escapePose(escapeDuration() * 0.5, p);
    expect(mid.pos.z).toBeLessThan(eye.z);
    const end = escapePose(escapeDuration(), p);
    expect(end.done).toBe(true);
    // out along -Z (the way from the door to outside): yaw 0 looks toward -Z
    expect(Math.abs(end.yaw)).toBeLessThan(1e-6);
    expect(end.pos.z).toBeCloseTo(outside.z - CLIENT.escape.extraM, 6);
    expect(end.pos.y).toBeCloseTo(eye.y + CLIENT.escape.riseM, 6);
    expect(end.pitch).toBeGreaterThan(0);
    // monotone: never back toward the hotel
    let prev = Infinity;
    for (let t = 0; t <= escapeDuration(); t += 0.05) { const z = escapePose(t, p).pos.z; expect(z).toBeLessThanOrEqual(prev + 1e-9); prev = z; }
  });

  it('with the level outside: through door, porch and the steps edge, down to the terrace, looking out', () => {
    const eye = { x: 5, y: 1.62, z: 5 };
    const o = { door: { x: 5, y: 0, z: 3.75 }, porch: { x: 5, y: 0, z: 2.5 }, out: { x: 0, y: 0, z: -1 }, edge: { x: 5, y: 0, z: 1.3 }, terraceY: -0.6 };
    const p = escapePath(eye, outsideWaypoints(eye, o), 0, 0);
    expect(p.points.length).toBe(5);
    const end = escapePose(escapeDuration() + 1, p);
    expect(end.pos.z).toBeCloseTo(o.edge.z - CLIENT.escape.extraM, 6);
    expect(end.pos.y).toBeCloseTo(o.terraceY + eye.y + CLIENT.escape.riseM, 6);
    expect(Math.abs(end.yaw)).toBeLessThan(1e-6);
    // it passes the door at eye height (never through the wall beside it)
    const atDoor = p.at[1] / p.length;
    expect(atDoor).toBeGreaterThan(0);
  });
});
