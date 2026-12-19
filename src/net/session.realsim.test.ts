// The session against the REAL simulation. (1) SimCore on the sim workstream's fixture level with open-world
// collision/nav stubs; (2) the session's DEFAULT path: no simFactory, so it lazily loads src/sim/sim.ts, whose Sim
// builds the real level (generator + collision + navgrid) from the round seed. Checks that real snapshots and events
// survive the codec and the routing; it does not judge the Sim's rules.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNING } from '../core/config';
import type { Rng } from '../core/rng';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type { LevelLayout } from '../level/layout';
import { SimCore } from '../sim/simcore';
import { makeFixtureLayout } from '../sim/testing/fixture';
import type { GameEvent, RoundStart, Snapshot, Vec3 } from '../sim/types';
import { decodeHost, encodeHost, wireBytes } from './codec';
import { NET } from './protocol';
import { createHostSession, joinSession, memoryAIHost, type Session, type SimFactory } from './session';
import { LoopbackHub, LoopbackTransport } from './transport';

const prof = (name: string) => ({ name, outfit: 'default', gear: [] as string[] });

function openCollision(): ICollisionWorld {
  return {
    moveCapsule: (pos, d) => ({ pos: { x: pos.x + d.x, y: pos.y + d.y, z: pos.z + d.z }, grounded: true, blocked: false }),
    overlapsCapsule: () => false, lineOfSight: () => true, raycast: () => null, occluders: () => 0, setDoorOpen: () => {},
  };
}
function openNav(layout: LevelLayout): INavGrid {
  const C = 2.5;
  const cellAt = (p: Vec3) => {
    const cx = Math.floor(p.x / C), cz = Math.floor(p.z / C);
    return cx >= 0 && cz >= 0 && cx < layout.w && cz < layout.h ? layout.cells[cz * layout.w + cx] : null;
  };
  const centres = layout.cells.filter((c) => c.zone !== 'void').map((c) => ({ x: (c.cx + 0.5) * C, y: 0, z: (c.cz + 0.5) * C }));
  return {
    res: 0.5,
    findPath: (a, b) => [a, b],
    pathDistance: (a, b) => Math.hypot(a.x - b.x, a.z - b.z),
    nearestWalkable: (p) => p,
    isWalkable: (p) => (cellAt(p)?.zone ?? 'void') !== 'void',
    randomPoint: (rng: Rng, filter) => {
      for (let i = 0; i < 200; i++) {
        const p = rng.pick(centres);
        const c = cellAt(p)!;
        if (!filter || filter(p, c.zone, c.room)) return p;
      }
      return centres[0];
    },
    zoneAt: (p) => { const c = cellAt(p); return c && c.zone !== 'void' ? { zone: c.zone, room: c.room } : null; },
    setDoorState: () => {},
  };
}
const realSim: SimFactory = (o) => {
  const layout = makeFixtureLayout({ seed: o.start.seed });
  return new SimCore({ ...o, level: { layout, collision: openCollision(), nav: openNav(layout) } });
};

