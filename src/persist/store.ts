// localStorage persistence: settings, profile, progress, the host's AI memory. Every record carries a version `v`;
// loading runs migrations up to the current version and then sanitises field by field against the defaults, so a
// missing, renamed, corrupt or out-of-range field falls back to its default instead of breaking the game.
// Unknown top-level fields are preserved (data written by a newer build survives a round trip through an older one).
import defaultsJson from './defaults.json';
import clientJson from '../config/client.json';
import netJson from '../net/net.json';
import { CONTROLS, QUALITY, type QualityId } from '../core/config';
import type { AIMemory, SimHost } from '../sim/types';
import {
  GEAR_SLOTS, UNLOCK_KINDS, defaultOutfitId, findEntry, isAvailable, isOwned, type UnlockKind,
} from './unlocks';

export type VolumeBus = 'master' | 'sfx' | 'amb' | 'music' | 'ui';
export const VOLUME_BUSES: readonly VolumeBus[] = ['master', 'sfx', 'amb', 'music', 'ui'];
export type Bindings = Record<string, string[]>;
export type QualitySetting = 'auto' | QualityId;
/** quality.json presets (entries with a labelKey), then 'auto' */
export const QUALITY_IDS: readonly QualityId[] = Object.entries(QUALITY)
  .filter(([k, v]) => !k.startsWith('_') && typeof (v as { labelKey?: unknown }).labelKey === 'string')
  .map(([k]) => k as QualityId);
export const QUALITY_SETTINGS: readonly QualitySetting[] = [...QUALITY_IDS, 'auto'];

export interface TurnSettings { url: string; user: string; pass: string }

export interface Settings {
  v: number;
  /** multiplier on client.json look.radPerPixel */
  sensitivity: number;
  invertY: boolean;
  /** vertical field of view, degrees */
  fov: number;
  volumes: Record<VolumeBus, number>;
  quality: QualitySetting;
  /** display gamma g (render GradeEffect: out = in^(1/g) on sRGB-encoded display values); 1 = neutral */
  brightness: number;
  showFps: boolean;
  /** action id (controls.json) -> up to 2 codes (KeyboardEvent.code or Mouse0..Mouse4) */
  bindings: Bindings;
  turn: TurnSettings;
  /** brightness calibration screen has been confirmed once */
  calibrated: boolean;
}

export interface StoredProfile { v: number; name: string; outfit: string; gear: string[] }

export interface Progress {
  v: number;
  points: number;
  /** bought ids per kind (free items are owned without being listed) */
  unlocked: Record<UnlockKind, string[]>;
  /** story note ids found */
  notes: string[];
  /** notes added since the last debrief (saved at pickup by the client; addRoundResult reports and clears them) */
  unseen: string[];
  rounds: number;
  /** first-round help already shown on this profile: 'card' (the control card), 'hint.<id>' (contextual hints) */
  seen: string[];
}

export const DEFAULTS = defaultsJson;
export const STORE_VERSION: number = defaultsJson.version;
const KEYS = defaultsJson.keys;
type Range = [number, number, number];
export const RANGES = defaultsJson.ranges as unknown as { sensitivity: Range; fov: Range; volume: Range; brightness: Range };
/** player name length: the limit the network accepts (net.json profile.maxNameChars), one source */
export const NAME_MAX: number = netJson.profile.maxNameChars;
/** Actions that cannot be rebound (Esc is owned by the browser for pointer lock). */
export const FIXED_ACTIONS: readonly string[] = defaultsJson.bindings.fixedActions;
export const MAX_KEYS_PER_ACTION: number = defaultsJson.bindings.maxKeysPerAction;

// ───────────────────────────── storage backend ─────────────────────────────

export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

function memoryStorage(): StorageLike {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}

function detectStorage(): StorageLike {
  try {
    const ls = (globalThis as { localStorage?: StorageLike }).localStorage;
    if (!ls) return memoryStorage();
    const probe = '__es_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    return ls;
  } catch {
    return memoryStorage();
  }
}

let storage: StorageLike = detectStorage();

/** Tests: inject a storage (null = fresh in-memory). */
export function setStorage(s: StorageLike | null): void { storage = s ?? memoryStorage(); }

