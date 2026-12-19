// First-round help: the control card, one-line contextual hints, and the "click to play" veil. The UI shows them
// whenever it is asked; the client decides WHEN (the first round, dark with the torch off, a shot objective, a chase
// near a hide spot) and keeps what a profile has seen (persist progress.seen). With { once: true } the UI checks and
// marks progress.seen itself (its own Tab hint). Numbers in ui.json help; text in ui.el.json.
import { hasString, t } from '../core/strings';
import { CONTROLS } from '../core/config';
import { el, setClass } from './dom';
import { splitPrompt } from './format';
import type { ClickToPlayHandlers } from './models';
import UI_CFG from './ui.json';

const CARD = UI_CFG.help.card;
const HINTS = UI_CFG.help.hints;

type HintDef = { keyAction?: string };
const HINT_LIST = HINTS.list as Record<string, HintDef>;

/** Strings key of a card row's label: ui.card.<action> when it exists, else the action's controls.json labelKey. */
export function cardLabelKey(action: string): string | null {
  if (hasString(`ui.card.${action}`)) return `ui.card.${action}`;
  const b = (CONTROLS.bindings as Record<string, { labelKey?: string }>)[action];
  return b?.labelKey ?? null;
}

/** The card's rows: [key label, text] pairs per row (keyOf = the label of the key bound to an action). */
export function cardRows(keyOf: (action: string) => string, rows: readonly (readonly string[])[] = CARD.rows): Array<Array<{ key: string; text: string }>> {
  return rows.map((row) => row
    .map((action) => ({ action, label: cardLabelKey(action) }))
    .filter((x): x is { action: string; label: string } => !!x.label)
    .map((x) => ({ key: keyOf(x.action), text: t(x.label) })));
}

/** Is the card (or a hint) still to be drawn, and how? 'in' (up), 'out' (fading), 'gone'. Pure. */
export function helpPhase(nowS: number, shownAt: number, holdS: number, outS: number, dismissedAt: number | null): 'in' | 'out' | 'gone' {
  const end = dismissedAt !== null ? Math.min(dismissedAt, shownAt + holdS) : shownAt + holdS;
  if (nowS < end) return 'in';
  return nowS < end + outS ? 'out' : 'gone';
}

/** A 'once' hint counts as seen only after it stayed up its whole hold (one replaced sooner comes back later). Pure. */
export function hintRead(nowS: number, shownAtS: number, holdS: number = HINTS.holdS): boolean {
  return nowS - shownAtS >= holdS;
}

/** A key cap plus its text, the way prompts are drawn ("[F] flashlight"). */
function capLine(key: string, text: string): HTMLElement {
  return el('span.es-help-pair', null, key ? el('span.es-keycap', { text: key }) : null, el('span', { text }));
}

/**
 * The control card: a few rows of key caps and what they do, at the left of the view. Fades in, stays
 * ui.json help.card.holdS; after dismissAfterS any key or mouse button sends it away (dismiss()).
 */
export class ControlCard {
  readonly el: HTMLElement;
  private shownAt = 0;
  private dismissedAt: number | null = null;
  private phase: 'in' | 'out' | 'gone' = 'in';

  constructor(keyOf: (action: string) => string, nowS: number) {
    this.el = el('div.es-help-card', { role: 'note' });
    this.el.style.setProperty('--help-in', `${CARD.inS}s`);
    this.el.style.setProperty('--help-out', `${CARD.outS}s`);
    for (const row of cardRows(keyOf)) this.el.append(el('div.es-help-row', null, ...row.map((p) => capLine(p.key, p.text))));
    this.shownAt = nowS;
  }

  /** any key or mouse button: the card goes once it has been up dismissAfterS (or at once with force) */
  dismiss(nowS: number, force = false): void {
    if (this.dismissedAt !== null) return;
    if (force || nowS - this.shownAt >= CARD.dismissAfterS) this.dismissedAt = nowS;
  }

  /** returns false once it is gone (the owner removes it) */
  tick(nowS: number): boolean {
    const p = helpPhase(nowS, this.shownAt, CARD.holdS, CARD.outS, this.dismissedAt);
    if (p !== this.phase) { this.phase = p; setClass(this.el, 'is-out', p !== 'in'); }
    return p !== 'gone';
  }
}

/** Strings key and key action of a hint id, or null when ui.json or the strings do not know it. */
export function hintDef(id: string): { key: string; keyAction?: string } | null {
  const d = HINT_LIST[id];
  if (!d || !hasString(`ui.hint.${id}`)) return null;
  return { key: `ui.hint.${id}`, keyAction: d.keyAction };
}

/** One contextual hint line at the bottom of the view; a new hint replaces the one showing. */
export class HintLine {
  readonly el = el('div.es-help-hint', { role: 'status', 'aria-live': 'polite', hidden: true });
  private shownAt = 0;
  private phase: 'in' | 'out' | 'gone' = 'gone';
  id: string | null = null;

  /** when the line on screen was shown (seconds, the clock show() was given) */
  get since(): number { return this.shownAt; }

  constructor() {
    this.el.style.setProperty('--help-in', `${HINTS.inS}s`);
    this.el.style.setProperty('--help-out', `${HINTS.outS}s`);
  }

  show(id: string, text: string, nowS: number): void {
    this.id = id;
    const { key, rest } = splitPrompt(text);
    this.el.replaceChildren(capLine(key ?? '', rest));
    this.el.hidden = false;
    this.el.classList.remove('is-out');
    // restart the fade-in
    this.el.classList.remove('is-on');
    void this.el.offsetWidth;
    this.el.classList.add('is-on');
    this.shownAt = nowS;
    this.phase = 'in';
  }

  tick(nowS: number): void {
    if (this.phase === 'gone') return;
    const p = helpPhase(nowS, this.shownAt, HINTS.holdS, HINTS.outS, null);
    if (p === this.phase) return;
    this.phase = p;
    setClass(this.el, 'is-out', p === 'out');
    if (p === 'gone') { this.el.hidden = true; this.id = null; }
  }

  clear(): void { this.phase = 'gone'; this.el.hidden = true; this.id = null; }
}

/**
 * "Click to play" over the round: the mouse is not captured yet. One click anywhere closes it and calls play()
 * inside that click (a user gesture: the client asks for the pointer lock there). Never the pause menu. Esc is
 * offered (and works) only when the caller gives h.menu: the veil closes and menu() runs.
 */
export class ClickToPlay {
  readonly el: HTMLElement;
  private offEsc: (() => void) | null = null;
  constructor(h: ClickToPlayHandlers, close: () => void) {
    const menu = h.menu;
    this.el = el('div.es-play', { role: 'button', tabindex: '0', 'aria-label': t('ui.play.click') },
      el('div.es-play-box', null, el('div.es-play-title', { text: t('ui.play.click') }), menu ? el('div.es-play-sub', { text: t('ui.play.esc') }) : null));
    const go = (e: Event) => { e.preventDefault(); close(); h.play(); };
    this.el.addEventListener('click', go);
    this.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') go(e); });
    if (menu) {
      // window, capture: nothing has the focus while the veil is up, and the round must not see this Esc too
      const onEsc = (e: KeyboardEvent) => {
        if (e.code !== 'Escape' || e.repeat) return;
        e.preventDefault(); e.stopImmediatePropagation();
        close(); menu.call(h);
      };
      addEventListener('keydown', onEsc, true);
      this.offEsc = () => removeEventListener('keydown', onEsc, true);
    }
  }

  dispose(): void { this.offEsc?.(); this.offEsc = null; }
}
