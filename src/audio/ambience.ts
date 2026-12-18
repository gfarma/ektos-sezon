// Ambience (docs/API.md): per-floor procedural beds (rain on windows, sea, wind, boiler rumble, fluorescent hum, pool
// lapping, ventilation, a far TV, wind howling at windows, a clock), random positional building events (creaks, ticks,
// drips, pipe knocks, plops, a faint piano note), distant thunder, non-positional bank loops, phrases (long positional
// one-shots with silence between them: the finale's music box, somewhere in the hotel, each pass from another place), a
// tension drone, camcorder tape hiss, a heartbeat at high tension, fluorescent buzz loops at fixtures, a room reverb per
// floor, and hush(): everything near silent before a strike (silence as warning). playEndingMusic(): the music box for
// the true ending's screens, after the round's ambience has stopped.
// Which beds/events/loops/phrases/reverb a floor has is data: src/config/audio.json `ambience.floors`. All numbers live there.

import bankJson from '../config/audio.json';
import type { FloorId, RoundPhase, Vec3 } from '../sim/types';
import { Rng, hashString, freshSeed } from '../core/rng';
import type { AudioEngine, SoundHandle } from './audio';
import type { BusId } from './bank';
import { noiseLoop, renderBed, renderSynth, resolveSynthParams, reverbIR, type SynthParams } from './procedural';
import { rmsOf } from './dsp';

interface FilterCfg { type: BiquadFilterType; hz: number; q?: number }
interface ModCfg {
  kind: 'gust' | 'swell' | 'wander' | 'none';
  everyS?: [number, number]; depth?: number; filter?: number; hzRange?: [number, number]; gainRange?: [number, number];
  riseFrac?: number; floor?: number; peak?: [number, number];
}
interface BedCfg { id: string; gen: string; synth?: string; gain: number; filters: FilterCfg[]; mod: ModCfg; [k: string]: unknown }
interface FloorAmb { beds: Record<string, number>; events: Record<string, number>; loops: Record<string, number>; phrases?: Record<string, number>; drone: number; reverb: string }
interface EventCfg { id: string; dist: [number, number]; height: [number, number]; volume: [number, number]; tensionMul: number }
/** A long one-shot played now and then at a random place around the listener: the first pass firstS after the floor
 *  starts, the next one gapS after the previous pass has ended (passes never overlap). */
interface PhraseCfg { id: string; firstS: [number, number]; gapS: [number, number]; dist: [number, number]; height: [number, number]; volume: [number, number] }
interface EndingCfg { id: string; volume: number; delayS: number; fadeInS: number; fadeOutS: number; reverb: string }
interface ReverbCfg extends SynthParams { sends: Partial<Record<BusId, number>> }
interface PhaseCfg { level: number; droneFloor: number; tensionScale: number; eventMul: number }
type DroneCfg = typeof bankJson.ambience.drone;
type HissCfg = typeof bankJson.ambience.hiss;

interface AmbConfig {
  seed: string; lookaheadS: number; tensionSmoothS: number; droneGlideS: number; droneSnapS: number; zoneSmoothS: number;
  startFadeS: number; stopFadeS: number; floorFadeS: number; reverbFadeS: number; loopFadeS: number;
  floors: Record<string, FloorAmb>; zones: Record<string, Record<string, number>>; phases: Record<string, PhaseCfg>;
  beds: Record<string, BedCfg>; drone: DroneCfg; hiss: HissCfg; heartbeat: typeof bankJson.ambience.heartbeat;
  events: Record<string, EventCfg>; phrases: Record<string, PhraseCfg>; ending: EndingCfg;
  reverbs: Record<string, ReverbCfg>; hush: typeof bankJson.ambience.hush; buzz: typeof bankJson.ambience.buzz;
}
const CFG = bankJson.ambience as unknown as AmbConfig;
const SYNTH_PARAMS = bankJson.synths as unknown as Record<string, SynthParams>;
const SOUNDS = bankJson.sounds as unknown as Record<string, { volume?: number; bus?: BusId }>;
const DEFAULTS = bankJson.defaults as { volume: number; bus: BusId };
const keysOf = (o: object): string[] => Object.keys(o).filter((k) => !k.startsWith('_')).sort();

/** Bed names from audio.json plus the fixed layers. `layers` in the constructor enables a subset (probes, sandbox). */
export type AmbLayer = string;
export const AMB_LAYERS: readonly AmbLayer[] = [...keysOf(CFG.beds), 'drone', 'hiss', 'events', 'heartbeat', 'loops', 'phrases', 'reverb'];
const EVENT_KEYS = keysOf(CFG.events);

