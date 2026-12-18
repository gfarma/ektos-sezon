// Transports carry codec strings between the host and each client over two logical channels:
//   'rel'   reliable + ordered   (hello, actions, lobby, events)
//   'unrel' unordered, no retransmit (intents, snapshots, ping/pong) — a transport without one sends it on 'rel'.
// Implementations:
//   LoopbackTransport  in-process (solo, the host's own client, tests); a shared LoopbackHub lets several sessions meet.
//   LocalTransport     BroadcastChannel('ektos-sezon-<CODE>') between tabs of ONE browser (?net=local), no internet.
//   PeerTransport      PeerJS + WebRTC over the public broker (peer.ts, loaded lazily so PeerJS stays out of solo).
// All three accept LinkConditions to simulate latency, jitter and loss (loss applies to 'unrel' only).

import { Rng, freshSeed } from '../core/rng';
import { NET, NetError, type Channel } from './protocol';

export type TransportKind = 'loopback' | 'local' | 'peer';
export type LinkCloseReason = 'closed' | 'failed';

export interface LinkStats { sentMsgs: number; sentBytes: number; recvMsgs: number; recvBytes: number; droppedSim: number }

export interface Link {
  /** remote endpoint id (diagnostics only) */
  readonly remote: string;
  readonly open: boolean;
  /** true when 'unrel' is a real unordered, no-retransmit channel (false = it rides on 'rel') */
  readonly unordered: boolean;
  send(ch: Channel, data: string): void;
  /** Messages and a remote/failed close are queued until handlers are attached. close() does not call onClose. */
  attach(onMessage: (ch: Channel, data: string) => void, onClose: (reason: LinkCloseReason) => void): void;
  close(): void;
  readonly stats: LinkStats;
  /** diagnostics: what the underlying channels really are (PeerTransport reads them back from the browser) */
  describe?(): Record<string, unknown>;
  /** diagnostics: ICE candidate-pair RTT in seconds (PeerTransport only) */
  iceRtt?(): Promise<number | null>;
  /** 'rel' messages that are part-way in (chunked transports only; others deliver every message whole) */
  pendingRel?(): number;
}

export interface Transport {
  readonly kind: TransportKind;
  /** Host: claim the room id and accept links. Rejects RoomTakenError if the id is in use, NetError otherwise. */
  listen(roomId: string, onLink: (link: Link) => void): Promise<void>;
  /** Client: open a link to the room's host. Rejects NetError. */
  connect(roomId: string): Promise<Link>;
  /** Stop listening and close every link this transport made. */
  close(): void;
  /** Host, right before close() when it leaves on purpose: tell every connected player over a second path, so a player
   *  whose connection-close signal is lost still learns at once (PeerTransport: a message relayed by the broker).
   *  Absent where a close always arrives (LocalTransport: a BroadcastChannel post is delivered whole). Returns how many
   *  players were told. Never called for a crash (there is nobody left to call it). */
  farewell?(): number;
}

/** listen() on an id someone else already holds; the host session retries with a new code. */
export class RoomTakenError extends Error {
  constructor(id: string) { super(`room id taken: ${id}`); this.name = 'RoomTakenError'; }
}

export interface LinkConditions {
  latencyMs?: number; // one way
  jitterMs?: number; // uniform extra delay in [0, jitterMs)
  loss?: number; // 0..1, 'unrel' only
  seed?: number;
}

// ───────────────────────────── base link ─────────────────────────────

export abstract class BaseLink implements Link {
  abstract readonly remote: string;
  abstract readonly unordered: boolean;
  readonly stats: LinkStats = { sentMsgs: 0, sentBytes: 0, recvMsgs: 0, recvBytes: 0, droppedSim: 0 };
  protected isOpen = true;
  private onMessage: ((ch: Channel, data: string) => void) | null = null;
  private onClose: ((reason: LinkCloseReason) => void) | null = null;
  private queue: Array<[Channel, string]> = [];
  private closeReason: LinkCloseReason | null = null;

  get open(): boolean { return this.isOpen; }

  attach(onMessage: (ch: Channel, data: string) => void, onClose: (reason: LinkCloseReason) => void): void {
    this.onMessage = onMessage;
    this.onClose = onClose;
    const q = this.queue;
    this.queue = [];
    for (const [ch, d] of q) onMessage(ch, d);
    if (this.closeReason) onClose(this.closeReason);
  }

