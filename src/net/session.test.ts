import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNING } from '../core/config';
import type { GameEvent, LobbyState, RoundStart, Snapshot } from '../sim/types';
import { decodeHost, encodeClient, encodeHost as encodeHostMsg } from './codec';
import { NET } from './protocol';
import { displayRoomCode } from './roomcode';
import { createHostSession, createSoloSession, joinSession, memoryAIHost, type Session, type SimFactory } from './session';
import { FakeSim, fakeSimFactory } from './testing';
import { RateDivider } from './ticker';
import { LoopbackHub, LoopbackTransport } from './transport';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });
const intent = (seq: number, x: number) => ({ seq, pos: { x, y: 0, z: 1 }, yaw: 0.5, pitch: 0, stance: 'stand' as const, gait: 'walk' as const, flashlight: true, camcorder: false, holdBreath: false });

async function flush(ms = 0): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

interface Rec { events: GameEvent[]; snaps: Snapshot[]; lobbies: LobbyState[]; closed: Array<{ reason: string; at: number }> }
function record(s: Session): Rec {
  const r: Rec = { events: [], snaps: [], lobbies: [], closed: [] };
  s.on('event', (e) => r.events.push(e));
  s.on('snapshot', (x) => r.snaps.push(x));
  s.on('lobby', (l) => r.lobbies.push(l));
  s.on('closed', (c) => r.closed.push({ reason: c.reason, at: performance.now() }));
  return r;
}

