// Procedural sound (pure: sample rate + params + rng in → Float32Array out). Only for things that are not physical
// events (GAME.md §8): static, tape hiss, hums, drones, electronic beeps, stingers, ambience beds (rain, sea, wind, boiler,
// vent, lapping, clock), buzz loops, drips, room reverb impulse responses. Two instruments are synthesized because no CC0
// recording was found (OpenGameArt's piano sets are CC-BY): the faint piano note and the finale music box. Every level, time, frequency, Q, gain and probability comes from audio.json `synths` / `ambience` (params);
// smoothing is given as a time constant in seconds, so the result does not depend on the sample rate. The only literals
// left here are algorithm definitions: Kellet's pink-noise filter, the brown-noise leak, the SVF stability limit, the
// pulse DC offset and envelope shapes (sin², 0..1 ramps).

import { makeLoopable, peakOf } from './dsp';

export type Rand = () => number;
export type SynthParams = Record<string, unknown>;
export type SynthFn = (sr: number, p: SynthParams, rnd: Rand) => Float32Array;

// ───────────────────────────── param access (fail loudly on a missing number) ─────────────────────────────

function num(p: SynthParams, k: string): number {
  const v = p[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`synth param '${k}' missing or not a number`);
  return v;
}
function arr(p: SynthParams, k: string): number[] {
  const v = p[k];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'number')) throw new Error(`synth param '${k}' missing or not a number[]`);
  return v as number[];
}
function obj(p: SynthParams, k: string): SynthParams {
  const v = p[k];
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`synth param '${k}' missing or not an object`);
  return v as SynthParams;
}
function bool(p: SynthParams, k: string): boolean {
  const v = p[k];
  if (typeof v !== 'boolean') throw new Error(`synth param '${k}' missing or not a boolean`);
  return v;
}

/** A params block of audio.json `synths`, resolved: a block may name another block in `base` and override some of its
 *  fields (chains allowed). A missing block, a missing base or a cycle throws. */
export function resolveSynthParams(name: string, table: Record<string, SynthParams>): SynthParams {
  const chain: SynthParams[] = [];
  const seen = new Set<string>();
  for (let cur: string | undefined = name; cur !== undefined;) {
    if (seen.has(cur)) throw new Error(`synth params '${name}': 'base' cycle at '${cur}'`);
    seen.add(cur);
    const p: SynthParams | undefined = table[cur];
    if (!p) throw new Error(cur === name ? `synth params '${name}' missing` : `synth params '${name}': base '${cur}' missing`);
    chain.push(p);
    cur = typeof p.base === 'string' ? p.base : undefined;
  }
  const out: SynthParams = {};
  for (let i = chain.length - 1; i >= 0; i--) Object.assign(out, chain[i]);
  delete out.base;
  return out;
}
function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
function rr(rnd: Rand, range: number[]): number { return lerp(range[0], range[1], rnd()); }
/** Per-sample coefficient of a one-pole smoother with time constant tauS (sample-rate independent). */
function smoothK(tauS: number, sr: number): number { return 1 - Math.exp(-1 / (Math.max(1e-6, tauS) * sr)); }
/** Samples of a duration, at least one. */
function samplesOf(s: number, sr: number): number { return Math.max(1, Math.round(s * sr)); }

// ───────────────────────────── building blocks ─────────────────────────────

export function whiteNoise(n: number, rnd: Rand): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rnd() * 2 - 1;
  return x;
}

/** Pink noise (Paul Kellet's refined filter), roughly unit peak. */
export function pinkNoise(n: number, rnd: Rand): Float32Array {
  const x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    x[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return x;
}

/** Brown (red) noise: leaky integrated white, normalised to unit peak. */
export function brownNoise(n: number, rnd: Rand): Float32Array {
  const x = new Float32Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) { s = (s + 0.02 * (rnd() * 2 - 1)) / 1.02; x[i] = s; }
  return scaleToPeak(x, 1);
}

export function scaleToPeak(x: Float32Array, peak: number): Float32Array {
  const p = peakOf(x);
  if (p > 0) for (let i = 0; i < x.length; i++) x[i] *= peak / p;
  return x;
}

/** Chamberlin state-variable filter; modulated cutoff is fine (formants, sweeps). Returns band/low/high per call. */
export class Svf {
  private low = 0;
  private band = 0;
  constructor(private sr: number) {}
  run(x: number, fc: number, q: number): { low: number; band: number; high: number } {
    const f = 2 * Math.sin(Math.PI * Math.min(fc, this.sr / 6.5) / this.sr);
    const damp = 1 / Math.max(0.5, q);
    this.low += f * this.band;
    const high = x - this.low - damp * this.band;
    this.band += f * high;
    return { low: this.low, band: this.band, high };
  }
}

/** One-pole lowpass coefficient for a cutoff. */
function onePole(fc: number, sr: number): number { return 1 - Math.exp((-2 * Math.PI * fc) / sr); }

function adEnv(t: number, attack: number, decay: number): number {
  if (t < 0) return 0;
  if (t < attack) return t / attack;
  return Math.exp(-(t - attack) / Math.max(1e-4, decay));
}

function fadeEdges(x: Float32Array, sr: number, inS: number, outS: number): Float32Array {
  const a = Math.min(x.length, Math.round(inS * sr)), b = Math.min(x.length, Math.round(outS * sr));
  for (let i = 0; i < a; i++) x[i] *= i / a;
  for (let i = 0; i < b; i++) x[x.length - 1 - i] *= i / b;
  return x;
}

// ───────────────────────────── one-shot / loop generators for the bank ─────────────────────────────

/** Two low thumps (lub-dub) with a pitch drop. Fallback when the heartbeat recording is missing. */
const heartbeat: SynthFn = (sr, p) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const drop = num(p, 'drop'), dropS = num(p, 'dropS'), att = num(p, 'attackS'), dec = num(p, 'decayS');
  const beats: Array<[number, number, number]> = [[0, num(p, 'lubHz'), 1], [num(p, 'gapS'), num(p, 'dubHz'), num(p, 'dubGain')]];
  for (const [t0, f, g] of beats) {
    let ph = 0;
    for (let i = Math.round(t0 * sr); i < n; i++) {
      const t = i / sr - t0;
      const fr = f * (1 + drop * Math.exp(-t / dropS));
      ph += (2 * Math.PI * fr) / sr;
      x[i] += Math.sin(ph) * adEnv(t, att, dec) * g;
    }
  }
  return scaleToPeak(x, 1);
};

