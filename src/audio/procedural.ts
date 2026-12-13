// Procedural sound (pure: sample rate + params + rng in → Float32Array out). Only for things that are not physical
// events (GAME.md §8): static, tape hiss, hums, drones, electronic beeps, stingers, rain/sea/wind beds, buzz loops,
// drips. Every level, time, frequency, Q, gain and probability comes from audio.json `synths` / `ambience` (params);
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

export const SYNTHS: Record<string, SynthFn> = {
  heartbeat, static_burst: staticBurst, radio_static: radioStatic, whisper, clerk_hum: clerkHum,
  cluster, beeps, fluo_buzz: fluoBuzz, tick, drip, drip_loop: dripLoop, light_die: lightDie, breath_noise: breathNoise,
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
