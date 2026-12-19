// Sessions: solo, host and client behind ONE interface (docs/API.md).
//
//   HostCore (host/solo only) ── owns the Sim, the lobby, the fixed-step loop, routing ──┐
//        ▲ links (one per player)                                                       │
//        │  host's own client: an in-process link pair (createLinkPair), same codec,      │
//        │  same messages as a remote player — one code path                             │
//   ClientSession (every role) — what the game talks to: lobby(), on(), sendIntent() ... ┘
//
// Loop: a Ticker (Worker-driven where available) at hz × loopTicksPerStep; performance.now() accumulator; at most
// net.json:maxCatchUpSteps sim steps per tick (the rest is dropped and counted). Snapshots at exactly snapshotHz on
// average (RateDivider: 20 Hz at a 30 Hz sim alternates 1 and 2 steps) on 'unrel'; events on 'rel' honouring `to`
// ('hunter' = the player whose role is 'monster').
// Failure isolation: a Sim that throws aborts the round to the lobby (host gets error 'sim_failed'), it never freezes
// the loop; a game handler that throws is logged and counted, and the other handlers and events still run.
// Pause (setPaused): solo, or a host with no other player connected: the Sim stops stepping and the host clock stops;
// no snapshots go out; on resume the clock continues where it stopped (no catch-up burst, nothing dropped).
// Events: whatever the Sim raises goes out right after the call that raised it: a step, a player's intent or action
// (a hunter's grab, opening an occupied hide spot, the last survivor at the exit can end the round BETWEEN steps), a
// player leaving. Every tick drains too, even one that steps nothing (paused, ended), so no event is ever stranded.
// After the round ends the host clock runs on in wall time (so RoundResult.reelStartAt, stamped on the roundEnd, is
// reached on every machine at the same moment).
// Silence: a peer is dropped after tuning.net.pingTimeoutS of silence, except (net.json) the time this page itself
// was not running (stallCreditS: a level build, a GC) and a peer that is loading its round or building its debrief
// (loadSilenceS). A player the host drops is told so ('dropped'); every page that calls the host gone logs why.
// Round start (DECISIONS 22): a new round waits at time 0 (no step, the clock stands still, actions ignored) until
// every player of the round has loaded it (its game's first intent; the Sim is told: markLoaded), at most net.json
// loadHoldMaxS; Session.roundHold() says who it still waits for.
// Player ids count up per room (p1 = the host, then p2, p3 ... p5 ...) and are never handed out twice.

import { TUNING } from '../core/config';
import { Emitter } from '../core/events';
import HUNT_JSON from '../config/hunt.json';
import { Rng, freshSeed } from '../core/rng';
import type {
  Action, AIMemory, FloorId, FullState, GameEvent, GameMode, Intent, LobbyState, MonsterKind, PlayerId, Role,
  RosterEntry, RoundResult, RoundStart, SimHost, Snapshot,
} from '../sim/types';
import type { Sim } from '../sim/sim'; // type only: the runtime Sim is loaded lazily (see loadSimFactory)
import { ClockSync } from './clock';
import { decodeClient, decodeHost, encodeClient, encodeHost, wireBytes } from './codec';
import {
  CHANNEL, FLOORS, MODES, MONSTER_KINDS, NET, NetError, PLAYER_ID, PROTOCOL_VERSION, maxRelChars, sanitizeProfile,
  type ClientMsg, type HostMsg, type NetErrorCode, type NetNoticeCode, type Profile,
} from './protocol';
import { displayRoomCode, makeRoomCode, normalizeRoomCode, roomLink, type RoomCode } from './roomcode';
import { RateDivider, startTicker, type Ticker } from './ticker';
import {
  LocalTransport, RoomTakenError, conditionsFromUrl, createLinkPair,
  type Link, type LinkCloseReason, type LinkConditions, type Transport, type TransportKind,
} from './transport';

export { NetError } from './protocol';
export { RoomTakenError } from './transport';
export type { NetErrorCode, NetNoticeCode, Profile } from './protocol';

export type SessionEvents = {
  lobby: LobbyState;
  event: GameEvent;
  snapshot: Snapshot;
  error: { code: NetErrorCode; detail?: string };
  /** non-fatal, nothing closes (host: the PeerJS broker went away / came back; players in the room stay connected) */
  notice: { code: NetNoticeCode; detail?: string };
  /** code (absent for 'closed' = we closed it): what to tell the player. 'host_left'; 'reel_lost' = the host went away
   *  after this client saw the round end but before its roundEnd (result, reel, points) arrived; 'ice_failed' for
   *  reason 'failed'; for 'kicked' the host's reject code (e.g. 'room_full'). */
  closed: { reason: 'host_left' | 'kicked' | 'closed' | 'failed'; code?: NetErrorCode };
};

/** hostStart options. seed: the round seed instead of a fresh one (tests, ?seed=N); coerced to uint32.
 *  floor: the floor for this round (also becomes the lobby's floor, so lobby and round agree). Invalid values are
 *  ignored with a console warning. */
export interface HostStartOptions { seed?: number; floor?: FloorId }

/** The Sim as the session uses it (docs/API.md `class Sim`), structurally — so tests can pass a fake. */
export interface SimLike {
  step(dt: number): void;
  applyIntent(pid: PlayerId, intent: Intent): void;
  applyAction(pid: PlayerId, action: Action): void;
  snapshot(): Snapshot;
  fullState(): FullState;
  drainEvents(): Array<{ to: 'all' | 'hunter' | PlayerId; ev: GameEvent }>;
  playerLeft(pid: PlayerId): void;
  /** DECISIONS 22: this player's game has loaded the round (its first intent of the round; called once per player and
   *  round, in the order they load, before that intent is applied). The session does not step the Sim before every
   *  player of the round has loaded or net.json loadHoldMaxS has passed; a player not marked when the Sim starts
   *  stepping is still on its loading screen, and the Sim keeps it from being caught until it is marked. Optional: a Sim
   *  without it still gets the wait (no step), not the protection. */
  markLoaded?(pid: PlayerId): void;
  /** DECISIONS 22: net.json loadHoldMaxS has passed with players of the round still loading (never markLoaded): the
   *  round clock starts now anyway (the session steps the Sim from here on); those players stay safe until their
   *  markLoaded. Optional: a Sim without it keeps waiting by its own rule (the game's Sim: objectives.json
   *  rules.loadWaitMaxS more of Sim time, the monster dormant). */
  startClock?(): void;
  readonly ended: boolean;
  readonly result: RoundResult | null;
}
export type SimFactory = (opts: { start: RoundStart; host: SimHost }) => SimLike;

/** Session.roundHold(): the round waits (at time 0) for these players of the round to load it; it starts without
 *  them leftS seconds from now at the latest (net.json loadHoldMaxS after its roundStart). */
export interface RoundHold { waiting: PlayerId[]; leftS: number }

/** NetStats.gone: why this page called the host gone (the first time; logged as a console warning too).
 *  cause: 'bye' the host left on purpose; 'closed' / 'failed' the connection closed / failed; 'silence' nothing from
 *  the host for limitMs (this page's own stalls not counted); 'dropped' the host let THIS player go (it heard nothing
 *  from this page; the host is still there; detail = what it measured). */
export interface HostGone {
  cause: 'bye' | 'closed' | 'failed' | 'silence' | 'dropped';
  /** ms since the last message from the host */
  silenceMs: number;
  /** the silence this page would tolerate at that moment */
  limitMs: number;
  /** the host had said its own game was still loading the round */
  hostLoading: boolean;
  /** this page was in the round but its game had not loaded it yet (no intent sent since its roundStart) */
  selfLoading: boolean;
  /** a round (or its debrief) was running; it was over (result due or here) */
  roundActive: boolean;
  roundOver: boolean;
  /** ms since this page's roundStart (null: not in a round) */
  sinceRoundStartMs: number | null;
  /** this page's own stalls so far (count, longest ms) */
  stalls: number;
  stallMsMax: number;
  detail?: string;
}