/** Bandpassed white noise with random dropouts: the camcorder/catch static. */
const staticBurst: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = whiteNoise(n, rnd);
  const hp = onePole(num(p, 'hpHz'), sr), lp = onePole(num(p, 'lpHz'), sr);
  let l1 = 0, l2 = 0, gate = 1, gateT = 0;
  const gateEvery = Math.round(sr / num(p, 'gateHz')), jitter = arr(p, 'gateJitter');
  const depth = num(p, 'gateDepth'), att = num(p, 'attackS'), rel = num(p, 'releaseS'), dur = n / sr;
  for (let i = 0; i < n; i++) {
    if (--gateT <= 0) { gate = 1 - depth * rnd(); gateT = Math.round(gateEvery * rr(rnd, jitter)); }
    l1 += hp * (x[i] - l1); const h = x[i] - l1;
    l2 += lp * (h - l2);
    const t = i / sr;
    const env = Math.min(1, t / att) * Math.min(1, Math.max(0, (dur - t) / rel));
    x[i] = l2 * gate * env;
  }
  return scaleToPeak(x, 1);
};

/** Loopable radio static: band-limited noise, crackles, a slow squelch wobble. */
const radioStatic: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = whiteNoise(n, rnd);
  const hp = onePole(num(p, 'hpHz'), sr), lp = onePole(num(p, 'lpHz'), sr);
  const crackP = num(p, 'cracklesPerS') / sr, wob = num(p, 'wobbleHz'), depth = num(p, 'wobbleDepth'), crackG = num(p, 'crackleGain');
  let l1 = 0, l2 = 0;
  for (let i = 0; i < n; i++) {
    l1 += hp * (x[i] - l1); const h = x[i] - l1;
    l2 += lp * (h - l2);
    let v = l2 * (1 - depth * (0.5 + 0.5 * Math.sin((2 * Math.PI * wob * i) / sr)));
    if (rnd() < crackP) v += (rnd() * 2 - 1) * crackG;
    x[i] = v;
  }
  return scaleToPeak(makeLoopable(x, Math.round(num(p, 'xfadeS') * sr)), 1);
};

/** Unintelligible whisper: noise through two gliding formants, syllable envelope, sibilant bursts. */
const whisper: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f1r = arr(p, 'f1Hz'), f2r = arr(p, 'f2Hz'), q = num(p, 'q'), sib = num(p, 'sibilance'), sylHz = num(p, 'syllableHz');
  const s1 = new Svf(sr), s2 = new Svf(sr), s3 = new Svf(sr);
  const pause = num(p, 'pauseChance'), jit = num(p, 'ampJitter'), sylJit = arr(p, 'syllableJitter');
  const kF = smoothK(num(p, 'formantGlideS'), sr), kE = smoothK(num(p, 'envSmoothS'), sr);
  const f2g = num(p, 'f2Gain'), sibHz = num(p, 'sibilantHz'), sibQ = num(p, 'sibilantQ'), sibG = num(p, 'sibilantGain'), sibFrom = num(p, 'sibilantFrom');
  let f1 = rr(rnd, f1r), f2 = rr(rnd, f2r), t1 = f1, t2 = f2, sylT = 0, sylLen = 1, sibOn = false, env = 0, amp = 1;
  for (let i = 0; i < n; i++) {
    if (--sylT <= 0) {
      sylLen = Math.round((sr / sylHz) * rr(rnd, sylJit)); sylT = sylLen;
      t1 = rr(rnd, f1r); t2 = rr(rnd, f2r); sibOn = rnd() < sib;
      amp = rnd() < pause ? 0 : 1 - jit * rnd();
    }
    f1 += (t1 - f1) * kF; f2 += (t2 - f2) * kF;
    const ph = 1 - sylT / sylLen;
    const target = amp * Math.sin(Math.PI * ph) ** 2;
    env += (target - env) * kE;
    const w = rnd() * 2 - 1;
    let v = (s1.run(w, f1, q).band + f2g * s2.run(w, f2, q).band) * env;
    if (sibOn && amp > 0 && ph > sibFrom) v += s3.run(w, sibHz, sibQ).band * sibG * Math.sin(Math.PI * (ph - sibFrom) / (1 - sibFrom));
    x[i] = v;
  }
  return scaleToPeak(fadeEdges(x, sr, num(p, 'fadeInS'), num(p, 'fadeOutS')), 1);
};

/** Closed-mouth hum, slightly off-key and too steady: pulse train through a nasal formant, two voices detuned. */
const clerkHum: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const notes = arr(p, 'notesSemis'), f0 = num(p, 'f0Hz'), det = num(p, 'detuneCents'), vib = num(p, 'vibratoHz'), vibD = num(p, 'vibratoCents');
  const order = notes.slice();
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
  const pw = num(p, 'pulseWidth'), v2 = num(p, 'voice2Gain');
  const fHz = num(p, 'formantHz'), fQ = num(p, 'formantQ'), f2Hz = num(p, 'formant2Hz'), f2Q = num(p, 'formant2Q'), f2G = num(p, 'formant2Gain');
  const s1 = new Svf(sr), s2 = new Svf(sr);
  // the pulse is a half-sine of width pw; subtracting its mean (2·pw/pi) removes the DC
  const pulse = (ph: number) => (ph < pw ? Math.sin((Math.PI * ph) / pw) : 0) - (pw * 2) / Math.PI;
  let ph1 = 0, ph2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const k = Math.min(order.length - 1, Math.floor((t / (n / sr)) * order.length));
    const semis = order[k] + (vibD / 100) * Math.sin(2 * Math.PI * vib * t);
    const f = f0 * Math.pow(2, semis / 12);
    ph1 = (ph1 + f / sr) % 1; ph2 = (ph2 + (f * Math.pow(2, det / 1200)) / sr) % 1;
    const src = pulse(ph1) + v2 * pulse(ph2);
    x[i] = s1.run(src, fHz, fQ).band + f2G * s2.run(src, f2Hz, f2Q).band;
  }
  return scaleToPeak(fadeEdges(x, sr, num(p, 'fadeS'), num(p, 'fadeS')), 1);
};

