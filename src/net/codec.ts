// One codec for every transport. Messages are JSON strings.
// - Rare, reliable messages: objects with one-letter keys ({"t":"l","l":...}).
// - Frequent, unreliable messages (intent, snapshot, ping, pong): positional arrays whose first element is the tag,
//   numbers quantised to integers (net.json:quant), enums as indexes into the tables in protocol.ts.
// - RoundResult.reel (the highlight-reel frames, 100 KB+ as plain JSON) travels packed inside its roundEnd event:
//   positional arrays, net.json:reelQuant (mm / mrad / ms), entity ids as indexes. Exact for frames rounded to at most
//   3 decimals: the host's src/sim/reel.ts ReelRecorder (objectives.json reel.posDecimals/angleDecimals) and
//   src/replay/frames.ts. The layout (REEL_REV, REEL_OPT) lives in protocol.ts, inside the version hash.
// Decoders validate everything they read and return null for anything malformed (a client is never trusted). A reel
// that fails to pack or unpack is dropped with a console message; its roundEnd still goes through.

import type {
  Action, GameEvent, Intent, LobbyState, MonsterSnap, PlayerSnap, ReelData, ReelEntityFrame, ReelFrame, RosterEntry,
  RoundResult, Snapshot, Vec3,
} from '../sim/types';
import {
  AI_STATES, FLOORS, GAITS, ITEM_KINDS, LIVES, MONSTER_KINDS, NET, NET_ERROR_CODES, PHASES, PING_KINDS, PLAYER_ID, POSES, REEL_OPT,
  REEL_REV, ROLES, STANCES,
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

/** 13 fixed fields, then the optional ones only when present: [13] variant (null = absent), [14] disguise
 *  (0 = null, [outfit, name] or [outfit, name, of] with of = whose look it wears, a player id as in encId).
 *  A Clerk snapshot is byte-identical to wireRev 1. */
function encMonster(m: MonsterSnap): unknown[] {
  const a: unknown[] = [
    m.id, idx(MONSTER_KINDS, m.kind), qp(m.pos.x), qp(m.pos.y), qp(m.pos.z), qa(m.yaw), qa(m.headYaw), qa(m.headPitch),
    idx(POSES, m.pose), idx(AI_STATES, m.ai), encId(m.targetId), encId(m.controlledBy), encId(m.dragging),
  ];
  const hasV = m.variant !== undefined && Number.isFinite(m.variant);
  const d = m.disguise;
  if (hasV || d !== undefined) a.push(hasV ? m.variant : null);
  if (d !== undefined) a.push(d === null ? 0 : d.of === undefined ? [d.outfit, d.name] : [d.outfit, d.name, encId(d.of)]);
  return a;
}
function decDisguise(v: unknown): { outfit: string; name: string } | null {
  if (v === 0) return null;
  const d = arr(v, 2);
  return { outfit: str(d[0]), name: str(d[1]) };
}
/** MonsterSnap.disguise: [outfit, name] or [outfit, name, of] (of = the player whose look it wears). */
function decSnapDisguise(v: unknown): MonsterSnap['disguise'] {
  if (v === 0) return null;
  const d = arr(v);
  if (d.length === 2) return { outfit: str(d[0]), name: str(d[1]) };
  if (d.length !== 3) fail();
  return { outfit: str(d[0]), name: str(d[1]), of: decIdReq(d[2]) };
}
function decMonster(v: unknown): MonsterSnap {
  const a = arr(v);
  if (a.length < 13 || a.length > 15) fail();
  const m: MonsterSnap = {
    id: str(a[0]), kind: pick(MONSTER_KINDS, a[1]), pos: { x: dp(a[2]), y: dp(a[3]), z: dp(a[4]) },
    yaw: da(a[5]), headYaw: da(a[6]), headPitch: da(a[7]), pose: pick(POSES, a[8]), ai: pick(AI_STATES, a[9]),
    targetId: decId(a[10]), controlledBy: decId(a[11]), dragging: decId(a[12]),
  };
  if (a.length >= 14 && a[13] !== null) m.variant = num(a[13]);
  if (a.length === 15) m.disguise = decSnapDisguise(a[14]);
  return m;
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

// ───────────────────────────── reel (RoundResult.reel) ─────────────────────────────
// Packed form: an ARRAY [rev, seed, floorIdx, hz, roster, ids, frames, events] (a ReelData is an object, so the two
// can never be confused) put in place of result.reel inside its roundEnd event; key order of everything else is kept.
//   roster   [[id, name, outfit, gear[], roleIdx], ...]
//   ids      entity id strings; an entity refers to its id by index
//   frames   [[t, entity, entity, ...], ...]          t in reelQuant.time units
//   entity   [idIdx*2 + (monster ? 1 : 0), x, y, z, yaw, pitch, mask, ...present optional fields in REEL_OPT order]
//   events   [[t, GameEvent], ...]                    the events themselves as plain JSON (host trusted)
const RQ = NET.reelQuant;
const fin = (v: number) => (Number.isFinite(v) ? v : 0); // a non-finite number must not cost the whole reel
const rqp = (v: number) => Math.round(fin(v) * RQ.pos);
const rqa = (v: number) => Math.round(fin(v) * RQ.angle);
const rqt = (v: number) => Math.round(fin(v) * RQ.time);
const rdp = (v: unknown) => int(v) / RQ.pos;
const rda = (v: unknown) => int(v) / RQ.angle;
const rdt = (v: unknown) => int(v) / RQ.time;

// Optional ReelEntityFrame fields in mask-bit order: protocol.ts REEL_OPT (part of the version hash).
type ReelOpt = (typeof REEL_OPT)[number];
const REEL_OPT_COMPLETE: [Exclude<Exclude<keyof ReelEntityFrame, 'id' | 'kind' | 'pos' | 'yaw' | 'pitch'>, ReelOpt>] extends [never] ? true : false = true;
void REEL_OPT_COMPLETE; // tsc fails here when sim/types.ts adds a ReelEntityFrame field without a REEL_OPT entry

function encReelEntity(e: ReelEntityFrame, idIndex: Map<string, number>, ids: string[]): unknown[] {
  let i = idIndex.get(e.id);
  if (i === undefined) { i = ids.length; ids.push(e.id); idIndex.set(e.id, i); }
  const out: unknown[] = [i * 2 + (e.kind === 'monster' ? 1 : 0), rqp(e.pos.x), rqp(e.pos.y), rqp(e.pos.z), rqa(e.yaw), rqa(e.pitch), 0];
  let mask = 0;
  REEL_OPT.forEach((k, b) => {
    const v = e[k];
    if (v === undefined) return;
    mask |= 1 << b;
    switch (k) {
      case 'gait': out.push(idx(GAITS, v as ReelEntityFrame['gait'])); break;
      case 'stance': out.push(idx(STANCES, v as ReelEntityFrame['stance'])); break;
      case 'life': out.push(idx(LIVES, v as ReelEntityFrame['life'])); break;
      case 'flashlight': case 'camcorder': out.push(v ? 1 : 0); break;
      case 'monsterKind': out.push(idx(MONSTER_KINDS, v as ReelEntityFrame['monsterKind'])); break;
      case 'pose': out.push(idx(POSES, v as ReelEntityFrame['pose'])); break;
      case 'headYaw': case 'headPitch': out.push(rqa(v as number)); break;
      case 'variant': out.push(fin(v as number)); break;
      case 'disguise': { const d = v as ReelEntityFrame['disguise']; out.push(d ? [d.outfit, d.name] : 0); break; }
    }
  });
  out[6] = mask;
  return out;
}

function decReelEntity(v: unknown, ids: readonly string[]): ReelEntityFrame {
  const a = arr(v);
  if (a.length < 7) fail();
  const head = int(a[0]);
  if (head < 0) fail();
  const e: ReelEntityFrame = {
    id: ids[head >> 1] ?? fail(), kind: head & 1 ? 'monster' : 'player',
    pos: { x: rdp(a[1]), y: rdp(a[2]), z: rdp(a[3]) }, yaw: rda(a[4]), pitch: rda(a[5]),
  };
  const mask = int(a[6]);
  if (mask < 0 || mask >= 1 << REEL_OPT.length) fail();
  let k = 7;
  REEL_OPT.forEach((key, b) => {
    if (!(mask & (1 << b))) return;
    if (k >= a.length) fail();
    const x = a[k++];
    switch (key) {
      case 'gait': e.gait = pick(GAITS, x); break;
      case 'stance': e.stance = pick(STANCES, x); break;
      case 'life': e.life = pick(LIVES, x); break;
      case 'flashlight': e.flashlight = int(x) === 1; break;
      case 'camcorder': e.camcorder = int(x) === 1; break;
      case 'monsterKind': e.monsterKind = pick(MONSTER_KINDS, x); break;
      case 'pose': e.pose = pick(POSES, x); break;
      case 'headYaw': e.headYaw = rda(x); break;
      case 'headPitch': e.headPitch = rda(x); break;
      case 'variant': e.variant = num(x); break;
      case 'disguise': e.disguise = decDisguise(x); break;
    }
  });
  if (k !== a.length) fail();
  return e;
}

function decRoster(v: unknown): RosterEntry {
  const a = arr(v, 5);
  return { id: str(a[0]), name: str(a[1]), outfit: str(a[2]), gear: arr(a[3]).map(str), role: pick(ROLES, a[4]) };
}

const packedReels = new WeakMap<ReelData, unknown[]>();

/** ReelData → packed array (cached per reel object: a roundEnd goes to every player, packed once). Throws on a value
 *  outside the enum tables. */
export function packReel(r: ReelData): unknown[] {
  const hit = packedReels.get(r);
  if (hit) return hit;
  const ids: string[] = [];
  const idIndex = new Map<string, number>();
  const frames = r.frames.map((f) => [rqt(f.t), ...f.entities.map((e) => encReelEntity(e, idIndex, ids))]);
  const out = [
    REEL_REV, r.seed, idx(FLOORS, r.floor), r.hz,
    r.roster.map((p) => [p.id, p.name, p.outfit, [...p.gear], idx(ROLES, p.role)]),
    ids, frames, r.events.map((e) => [rqt(e.t), e.ev]),
  ];
  packedReels.set(r, out);
  return out;
}

/** Packed array → ReelData, or null if anything in it is malformed. */
export function unpackReel(v: unknown): ReelData | null {
  try {
    const a = arr(v, 8);
    if (a[0] !== REEL_REV) fail();
    const ids = arr(a[5]).map(str);
    const frames: ReelFrame[] = arr(a[6]).map((fv) => {
      const f = arr(fv);
      if (f.length < 1) fail();
      const entities: ReelEntityFrame[] = [];
      for (let i = 1; i < f.length; i++) entities.push(decReelEntity(f[i], ids));
      return { t: rdt(f[0]), entities };
    });
    const events = arr(a[7]).map((ev) => {
      const e = arr(ev, 2);
      const o = obj(e[1]);
      str(o.e);
      return { t: rdt(e[0]), ev: o as unknown as GameEvent };
    });
    return { seed: num(a[1]), floor: pick(FLOORS, a[2]), hz: num(a[3]), frames, events, roster: arr(a[4]).map(decRoster) };
  } catch {
    return null;
  }
}

/** roundEnd with a reel: the reel goes packed (a reel that cannot be packed is dropped, never the roundEnd). */
function encEvent(ev: GameEvent): GameEvent | Record<string, unknown> {
  if (ev.e !== 'roundEnd' || !ev.result.reel) return ev;
  try {
    return { ...ev, result: { ...ev.result, reel: packReel(ev.result.reel) } };
  } catch (e) {
    console.error('[net] RoundResult.reel could not be packed; roundEnd sent without it', e);
    const { reel: _drop, ...rest } = ev.result;
    return { ...ev, result: rest };
  }
}

function decEvent(v: unknown): GameEvent {
  const o = obj(v);
  str(o.e);
  if (o.e === 'roundEnd') {
    const result = obj(o.result);
    if (Array.isArray(result.reel)) {
      const reel = unpackReel(result.reel);
      if (!reel) console.warn('[net] RoundResult.reel is malformed; roundEnd delivered without it');
      const out = { ...result, reel: reel ?? undefined } as Record<string, unknown>;
      if (!reel) delete out.reel;
      return { e: 'roundEnd', result: out as unknown as RoundResult };
    }
  }
  return o as unknown as GameEvent;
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
    case 'ev': return JSON.stringify({ t: 'e', k: m.k, e: m.events.map(encEvent) });
    case 'snap': return JSON.stringify(encSnapshot(m.n, m.k, m.snap));
    case 'pong': return JSON.stringify(['po', m.c, Math.round(m.s * 1e4) / 1e4, m.k, m.l ? 1 : 0]);
    case 'reject': return JSON.stringify(m.detail === undefined ? { t: 'x', c: m.code } : { t: 'x', c: m.code, d: m.detail });
    case 'hold': return JSON.stringify({ t: 'o', k: m.k, w: m.waiting, l: Math.round(m.leftS * 1000) / 1000, s: Math.round(m.s * 1e4) / 1e4 });
    case 'bye': return '{"t":"b"}';
  }
}

function decLobby(v: unknown): LobbyState {
  const o = obj(v);
  for (const p of arr(o.players)) { const q = obj(p); str(q.id); if (q.inRound !== undefined && typeof q.inRound !== 'boolean') fail(); }
  str(o.code); str(o.hostId);
  if (o.inRound !== undefined && typeof o.inRound !== 'boolean') fail();
  return o as unknown as LobbyState; // the host is trusted for lobby content; shape checked above
}

export function decodeHost(s: string): HostMsg | null {
  try {
    const v: unknown = JSON.parse(s);
    if (Array.isArray(v)) {
      if (v[0] === 's') { const d = decSnapshot(v); return { t: 'snap', n: d.n, k: d.k, snap: d.snap }; }
      if (v[0] === 'po') { arr(v, 5); return { t: 'pong', c: num(v[1]), s: num(v[2]), k: int(v[3]), l: v[4] === 1 }; }
      return null;
    }
    const o = obj(v);
    switch (o.t) {
      case 'w': return { t: 'welcome', yourId: str(o.id), lobby: decLobby(o.l), version: str(o.v), inRound: o.ir === 1, k: int(o.k) };
      case 'l': return { t: 'lobby', lobby: decLobby(o.l), inRound: o.ir === 1 };
      case 'e': return { t: 'ev', k: int(o.k), events: arr(o.e).map(decEvent) };
      case 'x': {
        const code = NET_ERROR_CODES.includes(o.c as NetErrorCode) ? (o.c as NetErrorCode) : fail();
        return o.d === undefined ? { t: 'reject', code } : { t: 'reject', code, detail: str(o.d) };
      }
      case 'o': {
        const leftS = num(o.l), s = num(o.s);
        if (leftS < 0) fail();
        return { t: 'hold', k: int(o.k), waiting: arr(o.w).map((v) => { const id = str(v); return PLAYER_ID.test(id) ? id : fail(); }), leftS, s };
      }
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
