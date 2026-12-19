import { describe, expect, it } from 'vitest';
import type { GameEvent, LobbyState, MonsterSnap, PlayerSnap, ReelData, RoundResult, Snapshot } from '../sim/types';
import { decodeClient, decodeHost, encodeClient, encodeHost, packReel, sanitizeAction, unpackReel, wireBytes } from './codec';
import { makeTestReel } from './testing';
import { NET, PROTOCOL_VERSION, REEL_OPT, REEL_REV, WIRE_SHAPE, protocolFingerprint, type ClientMsg, type HostMsg } from './protocol';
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
      ['a reel entity field appended', { ...WIRE_SHAPE, reel: { ...WIRE_SHAPE.reel, opt: [...WIRE_SHAPE.reel.opt, 'aura'] } }],
      ['two reel entity fields swapped', { ...WIRE_SHAPE, reel: { ...WIRE_SHAPE.reel, opt: [WIRE_SHAPE.reel.opt[1], WIRE_SHAPE.reel.opt[0], ...WIRE_SHAPE.reel.opt.slice(2)] } }],
      ['reel rev bumped', { ...WIRE_SHAPE, reel: { ...WIRE_SHAPE.reel, rev: WIRE_SHAPE.reel.rev + 1 } }],
      ['reel positions in cm', { ...WIRE_SHAPE, reelQuant: { ...WIRE_SHAPE.reelQuant, pos: 100 } }],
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
      { t: 'pong', c: 1234.56, s: 12.3456, k: 2, l: false },
      { t: 'pong', c: 99.5, s: 0.5, k: 3, l: true },
      { t: 'reject', code: 'room_full' },
      { t: 'reject', code: 'dropped', detail: 'the host heard nothing from p2 for 30.01 s' },
      { t: 'hold', k: 5, waiting: ['p2', 'p13'], leftS: 21.5, s: 0 },
      { t: 'hold', k: 5, waiting: [], leftS: 0, s: 0 },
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
      JSON.stringify(['po', 1, 2, 3]), // wave-2 pong (no loading flag)
      '{"t":"x","c":"not_a_code"}',
      '{"t":"x","c":"dropped","d":7}', // detail not a string
      '{"t":"o","k":1,"w":["p2"],"l":3}', // hold without its clock
      '{"t":"o","k":1,"w":["m1"],"l":3,"s":0}', // hold for a non-player id
      '{"t":"o","k":1,"w":"p2","l":3,"s":0}', // waiting not a list
      '{"t":"o","k":1,"w":[],"l":-1,"s":0}', // negative time left
      '{"t":"o","k":1.5,"w":[],"l":0,"s":0}', // epoch not an integer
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

// ───────────────────────────── wave 2: monster variant/disguise, lobby inRound, reel ─────────────────────────────