export interface NetStats {
  role: Session['role'];
  transport: TransportKind;
  roomId: string | null;
  rttMs: number | null;
  clockSamples: number;
  snapshotsReceived: number;
  snapshotSerialFirst: number;
  snapshotSerialLast: number;
  /** 1 − received / (last − first + 1) over this session's snapshot serials; null before 2 snapshots */
  snapshotLoss: number | null;
  staleSnapshots: number;
  eventsReceived: number;
  malformed: number;
  /** session handlers ('lobby'/'event'/'snapshot'/...) that threw; each was logged with console.error */
  handlerErrors: number;
  joinMs: number | null;
  /** this page's heartbeat came back net.json stallCreditS or more late this many times (each gap was not counted as
   *  the host's silence), and the longest gap (ms) */
  stalls: number;
  stallMsMax: number;
  /** client: the host said its own game is still loading the round (host silence tolerated up to loadSilenceS) */
  hostLoading: boolean;
  /** client: times the clock sync restarted because the host clock jumped (net.json clockJumpMs) */
  clockJumps: number;
  /** client: why this page called the host gone (null while connected) */
  gone: HostGone | null;
  unordered: boolean;
  link: Record<string, unknown> | null;
  host: HostStats | null;
}
export interface HostStats {
  ticker: Ticker['kind'];
  steps: number;
  droppedSteps: number;
  maxCatchUp: number;
  snapshotsSent: number;
  snapBytesLast: number;
  snapBytesMax: number;
  eventsSent: number;
  /** Sim exceptions (each aborted the round to the lobby) */
  simErrors: number;
  /** setPaused(true) in effect */
  paused: boolean;
  /** longest 'ev' message sent (chars; a roundEnd with its reel is the big one) */
  evCharsMax: number;
  /** 'ev' messages that came out over maxRelChars(): each went out without its RoundResult.reel (console.error) */
  oversizeEv: number;
  /** Sim events that went out between two steps (raised by a player's intent or action, or a player leaving) */
  eventsBetweenSteps: number;
  /** a player's intent or action the Sim threw on (logged; the round goes on) */
  inputErrors: number;
  /** times this page's loop came back net.json stallCreditS or more late (that gap was not counted as anybody's
   *  silence), and the longest such gap (ms) */
  stalls: number;
  stallMsMax: number;
  /** hostStart refusals: a hunt round with fewer connected players than hunt.json minPlayers */
  huntRefused: number;
  /** DECISIONS 22: how long the last round waited for its players to load (ms; -1: no round has started yet) */
  holdMsLast: number;
  /** rounds that started at net.json loadHoldMaxS with a player still loading */
  holdCapped: number;
  /** actions that came while the round waited (ignored) */
  heldInputs: number;
  /** players dropped for silence (each was told 'dropped'), and the last one */
  dropped: number;
  lastDrop: { id: PlayerId; silenceMs: number; limitMs: number; why: string } | null;
  players: number;
  simTime: number;
  malformed: number;
}

export interface Session {
  readonly role: 'solo' | 'host' | 'client';
  readonly localId: PlayerId;
  lobby(): LobbyState;
  on<K extends keyof SessionEvents>(type: K, fn: (p: SessionEvents[K]) => void): () => void;
  sendIntent(i: Intent): void;
  sendAction(a: Action): void;
  setProfile(p: Profile): void;
  setReady(ready: boolean): void;
  hostSetup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void;
  /** host/solo: builds the Sim from a fresh seed (or opts.seed) on the lobby floor (or opts.floor), sends
   *  roundStart + full to every player, starts the loop */
  hostStart(opts?: HostStartOptions): void;
  /** host/solo: ends/aborts the round; every player gets event {e:'phase', phase:'lobby'} then a lobby with ready=false */
  hostReturnToLobby(): void;
  joinLink(): string | null;
  /** estimated host sim time now (s). Host/solo: exact. Client: ping/pong clock sync (median of the last N). */
  serverTime(): number;
  /** host/solo only: the running Sim — whatever SessionOptions.simFactory built (main.ts passes a real-Sim factory;
   *  tests/sandbox pass FakeSim, which has no debug()/nav: callers duck-type with optional chaining) */
  debugSim(): Sim | null;
  close(): void;
  // ── beyond docs/API.md ──
  /** Solo, or a host with no other player connected: stop (true) / resume (false) the Sim and the host clock.
   *  Ignored (returns false) while any remote player is connected (in the round or waiting in the lobby), on a client,
   *  or with no round running. A player who connects during a pause does not end it (they wait in the lobby, as any
   *  mid-round joiner does). Returns whether the session is paused after the call. A new round or the return to the
   *  lobby clears it. */
  setPaused(on: boolean): boolean;
  paused(): boolean;
  /** true while the host has a round running (or its debrief); a player who joined mid-round waits in the lobby */
  inRound(): boolean;
  /** DECISIONS 22: this page's round waits at time 0 for these players to load it (the local player too, until its
   *  game's first intent reaches the host); null when nothing waits (the round runs, no round, or this page is not in
   *  it). The game shows its 'waiting for the others' line (ui.loading.step.players) exactly while this is not null,
   *  keeps the player still, and keeps sending intents (the first one IS the signal that this page has loaded).
   *  serverTime() stands still meanwhile. */
  roundHold(): RoundHold | null;
  netStats(): NetStats;
}

export interface SessionOptions {
  /** 'peer' (default; '?net=local' in the URL switches to 'local'), 'local', or a Transport instance (tests) */
  transport?: 'peer' | 'local' | Transport;
  turn?: RTCIceServer[];
  /** PeerJS broker override (self-hosted PeerServer, or tests); default = the PeerJS cloud broker */
  broker?: { host: string; port: number; path?: string; secure?: boolean };
  /** AI memory persistence; default persist/store.ts aiMemoryHost() if present, else memory only */
  simHost?: SimHost;
  /** default: `new Sim(...)` from src/sim/sim.ts */
  simFactory?: SimFactory;
  /** simulated latency/jitter/loss for the 'local' transport (default: ?netLatency/&netJitter/&netLoss) */
  conditions?: LinkConditions;
  /** loop driver; default 'worker' where Worker exists */
  ticker?: 'worker' | 'interval';
  /** createHostSession/joinSession: abort while connecting (the user backed out). The promise then rejects with
   *  signal.reason (an AbortError DOMException by default), not a NetError, and nothing is left open. */
  signal?: AbortSignal;
  /** createHostSession only: claim this room code instead of a random one (tests, scripted runs). Takes anything
   *  normalizeRoomCode accepts ('KMB482', 'kmb-482', the Greek display form, a #join= link). Not a room code: rejects
   *  with a RangeError before anything is opened. Held by another host: rejects with RoomTakenError (no retry with
   *  another code, unlike a random code). */
  roomCode?: string;
  /** host/solo: the longest a new round waits for its players to load (default net.json loadHoldMaxS); 0 = it never
   *  waits (tests of other features: rounds whose players never send an intent) */
  loadHoldMaxS?: number;
}

const DT = 1 / TUNING.sim.hz;
const SNAP_RATIO = TUNING.net.snapshotHz / TUNING.sim.hz;
const TIMEOUT_MS = TUNING.net.pingTimeoutS * 1000;
const CHECK_MS = NET.heartbeatCheckS * 1000;
/** silence that drops a peer (detection lands in [pingTimeoutS - heartbeatCheckS, pingTimeoutS]) */
const SILENCE_MS = TIMEOUT_MS - CHECK_MS;
/** ...from a peer that is loading its round */
const LOAD_SILENCE_MS = NET.loadSilenceS * 1000;
/** a heartbeat of this page this late: the page was not running, the gap is nobody's silence */
const STALL_MS = NET.stallCreditS * 1000;
/** a client loading its round or holding its result: the host's own verdict on it (LOAD_SILENCE_MS) comes first */
const CLIENT_LONG_SILENCE_MS = LOAD_SILENCE_MS + NET.droppedSilenceS * 1000;
const secs = (ms: number) => (ms / 1000).toFixed(2);

// ───────────────────────────── lazy dependencies (written by other workstreams) ─────────────────────────────

type SimModule = { Sim?: new (o: { start: RoundStart; host: SimHost }) => SimLike };
type StoreModule = { aiMemoryHost?: () => SimHost };
const simLoaders = import.meta.glob<SimModule>('../sim/sim.ts');
const storeLoaders = import.meta.glob<StoreModule>('../persist/store.ts');

export function memoryAIHost(): SimHost {
  let mem: AIMemory = { hideKindUse: {}, zoneUse: {}, rounds: 0 };
  return { loadAIMemory: () => JSON.parse(JSON.stringify(mem)) as AIMemory, saveAIMemory: (m) => { mem = JSON.parse(JSON.stringify(m)) as AIMemory; } };
}

async function loadSimFactory(): Promise<SimFactory | null> {
  const load = Object.values(simLoaders)[0];
  if (!load) return null;
  try {
    const m = await load();
    const SimClass = m.Sim;
    return SimClass ? (o) => new SimClass(o) : null;
  } catch (e) {
    console.error('[net] src/sim/sim.ts failed to load', e);
    return null;
  }
}

async function loadAIHost(): Promise<SimHost> {
  const load = Object.values(storeLoaders)[0];
  if (load) {
    try { const m = await load(); if (m.aiMemoryHost) return m.aiMemoryHost(); } catch (e) { console.warn('[net] persist/store.ts failed to load; AI memory kept in memory only', e); }
  }
  return memoryAIHost();
}

// ───────────────────────────── host core ─────────────────────────────

interface Slot {
  id: PlayerId;
  link: Link | null;
  local: boolean;
  profile: Profile;
  ready: boolean;
  role: Role;
  connected: boolean;
  inRound: boolean;
  /** in this round and no intent from it yet: its game is still loading the round (silence up to LOAD_SILENCE_MS) */
  loading: boolean;
  lastHeard: number;
}

