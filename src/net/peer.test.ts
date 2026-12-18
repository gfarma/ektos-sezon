import { describe, expect, it } from 'vitest';
import type { DataConnection } from 'peerjs';
import { FAREWELL_MSG, PeerLink, PeerTransport, isFarewell } from './peer';
import { NET, maxRelChars } from './protocol';

/** Two fake PeerJS DataConnections wired back to back (string data, in order), no WebRTC. */
function fakePair(): [DataConnection, DataConnection, { sent: string[] }] {
  const log = { sent: [] as string[] };
  const make = () => {
    const handlers: Record<string, Array<(x: unknown) => void>> = {};
    const dc = { readyState: 'connecting', send: () => {}, close: () => {}, onopen: null, onclose: null, onmessage: null };
    return {
      peer: 'remote', handlers, other: null as null | { handlers: Record<string, Array<(x: unknown) => void>> },
      on(ev: string, fn: (x: unknown) => void) { (handlers[ev] ??= []).push(fn); },
      send(d: string) { log.sent.push(d); for (const fn of this.other!.handlers.data ?? []) fn(d); },
      close() {},
      peerConnection: { createDataChannel: () => dc },
    };
  };
  const a = make(), b = make();
  a.other = b; b.other = a;
  return [a as unknown as DataConnection, b as unknown as DataConnection, log];
}

describe('PeerLink rel chunking', () => {
  it('a message far above relChunkChars arrives whole; a surrogate pair on a chunk edge is never split', () => {
    const [ca, cb, log] = fakePair();
    const a = new PeerLink(ca, null), b = new PeerLink(cb, null);
    const got: string[] = [];
    b.attach((ch, d) => { expect(ch).toBe('rel'); got.push(d); }, () => {});
    const C = NET.relChunkChars;
    const emoji = '\uD83D\uDE00';
    // put a surrogate pair exactly across the first chunk edge, plus Greek text throughout
    const head = '{"t":"e","pad":"';
    const pad = 'x'.repeat(C - 1 - (head.length + '","e":"'.length));
    const msg = JSON.stringify({ t: 'e', pad, e: emoji, rest: '\u039A\u039C\u0392'.repeat(20000) });
    expect(msg.indexOf(emoji)).toBe(C - 1); // high surrogate is the last char of a naive first chunk
    a.send('rel', msg);
    a.send('rel', '{"t":"b"}');
    expect(log.sent.length).toBeGreaterThan(3);
    expect(log.sent.every((s) => s.length <= C + 32)).toBe(true);
    for (const s of log.sent.slice(0, -1)) {
      const body = s.slice(s.indexOf('|') + 1);
      const last = body.charCodeAt(body.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false); // no chunk ends on a high surrogate
    }
    expect(got).toEqual([msg, '{"t":"b"}']);
  });
});

describe('PeerLink: bounded reassembly, forgotten when closed', () => {
  const C = NET.relChunkChars;
  /** a raw chunk frame as the sender writes it */
  const frame = (id: string, i: number, n: number, body = 'x') => `~${id},${i},${n}|${body}`;

  it('a host-side link (maxChunks 1) refuses multi-part messages from a client; normal messages still pass', () => {
    const [ca, cb] = fakePair();
    const host = new PeerLink(cb, null, { maxChunks: 1 });
    const got: string[] = [];
    host.attach((_ch, d) => got.push(d), () => {});
    const send = (s: string) => (ca as unknown as { send(d: string): void }).send(s);
    for (let k = 0; k < 1000; k++) send(frame(`a${k}`, 0, 2)); // 1000 half messages: nothing may pile up
    send('{"t":"r","r":true}');
    expect(got).toEqual(['{"t":"r","r":true}']);
    expect(host.chunkDrops).toBe(1000);
    expect(host.describe().chunksPending).toBe(0);
  });

  it('a client-side link keeps at most relMaxPendingChunked partial messages and rejects oversized or malformed frames', () => {
    const [ca, cb] = fakePair();
    const client = new PeerLink(cb, null);
    const got: string[] = [];
    client.attach((_ch, d) => got.push(d), () => {});
    const send = (s: string) => (ca as unknown as { send(d: string): void }).send(s);
    for (let k = 0; k < 50; k++) send(frame(`b${k}`, 0, 3)); // 50 messages that never complete
    expect(client.describe().chunksPending).toBe(NET.relMaxPendingChunked);
    send(frame('big', 0, NET.relMaxChunks + 1)); // more parts than allowed
    send(frame('fat', 0, 2, 'y'.repeat(C + 1))); // a part longer than relChunkChars
    for (const bad of ['~x,1,1|a', '~x,-1,2|a', '~x,0,0|a', '~x,0.5,2|a', '~nobar', '~x,0,2']) send(bad);
    expect(client.describe().chunksPending).toBe(NET.relMaxPendingChunked);
    // a real large message still arrives whole after all that
    const a = new PeerLink(ca, null);
    const msg = JSON.stringify({ t: 'e', pad: 'z'.repeat(3 * C) });
    a.send('rel', msg);
    expect(got).toEqual([msg]);
    // evicted while 50 piled up, + 2 oversized, + 6 malformed, + 1 more evicted to make room for the real message
    expect(client.chunkDrops).toBe(50 - NET.relMaxPendingChunked + 2 + 6 + 1);
  });

  it('onGone runs once when the link is closed (the transport forgets it)', () => {
    const [, cb] = fakePair();
    let gone = 0;
    const l = new PeerLink(cb, null, { onGone: () => gone++ });
    l.close();
    l.close();
    expect(gone).toBe(1);
  });
});

