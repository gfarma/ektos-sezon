import { describe, expect, it } from 'vitest';
import { NET } from './protocol';
import { createHostSession, joinSession, memoryAIHost, type Session } from './session';
import { fakeSimFactory } from './testing';
import { LocalTransport, type LinkConditions } from './transport';
import type { GameEvent } from '../sim/types';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('LocalTransport (BroadcastChannel, real timers)', () => {
  it('host + 3 clients under 15 ms latency, 20 ms jitter, 10 % unrel loss: rel stays lossless and ordered', async () => {
    const cond: LinkConditions = { latencyMs: 15, jitterMs: 20, loss: 0.1, seed: 7 };
    const host = await createHostSession(prof('H'), { transport: new LocalTransport(cond), simFactory: fakeSimFactory({ eventEveryS: 0.1 }), simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const id = host.netStats().roomId!;
    const clients: Session[] = [];
    for (let i = 0; i < 3; i++) clients.push(await joinSession(id, prof(`C${i}`), { transport: new LocalTransport({ ...cond, seed: 100 + i }) }));
    const events: GameEvent[][] = clients.map(() => []);
    clients.forEach((c, i) => c.on('event', (e) => events[i].push(e)));
    expect(clients.map((c) => c.localId)).toEqual(['p2', 'p3', 'p4']);
    host.hostStart();
    await sleep(4000);
    const stats = clients.map((c) => c.netStats());
    console.log(`[local] 4 s: snapshots ${stats.map((s) => s.snapshotsReceived).join('/')}, loss ${stats.map((s) => s.snapshotLoss?.toFixed(3)).join('/')}, stale ${stats.map((s) => s.staleSnapshots).join('/')}, rtt ${stats.map((s) => s.rttMs?.toFixed(1)).join('/')} ms, host sent ${host.netStats().host!.snapshotsSent}`);
    for (const s of stats) {
      expect(s.snapshotLoss).not.toBeNull();
      expect(s.snapshotLoss!).toBeGreaterThan(0.02);
      expect(s.snapshotLoss!).toBeLessThan(0.25);
      expect(s.rttMs!).toBeGreaterThanOrEqual(2 * cond.latencyMs!);
    }
    for (const ev of events) {
      const n = ev.flatMap((e) => (e.e === 'scare' ? [Number(e.params?.n)] : []));
      expect(n.length).toBeGreaterThan(30);
      expect(n).toEqual(n.map((_, i) => i + 1));
    }
    host.close();
    await sleep(300);
  });

  it(`joining a room nobody hosts → room_not_found within localJoinTimeoutS (${NET.localJoinTimeoutS} s)`, async () => {
    const t0 = performance.now();
    await expect(joinSession('ZZZ999', prof('X'), { transport: new LocalTransport() })).rejects.toMatchObject({ code: 'room_not_found' });
    const dt = performance.now() - t0;
    console.log(`[local] room_not_found after ${dt.toFixed(0)} ms`);
    expect(dt).toBeLessThan(NET.localJoinTimeoutS * 1000 + 300);
  });

  it("a host over LocalTransport shares a join link that keeps net=local (else the other tab would try PeerJS)", async () => {
    const host = await createHostSession(prof('H'), { transport: new LocalTransport(), simFactory: fakeSimFactory(), simHost: memoryAIHost(), ticker: 'interval', loadHoldMaxS: 0 });
    const link = host.joinLink()!;
    console.log(`[local] joinLink ${link}`);
    expect(link).toContain('net=local');
    expect(link.endsWith(`#join=${host.netStats().roomId}`)).toBe(true);
    host.close();
    await sleep(100);
  });

  it('closing a LocalTransport while it is still connecting rejects at once and posts nothing afterwards', async () => {
    const t = new LocalTransport();
    const t0 = performance.now();
    const p = t.connect('NOB123').then(() => 'joined', (e: { code: string }) => e.code);
    await sleep(300);
    t.close();
    expect(await p).toBe('timeout');
    expect(performance.now() - t0).toBeLessThan(NET.localJoinTimeoutS * 1000);
    await sleep(NET.localJoinTimeoutS * 1000); // no syn retry may throw on the closed channel meanwhile
  });

  it('a second host on the same id is refused (RoomTaken → a new code)', async () => {
    const a = new LocalTransport();
    await a.listen('TST111', () => {});
    await expect(new LocalTransport().listen('TST111', () => {})).rejects.toThrow(/taken/);
    a.close();
    await sleep(100);
  });
});
