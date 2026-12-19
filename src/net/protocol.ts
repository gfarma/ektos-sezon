// Wire protocol: logical messages for both directions, the channel each one travels on, the enum tables the
// compact codec indexes into, the protocol version and the error codes the UI turns into Greek text.
// The compact wire form itself lives in codec.ts.

import { version as packageVersion } from '../../package.json';
import type {
  Action, FloorId, GameEvent, GameMode, Gait, ItemKind, LobbyState, MonsterAIState, MonsterKind, MonsterPose,
  PingKind, PlayerId, PlayerLife, Intent, Role, RoundPhase, Snapshot, Stance,
} from '../sim/types';
import NET_JSON from './net.json';

export const NET = NET_JSON;


export interface Profile { name: string; outfit: string; gear: string[] }

/** Error codes returned to the UI (the Greek text for each is the ui workstream's).
 *  'sim_failed' (beyond docs/API.md): the host's Sim threw; the round was aborted to the lobby (host session only).
 *  'reel_lost' (beyond docs/API.md): the host went away after this client saw the round end but before the round's
 *  result (RoundResult, with the reel and the points) arrived; only in closed.code.
 *  'hunt_needs_players' (DECISIONS 14): hostStart refused a hunt round with fewer connected players than hunt.json
 *  minPlayers; nothing started, the lobby stays as it was (host session only, an 'error' event, not fatal).
 *  'dropped' (wave 4): the host heard nothing from this page for longer than it allows (tuning.json pingTimeoutS, or
 *  net.json loadSilenceS while the page loads its round or builds its debrief) and let the player go: the host is still
 *  there. Only as closed.code (reason 'kicked'), never 'host_left'. */
export type NetErrorCode =
  | 'broker_unreachable' | 'room_not_found' | 'room_full' | 'ice_failed' | 'timeout' | 'host_left' | 'version_mismatch'
  | 'sim_failed' | 'reel_lost' | 'hunt_needs_players' | 'dropped';

export const NET_ERROR_CODES: readonly NetErrorCode[] = [
  'broker_unreachable', 'room_not_found', 'room_full', 'ice_failed', 'timeout', 'host_left', 'version_mismatch', 'sim_failed', 'reel_lost', 'hunt_needs_players', 'dropped',
];

/** Non-fatal notices (session event 'notice'); nothing closes. Host only: the PeerJS broker connection dropped
 *  (players already in the room stay connected; nobody new can join until it is back) / came back. Never on the wire. */
export type NetNoticeCode = 'broker_lost' | 'broker_back';
export const NET_NOTICE_CODES: readonly NetNoticeCode[] = ['broker_lost', 'broker_back'];

export class NetError extends Error {
  readonly code: NetErrorCode;
  readonly detail?: string;
  constructor(code: NetErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'NetError';
    this.code = code;
    this.detail = detail;
  }
}

export type Channel = 'rel' | 'unrel';

/** Longest 'rel' message every link delivers whole: a PeerLink receiver takes at most relMaxChunks parts, and a part
 *  holds at least relChunkChars - 1 chars (a chunk edge never splits a surrogate pair). Read at call time (tests). */
export function maxRelChars(): number { return NET.relMaxChunks * (NET.relChunkChars - 1); }

// ───────────────────────────── logical messages ─────────────────────────────

export type ClientMsg =
  | { t: 'hello'; version: string; profile: Profile }
  | { t: 'intent'; intent: Intent }
  | { t: 'action'; action: Action }
  | { t: 'ready'; ready: boolean }
  | { t: 'profile'; profile: Profile }
  | { t: 'ping'; c: number } // pingT: client clock (ms) at send
  | { t: 'leave' };

export type HostMsg =
  | { t: 'welcome'; yourId: PlayerId; lobby: LobbyState; version: string; inRound: boolean; k: number }
  | { t: 'lobby'; lobby: LobbyState; inRound: boolean }
  // k = clock epoch: bumped at every round start and return to lobby. A snapshot is only accepted in the epoch of
  // the last 'ev' received, so a new round's first snapshot ('unrel') can never overtake its roundStart ('rel').
  | { t: 'ev'; k: number; events: GameEvent[] } // every event of one host tick for this recipient, in Sim order
  | { t: 'snap'; n: number; k: number; snap: Snapshot } // n = host snapshot serial (loss statistics)
  // pongT: echoed client clock, host clock (s), clock epoch; l = the host's own game is still loading this round (its
  // main thread may stall for seconds: a client tolerates host silence up to net.json loadSilenceS meanwhile)
  | { t: 'pong'; c: number; s: number; k: number; l: boolean }
  // detail: why (diagnostics only, e.g. the silence the host measured before it dropped this player)
  | { t: 'reject'; code: NetErrorCode; detail?: string }
  // DECISIONS 22: the round of epoch k waits at host clock s (it stands still) for these players to load it (their
  // games' first intent); leftS = seconds until it starts without them (net.json loadHoldMaxS). waiting [] = it runs
  // from s now. Sent to the round's players right after roundStart + full and whenever the list changes.
  | { t: 'hold'; k: number; waiting: PlayerId[]; leftS: number; s: number }
  | { t: 'bye' };

/** Which channel each message type travels on. 'unrel' falls back to 'rel' when a link has no unordered channel. */
export const CHANNEL: { [K in ClientMsg['t'] | HostMsg['t']]: Channel } = {
  hello: 'rel', intent: 'unrel', action: 'rel', ready: 'rel', profile: 'rel', ping: 'unrel', leave: 'rel',
  welcome: 'rel', lobby: 'rel', ev: 'rel', snap: 'unrel', pong: 'unrel', reject: 'rel', hold: 'rel', bye: 'rel',
};