/** Stinger: dissonant detuned cluster that swells fast, plus a sub thump and a noise rise. */
const cluster: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const semis = arr(p, 'semis'), base = num(p, 'baseHz'), att = num(p, 'attackS'), dec = num(p, 'decayS'), bend = num(p, 'bend');
  const lpA = num(p, 'lpStartHz'), lpB = num(p, 'lpEndHz'), lpQ = num(p, 'lpQ');
  const subHz = num(p, 'subHz'), subDrop = num(p, 'subDrop'), subAtt = num(p, 'subAttackS'), subDec = num(p, 'subDecayS'), subG = num(p, 'subGain');
  const noiseG = num(p, 'noiseGain'), nEnv = num(p, 'noiseEnvScale');
  const lp = new Svf(sr);
  const phases = semis.map(() => rnd());
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let s = 0;
    for (let k = 0; k < semis.length; k++) {
      const f = base * Math.pow(2, semis[k] / 12) * (1 + bend * t);
      phases[k] = (phases[k] + f / sr) % 1;
      s += phases[k] * 2 - 1;
    }
    const env = adEnv(t, att, dec);
    const cut = lerp(lpA, lpB, Math.min(1, t / (att + dec)));
    let v = lp.run(s / semis.length, cut, lpQ).low * env;
    v += Math.sin(2 * Math.PI * subHz * t * (1 - subDrop * t)) * adEnv(t, subAtt, subDec) * subG;
    v += (rnd() * 2 - 1) * noiseG * adEnv(t, att * nEnv, dec * nEnv);
    x[i] = v;
  }
  return scaleToPeak(fadeEdges(x, sr, num(p, 'fadeInS'), num(p, 'fadeOutS')), 1);
};

/** Electronic beeps with an optional mechanical whirr (camcorder on/off). */
const beeps: SynthFn = (sr, p, rnd) => {
  const tones = arr(p, 'toneHz'), lens = arr(p, 'toneS'), gap = num(p, 'gapS'), whirr = num(p, 'whirrS'), whirrGain = num(p, 'whirrGain');
  const tAtt = num(p, 'toneAttackS'), tRel = num(p, 'toneReleaseS'), tGain = num(p, 'toneGain');
  const total = lens.reduce((a, b) => a + b, 0) + gap * (tones.length - 1) + whirr;
  const n = Math.round(total * sr);
  const x = new Float32Array(n);
  let t0 = 0;
  for (let k = 0; k < tones.length; k++) {
    const a = Math.round(t0 * sr), b = Math.round((t0 + lens[k]) * sr);
    for (let i = a; i < b && i < n; i++) {
      const t = (i - a) / sr;
      const env = Math.min(1, t / tAtt) * Math.min(1, (lens[k] - t) / tRel);
      x[i] += Math.sin(2 * Math.PI * tones[k] * t) * tGain * env;
    }
    t0 += lens[k] + gap;
  }
  if (whirr > 0) {
    const sv = new Svf(sr); const a = Math.round(num(p, 'whirrAtS') * sr);
    const wHz = num(p, 'whirrHz'), wQ = num(p, 'whirrQ'), wobHz = num(p, 'whirrWobbleHz'), wobD = num(p, 'whirrWobbleDepth');
    for (let i = a; i < Math.min(n, a + Math.round(whirr * sr)); i++) {
      const t = (i - a) / sr;
      const env = Math.sin(Math.PI * t / whirr);
      x[i] += sv.run(rnd() * 2 - 1, wHz * (1 + wobD * Math.sin(2 * Math.PI * wobHz * t)), wQ).band * env * whirrGain;
    }
  }
  return scaleToPeak(x, 1);
};

/** Fluorescent tube buzz loop: clipped mains harmonics + ballast whine + irregular crackle. */
const fluoBuzz: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f0 = num(p, 'f0Hz'), harm = arr(p, 'harmonics'), clip = num(p, 'clip'), crackP = num(p, 'cracklesPerS') / sr;
  const noiseG = num(p, 'noiseGain'), whineHz = num(p, 'whineHz'), whineG = num(p, 'whineGain'), crackG = num(p, 'crackleGain');
  const crackKeep = 1 - smoothK(num(p, 'crackleDecayS'), sr);
  let crack = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let s = 0;
    for (let k = 0; k < harm.length; k++) s += harm[k] * Math.sin(2 * Math.PI * f0 * (k + 1) * t);
    s = Math.tanh(s * clip) / Math.tanh(clip);
    if (rnd() < crackP) crack = 1;
    crack *= crackKeep;
    s += (rnd() * 2 - 1) * (noiseG + crack * crackG);
    s += Math.sin(2 * Math.PI * whineHz * t) * whineG;
    x[i] = s;
  }
  // f0·durS and f0·xfadeS are whole cycles in the config, so head and tail are in phase; makeLoopable measures that
  // correlation and uses an equal-gain fade (no +3 dB swell at the seam); the fade also hides crackles at the seam.
  return scaleToPeak(makeLoopable(x, Math.round(num(p, 'xfadeS') * sr)), 1);
};

/** Tiny resonant click (building ticks, contraction). */
const tick: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f = rr(rnd, arr(p, 'freqHz')), dec = num(p, 'decayS'), q = num(p, 'q'), sv = new Svf(sr);
  const exc = samplesOf(num(p, 'exciteS'), sr), resG = num(p, 'residualGain'), resDec = num(p, 'residualDecayS');
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const e = i < exc ? (rnd() * 2 - 1) : (rnd() * 2 - 1) * resG * Math.exp(-t / resDec);
    x[i] = sv.run(e, f, q).band * Math.exp(-t / dec);
  }
  return scaleToPeak(fadeEdges(x, sr, 0, num(p, 'fadeOutS')), 1);
};