  abstract send(ch: Channel, data: string): void;
  abstract close(): void;

  protected deliver(ch: Channel, data: string): void {
    if (!this.isOpen) return;
    this.stats.recvMsgs++;
    this.stats.recvBytes += data.length;
    if (this.onMessage) this.onMessage(ch, data);
    else this.queue.push([ch, data]);
  }

  protected countSent(data: string): void { this.stats.sentMsgs++; this.stats.sentBytes += data.length; }

  /** The remote side went away or the connection failed. */
  protected remoteClosed(reason: LinkCloseReason): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeReason = reason;
    if (this.onClose) this.onClose(reason);
  }
}

// ───────────────────────────── condition shaper ─────────────────────────────

/** Simulated conditions, split in two halves: the SENDER decides loss and delay (plan); the RECEIVER waits the delay
 *  (Delayer), so a message already sent survives its sender closing (a tab that closes still gets its 'bye' out). */
export class Shaper {
  private rng: Rng;
  private delayer = new Delayer();
  constructor(private c: LinkConditions = {}) { this.rng = new Rng(c.seed ?? freshSeed()); }
  /** Delay in ms for one message, or null if it is lost ('unrel' only). */
  plan(ch: Channel): number | null {
    if (ch === 'unrel' && this.c.loss && this.rng.next() < this.c.loss) return null;
    return (this.c.latencyMs ?? 0) + (this.c.jitterMs ? this.rng.float(0, this.c.jitterMs) : 0);
  }
  /** plan + deliver in one place (in-process links). Returns false if the message was dropped. */
  run(ch: Channel, fn: () => void): boolean {
    const d = this.plan(ch);
    if (d === null) return false;
    this.delayer.run(ch, d, fn);
    return true;
  }
}

/** Receiver half: runs fn after delayMs. Always async.
 *  'rel' goes through ONE FIFO queue with a single pending timer: each message is delivered at max(its own due time,
 *  the previous delivery), so it can never overtake an earlier one. (One setTimeout per message did reorder: timer
 *  delays are truncated to whole ms and computed from slightly different "now"s, so two messages due at the same
 *  instant fired in either order — measured 24 inversions in 2000 bursty messages.)
 *  'unrel' gets its own timer per message: reordering is what an unordered channel may do. */
export class Delayer {
  private rel: Array<{ at: number; fn: () => void }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private microPending = false;

  run(ch: Channel, delayMs: number, fn: () => void): void {
    if (ch === 'unrel') {
      if (delayMs <= 0) queueMicrotask(() => Delayer.call(fn));
      else setTimeout(() => Delayer.call(fn), delayMs);
      return;
    }
    const now = performance.now();
    const prev = this.rel.length ? this.rel[this.rel.length - 1].at : -Infinity;
    this.rel.push({ at: Math.max(now + Math.max(0, delayMs), prev), fn });
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null || this.microPending || this.rel.length === 0) return;
    const wait = this.rel[0].at - performance.now();
    if (wait <= 0) {
      this.microPending = true;
      queueMicrotask(() => { this.microPending = false; this.drain(); });
    } else {
      this.timer = setTimeout(() => { this.timer = null; this.drain(); }, Math.ceil(wait));
    }
  }

  private drain(): void {
    const now = performance.now();
    while (this.rel.length && this.rel[0].at <= now) Delayer.call(this.rel.shift()!.fn);
    this.schedule();
  }

  /** A throwing receiver must not stall the queue behind it. */
  private static call(fn: () => void): void {
    try { fn(); } catch (e) { console.error('[net] message handler threw', e); }
  }
}

// ───────────────────────────── in-process loopback ─────────────────────────────

class PairLink extends BaseLink {
  readonly unordered = true;
  peer: PairLink | null = null;
  /** test hook: true = silently drop everything both ways (a host tab that froze or lost its network) */
  severed = false;
  constructor(readonly remote: string, private shaper: Shaper) { super(); }
  send(ch: Channel, data: string): void {
    if (!this.isOpen || this.severed) return;
    this.countSent(data);
    const peer = this.peer;
    if (!this.shaper.run(ch, () => { if (peer && !peer.severed) peer.recv(ch, data); })) this.stats.droppedSim++;
  }
  recv(ch: Channel, data: string): void { this.deliver(ch, data); }
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    const peer = this.peer;
    if (peer && !this.severed) this.shaper.run('rel', () => peer.gone());
  }
  gone(): void { this.remoteClosed('closed'); }
}

