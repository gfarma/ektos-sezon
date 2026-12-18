// PeerTransport: WebRTC through PeerJS 1.5 and its free public broker (0.peerjs.com). Host peer id 'ektossezon-<ID>'.
//
// What PeerJS 1.5 really does (node_modules/peerjs/dist/bundler.mjs, Negotiator.startConnection):
//   createDataChannel(label, { ordered: !!options.reliable })  — `reliable:false` only turns OFF ORDERING; with no
//   maxRetransmits/maxPacketLifeTime the channel still retransmits forever. And every DataConnection gets its OWN
//   RTCPeerConnection (own ICE + DTLS handshake). So two PeerJS connections would mean two handshakes per client and
//   still no unreliable channel.
// What we do instead: ONE PeerJS DataConnection labelled 'rel' (reliable:true → ordered + reliable, serialization
// 'raw' so our JSON strings pass untouched), plus a second RTCDataChannel 'unrel' created by BOTH sides on the same
// RTCPeerConnection with { negotiated: true, id: net.json:unrelChannelId, ordered: false, maxRetransmits: 0 }.
// Negotiated channels need no SDP renegotiation and never reach PeerJS's ondatachannel handler.
// Until 'unrel' is open (and if it ever closes), 'unrel' traffic rides on 'rel'.

import Peer, { type DataConnection, type PeerError, type PeerOptions } from 'peerjs';
import { NET, NetError, type Channel } from './protocol';
import { BaseLink, RoomTakenError, type Link, type Transport } from './transport';

export interface PeerTransportOptions {
  /** extra ICE servers (TURN) from the player's settings; Google STUN (net.json:stun) is always included */
  turn?: RTCIceServer[];
  /** PeerJS log level 0..3 */
  debug?: 0 | 1 | 2 | 3;
  /** broker override (self-hosted PeerServer); default = PeerJS cloud */
  broker?: Pick<PeerOptions, 'host' | 'port' | 'path' | 'secure' | 'key'>;
}

type AnyPeerError = PeerError<string>;

/** The host's farewell (Transport.farewell) as a broker message: a well-formed ICE CANDIDATE (an empty end-of-candidates
 *  line) for a connection id no PeerJS connection has, plus our marker. Measured on the public broker: such a CANDIDATE is
 *  relayed to `dst` with every field intact, and the player's PeerJS only files it under that unknown id (no ICE side
 *  effect). Everything else tried made the broker drop the HOST ('Lost connection to server') and relay nothing: LEAVE
 *  (taken as the sender leaving), and CANDIDATE / ANSWER / OFFER / EXPIRE whose payload is not a well-formed candidate. */
export const FAREWELL_CONN_ID = 'ektos-farewell';
export const FAREWELL_MSG = {
  type: 'CANDIDATE',
  payload: { candidate: { candidate: '', sdpMid: '0', sdpMLineIndex: 0 }, type: 'data', connectionId: FAREWELL_CONN_ID, ektosFarewell: 1 },
} as const;
/** A broker message is the farewell of `hostPeerId` (the PeerServer sets src to the real sender, so nobody else can fake it). */
export function isFarewell(m: unknown, hostPeerId: string): boolean {
  const o = m as { type?: unknown; src?: unknown; payload?: { ektosFarewell?: unknown; connectionId?: unknown } | null } | null;
  return !!o && o.type === FAREWELL_MSG.type && o.src === hostPeerId && o.payload?.ektosFarewell === 1 && o.payload.connectionId === FAREWELL_CONN_ID;
}

function mapPeerError(e: AnyPeerError): NetError {
  switch (e.type) {
    case 'peer-unavailable': return new NetError('room_not_found', e.message);
    case 'webrtc': case 'negotiation-failed': case 'connection-closed': case 'browser-incompatible':
      return new NetError('ice_failed', `${e.type}: ${e.message}`);
    default: return new NetError('broker_unreachable', `${e.type}: ${e.message}`);
  }
}

export interface PeerLinkOptions {
  /** most parts one chunked 'rel' message may have (default net.json:relMaxChunks); 1 = no multi-part messages */
  maxChunks?: number;
  /** called once when the link is closed or lost (the transport forgets it) */
  onGone?: () => void;
}

/** exported for tests (chunking) — sessions get it through PeerTransport */
export class PeerLink extends BaseLink {
  readonly remote: string;
  private dc: RTCDataChannel | null = null;
  private unrelOpen = false;
  private chunkSeq = 0;
  /** partial chunked messages, oldest first (Map keeps insertion order); bounded by relMaxPendingChunked */
  private chunks = new Map<string, { parts: string[]; got: number }>();
  private readonly maxChunks: number;
  private onGone: (() => void) | null;
  /** chunk frames refused (too many parts, too many messages in reassembly, malformed) */
  chunkDrops = 0;
  /** 'rel' messages NOT sent because they need more than net.json relMaxChunks parts (the receiver would drop them) */
  oversizeDrops = 0;
  readonly openedAt = performance.now();
  unrelOpenedAt: number | null = null;

