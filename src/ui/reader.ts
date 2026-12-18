// Note reader: a story note picked up in the round, held up over the view. It never pauses anything (the round is
// shared): movement and mouse look keep reaching the game, only the keys that close it (ui.json note.closeKeys
// actions, E and Esc by default) and mouse clicks are taken while it is open, so closing it never also opens a door
// or slaps a teammate. Input inside ui.json note.armS after opening is ignored (the E that picked the note up).
// The hint names only the use key and the click: in the game the mouse is pointer-locked, and there Esc first
// releases the lock, which opens the pause menu (pause() puts the note down as well).
import { t } from '../core/strings';
import { el } from './dom';
import { NOTES, TOTAL_NOTES, noteById, noteKindKey } from './catalog';
import { loadProgress } from '../persist/store';
import { isAvailable } from '../persist/unlocks';
import type { NoteReaderHandlers } from './models';
import UI_CFG from './ui.json';

export interface NoteReaderState { id: string; isNew: boolean; found: number; total: number; allFound: boolean }

/**
 * Archive numbers for a note being read: found = stored notes plus this one (only real note ids count), isNew =
 * not stored before this round (absent, or marked unseen by persist since the last debrief), allFound = this note
 * completed the Archive.
 */
export function readerState(id: string, stored: { notes: readonly string[]; unseen: readonly string[] }): NoteReaderState {
  const valid = new Set(NOTES.map((n) => n.id));
  const found = new Set(stored.notes.filter((n) => valid.has(n)));
  const isNew = !found.has(id) || stored.unseen.includes(id);
  if (valid.has(id)) found.add(id);
  return { id, isNew, found: found.size, total: TOTAL_NOTES, allFound: isNew && found.size >= TOTAL_NOTES };
}

export class NoteReader {
  readonly el: HTMLElement;
  private paper = el('article.es-note');
  private meta = el('div.es-reader-meta');
  private openedAt = 0;
  private id: string | null = null;
  private h: NoteReaderHandlers | null = null;
  private listening = false;

  /** codes(): KeyboardEvent.code values that close the reader (from the current bindings) */
  constructor(private codes: () => readonly string[]) {
    this.el = el('div.es-reader-overlay', { hidden: true, role: 'dialog', 'aria-modal': 'false' }, el('div.es-reader-hold', null, this.paper, this.meta));
  }

  get open(): string | null { return this.id; }

  show(id: string, h: NoteReaderHandlers = {}): boolean {
    const n = noteById(id);
    if (!n) return false;
    // a note already up is put down first: its closed() fires (models NoteReaderHandlers), then this one is raised
    if (this.id) this.finish(true);
    const st = readerState(id, loadProgress());
    this.id = id;
    this.h = h;
    this.paper.dataset.kind = n.kind;
    this.paper.dataset.note = n.id;
    this.paper.replaceChildren(
      el('div.es-note-kind', { text: t(noteKindKey(n.kind)) }),
      el('h2.es-note-title', { text: n.title }),
      el('div.es-note-date', { text: n.date }),
      el('div.es-note-body', { text: n.body }));
    const useKey = this.keyName();
    this.meta.replaceChildren(
      el('div.es-reader-line', null,
        el('span', { class: `es-reader-badge${st.isNew ? ' is-new' : ''}`, text: t(st.isNew ? 'ui.note.new' : 'ui.note.known') }),
        el('span.es-mono', { 'data-role': 'count', text: t('ui.note.archive', { n: st.found, total: st.total }) })),
      el('div.es-reader-hint', null, el('span', { text: t('ui.note.close', { key: useKey }) }), el('span.es-faded', { text: t('ui.note.live') })));
    // "the finale is open" only when this build has the finale floor (floors.json available), else "coming soon"
    if (st.allFound) this.meta.prepend(el('div.es-reader-all', { text: t(isAvailable('floors', 'finale') ? 'ui.note.all_found' : 'ui.note.all_found_soon', { total: st.total }) }));
    this.el.hidden = false;
    this.el.classList.remove('is-on');
    void this.el.offsetWidth; // restart the raise animation
    this.el.classList.add('is-on');
    this.openedAt = performance.now();
    this.listen(true);
    this.onOpenChange(true);
    return true;
  }

  /** Close and call the handler's closed() (no-op when nothing is open). */
  close(): void { this.finish(true); }

  dispose(): void { this.listen(false); this.id = null; this.h = null; }

  /** the 'use' key label for the hint, from the bindings the UI tracks */
  keyName: () => string = () => 'E';

  /** called with true when a note goes up and false when it goes down (the UI hides the interaction prompt) */
  onOpenChange: (open: boolean) => void = () => {};

  private finish(notify: boolean): void {
    if (!this.id) return;
    const h = this.h;
    this.id = null;
    this.h = null;
    this.el.hidden = true;
    this.el.classList.remove('is-on');
    this.listen(false);
    this.onOpenChange(false);
    if (notify) h?.closed?.();
  }

  private armed(): boolean { return performance.now() - this.openedAt >= UI_CFG.note.armS * 1000; }

  private onKey = (e: KeyboardEvent): void => {
    if (!this.id || e.repeat) return;
    if (!this.codes().includes(e.code)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (this.armed()) this.finish(true);
  };

  private onPointer = (e: MouseEvent): void => {
    if (!this.id) return;
    // the click belongs to the reader: the game never sees it (no slap, no camcorder)
    e.preventDefault();
    e.stopImmediatePropagation();
    if (this.armed()) this.finish(true);
  };

  private listen(on: boolean): void {
    if (on === this.listening) return;
    this.listening = on;
    if (on) {
      window.addEventListener('keydown', this.onKey, true);
      window.addEventListener('mousedown', this.onPointer, true);
    } else {
      window.removeEventListener('keydown', this.onKey, true);
      window.removeEventListener('mousedown', this.onPointer, true);
    }
  }
}
