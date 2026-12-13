// Unlock catalogue: costs, ownership and gear effects. Pure (no DOM, no strings) so the Sim, the client and tests
// can use it. Floor costs come from unlocks.json, monster costs from monsters.json (single source each).
import unlocksJson from '../config/unlocks.json';
import floorsJson from '../config/floors.json';
import { MONSTERS } from '../core/config';
import notesJson from '../config/notes.el.json';
import type { FloorId, MonsterKind } from '../sim/types';

export type UnlockKind = 'floors' | 'monsters' | 'outfits' | 'gear';
export const UNLOCK_KINDS: readonly UnlockKind[] = ['floors', 'monsters', 'outfits', 'gear'];

export interface OutfitColours { skin?: string; jacket: string; pants: string; shoes: string; hair: string; accent: string }
export interface OutfitDef { id: string; nameKey: string; cost: number; colours: OutfitColours; parts: string[] }
export interface GearDef { id: string; nameKey: string; descKey: string; cost: number; effects: Record<string, number> }
export interface FloorUnlockDef { id: FloorId; nameKey: string; descKey: string; cost: number; requiresAllNotes?: boolean }
export interface MonsterUnlockDef { id: MonsterKind; nameKey: string; descKey: string; cost: number }

interface UnlocksConfig {
  gearSlots: number;
  availability: { monstersComingSoon: string[]; effectsApplied: string[] };
  partNames: string[];
  floors: FloorUnlockDef[];
  outfits: OutfitDef[];
  gear: GearDef[];
  effectTargets: Record<string, string[]>;
}

export const UNLOCKS = unlocksJson as unknown as UnlocksConfig;

export const FLOORS: readonly FloorUnlockDef[] = UNLOCKS.floors;
export const OUTFITS: readonly OutfitDef[] = UNLOCKS.outfits;
export const GEAR: readonly GearDef[] = UNLOCKS.gear;
export const GEAR_SLOTS: number = UNLOCKS.gearSlots;

type MonsterJson = { nameKey: string; descKey: string; unlockCost: number };
export const MONSTER_LIST: readonly MonsterUnlockDef[] = Object.keys(MONSTERS)
  .filter((k) => !k.startsWith('_'))
  .map((k) => {
    const m = (MONSTERS as unknown as Record<string, MonsterJson>)[k];
    return { id: k as MonsterKind, nameKey: m.nameKey, descKey: m.descKey, cost: m.unlockCost };
  });

/** Total number of story notes (notes.el.json). */
export const TOTAL_NOTES: number = (notesJson as { notes: unknown[] }).notes.length;

export interface UnlockEntry { kind: UnlockKind; id: string; nameKey: string; descKey?: string; cost: number; requiresAllNotes?: boolean }

export function unlockEntries(kind: UnlockKind): UnlockEntry[] {
  switch (kind) {
    case 'floors': return FLOORS.map((f) => ({ kind, id: f.id, nameKey: f.nameKey, descKey: f.descKey, cost: f.cost, requiresAllNotes: f.requiresAllNotes }));
    case 'monsters': return MONSTER_LIST.map((m) => ({ kind, id: m.id, nameKey: m.nameKey, descKey: m.descKey, cost: m.cost }));
    case 'outfits': return OUTFITS.map((o) => ({ kind, id: o.id, nameKey: o.nameKey, cost: o.cost }));
    case 'gear': return GEAR.map((g) => ({ kind, id: g.id, nameKey: g.nameKey, descKey: g.descKey, cost: g.cost }));
  }
}

export function findEntry(kind: UnlockKind, id: string): UnlockEntry | null {
  return unlockEntries(kind).find((e) => e.id === id) ?? null;
}

/**
 * In this build: floors.json available (floors), monsters.json available or not listed in unlocks.json
 * availability.monstersComingSoon (monsters), every effect applied by the Sim (gear). Outfits always.
 * Not available = shown as coming soon, cannot be bought, picked in the lobby or taken along.
 */
export function isAvailable(kind: UnlockKind, id: string): boolean {
  switch (kind) {
    case 'floors': {
      const f = (floorsJson.floors as Record<string, { available?: boolean }>)[id];
      return !!f && f.available === true;
    }
    case 'monsters': {
      const m = (MONSTERS as unknown as Record<string, { available?: unknown } | undefined>)[id];
      if (!m) return false;
      if (typeof m.available === 'boolean') return m.available;
      return !UNLOCKS.availability.monstersComingSoon.includes(id);
    }
    case 'gear': {
      const g = GEAR.find((x) => x.id === id);
      return !!g && Object.keys(g.effects).every((e) => UNLOCKS.availability.effectsApplied.includes(e));
    }
    case 'outfits': return OUTFITS.some((o) => o.id === id);
  }
}

/** What ownership needs: the list of bought ids per kind and the notes found. */
export interface OwnershipState { unlocked: Record<UnlockKind, string[]>; notes: string[] }

/** Owned = free (cost 0, requirement met) or bought. The finale needs every note, whatever its cost. */
export function isOwned(p: OwnershipState, kind: UnlockKind, id: string): boolean {
  const e = findEntry(kind, id);
  if (!e) return false;
  if (e.requiresAllNotes && !allNotesFound(p)) return false;
  return e.cost === 0 || p.unlocked[kind].includes(id);
}

export function allNotesFound(p: Pick<OwnershipState, 'notes'>): boolean {
  const found = new Set(p.notes);
  return (notesJson as { notes: Array<{ id: string }> }).notes.every((n) => found.has(n.id));
}

export function outfitDef(id: string): OutfitDef {
  return OUTFITS.find((o) => o.id === id) ?? OUTFITS[0];
}

export function defaultOutfitId(): string {
  return (OUTFITS.find((o) => o.cost === 0) ?? OUTFITS[0]).id;
}

/** Combined effect multipliers of the given gear ids (product; unknown ids ignored). */
export function gearEffects(ids: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of ids) {
    const g = GEAR.find((x) => x.id === id);
    if (!g) continue;
    for (const [k, v] of Object.entries(g.effects)) out[k] = (out[k] ?? 1) * v;
  }
  return out;
}

/** tuning.json paths each effect multiplies (see unlocks.json effectTargets). */
export function effectTargets(effect: string): string[] {
  return UNLOCKS.effectTargets[effect] ?? [];
}