/** Water drop: sine with an upward pitch sweep and fast decay. */
const drip: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f0 = rr(rnd, arr(p, 'startHz')), f1 = f0 * num(p, 'sweep'), sweepS = num(p, 'sweepS'), dec = num(p, 'decayS'), att = num(p, 'attackS');
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = lerp(f0, f1, Math.min(1, t / sweepS));
    ph += (2 * Math.PI * f) / sr;
    x[i] = Math.sin(ph) * adEnv(t, att, dec);
  }
  return scaleToPeak(fadeEdges(x, sr, 0, num(p, 'fadeOutS')), 1);
};

/** Irregular dripping as a seamless loop (a wet presence that follows a monster): single drops (the `drop` block, same
 *  generator as `drip`) at random gaps, sometimes doubled. The loop length is the sum of the gaps and every tail wraps
 *  around the end, so the seam is just one more gap: no crossfade, no click, no fixed rhythm. */
const dripLoop: SynthFn = (sr, p, rnd) => {
  const gap = arr(p, 'gapS'), gain = arr(p, 'gain'), target = num(p, 'durS'), dbl = num(p, 'doubleChance'), dblGap = arr(p, 'doubleGapS');
  const dblGain = num(p, 'doubleGain'), drop = obj(p, 'drop');
  const hits: Array<[number, number]> = [];
  let t = 0;
  while (t < target || hits.length < 2) {
    const g = rr(rnd, gain);
    hits.push([t, g]);
    if (rnd() < dbl) hits.push([t + rr(rnd, dblGap), g * dblGain]);
    t += rr(rnd, gap);
  }
  const n = Math.round(t * sr);
  const x = new Float32Array(n);
  for (const [t0, g] of hits) {
    const d = drip(sr, drop, rnd), o = Math.round(t0 * sr);
    for (let j = 0; j < d.length; j++) x[(o + j) % n] += d[j] * g;
  }
  return scaleToPeak(x, 1);
};

/** A dying tube: pop, then a stuttering buzz that fades out. */
const lightDie: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f0 = num(p, 'f0Hz'), stutterHz = num(p, 'stutterHz'), chance = num(p, 'stutterChance'), low = num(p, 'stutterLow'), jit = arr(p, 'stutterJitter');
  const drive = num(p, 'drive'), h2 = num(p, 'h2'), buzzG = num(p, 'buzzGain'), buzzDec = num(p, 'buzzDecayS');
  const popDec = num(p, 'popDecayS'), popG = num(p, 'popGain');
  let gate = 1, gT = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (--gT <= 0) { gate = rnd() < chance ? 1 : low; gT = Math.round((sr / stutterHz) * rr(rnd, jit)); }
    const buzz = Math.tanh(drive * (Math.sin(2 * Math.PI * f0 * t) + h2 * Math.sin(4 * Math.PI * f0 * t))) * gate * Math.exp(-t / buzzDec);
    const pop = (rnd() * 2 - 1) * Math.exp(-t / popDec) * popG;
    x[i] = buzz * buzzG + pop;
  }
  return scaleToPeak(fadeEdges(x, sr, num(p, 'fadeInS'), num(p, 'fadeOutS')), 1);
};

/** Breath-like filtered noise swell (fallback for breath sounds when the recording is missing). */
const breathNoise: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const sv = new Svf(sr), f0 = num(p, 'startHz'), f1 = num(p, 'endHz'), q = num(p, 'q'), shape = num(p, 'shape');
  for (let i = 0; i < n; i++) {
    const t = i / n;
    x[i] = sv.run(rnd() * 2 - 1, lerp(f0, f1, t), q).band * Math.sin(Math.PI * Math.pow(t, shape));
  }
  return scaleToPeak(x, 1);
};

/** Mains hum losing power: clipped harmonics whose pitch sags toward dropTo·f0 while the level decays (the electrical
 *  half of power_down; the breaker clunk is a recording, mixed in by the bank `mix` entry). */
const humDown: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const f0 = num(p, 'f0Hz'), harm = arr(p, 'harmonics'), clip = num(p, 'clip'), dropTo = num(p, 'dropTo'), dropS = num(p, 'dropS');
  const decS = num(p, 'decayS'), noiseG = num(p, 'noiseGain'), holdS = num(p, 'holdS');
  const phases = harm.map(() => 0);
  for (let i = 0; i < n; i++) {
    const t = i / sr, tt = Math.max(0, t - holdS);
    const f = f0 * (dropTo + (1 - dropTo) * Math.exp(-tt / dropS));
    let s = 0;
    for (let k = 0; k < harm.length; k++) { phases[k] += (2 * Math.PI * f * (k + 1)) / sr; s += harm[k] * Math.sin(phases[k]); }
    s = Math.tanh(s * clip) / Math.tanh(clip);
    x[i] = (s + (rnd() * 2 - 1) * noiseG) * (t < holdS ? 1 : Math.exp(-tt / decS));
  }
  return scaleToPeak(fadeEdges(x, sr, num(p, 'fadeInS'), num(p, 'fadeOutS')), 1);
};

/** Implementation constants of the oscillator loops (not feel numbers): samples per block between phasor re-tunings, and
 *  the envelope level (re full scale) below which a partial stops being computed (-100 dB). */
const BLOCK = 32;
const SILENT = 1e-5;

/** One piano note, a little out of tune: inharmonic partials (f_n = n·f0·sqrt(1 + B·n²)), each sounded by several
 *  detuned strings (beating), hammer-position spectrum, two-stage decay (prompt + aftersound) and a short felt thump.
 *  The note is drawn from `notesSemis` (relative to baseHz). */
