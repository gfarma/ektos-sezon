// One codec for every transport. Messages are JSON strings.
// - Rare, reliable messages: objects with one-letter keys ({"t":"l","l":...}).
// - Frequent, unreliable messages (intent, snapshot, ping, pong): positional arrays whose first element is the tag,
//   numbers quantised to integers (net.json:quant), enums as indexes into the tables in protocol.ts.
// Decoders validate everything they read and return null for anything malformed (a client is never trusted).

import type {
  Action, GameEvent, Intent, LobbyState, MonsterSnap, PlayerSnap, Snapshot, Vec3,
} from '../sim/types';
import {
  AI_STATES, GAITS, ITEM_KINDS, LIVES, MONSTER_KINDS, NET, NET_ERROR_CODES, PHASES, PING_KINDS, POSES, ROLES, STANCES,
  type ClientMsg, type HostMsg, type NetErrorCode, type Profile,
} from './protocol';

const Q = NET.quant;

class Malformed extends Error {}
const fail = (): never => { throw new Malformed(); };

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail());
const int = (v: unknown): number => (Number.isInteger(v) ? (v as number) : fail());
const str = (v: unknown): string => (typeof v === 'string' ? v : fail());
const arr = (v: unknown, len?: number): unknown[] => (Array.isArray(v) && (len === undefined || v.length === len) ? v : fail());
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : fail());
function pick<T>(table: readonly T[], v: unknown): T {
  const i = int(v);
  return i >= 0 && i < table.length ? table[i] : fail();
}
const idx = <T>(table: readonly T[], v: T): number => {
  const i = table.indexOf(v);
  if (i < 0) throw new Error(`codec: value not in enum table: ${String(v)}`);
  return i;
};

const qp = (v: number) => Math.round(v * Q.pos);
const qa = (v: number) => Math.round(v * Q.angle);
const qf = (v: number) => Math.round(v * Q.frac);
const qt = (v: number) => Math.round(v * Q.time);
const dp = (v: unknown) => num(v) / Q.pos;
const da = (v: unknown) => num(v) / Q.angle;
const df = (v: unknown) => num(v) / Q.frac;
const dt = (v: unknown) => num(v) / Q.time;

// Player ids 'p<N>' travel as N; any other id as its string; null as 0.
const PID = /^p([1-9]\d{0,3})$/;
function encId(id: string | null): number | string {
  if (id === null) return 0;
  const m = PID.exec(id);
  return m ? Number(m[1]) : id;
}
function decId(v: unknown): string | null {
  if (v === 0) return null;
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return `p${v}`;
  return str(v);
}
const decIdReq = (v: unknown): string => decId(v) ?? fail();

function decVec3(v: unknown): Vec3 {
  const o = obj(v);
  return { x: num(o.x), y: num(o.y), z: num(o.z) };
}

function encProfile(p: Profile) { return { n: p.name, o: p.outfit, g: p.gear }; }
function decProfile(v: unknown): Profile {
  const o = obj(v);
  return { name: str(o.n), outfit: str(o.o), gear: arr(o.g).map(str) };
}

// ───────────────────────────── intent ─────────────────────────────

function encIntent(i: Intent): unknown[] {
  const flags = (i.flashlight ? 1 : 0) | (i.camcorder ? 2 : 0) | (i.holdBreath ? 4 : 0);
  return ['i', i.seq, qp(i.pos.x), qp(i.pos.y), qp(i.pos.z), qa(i.yaw), qa(i.pitch), idx(STANCES, i.stance), idx(GAITS, i.gait), flags];
}
function decIntent(a: unknown[]): Intent {
  arr(a, 10);
  const flags = int(a[9]);
  return {
    seq: int(a[1]), pos: { x: dp(a[2]), y: dp(a[3]), z: dp(a[4]) }, yaw: da(a[5]), pitch: da(a[6]),
    stance: pick(STANCES, a[7]), gait: pick(GAITS, a[8]),
    flashlight: (flags & 1) !== 0, camcorder: (flags & 2) !== 0, holdBreath: (flags & 4) !== 0,
  };
}

// ───────────────────────────── action ─────────────────────────────

