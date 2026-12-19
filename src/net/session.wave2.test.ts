// Wave 2 (M3-M6) session features: hostStart options, solo pause, LobbyState.inRound, Sim-made pings (the mimic)
// pass through untouched, RoundResult.reel to every client, 'reel_lost' when the host vanishes mid-reel, broker notices.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataConnection } from 'peerjs';
import { TUNING } from '../core/config';
import type { GameEvent, LobbyState, RoundStart, Snapshot } from '../sim/types';
import { encodeHost } from './codec';
import { PeerLink } from './peer';
import { NET, PROTOCOL_VERSION, maxRelChars } from './protocol';
import { displayRoomCode } from './roomcode';
import { RoomTakenError, createHostSession, createSoloSession, joinSession, memoryAIHost, type Session, type SessionEvents } from './session';
import { fakeSimFactory, makeTestReel, type FakeSimOptions } from './testing';
import { LoopbackHub, LoopbackTransport, type Link, type Transport } from './transport';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });
const intent = (seq: number, x: number) => ({ seq, pos: { x, y: 0, z: 1 }, yaw: 0.5, pitch: 0, stance: 'stand' as const, gait: 'walk' as const, flashlight: true, camcorder: false, holdBreath: false });

async function flush(ms = 0): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

interface Rec { events: GameEvent[]; snaps: Snapshot[]; lobbies: LobbyState[]; closed: Array<SessionEvents['closed']>; errors: string[]; notices: string[] }
function record(s: Session): Rec {
  const r: Rec = { events: [], snaps: [], lobbies: [], closed: [], errors: [], notices: [] };
  s.on('event', (e) => r.events.push(e));
  s.on('snapshot', (x) => r.snaps.push(x));
  s.on('lobby', (l) => r.lobbies.push(l));
  s.on('closed', (c) => r.closed.push(c));
  s.on('error', (e) => r.errors.push(e.code));
  s.on('notice', (n) => r.notices.push(n.code));
  return r;
}

// loadHoldMaxS 0 (here and below): these rounds' players never send a first intent, so a round would wait for them
// (DECISIONS 22, tested in session.wave4.test.ts); here it starts at once, as in wave 2.
async function room(players: number, opts: FakeSimOptions = {}, cond = {}) {
  const hub = new LoopbackHub();
  const sim = fakeSimFactory(opts);
  const host = await createHostSession(prof('Host'), { transport: new LoopbackTransport(hub, cond), simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
  const id = host.netStats().roomId!;
  const clients: Session[] = [];
  for (let i = 0; i < players - 1; i++) {
    const p = joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub, cond) });
    await flush(300); // simulated latency runs on (fake) timers: advance them while the handshake is in flight
    clients.push(await p);
  }
  await flush(100);
  return { hub, host, id, clients, sim };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('hostStart options', () => {
  it('seed and floor reach every player in roundStart; the lobby shows the floor; invalid values are ignored', async () => {
    const { host, clients } = await room(3);
    const recs = [host, ...clients].map(record);
    host.hostStart({ seed: 777, floor: 'pool' });
    await flush(200);
    for (const r of recs) {
      const rs = r.events.find((e) => e.e === 'roundStart') as { start: RoundStart };
      expect([rs.start.seed, rs.start.floor]).toEqual([777, 'pool']);
    }
    expect(host.lobby().floor).toBe('pool');
    for (const c of clients) expect(c.lobby().floor).toBe('pool');
    host.hostReturnToLobby();
    await flush(100);
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => { warned.push(m); };
    try { host.hostStart({ seed: Number.NaN, floor: 'attic' as never }); } finally { console.warn = warn; }
    await flush(200);
    const rs2 = recs[1].events.filter((e) => e.e === 'roundStart').map((e) => (e as { start: RoundStart }).start);
    expect(rs2.length).toBe(2);
    expect(rs2[1].floor).toBe('pool'); // unchanged
    expect(rs2[1].seed).not.toBe(777);
    expect(warned.length).toBe(2);
    host.close();
  });

  it('a hostStart queued before the Sim module is ready keeps its options; seeds are coerced to uint32', async () => {
    const sim = fakeSimFactory();
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(solo);
    solo.hostStart({ seed: -1, floor: 'basement' }); // synchronously after creation: queued
    await flush(100);
    const rs = rec.events.find((e) => e.e === 'roundStart') as { start: RoundStart };
    expect([rs.start.seed, rs.start.floor]).toEqual([0xffffffff, 'basement']);
    solo.close();
  });
});