class HostCore {
  code: RoomCode | null = null;
  transport: Transport | null = null;
  sim: SimLike | null = null;
  private slots: Slot[] = [];
  private bySlotLink = new Map<Link, Slot>();
  private pending = new Map<Link, number>();
  private setupState: { mode: GameMode; floor: FloorId; monster: MonsterKind; monsterPlayer: PlayerId | 'random' } = { mode: 'coop', floor: 'lobby', monster: 'clerk', monsterPlayer: 'random' };
  private simEnded = false;
  private epoch = 0;
  private steps = 0;
  private acc = 0;
  private snapRate = new RateDivider(SNAP_RATIO);
  private snapSerial = 0;
  private lastNow = performance.now();
  /** the last tick (stall detection: a tick this much later than the previous one = this page did not run) */
  private lastBeat = performance.now();
  /** the round has ended: the host clock then and the page clock (ms) at that moment (endClockNow) */
  private endClock: { s: number; at: number } | null = null;
  private readonly t0 = performance.now();
  private ticker: Ticker;
  private closed = false;
  private simFactory: SimFactory | null = null;
  private simHost: SimHost | null = null;
  private depsReady = false;
  /** a hostStart that came before the Sim module had loaded (its options) */
  private startQueued: HostStartOptions | null = null;
  private pausedFlag = false;
  /** the highest player number handed out in this room (p1 = the host): ids are never given out twice */
  private lastIdNum = 1;
  /** DECISIONS 22: the round waits for its players to load (since: page clock ms at the start; sig: who it waits for,
   *  as last told to the players) */
  private hold: { since: number; capMs: number; sig: string } | null = null;
  private readonly holdMaxMs: number;
  readonly stats = {
    steps: 0, droppedSteps: 0, maxCatchUp: 0, snapshotsSent: 0, snapBytesLast: 0, snapBytesMax: 0, eventsSent: 0, simErrors: 0, malformed: 0,
    evCharsMax: 0, oversizeEv: 0, eventsBetweenSteps: 0, inputErrors: 0, stalls: 0, stallMsMax: 0, huntRefused: 0,
    holdMsLast: -1, holdCapped: 0, heldInputs: 0, dropped: 0, lastDrop: null as HostStats['lastDrop'],
  };
  onError: (code: NetErrorCode, detail?: string) => void = () => {};
  onNotice: (code: NetNoticeCode, detail?: string) => void = () => {};
  /** host's own session: the lobby right after every change (its loopback copy and 'lobby' event follow a microtask later) */
  onLobby: (l: LobbyState) => void = () => {};

  constructor(readonly solo: boolean, opts: SessionOptions) {
    const hold = opts.loadHoldMaxS ?? NET.loadHoldMaxS;
    this.holdMaxMs = Number.isFinite(hold) && hold > 0 ? hold * 1000 : 0;
    this.ticker = startTicker(1000 / (TUNING.sim.hz * NET.loopTicksPerStep), () => this.tick(), opts.ticker ?? 'worker');
    const simF = opts.simFactory ? Promise.resolve(opts.simFactory) : loadSimFactory();
    const host = opts.simHost ? Promise.resolve(opts.simHost) : loadAIHost();
    void Promise.all([simF, host]).then(([f, h]) => {
      this.simFactory = f;
      this.simHost = h;
      this.depsReady = true;
      this.runQueuedStart();
    }, (e) => {
      // loadSimFactory/loadAIHost catch their own errors; last resort: a queued start then reports 'sim_failed'
      console.error('[net] loading the Sim or the AI memory host failed', e);
      this.depsReady = true;
      this.runQueuedStart();
    });
  }

  get tickerKind(): Ticker['kind'] { return this.ticker.kind; }
  get paused(): boolean { return this.pausedFlag; }

  private runQueuedStart(): void {
    const q = this.startQueued;
    this.startQueued = null;
    if (q && !this.closed) this.start(q);
  }

  setCode(code: RoomCode): void { this.code = code; this.broadcastLobby(); }
  get playerCount(): number { return this.slots.filter((s) => s.connected).length; }
  get simTime(): number { return this.steps * DT; }

  // ── clock ──
  /** Host clock (s): continuous sim time during a round, wall time since creation in the lobby. After the round has
   *  ended (the debrief) it runs on in wall time from where it was, so RoundResult.reelStartAt is reached. */
  clockS(now = performance.now()): number {
    if (!this.sim) return (now - this.t0) / 1000;
    if (this.simEnded && this.endClock) return this.endClock.s + Math.max(0, now - this.endClock.at) / 1000;
    if (this.hold) return this.steps * DT; // the round waits for its players: the clock stands still
    if (this.pausedFlag) return this.steps * DT + Math.min(this.acc, DT * NET.maxCatchUpSteps);
    return this.steps * DT + Math.min(this.acc + (now - this.lastNow) / 1000, DT * NET.maxCatchUpSteps);
  }

  // ── links ──
  addLocal(link: Link, profile: Profile): void {
    const s: Slot = { id: 'p1', link, local: true, profile: sanitizeProfile(profile), ready: false, role: 'survivor', connected: true, inRound: false, loading: false, lastHeard: performance.now() };
    this.slots.push(s);
    this.bySlotLink.set(link, s);
    link.attach((_ch, d) => this.onMessage(link, d), () => {});
  }

  addLink(link: Link): void {
    if (this.closed) { link.close(); return; }
    this.pending.set(link, performance.now());
    link.attach((_ch, d) => this.onMessage(link, d), (reason) => this.onLinkClosed(link, reason));
  }

  private send(link: Link, m: HostMsg): void { link.send(CHANNEL[m.t], encodeHost(m)); }

  /** host's own ready/profile: applied at once, so host.lobby() is current when setReady/setProfile return */
  setLocal(p: { ready?: boolean; profile?: Profile }): void {
    const s = this.slots.find((x) => x.local);
    if (!s) return;
    if (p.ready !== undefined) s.ready = p.ready;
    if (p.profile !== undefined) s.profile = sanitizeProfile(p.profile);
    this.broadcastLobby();
  }

  private onMessage(link: Link, data: string): void {
    const msg = decodeClient(data);
    if (!msg) { this.stats.malformed++; return; }
    const now = performance.now();
    const slot = this.bySlotLink.get(link);
    if (!slot) { if (msg.t === 'hello' && this.pending.has(link)) this.onHello(link, msg); return; }
    slot.lastHeard = now;
    switch (msg.t) {
      case 'intent': {
        const first = slot.loading;
        slot.loading = false; // its game runs the round: loaded
        const sim = this.sim;
        if (!sim || !slot.inRound || this.simEnded) break;
        if (first) {
          // the Sim learns it before the intent itself; then the round may stop waiting (DECISIONS 22)
          if (sim.markLoaded) this.input(() => sim.markLoaded?.(slot.id));
          this.checkHold(now);
        }
        // applied while the round waits too (look, flashlight; a move is held to the Sim's own budget, which grows
        // only with steps): the Sim stays current with what the player sees
        this.input(() => sim.applyIntent(slot.id, msg.intent));
        break;
      }
      case 'action': {
        const sim = this.sim;
        if (!sim || !slot.inRound || this.simEnded) break;
        // nobody changes the world while somebody else is still on the loading screen
        if (this.hold) { this.stats.heldInputs++; break; }
        this.input(() => sim.applyAction(slot.id, msg.action));
        break;
      }
      case 'ready': slot.ready = msg.ready; this.broadcastLobby(); break;
      case 'profile': slot.profile = sanitizeProfile(msg.profile); this.broadcastLobby(); break;
      case 'ping': this.send(link, { t: 'pong', c: msg.c, s: this.clockS(now), k: this.epoch, l: this.hostLoading }); break;
      case 'leave': this.dropSlot(slot); break;
      case 'hello': break;
    }
  }

  private onHello(link: Link, msg: Extract<ClientMsg, { t: 'hello' }>): void {
    this.pending.delete(link);
    if (msg.version !== PROTOCOL_VERSION) { this.reject(link, 'version_mismatch'); return; }
    const id = this.freeSlotId();
    if (!id) { this.reject(link, 'room_full'); return; }
    const s: Slot = { id, link, local: false, profile: sanitizeProfile(msg.profile), ready: false, role: 'survivor', connected: true, inRound: false, loading: false, lastHeard: performance.now() };
    this.slots.push(s);
    this.slots.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    this.bySlotLink.set(link, s);
    this.send(link, { t: 'welcome', yourId: id, lobby: this.lobbyState(), version: PROTOCOL_VERSION, inRound: this.sim !== null, k: this.epoch });
    this.broadcastLobby(s);
  }

  private reject(link: Link, code: NetErrorCode): void {
    this.send(link, { t: 'reject', code });
    setTimeout(() => link.close(), NET.rejectCloseDelayS * 1000);
  }

  /** A new id for a joiner: the next number of this room, never one handed out before (a lobby pick, a roster or a
   *  reel can never mistake a newcomer for whoever had a number earlier). The room holds net.json maxPlayers seats;
   *  slots of players who left mid-round stay reserved (connected:false) until the round is over. */
  private freeSlotId(): PlayerId | null {
    if (this.slots.length >= NET.maxPlayers) return null;
    return `p${++this.lastIdNum}`;
  }

  private onLinkClosed(link: Link, _reason: LinkCloseReason): void {
    this.pending.delete(link);
    const slot = this.bySlotLink.get(link);
    if (slot) this.dropSlot(slot);
  }

