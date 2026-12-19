// Display side of the unlock catalogue and the story notes: names, descriptions, ownership, affordability.
import { hasString, t } from '../core/strings';
import notesJson from '../config/notes.el.json';
import { MONSTERS, TUNING } from '../core/config';
import huntJson from '../config/hunt.json';
import UI_CFG from './ui.json';
import { keyLabel } from './format';
import { loadSettings } from '../persist/store';
import type { MonsterKind } from '../sim/types';
import {
  GEAR, TOTAL_NOTES, allNotesFound, findEntry, isAvailable, isOwned, unlockEntries, type OwnershipState, type UnlockEntry,
  type UnlockKind,
} from '../persist/unlocks';

export interface NoteDef { id: string; floor: string; kind: string; date: string; title: string; body: string }
export const NOTES: readonly NoteDef[] = (notesJson as { notes: NoteDef[] }).notes;
export const FINALE = (notesJson as { finale: { title: string; intro: string; objective: string; ending: string[] } }).finale;

/** Strings key, or 'notes:<path>' for text that lives in notes.el.json. */
export function resolveText(key: string | undefined): string {
  if (!key) return '';
  if (key.startsWith('notes:')) {
    const v = key.slice(6).split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], notesJson);
    return typeof v === 'string' ? v : key;
  }
  return t(key);
}

export interface CatalogItem extends UnlockEntry {
  name: string;
  desc: string;
  owned: boolean;
  /** exists in this build (persist/unlocks isAvailable); otherwise shown as coming soon */
  available: boolean;
  affordable: boolean;
  /** needs every note (finale) and they are not all found */
  needsNotes: boolean;
}

export function catalog(kind: UnlockKind, p: OwnershipState & { points: number }): CatalogItem[] {
  return unlockEntries(kind).map((e) => {
    const owned = isOwned(p, kind, e.id);
    const available = isAvailable(kind, e.id);
    const needsNotes = !!e.requiresAllNotes && !allNotesFound(p);
    return {
      ...e, name: resolveText(e.nameKey), desc: resolveText(e.descKey), owned, available, needsNotes,
      affordable: available && !owned && !needsNotes && p.points >= e.cost,
    };
  });
}

export function unlockName(kind: UnlockKind, id: string): string {
  const e = findEntry(kind, id);
  return e ? resolveText(e.nameKey) : id;
}

/** Description of a floor/monster/gear entry ('' when it has none). */
export function findDesc(kind: UnlockKind, id: string): string {
  return resolveText(findEntry(kind, id)?.descKey);
}

/** Things that became affordable between two point totals (debrief notices). */
export function newlyAffordable(before: number, after: number, p: OwnershipState): Array<{ kind: UnlockKind; id: string; name: string }> {
  const out: Array<{ kind: UnlockKind; id: string; name: string }> = [];
  for (const kind of ['floors', 'monsters', 'outfits', 'gear'] as UnlockKind[]) {
    for (const e of unlockEntries(kind)) {
      if (e.cost <= 0 || e.requiresAllNotes || isOwned(p, kind, e.id) || !isAvailable(kind, e.id)) continue;
      if (e.cost > before && e.cost <= after) out.push({ kind, id: e.id, name: resolveText(e.nameKey) });
    }
  }
  return out;
}

/** Effect lines of a gear item, derived from its numbers: "<label> +50%". */
export function gearEffectLines(id: string): Array<{ label: string; mult: number }> {
  const g = GEAR.find((x) => x.id === id);
  if (!g) return [];
  return Object.entries(g.effects).map(([k, mult]) => ({ label: t(`ui.effect.${k}`), mult }));
}

export function noteById(id: string): NoteDef | undefined { return NOTES.find((n) => n.id === id); }

/** Strings key of a note kind's label (falls back to the generic "note"). */
export function noteKindKey(kind: string): string {
  return hasString(`ui.archive.kind.${kind}`) ? `ui.archive.kind.${kind}` : 'ui.archive.kind.default';
}

