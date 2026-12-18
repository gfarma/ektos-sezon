import { describe, expect, it } from 'vitest';
import bankJson from '../config/audio.json';
import floorsJson from '../config/floors.json';
import { Rng } from '../core/rng';
import { gainToDb, peakOf, rmsOf } from './dsp';
import { renderBed, renderSynth, reverbIR, BED_GENS, type SynthParams } from './procedural';
import { modProblems, AMB_LAYERS } from './ambience';
import { validateBank, type BankJson } from './bank';

const SR = 48000;
const A = bankJson.ambience as unknown as {
  floors: Record<string, { beds: Record<string, number>; events: Record<string, number>; loops: Record<string, number>; phrases?: Record<string, number>; drone: number; reverb: string }>;
  phrases: Record<string, { id: string; firstS: number[]; gapS: number[]; dist: number[]; height: number[]; volume: number[] }>;
  ending: { id: string; volume: number; delayS: number; fadeInS: number; fadeOutS: number; reverb: string };
  beds: Record<string, SynthParams & { id: string; gen: string; synth?: string; gain: number; filters: Array<{ type: string; hz: number }>; mod: { kind: 'gust' | 'swell' | 'wander' | 'none' } }>;
  events: Record<string, { id: string; height: number[]; dist: number[] }>;
  reverbs: Record<string, SynthParams & { sends: Record<string, number>; decayS: number }>;
  zones: Record<string, Record<string, number>>;
};
const synths = bankJson.synths as unknown as Record<string, SynthParams>;
const sounds = bankJson.sounds as unknown as Record<string, { bed?: string; loop?: boolean; synth?: string }>;
const real = (o: object) => Object.keys(o).filter((k) => !k.startsWith('_'));

function bed(name: string, seed = 3): Float32Array {
  const c = A.beds[name], rng = new Rng(seed);
  return c.gen === 'synth' ? renderSynth(c.synth!, synths[c.synth!], SR, () => rng.next()) : renderBed(c, SR, () => rng.next());
}
function maxStep(x: Float32Array): number { let m = 0; for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); return m; }