describe('setPaused (solo)', () => {
  it('stops sim steps, snapshots and the host clock; resumes exactly where it stopped, no catch-up burst', async () => {
    const sim = fakeSimFactory();
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(solo);
    solo.hostStart();
    await flush(1000);
    const before = { steps: solo.netStats().host!.steps, snaps: rec.snaps.length, t: solo.serverTime(), simT: sim.built[0].time };
    expect(solo.setPaused(true)).toBe(true);
    expect(solo.paused()).toBe(true);
    const frozen = solo.serverTime();
    for (let i = 0; i < 50; i++) { solo.sendIntent(intent(i + 1, 1)); await vi.advanceTimersByTimeAsync(100); }
    await flush();
    const during = { steps: solo.netStats().host!.steps, snaps: rec.snaps.length, t: solo.serverTime(), paused: solo.netStats().host!.paused };
    console.log(`[pause] 5 s paused: steps ${before.steps} -> ${during.steps}, snapshots ${before.snaps} -> ${during.snaps}, serverTime ${frozen.toFixed(4)} -> ${during.t.toFixed(4)}`);
    expect(during.steps).toBe(before.steps);
    expect(during.snaps).toBe(before.snaps);
    expect(during.t).toBe(frozen);
    expect(during.paused).toBe(true);
    // between ticks too (planted: a clock that runs on within a tick shows +3, +6 ... ms here)
    for (let k = 0; k < 5; k++) { await vi.advanceTimersByTimeAsync(3); expect(solo.serverTime()).toBe(frozen); }
    expect(frozen - before.t).toBeGreaterThanOrEqual(0);
    expect(frozen - before.t).toBeLessThan(1 / TUNING.sim.hz);
    expect(solo.setPaused(false)).toBe(false);
    const resumed = solo.serverTime();
    expect(Math.abs(resumed - frozen)).toBeLessThan(1e-9);
    await flush(1000);
    const after = solo.netStats().host!;
    console.log(`[pause] 1 s after resume: steps ${after.steps} (+${after.steps - before.steps}), dropped ${after.droppedSteps}, maxCatchUp ${after.maxCatchUp}, snapshots ${rec.snaps.length}`);
    // 2 s of play in total, at most one step of rounding either way; the paused 5 s are not made up
    expect(Math.abs(after.steps - 2 * TUNING.sim.hz)).toBeLessThanOrEqual(1);
    expect(after.droppedSteps).toBe(0);
    expect(after.maxCatchUp).toBeLessThanOrEqual(1);
    const gaps = rec.snaps.slice(1).map((s, i) => s.time - rec.snaps[i].time);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1 / TUNING.net.snapshotHz + 1 / TUNING.sim.hz + 1e-6); // sim time has no hole
    solo.close();
  });

  it('ignored while another player is in the round; allowed once they have left; a new round clears it; clients cannot pause', async () => {
    const { host, clients } = await room(2);
    host.hostStart();
    await flush(500);
    expect(host.setPaused(true)).toBe(false);
    const s0 = host.netStats().host!.steps;
    await flush(500);
    expect(host.netStats().host!.steps).toBeGreaterThan(s0);
    const warn = console.warn;
    console.warn = () => {};
    try { expect(clients[0].setPaused(true)).toBe(false); } finally { console.warn = warn; }
    clients[0].close();
    await flush(500);
    expect(host.setPaused(true)).toBe(true);
    const s1 = host.netStats().host!.steps;
    await flush(1000);
    expect(host.netStats().host!.steps).toBe(s1);
    host.hostReturnToLobby();
    expect(host.paused()).toBe(false);
    host.close();
  });
});