/** Rebuilds an Action from untrusted input, keeping only the fields its kind defines. */
export function sanitizeAction(v: unknown): Action | null {
  try {
    const o = obj(v);
    switch (o.a) {
      case 'use': return { a: 'use', id: str(o.id) };
      case 'unhide': return { a: 'unhide' };
      case 'hit': return { a: 'hit', target: str(o.target) };
      case 'ping': return { a: 'ping', kind: PING_KINDS.find((k) => k === o.kind) ?? fail(), pos: decVec3(o.pos) };
      case 'drop': return { a: 'drop' };
      case 'ability': return o.aim === undefined ? { a: 'ability', id: str(o.id) } : { a: 'ability', id: str(o.id), aim: decVec3(o.aim) };
      case 'spectate': return { a: 'spectate', target: str(o.target) };
      default: return null;
    }
  } catch {
    return null;
  }
}
/** Every Action kind must be handled in sanitizeAction (the table lives in protocol.ts, part of the version hash). */
export { ACTION_KINDS } from './protocol';

// ───────────────────────────── snapshot ─────────────────────────────

function encPlayer(p: PlayerSnap): unknown[] {
  const flags = (p.flashlight ? 1 : 0) | (p.flashFlicker ? 2 : 0) | (p.camcorder ? 4 : 0);
  return [
    encId(p.id), qp(p.pos.x), qp(p.pos.y), qp(p.pos.z), qa(p.yaw), qa(p.pitch),
    idx(STANCES, p.stance), idx(GAITS, p.gait), idx(LIVES, p.life), idx(ROLES, p.role), flags,
    p.hiddenIn === null ? 0 : p.hiddenIn, p.carrying.map((k) => idx(ITEM_KINDS, k)),
    qf(p.flashBattery), qf(p.camBattery), qf(p.stamina), qf(p.reviveProgress), p.reviveNeeded, qf(p.bleedout), p.downs,
  ];
}
function decPlayer(v: unknown): PlayerSnap {
  const a = arr(v, 20);
  const flags = int(a[10]);
  return {
    id: decIdReq(a[0]), pos: { x: dp(a[1]), y: dp(a[2]), z: dp(a[3]) }, yaw: da(a[4]), pitch: da(a[5]),
    stance: pick(STANCES, a[6]), gait: pick(GAITS, a[7]), life: pick(LIVES, a[8]), role: pick(ROLES, a[9]),
    flashlight: (flags & 1) !== 0, flashFlicker: (flags & 2) !== 0, camcorder: (flags & 4) !== 0,
    hiddenIn: a[11] === 0 ? null : str(a[11]), carrying: arr(a[12]).map((k) => pick(ITEM_KINDS, k)),
    flashBattery: df(a[13]), camBattery: df(a[14]), stamina: df(a[15]), reviveProgress: df(a[16]),
    reviveNeeded: int(a[17]), bleedout: df(a[18]), downs: int(a[19]),
  };
}

function encMonster(m: MonsterSnap): unknown[] {
  return [
    m.id, idx(MONSTER_KINDS, m.kind), qp(m.pos.x), qp(m.pos.y), qp(m.pos.z), qa(m.yaw), qa(m.headYaw), qa(m.headPitch),
    idx(POSES, m.pose), idx(AI_STATES, m.ai), encId(m.targetId), encId(m.controlledBy), encId(m.dragging),
  ];
}
function decMonster(v: unknown): MonsterSnap {
  const a = arr(v, 13);
  return {
    id: str(a[0]), kind: pick(MONSTER_KINDS, a[1]), pos: { x: dp(a[2]), y: dp(a[3]), z: dp(a[4]) },
    yaw: da(a[5]), headYaw: da(a[6]), headPitch: da(a[7]), pose: pick(POSES, a[8]), ai: pick(AI_STATES, a[9]),
    targetId: decId(a[10]), controlledBy: decId(a[11]), dragging: decId(a[12]),
  };
}

function encSnapshot(n: number, k: number, s: Snapshot): unknown[] {
  return ['s', n, k, s.tick, qt(s.time), idx(PHASES, s.phase), qt(s.timeLeft), qf(s.tension), s.players.map(encPlayer), s.monsters.map(encMonster)];
}
function decSnapshot(a: unknown[]): { n: number; k: number; snap: Snapshot } {
  arr(a, 10);
  return {
    n: int(a[1]),
    k: int(a[2]),
    snap: {
      tick: int(a[3]), time: dt(a[4]), phase: pick(PHASES, a[5]), timeLeft: dt(a[6]), tension: df(a[7]),
      players: arr(a[8]).map(decPlayer), monsters: arr(a[9]).map(decMonster),
    },
  };
}

