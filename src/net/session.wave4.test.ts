// Wave 4 session features ("fear and fairness"):
// 1. DECISIONS 22: a new round waits at time 0 (no Sim step, the clock stands still, nobody's input changes the world)
//    until every player of the round has loaded it (its game's first intent), at most net.json loadHoldMaxS; a player
//    still loading then is left to the Sim's markLoaded (protected until its first intent). Session.roundHold().
// 2. Lobby ids are never reused within a room, and the Hunt pick goes back to 'random' when the picked player leaves.
// 3. Why a page says the host is gone: a player the host drops for silence is told so ('dropped'), never 'host_left';
//    a page tolerates a silent host up to loadSilenceS while it is itself loading the round or the round is over; every
//    'host gone' is logged with its cause and the silence measured (NetStats.gone).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNING } from '../core/config';
import type { GameEvent, LobbyState, PlayerId, RoundStart } from '../sim/types';
import { NET } from './protocol';
import { createHostSession, createSoloSession, joinSession, memoryAIHost, type Session, type SessionEvents, type SessionOptions } from './session';
import { fakeSimFactory, type FakeSimOptions } from './testing';
import { LoopbackHub, LoopbackTransport, type Link } from './transport';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });
const intent = (seq: number, x: number) => ({ seq, pos: { x, y: 0, z: 1 }, yaw: 0.5, pitch: 0, stance: 'stand' as const, gait: 'walk' as const, flashlight: true, camcorder: false, holdBreath: false });
const DT = 1 / TUNING.sim.hz;
const SILENCE_MS = (TUNING.net.pingTimeoutS - NET.heartbeatCheckS) * 1000;
const HOLD_MAX_S = (NET as { loadHoldMaxS?: number }).loadHoldMaxS ?? 30;

async function micro(): Promise<void> { for (let i = 0; i < 60; i++) await Promise.resolve(); }
async function flush(ms = 0): Promise<void> {
  await micro();
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  await micro();
}

interface Rec { events: GameEvent[]; lobbies: LobbyState[]; closed: Array<SessionEvents['closed'] & { at: number }>; errors: string[] }
function record(s: Session): Rec {
  const r: Rec = { events: [], lobbies: [], closed: [], errors: [] };
  s.on('event', (e) => r.events.push(e));
  s.on('lobby', (l) => r.lobbies.push(l));
  s.on('closed', (c) => r.closed.push({ ...c, at: performance.now() }));
  s.on('error', (e) => r.errors.push(e.code));
  return r;
}

/** Session.roundHold() (wave 4) as a short string for logs: 'run' when nothing is held */
type HoldLike = { waiting: PlayerId[]; leftS: number } | null;
const holdOf = (s: Session): HoldLike | 'n/a' => {
  const f = (s as unknown as { roundHold?: () => HoldLike }).roundHold;
  return typeof f === 'function' ? f.call(s) : 'n/a';
};
const holdStr = (s: Session) => { const h = holdOf(s); return h === 'n/a' ? 'n/a' : h ? `wait[${h.waiting.join(',')}]` : 'run'; };

async function room(players: number, opts: FakeSimOptions = {}, hostOpts: Partial<SessionOptions> = {}) {
  const hub = new LoopbackHub();
  const sim = fakeSimFactory(opts);
  const host = await createHostSession(prof('Host'), { transport: new LoopbackTransport(hub), simFactory: sim, simHost: memoryAIHost(), ticker: 'interval', ...hostOpts });
  const id = host.netStats().roomId!;
  const clients: Session[] = [];
  for (let i = 0; i < players - 1; i++) {
    const p = joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub) });
    await flush();
    clients.push(await p);
  }
  await flush(100);
  return { hub, host, id, clients, sim };
}

/** silence a client's own sends (its page is busy: nothing leaves it) while it still receives */
function muteSends(link: Link): () => void {
  const send = link.send.bind(link);
  link.send = () => {};
  return () => { link.send = send; };
}
/** the client-side link of the i-th client to join (LoopbackHub keeps [host side, client side] per connect) */
const clientLink = (hub: LoopbackHub, i: number) => hub.links[i * 2 + 1];

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

// ───────────────────────────── 1. the round waits for everyone's load ─────────────────────────────