  /** A player leaves (it said so, its link closed, or the host gave up on its silence: `notice`, which it is told
   *  before its link closes, net.json rejectCloseDelayS later). */
  private dropSlot(slot: Slot, notice?: { code: NetErrorCode; detail: string }): void {
    if (!slot.connected || slot.local) return;
    slot.connected = false;
    const link = slot.link;
    slot.link = null;
    if (link) {
      this.bySlotLink.delete(link);
      if (notice) {
        this.send(link, { t: 'reject', code: notice.code, detail: notice.detail });
        setTimeout(() => link.close(), NET.rejectCloseDelayS * 1000);
      } else link.close();
    }
    // the Hunt pick follows its player: gone, it is 'random' again for everyone (the next joiner gets a new id anyway)
    if (this.setupState.monsterPlayer === slot.id) {
      this.setupState.monsterPlayer = 'random';
      console.info(`[net] the picked monster player ${slot.id} left: the monster player is 'random' again`);
    }
    const sim = this.sim;
    if (sim && slot.inRound) {
      // the Sim may answer at once ('spectator', or the round ends when the last survivor left): out now
      if (!this.simEnded) this.input(() => sim.playerLeft(slot.id));
    } else this.slots = this.slots.filter((s) => s !== slot);
    this.checkHold(performance.now()); // a player who leaves while loading is not waited for
    this.broadcastLobby();
  }

  // ── lobby ──
  lobbyState(): LobbyState {
    return {
      code: this.code?.display ?? '',
      // inRound: playing the running round (false: joined after it started, waits in the lobby; always false between rounds)
      players: this.slots.map((s) => ({ id: s.id, name: s.profile.name, outfit: s.profile.outfit, gear: [...s.profile.gear], role: s.role, ready: s.ready, connected: s.connected, inRound: this.sim !== null && s.inRound })),
      ...this.setupState,
      hostId: 'p1',
      inRound: this.sim !== null,
    };
  }

  private broadcastLobby(except?: Slot): void {
    const lobby = this.lobbyState();
    const data = encodeHost({ t: 'lobby', lobby, inRound: this.sim !== null });
    for (const s of this.slots) if (s !== except && s.connected && s.link) s.link.send('rel', data);
    this.onLobby(lobby);
  }

  setup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void {
    const st = this.setupState;
    if (p.mode !== undefined && MODES.includes(p.mode)) st.mode = p.mode;
    if (p.floor !== undefined && FLOORS.includes(p.floor)) st.floor = p.floor;
    if (p.monster !== undefined && MONSTER_KINDS.includes(p.monster)) st.monster = p.monster;
    if (p.monsterPlayer !== undefined) {
      const v = p.monsterPlayer;
      if (v === 'random' || this.pickable(v)) st.monsterPlayer = v;
      else if (PLAYER_ID.test(v)) {
        console.warn(`[net] hostSetup: monsterPlayer ${v} has left the room; the monster player is 'random'`);
        st.monsterPlayer = 'random';
      } else console.warn(`[net] hostSetup: monsterPlayer ${String(v)} ignored (not a player id)`);
    }
    this.broadcastLobby();
  }

  /** A Hunt pick: a player in the room, or one yet to join (an id above every one handed out: scripted runs pick
   *  ?hunter=p2 before p2 has joined). Never an id whose player has left (it is never handed out again). */
  private pickable(id: string): boolean {
    if (!PLAYER_ID.test(id)) return false;
    if (this.slots.some((s) => s.id === id && s.connected)) return true;
    return Number(id.slice(1)) > this.lastIdNum;
  }

  // ── round ──
  start(opts: HostStartOptions = {}): void {
    if (this.closed) return;
    if (this.sim && !this.simEnded) { console.warn('[net] hostStart ignored: a round is running'); return; }
    // DECISIONS 14: one player drives the monster, somebody has to survive
    const connected = this.slots.filter((s) => s.connected).length;
    if (this.setupState.mode === 'hunt' && connected < HUNT_JSON.minPlayers) {
      this.stats.huntRefused++;
      console.warn(`[net] hostStart refused: a hunt round needs ${HUNT_JSON.minPlayers} players, ${connected} connected`);
      this.onError('hunt_needs_players', `a hunt round needs ${HUNT_JSON.minPlayers} players (hunt.json minPlayers), ${connected} connected`);
      return;
    }
    if (!this.depsReady) { this.startQueued = { ...opts }; return; }
    if (!this.simFactory || !this.simHost) { this.simFailed('no Sim implementation: src/sim/sim.ts (export class Sim) is missing or failed to load', null); return; }

    let seed = freshSeed();
    if (opts.seed !== undefined) {
      if (typeof opts.seed === 'number' && Number.isFinite(opts.seed)) seed = Math.trunc(opts.seed) >>> 0;
      else console.warn(`[net] hostStart: seed ${String(opts.seed)} ignored (not a finite number); fresh seed ${seed}`);
    }
    if (opts.floor !== undefined) {
      if (FLOORS.includes(opts.floor)) this.setupState.floor = opts.floor;
      else console.warn(`[net] hostStart: floor ${String(opts.floor)} ignored (not a FloorId); lobby floor ${this.setupState.floor}`);
    }
    const players = this.slots.filter((s) => s.connected);
    const st = this.setupState;
    let monsterId: PlayerId | null = null;
    if (st.mode === 'hunt' && players.length > 0) {
      monsterId = st.monsterPlayer !== 'random' && players.some((p) => p.id === st.monsterPlayer)
        ? st.monsterPlayer
        : new Rng(freshSeed()).pick(players).id;
    }
    const roster: RosterEntry[] = players.map((s) => ({ id: s.id, name: s.profile.name, outfit: s.profile.outfit, gear: [...s.profile.gear], role: s.id === monsterId ? 'monster' : 'survivor' }));
    const start: RoundStart = { seed, floor: st.floor, mode: st.mode, monster: st.monster, roster, solo: this.solo, durationSeconds: TUNING.round.durationSeconds };
    let sim: SimLike, full: FullState, first: ReturnType<SimLike['drainEvents']>;
    try {
      sim = this.simFactory({ start, host: this.simHost });
      full = sim.fullState();
      first = sim.drainEvents();
    } catch (e) {
      this.simFailed('the Sim failed to start', e); // a finished previous round, if any, is closed with phase:lobby
      return;
    }
    if (this.sim) this.resetToLobby(false); // the previous round's debrief ends silently: roundStart follows at once

    this.sim = sim;
    this.simEnded = false;
    this.endClock = null;
    this.pausedFlag = false;
    this.epoch++;
    this.steps = 0;
    this.acc = 0;
    this.snapRate.reset();
    this.lastNow = performance.now();
    for (const s of this.slots) { s.inRound = s.connected; s.loading = s.connected; s.role = s.id === monsterId ? 'monster' : 'survivor'; }
    // DECISIONS 22: nobody's clock runs, and nothing happens, before every player of the round has loaded it
    this.hold = this.holdMaxMs > 0 ? { since: this.lastNow, capMs: this.holdMaxMs, sig: this.waitingIds().join(',') } : null;
    this.broadcastLobby();

    const batches = new Map<Slot, GameEvent[]>();
    for (const s of this.slots) if (s.inRound) batches.set(s, [{ e: 'roundStart', start }, { e: 'full', state: full }]);
    this.collect(first, batches);
    try {
      this.flush(batches);
      this.sendSnapshot();
      this.sendHold(performance.now()); // right behind roundStart + full: who the round waits for (or [] = it runs)
    } catch (e) {
      this.simFailed('the first snapshot or events could not be sent', e);
    }
  }

  /** In-round players whose games have not loaded the round yet (no intent since its roundStart). */
  private waitingIds(): PlayerId[] {
    return this.slots.filter((s) => s.inRound && s.connected && s.loading).map((s) => s.id);
  }

  /** The round's players learn who it waits for ([] = it runs from the clock in `s` now). */
  private sendHold(now: number): void {
    const h = this.hold;
    const msg = encodeHost({
      t: 'hold', k: this.epoch, waiting: h ? this.waitingIds() : [],
      leftS: h ? Math.max(0, h.capMs - (now - h.since)) / 1000 : 0, s: this.clockS(now),
    });
    for (const s of this.slots) if (s.inRound && s.connected && s.link) s.link.send('rel', msg);
  }

  /** DECISIONS 22: the round stops waiting when nobody of it is loading any more (each loaded, or left), or at the cap
   *  (net.json loadHoldMaxS: whoever still loads is left to the Sim's markLoaded protection). The clock then starts
   *  from where it stood (0), with nothing banked. A change in who it waits for is told to the players. */
  private checkHold(now: number): void {
    const h = this.hold;
    if (!h || !this.sim) return;
    const waiting = this.waitingIds();
    if (waiting.length > 0 && now - h.since < h.capMs) {
      const sig = waiting.join(',');
      if (sig !== h.sig) { h.sig = sig; this.sendHold(now); }
      return;
    }
    this.hold = null;
    this.stats.holdMsLast = Math.round(now - h.since);
    this.lastNow = now;
    this.acc = 0;
    if (waiting.length) {
      this.stats.holdCapped++;
      const sim = this.sim;
      const how = sim.startClock ? 'the round clock starts now' : "the Sim keeps its own wait (it has no startClock)";
      console.warn(`[net] round start: ${waiting.join(', ')} still loading after ${secs(now - h.since)} s (net.json loadHoldMaxS ${h.capMs / 1000} s); the session steps the Sim from now on, ${how}; they stay safe until their first intent`);
      if (sim.startClock) this.input(() => sim.startClock?.());
    }
    this.sendHold(now);
  }