describe('codec: wave-2 monster fields', () => {
  const snapWith = (monsters: MonsterSnap[]): Snapshot => ({ tick: 5, time: 1.5, phase: 'play', timeLeft: 300, tension: 0.2, players: [player(1)], monsters });
  const rt = (s: Snapshot) => decodeHost(encodeHost({ t: 'snap', n: 1, k: 1, snap: s }));

  it('variant and disguise round-trip exactly, absent stays absent, a Clerk snapshot keeps the wave-1 layout', () => {
    const cases: MonsterSnap[] = [
      monster(),
      monster({ id: 'm2', kind: 'mannequins', variant: 3 }),
      monster({ id: 'm3', kind: 'mannequins', variant: 0 }),
      monster({ id: 'm4', kind: 'guest214', disguise: null }),
      monster({ id: 'm5', kind: 'guest214', disguise: { outfit: 'raincoat', name: '\u039c\u03b1\u03c1\u03af\u03b1' } }),
      monster({ id: 'm6', kind: 'guest214', variant: 1, disguise: { outfit: 'coat', name: 'Nikos' } }),
      monster({ id: 'm7', kind: 'guest214', disguise: { outfit: 'hoodie', name: 'Eleni', of: 'p4' } }),
    ];
    const d = rt(snapWith(cases));
    expect(d?.t).toBe('snap');
    if (d?.t !== 'snap') return;
    d.snap.monsters.forEach((m, i) => {
      const c = cases[i];
      expect('variant' in m).toBe(c.variant !== undefined);
      expect('disguise' in m).toBe(c.disguise !== undefined);
      expect(m.variant).toBe(c.variant);
      expect(m.disguise).toEqual(c.disguise);
    });
    expect(rt(d.snap)).toEqual(d); // fixed point
    const wire = JSON.parse(encodeHost({ t: 'snap', n: 1, k: 1, snap: snapWith(cases) })) as unknown[];
    expect((wire[9] as unknown[][]).map((m) => m.length)).toEqual([13, 14, 14, 15, 15, 15, 15]);
    // MonsterSnap.disguise.of (whose look it wears) travels as the third disguise field, a player id as a number
    expect((wire[9] as unknown[][])[6][14]).toEqual(['hoodie', 'Eleni', 4]);
    expect((wire[9] as unknown[][])[4][14]).toHaveLength(2);
  });

  it('malformed optional monster fields are rejected (planted: each one fails the snapshot)', () => {
    const good = JSON.parse(encodeHost({ t: 'snap', n: 1, k: 1, snap: snapWith([monster({ variant: 2, disguise: { outfit: 'a', name: 'b' } })]) })) as unknown[];
    expect(decodeHost(JSON.stringify(good))).not.toBeNull();
    const m = (good[9] as unknown[][])[0];
    const bad = [
      [...m, 1], // 16 fields
      [...m.slice(0, 13), 'x'], // variant not a number
      [...m.slice(0, 14), ['a']], // disguise of 1 field
      [...m.slice(0, 14), [1, 'b']], // outfit not a string
      [...m.slice(0, 14), 1], // disguise neither 0 nor a pair
      [...m.slice(0, 14), ['a', 'b', 0]], // disguise.of null
      [...m.slice(0, 14), ['a', 'b', 2, 3]], // disguise of 4 fields
    ];
    for (const b of bad) expect(decodeHost(JSON.stringify([...good.slice(0, 9), [b]]))).toBeNull();
  });

  it('snapshot sizes with the wave-2 monsters (4 players + 6 mannequins; 4 players + a disguised Guest)', () => {
    const mannequins = Array.from({ length: 6 }, (_, i) => monster({ id: `m${i + 1}`, kind: 'mannequins', pose: 'frozen', ai: 'stalk', targetId: null, dragging: null, variant: i }));
    const players = [player(1), player(2), player(3), player(4)];
    players.forEach((p) => { p.carrying = []; p.hiddenIn = null; });
    const mann = wireBytes(encodeHost({ t: 'snap', n: 900, k: 1, snap: { ...snapWith(mannequins), players } }));
    const guest = wireBytes(encodeHost({ t: 'snap', n: 900, k: 1, snap: { ...snapWith([monster({ kind: 'guest214', disguise: { outfit: 'raincoat', name: '\u039c\u03b1\u03c1\u03af\u03b1' } })]), players } }));
    const clerk = wireBytes(encodeHost({ t: 'snap', n: 900, k: 1, snap: { ...snapWith([monster()]), players } }));
    console.log(`[codec] snapshot 4p+clerk ${clerk} B, 4p+guest(disguised) ${guest} B, 4p+6 mannequins ${mann} B`);
    expect(guest - clerk).toBeLessThanOrEqual(40);
    expect(mann).toBeLessThan(1200);
  });
});

describe('codec: lobby inRound', () => {
  it('LobbyState.inRound and players[i].inRound round-trip; a non-boolean is rejected', () => {
    const pl = (id: string, inRound: boolean) => ({ id, name: id, outfit: 'default', gear: [], role: 'survivor' as const, ready: false, connected: true, inRound });
    const lobby: LobbyState = { code: 'KMB-482', players: [pl('p1', true), pl('p2', false)], mode: 'coop', floor: 'pool', monster: 'pool_lady', monsterPlayer: 'random', hostId: 'p1', inRound: true };
    expect(decodeHost(encodeHost({ t: 'lobby', lobby, inRound: true }))).toEqual({ t: 'lobby', lobby, inRound: true });
    expect(decodeHost(JSON.stringify({ t: 'l', l: { ...lobby, inRound: 'yes' }, ir: 1 }))).toBeNull();
    expect(decodeHost(JSON.stringify({ t: 'l', l: { ...lobby, players: [{ ...pl('p1', true), inRound: 1 }] }, ir: 1 }))).toBeNull();
    expect(decodeHost(JSON.stringify({ t: 'l', l: { ...lobby, players: [null] }, ir: 1 }))).toBeNull();
  });
});

describe('codec: the reel layout is inside the version hash', () => {
  it('the codec packs with exactly the rev and mask-bit order WIRE_SHAPE hashes (planted: a codec-local REEL_OPT)', () => {
    expect(WIRE_SHAPE.reel).toEqual({ rev: REEL_REV, opt: REEL_OPT });
    const base = makeTestReel({ frames: 1, players: 2, mannequins: 1 });
    const all = base.frames[0].entities;
    // one optional field at a time: its mask bit must be its index in WIRE_SHAPE.reel.opt
    const covered: string[] = [];
    for (const key of WIRE_SHAPE.reel.opt) {
      const src = all.find((e) => e[key as keyof typeof e] !== undefined);
      if (!src) continue;
      const only = { ...src } as Record<string, unknown>;
      for (const k of WIRE_SHAPE.reel.opt) if (k !== key) delete only[k];
      const packed = packReel({ ...base, frames: [{ t: 0, entities: [only as unknown as typeof src] }] }) as unknown[];
      expect(packed[0], 'reel rev').toBe(WIRE_SHAPE.reel.rev);
      const ent = (packed[6] as unknown[][])[0][1] as unknown[];
      expect(ent[6], `mask bit of ${key}`).toBe(1 << WIRE_SHAPE.reel.opt.indexOf(key));
      covered.push(key);
    }
    expect(covered).toEqual([...WIRE_SHAPE.reel.opt]); // every optional field was exercised
  });
});