describe('DECISIONS 22: the round clock starts when every player of the round has loaded it', () => {
  it('host loads at 2 s, p2 at 5 s, p3 at 9 s: no Sim step and a host clock of 0 until 9 s, then it runs from 0 for everyone (planted: the hold off)', async () => {
    const { host, clients, sim } = await room(3);
    const all = [host, ...clients];
    host.hostStart();
    await flush(200);
    const heldAtStart = all.map(holdStr);
    await flush(1800);
    host.sendIntent(intent(1, 1)); // t = 2 s: the host's own game has loaded
    await flush(3000);
    clients[0].sendIntent(intent(1, 1)); // t = 5 s
    await flush(3900); // t = 8.9 s
    const before = { hostT: host.serverTime(), steps: host.netStats().host!.steps, clientT: clients.map((c) => c.serverTime()), held: all.map(holdStr) };
    await flush(100);
    clients[1].sendIntent(intent(1, 1)); // t = 9 s: the last player has loaded
    await micro();
    const atLoad = { hostT: host.serverTime(), steps: host.netStats().host!.steps, held: all.map(holdStr) };
    await flush(1000);
    const after = { hostT: host.serverTime(), steps: host.netStats().host!.steps, clientT: clients.map((c) => c.serverTime()), held: all.map(holdStr) };
    const hs = host.netStats().host as unknown as Record<string, unknown>;
    console.log(`[wave4] hold: at the start ${heldAtStart.join(' ')}; at 8.9 s host clock ${before.hostT.toFixed(3)} s, steps ${before.steps}, client clocks ${before.clientT.map((t) => t.toFixed(3)).join('/')}, ${before.held.join(' ')}; when the last player loaded (9 s) host clock ${atLoad.hostT.toFixed(3)} s, steps ${atLoad.steps}, ${atLoad.held.join(' ')}; 1 s later host ${after.hostT.toFixed(3)} s, steps ${after.steps}, clients ${after.clientT.map((t) => t.toFixed(3)).join('/')}, ${after.held.join(' ')}; holdMsLast ${String(hs.holdMsLast)}`);
    expect(heldAtStart).toEqual(['wait[p1,p2,p3]', 'wait[p1,p2,p3]', 'wait[p1,p2,p3]']);
    expect(before.steps).toBe(0);
    expect(before.hostT).toBe(0);
    for (const t of before.clientT) expect(t).toBe(0);
    expect(before.held).toEqual(['wait[p3]', 'wait[p3]', 'wait[p3]']);
    expect(atLoad.hostT).toBeLessThan(DT);
    expect(atLoad.held[0]).toBe('run');
    expect(Math.abs(after.hostT - 1)).toBeLessThanOrEqual(DT + 1e-6);
    expect(Math.abs(after.steps - TUNING.sim.hz)).toBeLessThanOrEqual(1);
    for (const t of after.clientT) expect(Math.abs(t - after.hostT)).toBeLessThan(0.01);
    expect(after.held).toEqual(['run', 'run', 'run']);
    expect(hs.holdMsLast).toBeGreaterThanOrEqual(8900);
    expect(sim.built[0].loaded).toEqual(['p1', 'p2', 'p3']); // the Sim told in load order (Sim.markLoaded)
    host.close();
  });

  it('while the round waits, no action reaches the Sim and no snapshot after the first goes out; afterwards both do', async () => {
    const { host, clients, sim } = await room(2);
    const snaps = [0];
    clients[0].on('snapshot', () => snaps[0]++);
    host.hostStart();
    host.sendIntent(intent(1, 1));
    await flush(2000);
    clients[0].sendAction({ a: 'ping', kind: 'here', pos: { x: 1, y: 0, z: 1 } }); // p2 still loading: ignored
    host.sendAction({ a: 'ping', kind: 'here', pos: { x: 2, y: 0, z: 2 } }); // the host's player waits: ignored too
    await flush(1000);
    const held = { actions: sim.built[0].actionsApplied.length, snaps: snaps[0], dropped: (host.netStats().host as unknown as Record<string, number>).heldInputs };
    clients[0].sendIntent(intent(1, 1));
    await flush(10);
    clients[0].sendAction({ a: 'ping', kind: 'here', pos: { x: 1, y: 0, z: 1 } });
    await flush(1000);
    console.log(`[wave4] hold: during 3 s of waiting ${held.actions} actions applied, ${held.snaps} snapshots to p2 (heldInputs ${held.dropped}); 1 s after: ${sim.built[0].actionsApplied.length} actions, ${snaps[0]} snapshots`);
    expect(held.actions).toBe(0);
    expect(held.snaps).toBe(1); // the round's first snapshot, sent with roundStart
    expect(held.dropped).toBe(2);
    expect(sim.built[0].actionsApplied.length).toBe(1);
    expect(snaps[0]).toBeGreaterThanOrEqual(1 + TUNING.net.snapshotHz - 1);
    host.close();
  });

  it(`a player that never loads (still connected) holds the round at most loadHoldMaxS (${HOLD_MAX_S} s); it is told to the Sim when it does load, later`, async () => {
    const { host, clients, sim } = await room(3);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    host.hostStart();
    host.sendIntent(intent(1, 1));
    clients[0].sendIntent(intent(1, 1));
    await flush(HOLD_MAX_S * 1000 - 300);
    const late = { steps: host.netStats().host!.steps, t: host.serverTime(), held: holdStr(clients[1]) };
    await flush(600);
    const capped = { steps: host.netStats().host!.steps, t: host.serverTime(), held: [host, ...clients].map(holdStr), capped: (host.netStats().host as unknown as Record<string, number>).holdCapped };
    const players = host.lobby().players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`).join(' ');
    const loadedAtCap = [...sim.built[0].loaded];
    await flush(10_000);
    clients[1].sendIntent(intent(1, 1)); // p3 has loaded at last (40 s): the Sim learns it then
    await flush(100);
    const msgs = warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('[net]'));
    warn.mockRestore();
    console.log(`[wave4] hold cap: at ${HOLD_MAX_S - 0.3} s steps ${late.steps}, clock ${late.t.toFixed(3)}, p3 sees ${late.held}; at ${HOLD_MAX_S + 0.3} s steps ${capped.steps}, clock ${capped.t.toFixed(3)} s, ${capped.held.join(' ')}, holdCapped ${capped.capped}; players ${players}; loaded at the cap ${loadedAtCap.join(',')}, after p3's intent ${sim.built[0].loaded.join(',')}; log: ${msgs.join(' | ')}`);
    expect(late.steps).toBe(0);
    expect(late.held).toBe('wait[p3]');
    expect(capped.steps).toBeGreaterThan(0);
    expect(capped.t).toBeLessThan(0.3 + 2 * DT);
    expect(capped.held).toEqual(['run', 'run', 'run']);
    expect(capped.capped).toBe(1);
    expect(players).toBe('p1:on p2:on p3:on'); // p3 pings: it is loading, not gone
    expect(loadedAtCap).toEqual(['p1', 'p2']);
    expect(sim.built[0].clockStarts).toEqual([['p1', 'p2']]); // told once, at the cap, with p3 not loaded
    expect(sim.built[0].loaded).toEqual(['p1', 'p2', 'p3']);
    expect(msgs.some((m) => m.includes('p3') && m.includes('still loading'))).toBe(true);
    host.close();
  });

  it('a player who leaves while loading stops holding the round; a late joiner is never waited for', async () => {
    const { hub, host, id, clients } = await room(3);
    host.hostStart();
    host.sendIntent(intent(1, 1));
    clients[0].sendIntent(intent(1, 1));
    await flush(500);
    const late = await joinSession(id, prof('Late'), { transport: new LoopbackTransport(hub) }); // joins mid-round: waits in the lobby
    await flush(500);
    const lateHold = holdStr(late);
    const stepsBefore = host.netStats().host!.steps;
    clients[1].close(); // p3 leaves before it loaded
    await flush(500);
    console.log(`[wave4] hold: late joiner ${late.localId} sees ${lateHold}; steps before p3 left ${stepsBefore}, 0.5 s after ${host.netStats().host!.steps}; ${holdStr(host)}`);
    expect(lateHold).toBe('run');
    expect(stepsBefore).toBe(0);
    expect(host.netStats().host!.steps).toBeGreaterThanOrEqual(TUNING.sim.hz / 2 - 1);
    expect(holdStr(host)).toBe('run');
    host.close();
  });

  it('solo: the clock waits for the first intent; a pause during the wait keeps it at 0 after the load too', async () => {
    const sim = fakeSimFactory();
    const solo = createSoloSession(prof('Solo'), { simFactory: sim, simHost: memoryAIHost(), ticker: 'interval' });
    solo.hostStart();
    await flush(6000);
    const waited = { t: solo.serverTime(), steps: solo.netStats().host!.steps, held: holdStr(solo) };
    expect(solo.setPaused(true)).toBe(true); // the pause menu opens over the end of the load
    solo.sendIntent(intent(1, 1));
    await flush(3000);
    const paused = { t: solo.serverTime(), steps: solo.netStats().host!.steps, held: holdStr(solo) };
    solo.setPaused(false);
    await flush(1000);
    console.log(`[wave4] solo: after 6 s of loading clock ${waited.t.toFixed(3)} s, steps ${waited.steps}, ${waited.held}; loaded under the pause menu, 3 s later ${paused.t.toFixed(3)} s, steps ${paused.steps}, ${paused.held}; 1 s after resuming ${solo.serverTime().toFixed(3)} s`);
    expect(waited).toEqual({ t: 0, steps: 0, held: 'wait[p1]' });
    expect(paused).toEqual({ t: 0, steps: 0, held: 'run' });
    expect(Math.abs(solo.serverTime() - 1)).toBeLessThanOrEqual(DT + 1e-6);
    solo.close();
  });
});

