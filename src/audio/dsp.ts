// Load-time sample processing (pure Float32Array in → out). No ffmpeg in the pipeline: every recording is made
// mono, sliced, filtered, trimmed, faded and peak-normalised here, once, when the bank loads. Tested in dsp.test.ts.

import type { FilterSpec } from './bank';

export interface ProcessParams {
  /** peak after normalisation, dBFS */
  targetPeakDb: number;
  /** leading silence = samples below peak·10^(silenceDb/20) before the first hit */
  silenceDb: number;
  /** trailing silence = samples below peak·10^(tailDb/20) after the last sound */
  tailDb: number;
  preRollMs: number;
  fadeInMs: number;
  fadeOutMs: number;
  /** loops: crossfade the end into the start over this many ms (no trim, no fades) */
  loopXfadeMs: number;
}

export function dbToGain(db: number): number { return Math.pow(10, db / 20); }
export function gainToDb(g: number): number { return 20 * Math.log10(Math.max(g, 1e-12)); }

export function peakOf(x: Float32Array): number {
  let p = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > p) p = a; }
  return p;
}

export function rmsOf(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  const n = Math.max(1, to - from);
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / n);
}

/** Average of all channels (equal weight). */
export function downmix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return new Float32Array(channels[0]);
  const n = channels[0].length;
  const out = new Float32Array(n);
  const k = 1 / channels.length;
  for (const c of channels) for (let i = 0; i < n; i++) out[i] += c[i] * k;
  return out;
}

/** Sub-range [offset, offset+duration) in seconds, clamped to the buffer. */
export function slice(x: Float32Array, sr: number, offset?: number, duration?: number): Float32Array {
  const a = Math.min(x.length, Math.max(0, Math.round((offset ?? 0) * sr)));
  const b = duration === undefined ? x.length : Math.min(x.length, a + Math.max(1, Math.round(duration * sr)));
  return x.slice(a, Math.max(a + 1, b));
}

/** RBJ cookbook biquad, applied in place (direct form I, zero initial state). */
export function biquad(x: Float32Array, sr: number, f: FilterSpec): Float32Array {
  const w0 = (2 * Math.PI * Math.min(f.hz, sr * 0.45)) / sr;
  const q = f.q ?? Math.SQRT1_2;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0: number, b1: number, b2: number;
  if (f.type === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
  else { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
  const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = B0 * xi + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = y;
    x[i] = y;
  }
  return x;
}

/** Index of the first sample at or above peak·10^(db/20), and of the last one at or above peak·10^(tailDb/20). */
export function soundBounds(x: Float32Array, silenceDb: number, tailDb: number): { start: number; end: number } {
  const p = peakOf(x);
  if (p <= 0) return { start: 0, end: x.length };
  const t0 = p * dbToGain(silenceDb), t1 = p * dbToGain(tailDb);
  let start = 0;
  while (start < x.length && Math.abs(x[start]) < t0) start++;
  let end = x.length - 1;
  while (end > start && Math.abs(x[end]) < t1) end--;
  return { start, end: end + 1 };
}

export function fadeIn(x: Float32Array, n: number): void {
  const m = Math.min(n, x.length);
  for (let i = 0; i < m; i++) x[i] *= i / m;
}

export function fadeOut(x: Float32Array, n: number): void {
  const m = Math.min(n, x.length);
  for (let i = 0; i < m; i++) x[x.length - 1 - i] *= i / m;
}

/** Normalised correlation of x[a..a+m) and x[b..b+m), clamped to [0, 1] (0 for silence). */
function segmentCorrelation(x: Float32Array, a: number, b: number, m: number): number {
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < m; i++) { const p = x[a + i], q = x[b + i]; sab += p * q; saa += p * p; sbb += q * q; }
  if (saa <= 0 || sbb <= 0) return 0;
  return Math.max(0, Math.min(1, sab / Math.sqrt(saa * sbb)));
}

/** Crossfade the last n samples into the first n; the result is n shorter and loops seamlessly. The sin/cos gains are
 *  divided by sqrt(1 + 2·a·b·r), r = correlation of the two overlapping segments: equal-power for uncorrelated material
 *  (noise, r = 0) and equal-gain for in-phase material (a periodic buzz, r = 1), so the level through the seam stays flat
 *  (a plain equal-power fade of in-phase material swells by +3 dB in the middle). */
export function makeLoopable(x: Float32Array, n: number): Float32Array {
  const m = Math.min(n, Math.floor(x.length / 3));
  if (m < 2) return x;
  const tail = x.length - m;
  const r = segmentCorrelation(x, 0, tail, m);
  const out = x.slice(0, tail);
  for (let i = 0; i < m; i++) {
    const t = (i / m) * (Math.PI / 2);
    const a = Math.sin(t), b = Math.cos(t);
    out[i] = (x[i] * a + x[tail + i] * b) / Math.sqrt(1 + 2 * a * b * r);
  }
  return out;
}

