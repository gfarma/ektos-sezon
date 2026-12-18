// Sound bank logic (pure, no Web Audio): parse/validate src/config/audio.json, resolve the override seam,
// choose variants and playback rates. Unit-tested in bank.test.ts.

export type BusId = 'sfx' | 'ui' | 'amb' | 'music';
export const BUS_IDS: readonly BusId[] = ['sfx', 'ui', 'amb', 'music'];
export type DistanceModelId = 'inverse' | 'linear' | 'exponential';
const MODELS: readonly DistanceModelId[] = ['inverse', 'linear', 'exponential'];

export interface FilterSpec { type: 'lowpass' | 'highpass'; hz: number; q?: number }

/** One playable variant: a file (or a slice of it) with optional per-file gain (dB) and filters baked at load. */
export interface VariantSpec { file: string; offset?: number; duration?: number; gain?: number; filters?: FilterSpec[]; fadeInS?: number; fadeOutS?: number; silenceDb?: number }

/** Build N new variants at load by summing random hits of the entry (e.g. a knock = 2..4 single wood hits). */
export interface ComposeSpec { variants: number; count: [number, number]; gapS: [number, number]; gainJitterDb: number }

/** Build N variants at load by layering other ids' processed buffers (e.g. power_down = a recorded breaker clunk + a
 *  synthesized hum winding down). Layers must be plain entries (not mix entries themselves). */
export interface MixSpec { variants: number; layers: Array<{ id: string; atS?: number; gainDb?: number }> }

export interface SoundEntryRaw {
  files?: Array<string | VariantSpec>;
  synth?: string;
  synthVariants?: number;
  volume?: number;
  bus?: BusId;
  ref?: number;
  max?: number;
  rolloff?: number;
  rate?: [number, number];
  model?: DistanceModelId;
  priority?: number;
  loop?: boolean;
  /** id played instead when this one-shot is asked to loop (e.g. drip -> drip_loop); the target must loop */
  loopAs?: string;
  /** ambience bed (rain, sea, wind, hiss) built by Ambience; only an override file replaces it (no files, no synth) */
  bed?: string;
  noDuck?: boolean;
  normalize?: boolean;
  compose?: ComposeSpec;
  mix?: MixSpec;
  note?: string;
}

export interface SoundEntry {
  id: string;
  variants: VariantSpec[];
  synth: string | null;
  synthVariants: number;
  volume: number;
  bus: BusId;
  ref: number;
  max: number;
  rolloff: number;
  rate: [number, number];
  model: DistanceModelId;
  priority: number;
  loop: boolean;
  loopAs: string | null;
  bed: string | null;
  noDuck: boolean;
  normalize: boolean;
  compose: ComposeSpec | null;
  mix: MixSpec | null;
}

export type SoundDefaults = Required<Pick<SoundEntryRaw, 'volume' | 'bus' | 'ref' | 'max' | 'rolloff' | 'rate' | 'model' | 'priority'>>;

export interface BankJson {
  defaults: SoundDefaults;
  sounds: Record<string, SoundEntryRaw>;
  synths?: Record<string, Record<string, unknown>>;
  assets?: Record<string, { src: string; path: string | null }>;
  sources?: Record<string, { page: string; url: string; author: string; license: string; title: string }>;
  required?: string[];
}

/** Override manifest (public/assets/audio/override/manifest.json). Static hosting cannot list a directory, so the
 *  manifest names the ids. Value: true → `<id>.ogg`; a string → one file; an array → several variants. */
export interface OverrideManifest { overrides?: Record<string, true | string | string[]> }

export function normalizeVariant(v: string | VariantSpec): VariantSpec {
  return typeof v === 'string' ? { file: v } : { ...v };
}

export function resolveEntry(id: string, raw: SoundEntryRaw, d: SoundDefaults): SoundEntry {
  return {
    id,
    variants: (raw.files ?? []).map(normalizeVariant),
    synth: raw.synth ?? null,
    synthVariants: raw.synthVariants ?? 1,
    volume: raw.volume ?? d.volume,
    bus: raw.bus ?? d.bus,
    ref: raw.ref ?? d.ref,
    max: raw.max ?? d.max,
    rolloff: raw.rolloff ?? d.rolloff,
    rate: raw.rate ?? d.rate,
    model: raw.model ?? d.model,
    priority: raw.priority ?? d.priority,
    loop: raw.loop ?? false,
    loopAs: raw.loopAs ?? null,
    bed: raw.bed ?? null,
    noDuck: raw.noDuck ?? false,
    normalize: raw.normalize ?? true,
    compose: raw.compose ?? null,
    mix: raw.mix ?? null,
  };
}

export function parseBank(json: BankJson): Map<string, SoundEntry> {
  const out = new Map<string, SoundEntry>();
  for (const id of Object.keys(json.sounds).sort()) {
    if (id.startsWith('_')) continue;
    out.set(id, resolveEntry(id, json.sounds[id], json.defaults));
  }
  return out;
}