describe('DECISIONS 22 with the real Sim (default loader, real level): one round clock', () => {
  // warm the module cache with real timers: the session's import.meta.glob loader then resolves in a few microtasks
  beforeAll(async () => { vi.useRealTimers(); await import('../sim/sim'); });

  type RealDebug = { time: number; tick: number; phase: string; timeLeft: number; loading?: { started: boolean; waiting: string[] } };
  async function realRoom() {
    const hub = new LoopbackHub();
    const host = await createHostSession(prof('H'), { transport: new LoopbackTransport(hub), simHost: memoryAIHost(), ticker: 'interval' });
    const id = host.netStats().roomId!;
    const clients: Session[] = [];
    for (let i = 0; i < 2; i++) clients.push(await joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub) }));
    await flush(100);
    host.hostStart();
    for (let i = 0; i < 50 && !host.debugSim(); i++) await flush(10);
    const dbg = () => (host.debugSim() as unknown as { debug(): RealDebug }).debug();
    return { host, clients, dbg, sim: host.debugSim() as unknown as Record<string, unknown> };
  }
  const dur = TUNING.round.durationSeconds;

  it('everyone loads (host 1 s, p2 3 s, p3 6 s): the Sim is not stepped and its round clock starts at Sim time 0 with the last load', async () => {
    const { host, clients, dbg } = await realRoom();
    await flush(1000); host.sendIntent(intent(1, 1));
    await flush(2000); clients[0].sendIntent(intent(1, 1));
    await flush(2900);
    const before = dbg();
    await flush(100); clients[1].sendIntent(intent(1, 1));
    await flush(2000);
    const after = dbg();
    console.log(`[wave4] real Sim: at 5.9 s tick ${before.tick}, phase ${before.phase}, timeLeft ${before.timeLeft}, clock started ${before.loading?.started} (waiting ${before.loading?.waiting.join(',')}); 2 s after the last load tick ${after.tick}, time ${after.time}, timeLeft ${after.timeLeft}, started ${after.loading?.started}`);
    expect(before.tick).toBe(0);
    expect(before.timeLeft).toBe(dur);
    expect(before.phase).toBe('arrival');
    expect(Math.abs(after.time - 2)).toBeLessThanOrEqual(2 / TUNING.sim.hz);
    expect(Math.abs(after.timeLeft - (dur - after.time))).toBeLessThan(1e-6); // the round clock = Sim time: it started at 0
    if (after.loading) expect(after.loading.started).toBe(true);
    host.close();
  });

  it(`a player never loads: the wait ends at loadHoldMaxS (${HOLD_MAX_S} s); the round clock starts then if the Sim has startClock, else by the Sim's own rule (measured)`, async () => {
    const { host, clients, dbg, sim } = await realRoom();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    host.sendIntent(intent(1, 1));
    await flush(100);
    clients[0].sendIntent(intent(1, 1)); // p3 never loads (still connected: its session pings)
    await flush(HOLD_MAX_S * 1000 + 1000);
    const atCap = dbg();
    let startedAtS: number | null = atCap.loading?.started ? HOLD_MAX_S : null;
    for (let s = HOLD_MAX_S + 1; s <= HOLD_MAX_S + 60 && startedAtS === null; s++) { await flush(1000); if (dbg().loading?.started) startedAtS = s; }
    const end = dbg();
    warn.mockRestore();
    const hasStart = typeof sim.startClock === 'function';
    console.log(`[wave4] real Sim, p3 never loads: 1 s after the cap Sim time ${atCap.time.toFixed(2)}, phase ${atCap.phase}, timeLeft ${atCap.timeLeft}, clock started ${atCap.loading?.started}; the round clock started ~${startedAtS} s after the round start (Sim.startClock ${hasStart ? 'present' : 'absent: the Sim waits objectives.json loadWaitMaxS more'}); then timeLeft ${end.timeLeft}, phase ${end.phase}, players ${host.lobby().players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`).join(' ')}`);
    expect(atCap.tick).toBeGreaterThan(0); // the session steps the Sim from the cap on
    expect(atCap.phase).toBe('arrival'); // the monster still dormant
    if (hasStart) expect(startedAtS).toBe(HOLD_MAX_S);
    else expect(startedAtS).not.toBeNull(); // by the Sim's own cap: at most loadWaitMaxS of Sim time later
    expect(host.lobby().players.every((p) => p.connected)).toBe(true);
    host.close();
  });
});

// ───────────────────────────── 2. lobby ids and the Hunt pick ─────────────────────────────

describe('lobby ids are never reused within a room; the Hunt pick follows its player', () => {
  it('the picked monster player leaves the lobby: the pick goes back to random for host and players; the next friend gets a new id and is not the monster (judge lobby2c)', async () => {
    const { hub, host, id, clients } = await room(3);
    const anna = clients[0];
    host.hostSetup({ mode: 'hunt', monsterPlayer: 'p3' });
    await flush(100);
    const picked = [host.lobby().monsterPlayer, anna.lobby().monsterPlayer];
    clients[1].close(); // Babis (p3) leaves
    await flush(500);
    const afterLeave = [host.lobby().monsterPlayer, anna.lobby().monsterPlayer];
    const chrysa = await joinSession(id, prof('Chrysa'), { transport: new LoopbackTransport(hub) });
    await flush(200);
    const ids = host.lobby().players.map((p) => p.id);
    const rec = record(host);
    chrysa.setReady(true); anna.setReady(true); host.setReady(true);
    host.hostStart();
    await flush(200);
    const start = (rec.events.find((e) => e.e === 'roundStart') as { start: RoundStart } | undefined)?.start;
    const monster = start?.roster.find((r) => r.role === 'monster')?.id ?? null;
    console.log(`[wave4] ids: pick ${picked.join('/')}; after p3 left host/anna see ${afterLeave.join('/')}; the new friend got ${chrysa.localId}, lobby ${ids.join(',')}; she sees the pick as ${chrysa.lobby().monsterPlayer}; the round's monster ${monster}`);
    expect(picked).toEqual(['p3', 'p3']);
    expect(afterLeave).toEqual(['random', 'random']);
    expect(chrysa.localId).toBe('p4');
    expect(ids).toEqual(['p1', 'p2', 'p4']);
    expect(chrysa.lobby().monsterPlayer).toBe('random');
    host.close();
  });

  it('ids keep counting (p5, p6 ...) while the room holds at most net.json maxPlayers; a mid-round leaver keeps its seat until the round ends', async () => {
    const { hub, host, id, clients } = await room(4);
    const join = (name: string) => joinSession(id, prof(name), { transport: new LoopbackTransport(hub) });
    await expect(join('Fifth')).rejects.toMatchObject({ code: 'room_full' });
    clients[0].close(); // p2 leaves the lobby
    await flush(300);
    const p5 = await join('E');
    await flush(100);
    host.hostStart();
    await flush(200);
    clients[1].close(); // p3 leaves mid-round: its seat stays reserved (connected false) until the round ends
    await flush(300);
    const midIds = host.lobby().players.map((p) => `${p.id}:${p.connected ? 'on' : 'off'}`).join(' ');
    const full = await join('F').then((s) => s.localId, (e: { code?: string }) => e.code ?? 'error');
    host.hostReturnToLobby();
    await flush(300);
    const p6 = await join('G');
    await flush(100);
    const finalIds = host.lobby().players.map((p) => p.id).join(' ');
    console.log(`[wave4] ids: after p2 left the 5th friend got ${p5.localId}; mid-round ${midIds}, a joiner then: ${full}; after the round the next got ${p6.localId}; lobby ${finalIds}`);
    expect(p5.localId).toBe('p5');
    expect(midIds).toBe('p1:on p3:off p4:on p5:on');
    expect(full).toBe('room_full');
    expect(p6.localId).toBe('p6');
    expect(finalIds).toBe('p1 p4 p5 p6');
    host.close();
  });

  it('hostSetup refuses a pick of a player who has left (an id given out before); random and present players are taken', async () => {
    const { host, clients } = await room(3);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clients[0].close();
    await flush(300);
    host.hostSetup({ mode: 'hunt', monsterPlayer: 'p2' }); // gone
    const gone = host.lobby().monsterPlayer;
    host.hostSetup({ monsterPlayer: 'p3' });
    const present = host.lobby().monsterPlayer;
    host.hostSetup({ monsterPlayer: 'random' });
    warn.mockRestore();
    expect(gone).toBe('random');
    expect(present).toBe('p3');
    expect(host.lobby().monsterPlayer).toBe('random');
    host.close();
  });
});

