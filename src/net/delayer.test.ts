// Simulated link conditions must never reorder 'rel' (it stands for an ordered, reliable channel), and a close must
// never overtake the data sent before it. Bursts matter: many rel messages planned in the same millisecond, each with
// its own jittered delay, are where per-message timers used to fire out of order.
import { describe, expect, it } from 'vitest';
import { Delayer, LocalTransport, createLinkPair, type Link, type LinkConditions } from './transport';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const COND: LinkConditions = { latencyMs: 15, jitterMs: 20, loss: 0.1, seed: 11 };
const BURSTS = 100;
const PER_BURST = 20;

/** Sends BURSTS × PER_BURST numbered rel messages (bursts 1 ms apart), then closes. Counts what arrives. */
async function burst(tx: Link, rx: Link): Promise<{ got: number[]; inversions: number; closedAfter: number | null }> {
  const got: number[] = [];
  let closedAfter: number | null = null;
  rx.attach((ch, d) => { if (ch === 'rel') got.push(Number(d)); }, () => { closedAfter = got.length; });
  let n = 0;
  for (let b = 0; b < BURSTS; b++) {
    for (let i = 0; i < PER_BURST; i++) tx.send('rel', String(n++));
    await sleep(1);
  }
  tx.close();
  const until = performance.now() + 3000;
  while (closedAfter === null && performance.now() < until) await sleep(20);
  let inversions = 0;
  for (let i = 1; i < got.length; i++) if (got[i] < got[i - 1]) inversions++;
  return { got, inversions, closedAfter };
}

describe('rel ordering under simulated latency + jitter (real timers)', () => {
  it(`createLinkPair: ${BURSTS * PER_BURST} rel messages in bursts arrive complete, in order, before the close`, async () => {
    const [a, b] = createLinkPair('a', 'b', COND);
    const r = await burst(a, b);
    console.log(`[delayer] linkPair: received ${r.got.length}/${BURSTS * PER_BURST}, inversions ${r.inversions}, close after ${r.closedAfter}`);
    expect(r.got.length).toBe(BURSTS * PER_BURST);
    expect(r.inversions).toBe(0);
    expect(r.closedAfter).toBe(BURSTS * PER_BURST);
  });

  it(`LocalTransport (BroadcastChannel): ${BURSTS * PER_BURST} rel messages in bursts arrive complete, in order, before the close`, async () => {
    const host = new LocalTransport(COND);
    let hostLink: Link | null = null;
    await host.listen('ORD123', (l) => { hostLink = l; });
    const client = new LocalTransport({ ...COND, seed: 12 });
    const c = await client.connect('ORD123');
    const until = performance.now() + 1000;
    while (!hostLink && performance.now() < until) await sleep(5);
    const r = await burst(c, hostLink!);
    console.log(`[delayer] local: received ${r.got.length}/${BURSTS * PER_BURST}, inversions ${r.inversions}, close after ${r.closedAfter}`);
    expect(r.got.length).toBe(BURSTS * PER_BURST);
    expect(r.inversions).toBe(0);
    expect(r.closedAfter).toBe(BURSTS * PER_BURST);
    host.close();
    client.close();
    await sleep(100);
  });

  it('Delayer: delivery waits at least the planned delay, rel FIFO even when a later message has a shorter delay', async () => {
    const d = new Delayer();
    const out: string[] = [];
    const t0 = performance.now();
    const at: Record<string, number> = {};
    d.run('rel', 40, () => { out.push('r1'); at.r1 = performance.now() - t0; });
    d.run('rel', 5, () => { out.push('r2'); at.r2 = performance.now() - t0; }); // shorter delay, must still come second
    d.run('unrel', 5, () => { out.push('u1'); at.u1 = performance.now() - t0; }); // unordered: free to go first
    d.run('rel', 0, () => { out.push('r3'); });
    await sleep(120);
    expect(out).toEqual(['u1', 'r1', 'r2', 'r3']);
    expect(at.r1).toBeGreaterThanOrEqual(39);
    expect(at.u1).toBeLessThan(at.r1);
  });

  it('a handler that throws does not stall the rel queue', async () => {
    const d = new Delayer();
    const out: number[] = [];
    const err = console.error;
    console.error = () => {};
    try {
      d.run('rel', 5, () => { throw new Error('boom'); });
      d.run('rel', 5, () => out.push(2));
      d.run('rel', 5, () => out.push(3));
      await sleep(60);
    } finally { console.error = err; }
    expect(out).toEqual([2, 3]);
  });
});