async function flush(ms = 0): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('session with the real SimCore (fixture level)', () => {
  it('host + 3 clients, hunt: real snapshots/events decode, route and stay in sync', async () => {
    const hub = new LoopbackHub();
    const host = await createHostSession(prof('H'), { transport: new LoopbackTransport(hub), simFactory: realSim, simHost: memoryAIHost(), ticker: 'interval' });
    const id = host.netStats().roomId!;
    const clients: Session[] = [];
    for (let i = 0; i < 3; i++) clients.push(await joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub) }));
    const all = [host, ...clients];
    const events: GameEvent[][] = all.map(() => []);
    const snaps: Snapshot[][] = all.map(() => []);
    all.forEach((s, i) => { s.on('event', (e) => events[i].push(e)); s.on('snapshot', (x) => snaps[i].push(x)); });
    host.hostSetup({ mode: 'hunt', monsterPlayer: 'p3' });
    await flush();
    host.hostStart();
    await flush();
    const start = (events[0][0] as { e: 'roundStart'; start: RoundStart }).start;
    expect(events.map((e) => e[0]?.e)).toEqual(['roundStart', 'roundStart', 'roundStart', 'roundStart']);

    // 25 s (past the arrival phase): every player sways ±0.8 m around its spawn at walking pace
    const seconds = 25;
    // the hunt-mode monster player has no PlayerSnap: its body is the monster it controls
    const spawn = all.map((s, i) => (snaps[i][0].players.find((p) => p.id === s.localId) ?? snaps[i][0].monsters.find((m) => m.controlledBy === s.localId))?.pos ?? null);
    console.log(`[realsim] bodies: ${all.map((s, i) => `${s.localId}=${spawn[i] ? 'yes' : 'none'}`).join(' ')}; monsters controlledBy ${snaps[0][0].monsters.map((m) => m.controlledBy).join(',')}`);
    const steps0 = host.netStats().host!.steps;
    for (let f = 1; f <= seconds * TUNING.net.intentHz; f++) {
      const t = f / TUNING.net.intentHz;
      all.forEach((s, i) => {
        const sp = spawn[i];
        if (!sp) return;
        const pos = { x: sp.x + 0.8 * Math.sin(t), y: sp.y, z: sp.z };
        s.sendIntent({ seq: f, pos, yaw: 0, pitch: 0, stance: 'stand', gait: 'walk', flashlight: true, camcorder: false, holdBreath: false });
      });
      await vi.advanceTimersByTimeAsync(1000 / TUNING.net.intentHz);
    }
    const steps = host.netStats().host!.steps - steps0;
    await flush(100);

    const sim = host.debugSim()!;
    const hs = host.netStats().host!;
    console.log(`[realsim] ${seconds} s: steps ${steps}, dropped ${hs.droppedSteps}, snapshots/client ${snaps.map((s) => s.length).join('/')}, snapshot bytes max ${hs.snapBytesMax}, events/client ${events.map((e) => e.length).join('/')}, kinds ${[...new Set(events.flat().map((e) => e.e))].join(',')}`);
    expect(Math.abs(steps - seconds * TUNING.sim.hz)).toBeLessThanOrEqual(1);
    for (const s of all) expect(s.netStats().malformed).toBe(0);
    for (const s of snaps) expect(s.length).toBeGreaterThanOrEqual(seconds * TUNING.net.snapshotHz);
    expect(hs.snapBytesMax).toBeLessThan(1200);
    // real snapshot round trip
    const real = sim.snapshot();
    const back = decodeHost(encodeHost({ t: 'snap', n: 1, k: 1, snap: real }));
    expect(back?.t).toBe('snap');
    if (back?.t === 'snap') {
      expect(back.snap.players.map((p) => [p.id, p.life, p.gait, p.role, p.hiddenIn, p.carrying.join()])).toEqual(real.players.map((p) => [p.id, p.life, p.gait, p.role, p.hiddenIn, p.carrying.join()]));
      real.players.forEach((p, i) => expect(Math.hypot(p.pos.x - back.snap.players[i].pos.x, p.pos.z - back.snap.players[i].pos.z)).toBeLessThan(1 / NET.quant.pos));
      expect(back.snap.monsters.map((m) => [m.id, m.kind, m.ai, m.pose])).toEqual(real.monsters.map((m) => [m.id, m.kind, m.ai, m.pose]));
    }
    console.log(`[realsim] real snapshot ${wireBytes(encodeHost({ t: 'snap', n: 1, k: 1, snap: real }))} B, ${real.players.length} players, ${real.monsters.length} monsters, phase ${real.phase}`);
    // snapshot sim time agrees with the host clock (steps × dt)
    expect(Math.abs(real.time - hs.steps / TUNING.sim.hz)).toBeLessThanOrEqual(1 / TUNING.sim.hz + 1e-9);
    // every client saw the same roster and the same event sequence for 'all' events (compare non-targeted kinds)
    expect(start.roster.find((r) => r.id === 'p3')?.role).toBe('monster');
    const shared = (ev: GameEvent[]) => ev.filter((e) => e.e !== 'noise' && e.e !== 'correct').map((e) => JSON.stringify(e));
    expect(shared(events[1])).toEqual(shared(events[0]));
    expect(shared(events[3])).toEqual(shared(events[0]));
    // 'noise' only ever reaches the hunter (p3)
    expect(events.map((e) => e.some((x) => x.e === 'noise'))).toEqual([false, false, events[2].some((x) => x.e === 'noise'), false]);
    host.close();
  });
});

