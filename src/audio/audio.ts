// AudioEngine (docs/API.md): Web Audio buses, a capped voice pool with priorities, HRTF positional voices with
// per-bank distance models, occlusion through an injected occluder counter (lowpass + gain, smoothed, re-evaluated
// at a fixed rate per voice), virtual loops, duck() for the catch, and the override seam for every recording.
// Never throws while the context is suspended or a file is missing: it warns once and returns a silent handle.

import * as THREE from 'three';
import bankJson from '../config/audio.json';
import type { Vec3 } from '../sim/types';
import { Rng, hashString } from '../core/rng';
import {
  parseBank, resolveVariants, settleOverride, buildRecipe, overrideIds, pickVariant, pickRate, distanceGain, edgeFade, occlusionTarget,
  type BankJson, type BusId, type OverrideManifest, type SoundEntry, type VariantSpec,
} from './bank';
import { processVariant, compose, dbToGain, peakOf, softClipCurve, type ProcessParams, type ProcessReport } from './dsp';
import { renderSynth, resolveSynthParams } from './procedural';

export type { BusId } from './bank';
export type BusName = 'master' | BusId;

export interface PlayOptions {
  pos?: Vec3;
  volume?: number;
  rate?: number;
  loop?: boolean;
  bus?: BusId;
  /** context time to start at (default: now). Used by schedulers (ambience, offline renders). */
  when?: number;
  /** override the bank priority (0..10) */
  priority?: number;
}

/** `playing` stays true for a loop while it is virtual (out of range / pool full); false once stopped or ended. */
export interface SoundHandle { stop(fadeS?: number): void; setPos(p: Vec3): void; setVolume(v: number): void; readonly playing: boolean }

export interface VariantReport extends ProcessReport { id: string; variant: number; file: string; source: 'file' | 'override' | 'synth' | 'compose'; channelsIn: number }
export interface EngineStats {
  expectedFiles: number; loadedFiles: number; failedFiles: string[]; bytes: number; overrides: string[]; unknownOverrides: string[];
  sounds: number; silentSounds: string[]; synthSounds: number; voices: number; virtual: number; maxVoices: number; loadMs: number;
  /** one-shots dropped because their `when` was more than engine.lateDropS in the past (a scheduler fell behind) */
  lateDropped: number;
}

type EngineCfg = typeof bankJson.engine;

/** Give the main thread back (input, frames) between chunks of synchronous bank processing. A MessageChannel round trip
 *  is not clamped in a background tab the way timers are; scheduler.yield() where the browser has it. */
function yieldToMain(): Promise<void> {
  const sch = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (sch?.yield) return sch.yield();
  if (typeof MessageChannel === 'undefined') return Promise.resolve();
  return new Promise((res) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); res(); }; c.port2.postMessage(0); });
}
const BANK = bankJson as unknown as BankJson & { engine: EngineCfg };

interface LoadedSound { entry: SoundEntry; buffers: AudioBuffer[]; last: number; overridden: boolean }

const DEAD: SoundHandle = Object.freeze({ stop() {}, setPos() {}, setVolume() {}, playing: false });

/** Distance without Math.hypot (its V8 builtin allocates an argument array on every call; this runs per voice per frame). */
function dist(a: Vec3, b: Vec3): number { const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z; return Math.sqrt(dx * dx + dy * dy + dz * dz); }

/** Move an AudioParam toward a value without the cancelScheduledValues jump. */
function glide(p: AudioParam, v: number, now: number, tc: number): void {
  const q = p as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (q.cancelAndHoldAtTime) q.cancelAndHoldAtTime(now);
  else { const cur = p.value; p.cancelScheduledValues(now); p.setValueAtTime(cur, now); }
  p.setTargetAtTime(v, now, Math.max(1e-3, tc));
}

class Voice {
  src!: AudioBufferSourceNode;
  gain!: GainNode;
  lp: BiquadFilterNode | null = null;
  occ: GainNode | null = null;
  panner: PannerNode | null = null;
  nextOccAt = 0;
  occN = 0;
  lastCut = -1;
  lastOcc = -1;
  constructor(readonly handle: Handle) {}
}

class Handle implements SoundHandle {
  state: 'playing' | 'virtual' | 'stopped' = 'playing';
  voice: Voice | null = null;
  nextTryAt = 0;
  constructor(
    private readonly engine: AudioEngine, readonly sound: LoadedSound, public pos: Vec3 | null, public volume: number,
    readonly rate: number, readonly loop: boolean, readonly bus: BusId, readonly priority: number,
  ) {}
  get playing(): boolean { return this.state !== 'stopped'; }
  stop(fadeS = 0): void { this.engine._stop(this, fadeS); }
  setPos(p: Vec3): void { this.pos = { x: p.x, y: p.y, z: p.z }; this.engine._moved(this); }
  setVolume(v: number): void { this.volume = v; this.engine._volume(this); }
}