const piano: SynthFn = (sr, p, rnd) => {
  const n = Math.round(num(p, 'durS') * sr);
  const x = new Float32Array(n);
  const notes = arr(p, 'notesSemis'), base = num(p, 'baseHz'), B = num(p, 'inharmonicity'), partials = num(p, 'partials');
  const strings = num(p, 'strings'), det = arr(p, 'detuneCents'), hammer = num(p, 'hammerPos'), tilt = num(p, 'tilt');
  const d1 = num(p, 'promptDecayS'), d2 = num(p, 'afterDecayS'), after = num(p, 'afterGain'), dTilt = num(p, 'decayTilt');
  const att = num(p, 'attackS'), thumpG = num(p, 'thumpGain'), thumpS = num(p, 'thumpDecayS'), thumpHz = num(p, 'thumpLpHz');
  const sh = num(p, 'stringsSpreadCents'), maxHz = num(p, 'maxPartialHz');
  const f0 = base * Math.pow(2, notes[Math.min(notes.length - 1, Math.floor(rnd() * notes.length))] / 12) * Math.pow(2, rr(rnd, det) / 1200);
  const attN = Math.max(1, Math.round(att * sr));
  for (let k = 1; k <= partials; k++) {
    const fk = k * f0 * Math.sqrt(1 + B * k * k);
    if (fk > maxHz) break;
    const amp = Math.abs(Math.sin(Math.PI * k * hammer)) / Math.pow(k, tilt) / strings;
    const k1 = Math.exp(-1 / ((d1 / (1 + dTilt * (k - 1))) * sr)), k2 = Math.exp(-1 / ((d2 / (1 + dTilt * (k - 1))) * sr));
    for (let s = 0; s < strings; s++) {
      // rotating phasor (no per-sample sin): (c, q) advances by w each sample; envelopes decay multiplicatively
      const w = (2 * Math.PI * fk * Math.pow(2, ((rnd() * 2 - 1) * sh) / 1200)) / sr, cw = Math.cos(w), sw = Math.sin(w);
      const ph0 = rnd() * 2 * Math.PI;
      let c = Math.cos(ph0), q = Math.sin(ph0), e1 = (1 - after) * amp, e2 = after * amp;
      for (let i = 0; i < n; i++) {
        x[i] += q * (e1 + e2) * (i < attN ? i / attN : 1);
        const c2 = c * cw - q * sw; q = c * sw + q * cw; c = c2;
        e1 *= k1; e2 *= k2;
      }
    }
  }
  const k = onePole(thumpHz, sr);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp += k * ((rnd() * 2 - 1) - lp); x[i] += lp * thumpG * Math.exp(-i / sr / thumpS); }
  return scaleToPeak(fadeEdges(x, sr, 0, num(p, 'fadeOutS')), 1);
};

/** One decaying partial added into x from index `at` (a rotating phasor: no per-sample sin): angular step w per sample,
 *  re-tuned by the wow (one value per BLOCK samples of the melody) once per block; the envelope starts at e0 and decays by kd per sample, by kd·kFade from sample
 *  fade0 on (the fade); the ring stops at len samples or once it is inaudible (SILENT). wrap: indices wrap into [0, n)
 *  (len <= n). Returns the index after the last sample written (unwrapped). */
function addRing(x: Float32Array, at: number, n: number, wrap: boolean, len: number, fade0: number, kd: number, kFade: number, w: number, wow: Float32Array, ph: number, e0: number): number {
  let c = Math.cos(ph), q = Math.sin(ph), e = e0, j0 = 0;
  for (; j0 < len && e > SILENT; j0 += BLOCK) {
    const wk = w * wow[(((at + j0) % n) / BLOCK) | 0], cw = Math.cos(wk), sw = Math.sin(wk), m = Math.min(len, j0 + BLOCK) - j0;
    const kk = j0 >= fade0 ? kd * kFade : kd; // the fade starts on the first block boundary after fade0
    let i = wrap ? (at + j0) % n : at + j0;
    if (!wrap || i + m <= n) {
      for (let s = 0; s < m; s++, i++) { x[i] += q * e; const c2 = c * cw - q * sw; q = c * sw + q * cw; c = c2; e *= kk; }
    } else {
      for (let s = 0; s < m; s++, i++) { if (i >= n) i -= n; x[i] += q * e; const c2 = c * cw - q * sw; q = c * sw + q * cw; c = c2; e *= kk; }
    }
  }
  return at + Math.min(j0, len);
}

/** A worn music box: the melody (`notes`: [semitones, beats], semitones null = rest) is plucked on metal tines
 *  (fundamental + two fast-decaying overtones + a pluck click). Every pitch has its own fixed mistuning (a bent comb),
 *  timing wanders a little and the whole box wows slowly. Every partial rings until it is inaudible (SILENT) or for at
 *  most tailS; over the last tailFadeS of a ring its level falls an extra 100 dB, so no note is ever cut.
 *  wrap = true: a seamless loop of the melody; the rings wrap around the loop end (tailS is capped at the loop length,
 *  so a ring never runs into its own onset). wrap = false: one pass of the melody, then the rings die out; nothing wraps
 *  and the buffer ends where the last ring ends. */
