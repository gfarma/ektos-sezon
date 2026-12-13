import { describe, expect, it } from 'vitest';
import bankJson from '../config/audio.json';
import { biquad, compose, dbToGain, downmix, gainToDb, makeLoopable, peakOf, processVariant, rmsOf, slice, softClipCurve, type ProcessParams } from './dsp';

const P: ProcessParams = bankJson.engine.process;
const SR = 48000;

function sine(f: number, s: number, a = 1): Float32Array {
  const x = new Float32Array(Math.round(s * SR));
  for (let i = 0; i < x.length; i++) x[i] = a * Math.sin((2 * Math.PI * f * i) / SR);
  return x;
}

describe('dsp', () => {
  it('downmix averages channels, slice clamps', () => {
    expect([...downmix([new Float32Array([1, 1]), new Float32Array([-1, 1])])]).toEqual([0, 1]);
    const x = new Float32Array(SR);
    expect(slice(x, SR, 0.5, 0.25).length).toBe(SR / 4);
    expect(slice(x, SR, 0.9, 1).length).toBe(Math.round(SR * 0.1));
  });

  it('lowpass 1 kHz: 200 Hz passes within 0.5 dB, 8 kHz is cut by > 30 dB', () => {
    const lo = biquad(sine(200, 0.5), SR, { type: 'lowpass', hz: 1000 });
    const hi = biquad(sine(8000, 0.5), SR, { type: 'lowpass', hz: 1000 });
    const ref = 1 / Math.SQRT2;
    const loDb = gainToDb(rmsOf(lo, SR / 4) / ref), hiDb = gainToDb(rmsOf(hi, SR / 4) / ref);
    expect(Math.abs(loDb)).toBeLessThan(0.5);
    expect(hiDb).toBeLessThan(-30);
    const hp = biquad(sine(50, 0.5), SR, { type: 'highpass', hz: 150 });
    expect(gainToDb(rmsOf(hp, SR / 4) / ref)).toBeLessThan(-15);
  });

  it('trims leading silence to the pre-roll, normalises the peak, fades the tail to 0', () => {
    const x = new Float32Array(Math.round(0.35 * SR));
    const burst = sine(440, 0.05, 0.2);
    x.set(burst, Math.round(0.1 * SR));
    const { samples, report } = processVariant([x], SR, {}, P, { loop: false, normalize: true });
    expect(report.leadMs).toBeGreaterThan(95);
    expect(report.leadMs).toBeLessThan(101);
    expect(Math.abs(gainToDb(peakOf(samples)) - P.targetPeakDb)).toBeLessThan(0.05);
    expect(samples.length / SR).toBeLessThan(0.05 + P.preRollMs / 1000 + 0.002);
    // the first P.preRollMs are (near) silence, the hit starts right after
    const pre = Math.round((P.preRollMs / 1000) * SR);
    expect(peakOf(samples.subarray(0, pre - 1))).toBeLessThan(0.01);
    expect(Math.abs(samples[samples.length - 1])).toBeLessThan(1e-9);
  });

  it('per-file silenceDb finds the hit under a noise floor that the default threshold treats as sound', () => {
    const rng = new (class { s = 1; next() { this.s = (this.s * 16807) % 2147483647; return this.s / 2147483647; } })();
    const x = new Float32Array(Math.round(0.2 * SR));
    for (let i = 0; i < x.length; i++) x[i] = (rng.next() * 2 - 1) * 0.05; // floor ~ -26 dB below the hit (peak 1)
    const hitAt = Math.round(0.09 * SR);
    x.set(sine(1000, 0.03, 1), hitAt);
    const dflt = processVariant([x.slice()], SR, {}, P, { loop: false, normalize: true });
    const tuned = processVariant([x.slice()], SR, { silenceDb: -8 }, P, { loop: false, normalize: true });
    expect(dflt.report.leadMs).toBeLessThan(5); // default: noise counts as sound, nothing trimmed (the check can fail)
    expect(tuned.report.leadMs).toBeGreaterThan(89);
    expect(tuned.report.leadMs).toBeLessThan(91);
  });

  it('slices with offset/duration and bakes per-file gain', () => {
    const x = new Float32Array(SR);
    x.set(sine(300, 0.1, 0.5), Math.round(0.6 * SR));
    const a = processVariant([x], SR, { offset: 0.55, duration: 0.3, gain: -6 }, P, { loop: false, normalize: true });
    expect(a.report.leadMs).toBeGreaterThan(45);
    expect(a.report.leadMs).toBeLessThan(51);
    expect(gainToDb(peakOf(a.samples))).toBeCloseTo(P.targetPeakDb - 6, 1);
  });

  it('loops: no trim, end crossfaded into start (small seam)', () => {
    const x = sine(100.37, 2, 0.8);
    const y = makeLoopable(x, Math.round(0.1 * SR));
    expect(y.length).toBe(x.length - Math.round(0.1 * SR));
    let maxStep = 0;
    for (let i = 1; i < y.length; i++) maxStep = Math.max(maxStep, Math.abs(y[i] - y[i - 1]));
    expect(Math.abs(y[0] - y[y.length - 1])).toBeLessThan(maxStep * 2);
    const raw = Math.abs(x[0] - x[x.length - 1]);
    expect(raw).toBeGreaterThan(maxStep * 2); // the plain cut would click: this proves the check can fail
  });

  it('loops: the crossfade keeps the level flat for periodic material (no +3 dB swell) and for noise', () => {
    const win = (y: Float32Array) => { const W = Math.round(0.01 * SR); const out: number[] = []; for (let i = 0; i + W <= y.length; i += W) out.push(gainToDb(rmsOf(y, i, i + W))); return out; };
    const spread = (y: Float32Array) => { const w = win(y); return Math.max(...w) - Math.min(...w); };
    // 100 Hz sine, 3 s = whole cycles, 0.15 s overlap = whole cycles: head and tail are in phase (the fluo_buzz case)
    const x = sine(100, 3, 0.5), m = Math.round(0.15 * SR);
    const y = makeLoopable(x, m);
    expect(spread(y)).toBeLessThan(0.1);
    expect(peakOf(y)).toBeLessThan(0.5 * 1.001);
    // plant: the plain equal-power fade of the same material swells to 1.414x -> the check above can fail
    const plain = x.slice(0, x.length - m);
    for (let i = 0; i < m; i++) { const t = (i / m) * (Math.PI / 2); plain[i] = x[i] * Math.sin(t) + x[x.length - m + i] * Math.cos(t); }
    expect(peakOf(plain) / 0.5).toBeGreaterThan(1.4);
    expect(spread(plain)).toBeGreaterThan(2.5);
    // noise: equal power, 50 ms windows of the seam region vs the middle within 0.7 dB
    let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const nz = new Float32Array(SR * 2); for (let i = 0; i < nz.length; i++) nz[i] = rnd() * 2 - 1;
    const yn = makeLoopable(nz, Math.round(0.4 * SR));
    const seam = gainToDb(rmsOf(yn, Math.round(0.15 * SR), Math.round(0.25 * SR))), mid = gainToDb(rmsOf(yn, Math.round(0.8 * SR), Math.round(1.2 * SR)));
    expect(Math.abs(seam - mid)).toBeLessThan(0.7);
  });

  it('safety clipper curve: exact identity below the knee, monotonic, never reaches the ceiling', () => {
    const sf = bankJson.engine.safety;
    const c = softClipCurve(sf.kneeDb, sf.ceilingDb, sf.rangeDb, sf.points);
    const R = dbToGain(sf.rangeDb), knee = dbToGain(sf.kneeDb), ceil = dbToGain(sf.ceilingDb);
    // the WaveShaper maps input u in [-1, 1] (= x / R) by linear interpolation of the curve
    const shape = (x: number) => { const v = ((c.length - 1) / 2) * (Math.max(-1, Math.min(1, x / R)) + 1); const k = Math.min(c.length - 2, Math.floor(v)); const f = v - k; return (1 - f) * c[k] + f * c[k + 1]; };
    let maxErr = 0;
    for (let x = -knee * 0.99; x <= knee * 0.99; x += 0.001) maxErr = Math.max(maxErr, Math.abs(shape(x) - x));
    expect(maxErr).toBeLessThan(1e-6);
    let prev = -Infinity, mx = 0;
    for (let i = 0; i < c.length; i++) { expect(c[i]).toBeGreaterThanOrEqual(prev); prev = c[i]; mx = Math.max(mx, Math.abs(c[i])); }
    expect(mx).toBeLessThan(ceil);
    expect(Math.abs(shape(100))).toBeLessThan(ceil); // far beyond the range: held below the ceiling
    expect(shape(1.5)).toBeGreaterThan(shape(1.0)); // still shaped (not flat) a little over full scale
    expect(() => softClipCurve(-0.1, -3, 24, 9)).toThrow();
  });

  it('compose places hits at the given gaps', () => {
    const hit = new Float32Array(100); hit[0] = 1;
    const out = compose([hit], SR, 3, [0.2, 0.3], [0, 0, 0], () => 0);
    const at = (s: number) => out[Math.round(s * SR)];
    expect(at(0)).toBe(1); expect(at(0.2)).toBe(1); expect(at(0.5)).toBe(1);
    expect(out.length).toBe(Math.round(0.2 * SR) + Math.round(0.3 * SR) + 100);
  });
});