describe('LobbyState.inRound', () => {
  it('false in the lobby, true from roundStart through the debrief, false back in the lobby; a mid-round joiner sees true', async () => {
    const { hub, host, id, clients } = await room(2, { endAfterS: 1 });
    expect([host.lobby().inRound, clients[0].lobby().inRound]).toEqual([false, false]);
    host.hostStart();
    await flush(300);
    expect([host.lobby().inRound, clients[0].lobby().inRound]).toEqual([true, true]);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) });
    expect(late.lobby().inRound).toBe(true);
    await flush(1500); // the round ended (debrief)
    expect(clients[0].lobby().inRound).toBe(true);
    host.hostReturnToLobby();
    await flush(100);
    expect([host.lobby().inRound, clients[0].lobby().inRound, late.lobby().inRound]).toEqual([false, false, false]);
    host.close();
  });
});

describe('pings the Sim makes up (Guest in 214 mimicking a player)', () => {
  it("arrive as ordinary 'ping' events with the real player's id, unchanged, to exactly the Sim's recipients", async () => {
    const fake1 = { atS: 1.0, from: 'p2', to: 'all' as const, kind: 'here' as const, pos: { x: 12.5, y: 0, z: -3.25 } };
    const fake2 = { atS: 1.5, from: 'p3', to: 'p4', kind: 'help' as const, pos: { x: 1, y: 0, z: 2 } };
    const { host, clients } = await room(4, { fakePings: [fake1, fake2] });
    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush(2500);
    const pings = recs.map((r) => r.events.filter((e) => e.e === 'ping'));
    console.log(`[mimic] pings per player p1..p4: ${pings.map((p) => p.map((e) => (e as { from: string }).from).join('+') || '-').join(' / ')}`);
    const want1: GameEvent = { e: 'ping', from: 'p2', kind: 'here', pos: { x: 12.5, y: 0, z: -3.25 } };
    const want2: GameEvent = { e: 'ping', from: 'p3', kind: 'help', pos: { x: 1, y: 0, z: 2 } };
    expect(pings[0]).toEqual([want1]);
    expect(pings[1]).toEqual([want1]); // p2 itself sees "its own" ping it never made
    expect(pings[2]).toEqual([want1]);
    expect(pings[3]).toEqual([want1, want2]);
    host.close();
  });
});

describe('RoundResult.reel through the session', () => {
  it('a 400 KB reel reaches 3 clients and the host whole and identical (latency 40 ms + jitter 20 ms)', async () => {
    const reel = makeTestReel({ plainChars: 400_000 });
    const plain = JSON.stringify(reel);
    const { host, clients } = await room(4, { endAfterS: 1, reel }, { latencyMs: 40, jitterMs: 20, seed: 3 });
    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush(1500);
    for (const r of recs) {
      const end = r.events.find((e) => e.e === 'roundEnd') as Extract<GameEvent, { e: 'roundEnd' }> | undefined;
      expect(end?.result.reel).toBeDefined();
      expect(JSON.stringify(end!.result.reel)).toBe(plain);
      expect(end!.result.outcome).toBe('all_escaped');
    }
    const hs = host.netStats().host!;
    console.log(`[reel] largest 'ev' message ${hs.evCharsMax} chars for a ${plain.length}-char reel; every client's copy byte-identical`);
    expect(hs.evCharsMax).toBeLessThan(plain.length / 3);
    host.close();
  });
});

// ── 'reel_lost': a hand-driven host so the order of what arrives is exact ──

