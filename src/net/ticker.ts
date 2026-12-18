// Periodic callback for the host's fixed-step loop.
// Browsers throttle main-thread timers in hidden tabs (Chrome: ≥ 1 s per wake-up), which would turn a 30 Hz sim into
// slow motion for everyone when the host alt-tabs. A dedicated Worker's timers are not throttled that way, so when
// Worker exists the beat comes from a tiny inline worker; otherwise (Node, tests) from setInterval.
// The worker kind ALSO runs a main-thread setInterval at the same period: on a loaded machine the worker's beats can
// stop arriving while the main thread itself runs on time (measured: a host dropped 72 Sim steps, ~2.4 s, while its
// main thread never stalled for 250 ms), and then the main-thread beat keeps the loop going; in a hidden tab it is the
// other way round. fn must tolerate extra calls: the host loop steps by elapsed time, so a second beat steps nothing more.

export interface Ticker { readonly kind: 'worker' | 'interval'; stop(): void }

const WORKER_SRC = 'let h=0;onmessage=(e)=>{clearInterval(h);if(e.data>0)h=setInterval(()=>postMessage(0),e.data)}';

export function startTicker(periodMs: number, fn: () => void, prefer: 'worker' | 'interval' = 'worker'): Ticker {
  if (prefer === 'worker' && typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
    try {
      const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
      const w = new Worker(url);
      URL.revokeObjectURL(url);
      w.onmessage = () => fn();
      w.postMessage(periodMs);
      const backup = setInterval(fn, periodMs);
      return { kind: 'worker', stop: () => { clearInterval(backup); w.postMessage(0); w.terminate(); } };
    } catch {
      // fall through to setInterval (e.g. a CSP that forbids blob: workers)
    }
  }
  const h = setInterval(fn, periodMs);
  return { kind: 'interval', stop: () => clearInterval(h) };
}

/** Fires on `ratio` of the calls to step(), spread evenly and exact on average (ratio = snapshotHz / sim hz):
 *  0.5 → every 2nd step; 2/3 → 1,2,1,2… steps apart (20 Hz at 30 Hz), never silently rounded to another rate. */
export class RateDivider {
  private acc = 0;
  private readonly ratio: number;
  constructor(ratio: number) { this.ratio = Math.min(1, Math.max(0, ratio)); }
  step(): boolean {
    this.acc += this.ratio;
    if (this.acc >= 1 - 1e-9) { this.acc -= 1; return true; }
    return false;
  }
  reset(): void { this.acc = 0; }
}