  /** Session.roundHold() for the host's own page. */
  holdState(now: number): RoundHold | null {
    const h = this.hold;
    if (!h || !this.sim) return null;
    return { waiting: this.waitingIds(), leftS: Math.max(0, h.capMs - (now - h.since)) / 1000 };
  }

  /** A Sim exception: log it, count it, tell the host's UI ('sim_failed'), and abort a running round to the lobby
   *  (every player gets phase:lobby). The loop never keeps re-throwing on a broken Sim. */
  private simFailed(what: string, e: unknown): void {
    console.error(`[net] ${what}`, e);
    this.stats.simErrors++;
    const detail = e instanceof Error ? `${what}: ${e.message}` : what;
    if (this.sim) this.resetToLobby(true); else this.broadcastLobby();
    this.onError('sim_failed', detail);
  }

  returnToLobby(): void { this.resetToLobby(true); }

  /** Solo / no other player connected (see Session.setPaused). Returns whether paused after the call. */
  setPaused(on: boolean): boolean {
    if (!on) {
      if (this.pausedFlag) { this.pausedFlag = false; this.lastNow = performance.now(); }
      return false;
    }
    if (this.pausedFlag) return true;
    if (!this.sim || this.closed) return false;
    if (this.slots.some((s) => !s.local && s.connected)) return false; // a remote player is here (in the round or waiting)
    // bank the time since the last tick, so the frozen clock is exactly where it was when the player paused
    const now = performance.now();
    this.acc += Math.max(0, (now - this.lastNow) / 1000);
    this.lastNow = now;
    this.pausedFlag = true;
    return true;
  }

  private resetToLobby(announce: boolean): void {
    this.sim = null;
    this.simEnded = false;
    this.endClock = null;
    this.pausedFlag = false;
    this.hold = null;
    this.epoch++;
    this.slots = this.slots.filter((s) => s.connected);
    for (const s of this.slots) { s.ready = false; s.inRound = false; s.loading = false; s.role = 'survivor'; }
    if (announce) {
      const ev = encodeHost({ t: 'ev', k: this.epoch, events: [{ e: 'phase', phase: 'lobby' }] });
      for (const s of this.slots) s.link?.send('rel', ev);
    }
    this.broadcastLobby();
  }

  /** The host's own game is still loading the running round (no intent from the local player yet): its main thread may
   *  stall for seconds, so the pongs tell the players to bear with a silent host (net.json loadSilenceS). */
  get hostLoading(): boolean {
    if (!this.sim || this.simEnded) return false;
    const me = this.slots.find((s) => s.local);
    return !!me && me.inRound && me.loading;
  }

  /** A player's intent / action / leaving into the Sim, then whatever the Sim raised goes out at once. A Sim that
   *  throws on one input is logged and counted (stats.inputErrors); the round goes on. */
  private input(fn: () => void): void {
    try { fn(); } catch (e) { this.stats.inputErrors++; console.error('[net] the Sim threw on a player input', e); }
    this.pump();
  }

  /** Every event the Sim holds goes out now (counted in stats.eventsBetweenSteps: none of them came from a step), and
   *  a round the Sim has ended is closed here (last snapshot, lobby). Safe to call at any time. */
  private pump(): void {
    const sim = this.sim;
    if (!sim) return;
    const batches = new Map<Slot, GameEvent[]>();
    try {
      const drained = sim.drainEvents();
      if (drained.length === 0 && (this.simEnded || !sim.ended)) return;
      this.stats.eventsBetweenSteps += drained.length;
      const ending = sim.ended && !this.simEnded;
      this.collect(drained, batches);
      this.flush(batches);
      if (ending) { this.sendSnapshot(); this.markEnded(); }
    } catch (e) {
      try { this.flush(batches); } catch { /* a Sim event the codec cannot encode */ }
      this.simFailed('the Sim failed between steps', e);
    }
  }

  /** This page did not run for gapMs (a level build, a GC, a stalled tab): nobody was silent meanwhile, whatever they
   *  sent is queued and is handled right after this tick. */
  private creditStall(gapMs: number, now: number): void {
    this.stats.stalls++;
    if (gapMs > this.stats.stallMsMax) this.stats.stallMsMax = Math.round(gapMs);
    for (const s of this.slots) s.lastHeard = Math.min(now, s.lastHeard + gapMs);
    for (const [link, since] of this.pending) this.pending.set(link, Math.min(now, since + gapMs));
  }

  private tick(): void {
    if (this.closed) return;
    const now = performance.now();
    const gap = now - this.lastBeat;
    this.lastBeat = now;
    if (gap >= STALL_MS) this.creditStall(gap, now);
    this.checkTimeouts(now); // may drop a player who was loading: the round then may stop waiting (lastNow = now)
    const sim = this.sim;
    if (!sim) { this.lastNow = now; return; }
    this.checkHold(now); // the cap
    const elapsed = Math.max(0, (now - this.lastNow) / 1000);
    this.lastNow = now;
    // nothing steps (waiting for players, ended, or paused: lastNow keeps moving, so no time piles up), but nothing
    // raised is left behind
    if (this.hold || this.simEnded || this.pausedFlag) { this.pump(); return; }
    this.acc += elapsed;
    let n = 0;
    let snapDue = false;
    const batches = new Map<Slot, GameEvent[]>();
    try {
      while (this.acc >= DT && n < NET.maxCatchUpSteps) {
        this.acc -= DT; // consumed before stepping: a step that throws is not retried forever
        sim.step(DT);
        this.steps++;
        this.stats.steps++;
        n++;
        if (this.snapRate.step()) snapDue = true;
        this.collect(sim.drainEvents(), batches);
        if (sim.ended) break;
      }
      // Events raised BETWEEN steps (an action that ends the round: a hunter's grab, opening an occupied hide
      // spot, the last survivor leaving) must go out too, even on a tick that ran no step. input() already sends
      // them at once; this is the backstop for anything else that raises one outside step().
      const late = sim.drainEvents();
      this.stats.eventsBetweenSteps += late.length;
      this.collect(late, batches);
      if (this.acc >= DT) { const drop = Math.floor(this.acc / DT); this.stats.droppedSteps += drop; this.acc -= drop * DT; }
      if (n > this.stats.maxCatchUp) this.stats.maxCatchUp = n;
      this.flush(batches);
      if (snapDue || sim.ended) this.sendSnapshot();
    } catch (e) {
      // events of the steps that did complete still go out, in order, before phase:lobby (unless encoding them
      // was what threw: flush() drops each batch before encoding it, so nothing is sent twice)
      try { this.flush(batches); } catch { /* a Sim event the codec cannot encode */ }
      this.simFailed(`Sim threw at step ${this.steps + 1}`, e);
      return;
    }
    if (sim.ended) this.markEnded();
  }

  /** The round is over: the host clock goes on in wall time from where it is (see endClockNow), the lobby says so. */
  private markEnded(): void {
    this.endClockNow();
    this.simEnded = true;
    this.hold = null; // a round that ended while it waited (everyone left) waits for nobody
    this.broadcastLobby();
  }

  /** The host clock at the moment the round ends, taken once (by the roundEnd's reelStartAt, or markEnded) while the
   *  clock still runs as sim time: from then on it continues in wall time from that value, with no jump, so the
   *  players' ping/pong clocks stay right and everyone reaches reelStartAt at the same moment. */
  private endClockNow(): number {
    if (!this.endClock) { const now = performance.now(); this.endClock = { s: this.clockS(now), at: now }; }
    return this.endClock.s;
  }

  private recipients(to: 'all' | 'hunter' | PlayerId): Slot[] {
    if (to === 'all') return this.slots.filter((s) => s.inRound && s.connected);
    if (to === 'hunter') return this.slots.filter((s) => s.inRound && s.connected && s.role === 'monster');
    return this.slots.filter((s) => s.id === to && s.inRound && s.connected);
  }

  /** When every player starts the highlight reel (RoundResult.reelStartAt, host clock): the round's end (the
   *  host clock then, which goes on in wall time from there) + the client's end-screen delay + the time the
   *  roundEnd needs to reach everyone (net.json reelStartMarginS; solo: none). */
  private reelStartAt(): number {
    return this.endClockNow() + TUNING.round.endScreenDelayS + (this.solo ? 0 : NET.reelStartMarginS);
  }

  private collect(drained: Array<{ to: 'all' | 'hunter' | PlayerId; ev: GameEvent }>, batches: Map<Slot, GameEvent[]>): void {
    for (const item of drained) {
      const to = item.to;
      let ev = item.ev;
      if (ev.e === 'roundStart') continue; // the session sends roundStart itself, first, to everyone
      if (ev.e === 'roundEnd') ev = { ...ev, result: { ...ev.result, reelStartAt: this.reelStartAt() } };
      for (const s of this.recipients(to)) {
        let b = batches.get(s);
        if (!b) { b = []; batches.set(s, b); }
        b.push(ev);
      }
    }
  }