function glide(p: AudioParam, v: number, now: number, tc: number): void {
  const q = p as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (q.cancelAndHoldAtTime) q.cancelAndHoldAtTime(now);
  else { const cur = p.value; p.cancelScheduledValues(now); p.setValueAtTime(cur, now); }
  p.setTargetAtTime(v, now, Math.max(1e-3, tc));
}
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

interface Bed { name: string; cfg: BedCfg; mod: ModCfg; src: AudioBufferSourceNode; filters: BiquadFilterNode[]; modGain: GainNode; level: GainNode; nodes: AudioNode[]; next: number }
interface Loop { id: string; src: AudioBufferSourceNode; level: GainNode; volume: number }

/** Reverb IRs per preset and sample rate (rendered once per page). */
const IR_CACHE = new Map<string, AudioBuffer>();
/** Who set each engine's reverb (an Ambience, the ending music): a late stop() must not clear the next one's room. */
const REVERB_OWNER = new WeakMap<AudioEngine, object>();

/** The room impulse response of a reverbs preset (null + a warning when the preset does not exist). */
function reverbBufferFor(ctx: BaseAudioContext, name: string): AudioBuffer | null {
  const p = CFG.reverbs[name];
  if (!p) { console.warn(`[audio] ambience: unknown reverb '${name}'`); return null; }
  const sr = ctx.sampleRate, key = `${name}@${sr}`;
  let b = IR_CACHE.get(key);
  if (!b) {
    const rng = new Rng(hashString(`reverb:${name}`));
    const ch = reverbIR(sr, p, () => rng.next());
    b = ctx.createBuffer(2, ch[0].length, sr);
    b.copyToChannel(ch[0] as Float32Array<ArrayBuffer>, 0);
    b.copyToChannel(ch[1] as Float32Array<ArrayBuffer>, 1);
    IR_CACHE.set(key, b);
  }
  return b;
}

export interface EndingMusic { stop(fadeS?: number): void; readonly playing: boolean }

/**
 * The true ending's music: the finale music box (audio.json ambience.ending.id, its seamless loop) from its first beat,
 * fading in after delayS, non-positional on its bus and in the finale's room reverb. It belongs to no Ambience: the
 * round's ambience is stopped (Ambience.stop) before the ending screen opens. Call stop() when the ending closes
 * (fades out over ending.fadeOutS unless fadeS is given). Safe to call before the bank has loaded (plays nothing).
 */
export function playEndingMusic(engine: AudioEngine): EndingMusic {
  const c = CFG.ending, ctx = engine.context;
  const buf = engine.bufferOf(c.id, 0);
  if (!buf) { console.warn(`[audio] ending: '${c.id}' has no data`); return { stop() { /* nothing plays */ }, playing: false }; }
  const e = SOUNDS[c.id] ?? {}, bus = e.bus ?? DEFAULTS.bus;
  const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
  const gain = ctx.createGain(); gain.gain.value = 0;
  src.connect(gain); gain.connect(engine.busInput(bus)); gain.connect(engine.reverbInput(bus));
  const now = ctx.currentTime, t0 = now + c.delayS;
  gain.gain.setValueAtTime(0, now);
  gain.gain.setTargetAtTime((e.volume ?? DEFAULTS.volume) * c.volume, t0, c.fadeInS / 3);
  src.start(t0);
  const owner = {};
  const ir = reverbBufferFor(ctx, c.reverb);
  if (ir) { engine.setReverb(ir, CFG.reverbs[c.reverb].sends, c.fadeInS); REVERB_OWNER.set(engine, owner); }
  let playing = true;
  return {
    get playing() { return playing; },
    stop(fadeS = c.fadeOutS) {
      if (!playing) return;
      playing = false;
      const t = ctx.currentTime, f = Math.max(1e-3, fadeS);
      glide(gain.gain, 0, t, f / 3);
      try { src.stop(t + f * 2); } catch { /* not started */ }
      if (REVERB_OWNER.get(engine) === owner) { engine.setReverb(null, {}, f); REVERB_OWNER.delete(engine); }
      src.onended = () => { try { src.disconnect(); gain.disconnect(); } catch { /* ignore */ } };
    },
  };
}