/** Every problem in the bank as a readable line. Empty = valid. `files` (optional) = set of files on disk. */
export function validateBank(json: BankJson, files?: Set<string>): string[] {
  const errs: string[] = [];
  const d = json.defaults;
  if (!d) return ['missing defaults'];
  const synths = json.synths ?? {};
  for (const [id, raw] of Object.entries(json.sounds)) {
    if (id.startsWith('_')) continue;
    if (!/^[a-z0-9_]+$/.test(id)) errs.push(`${id}: id must be [a-z0-9_]`);
    const e = resolveEntry(id, raw, d);
    if (e.variants.length === 0 && !e.synth && !e.bed && !e.mix) errs.push(`${id}: no files and no synth`);
    if (e.mix) {
      const m = e.mix;
      if (e.variants.length > 0 || e.synth || e.bed) errs.push(`${id}: a mix entry is built from its layers only (no files, synth or bed)`);
      if (!(m.variants >= 1) || !Array.isArray(m.layers) || m.layers.length === 0) errs.push(`${id}: mix needs variants >= 1 and at least one layer`);
      for (const l of m.layers ?? []) {
        const t = json.sounds[l.id];
        if (!t) errs.push(`${id}: mix layer '${l.id}' is not in the bank`);
        else if (t.mix) errs.push(`${id}: mix layer '${l.id}' is itself a mix`);
        else if (t.loop) errs.push(`${id}: mix layer '${l.id}' loops`);
        if ((l.atS ?? 0) < 0) errs.push(`${id}: mix layer '${l.id}' atS < 0`);
      }
    }
    if (e.bed !== null) {
      if (e.variants.length > 0 || e.synth) errs.push(`${id}: a bed is built by Ambience; only an override replaces it (no files, no synth)`);
      if (!e.loop) errs.push(`${id}: a bed must loop`);
    }
    if (e.loopAs !== null) {
      const target = json.sounds[e.loopAs];
      if (e.loop) errs.push(`${id}: loopAs on an entry that already loops`);
      if (!target) errs.push(`${id}: loopAs '${e.loopAs}' is not in the bank`);
      else if (!target.loop) errs.push(`${id}: loopAs '${e.loopAs}' does not loop`);
    }
    if (e.synth && !(e.synth in synths)) errs.push(`${id}: synth '${e.synth}' not in synths`);
    if (!BUS_IDS.includes(e.bus)) errs.push(`${id}: bad bus '${e.bus}'`);
    if (!MODELS.includes(e.model)) errs.push(`${id}: bad distance model '${e.model}'`);
    if (!(e.volume > 0 && e.volume <= 4)) errs.push(`${id}: volume ${e.volume} outside (0, 4]`);
    if (!(e.ref > 0 && e.max > e.ref)) errs.push(`${id}: need 0 < ref (${e.ref}) < max (${e.max})`);
    if (!(e.rolloff >= 0)) errs.push(`${id}: rolloff ${e.rolloff} < 0`);
    if (!Array.isArray(e.rate) || e.rate.length !== 2 || !(e.rate[0] > 0 && e.rate[0] <= e.rate[1] && e.rate[1] <= 4)) errs.push(`${id}: bad rate ${JSON.stringify(e.rate)}`);
    if (!(e.priority >= 0 && e.priority <= 10)) errs.push(`${id}: priority ${e.priority} outside [0, 10]`);
    if (!(e.synthVariants >= 1)) errs.push(`${id}: synthVariants < 1`);
    if (e.compose) {
      const c = e.compose;
      if (!(c.variants >= 1 && c.count[0] >= 1 && c.count[0] <= c.count[1] && c.gapS[0] > 0 && c.gapS[0] <= c.gapS[1])) errs.push(`${id}: bad compose ${JSON.stringify(c)}`);
    }
    for (const v of e.variants) {
      if (!/^[a-z0-9_]+\.(ogg|wav|mp3|flac)$/.test(v.file)) errs.push(`${id}: bad file name '${v.file}'`);
      if (files && !files.has(v.file)) errs.push(`${id}: file '${v.file}' not on disk`);
      if (json.assets && !(v.file in json.assets)) errs.push(`${id}: file '${v.file}' has no provenance in assets`);
      if (v.offset !== undefined && !(v.offset >= 0)) errs.push(`${id}: ${v.file} offset < 0`);
      if (v.duration !== undefined && !(v.duration > 0)) errs.push(`${id}: ${v.file} duration <= 0`);
      if ((v.fadeInS ?? 0) < 0 || (v.fadeOutS ?? 0) < 0) errs.push(`${id}: ${v.file} negative fade`);
      if (v.silenceDb !== undefined && !(v.silenceDb < 0 && v.silenceDb > -80)) errs.push(`${id}: ${v.file} silenceDb outside (-80, 0)`);
      for (const f of v.filters ?? []) if (!(f.type === 'lowpass' || f.type === 'highpass') || !(f.hz > 10 && f.hz < 22000)) errs.push(`${id}: ${v.file} bad filter ${JSON.stringify(f)}`);
    }
  }
  for (const req of json.required ?? []) if (!(req in json.sounds)) errs.push(`required id '${req}' missing`);
  if (json.assets && json.sources) {
    for (const [file, a] of Object.entries(json.assets)) if (!(a.src in json.sources)) errs.push(`asset ${file}: unknown source '${a.src}'`);
    for (const [sid, s] of Object.entries(json.sources)) if (!/CC0/.test(s.license)) errs.push(`source ${sid}: licence '${s.license}' is not CC0`);
  }
  return errs;
}

