// Client-side clock sync with the host by ping/pong: offset = hostClock + rtt/2 − localNow over the last N samples of
// the current clock epoch (the host's clock restarts at every round start, which bumps the epoch). Only samples whose
// round trip is close to the window's smallest count (their median offset): a pong handled late (this tab stalled while
// it was in flight, or it sat behind a burst of queued messages) carries a long round trip and an offset that is off by
// half of it, and is left out. A good sample (round trip close to the best) that disagrees with the estimate by more
// than jumpMs means the host clock itself jumped (a host loop that fell behind drops sim time): the older samples are
// dropped at once instead of outvoting it for half a window.

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export class ClockSync {
  private offsets: number[] = []; // host ms − local ms
  private sampleRtts: number[] = []; // round trip of each offset sample (same index)
  private rtts: number[] = [];
  private epoch = -1;
  /** times the window was restarted because the host clock jumped (diagnostics) */
  jumps = 0;
  /** size: samples kept; rttSlackMs: a sample counts when its round trip is at most rttSlackMs longer than the
   *  window's smallest (the shortest round trips have the least one-way asymmetry, so the best offsets);
   *  jumpMs: a counting sample this far off the estimate restarts the window (the host clock jumped) */
  constructor(private size: number, private rttSlackMs = 20, private jumpMs = 100) {}

  /** sentMs/recvMs: local clock at ping send and pong receipt; hostS: host clock (s) when it answered. */
  add(sentMs: number, recvMs: number, hostS: number, epoch: number): void {
    if (epoch !== this.epoch) { this.offsets = []; this.sampleRtts = []; this.epoch = epoch; }
    const rtt = Math.max(0, recvMs - sentMs);
    const offset = hostS * 1000 + rtt / 2 - recvMs;
    if (this.offsets.length && rtt <= Math.min(...this.sampleRtts) + this.rttSlackMs) {
      const est = this.estimate();
      if (est !== null && Math.abs(offset - est) > this.jumpMs) { this.offsets = []; this.sampleRtts = []; this.jumps++; }
    }
    this.offsets.push(offset);
    this.sampleRtts.push(rtt);
    this.rtts.push(rtt);
    if (this.offsets.length > this.size) { this.offsets.shift(); this.sampleRtts.shift(); }
    if (this.rtts.length > this.size) this.rtts.shift();
  }

  /** Forget the offset samples of the current epoch (the host clock stood still while they were taken: a round that
   *  waited for its players); the next pong starts the window again. Round trips (rttMs) are kept. */
  reset(): void { this.offsets = []; this.sampleRtts = []; }

  get samples(): number { return this.offsets.length; }
  get currentEpoch(): number { return this.epoch; }

  /** host ms − local ms: median offset of the samples whose round trip is within rttSlackMs of the smallest */
  private estimate(): number | null {
    if (!this.offsets.length) return null;
    const limit = Math.min(...this.sampleRtts) + this.rttSlackMs;
    const kept = this.offsets.filter((_, i) => this.sampleRtts[i] <= limit);
    return median(kept);
  }

  /** Host clock (s) at local time nowMs, or null without a sample in the current epoch. */
  hostTime(nowMs: number): number | null {
    const est = this.estimate();
    return est === null ? null : (nowMs + est) / 1000;
  }

  /** Median round trip (ms) over the last N pongs, any epoch. */
  rttMs(): number | null { return this.rtts.length ? median(this.rtts) : null; }
}