  private flush(batches: Map<Slot, GameEvent[]>): void {
    for (const [s, events] of batches) {
      batches.delete(s);
      if (!s.link || events.length === 0) continue;
      let data = encodeHost({ t: 'ev', k: this.epoch, events });
      if (data.length > maxRelChars()) data = this.withoutReels(events, data.length);
      if (data.length > this.stats.evCharsMax) this.stats.evCharsMax = data.length;
      s.link.send('rel', data);
      this.stats.eventsSent += events.length;
    }
  }

  /** An 'ev' message over maxRelChars() would be dropped whole by a PeerJS receiver: no roundEnd at all, the player
   *  waits forever. Send the roundEnd without its reel instead (logged, counted); every player gets the same. */
  private withoutReels(events: GameEvent[], chars: number): string {
    this.stats.oversizeEv++;
    const slim = events.map((ev): GameEvent => {
      if (ev.e !== 'roundEnd' || !ev.result.reel) return ev;
      const { reel: _drop, ...result } = ev.result;
      return { ...ev, result };
    });
    const data = encodeHost({ t: 'ev', k: this.epoch, events: slim });
    const what = data.length > maxRelChars() ? 'still over: a PeerJS receiver will drop it' : 'sent without RoundResult.reel';
    console.error(`[net] an 'ev' message of ${chars} chars is over the ${maxRelChars()}-char limit; ${what} (${data.length} chars)`);
    return data;
  }

  private sendSnapshot(): void {
    if (!this.sim) return;
    const data = encodeHost({ t: 'snap', n: ++this.snapSerial, k: this.epoch, snap: this.sim.snapshot() });
    const bytes = wireBytes(data);
    this.stats.snapBytesLast = bytes;
    if (bytes > this.stats.snapBytesMax) this.stats.snapBytesMax = bytes;
    this.stats.snapshotsSent++;
    for (const s of this.slots) if (s.inRound && s.connected && s.link) s.link.send('unrel', data);
  }

  private checkTimeouts(now: number): void {
    for (const [link, since] of this.pending) {
      if (now - since > NET.helloTimeoutS * 1000) { this.pending.delete(link); link.close(); }
    }
    for (const s of this.slots) {
      if (s.local || !s.connected) continue;
      // a player still loading this round, or building its debrief and reel after it, may be silent longer (its main
      // thread compiles and builds for seconds)
      const why = !this.sim ? 'in the lobby' : !s.inRound ? 'waiting for the next round' : s.loading ? 'loading the round' : this.simEnded ? 'after the round (debrief)' : 'playing';
      const limit = this.sim && s.inRound && (s.loading || this.simEnded) ? LOAD_SILENCE_MS : SILENCE_MS;
      const silent = now - s.lastHeard;
      if (silent <= limit) continue;
      this.stats.dropped++;
      this.stats.lastDrop = { id: s.id, silenceMs: Math.round(silent), limitMs: limit, why };
      const detail = `the host heard nothing from ${s.id} for ${secs(silent)} s (limit ${secs(limit)} s while ${why})`;
      console.warn(`[net] dropped ${s.id} (${s.profile.name}): silent for ${secs(silent)} s, limit ${secs(limit)} s while ${why}; it is told ('dropped')`);
      this.dropSlot(s, { code: 'dropped', detail });
    }
  }

  /** 'bye' to everyone, then the links close byeCloseDelayS later, or at once when `now` (the tab is going away: no
   *  timer would run, and a 'bye' queued behind a big roundEnd + reel would never get out, so the players would only
   *  notice at the heartbeat timeout, measured 7.8 s; an immediate close reaches them as a closed connection).
   *  Before the links close, transport.farewell() tells every player over a second path (PeerJS: through the broker),
   *  in case a connection's own close signal is lost (measured once under load: one player of three at 7.9 s). */
  close(now = false): void {
    if (this.closed) return;
    this.closed = true;
    this.ticker.stop();
    const bye = encodeHost({ t: 'bye' });
    const links = [...this.slots.filter((s) => s.connected && s.link && !s.local).map((s) => s.link!), ...this.pending.keys()];
    for (const l of links) l.send('rel', bye);
    const transport = this.transport;
    const shut = () => { transport?.farewell?.(); for (const l of links) l.close(); transport?.close(); };
    if (now) shut(); else setTimeout(shut, NET.byeCloseDelayS * 1000);
  }
}

// ───────────────────────────── client session (every role) ─────────────────────────────

const isBrowser = typeof window !== 'undefined' && typeof window.addEventListener === 'function';

