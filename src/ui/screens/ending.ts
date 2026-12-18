// The true ending: notes.el.json finale.ending, one line at a time, white on black with slow fades; then the title
// card; then the credits (the UI opens them when this screen reports it is finished). Click or any key (not Esc)
// moves on once a line has been readable for ui.json ending.minShownS; Esc goes straight to the credits.
import { t } from '../../core/strings';
import { el } from '../dom';
import { FINALE } from '../catalog';
import type { Screen } from './common';
import UI_CFG from '../ui.json';

export type EndingCfg = typeof UI_CFG.ending;

/** How long line `text` stays fully visible: a base plus a little per character (long lines are read slower). */
export function holdSeconds(text: string, cfg: EndingCfg = UI_CFG.ending): number {
  return cfg.holdBaseS + cfg.holdPerCharS * [...text].length;
}

/** The natural timeline (no skipping), seconds from the screen opening: each line's fade-in start and fade-out end. */
export function endingSchedule(lines: readonly string[], cfg: EndingCfg = UI_CFG.ending): Array<{ text: string; inAt: number; outAt: number; endAt: number }> {
  const out: Array<{ text: string; inAt: number; outAt: number; endAt: number }> = [];
  let at = cfg.firstDelayS;
  for (const text of lines) {
    const outAt = at + cfg.fadeInS + holdSeconds(text, cfg);
    const endAt = outAt + cfg.fadeOutS;
    out.push({ text, inAt: at, outAt, endAt });
    at = endAt + cfg.gapS;
  }
  return out;
}

/** Fade-out of a line the player skipped: a fraction of the normal fade, never under skipFadeMinS nor over fadeOutS. */
export function skipFadeSeconds(cfg: EndingCfg = UI_CFG.ending): number {
  return Math.min(cfg.fadeOutS, Math.max(cfg.skipFadeMinS, cfg.fadeOutS * cfg.skipFadeFrac));
}

type Phase = 'wait' | 'in' | 'hold' | 'out' | 'title' | 'finished';

export class EndingScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private line = el('p.es-ending-line', { 'aria-live': 'polite' });
  private title: HTMLElement;
  private hint = el('div.es-ending-hint', { text: t('ui.ending.hint') });
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private i = -1;
  private phase: Phase = 'wait';
  private shownAt = 0;
  private readonly cfg: EndingCfg;
  /** every line shown, with the time it started fading in (ms since open), for tests */
  readonly log: Array<{ i: number; at: number }> = [];
  private readonly t0 = performance.now();

  /**
   * lines: the ending text (default notes.el.json finale.ending). timeScale < 1 shortens every duration (sandbox
   * and tests only). onFinished: the UI opens the credits.
   */
  constructor(private lines: readonly string[], private onFinished: () => void, timeScale = 1) {
    const k = Math.max(0.01, timeScale);
    const c = UI_CFG.ending;
    this.cfg = { ...c, firstDelayS: c.firstDelayS * k, fadeInS: c.fadeInS * k, holdBaseS: c.holdBaseS * k, holdPerCharS: c.holdPerCharS * k, fadeOutS: c.fadeOutS * k, gapS: c.gapS * k, titleHoldS: c.titleHoldS * k, hintAfterS: c.hintAfterS * k, minShownS: c.minShownS * k, skipFadeMinS: c.skipFadeMinS * k };
    const titleText = el('div.es-ending-name');
    // the main menu's title, with the same dead letter
    [...t('menu.title')].forEach((ch, idx) => titleText.append(el('span', { text: ch, class: idx === UI_CFG.menu.deadLetter ? 'is-dead' : '' })));
    this.title = el('div.es-ending-title', { 'aria-hidden': 'true' }, titleText, el('div.es-ending-sub', { text: FINALE.title }), el('p.es-ending-thanks', { text: t('ui.ending.thanks') }));
    this.hint.hidden = true;
    this.el = el('div.es-screen.es-ending', { tabindex: '-1' }, this.line, this.title, this.hint);
    this.el.style.setProperty('--fade-in', `${this.cfg.fadeInS}s`);
    this.el.style.setProperty('--fade-out', `${this.cfg.fadeOutS}s`);
    this.el.addEventListener('click', () => this.advance());
    this.focus = this.el;
    this.after(this.cfg.firstDelayS, () => this.next());
    this.hintTimer = setTimeout(() => { this.hint.hidden = false; }, (this.cfg.firstDelayS + this.cfg.hintAfterS) * 1000);
  }

  /** Esc: straight to the credits */
  onEsc(): void { this.finish(); }

  /** any key but Esc moves on (keys only while this screen is open) */
  onKey(e: KeyboardEvent): void {
    if (e.code === 'Escape' || e.repeat) return;
    this.advance();
  }

  get state(): { index: number; phase: Phase; count: number } { return { index: this.i, phase: this.phase, count: this.lines.length }; }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.timer = null; this.hintTimer = null;
  }

  private after(s: number, fn: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; fn(); }, s * 1000);
  }

  private next(): void {
    this.i++;
    if (this.i >= this.lines.length) { this.showTitle(); return; }
    const text = this.lines[this.i];
    this.line.textContent = text;
    this.line.dataset.i = String(this.i);
    this.line.classList.remove('is-out');
    this.line.classList.add('is-in');
    this.phase = 'in';
    this.shownAt = performance.now();
    this.log.push({ i: this.i, at: Math.round(this.shownAt - this.t0) });
    this.after(this.cfg.fadeInS, () => {
      this.phase = 'hold';
      this.after(holdSeconds(text, this.cfg), () => this.fadeOut(this.cfg.fadeOutS));
    });
  }

  private fadeOut(seconds: number): void {
    this.phase = 'out';
    this.line.style.setProperty('--fade-out', `${seconds}s`);
    this.line.classList.remove('is-in');
    this.line.classList.add('is-out');
    this.after(seconds + this.cfg.gapS, () => { this.line.style.removeProperty('--fade-out'); this.next(); });
  }

  private showTitle(): void {
    this.phase = 'title';
    this.line.textContent = '';
    this.title.classList.add('is-in');
    this.after(this.cfg.fadeInS + this.cfg.titleHoldS, () => this.finish());
  }

  /** click / key: the current line leaves early (once readable); during the title card, on to the credits */
  private advance(): void {
    if (this.phase === 'title') { this.finish(); return; }
    if (this.phase !== 'in' && this.phase !== 'hold') return;
    if (performance.now() - this.shownAt < this.cfg.minShownS * 1000) return;
    this.fadeOut(skipFadeSeconds(this.cfg));
  }

  private finish(): void {
    if (this.phase === 'finished') return;
    this.phase = 'finished';
    this.dispose();
    this.onFinished();
  }
}

export function endingLines(): readonly string[] { return FINALE.ending; }
