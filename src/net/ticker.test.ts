// startTicker 'worker' kind: the Worker's beat plus a main-thread backup beat (src/net/ticker.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTicker } from './ticker';

/** A stand-in for the inline beat worker: it beats only when the test says so (or never: a starved worker). */
class FakeWorker {
  static last: FakeWorker | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  period = 0;
  terminated = false;
  constructor(_url: string) { FakeWorker.last = this; }
  postMessage(ms: number): void { this.period = ms; }
  terminate(): void { this.terminated = true; }
  beat(): void { if (!this.terminated && this.period > 0) this.onmessage?.({ data: 0 } as MessageEvent); }
}

describe('startTicker (worker kind)', () => {
  const saved = (globalThis as { Worker?: unknown }).Worker;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    FakeWorker.last = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { Worker?: unknown }).Worker = saved;
  });

  it('keeps beating from the main thread while the worker beats never arrive (planted: no backup beat)', () => {
    let calls = 0;
    const t = startTicker(1000 / 60, () => calls++);
    expect(t.kind).toBe('worker');
    vi.advanceTimersByTime(2000); // the worker is starved: not one beat in 2 s
    console.log(`[ticker] starved worker, 2 s: ${calls} calls (period ${(1000 / 60).toFixed(1)} ms)`);
    expect(calls).toBeGreaterThanOrEqual(110); // ~120 at 60 Hz
    t.stop();
  });

  it('both beats drive fn; stop() ends both and terminates the worker', () => {
    let calls = 0;
    const t = startTicker(50, () => calls++);
    const w = FakeWorker.last!;
    expect(w.period).toBe(50);
    w.beat(); w.beat();
    vi.advanceTimersByTime(100); // 2 backup beats
    expect(calls).toBe(4);
    t.stop();
    w.beat();
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(4);
    expect(w.terminated).toBe(true);
    expect(w.period).toBe(0);
  });
});
