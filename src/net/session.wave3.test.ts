// Wave 3 session features: events an action raises BETWEEN steps reach everyone at once (a hunter's grab that ends
// the round, the last survivor leaving), RoundResult.reelStartAt with a host clock that runs on after the end,
// LobbyState.players[i].inRound, the Hunt minimum (hunt.json minPlayers), silence tolerance of a page's own stalls and
// of a peer loading its round, and the clock sync leaving out late pongs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNING } from '../core/config';
import HUNT_JSON from '../config/hunt.json';
import type { GameEvent, LobbyState, RoundResult } from '../sim/types';
import { ClockSync } from './clock';
import { NET } from './protocol';
import { createHostSession, createSoloSession, joinSession, memoryAIHost, type Session, type SessionEvents } from './session';
import { fakeSimFactory, type FakeSimOptions } from './testing';
import { LoopbackHub, LoopbackTransport, type LinkConditions } from './transport';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });
const intent = (seq: number, x: number) => ({ seq, pos: { x, y: 0, z: 1 }, yaw: 0.5, pitch: 0, stance: 'stand' as const, gait: 'walk' as const, flashlight: true, camcorder: false, holdBreath: false });
const TICK_MS = 1000 / (TUNING.sim.hz * NET.loopTicksPerStep);
const SILENCE_MS = (TUNING.net.pingTimeoutS - NET.heartbeatCheckS) * 1000;

/** microtasks only (no timer runs): what a link with no latency delivers without any tick */
async function micro(): Promise<void> { for (let i = 0; i < 60; i++) await Promise.resolve(); }
async function flush(ms = 0): Promise<void> {
  await micro();
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  await micro();
}

/** The fake clock vitest installed (each faked global carries it): jump(ms) = the whole page sleeps ms (a long task):
 *  no timer runs meanwhile, each one due runs once at the end (fake-timers clock.jump). */
function sleepPage(ms: number): void {
  const clock = (setInterval as unknown as { clock?: { jump(ms: number): number } }).clock;
  if (!clock) throw new Error('fake clock not found');
  clock.jump(ms);
}

interface Rec { events: GameEvent[]; lobbies: LobbyState[]; closed: Array<SessionEvents['closed'] & { at: number }>; errors: Array<{ code: string; detail?: string }> }
function record(s: Session): Rec {
  const r: Rec = { events: [], lobbies: [], closed: [], errors: [] };
  s.on('event', (e) => r.events.push(e));
  s.on('lobby', (l) => r.lobbies.push(l));
  s.on('closed', (c) => r.closed.push({ ...c, at: performance.now() }));
  s.on('error', (e) => r.errors.push(e));
  return r;
}
const kinds = (r: Rec) => r.events.map((e) => e.e).filter((k) => k !== 'scare' && k !== 'noise');
const roundEnds = (r: Rec) => r.events.filter((e): e is { e: 'roundEnd'; result: RoundResult } => e.e === 'roundEnd');

