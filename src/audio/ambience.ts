// Ambience (docs/API.md): procedural beds (rain on windows, sea swells, wind, a tension drone, camcorder tape hiss),
// random positional building events (creaks, ticks, drips) and distant thunder, a heartbeat at high tension,
// fluorescent buzz loops at fixtures, and hush(): everything near silent before a strike (silence as warning).
// All numbers: src/config/audio.json `ambience`.

import bankJson from '../config/audio.json';
import type { FloorId, RoundPhase, Vec3 } from '../sim/types';
import { Rng, hashString, freshSeed } from '../core/rng';
import type { AudioEngine, SoundHandle } from './audio';
import { noiseLoop, rainLoop } from './procedural';
import { rmsOf } from './dsp';

type AmbCfg = typeof bankJson.ambience;
const CFG: AmbCfg = bankJson.ambience;

export type AmbLayer = 'rain' | 'sea' | 'wind' | 'drone' | 'hiss' | 'events' | 'heartbeat';
export const AMB_LAYERS: readonly AmbLayer[] = ['rain', 'sea', 'wind', 'drone', 'hiss', 'events', 'heartbeat'];
type EventKey = keyof AmbCfg['events'];
type FloorCfg = AmbCfg['floors']['lobby'];
type PhaseCfg = AmbCfg['phases']['play'];
type ZoneCfg = AmbCfg['zones']['default'];
const EVENT_KEYS = Object.keys(CFG.events) as EventKey[];
type BedLayer = 'rain' | 'sea' | 'wind' | 'hiss';

function glide(p: AudioParam, v: number, now: number, tc: number): void {
  const q = p as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (q.cancelAndHoldAtTime) q.cancelAndHoldAtTime(now);
  else { const cur = p.value; p.cancelScheduledValues(now); p.setValueAtTime(cur, now); }
  p.setTargetAtTime(v, now, Math.max(1e-3, tc));
}
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

interface Bed { src: AudioBufferSourceNode; mod: GainNode; level: GainNode; nodes: AudioNode[] }

export class Ambience {
  private readonly ctx: BaseAudioContext;
  private readonly rng: Rng;
  private readonly layers: Set<AmbLayer>;
  private floor: FloorCfg = CFG.floors.lobby;
  private phase: PhaseCfg = CFG.phases.play;
  private zone: ZoneCfg = CFG.zones.default;
  private tensionTarget = 0;
  private tension = 0;
  private camcorder = false;
  private running = false;
  private built = false;
  private ambOut!: GainNode;
  private musicOut!: GainNode;
  private sfxOut!: GainNode;
  private beds: Partial<Record<'rain' | 'sea' | 'wind', Bed>> = {};
  private drone: { lp: GainNode | BiquadFilterNode; gain: GainNode; oscs: OscillatorNode[]; lfo: OscillatorNode; noise: AudioBufferSourceNode; nodes: AudioNode[] } | null = null;
  private hiss: { src: AudioBufferSourceNode; gain: GainNode; nodes: AudioNode[] } | null = null;
  private nextEvent: Partial<Record<EventKey, number>> = {};
  private nextSwell = 0;
  private nextGust = 0;
  private nextWind = 0;
  private nextBeat = 0;
  private hushUntil = 0;
  private scheduledUntil = 0;
  private lastDroneG = -1;
  private lastDroneF = -1;
  private catchUps = 0;
  private readonly bedSource: Partial<Record<BedLayer, 'synth' | 'override'>> = {};
  private readonly ear: Vec3 = { x: 0, y: 0, z: 0 };
  private untick: (() => void) | null = null;
  private readonly buzzes = new Set<SoundHandle>();
  private readonly counts: Record<string, number> = {};

  constructor(private readonly engine: AudioEngine, opts: { layers?: AmbLayer[]; seed?: number } = {}) {
    this.ctx = engine.context;
    this.rng = new Rng(opts.seed ?? (hashString(CFG.seed) ^ freshSeed()));
    this.layers = new Set(opts.layers ?? AMB_LAYERS);
  }

  // ───────────────────────────── API ─────────────────────────────

  start(floor: FloorId): void {
    this.floor = CFG.floors[floor] ?? CFG.floors.lobby;
    if (!this.built) this.build();
    const now = this.ctx.currentTime;
    this.running = true;
    this.scheduledUntil = now;
    this.nextSwell = this.nextGust = this.nextWind = now;
    this.nextBeat = now;
    for (const k of EVENT_KEYS) this.nextEvent[k] = now + this.interval(k);
    this.applyLevels(now, CFG.startFadeS / 3, true);
    if (!this.untick) this.untick = this.engine.addTicker((dt, t) => this.tick(dt, t));
  }