/** Two connected in-process links. Delivery is always asynchronous (microtask or timer), never re-entrant. */
export function createLinkPair(aName = 'a', bName = 'b', cond: LinkConditions = {}): [Link & { severed: boolean }, Link & { severed: boolean }] {
  const a = new PairLink(bName, new Shaper(cond));
  const b = new PairLink(aName, new Shaper({ ...cond, seed: cond.seed === undefined ? undefined : cond.seed + 1 }));
  a.peer = b;
  b.peer = a;
  return [a, b];
}

export class LoopbackHub {
  readonly rooms = new Map<string, (link: Link) => void>();
  readonly links: Array<Link & { severed: boolean }> = [];
}

export class LoopbackTransport implements Transport {
  readonly kind = 'loopback' as const;
  private listening: string | null = null;
  private mine: Link[] = [];
  private n = 0;
  private closed = false;
  constructor(readonly hub: LoopbackHub = new LoopbackHub(), private cond: LinkConditions = {}) {}

  async listen(roomId: string, onLink: (link: Link) => void): Promise<void> {
    if (this.hub.rooms.has(roomId)) throw new RoomTakenError(roomId);
    this.hub.rooms.set(roomId, (l) => { this.mine.push(l); onLink(l); });
    this.listening = roomId;
  }

  async connect(roomId: string): Promise<Link> {
    await Promise.resolve();
    if (this.closed) throw new NetError('timeout', 'transport closed while connecting');
    const accept = this.hub.rooms.get(roomId);
    if (!accept) throw new NetError('room_not_found', roomId);
    const [host, client] = createLinkPair('host', `c${++this.n}`, this.cond);
    this.hub.links.push(host, client);
    this.mine.push(client);
    queueMicrotask(() => accept(host));
    return client;
  }

  close(): void {
    this.closed = true;
    if (this.listening) this.hub.rooms.delete(this.listening);
    this.listening = null;
    for (const l of this.mine) l.close();
    this.mine = [];
  }
}

// ───────────────────────────── BroadcastChannel (tabs of one browser) ─────────────────────────────

type BcMsg =
  | { k: 'probe'; f: string } // a would-be host asks whether the room is taken
  | { k: 'here'; f: string; o: string } // ...and the current host answers
  | { k: 'syn'; f: string } // client → host: open a link
  | { k: 'ack'; f: string; o: string } // host → client: link open
  | { k: 'd'; f: string; o: string; c: Channel; d: string; w: number } // data; w = simulated delay the receiver waits
  | { k: 'fin'; f: string; o: string; w: number }; // close

const uid = () => new Rng(freshSeed()).nextU32().toString(36) + new Rng(freshSeed()).nextU32().toString(36);

class LocalLink extends BaseLink {
  readonly unordered = true;
  private rx = new Delayer();
  constructor(readonly remote: string, private me: string, private bc: BroadcastChannel, private shaper: Shaper, private onClosed: () => void) { super(); }
  send(ch: Channel, data: string): void {
    if (!this.isOpen) return;
    this.countSent(data);
    const w = this.shaper.plan(ch);
    if (w === null) { this.stats.droppedSim++; return; }
    this.post({ k: 'd', f: this.me, o: this.remote, c: ch, d: data, w });
  }
  private post(m: BcMsg): void { try { this.bc.postMessage(m); } catch { /* channel closed */ } }
  recv(ch: Channel, data: string, w: number): void { this.rx.run(ch, w, () => this.deliver(ch, data)); }
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.post({ k: 'fin', f: this.me, o: this.remote, w: this.shaper.plan('rel') ?? 0 });
    this.onClosed();
  }
  finReceived(w: number): void { this.rx.run('rel', w, () => { this.remoteClosed('closed'); this.onClosed(); }); }
}

export class LocalTransport implements Transport {
  readonly kind = 'local' as const;
  private channels: BroadcastChannel[] = [];
  private links = new Set<LocalLink>();
  /** connects still waiting for an 'ack': close() cancels them (no syn is ever posted to a closed channel) */
  private connecting = new Set<() => void>();
  constructor(private cond: LinkConditions = {}) {}

  private open(roomId: string): BroadcastChannel {
    const bc = new BroadcastChannel(NET.localChannelPrefix + roomId);
    this.channels.push(bc);
    return bc;
  }