// ───────────────────────────── enum tables (order = wire format) ─────────────────────────────
// Each table is checked at compile time to contain every member of its union type, so a value added to
// sim/types.ts without a table entry fails `tsc` instead of silently encoding as -1.

type Missing<U, T extends readonly unknown[]> = Exclude<U, T[number]>;
type AssertComplete<M> = [M] extends [never] ? true : { missing: M };

export const PHASES = ['lobby', 'loading', 'arrival', 'play', 'escape', 'closing', 'ended'] as const satisfies readonly RoundPhase[];
export const LIVES = ['alive', 'downed', 'spectator', 'escaped'] as const satisfies readonly PlayerLife[];
export const GAITS = ['idle', 'sneak', 'walk', 'run'] as const satisfies readonly Gait[];
export const STANCES = ['stand', 'crouch'] as const satisfies readonly Stance[];
export const ROLES = ['survivor', 'monster'] as const satisfies readonly Role[];
export const MONSTER_KINDS = ['clerk', 'mannequins', 'pool_lady', 'guest214'] as const satisfies readonly MonsterKind[];
export const POSES = ['still', 'walk', 'run', 'lunge', 'search', 'grab', 'drag', 'twitch', 'frozen'] as const satisfies readonly MonsterPose[];
export const AI_STATES = ['dormant', 'patrol', 'investigate', 'stalk', 'chase', 'search', 'catch', 'drag'] as const satisfies readonly MonsterAIState[];
export const ITEM_KINDS = ['fuse', 'keycard', 'manager_key', 'fuel_can', 'battery', 'note', 'room_key'] as const satisfies readonly ItemKind[];
export const PING_KINDS = ['here', 'item', 'monster', 'hide', 'run', 'help'] as const satisfies readonly PingKind[];
export const MODES = ['coop', 'hunt'] as const satisfies readonly GameMode[];
export const FLOORS = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'] as const satisfies readonly FloorId[];

/** Every Action kind must be handled in codec.ts sanitizeAction (tsc fails here when sim/types.ts adds one). */
export const ACTION_KINDS = ['use', 'unhide', 'hit', 'ping', 'drop', 'ability', 'spectate'] as const satisfies readonly Action['a'][];
export const ACTION_KINDS_COMPLETE: [Exclude<Action['a'], (typeof ACTION_KINDS)[number]>] extends [never] ? true : false = true;

export const ENUM_TABLES_COMPLETE: [
  AssertComplete<Missing<RoundPhase, typeof PHASES>>, AssertComplete<Missing<PlayerLife, typeof LIVES>>,
  AssertComplete<Missing<Gait, typeof GAITS>>, AssertComplete<Missing<Stance, typeof STANCES>>,
  AssertComplete<Missing<Role, typeof ROLES>>, AssertComplete<Missing<MonsterKind, typeof MONSTER_KINDS>>,
  AssertComplete<Missing<MonsterPose, typeof POSES>>, AssertComplete<Missing<MonsterAIState, typeof AI_STATES>>,
  AssertComplete<Missing<ItemKind, typeof ITEM_KINDS>>, AssertComplete<Missing<PingKind, typeof PING_KINDS>>,
  AssertComplete<Missing<GameMode, typeof MODES>>, AssertComplete<Missing<FloorId, typeof FLOORS>>,
] = [true, true, true, true, true, true, true, true, true, true, true, true];

// ───────────────────────────── reel layout ─────────────────────────────

/** RoundResult.reel packed layout (codec.ts packReel): its revision, and the optional ReelEntityFrame fields in
 *  mask-bit order. Both are part of WIRE_SHAPE, so changing either changes PROTOCOL_VERSION (a field appended here
 *  for a new ReelEntityFrame field cannot leave two builds that shake hands but drop each other's reels). */
export const REEL_REV = 1;
export const REEL_OPT = ['gait', 'stance', 'life', 'flashlight', 'camcorder', 'monsterKind', 'pose', 'headYaw', 'headPitch', 'variant', 'disguise'] as const;

// ───────────────────────────── version ─────────────────────────────

/** Everything both ends must agree on to read each other's messages. */
export const WIRE_SHAPE = {
  wireRev: NET.wireRev, quant: NET.quant, reelQuant: NET.reelQuant, reel: { rev: REEL_REV, opt: REEL_OPT }, channel: CHANNEL,
  tables: { PHASES, LIVES, GAITS, STANCES, ROLES, MONSTER_KINDS, POSES, AI_STATES, ITEM_KINDS, PING_KINDS, MODES, FLOORS, ACTION_KINDS, NET_ERROR_CODES },
};

/** FNV-1a 32-bit of the JSON of `shape`, base 36. Reordering, adding or removing an enum value changes it. */
export function protocolFingerprint(shape: unknown): string {
  const s = JSON.stringify(shape);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/** Host and client must run compatible builds: the hello/welcome handshake compares this exactly.
 *  package.json version + '+' + protocolFingerprint(WIRE_SHAPE), e.g. '0.0.1+1x2y3z'. */
export const PROTOCOL_VERSION: string = `${packageVersion}+${protocolFingerprint(WIRE_SHAPE)}`;

/** Player ids the host hands out: 'p' + a number counted up per room (p1 = the host), never reused (wave 4). */
export const PLAYER_ID = /^p[1-9]\d{0,5}$/;

/** Clamp a remote profile to sane sizes (the host never trusts a client's strings). */
export function sanitizeProfile(p: unknown): Profile {
  const lim = NET.profile;
  const o = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const gear = Array.isArray(o.gear) ? o.gear.filter((g): g is string => typeof g === 'string').slice(0, lim.maxGear).map((g) => g.slice(0, lim.maxGearChars)) : [];
  return { name: str(o.name, lim.maxNameChars), outfit: str(o.outfit, lim.maxOutfitChars), gear };
}
