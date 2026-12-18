import { describe, expect, it } from 'vitest';
import bankJson from '../config/audio.json';
import { Rng } from '../core/rng';
import { gainToDb, peakOf, rmsOf } from './dsp';
import { noiseLoop, rainLoop, renderBed, renderSynth, resolveSynthParams, SYNTHS, type SynthParams } from './procedural';

const SR = 48000;
const synths = bankJson.synths as Record<string, Record<string, unknown>>;

describe('procedural generators', () => {
  it('every synth in audio.json renders finite, audible audio with peak <= 1', () => {
    const rows: string[] = [];
    for (const name of Object.keys(synths)) {
      const rng = new Rng(1);
      const x = renderSynth(name, resolveSynthParams(name, synths), SR, () => rng.next());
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
      const p = resolveSynthParams(s.synth, synths);
      expect(SYNTHS[(p.gen as string) ?? s.synth], id).toBeDefined();
    }
  });

  it('a missing param fails loudly (no silent default in code)', () => {
    const p = { ...synths.whisper };
    delete p.q;
    expect(() => renderSynth('whisper', p, SR, () => 0.5)).toThrow(/'q'/);
    // feel numbers that used to be literals in code are read from the config too
    for (const [name, key] of [['whisper', 'formantGlideS'], ['fluo_buzz', 'crackleDecayS'], ['catch_sting', 'subDrop'], ['light_die', 'stutterChance'], ['tick', 'exciteS'], ['drip_loop', 'drop'],
      ['music_box', 'tailFadeS'], ['music_box', 'clickTailDecays'], ['music_box', 'wrap']] as const) {
      const q = { ...synths[name] };
      delete q[key];
      expect(() => renderSynth(name, q, SR, () => 0.5), `${name}.${key}`).toThrow(new RegExp(`'${key}'`));
    }
    const beds = bankJson.ambience.beds as unknown as Record<string, SynthParams>;
    for (const [bed, key] of [['lapping', 'tailDecays'], ['clock', 'bodyQ'], ['clock', 'tailDecays']] as const) {
      const q = { ...beds[bed] };
      delete q[key];
      expect(() => renderBed(q, SR, () => 0.5), `${bed}.${key}`).toThrow(new RegExp(`'${key}'`));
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

  it('synth params: a block may extend another through base; a missing base or a cycle throws', () => {
    const t: Record<string, SynthParams> = { a: { gen: 'drip', durS: 1, x: 1 }, b: { base: 'a', x: 2 }, c: { base: 'b', durS: 3 }, d: { base: 'nope' }, e: { base: 'f' }, f: { base: 'e' } };
    expect(resolveSynthParams('c', t)).toEqual({ gen: 'drip', durS: 3, x: 2 });
    expect(() => resolveSynthParams('d', t)).toThrow(/base 'nope' missing/);
    expect(() => resolveSynthParams('e', t)).toThrow(/cycle/);
    expect(() => resolveSynthParams('zz', t)).toThrow(/'zz' missing/);
    expect(resolveSynthParams('music_box_pass', synths).wrap).toBe(false);
    expect(resolveSynthParams('music_box_pass', synths).notes).toEqual(synths.music_box.notes);
  });

  // The music box must never cut a ring (wave-2 review: every note was cut at tailS 2.6 s, ~26 clicks per loop). Same
  // method as the review: at each place where a ring ends (onset + tailS), the HF transient (|2nd difference| peak in
  // +-30 ms) of the config render vs the same seed rendered with rings that only stop at -100 dB (natural decay). A cut
  // adds a broadband spike there; a faded ring adds nothing. Criterion: config <= natural + 3 dB at every ring end.
  type MB = SynthParams & { bpm: number; notes: Array<[number | null, number]>; timingJitterS: number; tailS: number };
  function ringEndExcessDb(p: MB, wrap: boolean, seed: number): number[] {
    const r1 = new Rng(seed), r2 = new Rng(seed);
    const A = renderSynth('music_box', p, SR, () => r1.next());
    const B = renderSynth('music_box', { ...p, tailS: 120 }, SR, () => r2.next());
    const beatS = 60 / p.bpm, pre = wrap ? 0 : Math.ceil(p.timingJitterS * SR), n = A.length;
    const melodyN = Math.round(p.notes.reduce((q, z) => q + z[1], 0) * beatS * SR);
    const len = wrap ? Math.min(melodyN, Math.round(p.tailS * SR)) : Math.round(p.tailS * SR);
    const hf = (x: Float32Array, c: number) => {
      let m = 0;
      for (let i = c - Math.round(0.03 * SR); i <= c + Math.round(0.03 * SR); i++) {
        const v = (k: number) => (wrap ? x[((k % x.length) + x.length) % x.length] : k >= 0 && k < x.length ? x[k] : 0);
        m = Math.max(m, Math.abs(v(i + 1) - 2 * v(i) + v(i - 1)));
      }
      return gainToDb(m);
    };
    const out: number[] = [];
    let t = 0;
    for (const [semi, bt] of p.notes) {
      if (semi !== null) { const end = pre + Math.round(t * SR) + len; if (wrap || end < n) out.push(hf(A, wrap ? end % n : end) - hf(B, wrap ? end % n : end)); }
      t += bt * beatS;
    }
    return out;
  }

  it('music box: no ring is ever cut (loop and one pass); a planted cut is caught', () => {
    const loop = resolveSynthParams('music_box', synths) as MB, pass = resolveSynthParams('music_box_pass', synths) as MB;
    for (const [name, p, wrap] of [['loop', loop, true], ['pass', pass, false]] as const) {
      for (const seed of [1, 2]) {
        const ex = ringEndExcessDb(p, wrap, seed);
        expect(ex.length, name).toBeGreaterThan(10);
        expect(Math.max(...ex), `${name} seed ${seed}: worst ring end +${Math.max(...ex).toFixed(1)} dB over the natural ring`).toBeLessThanOrEqual(3);
      }
    }
    // the wave-2 bug, planted: rings cut at 2.6 s with no fade
    const ex = ringEndExcessDb({ ...loop, tailS: 2.6, tailFadeS: 0 }, true, 1);
    expect(Math.max(...ex), 'planted cut').toBeGreaterThan(3);
  });

  it('music box pass: nothing wraps (silent before the first pluck), the rings die out, length = melody + ring', () => {
    const p = resolveSynthParams('music_box_pass', synths) as SynthParams & { bpm: number; notes: Array<[number | null, number]>; timingJitterS: number; tailS: number };
    const melodyS = (p.notes.reduce((a, q) => a + q[1], 0) * 60) / p.bpm;
    const rng = new Rng(3);
    const x = renderSynth('music_box', p, SR, () => rng.next());
    const pre = Math.ceil(p.timingJitterS * SR);
    expect(x.length / SR).toBeGreaterThan(melodyS);
    expect(x.length / SR).toBeLessThanOrEqual(melodyS + p.tailS + 2 * p.timingJitterS + 0.01);
    // before the earliest possible first pluck: digital silence (a wrapped tail would show here)
    expect(peakOf(x.subarray(0, Math.max(1, pre - Math.ceil(p.timingJitterS * SR))))).toBe(0);
    // the last 0.5 s: >= 60 dB under the peak (rings have faded, not stopped)
    expect(gainToDb(rmsOf(x, x.length - SR / 2, x.length))).toBeLessThan(-60);
  });
});