/** Fields each modulation kind needs (checked when a bed is built; a bed with a broken mod plays unmodulated + warns). */
const MOD_NEEDS: Record<ModCfg['kind'], Array<keyof ModCfg>> = {
  none: [], gust: ['everyS', 'depth'], swell: ['everyS', 'riseFrac', 'floor', 'peak', 'filter', 'hzRange'], wander: ['everyS', 'gainRange'],
};
export function modProblems(m: ModCfg, filters: number): string[] {
  const out: string[] = [];
  const need = MOD_NEEDS[m.kind];
  if (!need) return [`unknown mod kind '${String(m.kind)}'`];
  for (const k of need) if (m[k] === undefined) out.push(`mod '${m.kind}' needs '${k}'`);
  if (m.filter !== undefined && !(m.filter >= 0 && m.filter < filters)) out.push(`mod filter index ${m.filter} outside the ${filters} filters`);
  if (m.filter !== undefined && !m.hzRange) out.push('mod filter needs hzRange');
  return out;
}

export class Ambience {
  private readonly ctx: BaseAudioContext;
  private readonly rng: Rng;
  private readonly layers: Set<AmbLayer>;
  private floorId: FloorId = 'lobby';
  private floor: FloorAmb = CFG.floors.lobby;
  private phase: PhaseCfg = CFG.phases.play;
  private zone: Record<string, number> = CFG.zones.default;
  private tensionTarget = 0;
  private tension = 0;
  private camcorder = false;
  private running = false;
  private built = false;
  private ambOut!: GainNode;
  private musicOut!: GainNode;
  private sfxOut!: GainNode;
  /** feeds of the engine's room reverb (reverbInput) for loops that sound in the room; faded like the outs */
  private ambWet!: GainNode;
  private musicWet!: GainNode;
  private sfxWet!: GainNode;
  private readonly beds = new Map<string, Bed>();
  private readonly loops = new Map<string, Loop>();
  /** beds / loops fading out after a floor change; stopped and disconnected after the fade */
  private retiring: Array<{ until: number; srcs: AudioScheduledSourceNode[]; nodes: AudioNode[] }> = [];
  private drone: { lp: BiquadFilterNode; gain: GainNode; oscs: OscillatorNode[]; lfo: OscillatorNode; noise: AudioBufferSourceNode; nodes: AudioNode[] } | null = null;
  private hiss: { src: AudioBufferSourceNode; gain: GainNode; nodes: AudioNode[] } | null = null;
  private readonly nextEvent = new Map<string, number>();
  /** phrase -> context time of its next pass */
  private readonly nextPhrase = new Map<string, number>();
  /** phrase passes still sounding (faded out with the phase, a floor change and stop()) */
  private readonly phrasing = new Set<SoundHandle>();
  private nextBeat = 0;
  private hushUntil = 0;
  private scheduledUntil = 0;
  private lastDroneG = -1;
  private lastDroneF = -1;
  private catchUps = 0;
  private readonly bedSource: Record<string, 'synth' | 'override'> = {};
  private readonly warned = new Set<string>();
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

  /** Start the ambience of a floor: everything fades in over startFadeS. */
  start(floor: FloorId): void {
    if (!this.built) this.buildCommon();
    const now = this.ctx.currentTime;
    this.running = true;
    this.scheduledUntil = now;
    this.nextBeat = now;
    if (!this.untick) this.untick = this.engine.addTicker((dt, t) => this.tick(dt, t));
    this.setFloorInner(floor, CFG.startFadeS / 3, true);
  }

  /** Switch to another floor's ambience: its beds, events, loops and reverb cross-fade (floorFadeS / reverbFadeS). */
  setFloor(floor: FloorId): void {
    if (!this.running || !this.built) { this.floorId = floor; this.floor = this.floorCfg(floor); return; }
    if (floor === this.floorId) return;
    this.setFloorInner(floor, CFG.floorFadeS / 3, false);
  }

