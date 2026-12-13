// Display side of the unlock catalogue and the story notes: names, descriptions, ownership, affordability.
import { t } from '../core/strings';
import notesJson from '../config/notes.el.json';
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

export function floorNameOf(id: string): string { return unlockName('floors', id); }

export { TOTAL_NOTES };
