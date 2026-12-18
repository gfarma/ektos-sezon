import { beforeEach, describe, expect, it } from 'vitest';
import {
  addRoundResult, aiMemoryHost, buyUnlock, defaultBindings, defaultSettings, equipOutfit, loadProfile, loadProgress,
  loadSettings, needsCalibration, needsProfile, NAME_MAX, QUALITY_SETTINGS, RANGES, sanitizeName, saveProfile, saveProgress,
  saveSettings, setStorage, toggleGear, STORE_VERSION, type StorageLike,
} from './store';
import {
  GEAR, GEAR_SLOTS, OUTFITS, TOTAL_NOTES, gearEffects, isAvailable, isOwned, MONSTER_LIST, FLOORS, effectTargets, UNLOCKS,
} from './unlocks';
import net from '../net/net.json';
import floorsJson from '../config/floors.json';
import defaults from './defaults.json';
import tuning from '../config/tuning.json';

let mem: Map<string, string>;
function fresh(): StorageLike {
  mem = new Map();
  return { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); }, removeItem: (k) => { mem.delete(k); } };
}

beforeEach(() => setStorage(fresh()));

describe('settings', () => {
  it('defaults when nothing stored, and first-launch flags', () => {
    const s = loadSettings();
    expect(s).toEqual(defaultSettings());
    expect(needsCalibration()).toBe(true);
    expect(needsProfile()).toBe(true);
  });

  it('round-trips through storage with the version', () => {
    const s = loadSettings();
    s.sensitivity = 1.7; s.invertY = true; s.volumes.music = 0.25; s.quality = 'low'; s.bindings.use = ['KeyR'];
    saveSettings(s);
    const raw = JSON.parse(mem.get(defaults.keys.settings)!);
    expect(raw.v).toBe(STORE_VERSION);
    const back = loadSettings();
    expect(back.sensitivity).toBe(1.7);
    expect(back.invertY).toBe(true);
    expect(back.volumes.music).toBe(0.25);
    expect(back.quality).toBe('low');
    expect(back.bindings.use).toEqual(['KeyR']);
  });

  it('survives corrupt JSON, wrong types, out-of-range values and missing fields', () => {
    mem.set(defaults.keys.settings, '{not json');
    expect(loadSettings()).toEqual(defaultSettings());
    mem.set(defaults.keys.settings, JSON.stringify({ sensitivity: 'fast', fov: 500, volumes: { master: -3, sfx: 'x' }, quality: 'ultra', bindings: { use: [], run: [42, 'Bad Key!'] } }));
    const s = loadSettings();
    expect(s.sensitivity).toBe(defaultSettings().sensitivity);
    expect(s.fov).toBe(RANGES.fov[1]);
    expect(s.volumes.master).toBe(0);
    expect(s.volumes.sfx).toBe(defaultSettings().volumes.sfx);
    expect(s.quality).toBe('auto');
    expect(s.bindings.use).toEqual(defaultBindings().use);
    expect(s.bindings.run).toEqual(defaultBindings().run);
    expect(Object.keys(s.bindings).sort()).toEqual(Object.keys(defaultBindings()).sort());
  });

  it('pre-versioned record (no v) is migrated, unknown fields preserved', () => {
    mem.set(defaults.keys.settings, JSON.stringify({ brightness: 1.4, futureThing: { a: 1 } }));
    const s = loadSettings() as unknown as Record<string, unknown>;
    expect(s.v).toBe(STORE_VERSION);
    expect(s.brightness).toBe(1.4);
    expect(s.futureThing).toEqual({ a: 1 });
  });

  it('the menu action cannot be rebound', () => {
    const s = loadSettings();
    s.bindings.menu = ['KeyM'];
    saveSettings(s);
    expect(loadSettings().bindings.menu).toEqual(defaultBindings().menu);
  });
});

