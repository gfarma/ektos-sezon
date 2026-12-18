// Archive: every story note, found ones readable on paper, the rest shown as unknown with the floor they hide on.
import { hasString, t } from '../../core/strings';
import { el } from '../dom';
import { NOTES, TOTAL_NOTES, floorNameOf, noteById } from '../catalog';
import type { ArchiveModel, BackHandler } from '../models';
import { isAvailable } from '../../persist/unlocks';
import { backButton, page, screen, type Screen } from './common';

export class ArchiveScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private reader = el('div.es-reader', { 'aria-live': 'polite' });
  private items = new Map<string, HTMLButtonElement>();
  private found: Set<string>;
  private open: string | null = null;

  constructor(m: ArchiveModel, private h: BackHandler) {
    this.found = new Set(m.found);
    const index = el('ol.es-index.es-scroll', { style: 'min-height:0' });
    NOTES.forEach((n, i) => {
      const has = this.found.has(n.id);
      const b = el('button.es-index-item', { type: 'button', 'data-note': n.id, disabled: !has },
        el('span.es-index-n', { text: String(i + 1).padStart(2, '0') }),
        el('span.es-index-t', { text: has ? n.title : t('ui.archive.unknown') }));
      if (!has) b.title = t('ui.archive.floor', { floor: floorNameOf(n.floor) });
      b.addEventListener('click', () => this.read(n.id));
      this.items.set(n.id, b);
      index.append(el('li', null, b));
    });
    const count = el('div.es-mono.es-faded', { text: t('ui.archive.count', { n: this.found.size, total: TOTAL_NOTES }) });
    const back = backButton(() => h.back());
    this.el = screen(page({ title: t('ui.archive.title'), headRight: count, body: el('div.es-archive', null, index, this.reader), foot: [back] }));
    const first = NOTES.find((n) => this.found.has(n.id));
    const open = m.open && this.found.has(m.open) ? m.open : null;
    this.focus = (open && this.items.get(open)) || (first && this.items.get(first.id)) || back;
    if (open) this.read(open);
    else this.empty();
  }

  onEsc(): void { this.h.back(); }

  private empty(): void {
    this.reader.textContent = '';
    this.reader.append(el('p.es-reader-empty', { text: this.found.size ? t('ui.archive.pick') : t('ui.archive.empty') }));
    if (this.found.size >= TOTAL_NOTES) this.reader.append(el('p.es-finale', { text: t(isAvailable('floors', 'finale') ? 'ui.archive.finale_ready' : 'ui.archive.all_found_soon') }));
  }

  read(id: string): void {
    const n = noteById(id);
    if (!n || !this.found.has(id)) return;
    this.open = id;
    for (const [nid, b] of this.items) b.setAttribute('aria-current', String(nid === id));
    const kindKey = hasString(`ui.archive.kind.${n.kind}`) ? `ui.archive.kind.${n.kind}` : 'ui.archive.kind.default';
    this.reader.textContent = '';
    this.reader.append(el('article.es-note', { 'data-kind': n.kind, 'data-note': n.id },
      el('div.es-note-kind', { text: t(kindKey) }),
      el('h2.es-note-title', { text: n.title }),
      el('div.es-note-date', { text: n.date }),
      el('div.es-note-body', { text: n.body })));
    if (this.found.size >= TOTAL_NOTES) this.reader.append(el('p.es-finale', { text: t(isAvailable('floors', 'finale') ? 'ui.archive.finale_ready' : 'ui.archive.all_found_soon') }));
  }

  get current(): string | null { return this.open; }
}