  async listen(roomId: string, onLink: (link: Link) => void): Promise<void> {
    const me = `h${uid()}`;
    const bc = this.open(roomId);
    // Is somebody already hosting this id in another tab?
    const taken = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => { bc.onmessage = null; resolve(false); }, NET.localProbeS * 1000);
      bc.onmessage = (e: MessageEvent<BcMsg>) => { if (e.data.k === 'here' && e.data.o === me) { clearTimeout(t); resolve(true); } };
      bc.postMessage({ k: 'probe', f: me } satisfies BcMsg);
    });
    if (taken) { bc.close(); throw new RoomTakenError(roomId); }
    const byRemote = new Map<string, LocalLink>();
    bc.onmessage = (e: MessageEvent<BcMsg>) => {
      const m = e.data;
      if (m.k === 'probe') { bc.postMessage({ k: 'here', f: me, o: m.f } satisfies BcMsg); return; }
      if (m.k === 'syn') {
        if (!byRemote.has(m.f)) {
          const link = new LocalLink(m.f, me, bc, new Shaper(this.cond), () => { byRemote.delete(m.f); this.links.delete(link); });
          byRemote.set(m.f, link);
          this.links.add(link);
          onLink(link);
        }
        bc.postMessage({ k: 'ack', f: me, o: m.f } satisfies BcMsg);
        return;
      }
      if (m.k === 'd' && m.o === me) byRemote.get(m.f)?.recv(m.c, m.d, m.w);
      else if (m.k === 'fin' && m.o === me) byRemote.get(m.f)?.finReceived(m.w);
    };
  }

  async connect(roomId: string): Promise<Link> {
    const me = `c${uid()}`;
    const bc = this.open(roomId);
    return new Promise<Link>((resolve, reject) => {
      let link: LocalLink | null = null;
      const syn = () => { try { bc.postMessage({ k: 'syn', f: me } satisfies BcMsg); } catch { /* closed */ } };
      const retry = setInterval(syn, NET.localSynRetryS * 1000);
      const giveUp = (err: NetError) => {
        clearInterval(retry);
        clearTimeout(timeout);
        this.connecting.delete(cancel);
        bc.onmessage = null;
        bc.close();
        reject(err);
      };
      const cancel = () => giveUp(new NetError('timeout', 'transport closed while connecting'));
      this.connecting.add(cancel);
      const timeout = setTimeout(() => giveUp(new NetError('room_not_found', `no host answered on ${NET.localChannelPrefix}${roomId} within ${NET.localJoinTimeoutS} s`)), NET.localJoinTimeoutS * 1000);
      bc.onmessage = (e: MessageEvent<BcMsg>) => {
        const m = e.data;
        if (m.k === 'ack' && m.o === me && !link) {
          clearInterval(retry);
          clearTimeout(timeout);
          this.connecting.delete(cancel);
          const l = new LocalLink(m.f, me, bc, new Shaper(this.cond), () => { this.links.delete(l); bc.close(); });
          link = l;
          this.links.add(l);
          resolve(l);
        } else if (link && m.f === link.remote && m.k === 'd' && m.o === me) link.recv(m.c, m.d, m.w);
        else if (link && m.f === link.remote && m.k === 'fin' && m.o === me) link.finReceived(m.w);
      };
      syn();
    });
  }

  close(): void {
    for (const cancel of [...this.connecting]) cancel();
    for (const l of [...this.links]) l.close();
    this.links.clear();
    // let queued 'fin' messages go out before the channels close
    const chans = this.channels;
    this.channels = [];
    setTimeout(() => { for (const c of chans) c.close(); }, NET.localCloseGraceS * 1000 + (this.cond.latencyMs ?? 0) + (this.cond.jitterMs ?? 0));
  }
}

/** LinkConditions from the page URL (?netLatency=40&netJitter=20&netLoss=0.05), for manual tests with ?net=local. */
export function conditionsFromUrl(search: string = typeof location !== 'undefined' ? location.search : ''): LinkConditions {
  const q = new URLSearchParams(search);
  const n = (k: string) => { const v = Number(q.get(k)); return Number.isFinite(v) && v > 0 ? v : undefined; };
  return { latencyMs: n('netLatency'), jitterMs: n('netJitter'), loss: n('netLoss') };
}