// ───────────────────────────── 3. why the host is gone ─────────────────────────────

describe("a page that says the host is gone says why (judge lobby2: 'host left' while the host was alive)", () => {
  it(`a loading player whose page sends nothing for loadSilenceS is dropped and TOLD so ('dropped'), not 'host_left' (planted: the host only closes the link)`, async () => {
    const { hub, host, clients } = await room(2);
    const rec = record(clients[0]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    host.hostStart();
    host.sendIntent(intent(1, 1));
    await flush(300);
    muteSends(clientLink(hub, 0)); // p2's page: busy building the level, nothing leaves it
    await flush(NET.loadSilenceS * 1000 + 2000);
    const msgs = warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('[net]'));
    warn.mockRestore();
    const gone = (clients[0].netStats() as unknown as { gone?: Record<string, unknown> | null }).gone ?? null;
    console.log(`[wave4] dropped: p2 closed ${JSON.stringify(rec.closed.map((c) => ({ reason: c.reason, code: c.code })))}; gone ${JSON.stringify(gone)}; host lobby ${host.lobby().players.map((p) => `${p.id}:${p.connected}`).join(' ')}; log: ${msgs.join(' | ')}`);
    expect(rec.closed.map((c) => `${c.reason}/${c.code}`)).toEqual(['kicked/dropped']);
    expect(gone?.cause).toBe('dropped');
    expect(msgs.some((m) => m.includes('p2') && /silent|silence/.test(m) && m.includes('loading'))).toBe(true);
    host.close();
  });

  it('a page still loading the round tolerates a silent host up to loadSilenceS (12 s here); once loaded, pingTimeoutS again, logged with the silence it measured', async () => {
    // (a) p2 is loading (no intent yet), the host's own game has loaded; the host page is silent for 12 s
    {
      const { hub, host, clients } = await room(2);
      const rec = record(clients[0]);
      host.hostStart();
      host.sendIntent(intent(1, 1));
      await flush(2500); // pongs say the host has loaded
      hub.links[0].severed = true; // nothing crosses between the host and p2
      await flush(12_000);
      hub.links[0].severed = false;
      await flush(3000);
      console.log(`[wave4] client loading, host silent 12 s: closed ${JSON.stringify(rec.closed.map((c) => c.reason))}`);
      expect(rec.closed).toEqual([]);
      host.close();
    }
    // (b) p2 has loaded: a silent host is gone at pingTimeoutS, logged
    {
      const { hub, host, clients } = await room(2);
      const rec = record(clients[0]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      host.hostStart();
      host.sendIntent(intent(1, 1));
      await flush(10); // p2's roundStart has arrived: its game builds the round, then sends its first intent
      clients[0].sendIntent(intent(1, 1));
      await flush(2500);
      for (const l of hub.links) l.severed = true;
      const t0 = performance.now();
      await flush(TUNING.net.pingTimeoutS * 1000 + 300);
      const msgs = warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('[net]'));
      warn.mockRestore();
      const gone = (clients[0].netStats() as unknown as { gone?: Record<string, number | string | boolean> | null }).gone ?? null;
      console.log(`[wave4] client loaded, host silent: closed ${JSON.stringify(rec.closed.map((c) => ({ reason: c.reason, ms: Math.round(c.at - t0) })))}; gone ${JSON.stringify(gone)}; log: ${msgs.join(' | ')}`);
      expect(rec.closed.map((c) => c.reason)).toEqual(['host_left']);
      expect(rec.closed[0].at - t0).toBeLessThanOrEqual(TUNING.net.pingTimeoutS * 1000);
      expect(gone?.cause).toBe('silence');
      expect(Number(gone?.silenceMs)).toBeGreaterThan(SILENCE_MS - 1);
      expect(gone?.limitMs).toBe(SILENCE_MS);
      expect(msgs.some((m) => m.includes('silence') && m.includes('ms'))).toBe(true);
      host.close();
    }
  });

  it("after the round's end (every page builds its debrief and reel) a 12 s silence costs nobody: the host keeps the player, the player keeps the host", async () => {
    const { hub, host, clients } = await room(2, { endAfterS: 2 });
    const rec = record(clients[0]);
    host.hostStart();
    host.sendIntent(intent(1, 1));
    clients[0].sendIntent(intent(1, 1));
    await flush(3000); // the round is over: roundEnd everywhere
    expect(rec.events.some((e) => e.e === 'roundEnd')).toBe(true);
    hub.links[0].severed = true;
    await flush(12_000);
    hub.links[0].severed = false;
    await flush(3000);
    const players = host.lobby().players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`).join(' ');
    console.log(`[wave4] debrief, 12 s silence: p2 closed ${JSON.stringify(rec.closed.map((c) => c.reason))}; host players ${players}`);
    expect(rec.closed).toEqual([]);
    expect(players).toBe('p1:on p2:on');
    host.close();
  });

  it("the round has ended but its roundEnd is still on its way: a silent host is found at pingTimeoutS as 'reel_lost' (the long wait is only for a page holding its result)", async () => {
    const { hub, host, clients } = await room(2, { endAfterS: 2 });
    const rec = record(clients[0]);
    host.hostStart();
    host.sendIntent(intent(1, 1));
    await flush(10);
    clients[0].sendIntent(intent(1, 1));
    // the host side of p2's link loses the batch with the roundEnd and every reliable message after it; the 'ended'
    // snapshot (unreliable) still gets through, so p2 knows the round is over and its result is due
    const hostSide = hub.links[0];
    const send = hostSide.send.bind(hostSide);
    let cut = false;
    hostSide.send = (ch, data) => { if (data.includes('roundEnd')) cut = true; if (cut && ch === 'rel') return; send(ch, data); };
    await flush(2500);
    expect(cut).toBe(true);
    for (const l of hub.links) l.severed = true; // then the host vanishes
    const t0 = performance.now();
    await flush(TUNING.net.pingTimeoutS * 1000 + 300);
    const gone = clients[0].netStats().gone;
    console.log(`[wave4] result due, host silent: closed ${JSON.stringify(rec.closed.map((c) => ({ reason: c.reason, code: c.code, ms: Math.round(c.at - t0) })))}; gone ${JSON.stringify(gone)}`);
    expect(rec.closed.map((c) => c.code)).toEqual(['reel_lost']);
    expect(rec.closed[0].at - t0).toBeLessThanOrEqual(TUNING.net.pingTimeoutS * 1000);
    expect(gone?.cause).toBe('silence');
    host.close();
  });

  it("'bye' and a closed link are logged as such (cause), with the round state", async () => {
    const { host, clients } = await room(2);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    host.hostStart();
    host.sendIntent(intent(1, 1));
    clients[0].sendIntent(intent(1, 1));
    await flush(500);
    host.close();
    await flush(1000);
    const msgs = warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('[net]'));
    warn.mockRestore();
    const gone = (clients[0].netStats() as unknown as { gone?: Record<string, unknown> | null }).gone ?? null;
    console.log(`[wave4] host closed on purpose: gone ${JSON.stringify(gone)}; log: ${msgs.join(' | ')}`);
    expect(gone?.cause).toBe('bye');
    expect(gone?.roundActive).toBe(true);
    expect(msgs.some((m) => m.includes('bye'))).toBe(true);
  });
});