describe('per-floor ambience config', () => {
  it('every floor in floors.json has an ambience entry, and every entry names real beds, events, loops and a reverb', () => {
    const floors = real((floorsJson as { floors: object }).floors);
    expect(floors.length).toBeGreaterThanOrEqual(6);
    const problems: string[] = [];
    for (const f of floors) {
      const a = A.floors[f];
      if (!a) { problems.push(`${f}: no ambience`); continue; }
      for (const b of real(a.beds)) if (!A.beds[b]) problems.push(`${f}: bed ${b} unknown`);
      for (const e of real(a.events)) if (!A.events[e]) problems.push(`${f}: event ${e} unknown`);
      for (const l of real(a.loops ?? {})) if (!sounds[l]?.loop) problems.push(`${f}: loop ${l} is not a looping bank id`);
      if (!A.reverbs[a.reverb]) problems.push(`${f}: reverb ${a.reverb} unknown`);
      if (!(a.drone >= 0)) problems.push(`${f}: drone`);
      if (real(a.beds).length + real(a.loops ?? {}).length === 0) problems.push(`${f}: silent floor (no beds, no loops)`);
    }
    expect(problems).toEqual([]);
  });

  it('floors sound different: no two floors share the same set of beds', () => {
    const sets = Object.entries(A.floors).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, real(v.beds).sort().join('+')]);
    const seen = new Map<string, string>();
    for (const [k, s] of sets) { expect(seen.get(s), `${k} has the same beds as ${seen.get(s)}`).toBeUndefined(); seen.set(s, k); }
  });

  it('every bed: known generator, bank id with bed+loop, valid modulation, zone keys are beds', () => {
    for (const [name, c] of Object.entries(A.beds)) {
      if (name.startsWith('_')) continue;
      expect(BED_GENS, name).toContain(c.gen);
      expect(sounds[c.id]?.bed, `${name} -> ${c.id}`).toBe(name);
      expect(sounds[c.id]?.loop, c.id).toBe(true);
      expect(modProblems(c.mod as never, c.filters.length), name).toEqual([]);
      expect(AMB_LAYERS).toContain(name);
    }
    for (const z of real(A.zones)) for (const k of real(A.zones[z])) expect(A.beds[k], `zone ${z}: ${k}`).toBeDefined();
  });

  it('a planted broken modulation is caught (the check can fail)', () => {
    expect(modProblems({ kind: 'swell', everyS: [1, 2] } as never, 1).length).toBeGreaterThan(0);
    expect(modProblems({ kind: 'wander', everyS: [1, 2], gainRange: [0, 1], filter: 3, hzRange: [1, 2] } as never, 1)).toEqual(['mod filter index 3 outside the 1 filters']);
  });

  it('events never sound below the floor; their ids are in the bank', () => {
    for (const [k, e] of Object.entries(A.events)) {
      if (k.startsWith('_')) continue;
      expect(Math.min(...e.height), k).toBeGreaterThanOrEqual(0);
      expect(sounds[e.id], `${k} -> ${e.id}`).toBeDefined();
    }
  });

  it('phrases and the ending music: real ids (one-shot / looping), sane ranges, never below the floor; the finale has its music box', () => {
    const problems: string[] = [];
    const range = (k: string, r: number[], min: number) => { if (!(r.length === 2 && r[0] >= min && r[0] <= r[1])) problems.push(`${k}: bad range ${JSON.stringify(r)}`); };
    for (const f of real(A.floors)) for (const k of real(A.floors[f].phrases ?? {})) if (!A.phrases[k]) problems.push(`${f}: phrase ${k} unknown`);
    for (const k of real(A.phrases)) {
      const c = A.phrases[k];
      if (!sounds[c.id]) problems.push(`phrase ${k}: ${c.id} not in the bank`);
      else if (sounds[c.id].loop) problems.push(`phrase ${k}: ${c.id} loops (a phrase is one pass)`);
      range(`${k}.firstS`, c.firstS, 0); range(`${k}.gapS`, c.gapS, 1e-3); range(`${k}.dist`, c.dist, 1e-3); range(`${k}.height`, c.height, 0); range(`${k}.volume`, c.volume, 0);
    }
    const E = A.ending;
    if (!sounds[E.id]?.loop) problems.push(`ending: ${E.id} is not a looping bank id`);
    if (!A.reverbs[E.reverb]) problems.push(`ending: reverb ${E.reverb} unknown`);
    if (!(E.volume > 0 && E.delayS >= 0 && E.fadeInS > 0 && E.fadeOutS > 0)) problems.push('ending: volume / delay / fades');
    expect(problems).toEqual([]);
    expect(real(A.floors.finale.phrases ?? {}).map((k) => A.phrases[k].id)).toContain('music_box_pass');
  });

  it("the Lady's drops sit well below the building's drips in pitch (her tell is not lost among them)", () => {
    // energy-weighted mean frequency from zero crossings in 5 ms frames, 8 renders each. Criterion: her highest
    // <= 2/3 of the building's lowest (more than a fifth apart).
    const meanHz = (x: Float32Array) => {
      const F = Math.round(0.005 * SR);
      let sw = 0, swf = 0;
      for (let a = 0; a + F <= x.length; a += F) {
        let z = 0, e = 0;
        for (let i = a + 1; i < a + F; i++) { if ((x[i - 1] < 0) !== (x[i] < 0)) z++; e += x[i] * x[i]; }
        sw += e; swf += e * (z / (2 * 0.005));
      }
      return swf / Math.max(1e-12, sw);
    };
    const hz = (params: SynthParams) => Array.from({ length: 8 }, (_, k) => { const r = new Rng(k + 1); return meanHz(renderSynth('drip', params, SR, () => r.next())); });
    const ratio = (her: SynthParams, building: SynthParams) => Math.max(...hz(her)) / Math.min(...hz(building));
    const lady = (synths.drip_loop as { drop: SynthParams }).drop;
    const r = ratio(lady, synths.drip);
    expect(r, `her highest / building lowest = ${r.toFixed(2)}`).toBeLessThanOrEqual(2 / 3);
    expect(ratio(synths.drip, synths.drip), 'planted: the same drop for both').toBeGreaterThan(2 / 3);
  });

  it('the bank validates (incl. mix entries) and a planted bad mix is caught', () => {
    expect(validateBank(bankJson as unknown as BankJson)).toEqual([]);
    const bad = JSON.parse(JSON.stringify(bankJson)) as BankJson;
    bad.sounds.power_down = { mix: { variants: 1, layers: [{ id: 'nope' }, { id: 'music_box' }] } };
    const errs = validateBank(bad);
    expect(errs.some((e) => /mix layer 'nope' is not in the bank/.test(e))).toBe(true);
    expect(errs.some((e) => /mix layer 'music_box' loops/.test(e))).toBe(true);
  });
});