/** WaveShaper curve for the master safety clipper. Index u in [-1, 1] stands for the input x = u·10^(rangeDb/20) (feed
 *  the shaper x / that range): y = x up to the knee, above it a tanh bend with slope 1 at the knee that approaches the
 *  ceiling and never reaches it. Below the knee the curve is linear, so the shaper's linear interpolation is exact there. */
export function softClipCurve(kneeDb: number, ceilingDb: number, rangeDb: number, points: number): Float32Array {
  if (!(kneeDb < ceilingDb && ceilingDb <= 0 && rangeDb > 0 && points >= 3)) throw new Error(`bad safety curve ${kneeDb}/${ceilingDb}/${rangeDb}/${points}`);
  const R = dbToGain(rangeDb), k = dbToGain(kneeDb), w = dbToGain(ceilingDb) - k;
  const out = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = ((i / (points - 1)) * 2 - 1) * R, a = Math.abs(x);
    out[i] = a <= k ? x : Math.sign(x) * (k + w * Math.tanh((a - k) / w));
  }
  return out;
}

export interface ProcessReport { leadMs: number; peakDbBefore: number; peakDbAfter: number; durS: number; trimmedMs: number }

/** The whole load-time chain for one variant (raw = only gain + normalise, for procedural output). Returns new samples + what was done (for the sandbox report). */
export function processVariant(
  channels: Float32Array[], sr: number,
  v: { offset?: number; duration?: number; gain?: number; filters?: FilterSpec[]; fadeInS?: number; fadeOutS?: number; silenceDb?: number },
  p: ProcessParams, opts: { loop: boolean; normalize: boolean; raw?: boolean },
): { samples: Float32Array; report: ProcessReport } {
  let x = slice(downmix(channels), sr, v.offset, v.duration);
  const before = x.length;
  for (const f of v.filters ?? []) biquad(x, sr, f);
  const peakBefore = peakOf(x);
  let leadMs = 0;
  if (opts.raw) {
    // procedural output: the generator already shaped its edges / loop seam
  } else if (opts.loop) {
    x = makeLoopable(x, Math.round((p.loopXfadeMs / 1000) * sr));
  } else {
    // per-file silenceDb: noisy recordings whose floor sits within 30 dB of the hit need a higher onset threshold
    const { start, end } = soundBounds(x, v.silenceDb ?? p.silenceDb, p.tailDb);
    const pre = Math.round((p.preRollMs / 1000) * sr);
    const a = Math.max(0, start - pre);
    leadMs = (start / sr) * 1000;
    x = x.slice(a, Math.max(a + 1, end));
    fadeIn(x, Math.round((v.fadeInS ?? p.fadeInMs / 1000) * sr));
    fadeOut(x, Math.round((v.fadeOutS ?? p.fadeOutMs / 1000) * sr));
  }
  const pk = peakOf(x);
  let g = dbToGain(v.gain ?? 0);
  if (opts.normalize && pk > 0) g *= dbToGain(p.targetPeakDb) / pk;
  if (g !== 1) for (let i = 0; i < x.length; i++) x[i] *= g;
  return {
    samples: x,
    report: { leadMs, peakDbBefore: gainToDb(peakBefore), peakDbAfter: gainToDb(peakOf(x)), durS: x.length / sr, trimmedMs: ((before - x.length) / sr) * 1000 },
  };
}

/** Sum hits into one buffer at cumulative gaps (knock sequences from single recorded knocks). */
export function compose(hits: Float32Array[], sr: number, count: number, gapsS: number[], gainsDb: number[], pick: (n: number) => number): Float32Array {
  const offsets: number[] = [0];
  for (let i = 1; i < count; i++) offsets.push(offsets[i - 1] + Math.round(gapsS[i - 1] * sr));
  const chosen: Float32Array[] = [];
  for (let i = 0; i < count; i++) chosen.push(hits[pick(hits.length)]);
  let len = 0;
  for (let i = 0; i < count; i++) len = Math.max(len, offsets[i] + chosen[i].length);
  const out = new Float32Array(len);
  for (let i = 0; i < count; i++) {
    const g = dbToGain(gainsDb[i] ?? 0), h = chosen[i], o = offsets[i];
    for (let j = 0; j < h.length; j++) out[o + j] += h[j] * g;
  }
  const pk = peakOf(out);
  if (pk > 1) for (let i = 0; i < out.length; i++) out[i] /= pk;
  return out;
}