const musicBox: SynthFn = (sr, p, rnd) => {
  const notes = p.notes;
  if (!Array.isArray(notes) || notes.some((q) => !Array.isArray(q) || q.length !== 2 || typeof q[1] !== 'number' || (q[0] !== null && typeof q[0] !== 'number'))) throw new Error("synth param 'notes' missing or not [semitones|null, beats][]");
  const beatS = 60 / num(p, 'bpm'), base = num(p, 'baseHz'), mis = num(p, 'mistuneCents'), jit = num(p, 'timingJitterS');
  const ratios = arr(p, 'tineRatios'), gains = arr(p, 'tineGains'), decays = arr(p, 'tineDecayS'), clickG = num(p, 'clickGain'), clickS = num(p, 'clickDecayS');
  const wowHz = num(p, 'wowHz'), wowC = num(p, 'wowCents'), velJ = num(p, 'velocityJitter'), tail = num(p, 'tailS'), tailFade = num(p, 'tailFadeS');
  const clickDecays = num(p, 'clickTailDecays'), wrap = bool(p, 'wrap');
  let beats = 0;
  for (const q of notes as Array<[number | null, number]>) beats += q[1];
  const n = Math.max(1, Math.round(beats * beatS * sr)); // the melody (= the loop when wrap)
  const len = wrap ? Math.min(n, samplesOf(tail, sr)) : samplesOf(tail, sr);
  // the fade: over the ring's last fadeN samples the envelope decays an extra 100 dB (down to SILENT), so whatever is
  // left when the ring stops at len is inaudible. Exponential: one more multiply per sample, no kink in the level
  const fadeN = Math.min(len, samplesOf(tailFade, sr)), fade0 = len - fadeN, kFade = Math.exp(Math.log(SILENT) / fadeN);
  const kc = Math.exp(-1 / (Math.max(1e-5, clickS) * sr)), clickN = samplesOf(clickS * clickDecays, sr);
  // one pass: room for an early first note (timing jitter) before, and for the longest ring after the melody
  const pre = wrap ? 0 : Math.ceil(jit * sr);
  const total = wrap ? n : pre + n + Math.ceil(jit * sr) + Math.max(len, clickN);
  const x = new Float32Array(total);
  const tune = new Map<number, number>();
  const wowCycles = Math.max(1, Math.round(wowHz * n / sr)); // whole wow cycles per melody: the loop seam is in phase
  const wow = new Float32Array(Math.ceil(n / BLOCK)); // the wow is slow: one pitch factor per block is plenty
  for (let b = 0; b < wow.length; b++) wow[b] = Math.pow(2, (wowC / 1200) * Math.sin((2 * Math.PI * wowCycles * b * BLOCK) / n));
  const kd = decays.map((d) => Math.exp(-1 / (Math.max(1e-4, d) * sr)));
  let t = 0, end = 0;
  for (const [semi, b] of notes as Array<[number | null, number]>) {
    if (semi !== null) {
      if (!tune.has(semi)) tune.set(semi, (rnd() * 2 - 1) * mis);
      const f = base * Math.pow(2, semi / 12) * Math.pow(2, tune.get(semi)! / 1200);
      const o = Math.round((t + (rnd() * 2 - 1) * jit) * sr), vel = 1 - velJ * rnd();
      // start index of this note in x: wrapped into [0, n) for a loop (j < len <= n, so one subtraction re-wraps)
      const at = wrap ? ((o % n) + n) % n : pre + o;
      const ph = ratios.map(() => rnd() * 2 * Math.PI), w = ratios.map((r) => (2 * Math.PI * f * r) / sr);
      for (let k = 0; k < ratios.length; k++) end = Math.max(end, addRing(x, at, n, wrap, len, fade0, kd[k], kFade, w[k], wow, ph[k], gains[k] * vel));
      let click = clickG * vel;
      for (let j = 0; j < clickN; j++) { x[wrap ? (at + j) % n : at + j] += (rnd() * 2 - 1) * click; click *= kc; }
      end = Math.max(end, at + clickN);
    }
    t += b * beatS;
  }
  return scaleToPeak(wrap ? x : x.slice(0, Math.min(total, Math.max(end, pre + n))), 1);
};

/**
 * A throat that is not a person's: a buzzing source whose pitch slides through f0Hz (start, middle, end), torn by
 * jitter and by a rattle (roughHz), pushed through three wandering formants and overdriven. Shrieks and growls of the
 * monsters are this one recipe with other numbers.
 */
const creatureVoice: SynthFn = (sr, p, rnd) => {
  const n = samplesOf(num(p, 'durS'), sr);
  const x = new Float32Array(n);
  const f0 = arr(p, 'f0Hz'), formants = arr(p, 'formantHz'), gains = arr(p, 'formantGain');
  const q = num(p, 'q'), jitter = num(p, 'jitter'), roughHz = num(p, 'roughHz'), rough = num(p, 'roughDepth');
  const noise = num(p, 'noise'), drive = num(p, 'drive'), attack = num(p, 'attackS'), release = num(p, 'releaseS');
  const filters = formants.map(() => new Svf(sr));
  const kJ = smoothK(num(p, 'jitterSmoothS'), sr);
  let phase = 0, wobble = 0, rattle = 0, ratePhase = 0, rate = roughHz;
  for (let i = 0; i < n; i++) {
    const u = i / n, t = i / sr;
    const pitch = u < 0.5 ? lerp(f0[0], f0[1], u * 2) : lerp(f0[1], f0[2], u * 2 - 1);
    wobble += kJ * ((rnd() * 2 - 1) - wobble);
    phase += (pitch * (1 + jitter * wobble * 8)) / sr;
    phase -= Math.floor(phase);
    ratePhase += rate / sr;
    if (ratePhase >= 1) { ratePhase -= 1; rate = roughHz * (0.6 + 0.8 * rnd()); rattle = rnd(); }
    const am = 1 - rough * (0.5 + 0.5 * Math.cos(2 * Math.PI * ratePhase)) * (0.5 + 0.5 * rattle);
    const src = (2 * phase - 1) * (1 - noise) + (rnd() * 2 - 1) * noise;
    let y = 0;
    for (let k = 0; k < filters.length; k++) y += gains[k] * filters[k].run(src, formants[k] * (1 + 0.12 * wobble * 6), q).band;
    const env = Math.min(1, t / Math.max(1e-4, attack)) * Math.min(1, (n - i) / (sr * Math.max(1e-4, release)));
    x[i] = Math.tanh(drive * y * am) * env;
  }
  return scaleToPeak(x, num(p, 'peak'));
};

export const SYNTHS: Record<string, SynthFn> = {
  creature_voice: creatureVoice,
  heartbeat, static_burst: staticBurst, radio_static: radioStatic, whisper, clerk_hum: clerkHum,
  cluster, beeps, fluo_buzz: fluoBuzz, tick, drip, drip_loop: dripLoop, light_die: lightDie, breath_noise: breathNoise,
  hum_down: humDown, piano, music_box: musicBox,
};

/** Bank synth entries name a params block in audio.json `synths`; the block names its generator in `gen`. */
export function renderSynth(name: string, params: SynthParams, sr: number, rnd: Rand): Float32Array {
  const gen = typeof params.gen === 'string' ? params.gen : name;
  const fn = SYNTHS[gen];
  if (!fn) throw new Error(`unknown synth generator '${gen}' (for '${name}')`);
  return fn(sr, params, rnd);
}

// ───────────────────────────── ambience beds (loops) ─────────────────────────────