describe("PeerLink: a 'rel' message over the receiver's part limit is never sent", () => {
  it('maxRelChars() chars with a surrogate pair on every chunk edge = exactly relMaxChunks parts, delivered whole; relMaxChunks x relChunkChars + 1 chars are refused at the sender', () => {
    const C = NET.relChunkChars;
    const emoji = '😀';
    // every chunk edge lands on a high surrogate, so every part is cut to C - 1 chars: the worst case
    const unit = 'x'.repeat(C - 3) + emoji; // C - 1 chars
    const worst = ('ab' + unit.repeat(NET.relMaxChunks + 1)).slice(0, maxRelChars());
    expect(worst.length).toBe(maxRelChars());
    const [ca, cb, log] = fakePair();
    const a = new PeerLink(ca, null), b = new PeerLink(cb, null);
    const got: string[] = [];
    b.attach((_ch, d) => got.push(d), () => {});
    a.send('rel', worst);
    const parts = log.sent.length;
    expect(parts).toBe(NET.relMaxChunks);
    expect(got.length).toBe(1);
    expect(got[0] === worst).toBe(true);
    expect(b.describe().chunkDrops).toBe(0);
    // relMaxChunks + 1 parts: the receiver would drop every part, so the sender does not send it
    const over = 'x'.repeat(NET.relMaxChunks * C + 1);
    const err = console.error;
    const logged: string[] = [];
    console.error = (m: string) => { logged.push(String(m)); };
    try { a.send('rel', over); } finally { console.error = err; }
    console.log(`[peer] ${worst.length} chars (worst case) -> ${parts} parts, arrived whole; ${over.length} chars -> not sent (${logged[0]})`);
    expect(log.sent.length).toBe(parts);
    expect(a.describe().oversizeDrops).toBe(1);
    expect(logged.length).toBe(1);
    a.send('rel', '{"t":"b"}'); // the link still works
    expect(got[got.length - 1]).toBe('{"t":"b"}');
  });
});

describe('PeerTransport.farewell (host leaving on purpose)', () => {
  /** a PeerLink whose remote PeerJS id is `peerId` */
  const linkTo = (peerId: string) => {
    const [c] = fakePair();
    (c as unknown as { peer: string }).peer = peerId;
    return new PeerLink(c, null);
  };
  it("hands one farewell per open link to the broker socket, addressed to that player's peer id; nothing without a broker", () => {
    const t = new PeerTransport();
    const sent: unknown[] = [];
    const peer = { destroyed: false, disconnected: false, socket: { send: (m: unknown) => sent.push(m) } };
    const inner = t as unknown as { peer: unknown; links: Set<PeerLink> };
    inner.peer = peer;
    inner.links = new Set([linkTo('client-a'), linkTo('client-b')]);
    expect(t.farewell()).toBe(2);
    expect(sent).toEqual([{ ...FAREWELL_MSG, dst: 'client-a' }, { ...FAREWELL_MSG, dst: 'client-b' }]);
    expect(sent.every((m) => (m as { type: string }).type !== 'LEAVE')).toBe(true); // the PeerServer drops the SENDER on a LEAVE
    expect(t.farewellsSent).toBe(2);
    peer.disconnected = true; // broker gone: the connections' own close is all that is left
    expect(t.farewell()).toBe(0);
    expect(sent.length).toBe(2);
    inner.peer = null;
    expect(t.farewell()).toBe(0);
  });

  it("a player's link closes on its host's farewell as relayed by the broker, and on nothing else", () => {
    const host = 'ektossezon-KMB482';
    const relayed = { ...FAREWELL_MSG, dst: 'me', src: host }; // what the PeerServer delivers (src = the real sender)
    expect(isFarewell(relayed, host)).toBe(true);
    expect(isFarewell({ ...relayed, src: 'ektossezon-ZZZ999' }, host)).toBe(false); // another room's host
    expect(isFarewell({ ...relayed, type: 'LEAVE' }, host)).toBe(false);
    expect(isFarewell({ type: 'CANDIDATE', src: host, payload: { candidate: {}, connectionId: 'dc_1' } }, host)).toBe(false); // a real ICE candidate
    expect(isFarewell({ type: 'CANDIDATE', src: host, payload: null }, host)).toBe(false);
    expect(isFarewell({ ...relayed, payload: { ...FAREWELL_MSG.payload, connectionId: 'dc_1' } }, host)).toBe(false); // marker on a real connection's id
    // the broker only relays a well-formed candidate (anything else made it drop the sender): keep it one
    expect(FAREWELL_MSG.payload.candidate).toEqual({ candidate: '', sdpMid: '0', sdpMLineIndex: 0 });
    expect(isFarewell(null, host)).toBe(false);
    const [c] = fakePair();
    const l = new PeerLink(c, null);
    const closes: string[] = [];
    l.attach(() => {}, (r) => closes.push(r));
    l.remoteFarewell();
    l.remoteFarewell(); // once only
    expect(closes).toEqual(['closed']);
    expect(l.describe().farewellsReceived).toBe(2);
  });
});