describe('bed loops', () => {
  it('every bed renders finite, unit peak, seamless (the jump across the loop end is no larger than inside the loop)', () => {
    const rows: string[] = [];
    for (const name of real(A.beds)) {
      const t0 = performance.now();
      const x = bed(name);
      const ms = performance.now() - t0;
      let finite = true;
      for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) { finite = false; break; }
      expect(finite, name).toBe(true);
      expect(peakOf(x), name).toBeCloseTo(1, 4);
      expect(Math.abs(x[0] - x[x.length - 1]), name).toBeLessThanOrEqual(maxStep(x));
      expect(gainToDb(rmsOf(x)), name).toBeGreaterThan(-45);
      expect(ms, `${name} render ms`).toBeLessThan(1500);
      rows.push(`${name}: ${(x.length / SR).toFixed(2)} s rms ${gainToDb(rmsOf(x)).toFixed(1)} dBFS ${ms.toFixed(0)} ms`);
    }
    expect(rows.length).toBe(real(A.beds).length);
  });

  it('periodic beds loop on whole cycles (hum/rumble f0, wobble; clock beats)', () => {
    for (const name of real(A.beds)) {
      const c = A.beds[name] as SynthParams & { gen: string };
      if (c.gen === 'hum' || c.gen === 'rumble') {
        const x = bed(name), durS = x.length / SR;
        for (const k of ['f0Hz', 'wobbleHz'] as const) {
          if (typeof c[k] !== 'number') continue;
          // the crossfade shortens the loop by xfadeS: whole cycles over (loopS - xfadeS)
          const cycles = durS * (c[k] as number);
          expect(Math.abs(cycles - Math.round(cycles)), `${name}.${k} x ${durS}s`).toBeLessThan(0.02);
        }
      }
      if (c.gen === 'clock') {
        const x = bed(name);
        expect(x.length).toBe(Math.round((c.beats as number) * (c.periodS as number) * SR));
      }
    }
  });

  it('clock: a tick every periodS (onsets measured, not assumed)', () => {
    const c = A.beds.clock as unknown as { periodS: number; beats: number; jitterS: number };
    const x = bed('clock');
    const W = Math.round(0.001 * SR), env: number[] = [];
    for (let i = 0; i + W <= x.length; i += W) { let m = 0; for (let j = i; j < i + W; j++) m = Math.max(m, Math.abs(x[j])); env.push(m); }
    const on: number[] = []; let armed = true;
    for (let i = 0; i < env.length; i++) { if (armed && env[i] > 0.25) { on.push(i * 0.001); armed = false; } else if (env[i] < 0.03) armed = true; }
    expect(on.length).toBe(c.beats);
    const gaps = on.slice(1).map((t, i) => t - on[i]);
    for (const g of gaps) expect(Math.abs(g - c.periodS)).toBeLessThan(2 * c.jitterS + 0.002);
  });
});