  constructor(private conn: DataConnection, private owned: Peer | null, opts: PeerLinkOptions = {}) {
    super();
    this.maxChunks = opts.maxChunks ?? NET.relMaxChunks;
    this.onGone = opts.onGone ?? null;
    this.remote = conn.peer;
    conn.on('data', (d) => { if (typeof d === 'string') this.onRel(d); });
    conn.on('close', () => this.lost('closed'));
    conn.on('iceStateChanged', (s) => { if (s === 'failed' || s === 'closed') this.lost('failed'); });
    conn.on('error', () => { /* followed by close or iceStateChanged */ });
    try {
      const dc = conn.peerConnection.createDataChannel('unrel', { negotiated: true, id: NET.unrelChannelId, ordered: false, maxRetransmits: 0 });
      dc.onopen = () => { this.unrelOpen = true; this.unrelOpenedAt = performance.now(); };
      dc.onclose = () => { this.unrelOpen = false; };
      dc.onmessage = (e: MessageEvent) => { if (typeof e.data === 'string') this.deliver('unrel', e.data); };
      if (dc.readyState === 'open') { this.unrelOpen = true; this.unrelOpenedAt = performance.now(); }
      this.dc = dc;
    } catch (err) {
      console.warn('[net] could not create the unordered channel; unrel traffic will use rel', err);
    }
  }

  get unordered(): boolean { return this.unrelOpen; }

  send(ch: Channel, data: string): void {
    if (!this.isOpen) return;
    this.countSent(data);
    const dc = this.dc;
    if (ch === 'unrel' && dc && this.unrelOpen) {
      // A stale snapshot is worse than none: never let unreliable traffic queue up behind a slow link.
      if (dc.bufferedAmount > NET.unrelMaxBufferedBytes) { this.stats.droppedSim++; return; }
      try { dc.send(data); } catch { this.stats.droppedSim++; }
      return;
    }
    this.sendRel(data);
  }

  /** 'rel' messages above net.json:relChunkChars are split (PeerJS 'raw' does not chunk). Never splits a surrogate pair. */
  private sendRel(data: string): void {
    const C = NET.relChunkChars;
    if (data.length <= C) { this.conn.send(data); return; }
    const parts: string[] = [];
    for (let i = 0; i < data.length;) {
      let j = Math.min(data.length, i + C);
      const c = data.charCodeAt(j - 1);
      if (j < data.length && c >= 0xd800 && c <= 0xdbff) j--;
      parts.push(data.slice(i, j));
      i = j;
    }
    // the far end refuses a message of more than relMaxChunks parts (onRel): sending it would only cost bandwidth
    if (parts.length > NET.relMaxChunks) {
      this.oversizeDrops++;
      console.error(`[net] 'rel' message of ${data.length} chars needs ${parts.length} chunks (limit ${NET.relMaxChunks}); not sent`);
      return;
    }
    const id = (++this.chunkSeq).toString(36);
    parts.forEach((p, i) => this.conn.send(`~${id},${i},${parts.length}|${p}`));
  }

  private onRel(d: string): void {
    if (d.charCodeAt(0) !== 126) { this.deliver('rel', d); return; } // '~' = chunk frame (JSON never starts with it)
    const bar = d.indexOf('|');
    const [id, si, sn] = d.slice(1, bar > 0 && bar <= 40 ? bar : 1).split(',');
    const i = Number(si), n = Number(sn);
    // bounded: a buggy or hostile sender cannot grow this side's memory without limit
    if (bar < 0 || !(Number.isInteger(n) && Number.isInteger(i) && n > 0 && i >= 0 && i < n) || n > this.maxChunks || d.length - bar - 1 > NET.relChunkChars) { this.chunkDrops++; return; }
    let c = this.chunks.get(id);
    if (!c) {
      while (this.chunks.size >= NET.relMaxPendingChunked) { this.chunks.delete(this.chunks.keys().next().value as string); this.chunkDrops++; }
      c = { parts: [], got: 0 };
      this.chunks.set(id, c);
    }
    // count, do not test the array: a sparse array's every() skips the holes (that bug delivered the first chunk alone)
    if (c.parts[i] === undefined) c.got++;
    c.parts[i] = d.slice(bar + 1);
    if (c.got === n) {
      this.chunks.delete(id);
      this.deliver('rel', c.parts.join(''));
    }
  }

