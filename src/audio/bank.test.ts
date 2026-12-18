import { describe, expect, it } from 'vitest';
import bankJson from '../config/audio.json';
import {
  parseBank, validateBank, resolveVariants, settleOverride, buildRecipe, overrideIds, pickVariant, pickRate, distanceGain, edgeFade, occlusionTarget,
  type BankJson,
} from './bank';
import { Rng } from '../core/rng';

const BANK = bankJson as unknown as BankJson;
const clone = (): BankJson => JSON.parse(JSON.stringify(BANK));
// keys only (lazy glob: nothing is loaded); top-level folder of public/assets/audio, not override/
const onDisk = new Set(Object.keys(import.meta.glob('../../public/assets/audio/*.{ogg,wav,mp3,flac}')).map((p) => p.split('/').pop()!));

const TASK_IDS = [
  'step_carpet', 'step_tile', 'step_concrete', 'step_wood', 'door_open', 'door_close', 'door_slam', 'door_locked', 'door_creak',
  'slap', 'pickup', 'fuse_insert', 'panel_on', 'exit_open', 'bell', 'elevator_ding', 'elevator_move', 'knock', 'clerk_step',
  'clerk_hum', 'clerk_spot', 'catch_sting', 'breath_hold', 'breath_release', 'heartbeat', 'cam_on', 'cam_off', 'flash_click',
  'ping', 'ui_click', 'ui_hover', 'static_burst', 'item_drop', 'body_fall', 'wardrobe_open', 'wardrobe_close', 'radio_static',
  'whisper', 'glass_crack',
];

describe('bank parsing + validation', () => {
  it('the real bank is valid against the files on disk', () => {
    expect(onDisk.size).toBeGreaterThan(50);
    expect(validateBank(BANK, onDisk)).toEqual([]);
  });

  it('contains every id the task and monsters.json need, steps with several variants', () => {
    const bank = parseBank(BANK);
    for (const id of TASK_IDS) expect(bank.has(id), id).toBe(true);
    for (const id of ['step_carpet', 'step_tile', 'step_concrete', 'step_wood']) expect(bank.get(id)!.variants.length).toBeGreaterThanOrEqual(4);
    for (const id of ['mannequin_creak', 'wet_step', 'drip']) expect(bank.has(id), id).toBe(true);
  });

  it('every file on disk is used by the bank and has provenance', () => {
    const used = new Set<string>();
    for (const e of parseBank(BANK).values()) for (const v of e.variants) used.add(v.file);
    expect([...onDisk].filter((f) => !used.has(f))).toEqual([]);
    expect([...onDisk].filter((f) => !(f in BANK.assets!))).toEqual([]);
  });

  it('physical events are recordings, not synthesis (GAME.md §8)', () => {
    const physical = ['step_carpet', 'step_tile', 'step_concrete', 'step_wood', 'clerk_step', 'door_open', 'door_close', 'door_slam', 'door_locked', 'door_creak', 'slap', 'pickup', 'fuse_insert', 'panel_on', 'exit_open', 'bell', 'elevator_ding', 'knock', 'item_drop', 'body_fall', 'wardrobe_open', 'wardrobe_close', 'glass_crack', 'flash_click', 'breath_hold', 'breath_release', 'heartbeat'];
    const bank = parseBank(BANK);
    for (const id of physical) expect(bank.get(id)!.variants.length, id).toBeGreaterThan(0);
  });

  it('planted violations are caught', () => {
    const cases: Array<[string, (b: BankJson) => void, RegExp]> = [
      ['no data', (b) => { b.sounds.x_empty = {}; }, /x_empty: no files and no synth/],
      ['bad bus', (b) => { b.sounds.door_open.bus = 'loud' as never; }, /door_open: bad bus/],
      ['ref > max', (b) => { b.sounds.door_open.ref = 50; }, /door_open: need 0 < ref/],
      ['bad rate', (b) => { b.sounds.slap.rate = [1.2, 0.8]; }, /slap: bad rate/],
      ['unknown synth', (b) => { b.sounds.whisper.synth = 'nope'; }, /whisper: synth 'nope' not in synths/],
      ['file not on disk', (b) => { b.sounds.slap.files = ['slap_9.ogg']; }, /slap: file 'slap_9.ogg' not on disk/],
      ['no provenance', (b) => { delete b.assets!['slap_1.ogg']; }, /slap: file 'slap_1.ogg' has no provenance/],
      ['non-CC0 source', (b) => { b.sources!.kenney_rpg.license = 'CC-BY-NC 4.0'; }, /source kenney_rpg: licence .* is not CC0/],
      ['required id missing', (b) => { delete b.sounds.knock; }, /required id 'knock' missing/],
      ['bad filter', (b) => { b.sounds.step_carpet.files = [{ file: 'step_carpet_1.ogg', filters: [{ type: 'lowpass', hz: 99999 }] }]; }, /bad filter/],
      ['loopAs unknown', (b) => { b.sounds.drip.loopAs = 'nope_loop'; }, /drip: loopAs 'nope_loop' is not in the bank/],
      ['loopAs target does not loop', (b) => { b.sounds.drip.loopAs = 'tick'; }, /drip: loopAs 'tick' does not loop/],
      ['bed with files', (b) => { b.sounds.amb_rain.files = ['slap_1.ogg']; }, /amb_rain: a bed is built by Ambience/],
      ['bed not looping', (b) => { b.sounds.amb_sea.loop = false; }, /amb_sea: a bed must loop/],
    ];
    for (const [name, plant, re] of cases) {
      const b = clone();
      plant(b);
      const errs = validateBank(b, onDisk);
      expect(errs.some((e) => re.test(e)), `${name}: ${errs.join(' | ')}`).toBe(true);
    }
  });
});