export class AudioEngine {
  private ctx: BaseAudioContext | null;
  private readonly offline: boolean;
  private readonly cfg: EngineCfg;
  private readonly bank = parseBank(BANK);
  private readonly sounds = new Map<string, LoadedSound>();
  private readonly random: () => number;
  private readonly baseUrl: string;
  private master!: GainNode;
  /** last node of the graph (master -> safety clipper); connected to the destination or the THREE.AudioListener */
  private out!: AudioNode;
  private duckGain!: GainNode;
  private readonly busGain = new Map<BusId, GainNode>();
  private readonly busBypass = new Map<BusId, GainNode>();
  private readonly hushGain = new Map<BusId, GainNode>();
  /** reverb feed per bus, positional voices only (a heartbeat or a sting inside your head stays dry): fader -> hush -> sends */
  private readonly wetFader = new Map<BusId, GainNode>();
  private readonly wetHush = new Map<BusId, GainNode>();
  private busLevel: Record<BusName, number>;
  private threeListener: THREE.AudioListener | null = null;
  private readonly voices = new Set<Voice>();
  private readonly virtuals = new Set<Handle>();
  private readonly tickers = new Set<(dt: number, now: number) => void>();
  private readonly warned = new Set<string>();
  private occlusionFn: ((from: Vec3, to: Vec3) => number) | null = null;
  private readonly listener: Vec3 = { x: 0, y: 0, z: 0 };
  private yaw = 0;
  /** occluder count -> lowpass cutoff / linear gain (precomputed: no per-frame objects) */
  private readonly occCut: number[] = [];
  private readonly occGain: number[] = [];
  private readonly scratch: Handle[] = [];
  private reportsList: VariantReport[] = [];
  private st: EngineStats;
  private gestureHooked = false;
  /** room reverb (set per floor by Ambience): reverb feeds (wetFader -> wetHush) of sfx/amb/music -> sends -> convolver -> duck (the catch cuts it) */
  private reverb: { conv: ConvolverNode; ret: GainNode; sends: Map<BusId, GainNode>; durS: number; levels: Partial<Record<BusId, number>> } | null = null;

  private readonly panningModel: PanningModelType;

  /** panningModel overrides audio.json engine.panningModel: offline probes pass 'equalpower' (an HRTF PannerNode stalls
   *  OfflineAudioContext rendering in headless Chromium here: 8 of 8 renders stopped at the first positional voice). */
  constructor(opts: { context?: BaseAudioContext; random?: () => number; baseUrl?: string; panningModel?: PanningModelType } = {}) {
    this.ctx = opts.context ?? null;
    this.panningModel = opts.panningModel ?? (BANK.engine.panningModel as PanningModelType);
    this.offline = typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext;
    this.cfg = BANK.engine;
    this.random = opts.random ?? Math.random;
    this.baseUrl = opts.baseUrl ?? (import.meta.env?.BASE_URL ?? '/');
    this.busLevel = { master: 1, sfx: 1, ui: 1, amb: 1, music: 1 };
    this.st = { expectedFiles: 0, loadedFiles: 0, failedFiles: [], bytes: 0, overrides: [], unknownOverrides: [], sounds: 0, silentSounds: [], synthSounds: 0, voices: 0, virtual: 0, maxVoices: this.cfg.maxVoices, loadMs: 0, lateDropped: 0 };
    const oc = this.cfg.occlusion;
    for (let k = 0; k <= oc.maxOccluders; k++) { const t = occlusionTarget(k, oc.cutoffHz, oc.dbPerOccluder, oc.maxOccluders); this.occCut.push(t.cutoff); this.occGain.push(t.gain); }
    if (this.ctx) this.buildGraph();
  }

  // ───────────────────────────── setup ─────────────────────────────

  get context(): BaseAudioContext { return this.ensure(); }

  private ensure(): BaseAudioContext {
    if (!this.ctx) {
      const AC = (globalThis as unknown as { AudioContext: typeof AudioContext }).AudioContext;
      this.ctx = new AC({ latencyHint: 'interactive' });
      this.buildGraph();
    }
    return this.ctx;
  }

  private buildGraph(): void {
    const ctx = this.ctx!;
    this.master = ctx.createGain();
    this.master.gain.value = this.cfg.buses.master;
    // safety net: a soft clipper after the master (linear below the knee, never above the ceiling)
    const sf = this.cfg.safety;
    const pre = ctx.createGain();
    pre.gain.value = 1 / dbToGain(sf.rangeDb);
    const shaper = ctx.createWaveShaper();
    shaper.curve = softClipCurve(sf.kneeDb, sf.ceilingDb, sf.rangeDb, sf.points) as Float32Array<ArrayBuffer>;
    shaper.oversample = 'none';
    this.master.connect(pre);
    pre.connect(shaper);
    this.out = shaper;
    this.out.connect(ctx.destination);
    this.duckGain = ctx.createGain();
    this.duckGain.connect(this.master);
    for (const b of ['sfx', 'ui', 'amb', 'music'] as BusId[]) {
      const g = ctx.createGain();
      g.gain.value = this.cfg.buses[b];
      this.busGain.set(b, g);
      if (b === 'ui') { g.connect(this.master); continue; }
      const h = ctx.createGain();
      this.hushGain.set(b, h);
      g.connect(h);
      h.connect(this.duckGain);
      const by = ctx.createGain();
      by.gain.value = this.cfg.buses[b];
      by.connect(this.master);
      this.busBypass.set(b, by);
      const wf = ctx.createGain(), wh = ctx.createGain();
      wf.gain.value = this.cfg.buses[b];
      wf.connect(wh);
      this.wetFader.set(b, wf);
      this.wetHush.set(b, wh);
    }
  }