describe('profile and progress', () => {
  it('profile name is cleaned and capped', () => {
    saveProfile({ name: '  Giorgos \u0007  tou   xoriou pou einai poly megalo ', outfit: 'nope', gear: ['nope'] });
    const p = loadProfile();
    expect(NAME_MAX).toBe(net.profile.maxNameChars); // one source: what the network accepts
    expect([...p.name].length).toBeLessThanOrEqual(NAME_MAX);
    expect(p.name.startsWith('Giorgos tou')).toBe(true);
    expect(p.outfit).toBe(OUTFITS.find((o) => o.cost === 0)!.id);
    expect(p.gear).toEqual([]);
    expect(needsProfile()).toBe(false);
  });

  it('pasted names keep every letter; the cap counts characters', () => {
    expect(sanitizeName('  Test   player  ')).toBe('Test player');
    expect([...sanitizeName('x'.repeat(40))].length).toBe(NAME_MAX);
    expect([...sanitizeName('\u{1F600}'.repeat(40))].length).toBe(NAME_MAX); // astral characters count once
  });

  it('quality settings come from quality.json presets plus auto', () => {
    expect(QUALITY_SETTINGS).toEqual(['low', 'medium', 'high', 'auto']);
  });

  it('a note saved during the round (client, at pickup) is reported once by the debrief', () => {
    const p = loadProgress();
    p.notes = [...p.notes, 'note_03'];
    saveProgress(p); // what client/game.ts does on the 'note' event
    saveProgress(loadProgress()); // an unrelated save in between keeps it unseen
    expect(addRoundResult(10, ['note_03']).newNotes).toEqual(['note_03']);
    expect(addRoundResult(10, ['note_03']).newNotes).toEqual([]);
    expect(loadProgress().unseen).toEqual([]);
  });

  it('buying spends points, refuses when short, persists', () => {
    const paid = OUTFITS.find((o) => o.cost > 0)!;
    expect(buyUnlock('outfits', paid.id)).toEqual({ ok: false, reason: 'points' });
    const award = addRoundResult(paid.cost + 10, ['note_01']);
    expect(award).toEqual({ before: 0, after: paid.cost + 10, earned: paid.cost + 10, newNotes: ['note_01'] });
    const r = buyUnlock('outfits', paid.id);
    expect(r.ok).toBe(true);
    expect(loadProgress().points).toBe(10);
    expect(buyUnlock('outfits', paid.id)).toEqual({ ok: false, reason: 'owned' });
    expect(equipOutfit(paid.id).ok).toBe(true);
    expect(loadProfile().outfit).toBe(paid.id);
    expect(addRoundResult(0, ['note_01']).newNotes).toEqual([]);
    expect(loadProgress().rounds).toBe(2);
  });

  it('monster and floor costs come from their single sources', () => {
    const mannequins = MONSTER_LIST.find((m) => m.id === 'mannequins')!;
    expect(mannequins.cost).toBeGreaterThan(0);
    expect(isOwned(loadProgress(), 'monsters', 'clerk')).toBe(true);
    expect(isOwned(loadProgress(), 'monsters', 'mannequins')).toBe(false);
    expect(isOwned(loadProgress(), 'floors', 'lobby')).toBe(true);
    expect(isOwned(loadProgress(), 'floors', 'rooms')).toBe(false);
  });

  it('the finale needs every note', () => {
    const p = loadProgress();
    expect(isOwned(p, 'floors', 'finale')).toBe(false);
    // not in this build yet (floors.json available:false) and it needs every note
    expect(buyUnlock('floors', 'finale')).toEqual({ ok: false, reason: 'unavailable' });
    p.notes = Array.from({ length: TOTAL_NOTES }, (_, i) => `note_${String(i + 1).padStart(2, '0')}`);
    saveProgress(p);
    expect(isOwned(loadProgress(), 'floors', 'finale')).toBe(true);
  });

  it('only what this build plays can be bought (floors.json available, monsters and gear availability)', () => {
    const p = loadProgress();
    p.points = 1e6; saveProgress(p);
    for (const [id, f] of Object.entries(floorsJson.floors)) expect(isAvailable('floors', id), id).toBe((f as { available?: boolean }).available === true);
    expect(isAvailable('monsters', 'clerk')).toBe(true);
    for (const m of UNLOCKS.availability.monstersComingSoon) {
      expect(isAvailable('monsters', m)).toBe(false);
      expect(buyUnlock('monsters', m)).toEqual({ ok: false, reason: 'unavailable' });
    }
    // every floor: buyable exactly when floors.json makes it available (the level workstream flips them as they land)
    for (const f of FLOORS) {
      if (f.cost === 0 || f.requiresAllNotes) continue;
      const r = buyUnlock('floors', f.id);
      if (isAvailable('floors', f.id)) expect(r.ok, f.id).toBe(true);
      else expect(r, f.id).toEqual({ ok: false, reason: 'unavailable' });
    }
    for (const g of GEAR) {
      const applied = Object.keys(g.effects).every((e) => UNLOCKS.availability.effectsApplied.includes(e));
      expect(isAvailable('gear', g.id), g.id).toBe(applied);
      if (!applied) expect(buyUnlock('gear', g.id)).toEqual({ ok: false, reason: 'unavailable' });
    }
    expect(isAvailable('outfits', OUTFITS[0].id)).toBe(true);
  });

  it('gear slots are enforced and gear must be owned', () => {
    // pretend the Sim applies every effect (the list in unlocks.json grows as it does)
    const applied = UNLOCKS.availability.effectsApplied;
    const saved = [...applied];
    applied.splice(0, applied.length, ...Object.keys(UNLOCKS.effectTargets));
    try {
    const p = loadProgress();
    p.points = 1e6; saveProgress(p);
    for (const g of GEAR) expect(buyUnlock('gear', g.id).ok).toBe(true);
    saveProfile({ name: 'A', outfit: OUTFITS[0].id, gear: [] });
    for (let i = 0; i < GEAR_SLOTS; i++) expect(toggleGear(GEAR[i].id).ok).toBe(true);
    expect(toggleGear(GEAR[GEAR_SLOTS].id)).toEqual({ ok: false, reason: 'slots' });
    expect(toggleGear(GEAR[0].id).ok).toBe(true); // unequip
    expect(loadProfile().gear).toEqual(GEAR.slice(1, GEAR_SLOTS).map((g) => g.id));
    // progress wiped -> equipped gear no longer owned -> dropped on load
    saveProgress({ ...loadProgress(), unlocked: { floors: [], monsters: [], outfits: [], gear: [] } });
    expect(loadProfile().gear).toEqual([]);
    } finally {
      applied.splice(0, applied.length, ...saved);
    }
  });
});