async function handHost(hubRoom = 'RLL123') {
  const hub = new LoopbackHub();
  let hostLink: Link | null = null;
  await new LoopbackTransport(hub).listen(hubRoom, (link) => { hostLink = link; link.attach(() => {}, () => {}); });
  const pending = joinSession(hubRoom, prof('C'), { transport: new LoopbackTransport(hub) });
  await flush();
  const send = (m: Parameters<typeof encodeHost>[0]) => hostLink!.send(m.t === 'snap' ? 'unrel' : 'rel', encodeHost(m));
  const lobby: LobbyState = { code: '', players: [], mode: 'coop', floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1', inRound: false };
  send({ t: 'welcome', yourId: 'p2', lobby, version: PROTOCOL_VERSION, inRound: false, k: 1 });
  const c = await pending;
  const rec = record(c);
  const start: RoundStart = { seed: 1, floor: 'lobby', mode: 'coop', monster: 'clerk', roster: [], solo: false, durationSeconds: 300 };
  send({ t: 'ev', k: 2, events: [{ e: 'roundStart', start }] });
  const snap = (tick: number, phase: Snapshot['phase']): Snapshot => ({ tick, time: tick / 30, phase, timeLeft: 0, players: [], monsters: [], tension: 0 });
  await flush();
  return { c, rec, send, snap, close: () => hostLink!.close() };
}

describe("closed.code 'reel_lost'", () => {
  it("host gone after the round's 'ended' snapshot but before its roundEnd → reel_lost; after the roundEnd → host_left; mid-round → host_left", async () => {
    const a = await handHost('RLA123');
    a.send({ t: 'snap', n: 1, k: 2, snap: a.snap(10, 'play') });
    a.send({ t: 'snap', n: 2, k: 2, snap: a.snap(11, 'ended') });
    await flush();
    a.close();
    await flush(100);
    expect(a.rec.closed).toEqual([{ reason: 'host_left', code: 'reel_lost' }]);
    expect(a.rec.events[a.rec.events.length - 1]).toEqual({ e: 'hostLeft' });

    const b = await handHost('RLB123');
    b.send({ t: 'snap', n: 1, k: 2, snap: b.snap(11, 'ended') });
    b.send({ t: 'ev', k: 2, events: [{ e: 'phase', phase: 'ended' }, { e: 'roundEnd', result: { outcome: 'none_escaped', shotDone: false, stats: {}, clips: [], monsterWon: false } }] });
    await flush();
    b.close();
    await flush(100);
    expect(b.rec.closed).toEqual([{ reason: 'host_left', code: 'host_left' }]);

    const c = await handHost('RLC123');
    c.send({ t: 'snap', n: 1, k: 2, snap: c.snap(10, 'play') });
    await flush();
    c.close();
    await flush(100);
    expect(c.rec.closed).toEqual([{ reason: 'host_left', code: 'host_left' }]);
  });

  it('PeerJS: a chunked roundEnd half-way in when the connection drops → reel_lost (no ended snapshot needed)', async () => {
    // two fake PeerJS DataConnections back to back (as in peer.test.ts), plus a way to drop the connection
    const make = () => {
      const handlers: Record<string, Array<(x: unknown) => void>> = {};
      const dc = { readyState: 'connecting', send: () => {}, close: () => {}, onopen: null, onclose: null, onmessage: null };
      return {
        peer: 'remote', handlers, other: null as null | { handlers: Record<string, Array<(x: unknown) => void>> }, peerConnection: { createDataChannel: () => dc },
        on(ev: string, fn: (x: unknown) => void) { (handlers[ev] ??= []).push(fn); },
        send(d: string) { queueMicrotask(() => { for (const fn of this.other!.handlers.data ?? []) fn(d); }); },
        close() {},
        drop() { for (const fn of handlers.close ?? []) fn(undefined); },
      };
    };
    const ca = make(), cb = make();
    ca.other = cb; cb.other = ca;
    const hostLink = new PeerLink(ca as unknown as DataConnection, null, { maxChunks: 1 });
    hostLink.attach(() => {}, () => {});
    const clientLink = new PeerLink(cb as unknown as DataConnection, null);
    const transport: Transport = { kind: 'peer', listen: async () => {}, connect: async () => clientLink, close: () => {} };
    const pending = joinSession('PKS123', prof('C'), { transport });
    await flush();
    hostLink.send('rel', encodeHost({ t: 'welcome', yourId: 'p2', lobby: { code: '', players: [], mode: 'coop', floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1', inRound: false }, version: PROTOCOL_VERSION, inRound: false, k: 1 }));
    const c = await pending;
    const rec = record(c);
    hostLink.send('rel', encodeHost({ t: 'ev', k: 2, events: [{ e: 'roundStart', start: { seed: 1, floor: 'lobby', mode: 'coop', monster: 'clerk', roster: [], solo: false, durationSeconds: 300 } }] }));
    await flush();
    // the host's tab dies after the first 3 chunks of a big roundEnd went out
    const big = encodeHost({ t: 'ev', k: 2, events: [{ e: 'phase', phase: 'ended' }, { e: 'roundEnd', result: { outcome: 'all_escaped', shotDone: true, stats: {}, clips: [], monsterWon: false, reel: makeTestReel({ plainChars: 400_000 }) } }] });
    const realSend = ca.send.bind(ca);
    let n = 0;
    ca.send = (d: string) => { if (n++ < 3) realSend(d); };
    hostLink.send('rel', big);
    await flush();
    expect(clientLink.pendingRel()).toBe(1);
    cb.drop();
    await flush(100);
    expect(rec.events.some((e) => e.e === 'roundEnd')).toBe(false);
    expect(rec.closed).toEqual([{ reason: 'host_left', code: 'reel_lost' }]);
  });
});

describe('broker notices (host)', () => {
  it("losing the PeerJS broker on a running host is a 'notice' (broker_lost / broker_back), never an 'error'", async () => {
    const hub = new LoopbackHub();
    const inner = new LoopbackTransport(hub);
    const transport = Object.assign(inner, { onBroker: null as ((up: boolean) => void) | null });
    const host = await createHostSession(prof('Host'), { transport, simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(host);
    expect(typeof transport.onBroker).toBe('function');
    transport.onBroker!(false);
    transport.onBroker!(true);
    await flush();
    expect(rec.notices).toEqual(['broker_lost', 'broker_back']);
    expect(rec.errors).toEqual([]);
    expect(rec.closed).toEqual([]);
    host.close();
  });
});

describe('createHostSession({ roomCode }) (tests, scripted runs)', () => {
  const hostOpts = { simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval' as const, loadHoldMaxS: 0 };
  /** a LoopbackTransport that records every listen() and whether it was closed */
  function counting(hub: LoopbackHub, takenFirst = false) {
    const t = new LoopbackTransport(hub);
    const log = { listens: [] as string[], closed: false };
    const listen = t.listen.bind(t), close = t.close.bind(t);
    t.listen = async (id, on) => { log.listens.push(id); if (takenFirst && log.listens.length === 1) throw new RoomTakenError(id); return listen(id, on); };
    t.close = () => { log.closed = true; close(); };
    return { t, log };
  }

  it('claims exactly that code in any spelling; a taken code rejects RoomTakenError with no retry; a non-code rejects RangeError before anything opens', async () => {
    const hub = new LoopbackHub();
    const a = counting(hub);
    const host = await createHostSession(prof('Host'), { ...hostOpts, transport: a.t, roomCode: 'kmb-482' });
    expect(a.log.listens).toEqual(['KMB482']);
    expect(host.netStats().roomId).toBe('KMB482');
    expect(host.lobby().code).toBe(displayRoomCode('KMB482'));
    expect(host.joinLink()).toMatch(/#join=KMB482$/);
    const pj = joinSession(displayRoomCode('KMB482'), prof('C2'), { transport: new LoopbackTransport(hub) }); // what a player types
    await flush(100);
    expect((await pj).localId).toBe('p2');
    // the same code again (as a link): RoomTakenError after ONE listen, no random code instead, nothing left open
    const b = counting(hub);
    const err = await createHostSession(prof('H2'), { ...hostOpts, transport: b.t, roomCode: 'https://x.test/#join=KMB482' }).catch((e: unknown) => e);
    await flush(NET.byeCloseDelayS * 1000 + 50);
    console.log(`[roomCode] taken: ${(err as Error).name} '${(err as Error).message}', listens ${JSON.stringify(b.log.listens)}, transport closed ${b.log.closed}`);
    expect(err).toBeInstanceOf(RoomTakenError);
    expect(b.log.listens).toEqual(['KMB482']);
    expect(b.log.closed).toBe(true);
    // not a room code: RangeError, the transport is never asked to listen
    const c = counting(hub);
    const bad = await createHostSession(prof('H3'), { ...hostOpts, transport: c.t, roomCode: 'nope' }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(RangeError);
    expect(c.log.listens).toEqual([]);
    // control: without roomCode a taken random code is still retried with a new one
    const d = counting(hub, true);
    const h4 = await createHostSession(prof('H4'), { ...hostOpts, transport: d.t });
    expect(d.log.listens.length).toBe(2);
    expect(h4.netStats().roomId).toBe(d.log.listens[1]);
    h4.close();
    host.close();
  });
});

describe('setPaused: ignored while any remote player is connected', () => {
  it('a player waiting in the lobby (joined mid-round) blocks the pause; one who joins during a pause does not end it', async () => {
    const { hub, host, id, clients } = await room(2);
    host.hostStart();
    await flush(300);
    clients[0].close(); // the only other player leaves mid-round
    await flush(500);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) }); // waits in the lobby
    await flush(100);
    expect(late.lobby().inRound).toBe(true);
    expect(host.setPaused(true)).toBe(false);
    const s0 = host.netStats().host!.steps;
    await flush(500);
    expect(host.netStats().host!.steps).toBeGreaterThan(s0);
    late.close();
    await flush(500);
    expect(host.setPaused(true)).toBe(true); // nobody else connected now
    const s1 = host.netStats().host!.steps;
    const again = await joinSession(id, prof('Again'), { transport: new LoopbackTransport(hub) });
    await flush(1000);
    console.log(`[pause] host paused, a player joins: paused ${host.paused()}, steps ${s1} -> ${host.netStats().host!.steps}, the joiner waits (inRound ${again.lobby().inRound})`);
    expect(host.paused()).toBe(true);
    expect(host.netStats().host!.steps).toBe(s1);
    expect(host.setPaused(false)).toBe(false);
    expect(host.setPaused(true)).toBe(false); // and cannot pause again while they are here
    host.close();
  });
});

describe("an 'ev' message over the 'rel' limit (a roundEnd with a huge reel)", () => {
  it('goes out without the reel: every player still gets the roundEnd (planted: limit not checked)', async () => {
    const reel = makeTestReel({ plainChars: 400_000 }); // ~110 000 chars packed
    const saved = NET.relMaxChunks;
    const err = console.error;
    const logged: string[] = [];
    console.error = (m: string) => { logged.push(String(m)); };
    try {
      NET.relMaxChunks = 4; // limit 4 x (relChunkChars - 1) = 63 996 chars, below the packed reel
      const { host, clients } = await room(3, { endAfterS: 1, reel });
      const recs = [host, ...clients].map(record);
      host.hostStart();
      await flush(1500);
      const ends = recs.map((r) => r.events.find((e) => e.e === 'roundEnd') as Extract<GameEvent, { e: 'roundEnd' }> | undefined);
      const hs = host.netStats().host!;
      console.log(`[oversize] limit ${maxRelChars()} chars: roundEnd on ${ends.filter(Boolean).length}/3 pages, with a reel on ${ends.filter((e) => e?.result.reel).length}, oversizeEv ${hs.oversizeEv}, largest 'ev' ${hs.evCharsMax} chars, errors logged ${logged.length}`);
      for (const e of ends) { expect(e).toBeDefined(); expect(e!.result.reel).toBeUndefined(); expect(e!.result.outcome).toBe('all_escaped'); }
      expect(hs.oversizeEv).toBe(3); // one per player (host's own link included)
      expect(hs.evCharsMax).toBeLessThanOrEqual(maxRelChars());
      expect(logged.length).toBe(3);
      expect(logged[0]).toMatch(/sent without RoundResult\.reel/);
      host.close();
    } finally {
      NET.relMaxChunks = saved;
      console.error = err;
    }
  });
});

describe('host leaving on purpose: transport.farewell() before the links close', () => {
  /** a LoopbackTransport with a farewell() that logs, and logs of every link close and its own close */
  function logged(hub: LoopbackHub, log: string[], who: string) {
    const t = new LoopbackTransport(hub) as LoopbackTransport & { farewell: () => number };
    const listen = t.listen.bind(t), close = t.close.bind(t);
    t.listen = (id, on) => listen(id, (link) => { const c = link.close.bind(link); link.close = () => { log.push(`${who}:link.close`); c(); }; on(link); });
    t.close = () => { log.push(`${who}:transport.close`); close(); };
    t.farewell = () => { log.push(`${who}:farewell`); return 0; };
    return t;
  }
  const opts = { simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval' as const, loadHoldMaxS: 0 };

  it('Session.close() and the tab going away (pagehide) both tell the players first; a client never calls it (planted: no farewell)', async () => {
    for (const how of ['close', 'pagehide'] as const) {
      const hub = new LoopbackHub();
      const log: string[] = [];
      const host = await createHostSession(prof('Host'), { ...opts, transport: logged(hub, log, 'host') });
      const id = host.netStats().roomId!;
      const clients: Session[] = [];
      for (const n of ['C2', 'C3']) {
        const p = joinSession(id, prof(n), { transport: logged(hub, log, 'client') });
        await flush(100);
        clients.push(await p);
      }
      const recs = clients.map(record);
      host.hostStart();
      await flush(300);
      if (how === 'close') host.close();
      else (host as unknown as { closeNow(tabClosing: boolean): void }).closeNow(true); // what the pagehide listener calls
      const atOnce = [...log];
      await flush(NET.byeCloseDelayS * 1000 + 100);
      console.log(`[farewell] ${how}: at once [${atOnce.join(', ')}], then [${log.slice(atOnce.length).join(', ')}]; clients closed ${recs.map((r) => r.closed[0]?.code).join('/')}`);
      const hostLog = log.filter((x) => x.startsWith('host:'));
      expect(hostLog.filter((x) => x === 'host:farewell').length).toBe(1);
      expect(hostLog.filter((x) => x === 'host:transport.close').length).toBe(1);
      expect(hostLog.indexOf('host:farewell')).toBeLessThan(hostLog.indexOf('host:transport.close'));
      if (how === 'pagehide') {
        // no timer runs during unload: all of it at once, the farewell before the first link closes
        expect(atOnce.filter((x) => x.startsWith('host:'))).toEqual(hostLog);
        expect(hostLog[0]).toBe('host:farewell');
      } else {
        // graceful: bye first; the players leave on it, the host's shut() byeCloseDelayS later still says farewell first
        expect(atOnce.filter((x) => x.startsWith('host:'))).toEqual([]);
        expect(hostLog.slice(hostLog.indexOf('host:farewell') + 1)).not.toContain('host:farewell');
      }
      for (const r of recs) expect(r.closed).toEqual([{ reason: 'host_left', code: 'host_left' }]);
      expect(log.filter((x) => x === 'client:farewell')).toEqual([]);
    }
    // a client leaving never sends a farewell for the host
    const hub = new LoopbackHub();
    const log: string[] = [];
    const host = await createHostSession(prof('Host'), { ...opts, transport: new LoopbackTransport(hub) });
    const p = joinSession(host.netStats().roomId!, prof('C2'), { transport: logged(hub, log, 'client') });
    await flush(100);
    (await p).close();
    await flush(NET.byeCloseDelayS * 1000 + 100);
    expect(log).toEqual(['client:transport.close']);
    host.close();
  });
});