/** Rain on windows: pink-noise bed + random droplet ticks on glass; loopable. */
export function rainLoop(sr: number, p: SynthParams, rnd: Rand): Float32Array {
  const n = Math.round(num(p, 'loopS') * sr);
  const x = pinkNoise(n, rnd);
  const bed = num(p, 'bedGain'), dropP = num(p, 'dropsPerS') / sr, dropHz = arr(p, 'dropHz'), dropDec = num(p, 'dropDecayS');
  const len = Math.round(dropDec * num(p, 'dropTailDecays') * sr), exc = samplesOf(num(p, 'dropExciteS'), sr), q = num(p, 'dropQ');
  for (let i = 0; i < n; i++) x[i] *= bed;
  for (let i = 0; i < n; i++) {
    if (rnd() >= dropP) continue;
    const f = rr(rnd, dropHz), a = rnd() * rnd(); // product of two uniforms: most drops quiet, a few loud
    const sv = new Svf(sr);
    for (let j = 0; j < len && i + j < n; j++) {
      const e = j < exc ? rnd() * 2 - 1 : 0;
      x[i + j] += sv.run(e, f, q).band * a * Math.exp(-j / (dropDec * sr));
    }
  }
  return scaleToPeak(makeLoopable(x, Math.round(num(p, 'xfadeS') * sr)), 1);
}

export function noiseLoop(kind: 'white' | 'pink' | 'brown', seconds: number, sr: number, xfadeS: number, rnd: Rand): Float32Array {
  const n = Math.round(seconds * sr);
  const x = kind === 'white' ? whiteNoise(n, rnd) : kind === 'pink' ? pinkNoise(n, rnd) : brownNoise(n, rnd);
  return scaleToPeak(makeLoopable(x, Math.round(xfadeS * sr)), 1);
}

/** Smoothed random walk in [0, 1] (time constant tauS, new target every tauS on average): flame flicker, fan wobble. */
function wander(n: number, sr: number, tauS: number, rnd: Rand): Float32Array {
  const out = new Float32Array(n), k = smoothK(tauS, sr), every = Math.max(1, Math.round(tauS * sr));
  let v = rnd(), target = rnd();
  for (let i = 0; i < n; i++) { if (i % every === 0) target = rnd(); v += (target - v) * k; out[i] = v; }
  return out;
}

/** Boiler room: a low burner roar (brown noise, band around roarHz, flickering) over a steady low hum with harmonics
 *  (f0·durS is a whole number of cycles in the config, so the crossfaded seam stays in phase). */
export function rumbleLoop(sr: number, p: SynthParams, rnd: Rand): Float32Array {
  const n = Math.round(num(p, 'loopS') * sr);
  const x = brownNoise(n, rnd);
  const lp = onePole(num(p, 'lpHz'), sr), roar = new Svf(sr), roarHz = num(p, 'roarHz'), roarQ = num(p, 'roarQ');
  const noiseG = num(p, 'noiseGain'), roarG = num(p, 'roarGain'), toneG = num(p, 'toneGain'), f0 = num(p, 'f0Hz'), harm = arr(p, 'harmonics');
  const flick = wander(n, sr, num(p, 'flickerS'), rnd), depth = num(p, 'flickerDepth');
  let l = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    l += lp * (x[i] - l);
    let tone = 0;
    for (let k = 0; k < harm.length; k++) tone += harm[k] * Math.sin(2 * Math.PI * f0 * (k + 1) * t);
    const fl = 1 - depth * flick[i];
    x[i] = l * noiseG + roar.run(rnd() * 2 - 1, roarHz, roarQ).band * roarG * fl + tone * toneG;
  }
  return scaleToPeak(makeLoopable(x, Math.round(num(p, 'xfadeS') * sr)), 1);
}

/** Electrical / mechanical room tone: harmonics of f0 (ballast, fan blade-pass) with a slow wobble, plus band-limited
 *  pink noise (air in the ducts). f0, wobbleHz × loopS are whole cycles in the config. */
export function humLoop(sr: number, p: SynthParams, rnd: Rand): Float32Array {
  const n = Math.round(num(p, 'loopS') * sr);
  const x = pinkNoise(n, rnd);
  const f0 = num(p, 'f0Hz'), harm = arr(p, 'harmonics'), toneG = num(p, 'toneGain'), noiseG = num(p, 'noiseGain');
  const hp = onePole(num(p, 'hpHz'), sr), lp = onePole(num(p, 'lpHz'), sr), wob = num(p, 'wobbleHz'), wobD = num(p, 'wobbleDepth');
  let l1 = 0, l2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    l1 += hp * (x[i] - l1); l2 += lp * (x[i] - l1 - l2);
    let tone = 0;
    for (let k = 0; k < harm.length; k++) tone += harm[k] * Math.sin(2 * Math.PI * f0 * (k + 1) * t);
    x[i] = l2 * noiseG + tone * toneG * (1 - wobD * (0.5 + 0.5 * Math.sin(2 * Math.PI * wob * t)));
  }
  return scaleToPeak(makeLoopable(x, Math.round(num(p, 'xfadeS') * sr)), 1);
}

/** Water lapping at a pool edge as a seamless loop: soft slaps (noise through a band that glides down, short attack,
 *  slow decay) at random gaps, now and then a small glug (a low drop), over a quiet slosh bed. The loop length is the sum
 *  of the gaps; tails wrap around the end, so the seam is one more gap. */
export function lapLoop(sr: number, p: SynthParams, rnd: Rand): Float32Array {
  const gap = arr(p, 'gapS'), gain = arr(p, 'slapGain'), target = num(p, 'loopS'), decay = arr(p, 'decayS'), attack = arr(p, 'attackS');
  const band = arr(p, 'bandHz'), bandEnd = num(p, 'bandEndMul'), q = num(p, 'q'), glugChance = num(p, 'glugChance'), glug = obj(p, 'glug');
  const glugGain = num(p, 'glugGain'), bedG = num(p, 'bedGain'), bedLp = onePole(num(p, 'bedLpHz'), sr), tailDecays = num(p, 'tailDecays');
  const hits: Array<[number, number]> = [];
  let t = 0;
  while (t < target || hits.length < 2) { hits.push([t, rr(rnd, gain)]); t += rr(rnd, gap); }
  const n = Math.round(t * sr);
  const x = new Float32Array(n);
  let l = 0;
  for (let i = 0; i < n; i++) { l += bedLp * ((rnd() * 2 - 1) - l); x[i] = l * bedG; }
  for (const [t0, g] of hits) {
    const dec = rr(rnd, decay), att = rr(rnd, attack), f0 = rr(rnd, band), sv = new Svf(sr), o = Math.round(t0 * sr);
    const len = Math.round((att + dec * tailDecays) * sr); // the slap's ring stops tailDecays time constants after its peak
    for (let j = 0; j < len; j++) {
      const tt = j / sr, env = tt < att ? Math.sin((Math.PI / 2) * (tt / att)) ** 2 : Math.exp(-(tt - att) / dec);
      const f = f0 * (bandEnd + (1 - bandEnd) * Math.exp(-tt / dec));
      x[(o + j) % n] += sv.run(rnd() * 2 - 1, f, q).band * env * g;
    }
    if (rnd() < glugChance) {
      const d = drip(sr, glug, rnd), o2 = o + Math.round(att * sr);
      for (let j = 0; j < d.length; j++) x[(o2 + j) % n] += d[j] * g * glugGain;
    }
  }
  return scaleToPeak(x, 1);
}