describe('gear effects', () => {
  it('multiply, and every effect targets real tuning numbers', () => {
    const fx = gearEffects(['big_battery', 'strong_flashlight']);
    expect(fx.flashBatteryMult).toBeCloseTo(1.5 * 0.85, 6);
    for (const g of GEAR) {
      for (const k of Object.keys(g.effects)) {
        const targets = effectTargets(k);
        expect(targets.length, k).toBeGreaterThan(0);
        for (const path of targets) {
          const v = path.split('.').reduce<unknown>((o, key) => (o as Record<string, unknown>)?.[key], tuning);
          // a number, or a list of numbers (revive.hitsPerDown: hits per down, scaled element by element)
          const ok = typeof v === 'number' || (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number'));
          expect(ok, path).toBe(true);
        }
      }
    }
    expect(Object.keys(UNLOCKS.effectTargets).length).toBeGreaterThan(0);
  });

  it('floors cover every FloorId once', () => {
    expect(FLOORS.map((f) => f.id).sort()).toEqual(['basement', 'finale', 'lobby', 'penthouse', 'pool', 'rooms']);
  });
});

describe('AI memory host', () => {
  it('round-trips and sanitises', () => {
    const host = aiMemoryHost();
    expect(host.loadAIMemory()).toEqual({ hideKindUse: {}, zoneUse: {}, rounds: 0 });
    host.saveAIMemory({ hideKindUse: { wardrobe: 3 }, zoneUse: { corridor: 2 }, rounds: 4 });
    expect(mem.has(defaults.keys.aiMemory)).toBe(true);
    expect(aiMemoryHost().loadAIMemory()).toEqual({ hideKindUse: { wardrobe: 3 }, zoneUse: { corridor: 2 }, rounds: 4 });
    mem.set(defaults.keys.aiMemory, JSON.stringify({ hideKindUse: { a: -1, b: 'x', c: 2 }, rounds: 'many' }));
    expect(host.loadAIMemory()).toEqual({ hideKindUse: { c: 2 }, zoneUse: {}, rounds: 0 });
  });
});