  /** The host's farewell arrived through the broker: the host is gone, whatever this connection still says. */
  remoteFarewell(): void { this.farewellsReceived++; this.lost('closed'); }
  farewellsReceived = 0;

  private lost(reason: 'closed' | 'failed'): void {
    if (!this.isOpen) return;
    this.remoteClosed(reason);
    this.dispose();
  }

  private dispose(): void {
    this.chunks.clear();
    try { this.dc?.close(); } catch { /* already closed */ }
    try { this.conn.close(); } catch { /* already closed */ }
    if (this.owned && !this.owned.destroyed) this.owned.destroy();
    const gone = this.onGone;
    this.onGone = null;
    gone?.();
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.dispose();
  }

  /** chunked 'rel' messages part-way in (the session asks when the host goes away: a roundEnd + reel cut off?) */
  pendingRel(): number { return this.chunks.size; }

  /** What the browser actually created (read back, not what we asked for). */
  describe(): Record<string, unknown> {
    const rel = this.conn.dataChannel;
    const pc = this.conn.peerConnection;
    return {
      rel: rel ? { label: rel.label, ordered: rel.ordered, maxRetransmits: rel.maxRetransmits, maxPacketLifeTime: rel.maxPacketLifeTime, id: rel.id, negotiated: rel.negotiated } : null,
      unrel: this.dc ? { label: this.dc.label, ordered: this.dc.ordered, maxRetransmits: this.dc.maxRetransmits, maxPacketLifeTime: this.dc.maxPacketLifeTime, id: this.dc.id, negotiated: this.dc.negotiated, readyState: this.dc.readyState } : null,
      unrelOpenMs: this.unrelOpenedAt === null ? null : this.unrelOpenedAt - this.openedAt,
      sctpMaxMessageSize: pc?.sctp?.maxMessageSize ?? null,
      iceState: pc?.iceConnectionState ?? null,
      chunksPending: this.chunks.size,
      chunkDrops: this.chunkDrops,
      oversizeDrops: this.oversizeDrops,
      farewellsReceived: this.farewellsReceived,
    };
  }

  /** Selected ICE candidate pair round-trip time (s) from WebRTC stats, if the browser reports one. */
  async iceRtt(): Promise<number | null> {
    const pc = this.conn.peerConnection;
    if (!pc) return null;
    const stats = await pc.getStats();
    let rtt: number | null = null;
    stats.forEach((r: { type?: string; state?: string; nominated?: boolean; currentRoundTripTime?: number }) => {
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && typeof r.currentRoundTripTime === 'number') rtt = r.currentRoundTripTime;
    });
    return rtt;
  }
}

export class PeerTransport implements Transport {
  readonly kind = 'peer' as const;
  private peer: Peer | null = null;
  /** open links only: a link removes itself when it closes or is lost */
  private links = new Set<PeerLink>();
  /** connects in flight: close() cancels each (its Peer is destroyed, its promise rejects at once) */
  private connecting = new Set<() => void>();
  private closed = false;
  private reconnectTry = 0;
  /** host only: called when the broker connection drops (no new joins until it is back) and when it returns */
  onBroker: ((up: boolean) => void) | null = null;
  /** host only: farewell messages handed to the broker by farewell() */
  farewellsSent = 0;

  constructor(private opts: PeerTransportOptions = {}) {}

  private peerOptions(): PeerOptions {
    return { ...(this.opts.broker ?? {}), debug: this.opts.debug ?? 0, config: { iceServers: [{ urls: NET.stun }, ...(this.opts.turn ?? [])] } };
  }

  private openPeer(id?: string): Promise<Peer> {
    return new Promise<Peer>((resolve, reject) => {
      const peer = id ? new Peer(id, this.peerOptions()) : new Peer(this.peerOptions());
      const done = () => { clearTimeout(timer); peer.off('open', onOpen); peer.off('error', onErr); };
      const onOpen = () => { done(); resolve(peer); };
      const onErr = (e: AnyPeerError) => {
        done();
        peer.destroy();
        reject(e.type === 'unavailable-id' && id ? new RoomTakenError(id.slice(NET.peerIdPrefix.length)) : mapPeerError(e));
      };
      const timer = setTimeout(() => { done(); peer.destroy(); reject(new NetError('broker_unreachable', `no broker answer in ${NET.brokerTimeoutS} s`)); }, NET.brokerTimeoutS * 1000);
      peer.on('open', onOpen);
      peer.on('error', onErr);
    });
  }

