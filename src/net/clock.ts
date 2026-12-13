// Client-side clock sync with the host by ping/pong: offset = hostClock + rtt/2 − localNow, median of the last N
// samples of the current clock epoch (the host's clock restarts at every round start, which bumps the epoch).

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export class ClockSync {
  private offsets: number[] = []; // host ms − local ms
  private rtts: number[] = [];
  private epoch = -1;
  constructor(private size: number) {}

  /** sentMs/recvMs: local clock at ping send and pong receipt; hostS: host clock (s) when it answered. */
  add(sentMs: number, recvMs: number, hostS: number, epoch: number): void {
    if (epoch !== this.epoch) { this.offsets = []; this.epoch = epoch; }
    const rtt = Math.max(0, recvMs - sentMs);
    this.offsets.push(hostS * 1000 + rtt / 2 - recvMs);
    this.rtts.push(rtt);
    if (this.offsets.length > this.size) this.offsets.shift();
    if (this.rtts.length > this.size) this.rtts.shift();
  }

  get samples(): number { return this.offsets.length; }
  get currentEpoch(): number { return this.epoch; }

  /** Host clock (s) at local time nowMs, or null without a sample in the current epoch. */
  hostTime(nowMs: number): number | null {
    return this.offsets.length ? (nowMs + median(this.offsets)) / 1000 : null;
  }

  /** Median round trip (ms) over the last N pongs, any epoch. */
  rttMs(): number | null { return this.rtts.length ? median(this.rtts) : null; }
}