function readRaw(key: string): Record<string, unknown> | null {
  let text: string | null;
  try { text = storage.getItem(key); } catch { return null; }
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: unknown): boolean {
  try { storage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

// ───────────────────────────── migrations ─────────────────────────────

type Migration = (o: Record<string, unknown>) => void;
/** MIGRATIONS[record][n] upgrades a record from version n to n + 1. Version 0 = written before versioning. */
const MIGRATIONS: Record<'settings' | 'profile' | 'progress', Record<number, Migration>> = {
  settings: { 0: () => { /* pre-versioned data: field-wise sanitising is enough */ } },
  profile: { 0: () => {} },
  progress: { 0: () => {} },
};

function migrate(kind: keyof typeof MIGRATIONS, o: Record<string, unknown>): Record<string, unknown> {
  let v = typeof o.v === 'number' && Number.isFinite(o.v) ? Math.floor(o.v) : 0;
  while (v < STORE_VERSION) { MIGRATIONS[kind][v]?.(o); v++; }
  o.v = Math.max(v, STORE_VERSION);
  return o;
}

// ───────────────────────────── sanitisers ─────────────────────────────

function num(v: unknown, def: number, range?: readonly number[]): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return def;
  return range ? Math.min(range[1], Math.max(range[0], v)) : v;
}
function bool(v: unknown, def: boolean): boolean { return typeof v === 'boolean' ? v : def; }
function str(v: unknown, def: string, max = 512): string { return typeof v === 'string' ? v.slice(0, max) : def; }
function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 64))];
}
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const CODE_RE = /^(Mouse[0-4]|[A-Za-z][A-Za-z0-9]{0,23})$/;

export function defaultBindings(): Bindings {
  const out: Bindings = {};
  for (const [action, b] of Object.entries(CONTROLS.bindings)) out[action] = [...(b as { keys: string[] }).keys].slice(0, MAX_KEYS_PER_ACTION);
  return out;
}

function sanitizeBindings(v: unknown): Bindings {
  const raw = obj(v);
  const def = defaultBindings();
  const out: Bindings = {};
  for (const action of Object.keys(def)) {
    const keys = strList(raw[action]).filter((k) => CODE_RE.test(k)).slice(0, MAX_KEYS_PER_ACTION);
    out[action] = FIXED_ACTIONS.includes(action) || keys.length === 0 ? def[action] : keys;
  }
  return out;
}

// ───────────────────────────── settings ─────────────────────────────

export function defaultSettings(): Settings {
  const d = defaultsJson.settings;
  return {
    v: STORE_VERSION,
    sensitivity: d.sensitivity,
    invertY: d.invertY,
    fov: clientJson.camera.fov,
    volumes: { ...d.volumes },
    quality: d.quality as QualitySetting,
    brightness: d.brightness,
    showFps: d.showFps,
    bindings: defaultBindings(),
    turn: { ...d.turn },
    calibrated: d.calibrated,
  };
}

export function sanitizeSettings(raw: Record<string, unknown> | null): Settings {
  const def = defaultSettings();
  if (!raw) return def;
  const o = migrate('settings', { ...raw });
  const vol = obj(o.volumes);
  const volumes = { ...def.volumes };
  for (const b of VOLUME_BUSES) volumes[b] = num(vol[b], def.volumes[b], RANGES.volume);
  const t = obj(o.turn);
  const quality = QUALITY_SETTINGS.includes(o.quality as QualitySetting) ? (o.quality as QualitySetting) : def.quality;
  return {
    ...o,
    v: o.v as number,
    sensitivity: num(o.sensitivity, def.sensitivity, RANGES.sensitivity),
    invertY: bool(o.invertY, def.invertY),
    fov: num(o.fov, def.fov, RANGES.fov),
    volumes,
    quality,
    brightness: num(o.brightness, def.brightness, RANGES.brightness),
    showFps: bool(o.showFps, def.showFps),
    bindings: sanitizeBindings(o.bindings),
    turn: { url: str(t.url, '').trim(), user: str(t.user, ''), pass: str(t.pass, '') },
    calibrated: bool(o.calibrated, def.calibrated),
  };
}

export function loadSettings(): Settings { return sanitizeSettings(readRaw(KEYS.settings)); }
export function saveSettings(s: Settings): boolean {
  const clean = sanitizeSettings(s as unknown as Record<string, unknown>);
  const ok = writeRaw(KEYS.settings, clean);
  emit('settings', clean);
  return ok;
}

/** RTCIceServer list from the optional TURN settings (empty when no URL). */
export function turnServers(s: Settings): RTCIceServer[] {
  const url = s.turn.url.trim();
  if (!url) return [];
  return [{ urls: url, username: s.turn.user || undefined, credential: s.turn.pass || undefined }];
}

// ───────────────────────────── profile ─────────────────────────────

export function defaultProfile(): StoredProfile {
  return { v: STORE_VERSION, name: '', outfit: defaultOutfitId(), gear: [] };
}