// loadHoldMaxS 0: these rounds' players mostly never send a first intent, so a round would wait for them (DECISIONS 22,
// tested in session.wave4.test.ts); here it starts at once, as in wave 3.
async function room(players: number, opts: FakeSimOptions = {}, cond: LinkConditions = {}) {
  const hub = new LoopbackHub();
  const sim = fakeSimFactory(opts);
  const host = await createHostSession(prof('Host'), { transport: new LoopbackTransport(hub, cond), simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
  const id = host.netStats().roomId!;
  const clients: Session[] = [];
  for (let i = 0; i < players - 1; i++) {
    const p = joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub, cond) });
    await flush(cond.latencyMs ? 300 : 0);
    clients.push(await p);
  }
  await flush(100);
  return { hub, host, id, clients, sim };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('an action that ends the round between two steps', () => {
  it("a hunter's grab: caught, downed, phase ended and roundEnd reach every player at once, with no tick in between (planted: drained only by ticks)", async () => {
    const { host, clients, sim } = await room(4, { endOnHit: true });
    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush(1000);
    const stepsBefore = host.netStats().host!.steps;
    clients[0].sendAction({ a: 'hit', target: 'p3' });
    await micro(); // the action crosses the link, the Sim ends the round inside applyAction, the events cross back: no timer runs
    expect(host.netStats().host!.steps).toBe(stepsBefore); // no step ran: the end happened between two steps
    expect(sim.built[0].ended).toBe(true);
    for (const r of recs) {
      const k = kinds(r);
      const from = k.indexOf('caught');
      expect(k.slice(from)).toEqual(['caught', 'downed', 'phase', 'roundEnd']);
      expect(roundEnds(r)[0].result.monsterWon).toBe(true);
    }
    const hs = host.netStats().host!;
    expect(hs.eventsBetweenSteps).toBeGreaterThanOrEqual(4);
    expect(host.lobby().inRound).toBe(true); // the debrief: the round is over, not gone
    // later ticks add nothing (no second roundEnd), and the host steps no more
    await flush(2000);
    for (const r of recs) expect(roundEnds(r)).toHaveLength(1);
    expect(host.netStats().host!.steps).toBe(stepsBefore);
    host.close();
  });

  it('10 rounds ended by a grab at 10 different moments of the tick: 10/10 every player got the roundEnd', async () => {
    const { host, clients } = await room(3, { endOnHit: true });
    const recs = [host, ...clients].map(record);
    let ok = 0;
    for (let i = 0; i < 10; i++) {
      host.hostStart();
      await flush(400 + i * 3.7); // a different phase of the 30 Hz step / 60 Hz tick each time
      clients[1].sendAction({ a: 'hit', target: 'p2' });
      await micro();
      if (recs.every((r) => roundEnds(r).length === i + 1)) ok++;
      host.hostReturnToLobby();
      await flush(50);
    }
    console.log(`[wave3] grab ends the round between steps: every player got its roundEnd in ${ok}/10 rounds`);
    expect(ok).toBe(10);
    host.close();
  });

  it('the last survivor leaving ends the round: the end goes out at once (planted: playerLeft not drained)', async () => {
    const { host, clients } = await room(2, { endOnLastLeave: true });
    const rec = record(host);
    host.hostStart();
    await flush(500);
    clients[0].close(); // its 'leave' crosses at once (no latency); no timer runs below
    await micro();
    expect(kinds(rec).slice(-3)).toEqual(['spectator', 'phase', 'roundEnd']);
    host.close();
  });

  it('backstop: events the Sim raised outside any call go out on the next tick, even one that steps nothing (planted: ended/paused ticks return early)', async () => {
    const { host, clients, sim } = await room(3);
    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush(700);
    // right after a tick that stepped: the next tick (one ticker period later, < one step) steps nothing
    const s0 = host.netStats().host!.steps;
    for (let i = 0; i < 100 && host.netStats().host!.steps === s0; i++) await vi.advanceTimersByTimeAsync(1);
    const s1 = host.netStats().host!.steps;
    expect(s1).toBeGreaterThan(s0);
    sim.built[0].endNow(); // not a step, not an input: only a tick can deliver it
    await micro();
    for (const r of recs) expect(roundEnds(r)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(Math.ceil(TICK_MS));
    await micro();
    expect(host.netStats().host!.steps).toBe(s1); // that tick ran no step
    for (const r of recs) expect(roundEnds(r)).toHaveLength(1);
    host.close();
  });
});

describe('a paused round still delivers what the Sim raises', () => {
  it('solo, paused: the round ended from outside any call goes out on the next tick (planted: paused ticks return early)', async () => {
    const sim = fakeSimFactory();
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(solo);
    solo.hostStart();
    await flush(500);
    expect(solo.setPaused(true)).toBe(true);
    const steps = solo.netStats().host!.steps;
    sim.built[0].endNow();
    await flush(Math.ceil(TICK_MS) * 2);
    expect(roundEnds(rec)).toHaveLength(1);
    expect(solo.netStats().host!.steps).toBe(steps);
    solo.close();
  });
});

describe('RoundResult.reelStartAt', () => {
  it('= host clock at the end + endScreenDelayS + reelStartMarginS, one value for everyone; the host clock runs on after the end; every client clock reaches it within 10 ms of the host (latency 40 + jitter 20 ms: a one-way asymmetry of up to 20 ms, so 10 ms is the bound of any ping/pong sync)', async () => {
    const { host, clients } = await room(4, { endAfterS: 2 }, { latencyMs: 40, jitterMs: 20, seed: 9 });
    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush(2600);
    const ends = recs.map((r) => roundEnds(r)[0]?.result);
    expect(ends.every((r) => r !== undefined)).toBe(true);
    const at = ends.map((r) => r!.reelStartAt);
    expect(new Set(at).size).toBe(1);
    // the base is the host clock at the end, where it runs on from without a jump: sim time of the last step plus
    // the part of a step that had passed (< one step, or the catch-up still due)
    const steps = host.netStats().host!.steps;
    const base = at[0]! - TUNING.round.endScreenDelayS - NET.reelStartMarginS;
    expect(base).toBeGreaterThanOrEqual(steps / TUNING.sim.hz - 1e-9);
    expect(base).toBeLessThan((steps + NET.maxCatchUpSteps) / TUNING.sim.hz);
    // the host clock runs on in wall time after the end (wave 2 froze it: no client could ever reach reelStartAt)
    const h0 = host.serverTime();
    await flush(1000);
    expect(host.serverTime() - h0).toBeCloseTo(1, 2);
    // when the host's clock reaches reelStartAt, so does every client's (ping/pong sync), within jitter / 2
    const waitMs = (at[0]! - host.serverTime()) * 1000;
    expect(waitMs).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(waitMs);
    const hostT = host.serverTime();
    const errs = clients.map((c) => Math.abs(c.serverTime() - hostT) * 1000);
    console.log(`[wave3] reelStartAt ${at[0]!.toFixed(3)} s; at that moment client clocks are off the host by ${errs.map((e) => e.toFixed(2)).join(' / ')} ms`);
    for (const e of errs) expect(e).toBeLessThan(10);
    host.close();
  });

  it('solo: no network margin (the reel starts with the debrief); absent on nothing else', async () => {
    const sim = fakeSimFactory({ endAfterS: 1 });
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(solo);
    solo.hostStart();
    await flush(1500);
    const r = roundEnds(rec)[0].result;
    const base = r.reelStartAt! - TUNING.round.endScreenDelayS; // no reelStartMarginS
    const steps = solo.netStats().host!.steps;
    expect(base).toBeGreaterThanOrEqual(steps / TUNING.sim.hz - 1e-9);
    expect(base).toBeLessThan((steps + 1) / TUNING.sim.hz);
    solo.close();
  });
});

describe('LobbyState.players[i].inRound', () => {
  it('true for the players of the running round, false for a mid-round joiner, false for everyone between rounds (host and clients agree)', async () => {
    const { hub, host, id, clients } = await room(3, { endAfterS: 2 });
    const flags = (s: Session) => s.lobby().players.map((p) => `${p.id}:${p.inRound}`).join(' ');
    expect(flags(host)).toBe('p1:false p2:false p3:false');
    host.hostStart();
    await flush(300);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) });
    await flush(100);
    for (const s of [host, ...clients, late]) expect(flags(s)).toBe('p1:true p2:true p3:true p4:false');
    await flush(2500); // the debrief: still the round's players
    expect(flags(clients[0])).toBe('p1:true p2:true p3:true p4:false');
    host.hostReturnToLobby();
    await flush(100);
    for (const s of [host, ...clients, late]) expect(flags(s)).toBe('p1:false p2:false p3:false p4:false');
    host.close();
  });
});