function field(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);
}

type HintDef = { key: string; field?: string; equals?: unknown; keyAction?: string };

/** Shown label of the first key bound to an action in the saved settings (what UI.key() shows). */
export function boundKey(action: string): string {
  return keyLabel(loadSettings().bindings[action]?.[0] ?? '', true);
}

/**
 * Reminder lines for the monster player, derived from config (ui.json hunt.hints): an entry with a monsters.json
 * field and value shows only for monsters that have it (a new monster with visibleTo 'camcorder' gets that line, no
 * per-monster code); an entry without a field shows for every monster. keyAction fills the line's {key} with the
 * label of the key bound to that controls.json action (keyOf; default: the saved bindings).
 */
export function hunterHints(kind: MonsterKind | string, keyOf: (action: string) => string = boundKey): string[] {
  const def = (MONSTERS as unknown as Record<string, unknown>)[kind];
  if (!def) return [];
  return (UI_CFG.hunt.hints as HintDef[])
    .filter((h) => h.field === undefined || field(def, h.field) === h.equals)
    .map((h) => (h.keyAction ? t(h.key, { key: keyOf(h.keyAction) }) : t(h.key)));
}

/**
 * The abilities on keys 1..4 for a monster in Hunt mode, in key order: monsters.json <kind>.hunt.abilities, then
 * hunt.json extraAbilities.<kind>, without hunt.json alwaysAllowed (grab is the hit key). Names: ui.ability.<id>.
 */
export function monsterAbilities(kind: MonsterKind | string): string[] {
  const def = (MONSTERS as unknown as Record<string, { hunt?: { abilities?: string[] } }>)[kind];
  const hunt = huntJson as { alwaysAllowed?: string[]; extraAbilities?: Record<string, string[]> };
  const list = [...(def?.hunt?.abilities ?? []), ...(hunt.extraAbilities?.[kind] ?? [])];
  return list.filter((id, i) => list.indexOf(id) === i && !(hunt.alwaysAllowed ?? []).includes(id));
}

type HitReach = { everyone?: boolean; from?: string; plusM?: number };
const HIT_REACH = UI_CFG.hunt.hitReach as Record<string, HitReach>;
const REACH_SOURCES: Record<string, unknown> = { hunt: huntJson, tuning: TUNING };

/**
 * How far from an ability's event position a survivor is reached by it, in metres on the floor plane:
 * Infinity = everyone, null = nobody (no ui.json hunt.hitReach entry, or a path that is not a positive number).
 */
export function hitReachM(id: string): number | null {
  const r = HIT_REACH[id];
  if (!r) return null;
  if (r.everyone) return Infinity;
  if (!r.from) return null;
  const [src, ...rest] = r.from.split('.');
  const v = field(REACH_SOURCES[src], rest.join('.'));
  return typeof v === 'number' && v > 0 ? v + (r.plusM ?? 0) : null;
}

/** Floor-plane point (the y of a Vec3 is ignored). */
export interface FloorPoint { x: number; z: number }

/**
 * Did a monster player's ability reach this survivor? pos = the event position (GameEvent 'ability' pos), listener =
 * where this player's view is. Abilities heard everywhere need neither; a ranged one without both says no (a line
 * the survivor cannot justify would tell them where the monster is).
 */
export function abilityReaches(id: string, at?: { pos?: FloorPoint | null; listener?: FloorPoint | null }): boolean {
  const reach = hitReachM(id);
  if (reach === null) return false;
  if (reach === Infinity) return true;
  const p = at?.pos, l = at?.listener;
  if (!p || !l || ![p.x, p.z, l.x, l.z].every(Number.isFinite)) return false;
  return Math.hypot(p.x - l.x, p.z - l.z) <= reach;
}

export function floorNameOf(id: string): string { return unlockName('floors', id); }

export { TOTAL_NOTES };
