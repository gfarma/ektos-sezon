import { describe, expect, it } from 'vitest';
import type { DataConnection } from 'peerjs';
import { PeerLink } from './peer';
import { NET } from './protocol';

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