describe('Hunt needs hunt.json minPlayers (DECISIONS 14)', () => {
  it("below the minimum hostStart refuses with error 'hunt_needs_players' and starts nothing; at the minimum it starts; a refusal leaves a debrief alone", async () => {
    expect(HUNT_JSON.minPlayers).toBe(2);
    // solo: one player
    const solo = createSoloSession(prof('Solo'), { simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const sr = record(solo);
    solo.hostSetup({ mode: 'hunt' });
    const warn = console.warn;
    console.warn = () => {};
    try {
      solo.hostStart();
      await flush(300);
      expect(sr.errors.map((e) => e.code)).toEqual(['hunt_needs_players']);
      expect(sr.events.some((e) => e.e === 'roundStart')).toBe(false);
      expect(solo.inRound()).toBe(false);
      expect(solo.netStats().host!.huntRefused).toBe(1);
      solo.hostSetup({ mode: 'coop' });
      solo.hostStart(); // co-op alone is fine
      await flush(300);
      expect(sr.events.some((e) => e.e === 'roundStart')).toBe(true);
      solo.close();
      // host + 1: starts; the round ends; the player leaves; 'again' in hunt is refused, the debrief stays
      const { host, clients } = await room(2, { endAfterS: 1 });
      const hr = record(host);
      host.hostSetup({ mode: 'hunt' });
      host.hostStart();
      await flush(1500);
      expect(hr.events.filter((e) => e.e === 'roundStart')).toHaveLength(1);
      expect(roundEnds(hr)).toHaveLength(1);
      clients[0].close();
      await flush(500);
      host.hostStart();
      await flush(300);
      expect(hr.errors.map((e) => e.code)).toEqual(['hunt_needs_players']);
      expect(hr.events.filter((e) => e.e === 'roundStart')).toHaveLength(1);
      expect(host.inRound()).toBe(true); // still the debrief of the round that was
      host.close();
    } finally { console.warn = warn; }
  });
});

describe('silence: a page stalled by a long task is not a peer gone (net.json stallCreditS)', () => {
  it('every page asleep 12 s (no timer runs): nobody is dropped, nobody told host_left, snapshots flow again (planted: no stall credit)', async () => {
    const { host, clients } = await room(4);
    const recs = clients.map(record);
    host.hostStart();
    await flush(500);
    for (const c of [host, ...clients]) c.sendIntent(intent(1, 1)); // every game has loaded the round
    await flush(1500);
    sleepPage(12_000); // > pingTimeoutS: on wake each heartbeat runs before the messages queued meanwhile
    await flush(1000);
    for (const r of recs) expect(r.closed).toEqual([]);
    expect(host.lobby().players.map((p) => `${p.id}:${p.connected}`)).toEqual(['p1:true', 'p2:true', 'p3:true', 'p4:true']);
    const hs = host.netStats().host!;
    expect(hs.stalls).toBeGreaterThanOrEqual(1);
    expect(hs.stallMsMax).toBeGreaterThanOrEqual(12_000);
    for (const c of clients) expect(c.netStats().stallMsMax).toBeGreaterThanOrEqual(12_000);
    const snaps = clients.map((c) => c.netStats().snapshotsReceived);
    await flush(1000);
    clients.forEach((c, i) => expect(c.netStats().snapshotsReceived - snaps[i]).toBeGreaterThanOrEqual(10));
    host.close();
  });

  it('after a stall, a host that is really gone is still found by the heartbeat within pingTimeoutS', async () => {
    const { hub, host, clients } = await room(3);
    const recs = clients.map(record);
    host.hostStart();
    await flush(300);
    host.sendIntent(intent(1, 1));
    for (const c of clients) c.sendIntent(intent(1, 1)); // wave 4: a page still loading its round would wait longer
    await flush(1500);
    sleepPage(10_000);
    await flush(500);
    for (const r of recs) expect(r.closed).toEqual([]);
    for (const l of hub.links) l.severed = true;
    const t0 = performance.now();
    await flush(TUNING.net.pingTimeoutS * 1000 + 300);
    for (const r of recs) {
      expect(r.closed.map((c) => c.reason)).toEqual(['host_left']);
      expect(r.closed[0].at - t0).toBeLessThanOrEqual(TUNING.net.pingTimeoutS * 1000);
    }
    host.close();
  });
});

describe('silence: a peer loading its round (net.json loadSilenceS)', () => {
  it('host side: a player with no intent yet this round survives a silence longer than pingTimeoutS, and is dropped after loadSilenceS; one that has played is dropped at pingTimeoutS', async () => {
    const { hub, host, clients } = await room(3);
    host.hostStart();
    host.sendIntent(intent(1, 1));
    await flush(300);
    clients[0].sendIntent(intent(1, 1)); // p2's game runs the round; p3's is still loading (no intent)
    await flush(100);
    // both go silent (each client's two links: host side + client side, in join order)
    for (const l of hub.links.slice(0, 4)) l.severed = true;
    const conn = () => host.lobby().players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`).join(' ');
    await flush(SILENCE_MS + 300);
    expect(conn()).toBe('p1:on p2:GONE p3:on');
    await flush(20_000 - SILENCE_MS);
    expect(conn()).toBe('p1:on p2:GONE p3:on'); // 20 s of silence while loading: still in
    await flush(NET.loadSilenceS * 1000 - 20_000);
    expect(conn()).toBe('p1:on p2:GONE p3:GONE');
    host.close();
  });

  it("client side: while the host's own game loads (pong l = 1) a silent host is tolerated up to loadSilenceS; once it has loaded, pingTimeoutS again", async () => {
    // (a) the host never sends an intent: still loading
    {
      const { hub, host, clients } = await room(2);
      const rec = record(clients[0]);
      host.hostStart();
      await flush(10);
      clients[0].sendIntent(intent(1, 1)); // wave 4: this page has loaded (only the host's game still loads)
      await flush(2490); // a few pings: every pong says l = 1
      expect(clients[0].netStats().hostLoading).toBe(true);
      for (const l of hub.links) l.severed = true;
      const t0 = performance.now();
      await flush(20_000);
      expect(rec.closed).toEqual([]);
      await flush(NET.loadSilenceS * 1000 - 20_000 + 300);
      expect(rec.closed.map((c) => c.reason)).toEqual(['host_left']);
      expect(rec.closed[0].at - t0).toBeGreaterThan(NET.loadSilenceS * 1000 - 500);
      host.close();
    }
    // (b) the host's game has loaded: the next pong says so, a silent host is found at pingTimeoutS
    {
      const { hub, host, clients } = await room(2);
      const rec = record(clients[0]);
      host.hostStart();
      await flush(300);
      host.sendIntent(intent(1, 1));
      clients[0].sendIntent(intent(1, 1)); // wave 4: this page has loaded too (while it loads it waits longer)
      await flush(2500);
      expect(clients[0].netStats().hostLoading).toBe(false);
      for (const l of hub.links) l.severed = true;
      const t0 = performance.now();
      await flush(TUNING.net.pingTimeoutS * 1000 + 300);
      expect(rec.closed.map((c) => c.reason)).toEqual(['host_left']);
      expect(rec.closed[0].at - t0).toBeLessThanOrEqual(TUNING.net.pingTimeoutS * 1000);
      host.close();
    }
  });
});

describe('clock: a host whose loop fell behind (dropped sim time) is followed within one ping', () => {
  it('every page asleep 2 s: the host drops ~1.8 s of sim time; 1.5 s later every client clock is within 5 ms of the host again', async () => {
    const { host, clients } = await room(3);
    host.hostStart();
    await flush(300);
    host.sendIntent(intent(1, 1));
    await flush(4000); // a full window of samples
    const before = clients.map((c) => Math.abs(c.serverTime() - host.serverTime()) * 1000);
    sleepPage(2000);
    await flush(1500);
    const after = clients.map((c) => Math.abs(c.serverTime() - host.serverTime()) * 1000);
    console.log(`[wave3] host clock jump: client clock error before ${before.map((e) => e.toFixed(1)).join('/')} ms, 1.5 s after the jump ${after.map((e) => e.toFixed(1)).join('/')} ms, host dropped ${host.netStats().host!.droppedSteps} steps, client jumps ${clients.map((c) => c.netStats().clockJumps).join('/')}`);
    expect(host.netStats().host!.droppedSteps).toBeGreaterThan(40);
    for (const e of after) expect(e).toBeLessThan(5);
    host.close();
  });
});

describe('ClockSync: late pongs are left out', () => {
  it('a host stalled 12 s answers 5 queued pings at once (round trips 8-12 s): the clock stays on the good samples (planted: plain median, seconds off)', () => {
    const c = new ClockSync(NET.clockSamples, NET.clockRttSlackMs);
    // host clock = local + 5000 ms exactly; 4 pongs with 2-5 ms round trips
    for (let i = 0; i < 4; i++) { const sent = 1000 * i, rtt = 2 + i; c.add(sent, sent + rtt, (sent + rtt / 2 + 5000) / 1000, 1); }
    expect(c.hostTime(10_000)! * 1000).toBeCloseTo(15_000, 6);
    // pings sent at 4000..8000 (one a second) while the host was stalled; it answers them all at 16000 (its clock right),
    // they are handled at 16001: round trips 12001..8001 ms, each offset off by half of it (4-6 s)
    for (let k = 0; k < 5; k++) c.add(4000 + k * 1000, 16_001, (16_000 + 5000) / 1000, 1);
    expect(c.samples).toBe(9); // 4 good + 5 late: a plain median would be a late one
    expect(Math.abs(c.hostTime(16_001)! * 1000 - 21_001)).toBeLessThan(3);
    // the next good pong keeps it there; the late ones never count while a good one is in the window
    c.add(17_000, 17_003, (17_001.5 + 5000) / 1000, 1);
    expect(Math.abs(c.hostTime(17_003)! * 1000 - 22_003)).toBeLessThan(3);
  });

  it('the host clock jumps back 600 ms (its loop fell behind): the next good sample restarts the window (planted: outvoted for half a window)', () => {
    const c = new ClockSync(NET.clockSamples, NET.clockRttSlackMs, NET.clockJumpMs);
    for (let i = 0; i < 8; i++) { const sent = 1000 * i; c.add(sent, sent + 2, (sent + 1 + 5000) / 1000, 1); }
    expect(c.hostTime(8000)! * 1000).toBeCloseTo(13_000, 6);
    c.add(8000, 8002, (8001 + 4400) / 1000, 1); // from now on host = local + 4400
    expect(c.hostTime(8002)! * 1000).toBeCloseTo(12_402, 6);
    expect(c.jumps).toBe(1);
    // a sample within jumpMs (jitter) does not restart anything
    c.add(9000, 9002, (9001 + 4400 + NET.clockJumpMs / 2) / 1000, 1);
    expect(c.jumps).toBe(1);
  });

  it('a new epoch with only a late sample uses it (nothing better), and drops it as soon as a good one comes', () => {
    const c = new ClockSync(NET.clockSamples, NET.clockRttSlackMs);
    // roundStart: the ping goes out, then this page builds the level for 6 s; host clock = local - 1000
    c.add(0, 6000, (2 - 1000) / 1000, 2); // answered at once (local 2 = host -998), handled at 6000: 3 s off
    expect(c.hostTime(6000)! * 1000).toBeCloseTo(-998 + 3000, 6); // the truth is 5000: used anyway, it is all there is
    c.add(7000, 7004, (7002 - 1000) / 1000, 2);
    expect(Math.abs(c.hostTime(7004)! * 1000 - 6004)).toBeLessThan(1); // a median of the two would be 1.5 s off
  });
});
