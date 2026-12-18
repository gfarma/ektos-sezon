// SnapshotInterpolator: renders remote entities a fixed delay behind the server.
// render time = serverTime − interpDelayMs. Between the two snapshots around render time: positions lerp, yaw/pitch
// take the shortest arc, every discrete field comes from the NEWER snapshot. Past the newest snapshot: extrapolate
// along the last velocity for at most net.json:extrapolateMaxMs, then hold.
//
// Server time: by default estimated from arrivals (max over a window of snapshot.time − receive time), i.e. "the
// delay behind the newest snapshot" (SPEC Netcode). When sim time falls behind for good (a paused solo round, a host
// stall longer than maxCatchUpSteps, a lasting rise in latency) every arrival comes in late against that estimate, and
// the stale estimate would render ahead of every snapshot, holding all remote entities still until the window had
// cycled (measured 1.9 s). So a run of late arrivals (each net.json:interpClockLateS or more behind the estimate) that
// lasts interpClockConfirmS of local time with no on-time arrival in between rebuilds the window from that run.
// A stall on the RECEIVING side does not qualify: the snapshots queued behind it are handled within a few ms of each
// other and the next one is on time again, so the clock is left alone (no rewind of every remote entity).
// Pass `clock` (local ms → server ms) to use another estimate, e.g. `{ clock: () => session.serverTime() * 1000 }`
// (ping/pong clock sync).
//
// Allocation: sample(now) returns fresh Maps and fresh blended entity objects (safe to keep). For a per-frame hot
// path pass a caller-owned output, sample(now, out) with out = createInterpSample(): its Maps are cleared and refilled
// and each blended entity is one pooled object per id, rewritten in place until a newer snapshot replaces it (so
// objects are made at the snapshot rate, not the frame rate) — but every object in `out` may be overwritten by the
// next sample(…, out) call (copy what must outlive the frame).

import { TUNING } from '../core/config';
import type { EntityId, MonsterSnap, PlayerId, PlayerSnap, Snapshot, Vec3 } from '../sim/types';
import { NET } from './protocol';

export interface InterpOptions {
  delayMs?: number;
  extrapolateMs?: number;
  /** local ms (performance.now()) → server ms. Default: arrival-based estimate. */
  clock?: (localMs: number) => number;
}

export type InterpMode = 'empty' | 'interp' | 'extrap' | 'hold' | 'early';

export interface InterpSample {
  players: Map<PlayerId, PlayerSnap>;
  monsters: Map<EntityId, MonsterSnap>;
  latest: Snapshot | null;
  /** server seconds that were rendered */
  renderTime: number;
  /** interp = bracketed; extrap = past newest (≤ extrapolateMs); hold = past the extrapolation limit; early = before oldest */
  mode: InterpMode;
}

const TAU = Math.PI * 2;
/** Shortest signed angle from a to b, in (-pi, pi]. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d <= -Math.PI) d += TAU;
  return d;
}
/** Wrap to (-pi, pi]. */
export function wrapAngle(a: number): number { return angleDelta(0, a); }
export function lerpAngle(a: number, b: number, f: number): number { return wrapAngle(a + angleDelta(a, b) * f); }

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
const lerpV = (a: Vec3, b: Vec3, f: number): Vec3 => ({ x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), z: lerp(a.z, b.z, f) });
const lerpInto = (o: Vec3, a: Vec3, b: Vec3, f: number): Vec3 => { o.x = lerp(a.x, b.x, f); o.y = lerp(a.y, b.y, f); o.z = lerp(a.z, b.z, f); return o; };
const dist2 = (a: Vec3, b: Vec3) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
/** Entity with this id in `list`; entity order is stable between snapshots, so index `hint` almost always hits. */
function byId<T extends { id: string }>(list: readonly T[], id: string, hint: number): T | undefined {
  const h = list[hint];
  if (h && h.id === id) return h;
  for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return undefined;
}

/** A reusable output for SnapshotInterpolator.sample(now, out). */
export function createInterpSample(): InterpSample {
  return { players: new Map(), monsters: new Map(), latest: null, renderTime: 0, mode: 'empty' };
}

/** Windowed max of (server ms − local receive ms): the least-delayed arrival defines "now" on the server clock.
 *  A run of late arrivals lasting confirmMs of local time (no on-time arrival in between) replaces the window. */
