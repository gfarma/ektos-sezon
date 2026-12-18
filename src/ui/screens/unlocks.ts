// Unlocks: the hotel's old price list. Floors, monsters, outfits, gear: cost, owned, buy, wear/take along.
// Purchases and equipment go through persist/store (the UI saves), then h.changed() reports the new state.
import { t } from '../../core/strings';
import { el } from '../dom';
import { outfitFigure } from '../figure';
import { multPercent, points, tn } from '../format';
import { catalog, gearEffectLines, type CatalogItem } from '../catalog';
import { GEAR_SLOTS, TOTAL_NOTES, type UnlockKind } from '../../persist/unlocks';
import { buyUnlock, equipOutfit, loadProfile, loadProgress, toggleGear, type Progress, type StoredProfile } from '../../persist/store';
import type { UnlocksHandlers, UnlocksModel } from '../models';
import { backButton, button, page, screen, type Screen } from './common';

const TABS: UnlockKind[] = ['floors', 'monsters', 'outfits', 'gear'];

export class UnlocksScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private tab: UnlockKind;
  private progress: Progress;
  private profile: Pick<StoredProfile, 'name' | 'outfit' | 'gear'>;
  private pointsEl = el('div.es-mono.es-faded', { style: 'font-size:calc(var(--u)*1.3125)' });
  private tabButtons = new Map<UnlockKind, HTMLButtonElement>();
  private list = el('div.es-scroll', { style: 'min-height:0' });
  private note = el('div.es-unlocks-note', { role: 'status' });

  constructor(m: UnlocksModel, private h: UnlocksHandlers) {
    this.progress = m.progress;
    this.profile = m.profile;
    this.tab = m.tab ?? 'floors';
    const tabs = el('div.es-tabs', { role: 'tablist' });
    for (const k of TABS) {
      const b = el('button.es-tab', { type: 'button', role: 'tab', 'data-tab': k, text: t(`ui.unlocks.tab.${k}`) });
      b.addEventListener('click', () => { this.tab = k; this.note.textContent = ''; this.render(); });
      this.tabButtons.set(k, b);
      tabs.append(b);
    }
    const back = backButton(() => h.back());
    this.el = screen(page({ title: t('ui.unlocks.title'), headRight: this.pointsEl, body: el('div.es-unlocks-body', null, tabs, this.list, this.note), foot: [back] }));
    this.focus = this.tabButtons.get(this.tab) ?? null;
    this.render();
  }

  onEsc(): void { this.h.back(); }

  private refresh(): void {
    this.progress = loadProgress();
    this.profile = loadProfile();
    this.h.changed?.({ progress: this.progress, profile: loadProfile() });
    this.render();
  }

  private render(): void {
    this.pointsEl.textContent = t('ui.unlocks.points', { points: points(this.progress.points) });
    for (const [k, b] of this.tabButtons) b.setAttribute('aria-selected', String(k === this.tab));
    this.list.textContent = '';
    const items = catalog(this.tab, this.progress);
    if (this.tab === 'outfits') this.list.append(this.outfitGrid(items));
    else this.list.append(this.priceList(items));
  }

  private buy(item: CatalogItem): void {
    const r = buyUnlock(item.kind, item.id);
    this.note.textContent = r.ok ? t('ui.unlocks.bought', { name: item.name }) : '';
    this.refresh();
  }

  private costCell(item: CatalogItem): HTMLElement {
    // the finale is not bought: it opens with the notes (no price shown)
    if (item.needsNotes) return el('div.es-price-cost');
    if (item.owned) return el('div.es-price-cost.is-owned', { text: item.cost === 0 ? t('ui.unlocks.free') : t('ui.unlocks.owned') });
    return el('div.es-price-cost', { text: points(item.cost) });
  }

  private actionCell(item: CatalogItem): HTMLElement {
    const box = el('div.es-price-act');
    if (item.needsNotes) {
      // the player's own progress first: the notes count shows even while the floor is not in this build
      box.append(el('div.es-price-note', { text: t('ui.unlocks.notes_needed', { n: this.progress.notes.length, total: TOTAL_NOTES }) }));
    } else if (!item.available) {
      // not in this build (floors.json available, unlocks.json availability): visible, not for sale
      box.append(el('div.es-price-note.is-soon', { text: t('ui.unlocks.soon') }));
    } else if (!item.owned) {
      const b = button(t('ui.unlocks.buy'), () => this.buy(item));
      b.disabled = !item.affordable;
      if (!item.affordable) b.title = tn('ui.unlocks.short', item.cost - this.progress.points, { n: points(item.cost - this.progress.points) });
      box.append(item.affordable ? b : el('div.es-price-note', { text: tn('ui.unlocks.short', item.cost - this.progress.points, { n: points(item.cost - this.progress.points) }) }));
    } else if (item.kind === 'gear') {
      const on = this.profile.gear.includes(item.id);
      const b = button(on ? t('ui.unlocks.leave') : t('ui.unlocks.take'), () => {
        const r = toggleGear(item.id);
        this.note.textContent = !r.ok && r.reason === 'slots' ? t('ui.unlocks.slots_full') : '';
        this.refresh();
      });
      box.append(b);
    }
    return box;
  }

  private priceList(items: CatalogItem[]): HTMLElement {
    const ul = el('ul.es-pricelist');
    if (this.tab === 'gear') ul.append(el('li.es-faded', { style: 'padding-bottom:calc(var(--u)*0.4)', text: t('ui.unlocks.slots', { used: this.profile.gear.length, max: GEAR_SLOTS }) }));
    for (const it of items) {
      const fx = it.kind === 'gear' ? gearEffectLines(it.id).map((e) => `${e.label} ${multPercent(e.mult)}`).join('   ') : '';
      const taken = it.kind === 'gear' && this.profile.gear.includes(it.id);
      // the finale keeps its name and story to itself until every note is found
      const name = it.needsNotes ? t('ui.unlocks.secret') : it.name;
      const desc = it.needsNotes ? t('ui.unlocks.secret.desc') : it.desc;
      ul.append(el('li', { class: `es-price${it.available ? '' : ' is-soon'}${it.needsNotes ? ' is-secret' : ''}`, 'data-id': it.id },
        el('div', null,
          el('div.es-price-name', null, el('span', { text: name }), taken ? el('span.es-small', { style: 'color:var(--brass)', text: t('ui.unlocks.taken') }) : null),
          desc ? el('div.es-price-desc', { text: desc }) : null,
          fx ? el('div.es-price-fx', { text: fx }) : null),
        this.costCell(it), this.actionCell(it)));
    }
    return ul;
  }

  private outfitGrid(items: CatalogItem[]): HTMLElement {
    const grid = el('div.es-outfit-grid');
    for (const it of items) {
      const current = this.profile.outfit === it.id;
      const card = el('div', { class: `es-outfit${current ? ' is-current' : ''}`, 'data-id': it.id }, outfitFigure(it.id, { muted: !it.owned }), el('div', { text: it.name }));
      if (current) card.append(el('div.es-small', { style: 'color:var(--brass)', text: t('ui.unlocks.wearing') }));
      else if (it.owned) card.append(button(t('ui.unlocks.wear'), () => { equipOutfit(it.id); this.refresh(); }));
      else {
        card.append(el('div.es-mono.es-small.es-faded', { text: t('ui.cost', { cost: points(it.cost) }) }));
        const b = button(t('ui.unlocks.buy'), () => this.buy(it));
        b.disabled = !it.affordable;
        card.append(b);
      }
      grid.append(card);
    }
    return grid;
  }
}