describe('codec: RoundResult.reel', () => {
  const reel400 = makeTestReel({ plainChars: 400_000 });
  const result = (reel?: ReelData): RoundResult => ({
    outcome: 'some_escaped', shotDone: true, clips: [{ player: 'p2', t0: 13, t1: 20, score: 9, tags: ['monster_close'] }], monsterWon: false,
    stats: { p1: { shots: 2, downs: 1, revives: 0, timeAlive: 300, escaped: true, points: 120, itemsDelivered: 1 } }, ...(reel ? { reel } : {}), finale: false,
  });

  it('pack/unpack is exact for replay-shaped frames (mm/mrad/ms) and 3-5x smaller than plain JSON', () => {
    const plain = JSON.stringify(reel400);
    const t0 = performance.now();
    const packed = JSON.stringify(packReel(reel400));
    const t1 = performance.now();
    const back = unpackReel(JSON.parse(packed));
    const t2 = performance.now();
    expect(back).not.toBeNull();
    expect(JSON.stringify(back)).toBe(plain); // byte-exact, same key order
    const wb = wireBytes(packed), pb = wireBytes(plain);
    console.log(`[codec] reel ${reel400.frames.length} frames x ${reel400.frames[0].entities.length} entities, ${reel400.events.length} events: plain ${pb} B, packed ${wb} B (x${(pb / wb).toFixed(2)}), pack ${(t1 - t0).toFixed(1)} ms, unpack ${(t2 - t1).toFixed(1)} ms`);
    expect(pb / wb).toBeGreaterThan(3);
    // mannequin variants and disguise null/object kept
    const withMann = makeTestReel({ frames: 50, mannequins: 6 });
    expect(unpackReel(JSON.parse(JSON.stringify(packReel(withMann))))).toEqual(withMann);
  });

  it('a roundEnd with a reel crosses encodeHost/decodeHost whole, without touching the Sim object; other events intact', () => {
    const res = result(reel400);
    const events: GameEvent[] = [{ e: 'phase', phase: 'ended' }, { e: 'roundEnd', result: res }, { e: 'scare', kind: 'x' }];
    const wire = encodeHost({ t: 'ev', k: 7, events });
    expect(res.reel).toBe(reel400); // not mutated
    const d = decodeHost(wire);
    expect(d).toEqual({ t: 'ev', k: 7, events });
    console.log(`[codec] 'ev' message with phase+roundEnd(reel 400 KB plain)+scare: ${wireBytes(wire)} B on the wire`);
    // a roundEnd without a reel is unchanged
    expect(decodeHost(encodeHost({ t: 'ev', k: 7, events: [{ e: 'roundEnd', result: result() }] }))).toEqual({ t: 'ev', k: 7, events: [{ e: 'roundEnd', result: result() }] });
  });

  it('a malformed reel is dropped but its roundEnd and the rest of the batch still arrive (planted)', () => {
    const wire = JSON.parse(encodeHost({ t: 'ev', k: 3, events: [{ e: 'roundEnd', result: result(makeTestReel({ frames: 20 })) }, { e: 'phase', phase: 'lobby' }] })) as { e: Array<{ result: { reel: unknown[] } }> };
    const packed = wire.e[0].result.reel;
    const frames = packed[6] as unknown[][];
    (frames[3][1] as unknown[])[0] = 999; // entity id index out of range
    const warn = console.warn;
    let warned = 0;
    console.warn = () => { warned++; };
    let d: ReturnType<typeof decodeHost>;
    try { d = decodeHost(JSON.stringify(wire)); } finally { console.warn = warn; }
    expect(d?.t).toBe('ev');
    if (d?.t !== 'ev') return;
    expect(d.events.map((e) => e.e)).toEqual(['roundEnd', 'phase']);
    const re = d.events[0] as Extract<GameEvent, { e: 'roundEnd' }>;
    expect('reel' in re.result).toBe(false);
    expect(re.result.outcome).toBe('some_escaped');
    expect(warned).toBe(1);
  });

  it('a reel that cannot be packed (value outside the tables) is dropped at the host, never the roundEnd', () => {
    const r = makeTestReel({ frames: 5 });
    (r.frames[2].entities[0] as { gait: string }).gait = 'moonwalk';
    const err = console.error;
    let logged = 0;
    console.error = () => { logged++; };
    let d: ReturnType<typeof decodeHost>;
    try { d = decodeHost(encodeHost({ t: 'ev', k: 1, events: [{ e: 'roundEnd', result: result(r) }] })); } finally { console.error = err; }
    expect(logged).toBe(1);
    expect(d).toEqual({ t: 'ev', k: 1, events: [{ e: 'roundEnd', result: result() }] });
  });
});
