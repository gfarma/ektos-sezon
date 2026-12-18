// Lobby: room code on a tape label, up to net.json maxPlayers player cards, host controls (mode, floor, monster,
// monster player), ready/start. update() is called on every LobbyState change and patches the DOM in place (focus survives).
import { t } from '../../core/strings';
import { el } from '../dom';
import { outfitFigure } from '../figure';
import { points } from '../format';
import { catalog, findDesc, hunterHints, monsterAbilities, unlockName, type CatalogItem } from '../catalog';
import NET from '../../net/net.json';
import type { GameMode, LobbyState } from '../../sim/types';
import type { LobbyHandlers, LobbyModel } from '../models';
import { button, page, screen, seg, type Screen } from './common';
import UI_CFG from '../ui.json';

type Setup = Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>;
type LobbyPlayer = LobbyState['players'][number];

/**
 * While a round runs (LobbyState.inRound), is this player in it? An explicit per-player inRound flag wins when the
 * lobby carries one. Otherwise: whoever is looking at this lobby (localId) is not (the ones in the round see the
 * round); the host always is; the others in it are the ready ones (the host can only start when everyone is ready,
 * ready stays set until the round ends, and the lobby offers a late joiner no ready toggle meanwhile).
 */
export function playingNow(lobby: Pick<LobbyState, 'inRound' | 'hostId'>, p: Pick<LobbyPlayer, 'id' | 'ready'> & { inRound?: unknown }, localId?: string): boolean {
  if (!lobby.inRound) return false;
  if (typeof p.inRound === 'boolean') return p.inRound;
  if (localId !== undefined && p.id === localId) return false;
  return p.id === lobby.hostId || p.ready;
}