  stop(): void {
    if (!this.built) return;
    const now = this.ctx.currentTime;
    this.running = false;
    for (const o of [this.ambOut, this.musicOut, this.sfxOut]) glide(o.gain, 0, now, CFG.stopFadeS / 3);
    for (const b of this.buzzes) b.stop(CFG.stopFadeS);
    this.buzzes.clear();
    this.untick?.();
    this.untick = null;
    const nodes = this.allNodes();
    const srcs = this.allSources();
    const kill = () => { for (const s of srcs) { try { s.stop(); } catch { /* already stopped */ } } for (const n of nodes) { try { n.disconnect(); } catch { /* ignore */ } } };
    if (typeof setTimeout !== 'undefined') setTimeout(kill, (CFG.stopFadeS + 0.2) * 1000); else kill();
    this.built = false;
    this.beds = {};
    this.drone = null;
    this.hiss = null;
  }

  setTension(t01: number, immediate = false): void {
    this.tensionTarget = Math.max(0, Math.min(1, t01));
    if (immediate) { this.tension = this.tensionTarget; if (this.built) { this.applyDrone(this.ctx.currentTime, CFG.droneSnapS); this.redrawEvents(); } }
  }

  setZone(zone: string): void {
    const z = (CFG.zones as Record<string, ZoneCfg>)[zone] ?? CFG.zones.default;
    if (z === this.zone) return;
    this.zone = z;
    if (this.built) this.applyLevels(this.ctx.currentTime, CFG.zoneSmoothS / 3, false);
  }

  setPhase(p: RoundPhase): void {
    this.phase = CFG.phases[p] ?? CFG.phases.play;
    if (this.built) { const now = this.ctx.currentTime; this.applyLevels(now, CFG.startFadeS / 3, false); this.applyDrone(now, CFG.tensionSmoothS / 3); this.redrawEvents(); }
  }

  /** Tape hiss while the camcorder is raised. */
  setCamcorder(on: boolean): void {
    this.camcorder = on;
    if (this.hiss) glide(this.hiss.gain.gain, on ? CFG.hiss.gain : 0, this.ctx.currentTime, CFG.hiss.fadeS / 3);
  }

  /** Positional fluorescent buzz loop at a working fixture. Stop it when the light dies. */
  createBuzz(pos: Vec3): SoundHandle {
    this.pruneBuzzes(); // the client stops handles itself (fixture rescans): forget those
    const h = this.engine.play(CFG.buzz.id, { pos, loop: true, volume: CFG.buzz.volume, bus: 'amb' });
    if (h.playing) this.buzzes.add(h);
    return h;
  }

  private pruneBuzzes(): void { for (const b of this.buzzes) if (!b.playing) this.buzzes.delete(b); }

  /** Silence as warning: ambience and drone fade near silent for `seconds`, events pause; the heartbeat stays. */
  hush(seconds: number): void {
    const h = CFG.hush;
    this.engine.hush(h.level, h.attackS, seconds, h.releaseS);
    this.hushUntil = Math.max(this.hushUntil, this.ctx.currentTime + h.attackS + seconds);
  }

  /** Schedule events and modulation up to context time `until` (realtime: called from the engine ticker). */
  schedule(until: number): void {
    if (!this.running || !this.built) return;
    const now = this.ctx.currentTime;
    // After a stall (hidden tab: no rAF; a long load) whatever fell due before `now` is dropped, never replayed: the
    // engine would start every missed beat/event at the same instant (stacked far above full scale).
    const behind = now - this.scheduledUntil; // > 0: the clock passed the scheduled horizon (a stall, or the first tick)
    if (behind > 0) {
      if (behind > CFG.lookaheadS) this.catchUps++;
      if (this.nextSwell < now) this.nextSwell = now;
      if (this.nextGust < now) this.nextGust = now;
      if (this.nextWind < now) this.nextWind = now;
      if (this.nextBeat < now) this.nextBeat = now;
    }
    if (this.beds.sea) this.scheduleSea(until);
    if (this.beds.rain) this.scheduleGusts(until);
    if (this.beds.wind) this.scheduleWind(until);
    if (this.layers.has('events')) this.scheduleEvents(until, now);
    if (this.layers.has('heartbeat')) this.scheduleHeartbeat(until);
    this.scheduledUntil = Math.max(this.scheduledUntil, until);
  }