class ArrivalClock {
  private ring: number[] = [];
  private at = 0;
  /** offsets of the current run of late arrivals, and the local time the run began */
  private late: number[] = [];
  private lateSince = 0;
  constructor(private size: number) {}
  private max(): number {
    let m = -Infinity;
    for (const x of this.ring) if (x > m) m = x;
    return m;
  }
  /** Returns true when this arrival rebuilt the window (the run of late arrivals it ends lasted confirmMs). */
  add(serverMs: number, recvMs: number, lateMs: number, confirmMs: number): boolean {
    const o = serverMs - recvMs;
    if (this.ring.length > 0) {
      if (o <= this.max() - lateMs) {
        if (this.late.length === 0) this.lateSince = recvMs;
        this.late.push(o);
        if (recvMs - this.lateSince >= confirmMs) {
          this.ring = this.late.slice(-this.size);
          this.at = 0;
          this.late = [];
          return true;
        }
      } else if (this.late.length > 0) this.late = [];
    }
    if (this.ring.length < this.size) this.ring.push(o);
    else { this.ring[this.at] = o; this.at = (this.at + 1) % this.size; }
    return false;
  }
  reset(): void { this.ring = []; this.at = 0; this.late = []; }
  toServer(localMs: number): number | null {
    return this.ring.length === 0 ? null : localMs + this.max();
  }
}

export class SnapshotInterpolator {
  readonly delayMs: number;
  readonly extrapolateMs: number;
  private buf: Snapshot[] = []; // sorted by time, unique ticks
  private clock: ((localMs: number) => number) | null;
  private arrival = new ArrivalClock(NET.interpClockWindow);
  /** blended entities handed out through sample(now, out), one per id. While the bracketing snapshot entity (`src`)
   *  stays the same (several frames at 60 fps vs 15 Hz snapshots) only pos/yaw/pitch are rewritten; a new `src`
   *  makes one fresh object (a spread copy is ~8x cheaper than Object.assign onto an old one, measured). */
  private poolP = new Map<PlayerId, PlayerSnap>();
  private poolM = new Map<EntityId, MonsterSnap>();
  private srcP = new Map<PlayerId, PlayerSnap>();
  private srcM = new Map<EntityId, MonsterSnap>();
  /** counters for diagnostics */
  readonly stats = { pushed: 0, dropped: 0, resets: 0, clockResets: 0 };

  constructor(opts: InterpOptions = {}) {
    this.delayMs = opts.delayMs ?? TUNING.net.interpDelayMs;
    this.extrapolateMs = opts.extrapolateMs ?? NET.extrapolateMaxMs;
    this.clock = opts.clock ?? null;
  }

  reset(): void {
    this.buf = [];
    this.arrival.reset();
    this.poolP.clear(); this.poolM.clear(); this.srcP.clear(); this.srcM.clear();
    this.stats.resets++;
  }

  push(s: Snapshot, recvMs: number): void {
    const newest = this.buf[this.buf.length - 1];
    // A new round restarts sim time at 0: start over instead of treating it as ancient.
    if (newest && s.time < newest.time - NET.interpNewRoundBackS) this.reset();
    if (this.arrival.add(s.time * 1000, recvMs, NET.interpClockLateS * 1000, NET.interpClockConfirmS * 1000)) this.stats.clockResets++;
    let i = this.buf.length;
    while (i > 0 && this.buf[i - 1].time > s.time) i--;
    if (i > 0 && this.buf[i - 1].tick === s.tick) { this.stats.dropped++; return; }
    if (i === 0 && this.buf.length >= NET.interpBufferSize) { this.stats.dropped++; return; }
    this.buf.splice(i, 0, s);
    if (this.buf.length > NET.interpBufferSize) this.buf.shift();
    this.stats.pushed++;
  }

  /** Server time (ms) that corresponds to local time nowMs, or null before the first snapshot. */
  serverMs(nowMs: number): number | null {
    return this.clock ? this.clock(nowMs) : this.arrival.toServer(nowMs);
  }