class ClientSession implements Session {
  localId: PlayerId = '';
  private lobbyState: LobbyState = { code: '', players: [], mode: 'coop', floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1', inRound: false };
  private roundActive = false;
  /** this round (epoch): a snapshot or event with phase 'ended' was seen / its roundEnd arrived */
  private roundOver = false;
  private resultSeen = false;
  private epoch = 0;
  private em = new Emitter<SessionEvents>();
  private clock = new ClockSync(NET.clockSamples, NET.clockRttSlackMs, NET.clockJumpMs);
  private lastHeard = performance.now();
  private lastPing = -Infinity;
  /** this page's last heartbeat (a late one = this page did not run: that gap is not the host's silence) */
  private lastBeat = performance.now();
  /** the host's own game is loading the round (from roundStart until a pong says it has loaded): its main thread may
   *  be busy for seconds, silence is tolerated up to net.json loadSilenceS */
  private hostLoading = false;
  /** this page plays the current round (its roundStart came; not a late joiner waiting in the lobby) */
  private myRound = false;
  /** ...and its game has loaded it: an intent went out since that roundStart */
  private selfLoaded = false;
  private roundStartAt = -1;
  /** DECISIONS 22: the round waits for these players (untilMs: page clock when it starts anyway; clockS: the host clock,
   *  standing still meanwhile). From the roundStart on (every round waits) until the host says it runs. */
  private hold: { waiting: PlayerId[]; untilMs: number; clockS: number } | null = null;
  private gone: HostGone | null = null;
  private timer: ReturnType<typeof setInterval>;
  private closedFlag = false;
  private welcomed = false;
  private lastTick = -1;
  private latest: { time: number; recvMs: number } | null = null;
  private joinWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private readonly onPageHide = () => this.closeNow(true);
  private readonly st = { snapshots: 0, snapFirst: -1, snapLast: -1, stale: 0, events: 0, malformed: 0, handlerErrors: 0, joinMs: null as number | null, stalls: 0, stallMsMax: 0 };

  constructor(
    readonly role: 'solo' | 'host' | 'client',
    private link: Link,
    private core: HostCore | null,
    private transport: Transport | null,
    public roomId: string | null,
  ) {
    link.attach((_ch, d) => this.onMessage(d), (reason) => this.onLinkClosed(reason));
    this.timer = setInterval(() => this.heartbeat(), CHECK_MS);
    if (isBrowser && role !== 'solo') window.addEventListener('pagehide', this.onPageHide);
    if (core) {
      this.localId = 'p1';
      this.lobbyState = core.lobbyState();
      this.welcomed = true;
      core.onError = (code, detail) => this.em.emit('error', { code, detail });
      core.onNotice = (code, detail) => this.em.emit('notice', { code, detail });
      core.onLobby = (l) => { this.lobbyState = l; };
    }
  }

  // ── join handshake (remote clients) ──
  join(profile: Profile, t0: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const to = setTimeout(() => this.failJoin(new NetError('timeout', `no welcome within ${NET.helloTimeoutS} s`)), NET.helloTimeoutS * 1000);
      this.joinWaiter = {
        resolve: () => { clearTimeout(to); this.st.joinMs = performance.now() - t0; resolve(); },
        reject: (e) => { clearTimeout(to); reject(e); },
      };
      this.send({ t: 'hello', version: PROTOCOL_VERSION, profile });
    });
  }

  /** joinSession's AbortSignal fired: stop waiting for welcome, close everything, reject with `reason`. */
  cancelJoin(reason: Error): void { if (this.joinWaiter) this.failJoin(reason); else this.shutdown(); }

  private failJoin(e: Error): void {
    const w = this.joinWaiter;
    this.joinWaiter = null;
    this.shutdown();
    w?.reject(e);
  }

  private send(m: ClientMsg): void { if (!this.closedFlag) this.link.send(CHANNEL[m.t], encodeClient(m)); }

  private onMessage(data: string): void {
    const m = decodeHost(data);
    const now = performance.now();
    if (!m) { this.st.malformed++; return; }
    this.lastHeard = now;
    switch (m.t) {
      case 'welcome':
        if (m.version !== PROTOCOL_VERSION) { this.failJoin(new NetError('version_mismatch', `host ${m.version}, here ${PROTOCOL_VERSION}`)); return; }
        this.localId = m.yourId;
        this.lobbyState = m.lobby;
        this.roundActive = m.inRound;
        this.epoch = m.k;
        this.welcomed = true;
        this.joinWaiter?.resolve();
        this.joinWaiter = null;
        this.em.emit('lobby', m.lobby);
        this.ping(now);
        return;
      case 'lobby':
        this.lobbyState = m.lobby;
        this.roundActive = m.inRound;
        this.em.emit('lobby', m.lobby);
        return;
      case 'ev':
        if (m.k !== this.epoch) { this.epoch = m.k; this.lastTick = -1; this.latest = null; this.roundOver = false; this.resultSeen = false; this.myRound = false; this.hold = null; }
        for (const ev of m.events) {
          this.st.events++;
          if (ev.e === 'roundStart') {
            this.roundActive = true; this.hostLoading = true;
            this.myRound = true; this.selfLoaded = false; this.roundStartAt = now;
            // every round waits for its players (DECISIONS 22): the host's 'hold' right behind says for whom / how long
            this.hold = { waiting: ev.start.roster.map((r) => r.id), untilMs: now + NET.loadHoldMaxS * 1000, clockS: 0 };
            this.ping(now);
          } else if (ev.e === 'phase' && ev.phase === 'lobby') { this.roundActive = false; this.hostLoading = false; this.myRound = false; this.hold = null; }
          else if (ev.e === 'phase' && ev.phase === 'ended') { this.roundOver = true; this.hold = null; }
          else if (ev.e === 'roundEnd') { this.roundOver = true; this.resultSeen = true; this.hold = null; }
          this.em.emit('event', ev);
        }
        return;
      case 'hold':
        if (m.k !== this.epoch || !this.myRound || this.roundOver) return;
        if (m.waiting.length) this.hold = { waiting: m.waiting, untilMs: now + m.leftS * 1000, clockS: m.s };
        else if (this.hold) {
          // it runs from m.s now: the clock samples taken while it stood still say nothing about it any more
          this.hold = null;
          this.clock.reset();
          this.latest = { time: m.s, recvMs: now };
          this.ping(now);
        }
        return;
      case 'snap':
        if (m.k !== this.epoch || m.snap.tick <= this.lastTick) { this.st.stale++; return; }
        this.lastTick = m.snap.tick;
        // the last snapshot (unreliable, small) usually overtakes a big roundEnd batch: the round is over, result due
        if (m.snap.phase === 'ended' && this.roundActive) this.roundOver = true;
        this.st.snapshots++;
        if (this.st.snapFirst < 0) this.st.snapFirst = m.n;
        this.st.snapLast = m.n;
        this.latest = { time: m.snap.time, recvMs: now };
        this.em.emit('snapshot', m.snap);
        return;
      case 'pong':
        this.clock.add(m.c, now, m.s, m.k);
        if (m.k >= this.epoch) this.hostLoading = m.l; // an older epoch's pong says nothing about this round
        return;
      case 'reject':
        if (this.joinWaiter) this.failJoin(new NetError(m.code, m.detail));
        else {
          // 'dropped': the host is alive and let this page go (it heard nothing from it): never 'host_left'
          if (m.code === 'dropped') this.noteGone('dropped', now, m.detail);
          else console.warn(`[net] the host closed this player's connection: ${m.code}${m.detail ? ` (${m.detail})` : ''}`);
          this.em.emit('error', { code: m.code, detail: m.detail });
          this.shutdown();
          this.em.emit('closed', { reason: 'kicked', code: m.code });
        }
        return;
      case 'bye':
        this.hostGone('bye', 'host_left');
        return;
    }
  }

  /** How long this page waits for a silent host: tuning.json pingTimeoutS (less the check period); net.json
   *  loadSilenceS while the host's own game loads the round; and loadSilenceS + droppedSilenceS while THIS page is in a
   *  round it has not loaded yet, or has its result (debrief and reel being built, here and on the host; NOT while the
   *  roundEnd is still on its way: a host gone then is reel_lost, found at the normal timeout): the host
   *  tolerates such a page loadSilenceS, so when only one direction of the link is lost its 'dropped' verdict comes
   *  first, and a host busy with its own debrief is not called gone. */
  private silenceLimit(): number {
    let ms = SILENCE_MS;
    if (this.roundActive && this.hostLoading) ms = LOAD_SILENCE_MS;
    if (this.myRound && (!this.selfLoaded || this.resultSeen)) ms = Math.max(ms, CLIENT_LONG_SILENCE_MS);
    return ms;
  }

  /** The first time this page calls the host gone: what it knew then (NetStats.gone), logged. */
  private noteGone(cause: HostGone['cause'], now: number, detail?: string): void {
    if (this.gone) return;
    const g: HostGone = {
      cause, silenceMs: Math.round(now - this.lastHeard), limitMs: this.silenceLimit(), hostLoading: this.hostLoading,
      selfLoading: this.myRound && !this.selfLoaded, roundActive: this.roundActive, roundOver: this.roundOver,
      sinceRoundStartMs: this.myRound ? Math.round(now - this.roundStartAt) : null, stalls: this.st.stalls, stallMsMax: this.st.stallMsMax,
      ...(detail ? { detail } : {}),
    };
    this.gone = g;
    const what = cause === 'dropped' ? 'the host dropped this player (the host is still there)' : `the host is gone (${cause})`;
    const round = !g.roundActive ? 'no round' : g.roundOver ? 'round over' : g.selfLoading ? 'this page still loading the round' : g.hostLoading ? 'host still loading the round' : 'round running';
    console.warn(`[net] ${what}: nothing from it for ${g.silenceMs} ms (silence limit ${g.limitMs} ms); ${round}${g.sinceRoundStartMs !== null ? `, ${g.sinceRoundStartMs} ms after this page's roundStart` : ''}; this page's own stalls ${g.stalls} (longest ${g.stallMsMax} ms)${detail ? `; ${detail}` : ''}`);
  }

  private ping(now: number): void {
    this.lastPing = now;
    this.send({ t: 'ping', c: now });
  }

  private heartbeat(): void {
    if (this.closedFlag) return;
    const now = performance.now();
    const gap = now - this.lastBeat;
    this.lastBeat = now;
    if (gap >= STALL_MS) {
      // this page was not running (a level build, a GC): what the host sent meanwhile is still queued and is handled
      // right after this beat; only the time this page was awake counts as the host's silence
      this.st.stalls++;
      if (gap > this.st.stallMsMax) this.st.stallMsMax = Math.round(gap);
      this.lastHeard = Math.min(now, this.lastHeard + gap);
    }
    if (this.role === 'client' && now - this.lastHeard > this.silenceLimit()) {
      if (this.joinWaiter) this.failJoin(new NetError('timeout', 'host silent'));
      else this.hostGone('silence', 'host_left');
      return;
    }
    if (now - this.lastPing >= NET.pingIntervalS * 1000 - 1) this.ping(now);
  }

  private onLinkClosed(reason: LinkCloseReason): void {
    if (this.joinWaiter) { this.failJoin(new NetError(reason === 'failed' ? 'ice_failed' : 'host_left')); return; }
    this.hostGone(reason === 'failed' ? 'failed' : 'closed', reason === 'failed' ? 'failed' : 'host_left');
  }

  /** The host went away mid-reel: this round is over for this client (a phase 'ended' snapshot/event arrived, or a
   *  chunked message is half-way in while the round runs: the only big one mid-round is the roundEnd with its reel),
   *  but its roundEnd never arrived. Checked before shutdown (a closing PeerLink forgets its partial chunks). */
  private resultLost(): boolean {
    if (!this.roundActive || this.resultSeen) return false;
    return this.roundOver || (this.link.pendingRel?.() ?? 0) > 0;
  }

  private hostGone(cause: HostGone['cause'], reason: 'host_left' | 'failed'): void {
    if (this.closedFlag) return;
    const code: NetErrorCode = this.resultLost() ? 'reel_lost' : reason === 'failed' ? 'ice_failed' : 'host_left';
    this.noteGone(cause, performance.now(), code === 'reel_lost' ? 'the round had ended but its result had not arrived (reel_lost)' : undefined);
    this.shutdown();
    if (this.welcomed) this.em.emit('event', { e: 'hostLeft' });
    this.em.emit('closed', { reason, code });
  }

  private shutdown(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    clearInterval(this.timer);
    if (isBrowser) window.removeEventListener('pagehide', this.onPageHide);
    this.link.close();
    if (this.core) this.core.close();
    else this.transport?.close();
  }

  /** host only: take the core's lobby right away (the loopback copy arrives a microtask later) */
  adoptLobby(l: LobbyState): void { this.lobbyState = l; }

  // ── Session ──
  lobby(): LobbyState { return this.lobbyState; }
  /** Each handler is isolated: one that throws is logged and counted (netStats().handlerErrors); the other handlers
   *  and the rest of the same event batch still run, so state cannot silently diverge after one bad handler. */
  on<K extends keyof SessionEvents>(type: K, fn: (p: SessionEvents[K]) => void): () => void {
    return this.em.on(type, (p) => {
      try { fn(p); } catch (e) { this.st.handlerErrors++; console.error(`[net] session '${String(type)}' handler threw`, e); }
    });
  }
  sendIntent(i: Intent): void {
    if (this.myRound) this.selfLoaded = true; // this page's game runs the round (the host learns it from this intent)
    this.send({ t: 'intent', intent: i });
  }
  sendAction(a: Action): void { this.send({ t: 'action', action: a }); }
  setProfile(p: Profile): void { if (this.core) this.core.setLocal({ profile: p }); else this.send({ t: 'profile', profile: p }); }
  setReady(ready: boolean): void { if (this.core) this.core.setLocal({ ready }); else this.send({ t: 'ready', ready }); }
  hostSetup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void {
    if (this.core) this.core.setup(p); else console.warn('[net] hostSetup on a client session ignored');
  }
  hostStart(opts?: HostStartOptions): void { if (this.core) this.core.start(opts); else console.warn('[net] hostStart on a client session ignored'); }
  setPaused(on: boolean): boolean {
    if (this.core) return this.core.setPaused(on);
    if (on) console.warn('[net] setPaused on a client session ignored');
    return false;
  }
  paused(): boolean { return this.core?.paused ?? false; }
  hostReturnToLobby(): void { if (this.core) this.core.returnToLobby(); else console.warn('[net] hostReturnToLobby on a client session ignored'); }
  /** host only. Over the 'local' transport the link keeps ?net=local (and simulated-condition params) so a second tab
   *  that opens it joins over BroadcastChannel, not the PeerJS broker. */
  joinLink(): string | null {
    if (this.role !== 'host' || !this.core?.code) return null;
    return roomLink(this.core.code.id, undefined, this.core.transport?.kind === 'local' ? localLinkQuery() : '');
  }

  serverTime(): number {
    const now = performance.now();
    if (this.core) return this.core.clockS(now);
    if (this.hold && this.myRound) return this.hold.clockS; // the round waits: its clock stands still
    if (this.clock.currentEpoch === this.epoch) { const t = this.clock.hostTime(now); if (t !== null) return t; }
    return this.latest ? this.latest.time + (now - this.latest.recvMs) / 1000 : 0;
  }

  debugSim(): Sim | null { return (this.core?.sim ?? null) as Sim | null; }
  inRound(): boolean { return this.roundActive; }

  roundHold(): RoundHold | null {
    const now = performance.now();
    if (this.core) return this.core.holdState(now);
    const h = this.hold;
    return h && this.myRound ? { waiting: [...h.waiting], leftS: Math.max(0, h.untilMs - now) / 1000 } : null;
  }

  close(): void { this.closeNow(false); }

  /** tabClosing: pagehide (the host's links close at once, see HostCore.close) */
  private closeNow(tabClosing: boolean): void {
    if (this.closedFlag) return;
    if (!this.core) this.send({ t: 'leave' });
    const link = this.link;
    const transport = this.transport;
    this.closedFlag = true;
    clearInterval(this.timer);
    if (isBrowser) window.removeEventListener('pagehide', this.onPageHide);
    if (this.core) { this.core.close(tabClosing); link.close(); } else setTimeout(() => { link.close(); transport?.close(); }, NET.byeCloseDelayS * 1000);
    this.em.emit('closed', { reason: 'closed' });
  }

  netStats(): NetStats {
    const st = this.st;
    const span = st.snapLast - st.snapFirst + 1;
    const core = this.core;
    return {
      role: this.role,
      transport: this.transport?.kind ?? this.core?.transport?.kind ?? 'loopback',
      roomId: this.roomId,
      rttMs: this.clock.rttMs(),
      clockSamples: this.clock.samples,
      snapshotsReceived: st.snapshots,
      snapshotSerialFirst: st.snapFirst,
      snapshotSerialLast: st.snapLast,
      snapshotLoss: span >= 2 ? 1 - st.snapshots / span : null,
      staleSnapshots: st.stale,
      eventsReceived: st.events,
      malformed: st.malformed,
      handlerErrors: st.handlerErrors,
      joinMs: st.joinMs,
      stalls: st.stalls,
      stallMsMax: st.stallMsMax,
      hostLoading: this.hostLoading,
      clockJumps: this.clock.jumps,
      gone: this.gone ? { ...this.gone } : null,
      unordered: this.link.unordered,
      link: this.link.describe?.() ?? null,
      host: core ? { ticker: core.tickerKind, ...core.stats, lastDrop: core.stats.lastDrop ? { ...core.stats.lastDrop } : null, paused: core.paused, players: core.playerCount, simTime: core.simTime } : null,
    };
  }

  /** ICE round trip of the underlying connection (PeerTransport), seconds. */
  iceRtt(): Promise<number | null> { return this.link.iceRtt?.() ?? Promise.resolve(null); }
}

// ───────────────────────────── factories ─────────────────────────────

function urlNet(): string | null {
  return typeof location !== 'undefined' ? new URLSearchParams(location.search).get('net') : null;
}

/** Query for a join link over the 'local' transport: net=local plus this page's simulated-condition params. */
function localLinkQuery(): string {
  const out = new URLSearchParams({ net: 'local' });
  if (typeof location !== 'undefined') {
    const q = new URLSearchParams(location.search);
    for (const k of ['netLatency', 'netJitter', 'netLoss']) { const v = q.get(k); if (v !== null) out.set(k, v); }
  }
  return out.toString();
}

function abortReason(signal: AbortSignal): Error {
  const r: unknown = signal.reason;
  return r instanceof Error ? r : new DOMException('aborted', 'AbortError');
}

/** p, unless `signal` fires first: then `cleanup` runs and the result rejects with the abort reason. */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, cleanup: () => void): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortReason(signal)); };
    if (signal.aborted) { onAbort(); p.catch(() => {}); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

async function makeTransport(opts: SessionOptions): Promise<Transport> {
  const t = opts.transport ?? (urlNet() === 'local' ? 'local' : 'peer');
  if (typeof t === 'object') return t;
  if (t === 'local') return new LocalTransport(opts.conditions ?? conditionsFromUrl());
  const { PeerTransport } = await import('./peer');
  return new PeerTransport({ turn: opts.turn, broker: opts.broker });
}

function buildHost(role: 'solo' | 'host', profile: Profile, opts: SessionOptions): { core: HostCore; session: ClientSession } {
  const core = new HostCore(role === 'solo', opts);
  const [hostSide, clientSide] = createLinkPair('host', 'p1');
  core.addLocal(hostSide, profile);
  const session = new ClientSession(role, clientSide, core, null, null);
  return { core, session };
}

export function createSoloSession(profile: Profile, opts: Pick<SessionOptions, 'simHost' | 'simFactory' | 'ticker' | 'loadHoldMaxS'> = {}): Session {
  return buildHost('solo', profile, opts).session;
}

export async function createHostSession(profile: Profile, opts: SessionOptions = {}): Promise<Session> {
  if (opts.signal?.aborted) throw abortReason(opts.signal);
  let fixed: RoomCode | null = null;
  if (opts.roomCode !== undefined) {
    const id = normalizeRoomCode(opts.roomCode);
    if (!id) throw new RangeError(`[net] createHostSession: roomCode ${JSON.stringify(opts.roomCode)} is not a room code`);
    fixed = { id, display: displayRoomCode(id) };
  }
  const transport = await makeTransport(opts);
  const { core, session } = buildHost('host', profile, opts);
  core.transport = transport;
  if ('onBroker' in transport) {
    // non-fatal: a notice, never an 'error' (the room keeps running; only new joins wait for the broker)
    (transport as { onBroker: ((up: boolean) => void) | null }).onBroker = (up) => {
      if (up) core.onNotice('broker_back', 'broker reconnected; new players can join again');
      else core.onNotice('broker_lost', 'lost the broker; reconnecting (players in the room stay connected)');
    };
  }
  const tries = fixed ? 1 : NET.hostCodeRetries;
  for (let i = 0; i < tries; i++) {
    const code = fixed ?? makeRoomCode();
    try {
      await abortable(transport.listen(code.id, (link) => core.addLink(link)), opts.signal, () => session.close());
      core.setCode(code);
      session.roomId = code.id;
      session.adoptLobby(core.lobbyState());
      return session;
    } catch (e) {
      if (e instanceof RoomTakenError && !fixed) continue;
      session.close();
      if (opts.signal?.aborted) throw abortReason(opts.signal);
      if (e instanceof RoomTakenError) throw e; // a fixed code someone else holds: the caller asked for exactly this one
      throw e instanceof NetError ? e : new NetError('broker_unreachable', String(e));
    }
  }
  session.close();
  throw new NetError('broker_unreachable', `no free room id after ${NET.hostCodeRetries} tries`);
}

export async function joinSession(code: string, profile: Profile, opts: SessionOptions = {}): Promise<Session> {
  const id = normalizeRoomCode(code);
  if (!id) throw new NetError('room_not_found', `not a room code: ${code}`);
  const t0 = performance.now();
  if (opts.signal?.aborted) throw abortReason(opts.signal);
  const transport = await makeTransport(opts);
  let link: Link;
  try {
    link = await abortable(transport.connect(id), opts.signal, () => transport.close());
  } catch (e) {
    transport.close();
    if (opts.signal?.aborted) throw abortReason(opts.signal);
    throw e instanceof NetError ? e : new NetError('broker_unreachable', String(e));
  }
  const session = new ClientSession('client', link, null, transport, id);
  await abortable(session.join(profile, t0), opts.signal, () => session.cancelJoin(abortReason(opts.signal!)));
  return session;
}
