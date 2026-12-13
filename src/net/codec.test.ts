import { describe, expect, it } from 'vitest';
import type { GameEvent, LobbyState, MonsterSnap, PlayerSnap, Snapshot } from '../sim/types';
import { decodeClient, decodeHost, encodeClient, encodeHost, sanitizeAction, wireBytes } from './codec';
import { NET, PROTOCOL_VERSION, WIRE_SHAPE, protocolFingerprint, type ClientMsg, type HostMsg } from './protocol';
import pkg from '../../package.json';

const player = (i: number, over: Partial<PlayerSnap> = {}): PlayerSnap => ({
  id: `p${i}`, pos: { x: 37.123456 + i, y: 0.0049, z: -12.987654 }, yaw: -3.0123456, pitch: 0.7654321, stance: i % 2 ? 'crouch' : 'stand',
  gait: (['idle', 'sneak', 'walk', 'run'] as const)[i % 4], life: (['alive', 'downed', 'spectator', 'escaped'] as const)[i % 4],
  role: i === 4 ? 'monster' : 'survivor', flashlight: i % 2 === 0, flashFlicker: i === 2, camcorder: i === 3,
  hiddenIn: i === 1 ? 'hide:123' : null, carrying: i === 2 ? ['fuse', 'battery', 'keycard'] : [],
  flashBattery: 0.73456, camBattery: 0.1234, stamina: 0.999, reviveProgress: 0.3333, reviveNeeded: 6, bleedout: 0.5555, downs: 2,
  ...over,
});
const monster = (over: Partial<MonsterSnap> = {}): MonsterSnap => ({
  id: 'm1', kind: 'clerk', pos: { x: 51.234567, y: 0, z: 33.33333 }, yaw: 6.1, headYaw: -1.234, headPitch: 0.2, pose: 'lunge', ai: 'chase',
  targetId: 'p3', controlledBy: null, dragging: 'p2', ...over,
});
/** Worst realistic case for size: 4 players (one hidden, one carrying 3 items) + 1 monster, long decimals everywhere. */
const snapshot = (): Snapshot => ({
  tick: 9876, time: 329.2333333, phase: 'closing', timeLeft: 0.766667, tension: 0.87654,
  players: [player(1), player(2), player(3), player(4)], monsters: [monster()],
});

const EPS = { pos: 0.5 / NET.quant.pos + 1e-9, ang: 0.5 / NET.quant.angle + 1e-9, frac: 0.5 / NET.quant.frac + 1e-9, time: 0.5 / NET.quant.time + 1e-9 };

function expectSnapClose(a: Snapshot, b: Snapshot): void {
  expect(b.tick).toBe(a.tick);
  expect(b.phase).toBe(a.phase);
  expect(Math.abs(b.time - a.time)).toBeLessThanOrEqual(EPS.time);
  expect(Math.abs(b.timeLeft - a.timeLeft)).toBeLessThanOrEqual(EPS.time);
  expect(Math.abs(b.tension - a.tension)).toBeLessThanOrEqual(EPS.frac);
  expect(b.players.length).toBe(a.players.length);
  a.players.forEach((p, i) => {
    const q = b.players[i];
    for (const k of ['x', 'y', 'z'] as const) expect(Math.abs(q.pos[k] - p.pos[k])).toBeLessThanOrEqual(EPS.pos);
    expect(Math.abs(q.yaw - p.yaw)).toBeLessThanOrEqual(EPS.ang);
    expect(Math.abs(q.pitch - p.pitch)).toBeLessThanOrEqual(EPS.ang);
    for (const k of ['flashBattery', 'camBattery', 'stamina', 'reviveProgress', 'bleedout'] as const) expect(Math.abs(q[k] - p[k])).toBeLessThanOrEqual(EPS.frac);
    for (const k of ['id', 'stance', 'gait', 'life', 'role', 'flashlight', 'flashFlicker', 'camcorder', 'hiddenIn', 'reviveNeeded', 'downs'] as const) expect(q[k]).toEqual(p[k]);
    expect(q.carrying).toEqual(p.carrying);
  });
  a.monsters.forEach((m, i) => {
    const q = b.monsters[i];
    for (const k of ['x', 'y', 'z'] as const) expect(Math.abs(q.pos[k] - m.pos[k])).toBeLessThanOrEqual(EPS.pos);
    for (const k of ['yaw', 'headYaw', 'headPitch'] as const) expect(Math.abs(q[k] - m[k])).toBeLessThanOrEqual(EPS.ang);
    for (const k of ['id', 'kind', 'pose', 'ai', 'targetId', 'controlledBy', 'dragging'] as const) expect(q[k]).toEqual(m[k]);
  });
}