describe('override seam', () => {
  const bank = parseBank(BANK);
  const door = bank.get('door_open')!;
  it('no manifest → built-in variants', () => {
    const r = resolveVariants(door, null, 'B/', 'O/');
    expect(r.overridden).toBe(false);
    expect(r.urls).toEqual(door.variants.map((v) => 'B/' + v.file));
  });
  it('true / string / array forms', () => {
    expect(resolveVariants(door, { overrides: { door_open: true } }, 'B/', 'O/')).toMatchObject({ overridden: true, urls: ['O/door_open.ogg'] });
    expect(resolveVariants(door, { overrides: { door_open: 'mine.wav' } }, 'B/', 'O/')).toMatchObject({ overridden: true, urls: ['O/mine.wav'] });
    const r = resolveVariants(door, { overrides: { door_open: ['a.ogg', 'b.ogg'] } }, 'B/', 'O/');
    expect(r.urls).toEqual(['O/a.ogg', 'O/b.ogg']);
    expect(r.variants.every((v) => v.offset === undefined && v.filters === undefined)).toBe(true);
  });
  it('an override of another id or an empty list leaves this id alone', () => {
    expect(resolveVariants(door, { overrides: { door_close: true } }, 'B/', 'O/').overridden).toBe(false);
    expect(resolveVariants(door, { overrides: { door_open: [] } }, 'B/', 'O/').overridden).toBe(false);
  });
  it('ambience beds are override targets: no built-in data, a manifest entry gives them files', () => {
    for (const id of ['amb_rain', 'amb_sea', 'amb_wind', 'amb_hiss']) {
      const e = bank.get(id)!;
      expect(e.bed, id).not.toBeNull();
      expect(resolveVariants(e, null, 'B/', 'O/').urls, id).toEqual([]);
      expect(resolveVariants(e, { overrides: { [id]: true } }, 'B/', 'O/'), id).toMatchObject({ overridden: true, urls: [`O/${id}.ogg`] });
    }
    expect(overrideIds({ overrides: { amb_rain: true } }, bank).known).toEqual(['amb_rain']);
  });
  it('drip asked to loop has a loop version (pool_lady breath)', () => {
    const d = bank.get('drip')!;
    expect(d.loop).toBe(false);
    expect(bank.get(d.loopAs!)!.loop).toBe(true);
  });
  it('an override replaces built entries as they are: a mix is not layered, a compose entry is not re-assembled', () => {
    const pd = bank.get('power_down')!, bh = bank.get('bell_hunt')!;
    expect(pd.mix).not.toBeNull();
    expect(bh.compose).not.toBeNull();
    expect(buildRecipe(pd, false)).toEqual({ fromFiles: false, compose: false, mix: true });
    expect(buildRecipe(pd, true)).toEqual({ fromFiles: true, compose: false, mix: false });
    expect(buildRecipe(bh, false)).toEqual({ fromFiles: true, compose: true, mix: false });
    expect(buildRecipe(bh, true)).toEqual({ fromFiles: true, compose: false, mix: false });
    expect(buildRecipe(door, true)).toEqual({ fromFiles: true, compose: false, mix: false });
  });
  it('an override whose every file failed falls back to the built-in sound; one good file keeps the override', () => {
    const knock = bank.get('knock')!;
    const r = resolveVariants(knock, { overrides: { knock: ['bad.ogg', 'good.ogg'] } }, 'B/', 'O/');
    expect(settleOverride(knock, r, () => false, 'B/', 'O/')).toMatchObject({ overridden: false, urls: knock.variants.map((v) => 'B/' + v.file) });
    expect(settleOverride(knock, r, (u) => u === 'O/good.ogg', 'B/', 'O/')).toBe(r);
    const plain = resolveVariants(knock, null, 'B/', 'O/');
    expect(settleOverride(knock, plain, () => false, 'B/', 'O/')).toBe(plain); // built-in files failing is not an override matter
    const pd = bank.get('power_down')!;
    const back = settleOverride(pd, resolveVariants(pd, { overrides: { power_down: true } }, 'B/', 'O/'), () => false, 'B/', 'O/');
    expect(back.overridden).toBe(false);
    expect(buildRecipe(pd, back.overridden).mix).toBe(true); // a failed override of a mix goes back to layering
  });
  it('counts known ids and reports unknown ones (typos must be visible)', () => {
    const o = overrideIds({ overrides: { door_open: true, slap: 'x.ogg', dor_opne: true, _doc: true } }, bank);
    expect(o.known).toEqual(['door_open', 'slap']);
    expect(o.unknown).toEqual(['dor_opne']);
    expect(overrideIds(null, bank)).toEqual({ known: [], unknown: [] });
  });
});