// loadHoldMaxS 0: these rounds' players never send a first intent, so a round would wait for them (DECISIONS 22,
// tested in session.wave4.test.ts); here it starts at once, as before wave 4.
async function room(players: number, sim = fakeSimFactory()) {
  const hub = new LoopbackHub();
  const host = await createHostSession(prof('Host'), { transport: new LoopbackTransport(hub), simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
  const id = host.netStats().roomId!;
  const clients: Session[] = [];
  for (let i = 0; i < players - 1; i++) clients.push(await joinSession(i === 0 ? displayRoomCode(id) : id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub) }));
  await flush();
  return { hub, host, id, clients, sim };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('session: host + 3 clients over the in-memory transport', () => {
  it('fake timers drive performance.now()', async () => {
    const t0 = performance.now();
    await vi.advanceTimersByTimeAsync(1234);
    expect(performance.now() - t0).toBe(1234);
  });

  it('join, lobby, ready, hunt start, intents → snapshots, event order, leave, end, back to lobby', async () => {
    const sim = fakeSimFactory({ endAfterS: 6 });
    const { hub, host, id, clients } = await room(4, sim);
    expect(id).toMatch(/^[A-Z]{3}[0-9]{3}$/);
    expect(host.lobby().code).toBe(displayRoomCode(id));
    expect(host.role).toBe('host');
    expect(clients.map((c) => c.localId)).toEqual(['p2', 'p3', 'p4']);
    expect(host.lobby().players.map((p) => p.name)).toEqual(['Host', 'C2', 'C3', 'C4']);
    for (const c of clients) expect(c.lobby().players.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);

    // 5th joiner
    await expect(joinSession(id, prof('Extra'), { transport: new LoopbackTransport(hub) })).rejects.toMatchObject({ code: 'room_full' });

    // ready + setup
    host.setReady(true);
    clients.forEach((c) => c.setReady(true));
    host.hostSetup({ mode: 'hunt', monsterPlayer: 'p3' });
    await flush();
    expect(host.lobby().players.every((p) => p.ready)).toBe(true);
    for (const c of clients) { expect(c.lobby().mode).toBe('hunt'); expect(c.lobby().players.every((p) => p.ready)).toBe(true); }

    const recs = [host, ...clients].map(record);
    host.hostStart();
    await flush();
    const starts = recs.map((r) => r.events[0]);
    for (const r of recs) { expect(r.events[0]?.e).toBe('roundStart'); expect(r.events[1]?.e).toBe('full'); }
    const start = (starts[0] as { e: 'roundStart'; start: RoundStart }).start;
    for (const s of starts) expect((s as { start: RoundStart }).start.seed).toBe(start.seed);
    expect(start.roster.map((p) => `${p.id}:${p.role}`)).toEqual(['p1:survivor', 'p2:survivor', 'p3:monster', 'p4:survivor']);
    expect(start.solo).toBe(false);
    for (const c of clients) expect(c.inRound()).toBe(true);

    // 3 s of play: everyone sends intents at intentHz
    const frames = 3 * TUNING.net.intentHz;
    const sessions = [host, ...clients];
    for (let f = 1; f <= frames; f++) {
      sessions.forEach((s, i) => s.sendIntent(intent(f, i * 10 + f * 0.05)));
      await vi.advanceTimersByTimeAsync(1000 / TUNING.net.intentHz);
    }
    await flush(50);
    const fake = sim.built[0];
    expect([...fake.intentsApplied.entries()].sort()).toEqual([['p1', frames], ['p2', frames], ['p3', frames], ['p4', frames]]);
    for (const r of recs) {
      // 3 s at snapshotHz plus the one sent at start
      expect(r.snaps.length).toBeGreaterThanOrEqual(3 * TUNING.net.snapshotHz);
      expect(r.snaps.length).toBeLessThanOrEqual(3 * TUNING.net.snapshotHz + 2);
      const ticks = r.snaps.map((s) => s.tick);
      expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
      const last = r.snaps[r.snaps.length - 1];
      expect(last.players.find((p) => p.id === 'p2')!.pos.x).toBeCloseTo(10 + frames * 0.05, 1);
    }
    console.log(`[session] 3 s: snapshots per client ${recs.map((r) => r.snaps.length).join('/')}, host steps ${host.netStats().host!.steps}`);

    // events: same order for everyone, numbered scares without gaps, noise only to the hunter (p3)
    for (const r of recs) {
      const n = r.events.flatMap((e) => (e.e === 'scare' ? [Number(e.params?.n)] : []));
      expect(n.length).toBeGreaterThanOrEqual(2);
      expect(n).toEqual(n.map((_, i) => i + 1));
    }
    expect(recs.map((r) => r.events.some((e) => e.e === 'noise'))).toEqual([false, false, true, false]);

    // a reliable action reaches the Sim and its event reaches everyone
    clients[0].sendAction({ a: 'ping', kind: 'here', pos: { x: 1, y: 0, z: 1 } });
    await flush(100);
    for (const r of recs) expect(r.events.some((e) => e.e === 'ping' && e.from === 'p2')).toBe(true);

    // clocks agree
    const hs = host.serverTime();
    for (const c of clients) expect(Math.abs(c.serverTime() - hs)).toBeLessThan(0.05);
    for (const c of clients) expect(c.netStats().rttMs).not.toBeNull();

    // a client leaves mid-round → Sim.playerLeft, slot stays reserved and shows disconnected
    clients[2].close();
    await flush(300);
    expect(fake.left).toEqual(['p4']);
    expect(host.lobby().players.find((p) => p.id === 'p4')?.connected).toBe(false);
    expect(recs[1].events.some((e) => e.e === 'spectator' && e.id === 'p4')).toBe(true);
    await expect(joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) })).rejects.toMatchObject({ code: 'room_full' });

    // the round ends (FakeSim endAfterS) → roundEnd everywhere, the loop stops stepping
    await flush(3500);
    for (const r of recs.slice(0, 3)) expect(r.events.some((e) => e.e === 'roundEnd')).toBe(true);
    const steps = host.netStats().host!.steps;
    expect(steps).toBe(6 * TUNING.sim.hz);
    await flush(1000);
    expect(host.netStats().host!.steps).toBe(steps);

    // back to lobby: phase 'lobby' event, ready flags reset, the leaver's slot freed
    host.hostReturnToLobby();
    await flush();
    for (const r of recs.slice(0, 3)) expect(r.events[r.events.length - 1]).toEqual({ e: 'phase', phase: 'lobby' });
    expect(host.lobby().players.map((p) => `${p.id}:${p.ready}`)).toEqual(['p1:false', 'p2:false', 'p3:false']);
    expect(clients[0].inRound()).toBe(false);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) });
    expect(late.localId).toBe('p5'); // wave 4: ids are never handed out twice in a room (p4 left)
    host.close();
  });

  it('a player who joins mid-round waits in the lobby and plays the next round', async () => {
    const { hub, host, id, clients } = await room(2);
    host.hostStart();
    await flush(500);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) });
    const rec = record(late);
    expect(late.localId).toBe('p3');
    expect(late.inRound()).toBe(true);
    await flush(2000);
    expect(rec.snaps.length).toBe(0);
    expect(rec.events.length).toBe(0);
    expect(host.lobby().players.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    host.hostReturnToLobby();
    await flush();
    expect(rec.events).toEqual([{ e: 'phase', phase: 'lobby' }]);
    host.hostStart();
    await flush(500);
    const rs = rec.events.find((e) => e.e === 'roundStart') as { start: RoundStart } | undefined;
    expect(rs?.start.roster.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(rec.snaps.length).toBeGreaterThan(0);
    expect(clients[0].inRound()).toBe(true);
    host.close();
  });

  it('host closes → every client gets closed{host_left} (bye) almost at once', async () => {
    const { host, clients } = await room(4);
    const recs = clients.map(record);
    const t0 = performance.now();
    host.close();
    await flush(100);
    for (const r of recs) {
      expect(r.closed.map((c) => c.reason)).toEqual(['host_left']);
      expect(r.events[r.events.length - 1]).toEqual({ e: 'hostLeft' });
      expect(r.closed[0].at - t0).toBeLessThanOrEqual(1);
    }
  });

  it('host vanishes without a word → heartbeat closes every client within pingTimeoutS, not before', async () => {
    const { hub, host, clients } = await room(4);
    host.hostStart();
    await flush(100);
    host.sendIntent(intent(1, 2)); // the host's own game has loaded the round (wave 3: until then the host may be silent longer)
    for (const c of clients) c.sendIntent(intent(1, 3)); // and so have the players' (wave 4: a page loading its round, too)
    const recs = clients.map(record);
    // 20 s of normal play first: heartbeats must keep everyone connected (a timeout that always fires is caught here)
    await flush(20000);
    for (const r of recs) expect(r.closed).toEqual([]);
    // the host tab freezes / loses its network: nothing in or out, no close event
    for (const l of hub.links) l.severed = true;
    const t0 = performance.now();
    await flush((TUNING.net.pingTimeoutS - 1) * 1000);
    for (const r of recs) expect(r.closed).toEqual([]);
    await flush(2000);
    const dts = recs.map((r) => (r.closed[0]?.at ?? Infinity) - t0);
    console.log(`[session] host silent → clients closed after ${dts.map((d) => d.toFixed(0)).join('/')} ms (pingTimeoutS ${TUNING.net.pingTimeoutS})`);
    for (const r of recs) expect(r.closed.map((c) => c.reason)).toEqual(['host_left']);
    for (const d of dts) expect(d).toBeLessThanOrEqual(TUNING.net.pingTimeoutS * 1000);
    host.close();
  });

  it('host drops a client that went silent (lobby: the slot is freed)', async () => {
    const { hub, host } = await room(3);
    const before = host.lobby().players.map((p) => p.id);
    // sever only the links of the last client (the two newest links in the hub)
    hub.links.slice(-2).forEach((l) => { l.severed = true; });
    await flush(TUNING.net.pingTimeoutS * 1000 + 300);
    expect(before).toEqual(['p1', 'p2', 'p3']);
    expect(host.lobby().players.map((p) => p.id)).toEqual(['p1', 'p2']);
    host.close();
  });

  it('version mismatch is refused with reject{version_mismatch}', async () => {
    const hub = new LoopbackHub();
    const host = await createHostSession(prof('Host'), { transport: new LoopbackTransport(hub), simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const link = await new LoopbackTransport(hub).connect(host.netStats().roomId!);
    const got: string[] = [];
    link.attach((_c, d) => { const m = decodeHost(d); if (m?.t === 'reject') got.push(m.code); }, () => got.push('closed'));
    link.send('rel', encodeClient({ t: 'hello', version: '0.0.0-old', profile: prof('Old') }));
    await flush(2000);
    expect(got).toEqual(['version_mismatch', 'closed']);
    expect(host.lobby().players.length).toBe(1);
    host.close();
  });

  it("a new round's snapshot that overtakes its roundStart ('unrel' vs 'rel') is held back; stale ticks dropped", async () => {
    // a hand-driven host that sends what a real host could deliver out of order
    const hub = new LoopbackHub();
    const sent: Array<(m: Parameters<typeof encodeHostMsg>[0]) => void> = [];
    await new LoopbackTransport(hub).listen('ABC123', (link) => {
      sent.push((m) => link.send(m.t === 'snap' ? 'unrel' : 'rel', encodeHostMsg(m)));
      link.attach(() => {}, () => {});
    });
    const pending = joinSession('ABC123', prof('C'), { transport: new LoopbackTransport(hub) });
    await flush();
    const lobby: LobbyState = { code: '', players: [], mode: 'coop', floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1' };
    sent[0]({ t: 'welcome', yourId: 'p2', lobby, version: (await import('./protocol')).PROTOCOL_VERSION, inRound: false, k: 1 });
    const c = await pending;
    const rec = record(c);
    const snap = (tick: number): Snapshot => ({ tick, time: tick / 30, phase: 'play', timeLeft: 300, players: [], monsters: [], tension: 0 });
    sent[0]({ t: 'snap', n: 1, k: 2, snap: snap(1) }); // round 2's first snapshot arrives before its roundStart
    await flush();
    expect(rec.snaps.length).toBe(0);
    sent[0]({ t: 'ev', k: 2, events: [{ e: 'phase', phase: 'arrival' }] });
    sent[0]({ t: 'snap', n: 2, k: 2, snap: snap(2) });
    sent[0]({ t: 'snap', n: 4, k: 2, snap: snap(4) });
    sent[0]({ t: 'snap', n: 3, k: 2, snap: snap(3) }); // late: older tick than the newest seen
    await flush();
    expect(rec.snaps.map((s) => s.tick)).toEqual([2, 4]);
    expect(c.netStats().staleSnapshots).toBe(2);
    c.close();
  });

  it('a host that never answers hello → joinSession rejects with timeout after helloTimeoutS', async () => {
    const hub = new LoopbackHub();
    await new LoopbackTransport(hub).listen('SLT123', (link) => link.attach(() => {}, () => {}));
    const t0 = performance.now();
    let code = '';
    const p = joinSession('SLT123', prof('C'), { transport: new LoopbackTransport(hub) }).catch((e: { code: string }) => { code = e.code; });
    await flush((NET.helloTimeoutS - 0.5) * 1000);
    expect(code).toBe('');
    await flush(1000);
    await p;
    expect(code).toBe('timeout');
    expect(performance.now() - t0).toBeLessThanOrEqual((NET.helloTimeoutS + 0.6) * 1000);
  });

  it('solo: same host code, no transport; snapshots at snapshotHz, intents applied, exact server time', async () => {
    const sim = fakeSimFactory();
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const rec = record(solo);
    expect(solo.role).toBe('solo');
    expect(solo.localId).toBe('p1');
    expect(solo.joinLink()).toBeNull();
    solo.hostStart();
    await flush();
    expect(rec.events.slice(0, 2).map((e) => e.e)).toEqual(['roundStart', 'full']);
    expect((rec.events[0] as { start: RoundStart }).start.solo).toBe(true);
    for (let f = 1; f <= 60; f++) { solo.sendIntent(intent(f, f * 0.1)); await vi.advanceTimersByTimeAsync(1000 / 30); }
    await flush();
    expect(sim.built[0].intentsApplied.get('p1')).toBe(60);
    expect(rec.snaps.length).toBeGreaterThanOrEqual(2 * TUNING.net.snapshotHz);
    expect(rec.snaps.length).toBeLessThanOrEqual(2 * TUNING.net.snapshotHz + 2);
    expect(solo.debugSim()).toBe(sim.built[0]);
    expect(Math.abs(solo.serverTime() - sim.built[0].time)).toBeLessThanOrEqual(1 / TUNING.sim.hz);
    solo.close();
  });
});

describe('session: failure isolation, host lobby, abort', () => {
  it('a game handler that throws loses nothing: the rest of the batch and the other handlers still run', async () => {
    const { host, clients } = await room(2, fakeSimFactory({ eventEveryS: 0.1 }));
    const c = clients[0];
    const seen: string[] = [];
    const err = console.error;
    const logged: unknown[] = [];
    console.error = (...a: unknown[]) => { logged.push(a[0]); };
    try {
      c.on('event', (e) => { if (e.e === 'full') throw new Error('game bug on full'); });
      c.on('event', (e) => seen.push(e.e));
      host.hostStart();
      await flush(1000);
    } finally { console.error = err; }
    // roundStart, full, phase:arrival travel in ONE batch; the throw on 'full' must not swallow phase:arrival
    expect(seen.slice(0, 3)).toEqual(['roundStart', 'full', 'phase']);
    expect(seen.filter((e) => e === 'scare').length).toBeGreaterThanOrEqual(9);
    expect(c.netStats().handlerErrors).toBe(1);
    expect(logged.length).toBe(1);
    host.close();
  });

  it('a Sim that throws in step aborts the round to the lobby (host: error sim_failed); the loop does not freeze or rethrow', async () => {
    const failAt = 45; // 1.5 s
    const sim: SimFactory & { built: FakeSim[] } = Object.assign((o: Parameters<SimFactory>[0]) => {
      const f = new FakeSim(o, { eventEveryS: 0.5 });
      const step = f.step.bind(f);
      f.step = (dt: number) => { if (f.tick + 1 === failAt) throw new Error('sim bug'); step(dt); };
      sim.built.push(f);
      return f;
    }, { built: [] as FakeSim[] });
    const { host, clients } = await room(3, sim);
    const recs = [host, ...clients].map(record);
    const errors: string[] = [];
    host.on('error', (e) => errors.push(`${e.code}:${e.detail ?? ''}`));
    const err = console.error;
    let logged = 0;
    console.error = () => { logged++; };
    try {
      host.hostStart();
      await flush(3000);
    } finally { console.error = err; }
    const steps = host.netStats().host!.steps;
    expect(steps).toBe(failAt - 1);
    expect(host.netStats().host!.simErrors).toBe(1);
    expect(logged).toBe(1);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/^sim_failed:/);
    for (const r of recs) {
      expect(r.events[r.events.length - 1]).toEqual({ e: 'phase', phase: 'lobby' });
      // the scares of the steps that completed (0.5, 1.0 s) still arrived, before phase:lobby
      expect(r.events.filter((e) => e.e === 'scare').length).toBe(2);
    }
    for (const s of [host, ...clients]) expect(s.inRound()).toBe(false);
    await flush(2000);
    expect(host.netStats().host!.steps).toBe(steps); // nothing keeps stepping a broken Sim
    // a new round can start afterwards
    host.hostStart();
    await flush(500);
    expect(recs[1].events.some((e, i) => e.e === 'roundStart' && i > 0)).toBe(true);
    host.close();
  });

  it('a Sim factory that throws: hostStart does not throw, host gets sim_failed, nobody leaves the lobby', async () => {
    const { host, clients } = await room(2, Object.assign(() => { throw new Error('level generator bug'); }, { built: [] }) as unknown as SimFactory & { built: FakeSim[] });
    const rec = record(clients[0]);
    const errors: string[] = [];
    host.on('error', (e) => errors.push(e.code));
    const err = console.error;
    console.error = () => {};
    try {
      expect(() => host.hostStart()).not.toThrow();
      await flush(500);
    } finally { console.error = err; }
    expect(errors).toEqual(['sim_failed']);
    expect(rec.events).toEqual([]);
    expect(clients[0].inRound()).toBe(false);
    host.close();
  });

  it('host: lobby() is current as soon as setReady / setProfile / hostSetup return', async () => {
    const { host, clients } = await room(2);
    host.setReady(true);
    expect(host.lobby().players[0].ready).toBe(true);
    host.setProfile({ name: 'Renamed', outfit: 'coat', gear: [] });
    expect(host.lobby().players[0].name).toBe('Renamed');
    host.hostSetup({ mode: 'hunt', floor: 'pool' });
    expect([host.lobby().mode, host.lobby().floor]).toEqual(['hunt', 'pool']);
    const lob: LobbyState[] = [];
    host.on('lobby', (l) => lob.push(l));
    await flush();
    expect(lob.length).toBeGreaterThanOrEqual(1); // the 'lobby' event still comes (through the host's own link)
    expect(clients[0].lobby().players[0]).toMatchObject({ name: 'Renamed', ready: true });
    host.close();
  });

  it('joinSession with an AbortSignal: abort while waiting for welcome rejects at once with the abort reason, nothing stays open', async () => {
    const hub = new LoopbackHub();
    const links: Array<{ closed: boolean }> = [];
    await new LoopbackTransport(hub).listen('SLW123', (link) => { const st = { closed: false }; links.push(st); link.attach(() => {}, () => { st.closed = true; }); });
    const ac = new AbortController();
    let out = '';
    const t0 = performance.now();
    const p = joinSession('SLW123', prof('C'), { transport: new LoopbackTransport(hub), signal: ac.signal }).then(() => { out = 'joined'; }, (e: Error) => { out = `${e.name}@${(performance.now() - t0).toFixed(0)}`; });
    await flush(1000);
    expect(out).toBe('');
    ac.abort();
    await flush();
    await p;
    expect(out).toBe('AbortError@1000');
    await flush(100);
    expect(links.map((l) => l.closed)).toEqual([true]); // the host saw the link go
    await flush(NET.helloTimeoutS * 1000); // the hello timeout must not fire anything later
    expect(out).toBe('AbortError@1000');
    // already aborted: rejects before connecting
    await expect(joinSession('SLW123', prof('C'), { transport: new LoopbackTransport(hub), signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(links.length).toBe(1);
  });

  it(`snapshot rate is exact for any snapshotHz (RateDivider): never silently rounded`, () => {
    const count = (hz: number, snapHz: number, steps: number) => { const d = new RateDivider(snapHz / hz); let n = 0; for (let i = 0; i < steps; i++) if (d.step()) n++; return n; };
    expect(count(30, 15, 600)).toBe(300);
    expect(count(30, 20, 600)).toBe(400); // Math.round(30/20) = 2 steps would give 300 (15 Hz)
    expect(count(30, 30, 600)).toBe(600);
    expect(count(30, 7, 3000)).toBe(700);
    expect(count(30, 60, 600)).toBe(600); // capped at one per step
    // spacing for 20 at 30 Hz: 1 or 2 steps, never more
    const d = new RateDivider(20 / 30);
    const gaps: number[] = [];
    let last = 0;
    for (let i = 1; i <= 60; i++) if (d.step()) { gaps.push(i - last); last = i; }
    expect(new Set(gaps)).toEqual(new Set([1, 2]));
  });
});