// ───────────────────────────── client → host ─────────────────────────────

export function encodeClient(m: ClientMsg): string {
  switch (m.t) {
    case 'hello': return JSON.stringify({ t: 'h', v: m.version, p: encProfile(m.profile) });
    case 'intent': return JSON.stringify(encIntent(m.intent));
    case 'action': return JSON.stringify({ t: 'a', a: m.action });
    case 'ready': return JSON.stringify({ t: 'r', r: m.ready ? 1 : 0 });
    case 'profile': return JSON.stringify({ t: 'p', p: encProfile(m.profile) });
    case 'ping': return JSON.stringify(['pi', Math.round(m.c * 100) / 100]);
    case 'leave': return '{"t":"q"}';
  }
}

export function decodeClient(s: string): ClientMsg | null {
  if (s.length > NET.maxClientMsgChars) return null;
  try {
    const v: unknown = JSON.parse(s);
    if (Array.isArray(v)) {
      if (v[0] === 'i') return { t: 'intent', intent: decIntent(v) };
      if (v[0] === 'pi') return { t: 'ping', c: num(arr(v, 2)[1]) };
      return null;
    }
    const o = obj(v);
    switch (o.t) {
      case 'h': return { t: 'hello', version: str(o.v), profile: decProfile(o.p) };
      case 'a': { const action = sanitizeAction(o.a); return action ? { t: 'action', action } : null; }
      case 'r': return { t: 'ready', ready: o.r === 1 };
      case 'p': return { t: 'profile', profile: decProfile(o.p) };
      case 'q': return { t: 'leave' };
      default: return null;
    }
  } catch {
    return null;
  }
}

// ───────────────────────────── host → client ─────────────────────────────

export function encodeHost(m: HostMsg): string {
  switch (m.t) {
    case 'welcome': return JSON.stringify({ t: 'w', id: m.yourId, l: m.lobby, v: m.version, ir: m.inRound ? 1 : 0, k: m.k });
    case 'lobby': return JSON.stringify({ t: 'l', l: m.lobby, ir: m.inRound ? 1 : 0 });
    case 'ev': return JSON.stringify({ t: 'e', k: m.k, e: m.events });
    case 'snap': return JSON.stringify(encSnapshot(m.n, m.k, m.snap));
    case 'pong': return JSON.stringify(['po', m.c, Math.round(m.s * 1e4) / 1e4, m.k]);
    case 'reject': return JSON.stringify({ t: 'x', c: m.code });
    case 'bye': return '{"t":"b"}';
  }
}

function decLobby(v: unknown): LobbyState {
  const o = obj(v);
  arr(o.players);
  str(o.code); str(o.hostId);
  return o as unknown as LobbyState; // the host is trusted for lobby content; shape checked above
}

export function decodeHost(s: string): HostMsg | null {
  try {
    const v: unknown = JSON.parse(s);
    if (Array.isArray(v)) {
      if (v[0] === 's') { const d = decSnapshot(v); return { t: 'snap', n: d.n, k: d.k, snap: d.snap }; }
      if (v[0] === 'po') { arr(v, 4); return { t: 'pong', c: num(v[1]), s: num(v[2]), k: int(v[3]) }; }
      return null;
    }
    const o = obj(v);
    switch (o.t) {
      case 'w': return { t: 'welcome', yourId: str(o.id), lobby: decLobby(o.l), version: str(o.v), inRound: o.ir === 1, k: int(o.k) };
      case 'l': return { t: 'lobby', lobby: decLobby(o.l), inRound: o.ir === 1 };
      case 'e': return { t: 'ev', k: int(o.k), events: arr(o.e).map((e) => { const eo = obj(e); str(eo.e); return eo as unknown as GameEvent; }) };
      case 'x': return { t: 'reject', code: NET_ERROR_CODES.includes(o.c as NetErrorCode) ? (o.c as NetErrorCode) : fail() };
      case 'b': return { t: 'bye' };
      default: return null;
    }
  } catch {
    return null;
  }
}

/** UTF-8 size of a wire string (what actually crosses the data channel). */
export function wireBytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; } else n += 3;
  }
  return n;
}