export function sanitizeName(name: string): string {
  // collapse whitespace, strip control characters, cap length in characters (code points, not UTF-16 units)
  const printable = [...name].filter((c) => { const n = c.charCodeAt(0); return n >= 32 && n !== 127; }).join('');
  return [...printable.replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('').trim();
}

export function sanitizeProfile(raw: Record<string, unknown> | null): StoredProfile {
  const def = defaultProfile();
  if (!raw) return def;
  const o = migrate('profile', { ...raw });
  const outfit = str(o.outfit, def.outfit, 64);
  return {
    ...o,
    v: o.v as number,
    name: sanitizeName(str(o.name, '', 256)),
    outfit: findEntry('outfits', outfit) ? outfit : def.outfit,
    gear: strList(o.gear).filter((g) => findEntry('gear', g) !== null).slice(0, GEAR_SLOTS),
  };
}

export function loadProfile(): StoredProfile {
  const p = sanitizeProfile(readRaw(KEYS.profile));
  // Equipped items must still be owned (e.g. progress was reset) and gear must work in this build (isAvailable):
  // a loadout never claims an item that does nothing.
  const prog = loadProgress();
  if (!isOwned(prog, 'outfits', p.outfit)) p.outfit = defaultOutfitId();
  p.gear = p.gear.filter((g) => isOwned(prog, 'gear', g) && isAvailable('gear', g));
  return p;
}
export function saveProfile(p: Pick<StoredProfile, 'name' | 'outfit' | 'gear'> & Partial<StoredProfile>): boolean {
  const clean = sanitizeProfile(p as unknown as Record<string, unknown>);
  const ok = writeRaw(KEYS.profile, clean);
  emit('profile', clean);
  return ok;
}

/** First launch: no name chosen yet. */
export function needsProfile(): boolean { return loadProfile().name === ''; }
/** First launch: brightness never confirmed. */
export function needsCalibration(): boolean { return !loadSettings().calibrated; }

// ───────────────────────────── progress ─────────────────────────────

export function defaultProgress(): Progress {
  return { v: STORE_VERSION, points: defaultsJson.progress.startPoints, unlocked: { floors: [], monsters: [], outfits: [], gear: [] }, notes: [], unseen: [], rounds: 0, seen: [] };
}

export function sanitizeProgress(raw: Record<string, unknown> | null): Progress {
  const def = defaultProgress();
  if (!raw) return def;
  const o = migrate('progress', { ...raw });
  const u = obj(o.unlocked);
  const unlocked = { ...def.unlocked };
  // Unknown ids are kept: an item removed from the catalogue by mistake comes back owned when restored.
  for (const k of UNLOCK_KINDS) unlocked[k] = strList(u[k]);
  const notes = strList(o.notes);
  return {
    ...o,
    v: o.v as number,
    points: Math.floor(num(o.points, def.points, [0, Number.MAX_SAFE_INTEGER])),
    unlocked,
    notes,
    unseen: strList(o.unseen).filter((n) => notes.includes(n)),
    rounds: Math.floor(num(o.rounds, 0, [0, Number.MAX_SAFE_INTEGER])),
    seen: strList(o.seen),
  };
}

export function loadProgress(): Progress { return sanitizeProgress(readRaw(KEYS.progress)); }

function writeProgress(p: Progress, markNewNotes: boolean): boolean {
  const clean = sanitizeProgress(p as unknown as Record<string, unknown>);
  if (markNewNotes) {
    // notes that were not stored before are "unseen" until a debrief reports them (the client saves at pickup)
    const before = new Set(loadProgress().notes);
    const added = clean.notes.filter((n) => !before.has(n));
    if (added.length) clean.unseen = [...new Set([...clean.unseen, ...added])];
  }
  const ok = writeRaw(KEYS.progress, clean);
  emit('progress', clean);
  return ok;
}

/** Save progress. Notes that are new compared with what is stored are remembered as unseen for the next debrief. */
export function saveProgress(p: Progress): boolean { return writeProgress(p, true); }

/** Has this piece of first-round help ('card', 'hint.<id>') been shown on this profile? */
export function helpSeen(id: string): boolean { return loadProgress().seen.includes(id); }

/** Remember that a piece of first-round help was shown. Returns false when it was already marked (nothing written). */
export function markHelpSeen(id: string): boolean {
  const p = loadProgress();
  if (p.seen.includes(id)) return false;
  p.seen = [...p.seen, id];
  writeProgress(p, false);
  return true;
}

export type BuyResult = { ok: true; progress: Progress } | { ok: false; reason: 'unknown' | 'owned' | 'points' | 'requirement' | 'unavailable' };

/** Spend points on an unlock and persist it. */
export function buyUnlock(kind: UnlockKind, id: string): BuyResult {
  const p = loadProgress();
  const e = findEntry(kind, id);
  if (!e) return { ok: false, reason: 'unknown' };
  if (isOwned(p, kind, id)) return { ok: false, reason: 'owned' };
  if (!isAvailable(kind, id)) return { ok: false, reason: 'unavailable' };
  if (e.requiresAllNotes) return { ok: false, reason: 'requirement' };
  if (p.points < e.cost) return { ok: false, reason: 'points' };
  p.points -= e.cost;
  p.unlocked[kind] = [...p.unlocked[kind], id];
  saveProgress(p);
  return { ok: true, progress: p };
}

export interface RoundAward { before: number; after: number; earned: number; newNotes: string[] }

/**
 * Add a round's points and the notes found in it; counts the round. Returns the totals for the debrief.
 * newNotes = notes not stored before this call plus notes saved during the round (unseen), each reported once.
 */
export function addRoundResult(points: number, notes: readonly string[] = []): RoundAward {
  const p = loadProgress();
  const before = p.points;
  const earned = Math.max(0, Math.floor(Number.isFinite(points) ? points : 0));
  p.points = before + earned;
  const known = new Set(p.notes);
  const added = [...new Set(notes)].filter((n) => !known.has(n));
  const newNotes = [...new Set([...p.unseen, ...added])];
  p.notes = [...p.notes, ...added];
  p.unseen = [];
  p.rounds += 1;
  writeProgress(p, false);
  return { before, after: p.points, earned, newNotes };
}

export type EquipResult = { ok: true; profile: StoredProfile } | { ok: false; reason: 'locked' | 'slots' | 'unknown' | 'unavailable' };

export function equipOutfit(id: string): EquipResult {
  if (!findEntry('outfits', id)) return { ok: false, reason: 'unknown' };
  if (!isOwned(loadProgress(), 'outfits', id)) return { ok: false, reason: 'locked' };
  const p = loadProfile();
  p.outfit = id;
  saveProfile(p);
  return { ok: true, profile: p };
}

/** Toggle a gear item in the profile's loadout (limited by unlocks.json gearSlots). */
export function toggleGear(id: string): EquipResult {
  if (!findEntry('gear', id)) return { ok: false, reason: 'unknown' };
  const p = loadProfile();
  if (p.gear.includes(id)) {
    p.gear = p.gear.filter((g) => g !== id);
  } else {
    if (!isOwned(loadProgress(), 'gear', id)) return { ok: false, reason: 'locked' };
    if (!isAvailable('gear', id)) return { ok: false, reason: 'unavailable' };
    if (p.gear.length >= GEAR_SLOTS) return { ok: false, reason: 'slots' };
    p.gear = [...p.gear, id];
  }
  saveProfile(p);
  return { ok: true, profile: p };
}

// ───────────────────────────── AI memory (host) ─────────────────────────────

function counts(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(obj(v))) if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[k] = n;
  return out;
}