  async listen(roomId: string, onLink: (link: Link) => void): Promise<void> {
    const peer = await this.openPeer(NET.peerIdPrefix + roomId);
    this.peer = peer;
    peer.on('connection', (conn) => {
      if (conn.label !== 'rel') { conn.close(); return; }
      // a client's messages are capped at maxClientMsgChars (< relChunkChars), so a host accepts no multi-part message
      const ready = () => { const link: PeerLink = new PeerLink(conn, null, { maxChunks: 1, onGone: () => this.links.delete(link) }); this.links.add(link); onLink(link); };
      if (conn.open) ready(); else conn.once('open', ready);
    });
    peer.on('error', (e) => { if (e.type !== 'peer-unavailable') console.warn('[net] host peer error', e.type, e.message); });
    peer.on('disconnected', () => {
      if (peer.destroyed) return;
      this.onBroker?.(false);
      const delays = NET.brokerReconnectS;
      const wait = delays[Math.min(this.reconnectTry++, delays.length - 1)];
      setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, wait * 1000);
    });
    peer.on('open', () => { if (this.reconnectTry > 0) { this.reconnectTry = 0; this.onBroker?.(true); } });
  }

  get openLinks(): number { return this.links.size; }

  async connect(roomId: string): Promise<Link> {
    if (this.closed) throw new NetError('timeout', 'transport closed');
    const peer = await this.openPeer();
    if (this.closed) { peer.destroy(); throw new NetError('timeout', 'transport closed'); }
    const conn = peer.connect(NET.peerIdPrefix + roomId, { label: 'rel', reliable: true, serialization: 'raw' });
    return new Promise<Link>((resolve, reject) => {
      let ice: RTCIceConnectionState = 'new';
      let settled = false;
      const finish = (err: NetError | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        peer.off('error', onPeerErr);
        this.connecting.delete(cancel);
        if (!err && this.closed) err = new NetError('timeout', 'transport closed while connecting');
        if (err) { try { conn.close(); } catch { /* not open */ } if (!peer.destroyed) peer.destroy(); reject(err); return; }
        const link: PeerLink = new PeerLink(conn, peer, { onGone: () => this.links.delete(link) });
        this.links.add(link);
        // the host's farewell through the broker (see FAREWELL_MSG); this Peer and its socket die with the link
        const hostPeerId = NET.peerIdPrefix + roomId;
        peer.socket.on('message', (m: unknown) => { if (isFarewell(m, hostPeerId)) link.remoteFarewell(); });
        resolve(link);
      };
      const onPeerErr = (e: AnyPeerError) => finish(mapPeerError(e));
      const cancel = () => finish(new NetError('timeout', 'transport closed while connecting'));
      this.connecting.add(cancel);
      const timer = setTimeout(() => finish(new NetError(ice === 'checking' || ice === 'disconnected' ? 'ice_failed' : 'timeout', `ice=${ice} after ${NET.joinTimeoutS} s`)), NET.joinTimeoutS * 1000);
      peer.on('error', onPeerErr);
      conn.on('open', () => finish(null));
      conn.on('iceStateChanged', (s) => { ice = s; if (s === 'failed') finish(new NetError('ice_failed', 'ice=failed')); });
      conn.on('error', (e) => finish(new NetError('ice_failed', `${e.type}: ${e.message}`)));
    });
  }

  /** Host leaving on purpose (Transport.farewell): FAREWELL_MSG through the broker WebSocket (TCP) to each open link's
   *  player; the PeerServer relays it, and the player's PeerTransport (connect) closes its link to this host, so it
   *  learns at once even if the RTCPeerConnection close never reaches it. Measured: a host's pc.close() under load
   *  (1 MB of reel queued) reached 2 of 3 players in ~0.1 s; the third learned it only at the 7.9 s heartbeat.
   *  Not part of close(): a crash sends nothing. Returns the number of farewells handed to the socket. */
  farewell(): number {
    const peer = this.peer;
    if (!peer || peer.destroyed || peer.disconnected) return 0; // no broker: only the connections' own close is left
    let n = 0;
    for (const l of this.links) {
      try { peer.socket.send({ ...FAREWELL_MSG, dst: l.remote }); n++; } catch (e) { console.warn('[net] farewell to', l.remote, 'failed', e); }
    }
    this.farewellsSent += n;
    return n;
  }

  close(): void {
    this.closed = true;
    for (const l of [...this.links]) l.close();
    this.links.clear();
    for (const cancel of [...this.connecting]) cancel();
    this.connecting.clear();
    if (this.peer && !this.peer.destroyed) this.peer.destroy();
    this.peer = null;
  }
}
