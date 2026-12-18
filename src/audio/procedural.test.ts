import { describe, expect, it } from 'vitest';
import bankJson from '../config/audio.json';
import { Rng } from '../core/rng';
import { gainToDb, peakOf, rmsOf } from './dsp';
import { noiseLoop, rainLoop, renderSynth, SYNTHS } from './procedural';

const SR = 48000;
const synths = bankJson.synths as Record<string, Record<string, unknown>>;

describe('procedural generators', () => {
  it('every synth in audio.json renders finite, audible audio with peak <= 1', () => {
    const rows: string[] = [];
    for (const [name, params] of Object.entries(synths)) {
      const rng = new Rng(1);
      const x = renderSynth(name, params, SR, () => rng.next());
      expect(x.length, name).toBeGreaterThan(SR * 0.02);
      let finite = true;
      for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) { finite = false; break; }
      expect(finite, name).toBe(true);
      const pk = peakOf(x), rms = gainToDb(rmsOf(x));
      expect(pk, name).toBeLessThanOrEqual(1.0000001);
      expect(pk, name).toBeGreaterThan(0.5);
      expect(rms, name).toBeGreaterThan(-40);
      rows.push(`${name}: ${(x.length / SR).toFixed(2)} s, rms ${rms.toFixed(1)} dBFS`);
    }
    expect(rows.length).toBe(Object.keys(synths).length);
  });

  it('every bank synth entry names a params block whose generator exists', () => {
    for (const [id, s] of Object.entries(bankJson.sounds as Record<string, { synth?: string }>)) {
      if (!s.synth) continue;
      const p = synths[s.synth];
      expect(p, id).toBeDefined();
      expect(SYNTHS[(p.gen as string) ?? s.synth], id).toBeDefined();
    }
  });

  it('a missing param fails loudly (no silent default in code)', () => {
    const p = { ...synths.whisper };
    delete p.q;
    expect(() => renderSynth('whisper', p, SR, () => 0.5)).toThrow(/'q'/);
    // feel numbers that used to be literals in code are read from the config too
    for (const [name, key] of [['whisper', 'formantGlideS'], ['fluo_buzz', 'crackleDecayS'], ['catch_sting', 'subDrop'], ['light_die', 'stutterChance'], ['tick', 'exciteS'], ['drip_loop', 'drop']] as const) {
      const q = { ...synths[name] };
      delete q[key];
      expect(() => renderSynth(name, q, SR, () => 0.5), `${name}.${key}`).toThrow(new RegExp(`'${key}'`));
    }
  });

  it('deterministic for a seed', () => {
    const a = new Rng(42), b = new Rng(42);
    const x = renderSynth('static_burst', synths.static_burst, SR, () => a.next());
    const y = renderSynth('static_burst', synths.static_burst, SR, () => b.next());
    expect(x).toEqual(y);
  });

  it('ambience beds: rain and noise loops are finite, unit peak, seamless', () => {
    const rng = new Rng(5);
    const rain = rainLoop(SR, bankJson.ambience.beds.rain, () => rng.next());
    expect(peakOf(rain)).toBeCloseTo(1, 5);
    for (const k of ['white', 'pink', 'brown'] as const) {
      const x = noiseLoop(k, 2, SR, 0.2, () => rng.next());
      expect(peakOf(x)).toBeCloseTo(1, 5);
      let maxStep = 0;
      for (let i = 1; i < x.length; i++) maxStep = Math.max(maxStep, Math.abs(x[i] - x[i - 1]));
      expect(Math.abs(x[0] - x[x.length - 1]), k).toBeLessThanOrEqual(maxStep);
    }
  });

  it('drip_loop: seamless, irregular gaps inside the configured range, no fixed rhythm', () => {
    const p = synths.drip_loop as { gapS: number[]; durS: number; drop: { durS: number } };
    const rng = new Rng(4);
    const x = renderSynth('drip_loop', synths.drip_loop, SR, () => rng.next());
    expect(x.length / SR).toBeGreaterThanOrEqual(p.durS);
    expect(x.length / SR).toBeLessThan(p.durS + p.gapS[1] + 0.01);
    // onsets on a 2 ms max envelope; the loop is read twice so the seam gap is measured too
    const W = Math.round(0.002 * SR), env: number[] = [];
    for (let i = 0; i + W <= 2 * x.length; i += W) { let m = 0; for (let j = i; j < i + W; j++) m = Math.max(m, Math.abs(x[j % x.length])); env.push(m); }
    const on: number[] = []; let armed = true;
    for (let i = 0; i < env.length; i++) { if (armed && env[i] > 0.3) { on.push(i * 0.002); armed = false; } else if (env[i] < 0.02) armed = true; }
    const gaps = on.slice(1).map((t, i) => t - on[i]);
    expect(on.length).toBeGreaterThan(2 * p.durS / p.gapS[1]);
    expect(Math.max(...gaps)).toBeLessThan(p.gapS[1] + 0.01); // includes the gap across the seam
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeGreaterThan(0.3); // irregular
    let maxStep = 0;
    for (let i = 1; i < x.length; i++) maxStep = Math.max(maxStep, Math.abs(x[i] - x[i - 1]));
    expect(Math.abs(x[0] - x[x.length - 1])).toBeLessThanOrEqual(maxStep);
  });

  it('fluorescent buzz loop length is a whole number of mains cycles (clean seam)', () => {
    const p = synths.fluo_buzz as { f0Hz: number; durS: number; xfadeS: number };
    const rng = new Rng(9);
    const x = renderSynth('fluo_buzz', synths.fluo_buzz, SR, () => rng.next());
    const cycles = (x.length / SR) * p.f0Hz;
    expect(Math.abs(cycles - Math.round(cycles))).toBeLessThan(0.01);
    // no level swell at the loop start (the crossfade region): 20 ms RMS windows, max - median < 0.5 dB
    const W = Math.round(0.02 * SR), w: number[] = [];
    for (let i = 0; i + W <= x.length; i += W) w.push(gainToDb(rmsOf(x, i, i + W)));
    const med = [...w].sort((a, b) => a - b)[Math.floor(w.length / 2)];
    expect(Math.max(...w.slice(0, Math.ceil(p.xfadeS / 0.02) + 1)) - med).toBeLessThan(0.5);
  });
});