describe('session with the real Sim through the default lazy loader (real level)', () => {
  // warm the module cache with real timers: the session's import.meta.glob loader then resolves in a few microtasks
  beforeAll(async () => { vi.useRealTimers(); await import('../sim/sim'); });

  it('host + 3 clients, hunt, 3 s: roundStart + full first, snapshots decode, no drops', async () => {
    const hub = new LoopbackHub();
    const host = await createHostSession(prof('H'), { transport: new LoopbackTransport(hub), simHost: memoryAIHost(), ticker: 'interval' });
    const id = host.netStats().roomId!;
    const clients: Session[] = [];
    for (let i = 0; i < 3; i++) clients.push(await joinSession(id, prof(`C${i + 2}`), { transport: new LoopbackTransport(hub) }));
    const all = [host, ...clients];
    const events: GameEvent[][] = all.map(() => []);
    const snaps: Snapshot[][] = all.map(() => []);
    all.forEach((s, i) => { s.on('event', (e) => events[i].push(e)); s.on('snapshot', (x) => snaps[i].push(x)); });
    const fullBytes: number[] = [];
    host.hostSetup({ mode: 'hunt', monsterPlayer: 'p3', floor: 'rooms' });
    await flush();
    host.hostStart();
    for (let i = 0; i < 50 && events[1].length === 0; i++) await flush(10);
    expect(events.map((e) => e.slice(0, 2).map((x) => x.e).join('+'))).toEqual(Array(4).fill('roundStart+full'));
    const full = events[1][1] as Extract<GameEvent, { e: 'full' }>;
    fullBytes.push(wireBytes(encodeHost({ t: 'ev', k: 1, events: [events[1][0], full] })));
    const steps0 = host.netStats().host!.steps;
    const seconds = 3;
    for (let f = 1; f <= seconds * TUNING.net.intentHz; f++) {
      all.forEach((s, i) => {
        // every page's game sends intents (the round waits for each one's first, DECISIONS 22); the hunter's body is
        // the monster it controls
        const last = snaps[i][snaps[i].length - 1];
        const me = last?.players.find((p) => p.id === s.localId) ?? last?.monsters.find((m) => m.controlledBy === s.localId);
        if (me) s.sendIntent({ seq: f, pos: me.pos, yaw: 0, pitch: 0, stance: 'stand', gait: 'idle', flashlight: true, camcorder: false, holdBreath: false });
      });
      await vi.advanceTimersByTimeAsync(1000 / TUNING.net.intentHz);
    }
    const steps = host.netStats().host!.steps - steps0;
    await flush(100);
    const hs = host.netStats().host!;
    console.log(`[realsim:default] floor rooms, ${seconds} s: steps ${steps}, dropped ${hs.droppedSteps}, simErrors ${hs.simErrors}, snapshots/client ${snaps.map((s) => s.length).join('/')}, snap bytes max ${hs.snapBytesMax}, roundStart+full batch ${fullBytes[0]} B (doors ${full.state.doors.length}, items ${full.state.items.length}, lights ${full.state.lights.length}, hide ${full.state.hide.length}), malformed ${all.map((s) => s.netStats().malformed).join('/')}`);
    expect(Math.abs(steps - seconds * TUNING.sim.hz)).toBeLessThanOrEqual(1);
    expect(hs.simErrors).toBe(0);
    for (const s of all) expect(s.netStats().malformed).toBe(0);
    for (const s of snaps) expect(s.length).toBeGreaterThanOrEqual(seconds * TUNING.net.snapshotHz);
    expect(hs.snapBytesMax).toBeLessThan(1200);
    expect(host.debugSim()?.constructor.name).toBe('Sim');
    host.close();
  });
});