describe('codec', () => {
  it('version = package.json version + a hash of the wire shape; any table change changes it', () => {
    expect(PROTOCOL_VERSION).toBe(`${pkg.version}+${protocolFingerprint(WIRE_SHAPE)}`);
    expect(PROTOCOL_VERSION.startsWith(`${pkg.version}+`)).toBe(true);
    const base = protocolFingerprint(WIRE_SHAPE);
    const variants: Array<[string, unknown]> = [
      ['two poses swapped', { ...WIRE_SHAPE, tables: { ...WIRE_SHAPE.tables, POSES: [WIRE_SHAPE.tables.POSES[1], WIRE_SHAPE.tables.POSES[0], ...WIRE_SHAPE.tables.POSES.slice(2)] } }],
      ['an item kind added', { ...WIRE_SHAPE, tables: { ...WIRE_SHAPE.tables, ITEM_KINDS: [...WIRE_SHAPE.tables.ITEM_KINDS, 'crowbar'] } }],
      ['position quantisation 1 mm', { ...WIRE_SHAPE, quant: { ...WIRE_SHAPE.quant, pos: 1000 } }],
      ['wireRev bumped', { ...WIRE_SHAPE, wireRev: WIRE_SHAPE.wireRev + 1 }],
      ['snapshots moved to rel', { ...WIRE_SHAPE, channel: { ...WIRE_SHAPE.channel, snap: 'rel' } }],
    ];
    for (const [what, shape] of variants) expect(protocolFingerprint(shape), what).not.toBe(base);
    expect(protocolFingerprint(JSON.parse(JSON.stringify(WIRE_SHAPE)))).toBe(base); // stable for equal content
  });

  it('snapshot round trip within quantisation, discrete fields exact', () => {
    const s = snapshot();
    const d = decodeHost(encodeHost({ t: 'snap', n: 77, k: 3, snap: s }));
    expect(d?.t).toBe('snap');
    if (d?.t !== 'snap') return;
    expect(d.n).toBe(77);
    expect(d.k).toBe(3);
    expectSnapClose(s, d.snap);
    // a second pass through the codec is exact (quantised values are fixed points)
    const d2 = decodeHost(encodeHost({ t: 'snap', n: 77, k: 3, snap: d.snap }));
    expect(d2).toEqual(d);
  });

  it('snapshot for 4 players + 1 monster is under 1.2 KB (planted: plain JSON of the same snapshot is over)', () => {
    const s = snapshot();
    const compact = wireBytes(encodeHost({ t: 'snap', n: 123456, k: 12, snap: s }));
    const plain = wireBytes(JSON.stringify(s));
    console.log(`[codec] snapshot 4p+1m: compact ${compact} B, plain JSON ${plain} B (target < 1200)`);
    expect(compact).toBeLessThan(1200);
    expect(plain).toBeGreaterThan(1200); // the threshold can fail: a non-compact encoding of this snapshot breaks it
    // a typical mid-round snapshot (nobody carrying/hidden) for the report
    const typical = snapshot();
    typical.players.forEach((p) => { p.carrying = []; p.hiddenIn = null; });
    console.log(`[codec] snapshot 4p+1m typical: ${wireBytes(encodeHost({ t: 'snap', n: 900, k: 1, snap: typical }))} B`);
  });

  it('every client message round-trips', () => {
    const msgs: ClientMsg[] = [
      { t: 'hello', version: '9.9.9', profile: { name: 'Nikos', outfit: 'default', gear: ['lamp_plus'] } },
      { t: 'intent', intent: { seq: 4123, pos: { x: 1.23, y: 0, z: -7.5 }, yaw: -1.571, pitch: 0.25, stance: 'crouch', gait: 'sneak', flashlight: true, camcorder: false, holdBreath: true } },
      { t: 'action', action: { a: 'use', id: 'door:12' } },
      { t: 'action', action: { a: 'unhide' } },
      { t: 'action', action: { a: 'hit', target: 'p3' } },
      { t: 'action', action: { a: 'ping', kind: 'monster', pos: { x: 1, y: 2, z: 3 } } },
      { t: 'action', action: { a: 'drop' } },
      { t: 'action', action: { a: 'ability', id: 'lunge' } },
      { t: 'action', action: { a: 'ability', id: 'cut_lights', aim: { x: 4, y: 0, z: 5 } } },
      { t: 'action', action: { a: 'spectate', target: 'p2' } },
      { t: 'ready', ready: true },
      { t: 'ready', ready: false },
      { t: 'profile', profile: { name: '', outfit: 'raincoat', gear: [] } },
      { t: 'ping', c: 1234.56 },
      { t: 'leave' },
    ];
    for (const m of msgs) expect(decodeClient(encodeClient(m))).toEqual(m);
    const intent = encodeClient(msgs[1]);
    console.log(`[codec] intent ${wireBytes(intent)} B: ${intent}`);
  });

  it('every host message round-trips', () => {
    const lobby: LobbyState = {
      code: 'KMB-482', players: [{ id: 'p1', name: 'Host', outfit: 'default', gear: [], role: 'survivor', ready: true, connected: true }],
      mode: 'hunt', floor: 'lobby', monster: 'clerk', monsterPlayer: 'p1', hostId: 'p1',
    };
    const events: GameEvent[] = [{ e: 'phase', phase: 'play' }, { e: 'door', door: { id: 'door:1', open: true, locked: false, by: 'p2' } }, { e: 'hostLeft' }];
    const msgs: HostMsg[] = [
      { t: 'welcome', yourId: 'p3', lobby, version: PROTOCOL_VERSION, inRound: true, k: 4 },
      { t: 'lobby', lobby, inRound: false },
      { t: 'ev', k: 2, events },
      { t: 'pong', c: 1234.56, s: 12.3456, k: 2 },
      { t: 'reject', code: 'room_full' },
      { t: 'bye' },
    ];
    for (const m of msgs) expect(decodeHost(encodeHost(m))).toEqual(m);
  });

  it('rejects malformed input (returns null, never throws)', () => {
    const good = JSON.parse(encodeHost({ t: 'snap', n: 1, k: 1, snap: snapshot() })) as unknown[];
    const bad: string[] = [
      '', 'nonsense', '{', 'null', '42', '[]', '{}', '{"t":"zz"}',
      JSON.stringify(good.slice(0, 9)), // truncated
      JSON.stringify([...good.slice(0, 5), 99, ...good.slice(6)]), // phase index out of range
      JSON.stringify([...good.slice(0, 3), 'x', ...good.slice(4)]), // tick not a number
      JSON.stringify(['po', 1, 2]), // short pong
      '{"t":"x","c":"not_a_code"}',
    ];
    for (const s of bad) expect(decodeHost(s)).toBeNull();
    const badClient: string[] = [
      '', '[1]', '["i",1,2,3]', '["i",1,0,0,0,0,0,0,9,0]', '["i",1,0,0,0,"NaN",0,0,0,0]', '{"t":"a","a":{"a":"teleport"}}',
      '{"t":"a","a":{"a":"ping","kind":"lol","pos":{"x":0,"y":0,"z":0}}}', '{"t":"h","v":1}',
      `{"t":"p","p":{"n":"${'x'.repeat(NET.maxClientMsgChars)}","o":"","g":[]}}`, // oversized
    ];
    for (const s of badClient) expect(decodeClient(s)).toBeNull();
  });

  it('sanitizeAction keeps only the fields of its kind', () => {
    expect(sanitizeAction({ a: 'use', id: 'door:3', evil: true })).toEqual({ a: 'use', id: 'door:3' });
    expect(sanitizeAction({ a: 'hit' })).toBeNull();
    expect(sanitizeAction({ a: 'nope' })).toBeNull();
    expect(sanitizeAction(null)).toBeNull();
  });
});