  /** Attach the Web Audio listener to the camera (three's AudioListener follows the camera's world matrix). */
  init(camera: THREE.Camera): void {
    const ctx = this.ensure();
    if (this.offline) return;
    if (!this.threeListener) {
      THREE.AudioContext.setContext(ctx as AudioContext);
      this.threeListener = new THREE.AudioListener();
      this.out.disconnect();
      this.out.connect(this.threeListener.getInput());
    }
    this.threeListener.removeFromParent();
    camera.add(this.threeListener);
    this.hookGesture();
  }

  private hookGesture(): void {
    if (this.gestureHooked || typeof window === 'undefined') return;
    this.gestureHooked = true;
    const go = () => { void this.resume(); };
    window.addEventListener('pointerdown', go, { capture: true });
    window.addEventListener('keydown', go, { capture: true });
  }

  /** Call after a user gesture. Safe to call any time; never throws. */
  async resume(): Promise<void> {
    const ctx = this.ensure();
    if (this.offline || ctx.state === 'running') return;
    try { await (ctx as AudioContext).resume(); } catch (e) { this.warnOnce('resume', `[audio] resume failed: ${String(e)}`); }
  }

  private live(): boolean { return this.offline || this.ensure().state === 'running'; }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(msg);
  }

  // ───────────────────────────── loading ─────────────────────────────

  private processParams(): ProcessParams { return this.cfg.process; }

  private loading: Promise<void> | null = null;

  /** Loads the whole bank (recordings + procedural) once; later calls resolve at once. `only` limits it to some ids. */
  load(onProgress?: (f01: number) => void, only?: string[]): Promise<void> {
    if (only) return this.loadInner(onProgress, only);
    if (!this.loading) this.loading = this.loadInner(onProgress);
    else void this.loading.then(() => onProgress?.(1));
    return this.loading;
  }

  private async loadInner(onProgress?: (f01: number) => void, only?: string[]): Promise<void> {
    const ctx = this.ensure();
    const t0 = performance.now();
    const manifest = await this.fetchManifest();
    const ov = overrideIds(manifest, this.bank);
    this.st.overrides = ov.known;
    this.st.unknownOverrides = ov.unknown;
    console.info(`[audio] overrides: ${ov.known.length} found${ov.known.length ? ` (${ov.known.join(', ')})` : ''}`);
    if (ov.unknown.length) console.warn(`[audio] override manifest names unknown ids: ${ov.unknown.join(', ')}`);

    const entries = [...this.bank.values()].filter((e) => !only || only.includes(e.id));
    const baseDir = this.baseUrl + this.cfg.baseDir, ovDir = this.baseUrl + this.cfg.overrideDir;
    const plan = entries.map((e) => ({ e, r: resolveVariants(e, manifest, baseDir, ovDir) }));
    const urls = [...new Set(plan.flatMap((p) => p.r.urls))];
    this.st.expectedFiles += urls.length;
    let total = urls.length + entries.length;
    let done = 0;
    const tick = () => { done++; onProgress?.(Math.min(1, done / Math.max(1, total))); };

    const decoded = new Map<string, AudioBuffer | null>();
    const decodeAll = async (list: string[]) => {
      let next = 0;
      const worker = async () => {
        while (next < list.length) {
          const url = list[next++];
          decoded.set(url, await this.fetchDecode(ctx, url));
          tick();
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, this.cfg.loadConcurrency) }, worker));
    };
    await decodeAll(urls);
    // an override whose every file failed falls back to the built-in sound (a manifest typo must not silence an id)
    for (const p of plan) {
      const r = settleOverride(p.e, p.r, (u) => !!decoded.get(u), baseDir, ovDir);
      if (r === p.r) continue;
      this.warnOnce(`ovfail:${p.e.id}`, `[audio] '${p.e.id}': every override file failed, using the built-in sound`);
      p.r = r;
    }
    const extra = [...new Set(plan.flatMap((p) => p.r.urls))].filter((u) => !decoded.has(u));
    if (extra.length) { this.st.expectedFiles += extra.length; total += extra.length; await decodeAll(extra); }
    // processing below is synchronous work per variant: hand the main thread back every loadSliceMs
    let slice = performance.now();
    const breathe = async (): Promise<void> => { if (performance.now() - slice >= this.cfg.loadSliceMs) { await yieldToMain(); slice = performance.now(); } };

    for (const { e, r } of plan) {
      if (!buildRecipe(e, r.overridden).fromFiles) continue; // a mix: built below, from the layers loaded here
      const buffers: AudioBuffer[] = [];
      r.variants.forEach((v: VariantSpec, i: number) => {
        const ab = decoded.get(r.urls[i]);
        if (!ab) return;
        const chans = Array.from({ length: ab.numberOfChannels }, (_, c) => ab.getChannelData(c));
        const spec = r.overridden ? {} : v;
        const { samples, report } = processVariant(chans, ab.sampleRate, spec, this.processParams(), { loop: e.loop, normalize: e.normalize });
        buffers.push(this.toBuffer(samples, ab.sampleRate));
        this.reportsList.push({ ...report, id: e.id, variant: i, file: v.file, source: r.overridden ? 'override' : 'file', channelsIn: ab.numberOfChannels });
      });
      if (buffers.length === 0 && e.synth) {
        if (r.variants.length > 0) this.warnOnce(`fallback:${e.id}`, `[audio] '${e.id}': recordings failed, using synth '${e.synth}'`);
        await this.renderSynthInto(e, buffers, breathe);
      }
      let out = buffers;
      if (buildRecipe(e, r.overridden).compose && buffers.length > 0) out = this.composeVariants(e, buffers);
      if (out.length === 0 && !e.bed) this.st.silentSounds.push(e.id);
      this.sounds.set(e.id, { entry: e, buffers: out, last: -1, overridden: r.overridden });
      tick();
      await breathe();
    }
    for (const { e, r } of plan) {
      if (!buildRecipe(e, r.overridden).mix) continue;
      const out = this.mixVariants(e);
      if (out.length === 0) this.st.silentSounds.push(e.id);
      this.sounds.set(e.id, { entry: e, buffers: out, last: -1, overridden: false });
      tick();
      await breathe();
    }
    this.st.sounds = this.sounds.size;
    this.st.loadMs += performance.now() - t0;
    onProgress?.(1);
    console.info(`[audio] bank: ${this.st.loadedFiles}/${this.st.expectedFiles} files (${(this.st.bytes / 1048576).toFixed(2)} MB), ${this.st.synthSounds} procedural, ${this.st.failedFiles.length} failed, ${Math.round(this.st.loadMs)} ms`);
  }

  private async fetchManifest(): Promise<OverrideManifest | null> {
    try {
      const r = await fetch(this.baseUrl + this.cfg.overrideManifest, { cache: 'no-cache' });
      if (!r.ok) return null;
      return (await r.json()) as OverrideManifest;
    } catch {
      return null;
    }
  }

  private async fetchDecode(ctx: BaseAudioContext, url: string): Promise<AudioBuffer | null> {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.arrayBuffer();
      this.st.bytes += data.byteLength;
      const ab = await ctx.decodeAudioData(data);
      this.st.loadedFiles++;
      return ab;
    } catch (e) {
      this.st.failedFiles.push(url);
      this.warnOnce(`file:${url}`, `[audio] could not load ${url}: ${String(e)}`);
      return null;
    }
  }

  private toBuffer(samples: Float32Array, sr: number): AudioBuffer {
    const b = this.ensure().createBuffer(1, samples.length, sr);
    b.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    return b;
  }

  private async renderSynthInto(e: SoundEntry, out: AudioBuffer[], breathe: () => Promise<void>): Promise<void> {
    let params: Record<string, unknown>;
    try { params = resolveSynthParams(e.synth!, BANK.synths ?? {}); } catch (err) { this.warnOnce(`synth:${e.id}`, `[audio] '${e.id}': ${String(err)}`); return; }
    const sr = this.ensure().sampleRate;
    for (let k = 0; k < e.synthVariants; k++) {
      const rng = new Rng(hashString(`${e.id}:${k}`));
      try {
        const raw = renderSynth(e.synth!, params, sr, () => rng.next());
        const { samples, report } = processVariant([raw], sr, {}, this.processParams(), { loop: e.loop, normalize: e.normalize, raw: true });
        out.push(this.toBuffer(samples, sr));
        this.reportsList.push({ ...report, id: e.id, variant: k, file: `synth:${e.synth}`, source: 'synth', channelsIn: 1 });
      } catch (err) {
        this.warnOnce(`synth:${e.id}`, `[audio] '${e.id}': synth failed: ${String(err)}`);
      }
      await breathe();
    }
    if (out.length) this.st.synthSounds++;
  }

  private composeVariants(e: SoundEntry, hits: AudioBuffer[]): AudioBuffer[] {
    const c = e.compose!;
    const rng = new Rng(hashString(`compose:${e.id}`));
    const sr = hits[0].sampleRate;
    const data = hits.map((b) => b.getChannelData(0));
    const out: AudioBuffer[] = [];
    for (let k = 0; k < c.variants; k++) {
      const count = rng.int(c.count[0], c.count[1]);
      const gaps = Array.from({ length: count - 1 }, () => rng.float(c.gapS[0], c.gapS[1]));
      const gains = Array.from({ length: count }, () => -rng.float(0, c.gainJitterDb));
      const s = compose(data, sr, count, gaps, gains, (n) => rng.int(0, n - 1));
      const g = dbToGain(this.cfg.process.targetPeakDb) / Math.max(1e-9, peakOf(s));
      for (let i = 0; i < s.length; i++) s[i] *= g;
      out.push(this.toBuffer(s, sr));
      this.reportsList.push({ id: e.id, variant: k, file: `compose:${count} hits`, source: 'compose', channelsIn: 1, leadMs: 0, peakDbBefore: 0, peakDbAfter: this.cfg.process.targetPeakDb, durS: s.length / sr, trimmedMs: 0 });
    }
    return out;
  }

  /** Layer other ids' processed buffers into new variants (mix entries): each variant takes a random variant of every
   *  layer at its offset and gain, then is peak-normalised like a file. A missing layer warns and is left out. */
  private mixVariants(e: SoundEntry): AudioBuffer[] {
    const m = e.mix!;
    const rng = new Rng(hashString(`mix:${e.id}`));
    const layers = m.layers.map((l) => ({ l, s: this.sounds.get(l.id) })).filter(({ l, s }) => {
      if (s && s.buffers.length > 0) return true;
      this.warnOnce(`mix:${e.id}:${l.id}`, `[audio] '${e.id}': mix layer '${l.id}' has no data, left out`);
      return false;
    });
    if (layers.length === 0) return [];
    const sr = layers[0].s!.buffers[0].sampleRate;
    const out: AudioBuffer[] = [];
    for (let k = 0; k < m.variants; k++) {
      const parts = layers.map(({ l, s }) => ({ x: s!.buffers[rng.int(0, s!.buffers.length - 1)].getChannelData(0), o: Math.round((l.atS ?? 0) * sr), g: dbToGain(l.gainDb ?? 0) }));
      const len = Math.max(...parts.map((q) => q.o + q.x.length));
      const y = new Float32Array(len);
      for (const q of parts) for (let i = 0; i < q.x.length; i++) y[q.o + i] += q.x[i] * q.g;
      const g = dbToGain(this.cfg.process.targetPeakDb) / Math.max(1e-9, peakOf(y));
      for (let i = 0; i < len; i++) y[i] *= g;
      out.push(this.toBuffer(y, sr));
      this.reportsList.push({ id: e.id, variant: k, file: `mix:${m.layers.map((l) => l.id).join('+')}`, source: 'compose', channelsIn: 1, leadMs: 0, peakDbBefore: 0, peakDbAfter: this.cfg.process.targetPeakDb, durS: len / sr, trimmedMs: 0 });
    }
    return out;
  }

  /** Reuse another engine's decoded buffers (same sample rate) — for OfflineAudioContext renders. */
  shareBuffersFrom(other: AudioEngine): void {
    for (const [id, s] of other.sounds) this.sounds.set(id, { ...s, last: -1 });
    this.st.sounds = this.sounds.size;
  }

  // ───────────────────────────── playback ─────────────────────────────

  has(id: string): boolean { return (this.sounds.get(id)?.buffers.length ?? 0) > 0; }

  play(id: string, o: PlayOptions = {}): SoundHandle {
    const s = this.sounds.get(id);
    if (!s) { this.warnOnce(`missing:${id}`, `[audio] unknown or unloaded sound '${id}'`); return DEAD; }
    if (s.buffers.length === 0) { this.warnOnce(`empty:${id}`, `[audio] sound '${id}' has no playable data`); return DEAD; }
    const e = s.entry;
    const loop = o.loop ?? e.loop;
    if (loop && !e.loop) {
      // a one-shot asked to loop: play its loop version if it has one (drip -> drip_loop), else warn when it is short
      const alt = e.loopAs ? this.sounds.get(e.loopAs) : undefined;
      if (alt && alt.entry.loop && alt.buffers.length > 0) return this.play(alt.entry.id, o);
      if (!this.warned.has(`shortloop:${id}`)) {
        let shortest = Infinity;
        for (const b of s.buffers) shortest = Math.min(shortest, b.duration);
        if (shortest < this.cfg.minLoopS) this.warnOnce(`shortloop:${id}`, `[audio] '${id}' is a ${shortest.toFixed(2)} s one-shot played as a loop (give it loopAs)`);
      }
    }
    if (!loop && o.when !== undefined && o.when < this.ensure().currentTime - this.cfg.lateDropS) { this.st.lateDropped++; return DEAD; }
    const h = new Handle(this, s, o.pos ? { x: o.pos.x, y: o.pos.y, z: o.pos.z } : null, o.volume ?? 1, o.rate ?? pickRate(e.rate, this.random), loop, o.bus ?? e.bus, o.priority ?? e.priority);
    if (!this.live()) {
      if (!loop) { this.warnOnce('suspended', '[audio] context suspended: one-shots are dropped until resume()'); return DEAD; }
      h.state = 'virtual'; this.virtuals.add(h); return h;
    }
    if (h.pos && dist(h.pos, this.listener) > e.max) {
      if (!loop) return DEAD;
      h.state = 'virtual'; this.virtuals.add(h); return h;
    }
    if (!this.realize(h, o.when)) {
      if (!loop) return DEAD;
      h.state = 'virtual'; this.virtuals.add(h);
    }
    return h;
  }

  private audibility(h: Handle, occN: number): number {
    const e = h.sound.entry;
    let a = Math.min(1, e.volume * h.volume);
    if (h.pos) {
      const d = dist(h.pos, this.listener);
      a *= distanceGain(e.model, d, e.ref, e.max, e.rolloff) * edgeFade(d, e.max, this.cfg.edgeFadeFrom) * this.occGain[this.occIndex(occN)];
    }
    return a;
  }

  private score(h: Handle, occN: number): number { return h.priority + this.audibility(h, occN); }

  private occIndex(n: number): number { return Math.max(0, Math.min(this.cfg.occlusion.maxOccluders, Math.round(n))); }

  private realize(h: Handle, when?: number): boolean {
    const ctx = this.ensure();
    if (this.voices.size >= this.cfg.maxVoices) {
      let victim: Voice | null = null, vs = Infinity;
      for (const v of this.voices) { const sc = this.score(v.handle, v.occN); if (sc < vs) { vs = sc; victim = v; } }
      if (victim && h.priority + 1 <= vs + this.cfg.stealMargin) return false; // cannot win even unoccluded at full volume
      const occ0 = h.pos && this.occlusionFn ? this.occlusionFn(h.pos, this.listener) : 0;
      if (!victim || this.score(h, occ0) <= vs + this.cfg.stealMargin) return false;
      this.steal(victim);
    }
    const s = h.sound, e = s.entry;
    const idx = pickVariant(s.buffers.length, s.last, this.random);
    s.last = idx;
    const buf = s.buffers[idx];
    const v = new Voice(h);
    v.src = ctx.createBufferSource();
    v.src.buffer = buf;
    v.src.loop = h.loop;
    v.src.playbackRate.value = h.rate;
    v.gain = ctx.createGain();
    v.gain.gain.value = e.volume * h.volume;
    v.src.connect(v.gain);
    const out = e.noDuck && h.bus !== 'ui' ? this.busBypass.get(h.bus)! : this.busGain.get(h.bus)!;
    const now = ctx.currentTime;
    if (h.pos) {
      v.lp = ctx.createBiquadFilter();
      v.lp.type = 'lowpass';
      v.lp.Q.value = this.cfg.occlusion.q;
      v.occ = ctx.createGain();
      v.panner = ctx.createPanner();
      v.panner.panningModel = this.panningModel;
      v.panner.distanceModel = e.model;
      v.panner.refDistance = e.ref;
      v.panner.maxDistance = e.max;
      v.panner.rolloffFactor = e.model === 'linear' ? Math.min(1, e.rolloff) : e.rolloff;
      v.panner.positionX.value = h.pos.x; v.panner.positionY.value = h.pos.y; v.panner.positionZ.value = h.pos.z;
      v.gain.connect(v.lp); v.lp.connect(v.occ); v.occ.connect(v.panner); v.panner.connect(out);
      const wet = e.noDuck ? undefined : this.wetFader.get(h.bus);
      if (wet) v.panner.connect(wet); // positional voices feed the room reverb (post-panner: the echo comes from where it is)
      // first occlusion evaluation happens now and is applied without a glide (a sound behind walls starts muffled)
      v.occN = this.occlusionFn ? this.occlusionFn(h.pos, this.listener) : 0;
      v.nextOccAt = now + this.random() / this.cfg.occlusion.evalHz;
      this.applyOcclusion(v, now, true);
    } else {
      v.gain.connect(out);
    }
    const start = Math.max(now, when ?? now);
    if (h.loop) v.src.start(start, this.random() * buf.duration);
    else v.src.start(start);
    v.src.onended = () => {
      if (!this.voices.has(v)) return;
      this.release(v);
      if (!h.loop && h.voice === v) { h.voice = null; h.state = 'stopped'; }
    };
    h.voice = v;
    h.state = 'playing';
    this.voices.add(v);
    return true;
  }

  private applyOcclusion(v: Voice, now: number, immediate: boolean): void {
    const h = v.handle;
    if (!h.pos || !v.lp || !v.occ) return;
    const e = h.sound.entry, oc = this.cfg.occlusion, k = this.occIndex(v.occN);
    const cut = this.occCut[k];
    const g = this.occGain[k] * edgeFade(dist(h.pos, this.listener), e.max, this.cfg.edgeFadeFrom);
    if (immediate) { v.lp.frequency.value = cut; v.occ.gain.value = g; }
    else {
      if (Math.abs(cut - v.lastCut) > 1) glide(v.lp.frequency, cut, now, oc.smoothS);
      if (Math.abs(g - v.lastOcc) > 1e-3) glide(v.occ.gain, g, now, oc.smoothS);
    }
    v.lastCut = cut; v.lastOcc = g;
  }

  private release(v: Voice): void {
    this.voices.delete(v);
    try { v.src.disconnect(); v.gain.disconnect(); v.lp?.disconnect(); v.occ?.disconnect(); v.panner?.disconnect(); } catch { /* already disconnected */ }
  }

  private fadeAndStop(v: Voice, fadeS: number): void {
    const now = this.ensure().currentTime;
    const f = Math.max(this.cfg.minStopFadeS, fadeS);
    glide(v.gain.gain, 0, now, f / 4);
    try { v.src.stop(now + f); } catch { /* not started or already stopped */ }
    this.voices.delete(v);
    setTimeout(() => this.release(v), (f + this.cfg.cleanupPadS) * 1000);
  }

  private steal(v: Voice): void {
    const h = v.handle;
    this.fadeAndStop(v, this.cfg.stealFadeS);
    h.voice = null;
    if (h.loop) { h.state = 'virtual'; this.virtuals.add(h); } else h.state = 'stopped';
  }

  /** @internal Handle.stop */
  _stop(h: Handle, fadeS: number): void {
    if (h.state === 'stopped') return;
    this.virtuals.delete(h);
    if (h.voice) { this.fadeAndStop(h.voice, fadeS); h.voice = null; }
    h.state = 'stopped';
  }

  /** @internal Handle.setPos */
  _moved(h: Handle): void {
    const v = h.voice;
    if (!v?.panner || !h.pos) return;
    const now = this.ensure().currentTime;
    const tc = this.cfg.volumeSmoothS;
    glide(v.panner.positionX, h.pos.x, now, tc); glide(v.panner.positionY, h.pos.y, now, tc); glide(v.panner.positionZ, h.pos.z, now, tc);
  }

  /** @internal Handle.setVolume */
  _volume(h: Handle): void {
    if (!h.voice) return;
    glide(h.voice.gain.gain, h.sound.entry.volume * h.volume, this.ensure().currentTime, this.cfg.volumeSmoothS);
  }

  // ───────────────────────────── mix ─────────────────────────────

  setOcclusion(fn: (from: Vec3, to: Vec3) => number): void { this.occlusionFn = fn; }

  /** v01 is the settings slider; gain = mix level · v01^settingsCurve. */
  setBus(bus: BusName, v01: number): void {
    this.ensure();
    const v = Math.max(0, Math.min(1, v01));
    this.busLevel[bus] = v;
    const g = Math.pow(v, this.cfg.settingsCurve);
    const now = this.ctx!.currentTime;
    if (bus === 'master') { glide(this.master.gain, this.cfg.buses.master * g, now, this.cfg.busSmoothS); return; }
    glide(this.busGain.get(bus)!.gain, this.cfg.buses[bus] * g, now, this.cfg.busSmoothS);
    const wf = this.wetFader.get(bus);
    if (wf) glide(wf.gain, this.cfg.buses[bus] * g, now, this.cfg.busSmoothS);
    const by = this.busBypass.get(bus);
    if (by) glide(by.gain, this.cfg.buses[bus] * g, now, this.cfg.busSmoothS);
  }

  /** The catch: cut everything but the ui bus and noDuck sounds to floor·(amount) for `seconds`, then recover. */
  duck(amount01: number, seconds: number): void {
    const ctx = this.ensure();
    const d = this.cfg.duck;
    const now = ctx.currentTime;
    const target = 1 - Math.max(0, Math.min(1, amount01)) * (1 - d.floor);
    glide(this.duckGain.gain, target, now, d.attackS / 3);
    this.duckGain.gain.setTargetAtTime(1, now + d.attackS + Math.max(0, seconds), d.releaseS / 3);
  }

  /** Silence as warning (used by Ambience.hush): amb + music fade to `level`, hold, come back. */
  hush(level01: number, attackS: number, holdS: number, releaseS: number): void {
    const now = this.ensure().currentTime;
    for (const b of ['amb', 'music'] as BusId[]) {
      for (const g of [this.hushGain.get(b)!.gain, this.wetHush.get(b)!.gain]) {
        glide(g, level01, now, attackS / 3);
        g.setTargetAtTime(1, now + attackS + holdS, releaseS / 3);
      }
    }
  }

  /** Room reverb for the current floor (Ambience sets it from audio.json). `ir` must be at the context sample rate (a
   *  ConvolverNode refuses others); it is used as is (normalize off: a unit-energy IR keeps the send level meaningful).
   *  sends[bus] = linear send level of the bus's reverb feed: positional voices (and what Ambience routes through
   *  reverbInput) after the bus fader and hush; non-positional voices stay dry. A new reverb fades in over fadeS while the old one
   *  fades out and is released after its tail; null = fade the reverb out. */
  setReverb(ir: AudioBuffer | null, sends: Partial<Record<BusId, number>> = {}, fadeS = 0.5): void {
    const ctx = this.ensure(), now = ctx.currentTime, tc = Math.max(1e-3, fadeS / 3);
    const old = this.reverb;
    this.reverb = null;
    if (old) {
      for (const g of old.sends.values()) glide(g.gain, 0, now, tc);
      const release = () => {
        for (const [b, g] of old.sends) { try { this.wetHush.get(b)?.disconnect(g); } catch { /* gone */ } try { g.disconnect(); } catch { /* gone */ } }
        try { old.conv.disconnect(); old.ret.disconnect(); } catch { /* gone */ }
      };
      // offline renders keep it connected (its sends are at zero): a timer would cut the tail of a render in progress
      if (!this.offline && typeof setTimeout !== 'undefined') setTimeout(release, (fadeS + old.durS + this.cfg.cleanupPadS) * 1000);
    }
    if (!ir) return;
    const conv = ctx.createConvolver();
    conv.normalize = false;
    conv.buffer = ir;
    const ret = ctx.createGain();
    conv.connect(ret);
    ret.connect(this.duckGain);
    const map = new Map<BusId, GainNode>();
    const levels: Partial<Record<BusId, number>> = {};
    for (const b of ['sfx', 'amb', 'music'] as BusId[]) {
      const v = sends[b] ?? 0;
      if (!(v > 0)) continue;
      const g = ctx.createGain();
      g.gain.value = fadeS > 0 ? 0 : v;
      this.wetHush.get(b)!.connect(g);
      g.connect(conv);
      if (fadeS > 0) glide(g.gain, v, now, tc);
      map.set(b, g);
      levels[b] = v;
    }
    this.reverb = { conv, ret, sends: map, durS: ir.duration, levels };
  }

  /** Reverb feed of a bus (fader and hush applied after it): Ambience routes non-positional loops that belong in the
   *  room (the finale music box) here as well as to busInput(). Nothing reaches the reverb otherwise but positional voices. */
  reverbInput(bus: BusId): AudioNode { this.ensure(); return this.wetFader.get(bus) ?? this.busGain.get(bus)!; }

  /** The current room reverb: IR length and send levels (debug / tests). */
  reverbInfo(): { active: boolean; durS: number; sends: Partial<Record<BusId, number>> } {
    return this.reverb ? { active: true, durS: this.reverb.durS, sends: { ...this.reverb.levels } } : { active: false, durS: 0, sends: {} };
  }

  /** Input node of a bus (Ambience connects its live layers here). */
  busInput(bus: BusId): AudioNode { this.ensure(); return this.busGain.get(bus)!; }

  /** Ambience and other schedulers register here; called from update() with the context time. */
  addTicker(fn: (dt: number, now: number) => void): () => void { this.tickers.add(fn); return () => this.tickers.delete(fn); }

  /** Ear position of the last update(); fills `out` when given (no allocation). */
  listenerPos(out?: Vec3): Vec3 {
    const o = out ?? { x: 0, y: 0, z: 0 };
    o.x = this.listener.x; o.y = this.listener.y; o.z = this.listener.z;
    return o;
  }

  /** A decoded, processed buffer of an id (random variant unless k is given); null when it has none. Ambience uses it
   *  for bed overrides (amb_rain ...: only an override file gives those ids data). */
  bufferOf(id: string, k?: number): AudioBuffer | null {
    const s = this.sounds.get(id);
    if (!s || s.buffers.length === 0) return null;
    return s.buffers[k ?? Math.min(s.buffers.length - 1, Math.floor(this.random() * s.buffers.length))] ?? null;
  }

  // ───────────────────────────── per frame ─────────────────────────────

  /** listener.pos = ear position (camera); yaw 0 looks toward −Z. Drives culling, occlusion and (without a camera) the Web Audio listener. */
  update(dt: number, listener: { pos: Vec3; yaw: number }): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.listener.x = listener.pos.x; this.listener.y = listener.pos.y; this.listener.z = listener.pos.z;
    this.yaw = listener.yaw;
    if (!this.threeListener) this.setRawListener(ctx);
    const now = ctx.currentTime;
    for (const fn of this.tickers) fn(dt, now);
    const oc = this.cfg.occlusion;
    // steal() deletes the current voice from the Set: allowed while iterating a Set, and nothing is added here
    for (const v of this.voices) {
      const h = v.handle;
      if (!h.pos || !v.panner) continue;
      const d = dist(h.pos, this.listener);
      if (h.loop && d > h.sound.entry.max * this.cfg.cullHysteresis) { this.steal(v); continue; }
      if (now >= v.nextOccAt) {
        v.occN = this.occlusionFn ? this.occlusionFn(h.pos, this.listener) : 0;
        v.nextOccAt = Math.max(v.nextOccAt + 1 / oc.evalHz, now);
      }
      this.applyOcclusion(v, now, false);
    }
    if (this.live() && this.virtuals.size > 0) {
      // realize() may steal a loop into `virtuals`: walk a snapshot (reused array) so it is not retried this frame
      const list = this.scratch;
      list.length = 0;
      for (const h of this.virtuals) list.push(h);
      for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (now < h.nextTryAt) continue;
        h.nextTryAt = now + this.cfg.virtualRetryS;
        if (h.pos && dist(h.pos, this.listener) > h.sound.entry.max) continue;
        if (this.realize(h)) this.virtuals.delete(h);
      }
      list.length = 0;
    }
    this.st.voices = this.voices.size;
    this.st.virtual = this.virtuals.size;
  }

  private setRawListener(ctx: BaseAudioContext): void {
    const l = ctx.listener;
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    if (l.positionX) {
      l.positionX.value = this.listener.x; l.positionY.value = this.listener.y; l.positionZ.value = this.listener.z;
      l.forwardX.value = fx; l.forwardY.value = 0; l.forwardZ.value = fz;
      l.upX.value = 0; l.upY.value = 1; l.upZ.value = 0;
    } else {
      const legacy = l as unknown as { setPosition(x: number, y: number, z: number): void; setOrientation(a: number, b: number, c: number, d: number, e: number, f: number): void };
      legacy.setPosition(this.listener.x, this.listener.y, this.listener.z);
      legacy.setOrientation(fx, 0, fz, 0, 1, 0);
    }
  }

  // ───────────────────────────── introspection ─────────────────────────────

  stats(): EngineStats { return { ...this.st, voices: this.voices.size, virtual: this.virtuals.size }; }
  reports(): VariantReport[] { return [...this.reportsList]; }
  /** Processed mono samples of one variant (sandbox waveforms, tests). */
  samples(id: string, variant: number): Float32Array | null { return this.sounds.get(id)?.buffers[variant]?.getChannelData(0) ?? null; }
  variantCount(id: string): number { return this.sounds.get(id)?.buffers.length ?? 0; }
  /** Channels / duration / sample rate of every playable buffer of an id (verifies mono + trims at runtime). */
  bufferInfo(id: string): Array<{ channels: number; duration: number; sampleRate: number }> {
    return (this.sounds.get(id)?.buffers ?? []).map((b) => ({ channels: b.numberOfChannels, duration: b.duration, sampleRate: b.sampleRate }));
  }
  ids(): string[] { return [...this.sounds.keys()]; }
  /** Debug: panner settings of active voices (verifies HRTF + distance model at runtime). */
  debugVoices(): Array<{ id: string; panning: string | null; model: string | null; cutoff: number | null; occ: number | null; occN: number }> {
    return [...this.voices].map((v) => ({ id: v.handle.sound.entry.id, panning: v.panner?.panningModel ?? null, model: v.panner?.distanceModel ?? null, cutoff: v.lp?.frequency.value ?? null, occ: v.occ?.gain.value ?? null, occN: v.occN }));
  }

  dispose(): void {
    for (const v of [...this.voices]) { try { v.src.stop(); } catch { /* ignore */ } this.release(v); }
    this.virtuals.clear();
    this.tickers.clear();
    if (this.reverb) { try { this.reverb.conv.disconnect(); this.reverb.ret.disconnect(); for (const g of this.reverb.sends.values()) g.disconnect(); } catch { /* ignore */ } this.reverb = null; }
    this.threeListener?.removeFromParent();
  }
}