  /** buzzes = handles still playing; catchUps = stalls longer than the lookahead that schedule() recovered from (missed items dropped);
   *  beds = where each bed's loop came from (procedural or an override file). */
  debug(): { tension: number; counts: Record<string, number>; buzzes: number; running: boolean; hushed: boolean; catchUps: number; beds: Partial<Record<BedLayer, 'synth' | 'override'>> } {
    this.pruneBuzzes();
    return { tension: this.tension, counts: { ...this.counts }, buzzes: this.buzzes.size, running: this.running, hushed: this.ctx.currentTime < this.hushUntil, catchUps: this.catchUps, beds: { ...this.bedSource } };
  }

  // ───────────────────────────── graph ─────────────────────────────

  private build(): void {
    const ctx = this.ctx, sr = ctx.sampleRate, r = () => this.rng.next();
    this.ambOut = ctx.createGain(); this.ambOut.gain.value = 0; this.ambOut.connect(this.engine.busInput('amb'));
    this.musicOut = ctx.createGain(); this.musicOut.gain.value = 0; this.musicOut.connect(this.engine.busInput('music'));
    this.sfxOut = ctx.createGain(); this.sfxOut.gain.value = 1; this.sfxOut.connect(this.engine.busInput('sfx'));
    const loopBuf = (x: Float32Array, rate = sr) => { const b = ctx.createBuffer(1, x.length, rate); b.copyToChannel(x as Float32Array<ArrayBuffer>, 0); return b; };
    // the seam: a file named for the bed's id in the override manifest replaces the procedural loop, scaled to its RMS
    const bedBuf = (layer: BedLayer, synth: Float32Array): AudioBuffer => {
      const rec = this.engine.bufferOf(CFG[layer].id);
      this.bedSource[layer] = rec ? 'override' : 'synth';
      if (!rec) return loopBuf(synth);
      const y = rec.getChannelData(0), k = rmsOf(synth) / Math.max(1e-9, rmsOf(y));
      const out = new Float32Array(y.length);
      for (let i = 0; i < y.length; i++) out[i] = y[i] * k;
      return loopBuf(out, rec.sampleRate);
    };
    const bed = (buf: AudioBuffer, chain: AudioNode[]): Bed => {
      const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
      const mod = ctx.createGain(); const level = ctx.createGain(); level.gain.value = 0;
      let prev: AudioNode = src;
      for (const n of chain) { prev.connect(n); prev = n; }
      prev.connect(mod); mod.connect(level); level.connect(this.ambOut);
      src.start(ctx.currentTime, r() * src.buffer!.duration);
      return { src, mod, level, nodes: [src, ...chain, mod, level] };
    };
    const biq = (type: BiquadFilterType, f: number, q = Math.SQRT1_2) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };

    if (this.layers.has('rain')) {
      const c = CFG.rain;
      this.beds.rain = bed(bedBuf('rain', rainLoop(sr, c, r)), [biq('highpass', c.hpHz), biq('lowpass', c.lpHz)]);
    }
    if (this.layers.has('sea')) {
      const c = CFG.sea;
      const lp = biq('lowpass', c.lpMinHz);
      this.beds.sea = bed(bedBuf('sea', noiseLoop('brown', c.loopS, sr, c.xfadeS, r)), [lp]);
      this.beds.sea.mod.gain.value = c.floor;
    }
    if (this.layers.has('wind')) {
      const c = CFG.wind;
      this.beds.wind = bed(bedBuf('wind', noiseLoop('pink', c.loopS, sr, c.xfadeS, r)), [biq('bandpass', c.bpMinHz, c.q)]);
      this.beds.wind.mod.gain.value = c.floor;
    }
    if (this.layers.has('drone')) {
      const c = CFG.drone;
      const lp = biq('lowpass', c.lpMinHz);
      const gain = ctx.createGain(); gain.gain.value = 0;
      lp.connect(gain); gain.connect(this.musicOut);
      const lfo = ctx.createOscillator(); lfo.frequency.value = c.wobbleHz;
      const lfoAmt = ctx.createGain(); lfoAmt.gain.value = c.wobbleCents; lfo.connect(lfoAmt);
      const oscs: OscillatorNode[] = [];
      const mix = ctx.createGain(); mix.gain.value = 1 / c.voices.length; mix.connect(lp);
      for (const v of c.voices) {
        const o = ctx.createOscillator(); o.type = v.type as OscillatorType;
        o.frequency.value = c.baseHz; o.detune.value = v.cents; lfoAmt.connect(o.detune);
        o.connect(mix); o.start(); oscs.push(o);
      }
      const noise = ctx.createBufferSource(); noise.buffer = loopBuf(noiseLoop('brown', c.loopS, sr, c.xfadeS, r)); noise.loop = true;
      const nbp = biq('bandpass', c.noiseBpHz, c.noiseQ); const ng = ctx.createGain(); ng.gain.value = c.noiseGain;
      noise.connect(nbp); nbp.connect(ng); ng.connect(lp); noise.start();
      lfo.start();
      this.drone = { lp, gain, oscs, lfo, noise, nodes: [lp, gain, lfo, lfoAmt, mix, ...oscs, noise, nbp, ng] };
    }
    if (this.layers.has('hiss')) {
      const c = CFG.hiss;
      const src = ctx.createBufferSource(); src.buffer = bedBuf('hiss', noiseLoop('white', c.loopS, sr, c.xfadeS, r)); src.loop = true;
      const hp = biq('highpass', c.hpHz), lp = biq('lowpass', c.lpHz), gain = ctx.createGain(); gain.gain.value = this.camcorder ? c.gain : 0;
      src.connect(hp); hp.connect(lp); lp.connect(gain); gain.connect(this.sfxOut); src.start();
      this.hiss = { src, gain, nodes: [src, hp, lp, gain] };
    }
    this.built = true;
  }

  private allNodes(): AudioNode[] {
    const n: AudioNode[] = [this.ambOut, this.musicOut, this.sfxOut];
    for (const b of Object.values(this.beds)) if (b) n.push(...b.nodes);
    if (this.drone) n.push(...this.drone.nodes);
    if (this.hiss) n.push(...this.hiss.nodes);
    return n;
  }

  private allSources(): AudioScheduledSourceNode[] {
    const s: AudioScheduledSourceNode[] = [];
    for (const b of Object.values(this.beds)) if (b) s.push(b.src);
    if (this.drone) s.push(...this.drone.oscs, this.drone.lfo, this.drone.noise);
    if (this.hiss) s.push(this.hiss.src);
    return s;
  }

  /** floor × zone × phase level for each bed; the outs fade with the phase level. */
  private applyLevels(now: number, tc: number, fromZero: boolean): void {
    const lvl = this.running ? this.phase.level : 0;
    for (const o of [this.ambOut, this.musicOut]) { if (fromZero) o.gain.setValueAtTime(0, now); glide(o.gain, lvl, now, tc); }
    const set = (k: 'rain' | 'sea' | 'wind') => {
      const b = this.beds[k]; if (!b) return;
      glide(b.level.gain, CFG[k].gain * this.floor[k] * this.zone[k], now, tc);
    };
    set('rain'); set('sea'); set('wind');
  }

  private effectiveTension(): number { return Math.max(this.phase.droneFloor, this.phase.tensionScale * this.tension); }

  private applyDrone(now: number, tc: number): void {
    if (!this.drone) return;
    const c = CFG.drone, e = this.effectiveTension();
    const g = c.gain * Math.pow(e, c.curve), f = lerp(c.lpMinHz, c.lpMaxHz, e);
    if (Math.abs(g - this.lastDroneG) > 1e-4) glide(this.drone.gain.gain, g, now, tc);
    if (Math.abs(f - this.lastDroneF) > 0.5) glide((this.drone.lp as BiquadFilterNode).frequency, f, now, tc);
    this.lastDroneG = g; this.lastDroneF = f;
  }

  // ───────────────────────────── scheduling ─────────────────────────────

  private tick(dt: number, now: number): void {
    if (!this.running) return;
    const k = 1 - Math.exp(-Math.max(0, dt) / Math.max(1e-3, CFG.tensionSmoothS));
    this.tension += (this.tensionTarget - this.tension) * k;
    this.applyDrone(now, CFG.droneGlideS);
    this.schedule(now + CFG.lookaheadS);
  }

  private rate(k: EventKey): number {
    const ev = CFG.events[k];
    const perMin = (this.floor as Record<string, number>)[ev.perMinKey] ?? 0;
    return (perMin / 60) * this.phase.eventMul * (1 + ev.tensionMul * this.tension);
  }

  /** Rates changed: the next event of each kind is re-drawn from now (a Poisson process is memoryless, so this is exact). */
  private redrawEvents(): void {
    if (!this.running) return;
    const now = Math.max(this.ctx.currentTime, 0);
    for (const k of EVENT_KEYS) this.nextEvent[k] = now + this.interval(k);
  }

  /** Exponential inter-arrival time (Poisson process); Infinity when the rate is zero. */
  private interval(k: EventKey): number {
    const r = this.rate(k);
    return r > 0 ? -Math.log(1 - this.rng.next()) / r : Infinity;
  }

  private scheduleEvents(until: number, now: number): void {
    const L = this.engine.listenerPos(this.ear);
    for (const k of EVENT_KEYS) {
      let t = this.nextEvent[k] ?? Infinity;
      if (!Number.isFinite(t)) { t = now + this.interval(k); this.nextEvent[k] = t; continue; }
      if (t < now) t = now + this.interval(k); // missed during a stall: re-drawn from now (memoryless), not replayed
      while (t < until) {
        if (t >= this.hushUntil) {
          const ev = CFG.events[k];
          const vol = lerp(ev.volume[0], ev.volume[1], this.rng.next());
          let pos: Vec3 | undefined;
          if (ev.dist[1] > 0) {
            const a = this.rng.next() * Math.PI * 2, d = lerp(ev.dist[0], ev.dist[1], this.rng.next());
            pos = { x: L.x + Math.cos(a) * d, y: Math.max(0, lerp(ev.height[0], ev.height[1], this.rng.next())), z: L.z + Math.sin(a) * d };
          }
          this.engine.play(ev.id, { pos, volume: vol, when: Math.max(t, now) });
          this.counts[k] = (this.counts[k] ?? 0) + 1;
        }
        t += this.interval(k);
      }
      this.nextEvent[k] = t;
    }
  }

  private scheduleHeartbeat(until: number): void {
    const c = CFG.heartbeat;
    const e = this.effectiveTension();
    if (e < c.threshold) { this.nextBeat = Math.max(this.nextBeat, until); return; }
    const f = (e - c.threshold) / Math.max(1e-3, 1 - c.threshold);
    while (this.nextBeat < until) {
      const bpm = lerp(c.bpm[0], c.bpm[1], f);
      this.engine.play(c.id, { volume: lerp(c.volume[0], c.volume[1], f), when: this.nextBeat });
      this.counts.heartbeat = (this.counts.heartbeat ?? 0) + 1;
      this.nextBeat += 60 / bpm;
    }
  }

  private scheduleSea(until: number): void {
    const c = CFG.sea, b = this.beds.sea!, lp = b.nodes[1] as BiquadFilterNode;
    while (this.nextSwell < until) {
      const t = this.nextSwell, d = lerp(c.swellS[0], c.swellS[1], this.rng.next()), rise = d * c.riseFrac;
      const peak = lerp(c.peak[0], c.peak[1], this.rng.next());
      b.mod.gain.setTargetAtTime(peak, t, rise / 3);
      lp.frequency.setTargetAtTime(lerp(c.lpMinHz, c.lpMaxHz, peak), t, rise / 3);
      b.mod.gain.setTargetAtTime(c.floor, t + rise, (d - rise) / 3);
      lp.frequency.setTargetAtTime(c.lpMinHz, t + rise, (d - rise) / 3);
      this.nextSwell = t + d;
    }
  }

  private scheduleGusts(until: number): void {
    const c = CFG.rain, b = this.beds.rain!;
    while (this.nextGust < until) {
      const d = lerp(c.gustS[0], c.gustS[1], this.rng.next());
      b.mod.gain.setTargetAtTime(1 - c.gustDepth * this.rng.next(), this.nextGust, d / 3);
      this.nextGust += d;
    }
  }

  private scheduleWind(until: number): void {
    const c = CFG.wind, b = this.beds.wind!, bp = b.nodes[1] as BiquadFilterNode;
    while (this.nextWind < until) {
      const d = lerp(c.changeS[0], c.changeS[1], this.rng.next());
      bp.frequency.setTargetAtTime(lerp(c.bpMinHz, c.bpMaxHz, this.rng.next()), this.nextWind, d / 3);
      b.mod.gain.setTargetAtTime(lerp(c.floor, 1, this.rng.next()), this.nextWind, d / 3);
      this.nextWind += d;
    }
  }
}