export class LobbyScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private m: LobbyModel;
  private cards = el('div.es-cards');
  private right = el('div.es-lobby-right');
  private status = el('div.es-status.es-grow');
  /** a round is running (LobbyState.inRound): late joiners wait for the next one */
  private banner = el('div.es-inround', { hidden: true, role: 'status' },
    el('div.es-inround-title', null, el('i.es-inround-dot'), t('ui.lobby.in_round')), el('div.es-inround-sub', { text: t('ui.lobby.in_round.wait') }));
  /**
   * Briefing: what the selected floor and monster are, and in Hunt mode the monster's abilities and rules (first,
   * then the floor). Under the player cards for the host (the pickers fill the right column), in the right column
   * for clients. Patched in place when the selection changes.
   */
  private floorDesc = el('p.es-brief-row');
  private monsterDesc = el('p.es-brief-row');
  private monsterExtra = el('div.es-brief-extra');
  private brief = el('div.es-brief', null, this.floorDesc, this.monsterDesc, this.monsterExtra);
  private left = el('div.es-lobby-left.es-scroll');
  private briefSig = '';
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
    const left = this.left;
    left.append(this.banner);
    if (!solo) { this.tape = this.buildTape(); left.append(this.tape); }
    left.append(this.cards, this.brief);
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
    const inRound = !!m.lobby.inRound;
    if (this.banner.hidden === inRound) this.banner.hidden = !inRound;
    this.el.classList.toggle('is-inround', inRound);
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
    const sig = JSON.stringify([lobby.players, lobby.hostId, localId, role, !!lobby.inRound]);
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
      // which card is you: a tag on the bottom edge (a long name can end in an ellipsis, the tag stays)
      if (p.id === localId && role !== 'solo') card.append(el('span.es-card-badge.is-you', { text: t('lobby.you') }));
      card.append(
        outfitFigure(p.outfit),
        el('div.es-card-name', { text: p.name, title: p.name }),
        el('div.es-card-outfit', { text: unlockName('outfits', p.outfit) }),
      );
      if (role !== 'solo') {
        // a round is running: who is in it right now and who waits for the next one, not who is ready
        const inRound = !!lobby.inRound;
        const playing = playingNow(lobby, p, localId);
        const state = !p.connected ? t('lobby.disconnected') : inRound ? t(playing ? 'ui.lobby.playing' : 'ui.lobby.waiting')
          : ready ? t('lobby.ready') : t('lobby.not_ready');
        const cls = !p.connected ? '' : inRound ? (playing ? ' is-playing' : '') : ready ? ' is-ready' : '';
        card.append(el('div', { class: `es-card-state${cls}`, text: state }));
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
      this.pickers = [];
      this.modeSeg = null;
      if (editable) this.buildControls(); else this.buildSummary();
    }
    this.modeSeg?.set(lobby.mode);
    for (const pk of this.pickers) {
      const v = String(lobby[pk.key]);
      pk.root.querySelectorAll<HTMLButtonElement>('.es-option').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === v)));
    }
    this.paintDescs();
  }

  /** the selected floor's and monster's description; in Hunt mode also the monster's abilities and rules */
  private paintDescs(): void {
    const { lobby } = this.m;
    const hunt = lobby.mode === 'hunt';
    const sig = `${lobby.floor}|${lobby.monster}|${hunt}`;
    if (sig === this.briefSig) return;
    this.briefSig = sig;
    const row = (node: HTMLElement, name: string, desc: string) => node.replaceChildren(el('b', { text: name }), desc ? ` ${desc}` : '');
    row(this.floorDesc, unlockName('floors', lobby.floor), findDesc('floors', lobby.floor));
    row(this.monsterDesc, unlockName('monsters', lobby.monster), findDesc('monsters', lobby.monster));
    // Hunt: the monster and what it can do come first (that is what the players are about to play), the floor last
    if (hunt) this.brief.replaceChildren(this.monsterDesc, this.monsterExtra, this.floorDesc);
    else this.brief.replaceChildren(this.floorDesc, this.monsterDesc, this.monsterExtra);
    this.monsterExtra.textContent = '';
    if (hunt) {
      const names = monsterAbilities(lobby.monster).map((id) => t(`ui.ability.${id}`)).join(' · ');
      this.monsterExtra.append(el('div', { text: t('ui.lobby.abilities', { list: names }) }), ...hunterHints(lobby.monster).map((h) => el('div', { text: h })));
    }
  }

  private block(label: string, ...content: Node[]): HTMLElement {
    return el('div.es-setting-block', null, el('div.es-label', { text: label }), ...content);
  }

  /** row: every option on one line (names end in an ellipsis when short of room, the full name in the title) */
  private options(key: keyof Setup, items: Array<{ value: string; name: string; sub?: string; disabled?: boolean }>, row = false): HTMLElement {
    const root = el('div.es-options', { role: 'group', 'data-key': key, class: row ? 'es-options is-row' : 'es-options' });
    if (row) root.style.gridTemplateColumns = `repeat(${items.length}, minmax(0, 1fr))`;
    for (const it of items) {
      const b = el('button.es-option', { type: 'button', 'data-value': it.value, 'aria-pressed': 'false', disabled: !!it.disabled, title: row ? it.name : null },
        el('span.es-option-name', { text: it.name, title: row ? it.name : null }), it.sub ? el('span.es-option-sub', { text: it.sub }) : null);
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
      // Hunt: who plays the monster is the mode's own question ("one of you plays the monster. Who?"), answered on
      // one line right under it (the left column keeps the room for the briefing: what the chosen monster can do)
      const hunt = lobby.mode === 'hunt';
      const who = hunt ? this.options('monsterPlayer', [{ value: 'random', name: t('lobby.random') }, ...lobby.players.map((p) => ({ value: p.id, name: p.name }))], true) : null;
      who?.setAttribute('aria-label', t('lobby.monster_player'));
      this.right.append(this.block(t('lobby.mode'), this.modeSeg.el, el('div.es-option-sub', { text: hunt ? t('ui.lobby.hunt_pick') : t('lobby.mode.coop.desc') }), ...(who ? [who] : [])));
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
    // a floor that needs every story note (the finale) is not even listed until they are all found
    const floors = catalog('floors', progress).filter((f) => !f.needsNotes).map((f) => choice(f, this.m.availableFloors));
    this.right.append(this.block(t('lobby.floor'), this.options('floor', floors)));
    const monsters = catalog('monsters', progress).map((mo) => choice(mo, this.m.availableMonsters));
    this.right.append(this.block(t('lobby.monster'), this.options('monster', monsters)));
    // the pickers fill the right column: the briefing goes under the player cards
    this.left.append(this.brief);
  }

  private buildSummary(): void {
    const { lobby } = this.m;
    const ro = (label: string, value: string) => this.block(label, el('div.es-readonly', { text: value }));
    this.right.append(ro(t('lobby.mode'), t(`lobby.mode.${lobby.mode}`)));
    if (lobby.mode === 'hunt') {
      const who = lobby.monsterPlayer === 'random' ? t('lobby.random') : lobby.players.find((p) => p.id === lobby.monsterPlayer)?.name ?? t('lobby.random');
      this.right.append(ro(t('lobby.monster_player'), who));
    }
    this.right.append(ro(t('lobby.floor'), unlockName('floors', lobby.floor)), ro(t('lobby.monster'), unlockName('monsters', lobby.monster)), this.brief);
  }

  // ── start / ready ──
  private canStart(): { ok: boolean; why: string } {
    const { lobby, role } = this.m;
    if (role === 'solo') return { ok: true, why: '' };
    // a round is still running for the others: the next one starts when it ends
    if (lobby.inRound) return { ok: false, why: t('ui.lobby.in_round') };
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
      this.action.classList.toggle('is-primary', !ready && !this.m.lobby.inRound);
      // while a round runs the toggle means nothing (the session clears ready when it ends): the banner explains
      this.action.disabled = !!this.m.lobby.inRound;
      // in round: the banner above the cards says it all
      this.setText(this.status, this.m.lobby.inRound ? '' : t('lobby.wait_host'));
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