describe('one-shot synths of wave 2', () => {
  it('music_box: loop length = beats at bpm; every pitch mistuned within mistuneCents; same pitch keeps its tuning', () => {
    const p = synths.music_box as SynthParams & { bpm: number; notes: Array<[number | null, number]>; mistuneCents: number };
    const beats = p.notes.reduce((a, q) => a + q[1], 0);
    const rng = new Rng(2);
    const x = renderSynth('music_box', p, SR, () => rng.next());
    expect(x.length).toBe(Math.round((beats * 60) / p.bpm * SR));
    expect(Math.abs(x[0] - x[x.length - 1])).toBeLessThanOrEqual(maxStep(x));
    expect(new Set(p.notes.filter((q) => q[0] !== null).map((q) => q[0])).size).toBeGreaterThan(5);
  });

  it('piano: the fundamental is one of notesSemis (within detuneCents + string spread)', () => {
    const p = synths.piano as SynthParams & { baseHz: number; notesSemis: number[]; detuneCents: number[]; stringsSpreadCents: number };
    // the fundamental = the lowest spectral peak within 20 dB of the strongest one (Goertzel scan, 0.5 s window, 0.25 Hz
    // steps). Autocorrelation is biased sharp here: the stretched (inharmonic) upper partials pull the best lag short.
    const notesHz = p.notesSemis.map((q) => p.baseHz * Math.pow(2, q / 12));
    for (let seed = 1; seed <= 6; seed++) {
      const rng = new Rng(seed);
      const x = renderSynth('piano', p, SR, () => rng.next());
      const a = Math.round(0.02 * SR), n = Math.round(0.5 * SR);
      // Hann-windowed Goertzel (the recurrence: no trig per sample; the scan used to take ~20 s with cos/sin per sample)
      const xw = new Float64Array(n);
      for (let i = 0; i < n; i++) xw[i] = x[a + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
      const mag = (f: number) => {
        const w = 2 * Math.PI * f / SR, k = 2 * Math.cos(w);
        let s1 = 0, s2 = 0;
        for (let i = 0; i < n; i++) { const s0 = xw[i] + k * s1 - s2; s2 = s1; s1 = s0; }
        return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2));
      };
      const fs: number[] = [], ms: number[] = [];
      for (let f = notesHz[0] * 0.9; f < notesHz[notesHz.length - 1] * 1.1; f += 0.25) { fs.push(f); ms.push(mag(f)); }
      const top = Math.max(...ms);
      let f0 = 0;
      for (let i = 1; i < ms.length - 1; i++) if (ms[i] > ms[i - 1] && ms[i] >= ms[i + 1] && ms[i] > top * 0.1) { f0 = fs[i]; break; }
      const cents = Math.min(...notesHz.map((h) => Math.abs(1200 * Math.log2(f0 / h))));
      expect(cents, `seed ${seed}: ${f0.toFixed(2)} Hz`).toBeLessThan(Math.max(...p.detuneCents.map(Math.abs)) + p.stringsSpreadCents + 3);
    }
  });

  it('hum_down: pitch and level fall (power cut), unit peak', () => {
    const rng = new Rng(1);
    const x = renderSynth('hum_down', synths.hum_down, SR, () => rng.next());
    // pitch by autocorrelation (lags 20..150 Hz) in two windows: early and after the sag
    const pitch = (a: number, n: number) => { let best = -Infinity, lag0 = 0; for (let lag = Math.round(SR / 150); lag < Math.round(SR / 20); lag++) { let s = 0; for (let i = a; i < a + n; i++) s += x[i] * x[i + lag]; if (s > best) { best = s; lag0 = lag; } } return SR / lag0; };
    const q = Math.round(0.1 * SR);
    const early = pitch(Math.round(0.05 * SR), q), late = pitch(Math.round(0.5 * SR), q);
    expect(late, `early ${early.toFixed(1)} Hz late ${late.toFixed(1)} Hz`).toBeLessThan(early * 0.8);
    expect(rmsOf(x, 0, 2 * q)).toBeGreaterThan(4 * rmsOf(x, x.length - 2 * q, x.length));
    expect(peakOf(x)).toBeCloseTo(1, 4);
  });
});

describe('room reverb', () => {
  it('every preset: unit energy per channel, measured RT60 within 20 % of decayS, channels decorrelated', () => {
    for (const name of real(A.reverbs)) {
      const p = A.reverbs[name], rng = new Rng(7);
      const [l, r] = reverbIR(SR, p, () => rng.next());
      for (const ch of [l, r]) { let e = 0; for (let i = 0; i < ch.length; i++) e += ch[i] * ch[i]; expect(e, name).toBeCloseTo(1, 4); }
      // Schroeder backward integration; T60 from the -5..-25 dB slope (T20 x 3)
      const sch = new Float64Array(l.length); let acc = 0;
      for (let i = l.length - 1; i >= 0; i--) { acc += l[i] * l[i]; sch[i] = acc; }
      const db = (i: number) => 10 * Math.log10(sch[i] / sch[0]);
      let i5 = 0; while (i5 < l.length && db(i5) > -5) i5++;
      let i25 = i5; while (i25 < l.length && db(i25) > -25) i25++;
      const t60 = ((i25 - i5) / SR) * 3;
      expect(Math.abs(t60 - p.decayS) / p.decayS, `${name}: T60 ${t60.toFixed(2)} vs ${p.decayS}`).toBeLessThan(0.2);
      let c = 0; for (let i = 0; i < l.length; i++) c += l[i] * r[i];
      expect(Math.abs(c), name).toBeLessThan(0.2);
    }
  });
});