  stop(): void {
    if (!this.built) return;
    const now = this.ctx.currentTime;
    this.running = false;
    for (const o of [this.ambOut, this.musicOut, this.sfxOut, this.ambWet, this.musicWet, this.sfxWet]) glide(o.gain, 0, now, CFG.stopFadeS / 3);
    for (const b of this.buzzes) b.stop(CFG.stopFadeS);
    this.buzzes.clear();
    this.stopPhrases(CFG.stopFadeS);
    this.nextPhrase.clear();
    if (this.layers.has('reverb') && REVERB_OWNER.get(this.engine) === this) { this.engine.setReverb(null, {}, CFG.stopFadeS); REVERB_OWNER.delete(this.engine); }
    this.untick?.();
    this.untick = null;
    const nodes = this.allNodes();
    const srcs = this.allSources();
    for (const r of this.retiring) { nodes.push(...r.nodes); srcs.push(...r.srcs); }
    this.retiring = [];
    const kill = () => { for (const s of srcs) { try { s.stop(); } catch { /* already stopped */ } } for (const n of nodes) { try { n.disconnect(); } catch { /* ignore */ } } };
    if (typeof setTimeout !== 'undefined') setTimeout(kill, (CFG.stopFadeS + 0.2) * 1000); else kill();
    this.built = false;
    this.beds.clear();
    this.loops.clear();
    this.drone = null;
    this.hiss = null;
  }

  setTension(t01: number, immediate = false): void {
    this.tensionTarget = Math.max(0, Math.min(1, t01));
    if (immediate) { this.tension = this.tensionTarget; if (this.built) { this.applyDrone(this.ctx.currentTime, CFG.droneSnapS); this.redrawEvents(); } }
  }

