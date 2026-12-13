// Lobby: room code on a tape label, up to net.json maxPlayers player cards, host controls (mode, floor, monster,
// monster player), ready/start. update() is called on every LobbyState change and patches the DOM in place (focus survives).
import { t } from '../../core/strings';
import { el } from '../dom';
import { outfitFigure } from '../figure';
import { points } from '../format';
import { catalog, unlockName, type CatalogItem } from '../catalog';
import NET from '../../net/net.json';
import type { GameMode, LobbyState } from '../../sim/types';
import type { LobbyHandlers, LobbyModel } from '../models';
import { button, page, screen, seg, type Screen } from './common';
import UI_CFG from '../ui.json';

type Setup = Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>;

export class LobbyScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private m: LobbyModel;
  private cards = el('div.es-cards');
  private right = el('div.es-lobby-right');
  /** hunt mode: who plays the monster (under the player cards, next to the people it is about) */
  private leftExtra = el('div.es-lobby-extra');
  private status = el('div.es-status.es-grow');
  private action: HTMLButtonElement;
  private tape: HTMLElement | null = null;
  private copyBtn: HTMLButtonElement | null = null;
  private cardsSig = '';
  private rightSig = '';
  private pickers: Array<{ key: keyof Setup; root: HTMLElement }> = [];
  private modeSeg: ReturnType<typeof seg<GameMode>> | null = null;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(m: LobbyModel, private h: LobbyHandlers) {
    this.m = m;
    this.action = button('', () => this.onAction(), 'is-primary');
    const solo = m.role === 'solo';
    const left = el('div.es-lobby-left');
    if (!solo) { this.tape = this.buildTape(); left.append(this.tape); }
    left.append(this.cards, this.leftExtra);
    const headRight = el('div', { style: 'display:flex;gap:calc(var(--u)*0.6);align-items:baseline' },
      button(t('lobby.edit_profile'), () => this.h.editProfile(), 'is-quiet'),
      button(t('lobby.leave'), () => this.h.leave()));
    this.el = screen(page({
      title: solo ? t('lobby.title.solo') : t('lobby.title.room'),
      headRight,
      body: el('div.es-lobby', null, left, this.right),
      foot: [this.status, this.action],
    }));
    this.focus = this.action;
    this.update(m);
  }

  /** h: the latest handlers (the client may build new closures on every call) */
  update(m: LobbyModel, h?: LobbyHandlers): void {
    this.m = m;
    if (h) this.h = h;
    // the join link is host-only (session.joinLink()); without one there is nothing to copy, the code is read aloud
    if (this.copyBtn) this.copyBtn.hidden = !m.joinLink;
    this.renderCards();
    this.renderRight();
    this.renderAction();
  }

  dispose(): void { if (this.copyTimer) clearTimeout(this.copyTimer); }

  // ── tape label with the code ──
  private buildTape(): HTMLElement {
    const note = el('div.es-copy-note', { role: 'status' });
    const copy = button(t('lobby.copy'), () => {
      const link = this.m.joinLink ?? '';
      const fallback = () => {
        note.textContent = t('lobby.copy_failed');
        const input = el('input.es-input.es-copy-fallback', { type: 'text', readonly: true, value: link });
        note.append(input);
        input.select();
      };
      if (!link) return;
      try {
        navigator.clipboard.writeText(link).then(() => {
          note.textContent = t('lobby.copied');
          if (this.copyTimer) clearTimeout(this.copyTimer);
          this.copyTimer = setTimeout(() => { note.textContent = ''; }, UI_CFG.lobby.copiedS * 1000);
        }, fallback);
      } catch { fallback(); }
    });
    this.copyBtn = copy;
    const code = el('div.es-tape-code', { 'data-role': 'code', text: this.m.lobby.code });
    return el('div.es-tape', null,
      el('div.es-tape-label', null, el('div.es-tape-field', { text: t('lobby.code_label') }), code),
      el('div.es-tape-actions', null, copy, note));
  }

  // ── player cards ──
  private renderCards(): void {
    const { lobby, localId, role } = this.m;
    const sig = JSON.stringify([lobby.players, lobby.hostId, localId, role]);
    if (sig === this.cardsSig) return;
    this.cardsSig = sig;
    if (this.tape) (this.tape.querySelector('[data-role="code"]') as HTMLElement).textContent = lobby.code;
    this.cards.textContent = '';
    const slots = role === 'solo' ? 1 : NET.maxPlayers;
    for (let i = 0; i < slots; i++) {
      const p = lobby.players[i];
      if (!p) {
        this.cards.append(el('div.es-card.is-empty', null, el('div.es-card-name', { text: t('lobby.empty_slot') }), el('div.es-card-outfit', { text: t('lobby.empty_hint') })));
        continue;
      }
      const isHost = p.id === lobby.hostId;
      const ready = p.ready || isHost;
      const card = el('div', { class: `es-card${p.id === localId ? ' is-local' : ''}${p.connected ? '' : ' is-offline'}`, 'data-player': p.id });
      if (role !== 'solo') card.append(el('span', { class: `es-dot${p.connected ? '' : ' is-off'}`, title: t(p.connected ? 'lobby.connected' : 'lobby.disconnected') }));
      if (isHost && role !== 'solo') card.append(el('span.es-card-badge', { text: t('lobby.host_badge') }));
      card.append(
        outfitFigure(p.outfit),
        el('div.es-card-name', { text: p.id === localId && role !== 'solo' ? `${p.name} (${t('lobby.you')})` : p.name }),
        el('div.es-card-outfit', { text: unlockName('outfits', p.outfit) }),
      );
      if (role !== 'solo') {
        const state = !p.connected ? t('lobby.disconnected') : ready ? t('lobby.ready') : t('lobby.not_ready');
        card.append(el('div', { class: `es-card-state${ready && p.connected ? ' is-ready' : ''}`, text: state }));
      }
      this.cards.append(card);
    }
  }

  // ── host controls / read-only summary ──
  private renderRight(): void {
    const { lobby, role, progress } = this.m;
    const editable = role !== 'client';
    // Rebuild only when the set of choices changes; selection changes are patched below (focus survives).
    const owned = editable ? (['floors', 'monsters'] as const).map((k) => catalog(k, progress).map((c) => (c.owned ? 1 : 0)).join('')) : null;
    const sig = JSON.stringify([editable, lobby.mode, owned, lobby.mode === 'hunt' ? lobby.players.map((p) => [p.id, p.name]) : null,
      this.m.availableFloors, this.m.availableMonsters, editable ? null : [lobby.floor, lobby.monster, lobby.monsterPlayer]]);
    if (sig !== this.rightSig) {
      this.rightSig = sig;
      this.right.textContent = '';
      this.leftExtra.textContent = '';
      this.pickers = [];
      this.modeSeg = null;
      if (editable) this.buildControls(); else this.buildSummary();
    }
    this.modeSeg?.set(lobby.mode);
    for (const pk of this.pickers) {
      const v = String(lobby[pk.key]);
      pk.root.querySelectorAll<HTMLButtonElement>('.es-option').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === v)));
    }
  }

  private block(label: string, ...content: Node[]): HTMLElement {
    return el('div.es-setting-block', null, el('div.es-label', { text: label }), ...content);
  }

  private options(key: keyof Setup, items: Array<{ value: string; name: string; sub?: string; disabled?: boolean }>): HTMLElement {
    const root = el('div.es-options', { role: 'group', 'data-key': key });
    for (const it of items) {
      const b = el('button.es-option', { type: 'button', 'data-value': it.value, 'aria-pressed': 'false', disabled: !!it.disabled },
        el('span.es-option-name', { text: it.name }), it.sub ? el('span.es-option-sub', { text: it.sub }) : null);
      b.addEventListener('click', () => { if (!it.disabled) this.h.setup({ [key]: it.value } as Setup); });
      root.append(b);
    }
    this.pickers.push({ key, root });
    return root;
  }

  private buildControls(): void {
    const { lobby, progress } = this.m;
    const solo = this.m.role === 'solo';
    if (!solo) {
      this.modeSeg = seg<GameMode>([
        { value: 'coop', label: t('lobby.mode.coop') }, { value: 'hunt', label: t('lobby.mode.hunt') },
      ], lobby.mode, (v) => this.h.setup({ mode: v }));
      this.right.append(this.block(t('lobby.mode'), this.modeSeg.el, el('div.es-option-sub', { text: t(`lobby.mode.${lobby.mode}.desc`) })));
    }
    // in this build (persist/unlocks isAvailable) and, when the client passes a list, also in that list
    const choice = (c: CatalogItem, list: readonly string[] | undefined) => {
      const inBuild = c.available && (!list || list.includes(c.id));
      return {
        value: c.id, name: c.name,
        disabled: !inBuild || !c.owned,
        sub: !inBuild ? t('lobby.soon') : !c.owned ? (c.needsNotes ? t('ui.locked') : t('lobby.locked_cost', { cost: points(c.cost) })) : undefined,
      };
    };
    const floors = catalog('floors', progress).map((f) => choice(f, this.m.availableFloors));
    this.right.append(this.block(t('lobby.floor'), this.options('floor', floors)));
    const monsters = catalog('monsters', progress).map((mo) => choice(mo, this.m.availableMonsters));
    this.right.append(this.block(t('lobby.monster'), this.options('monster', monsters)));
    if (!solo && lobby.mode === 'hunt') {
      const who = [{ value: 'random', name: t('lobby.random') }, ...lobby.players.map((p) => ({ value: p.id, name: p.name }))];
      this.leftExtra.append(this.block(t('lobby.monster_player'), this.options('monsterPlayer', who)));
    }
  }

  private buildSummary(): void {
    const { lobby } = this.m;
    const ro = (label: string, value: string) => this.block(label, el('div.es-readonly', { text: value }));
    this.right.append(ro(t('lobby.mode'), t(`lobby.mode.${lobby.mode}`)), ro(t('lobby.floor'), unlockName('floors', lobby.floor)), ro(t('lobby.monster'), unlockName('monsters', lobby.monster)));
    if (lobby.mode === 'hunt') {
      const who = lobby.monsterPlayer === 'random' ? t('lobby.random') : lobby.players.find((p) => p.id === lobby.monsterPlayer)?.name ?? t('lobby.random');
      this.leftExtra.append(ro(t('lobby.monster_player'), who));
    }
  }

  // ── start / ready ──
  private canStart(): { ok: boolean; why: string } {
    const { lobby, role } = this.m;
    if (role === 'solo') return { ok: true, why: '' };
    const live = lobby.players.filter((p) => p.connected);
    const readyN = live.filter((p) => p.ready || p.id === lobby.hostId).length;
    if (lobby.mode === 'hunt' && live.length < UI_CFG.lobby.huntMinPlayers) return { ok: false, why: t('lobby.hunt_min', { n: UI_CFG.lobby.huntMinPlayers }) };
    if (readyN < live.length) return { ok: false, why: t('lobby.wait_ready', { n: readyN, total: live.length }) };
    return { ok: true, why: '' };
  }

  private localReady(): boolean {
    return !!this.m.lobby.players.find((p) => p.id === this.m.localId)?.ready;
  }

  private renderAction(): void {
    if (this.m.role === 'client') {
      const ready = this.localReady();
      this.setText(this.action, ready ? t('lobby.set_not_ready') : t('lobby.set_ready'));
      this.action.classList.toggle('is-primary', !ready);
      this.action.disabled = false;
      this.setText(this.status, t('lobby.wait_host'));
      return;
    }
    const c = this.canStart();
    this.setText(this.action, t('lobby.start'));
    this.action.disabled = !c.ok;
    this.setText(this.status, c.why);
  }

  private setText(node: HTMLElement, text: string): void { if (node.textContent !== text) node.textContent = text; }

  private onAction(): void {
    if (this.m.role === 'client') { this.h.setReady(!this.localReady()); return; }
    if (this.canStart().ok) this.h.start();
  }
}