describe('variant and rate choice', () => {
  it('never repeats the previous variant, covers the others uniformly', () => {
    const rng = new Rng(7);
    const r = () => rng.next();
    for (const n of [2, 3, 6]) {
      const hist = new Array(n).fill(0);
      let last = 0, repeats = 0;
      const N = 30000;
      for (let i = 0; i < N; i++) { const k = pickVariant(n, last, r); if (k === last) repeats++; hist[k]++; last = k; }
      expect(repeats).toBe(0);
      for (const h of hist) expect(Math.abs(h / N - 1 / n)).toBeLessThan(0.02);
    }
    expect(pickVariant(1, 0, r)).toBe(0);
    expect(pickVariant(4, -1, () => 0.999999)).toBe(3);
  });
  it('rate stays in range and spans it', () => {
    const rng = new Rng(3);
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < 20000; i++) { const v = pickRate([0.9, 1.1], () => rng.next()); mn = Math.min(mn, v); mx = Math.max(mx, v); }
    expect(mn).toBeGreaterThanOrEqual(0.9); expect(mx).toBeLessThanOrEqual(1.1);
    expect(mn).toBeLessThan(0.901); expect(mx).toBeGreaterThan(1.099);
    expect(pickRate([1, 1], () => 0.5)).toBe(1);
  });
});

describe('distance, edge fade, occlusion mapping', () => {
  it('distance models match the Web Audio formulas', () => {
    expect(distanceGain('inverse', 0.5, 1, 20, 1)).toBe(1);
    expect(distanceGain('inverse', 2, 1, 20, 1)).toBeCloseTo(0.5, 6);
    expect(distanceGain('inverse', 50, 1, 20, 1)).toBeCloseTo(1 / 20, 6);
    expect(distanceGain('linear', 20, 1, 20, 1)).toBeCloseTo(0, 6);
    expect(distanceGain('exponential', 4, 1, 20, 2)).toBeCloseTo(1 / 16, 6);
  });
  it('edge fade goes 1 → 0 smoothly between fadeFrom·max and max', () => {
    expect(edgeFade(10, 20, 0.75)).toBe(1);
    expect(edgeFade(20, 20, 0.75)).toBe(0);
    let prev = 1;
    for (let d = 15; d <= 20; d += 0.25) { const g = edgeFade(d, 20, 0.75); expect(g).toBeLessThanOrEqual(prev + 1e-12); prev = g; }
  });
  it('occluders → cutoff table and −6 dB each, capped', () => {
    const oc = (bankJson as unknown as { engine: { occlusion: { cutoffHz: number[]; dbPerOccluder: number; maxOccluders: number } } }).engine.occlusion;
    const t0 = occlusionTarget(0, oc.cutoffHz, oc.dbPerOccluder, oc.maxOccluders);
    const t2 = occlusionTarget(2, oc.cutoffHz, oc.dbPerOccluder, oc.maxOccluders);
    const t9 = occlusionTarget(9, oc.cutoffHz, oc.dbPerOccluder, oc.maxOccluders);
    expect(t0).toEqual({ cutoff: 18000, gain: 1 });
    expect(20 * Math.log10(t2.gain)).toBeCloseTo(-12, 6);
    expect(t2.cutoff).toBeLessThan(2000);
    expect(t9.cutoff).toBe(900);
    expect(20 * Math.log10(t9.gain)).toBeCloseTo(oc.dbPerOccluder * oc.maxOccluders, 6);
  });
});