  setZone(zone: string): void {
    const z = CFG.zones[zone] ?? CFG.zones.default;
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
      for (const b of this.beds.values()) if (b.next < now) b.next = now;
      if (this.nextBeat < now) this.nextBeat = now;
    }
    for (const b of this.beds.values()) this.scheduleMod(b, until);
    if (this.layers.has('events')) this.scheduleEvents(until, now);
    if (this.layers.has('phrases')) this.schedulePhrases(until, now);
    if (this.layers.has('heartbeat')) this.scheduleHeartbeat(until);
    this.scheduledUntil = Math.max(this.scheduledUntil, until);
    this.reap(now);
  }

  /** buzzes = handles still playing; catchUps = stalls longer than the lookahead that schedule() recovered from (missed
   *  items dropped); beds = where each built bed's loop came from (procedural or an override file); levels = target level
   *  of each live bed (floor x zone x bed gain, before the phase fade); loops = live bank loops; phrases = seconds until
   *  each phrase's next pass; phrasing = passes sounding now; reverb = the engine's room. counts also counts phrase passes. */
  debug(): {
    tension: number; counts: Record<string, number>; buzzes: number; running: boolean; hushed: boolean; catchUps: number;
    beds: Record<string, 'synth' | 'override'>; floor: FloorId; levels: Record<string, number>; loops: string[];
    phrases: Record<string, number>; phrasing: number;
    reverb: { active: boolean; durS: number; sends: Partial<Record<BusId, number>> };
  } {
    this.pruneBuzzes();
    this.prunePhrases();
    const levels: Record<string, number> = {};
    for (const b of this.beds.values()) levels[b.name] = this.bedLevel(b.name);
    const phrases: Record<string, number> = {};
    for (const [k, t] of this.nextPhrase) phrases[k] = t - this.ctx.currentTime;
    return {
      tension: this.tension, counts: { ...this.counts }, buzzes: this.buzzes.size, running: this.running, hushed: this.ctx.currentTime < this.hushUntil,
      catchUps: this.catchUps, beds: { ...this.bedSource }, floor: this.floorId, levels, loops: [...this.loops.keys()],
      phrases, phrasing: this.phrasing.size, reverb: this.engine.reverbInfo(),
    };
  }

  // ───────────────────────────── graph ─────────────────────────────

  private warnOnce(key: string, msg: string): void { if (!this.warned.has(key)) { this.warned.add(key); console.warn(msg); } }

  private floorCfg(floor: FloorId): FloorAmb {
    const f = CFG.floors[floor];
    if (!f) this.warnOnce(`floor:${floor}`, `[audio] ambience: no entry for floor '${floor}', using lobby`);
    return f ?? CFG.floors.lobby;
  }

  /** Outputs, drone and tape hiss: the same on every floor. */
  private buildCommon(): void {
    const ctx = this.ctx, sr = ctx.sampleRate, r = () => this.rng.next();
    this.ambOut = ctx.createGain(); this.ambOut.gain.value = 0; this.ambOut.connect(this.engine.busInput('amb'));
    this.musicOut = ctx.createGain(); this.musicOut.gain.value = 0; this.musicOut.connect(this.engine.busInput('music'));
    this.sfxOut = ctx.createGain(); this.sfxOut.gain.value = 1; this.sfxOut.connect(this.engine.busInput('sfx'));
    this.ambWet = ctx.createGain(); this.ambWet.gain.value = 0; this.ambWet.connect(this.engine.reverbInput('amb'));
    this.musicWet = ctx.createGain(); this.musicWet.gain.value = 0; this.musicWet.connect(this.engine.reverbInput('music'));
    this.sfxWet = ctx.createGain(); this.sfxWet.gain.value = 1; this.sfxWet.connect(this.engine.reverbInput('sfx'));
    const biq = (type: BiquadFilterType, f: number, q = Math.SQRT1_2) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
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
      const noise = ctx.createBufferSource(); noise.buffer = this.loopBuf(noiseLoop('brown', c.loopS, sr, c.xfadeS, r)); noise.loop = true;
      const nbp = biq('bandpass', c.noiseBpHz, c.noiseQ); const ng = ctx.createGain(); ng.gain.value = c.noiseGain;
      noise.connect(nbp); nbp.connect(ng); ng.connect(lp); noise.start();
      lfo.start();
      this.drone = { lp, gain, oscs, lfo, noise, nodes: [lp, gain, lfo, lfoAmt, mix, ...oscs, noise, nbp, ng] };
    }
    if (this.layers.has('hiss')) {
      const c = CFG.hiss;
      const src = ctx.createBufferSource(); src.buffer = this.bedBuf(c.id, 'hiss', noiseLoop('white', c.loopS, sr, c.xfadeS, r)); src.loop = true;
      const hp = biq('highpass', c.hpHz), lp = biq('lowpass', c.lpHz), gain = ctx.createGain(); gain.gain.value = this.camcorder ? c.gain : 0;
      src.connect(hp); hp.connect(lp); lp.connect(gain); gain.connect(this.sfxOut); src.start();
      this.hiss = { src, gain, nodes: [src, hp, lp, gain] };
    }
    this.built = true;
  }

  private loopBuf(x: Float32Array, rate = this.ctx.sampleRate): AudioBuffer {
    const b = this.ctx.createBuffer(1, x.length, rate);
    b.copyToChannel(x as Float32Array<ArrayBuffer>, 0);
    return b;
  }

  /** The seam: a file named for the bed's id in the override manifest replaces the procedural loop, scaled to its RMS. */
  private bedBuf(id: string, name: string, synth: Float32Array): AudioBuffer {
    const rec = this.engine.bufferOf(id);
    this.bedSource[name] = rec ? 'override' : 'synth';
    if (!rec) return this.loopBuf(synth);
    const y = rec.getChannelData(0), k = rmsOf(synth) / Math.max(1e-9, rmsOf(y));
    const out = new Float32Array(y.length);
    for (let i = 0; i < y.length; i++) out[i] = y[i] * k;
    return this.loopBuf(out, rec.sampleRate);
  }

  private buildBed(name: string): Bed | null {
    const c = CFG.beds[name];
    if (!c) { this.warnOnce(`bed:${name}`, `[audio] ambience: unknown bed '${name}'`); return null; }
    const ctx = this.ctx, r = () => this.rng.next();
    let x: Float32Array;
    try {
      x = c.gen === 'synth' ? renderSynth(c.synth ?? '', resolveSynthParams(c.synth ?? '', SYNTH_PARAMS), ctx.sampleRate, r) : renderBed(c, ctx.sampleRate, r);
    } catch (e) {
      this.warnOnce(`bed:${name}`, `[audio] ambience: bed '${name}' failed: ${String(e)}`);
      return null;
    }
    const src = ctx.createBufferSource(); src.buffer = this.bedBuf(c.id, name, x); src.loop = true;
    const filters = c.filters.map((f) => { const b = ctx.createBiquadFilter(); b.type = f.type; b.frequency.value = f.hz; b.Q.value = f.q ?? Math.SQRT1_2; return b; });
    const mod = ctx.createGain(); const level = ctx.createGain(); level.gain.value = 0;
    const bad = modProblems(c.mod, filters.length);
    const m: ModCfg = bad.length ? { kind: 'none' } : c.mod;
    if (bad.length) this.warnOnce(`mod:${name}`, `[audio] ambience: bed '${name}' plays unmodulated: ${bad.join('; ')}`);
    mod.gain.value = m.kind === 'swell' ? m.floor! : m.kind === 'wander' ? m.gainRange![0] : 1;
    let prev: AudioNode = src;
    for (const f of filters) { prev.connect(f); prev = f; }
    prev.connect(mod); mod.connect(level); level.connect(this.ambOut);
    src.start(ctx.currentTime, r() * src.buffer!.duration);
    return { name, cfg: c, mod: m, src, filters, modGain: mod, level, nodes: [src, ...filters, mod, level], next: ctx.currentTime };
  }

  /** A bank loop (e.g. music_box) played by the ambience itself, so it fades with floors, phases and hush like a bed. */
  private buildLoop(id: string, volume: number): Loop | null {
    const buf = this.engine.bufferOf(id, 0);
    if (!buf) { this.warnOnce(`loop:${id}`, `[audio] ambience: loop '${id}' has no data`); return null; }
    const e = SOUNDS[id] ?? {};
    const src = this.ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    const level = this.ctx.createGain(); level.gain.value = 0;
    src.connect(level);
    const bus = e.bus ?? DEFAULTS.bus;
    level.connect(bus === 'music' ? this.musicOut : bus === 'amb' ? this.ambOut : this.sfxOut);
    // the loop sounds in the room (finale: the music box in the empty lobby), so it also feeds the floor's reverb
    level.connect(bus === 'music' ? this.musicWet : bus === 'amb' ? this.ambWet : this.sfxWet);
    src.start(this.ctx.currentTime);
    return { id, src, level, volume: (e.volume ?? DEFAULTS.volume) * volume };
  }

  private reverbBuffer(name: string): AudioBuffer | null {
    if (!CFG.reverbs[name]) { this.warnOnce(`reverb:${name}`, `[audio] ambience: unknown reverb '${name}'`); return null; }
    return reverbBufferFor(this.ctx, name);
  }

  private setFloorInner(floor: FloorId, tc: number, fromZero: boolean): void {
    const now = this.ctx.currentTime;
    this.floorId = floor;
    this.floor = this.floorCfg(floor);
    // beds: build what this floor needs, retire the rest after the fade
    const want = new Set(keysOf(this.floor.beds).filter((k) => this.floor.beds[k] > 0 && this.layers.has(k)));
    for (const [name, b] of this.beds) {
      if (want.has(name)) continue;
      glide(b.level.gain, 0, now, tc);
      this.retiring.push({ until: now + tc * 6, srcs: [b.src], nodes: b.nodes });
      this.beds.delete(name);
    }
    for (const name of want) if (!this.beds.has(name)) { const b = this.buildBed(name); if (b) this.beds.set(name, b); }
    // loops
    const wantLoops = this.layers.has('loops') ? keysOf(this.floor.loops ?? {}).filter((k) => (this.floor.loops[k] ?? 0) > 0) : [];
    for (const [id, l] of this.loops) {
      if (wantLoops.includes(id)) continue;
      glide(l.level.gain, 0, now, CFG.loopFadeS / 3);
      this.retiring.push({ until: now + CFG.loopFadeS * 2, srcs: [l.src], nodes: [l.src, l.level] });
      this.loops.delete(id);
    }
    for (const id of wantLoops) {
      const cur = this.loops.get(id);
      if (cur) { cur.volume = (SOUNDS[id]?.volume ?? DEFAULTS.volume) * this.floor.loops[id]; continue; }
      const l = this.buildLoop(id, this.floor.loops[id]);
      if (l) this.loops.set(id, l);
    }
    if (this.layers.has('reverb')) {
      const ir = this.reverbBuffer(this.floor.reverb);
      this.engine.setReverb(ir, ir ? CFG.reverbs[this.floor.reverb].sends : {}, fromZero ? CFG.startFadeS : CFG.reverbFadeS);
      REVERB_OWNER.set(this.engine, this);
    }
    for (const k of EVENT_KEYS) this.nextEvent.set(k, now + this.interval(k));
    // phrases: a pass of the previous floor fades out with the beds; this floor's first pass comes firstS from now
    this.stopPhrases(tc * 3);
    this.nextPhrase.clear();
    if (this.layers.has('phrases')) {
      for (const k of keysOf(this.floor.phrases ?? {})) {
        const c = CFG.phrases[k];
        if (!((this.floor.phrases?.[k] ?? 0) > 0)) continue;
        if (!c) { this.warnOnce(`phrase:${k}`, `[audio] ambience: unknown phrase '${k}'`); continue; }
        this.nextPhrase.set(k, now + lerp(c.firstS[0], c.firstS[1], this.rng.next()));
      }
    }
    this.applyLevels(now, tc, fromZero);
    this.applyDrone(now, tc);
  }

  private stopPhrases(fadeS: number): void {
    for (const h of this.phrasing) h.stop(fadeS);
    this.phrasing.clear();
  }

  private prunePhrases(): void { for (const h of this.phrasing) if (!h.playing) this.phrasing.delete(h); }

  /** Stop and disconnect beds/loops whose fade-out has finished. */
  private reap(now: number): void {
    if (this.retiring.length === 0) return;
    const keep: typeof this.retiring = [];
    for (const r of this.retiring) {
      if (now < r.until) { keep.push(r); continue; }
      for (const s of r.srcs) { try { s.stop(); } catch { /* already stopped */ } }
      for (const n of r.nodes) { try { n.disconnect(); } catch { /* ignore */ } }
    }
    this.retiring = keep;
  }

  private allNodes(): AudioNode[] {
    const n: AudioNode[] = [this.ambOut, this.musicOut, this.sfxOut, this.ambWet, this.musicWet, this.sfxWet];
    for (const b of this.beds.values()) n.push(...b.nodes);
    for (const l of this.loops.values()) n.push(l.src, l.level);
    if (this.drone) n.push(...this.drone.nodes);
    if (this.hiss) n.push(...this.hiss.nodes);
    return n;
  }

  private allSources(): AudioScheduledSourceNode[] {
    const s: AudioScheduledSourceNode[] = [];
    for (const b of this.beds.values()) s.push(b.src);
    for (const l of this.loops.values()) s.push(l.src);
    if (this.drone) s.push(...this.drone.oscs, this.drone.lfo, this.drone.noise);
    if (this.hiss) s.push(this.hiss.src);
    return s;
  }

  private bedLevel(name: string): number {
    const b = CFG.beds[name];
    return b ? b.gain * (this.floor.beds[name] ?? 0) * (this.zone[name] ?? 1) : 0;
  }

  /** floor × zone × bed gain for each bed; the outs fade with the phase level. */
  private applyLevels(now: number, tc: number, fromZero: boolean): void {
    const lvl = this.running ? this.phase.level : 0;
    for (const o of [this.ambOut, this.musicOut, this.ambWet, this.musicWet]) { if (fromZero) o.gain.setValueAtTime(0, now); glide(o.gain, lvl, now, tc); }
    // phrase passes play through the engine's buses (positional), not through the outs: a silent phase fades them itself
    if (lvl <= 0) this.stopPhrases(tc * 3);
    for (const b of this.beds.values()) glide(b.level.gain, this.bedLevel(b.name), now, tc);
    for (const l of this.loops.values()) glide(l.level.gain, l.volume, now, Math.max(tc, CFG.loopFadeS / 3));
  }

  private effectiveTension(): number { return Math.max(this.phase.droneFloor, this.phase.tensionScale * this.tension); }

  private applyDrone(now: number, tc: number): void {
    if (!this.drone) return;
    const c = CFG.drone, e = this.effectiveTension();
    const g = c.gain * (this.floor.drone ?? 1) * Math.pow(e, c.curve), f = lerp(c.lpMinHz, c.lpMaxHz, e);
    if (Math.abs(g - this.lastDroneG) > 1e-4) glide(this.drone.gain.gain, g, now, tc);
    if (Math.abs(f - this.lastDroneF) > 0.5) glide(this.drone.lp.frequency, f, now, tc);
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

  private rate(k: string): number {
    const ev = CFG.events[k];
    const perMin = this.floor.events[k] ?? 0;
    return (perMin / 60) * this.phase.eventMul * (1 + ev.tensionMul * this.tension);
  }

  /** Rates changed: the next event of each kind is re-drawn from now (a Poisson process is memoryless, so this is exact). */
  private redrawEvents(): void {
    if (!this.running) return;
    const now = Math.max(this.ctx.currentTime, 0);
    for (const k of EVENT_KEYS) this.nextEvent.set(k, now + this.interval(k));
  }

  /** Exponential inter-arrival time (Poisson process); Infinity when the rate is zero. */
  private interval(k: string): number {
    const r = this.rate(k);
    return r > 0 ? -Math.log(1 - this.rng.next()) / r : Infinity;
  }

  private scheduleEvents(until: number, now: number): void {
    const L = this.engine.listenerPos(this.ear);
    for (const k of EVENT_KEYS) {
      let t = this.nextEvent.get(k) ?? Infinity;
      if (!Number.isFinite(t)) { t = now + this.interval(k); this.nextEvent.set(k, t); continue; }
      if (t < now) t = now + this.interval(k); // missed during a stall: re-drawn from now (memoryless), not replayed
      while (t < until) {
        if (t >= this.hushUntil) {
          const ev = CFG.events[k];
          const vol = lerp(ev.volume[0], ev.volume[1], this.rng.next());
          let pos: Vec3 | undefined;
          if (ev.dist[1] > 0) {
            const a = this.rng.next() * Math.PI * 2, d = lerp(ev.dist[0], ev.dist[1], this.rng.next());
            // never below the floor the listener stands on (y = 0 is the floor of every level)
            pos = { x: L.x + Math.cos(a) * d, y: Math.max(0, lerp(ev.height[0], ev.height[1], this.rng.next())), z: L.z + Math.sin(a) * d };
          }
          this.engine.play(ev.id, { pos, volume: vol, when: Math.max(t, now) });
          this.counts[k] = (this.counts[k] ?? 0) + 1;
        }
        t += this.interval(k);
      }
      this.nextEvent.set(k, t);
    }
  }

  /** Phrases: one pass at a time, at a random place around the listener (it stays there while the listener moves). A
   *  stall or a hush delays a pass, never drops or doubles it; phases without events (lobby, loading, ended) start none. */
  private schedulePhrases(until: number, now: number): void {
    if (this.nextPhrase.size === 0) return;
    this.prunePhrases();
    const L = this.engine.listenerPos(this.ear);
    for (const [k, next] of this.nextPhrase) {
      let t = Math.max(next, now);
      if (t >= until) continue;
      if (this.phase.eventMul <= 0) { this.nextPhrase.set(k, until); continue; }
      if (t < this.hushUntil) { this.nextPhrase.set(k, this.hushUntil); continue; }
      const c = CFG.phrases[k];
      const a = this.rng.next() * Math.PI * 2, d = lerp(c.dist[0], c.dist[1], this.rng.next());
      // never below the floor the listener stands on (y = 0 is the floor of every level)
      const pos = { x: L.x + Math.cos(a) * d, y: Math.max(0, lerp(c.height[0], c.height[1], this.rng.next())), z: L.z + Math.sin(a) * d };
      const h = this.engine.play(c.id, { pos, volume: lerp(c.volume[0], c.volume[1], this.rng.next()) * (this.floor.phrases?.[k] ?? 0), when: t });
      if (h.playing) this.phrasing.add(h);
      this.counts[k] = (this.counts[k] ?? 0) + 1;
      let dur = 0;
      for (const b of this.engine.bufferInfo(c.id)) dur = Math.max(dur, b.duration);
      t += dur + lerp(c.gapS[0], c.gapS[1], this.rng.next());
      this.nextPhrase.set(k, t);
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

  /** Bed modulation (config `mod`): gust = gain dips, swell = gain + cutoff rise/fall, wander = cutoff + gain drift. */
  private scheduleMod(b: Bed, until: number): void {
    const m = b.mod; // validated by modProblems() when the bed was built
    if (m.kind === 'none') return;
    const filt = m.filter !== undefined ? b.filters[m.filter] : undefined;
    const ev = m.everyS!, g = b.modGain.gain;
    while (b.next < until) {
      const t = b.next, d = lerp(ev[0], ev[1], this.rng.next());
      if (m.kind === 'gust') {
        g.setTargetAtTime(1 - m.depth! * this.rng.next(), t, d / 3);
      } else if (m.kind === 'swell') {
        const rise = d * m.riseFrac!, peak = lerp(m.peak![0], m.peak![1], this.rng.next()), hz = m.hzRange!;
        g.setTargetAtTime(peak, t, rise / 3);
        g.setTargetAtTime(m.floor!, t + rise, (d - rise) / 3);
        if (filt) { filt.frequency.setTargetAtTime(lerp(hz[0], hz[1], peak), t, rise / 3); filt.frequency.setTargetAtTime(hz[0], t + rise, (d - rise) / 3); }
      } else {
        const gr = m.gainRange!;
        if (filt) filt.frequency.setTargetAtTime(lerp(m.hzRange![0], m.hzRange![1], this.rng.next()), t, d / 3);
        g.setTargetAtTime(lerp(gr[0], gr[1], this.rng.next()), t, d / 3);
      }
      b.next = t + d;
    }
  }
}