export interface ResolvedVariants { variants: VariantSpec[]; overridden: boolean; urls: string[] }

/** The seam: an id named in the override manifest plays the override file(s) whole (no slice, no filter). */
export function resolveVariants(entry: SoundEntry, manifest: OverrideManifest | null, baseDir: string, overrideDir: string): ResolvedVariants {
  const o = manifest?.overrides?.[entry.id];
  if (o !== undefined && o !== null) {
    const list = o === true ? [`${entry.id}.ogg`] : typeof o === 'string' ? [o] : o;
    if (list.length > 0) {
      const variants = list.map((file) => ({ file }));
      return { variants, overridden: true, urls: list.map((f) => overrideDir + f) };
    }
  }
  return { variants: entry.variants, overridden: false, urls: entry.variants.map((v) => baseDir + v.file) };
}

/** After decoding: an override whose every file failed falls back to the entry's built-in variants (a typo in the
 *  manifest or a broken file must not silence a sound; the failure stays visible in stats().failedFiles and a warning). */
export function settleOverride(entry: SoundEntry, r: ResolvedVariants, decodedOk: (url: string) => boolean, baseDir: string, overrideDir: string): ResolvedVariants {
  if (!r.overridden || r.urls.some(decodedOk)) return r;
  return resolveVariants(entry, null, baseDir, overrideDir);
}

/** How the engine builds an entry at load. An override replaces the entry as it is: its files play whole (no compose
 *  into multi-hit variants, no mix of layers); without an override, a mix entry is layered from other ids and a compose
 *  entry assembles hits from its files. */
export function buildRecipe(entry: SoundEntry, overridden: boolean): { fromFiles: boolean; compose: boolean; mix: boolean } {
  const mix = entry.mix !== null && !overridden;
  return { fromFiles: !mix, compose: entry.compose !== null && !overridden, mix };
}

/** Ids of the manifest that exist in the bank (sorted), and unknown ids (a typo in the manifest must be visible). */
export function overrideIds(manifest: OverrideManifest | null, bank: Map<string, SoundEntry>): { known: string[]; unknown: string[] } {
  const ids = Object.keys(manifest?.overrides ?? {}).filter((k) => !k.startsWith('_')).sort();
  return { known: ids.filter((i) => bank.has(i)), unknown: ids.filter((i) => !bank.has(i)) };
}

/** Random variant index that avoids repeating the previous one when there is more than one. */
export function pickVariant(n: number, last: number, random: () => number): number {
  if (n <= 1) return 0;
  if (last < 0 || last >= n) return Math.min(n - 1, Math.floor(random() * n));
  const i = Math.min(n - 2, Math.floor(random() * (n - 1)));
  return i >= last ? i + 1 : i;
}

/** Uniform playback rate inside [min, max]. */
export function pickRate(range: [number, number], random: () => number): number {
  return range[0] + (range[1] - range[0]) * random();
}

/** Gain of a Web Audio PannerNode distance model at distance d (spec formulas, clamped like the browser). */
export function distanceGain(model: DistanceModelId, d: number, ref: number, max: number, rolloff: number): number {
  const dd = Math.min(Math.max(d, ref), max);
  if (model === 'linear') return 1 - Math.min(rolloff, 1) * (dd - ref) / (max - ref);
  if (model === 'exponential') return Math.pow(dd / ref, -rolloff);
  return ref / (ref + rolloff * (dd - ref));
}

/** Extra fade to silence between fadeFrom·max and max, so culling at max distance is inaudible for every model. */
export function edgeFade(d: number, max: number, fadeFrom: number): number {
  const a = max * fadeFrom;
  if (d <= a) return 1;
  if (d >= max) return 0;
  const t = (d - a) / (max - a);
  return 1 - t * t * (3 - 2 * t);
}

/** Occluder count → lowpass cutoff (table, last entry repeats) and linear gain (dB per occluder). */
export function occlusionTarget(n: number, cutoffHz: number[], dbPerOccluder: number, maxOccluders: number): { cutoff: number; gain: number } {
  const k = Math.max(0, Math.min(maxOccluders, Math.round(n)));
  const cutoff = cutoffHz[Math.min(k, cutoffHz.length - 1)];
  return { cutoff, gain: Math.pow(10, (dbPerOccluder * k) / 20) };
}