  /** Interpolated view at local time nowMs. With `out` (createInterpSample()) nothing is allocated: out's Maps are
   *  refilled and blended entities are pooled — valid until the next sample(…, out) call. */
  sample(nowMs: number, out?: InterpSample): InterpSample {
    const r = out ?? createInterpSample();
    const pooled = out !== undefined;
    r.players.clear();
    r.monsters.clear();
    const n = this.buf.length;
    const server = this.serverMs(nowMs);
    if (n === 0 || server === null) return this.done(r, null, 0, 'empty');
    const t = (server - this.delayMs) / 1000;
    const latest = this.buf[n - 1];

    if (t <= this.buf[0].time) {
      for (const p of this.buf[0].players) r.players.set(p.id, p);
      for (const m of this.buf[0].monsters) r.monsters.set(m.id, m);
      return this.done(r, latest, t, 'early');
    }

    if (t >= latest.time) {
      const ahead = t - latest.time;
      const ext = Math.min(ahead, this.extrapolateMs / 1000);
      const prev = n >= 2 ? this.buf[n - 2] : null;
      const span = prev ? latest.time - prev.time : 0;
      const f = span > 0 ? 1 + ext / span : 1; // f > 1 extrapolates along prev → latest
      this.blend(prev, latest, f, r, pooled);
      // drop history that can no longer be needed
      while (this.buf.length > 2) this.buf.shift();
      return this.done(r, latest, t, ahead > this.extrapolateMs / 1000 ? 'hold' : 'extrap');
    }

    let k = n - 1;
    while (k > 0 && this.buf[k - 1].time > t) k--;
    const a = this.buf[k - 1];
    const b = this.buf[k];
    const f = (t - a.time) / (b.time - a.time);
    this.blend(a, b, f, r, pooled);
    if (k - 1 > 0) this.buf.splice(0, k - 1); // keep a as the oldest
    return this.done(r, latest, t, 'interp');
  }

  private done(r: InterpSample, latest: Snapshot | null, renderTime: number, mode: InterpMode): InterpSample {
    r.latest = latest;
    r.renderTime = renderTime;
    r.mode = mode;
    return r;
  }

  /** Entities of b, continuous fields blended from a at factor f (f in [0,1] lerps, f > 1 extrapolates).
   *  Discrete fields always come from b. A jump above teleportM is not blended (b as is). */
  private blend(a: Snapshot | null, b: Snapshot, f: number, r: InterpSample, pooled: boolean): void {
    const tele = NET.teleportM * NET.teleportM;
    for (let i = 0; i < b.players.length; i++) {
      const pb = b.players[i];
      const pa = a ? byId(a.players, pb.id, i) : undefined;
      if (!pa || dist2(pa.pos, pb.pos) > tele) { r.players.set(pb.id, pb); continue; }
      let o: PlayerSnap;
      if (pooled) {
        const prev = this.poolP.get(pb.id);
        if (prev && this.srcP.get(pb.id) === pb) o = prev;
        else { o = { ...pb, pos: prev?.pos ?? { x: 0, y: 0, z: 0 } }; this.poolP.set(pb.id, o); this.srcP.set(pb.id, pb); }
        lerpInto(o.pos, pa.pos, pb.pos, f);
      } else {
        o = { ...pb, pos: lerpV(pa.pos, pb.pos, f) };
      }
      o.yaw = lerpAngle(pa.yaw, pb.yaw, f);
      o.pitch = lerp(pa.pitch, pb.pitch, f);
      r.players.set(pb.id, o);
    }
    for (let i = 0; i < b.monsters.length; i++) {
      const mb = b.monsters[i];
      const ma = a ? byId(a.monsters, mb.id, i) : undefined;
      if (!ma || dist2(ma.pos, mb.pos) > tele) { r.monsters.set(mb.id, mb); continue; }
      let o: MonsterSnap;
      if (pooled) {
        const prev = this.poolM.get(mb.id);
        if (prev && this.srcM.get(mb.id) === mb) o = prev;
        else { o = { ...mb, pos: prev?.pos ?? { x: 0, y: 0, z: 0 } }; this.poolM.set(mb.id, o); this.srcM.set(mb.id, mb); }
        lerpInto(o.pos, ma.pos, mb.pos, f);
      } else {
        o = { ...mb, pos: lerpV(ma.pos, mb.pos, f) };
      }
      o.yaw = lerpAngle(ma.yaw, mb.yaw, f);
      o.headYaw = lerpAngle(ma.headYaw, mb.headYaw, f);
      o.headPitch = lerp(ma.headPitch, mb.headPitch, f);
      r.monsters.set(mb.id, o);
    }
  }
}