export function sanitizeAIMemory(raw: Record<string, unknown> | null): AIMemory {
  const o = raw ?? {};
  return { hideKindUse: counts(o.hideKindUse), zoneUse: counts(o.zoneUse), rounds: Math.floor(num(o.rounds, 0, [0, Number.MAX_SAFE_INTEGER])) };
}

/** localStorage-backed AI memory for the Sim (key es.aimem). */
export function aiMemoryHost(): SimHost {
  return {
    loadAIMemory: () => sanitizeAIMemory(readRaw(KEYS.aiMemory)),
    saveAIMemory: (m: AIMemory) => { writeRaw(KEYS.aiMemory, sanitizeAIMemory(m as unknown as Record<string, unknown>)); },
  };
}

// ───────────────────────────── change notifications ─────────────────────────────

type SavedMap = { settings: Settings; profile: StoredProfile; progress: Progress };
const listeners: { [K in keyof SavedMap]: Set<(v: SavedMap[K]) => void> } = { settings: new Set(), profile: new Set(), progress: new Set() };

/** Called after every save of that record (UI screens save through here; the client applies the new values). */
export function onSaved<K extends keyof SavedMap>(kind: K, fn: (v: SavedMap[K]) => void): () => void {
  listeners[kind].add(fn);
  return () => { listeners[kind].delete(fn); };
}
function emit<K extends keyof SavedMap>(kind: K, v: SavedMap[K]): void {
  for (const fn of [...listeners[kind]]) fn(v);
}

/** Wipe every record (settings screen "reset everything", tests). */
export function resetAll(): void {
  for (const k of Object.values(KEYS)) { try { storage.removeItem(k); } catch { /* ignore */ } }
}