/** A mantel clock: `beats` alternating tick / tock per loop, each a click on a few resonant modes plus a small wooden
 *  body thump; mechanical jitter in time and level. The loop is exactly beats·periodS long; tails wrap around. */
export function clockLoop(sr: number, p: SynthParams, rnd: Rand): Float32Array {
  const period = num(p, 'periodS'), beats = Math.max(2, Math.round(num(p, 'beats'))), tickHz = arr(p, 'tickHz'), tockHz = arr(p, 'tockHz');
  const q = num(p, 'q'), dec = num(p, 'decayS'), bodyHz = num(p, 'bodyHz'), bodyDec = num(p, 'bodyDecayS'), bodyG = num(p, 'bodyGain');
  const tockG = num(p, 'tockGain'), jit = num(p, 'jitterS'), gJit = num(p, 'gainJitter'), exc = samplesOf(num(p, 'exciteS'), sr);
  const bodyQ = num(p, 'bodyQ'), tailDecays = num(p, 'tailDecays');
  const n = Math.round(beats * period * sr);
  const x = new Float32Array(n);
  const len = Math.min(n, Math.round(Math.max(dec, bodyDec) * tailDecays * sr)); // each click rings tailDecays time constants
  for (let b = 0; b < beats; b++) {
    const modes = b % 2 === 0 ? tickHz : tockHz, g = (b % 2 === 0 ? 1 : tockG) * (1 - gJit * rnd());
    const o = Math.round((b * period + (rnd() * 2 - 1) * jit) * sr);
    const svs = modes.map(() => new Svf(sr)), body = new Svf(sr);
    for (let j = 0; j < len; j++) {
      const e = j < exc ? rnd() * 2 - 1 : 0, tt = j / sr;
      let s = 0;
      for (let k = 0; k < modes.length; k++) s += svs[k].run(e, modes[k], q).band;
      s = s * Math.exp(-tt / dec) / modes.length + body.run(e, bodyHz, bodyQ).band * bodyG * Math.exp(-tt / bodyDec);
      x[(((o + j) % n) + n) % n] += s * g;
    }
  }
  return scaleToPeak(x, 1);
}

/** Bed loops for Ambience, by `gen` (each returns a unit-peak seamless loop). 'synth' beds use renderSynth instead. */
export function renderBed(p: SynthParams, sr: number, rnd: Rand): Float32Array {
  const gen = p.gen;
  if (gen === 'rain') return rainLoop(sr, p, rnd);
  if (gen === 'noise') {
    const c = p.noise;
    if (c !== 'white' && c !== 'pink' && c !== 'brown') throw new Error("bed param 'noise' must be white|pink|brown");
    return noiseLoop(c, num(p, 'loopS'), sr, num(p, 'xfadeS'), rnd);
  }
  if (gen === 'rumble') return rumbleLoop(sr, p, rnd);
  if (gen === 'hum') return humLoop(sr, p, rnd);
  if (gen === 'lap') return lapLoop(sr, p, rnd);
  if (gen === 'clock') return clockLoop(sr, p, rnd);
  throw new Error(`unknown bed generator '${String(gen)}'`);
}
export const BED_GENS: readonly string[] = ['rain', 'noise', 'rumble', 'hum', 'lap', 'clock', 'synth'];

/** Stereo room impulse response: early reflections (a few discrete taps), then decorrelated noise per channel decaying
 *  60 dB in decayS, darkening from lpStartHz to lpEndHz (air and soft surfaces eat the highs first). Each channel has
 *  unit energy, so a send gain is the reverb's level relative to the dry signal's energy. */
export function reverbIR(sr: number, p: SynthParams, rnd: Rand): Float32Array[] {
  const decay = num(p, 'decayS'), pre = num(p, 'preDelayS'), lpA = num(p, 'lpStartHz'), lpB = num(p, 'lpEndHz');
  const early = Math.round(num(p, 'earlyCount')), spread = num(p, 'earlySpreadS'), earlyG = num(p, 'earlyGain'), lenS = num(p, 'lengthS');
  const n = Math.max(2, Math.round((pre + lenS) * sr)), p0 = Math.round(pre * sr);
  const out: Float32Array[] = [];
  for (let c = 0; c < 2; c++) {
    const x = new Float32Array(n);
    let l = 0;
    for (let i = p0; i < n; i++) {
      const t = (i - p0) / sr;
      const fc = lpA * Math.pow(lpB / lpA, Math.min(1, t / decay));
      l += onePole(fc, sr) * ((rnd() * 2 - 1) - l);
      x[i] = l * Math.exp((-6.907755 * t) / decay);
    }
    const pk = peakOf(x);
    for (let k = 0; k < early; k++) {
      const i = p0 + Math.round(rnd() * spread * sr);
      if (i < n) x[i] += (rnd() < 0.5 ? -1 : 1) * earlyG * (1 - k / Math.max(1, early)) * pk;
    }
    let e = 0;
    for (let i = 0; i < n; i++) e += x[i] * x[i];
    const g = 1 / Math.sqrt(Math.max(1e-20, e));
    for (let i = 0; i < n; i++) x[i] *= g;
    out.push(x);
  }
  return out;
}
