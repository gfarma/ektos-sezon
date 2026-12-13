// Settings: Controls (mouse + rebindable keys), Audio, Video, Network. Every change is saved through
// persist/store immediately and then reported with h.change(settings) so the client applies it live.
// Ownership: the screen edits only its own private copy. The object passed in is never touched, and every object
// handed to h.change() is a fresh one the screen never edits again (the client may keep it and diff against it).
import { t } from '../../core/strings';
import { CONTROLS, QUALITY } from '../../core/config';
import { el } from '../dom';
import { emblem } from '../emblem';
import { keyLabel } from '../format';
import {
  FIXED_ACTIONS, MAX_KEYS_PER_ACTION, QUALITY_SETTINGS, RANGES, VOLUME_BUSES, defaultBindings, loadSettings, saveSettings,
  type QualitySetting, type Settings,
} from '../../persist/store';
import type { SettingsHandlers, SettingsModel, SettingsTab } from '../models';
import { calibratedLevel } from './menus';
import { backButton, button, page, range, screen, seg, type Screen } from './common';
import UI_CFG from '../ui.json';

const TABS: SettingsTab[] = ['controls', 'audio', 'video', 'network'];

type Bindings = typeof CONTROLS.bindings;
function actionLabel(action: string): string {
  const b = (CONTROLS.bindings as Record<string, { labelKey: string }>)[action];
  return b ? t(b.labelKey) : action;
}

/** Map a DOM mouse button to the binding code. */
function mouseCode(button: number): string { return `Mouse${button}`; }

export class SettingsScreen implements Screen {
  readonly el: HTMLElement;
  focus: HTMLElement | null = null;
  private s: Settings;
  private tab: SettingsTab;
  private tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  private panel = el('div.es-rows.es-scroll', { role: 'tabpanel' });
  private bindNote: HTMLElement | null = null;
  private capture: { action: string; slot: number; btn: HTMLButtonElement } | null = null;
  private removeCapture: (() => void) | null = null;

  constructor(private m: SettingsModel, private h: SettingsHandlers, private setCapturing: (on: boolean) => void) {
    this.s = structuredClone(m.settings);
    this.tab = m.tab ?? 'controls';
    const tabs = el('div.es-tabs', { role: 'tablist' });
    for (const id of TABS) {
      const b = el('button.es-tab', { type: 'button', role: 'tab', 'data-tab': id, text: t(`settings.tab.${id}`) });
      b.addEventListener('click', () => this.show(id));
      this.tabButtons.set(id, b);
      tabs.append(b);
    }
    const back = backButton(() => this.close());
    this.el = screen(page({ title: t('settings.title'), body: el('div.es-settings-body', null, tabs, this.panel), foot: [back] }));
    this.focus = this.tabButtons.get(this.tab) ?? null;
    this.show(this.tab);
  }

  onEsc(): void { if (!this.capture) this.close(); }

  dispose(): void { this.endCapture(); }

  private close(): void { this.endCapture(); this.h.close(); }

  private save(): void {
    saveSettings(this.s);
    this.s = loadSettings(); // private working copy
    this.h.change(loadSettings()); // a separate object for the client
  }

  private show(tab: SettingsTab): void {
    this.endCapture();
    this.tab = tab;
    for (const [id, b] of this.tabButtons) b.setAttribute('aria-selected', String(id === tab));
    this.panel.textContent = '';
    this.panel.dataset.tab = tab;
    ({ controls: () => this.controls(), audio: () => this.audio(), video: () => this.video(), network: () => this.network() })[tab]();
  }

  private row(label: string, control: Node, help?: string): HTMLElement {
    return el('div.es-row', null, el('div.es-row-label', { text: label }), control, help ? el('div.es-row-help', { text: help }) : null);
  }

  private yesNo(value: boolean, onPick: (v: boolean) => void): HTMLElement {
    return seg<'yes' | 'no'>([{ value: 'yes', label: t('settings.yes') }, { value: 'no', label: t('settings.no') }], value ? 'yes' : 'no', (v) => onPick(v === 'yes')).el;
  }

  // ───────────── Controls ─────────────
  private controls(): void {
    const [smin, smax, sstep] = RANGES.sensitivity;
    const [fmin, fmax, fstep] = RANGES.fov;
    this.panel.append(
      el('div.es-group-title', { text: t('settings.mouse') }),
      this.row(t('settings.sensitivity'), range({ value: this.s.sensitivity, min: smin, max: smax, step: sstep, label: t('settings.sensitivity'), format: (v) => `×${v.toFixed(2)}`, onInput: (v) => { this.s.sensitivity = v; this.save(); } }).el),
      this.row(t('settings.invert_y'), this.yesNo(this.s.invertY, (v) => { this.s.invertY = v; this.save(); })),
      this.row(t('settings.fov'), range({ value: this.s.fov, min: fmin, max: fmax, step: fstep, label: t('settings.fov'), format: (v) => t('settings.fov_value', { n: Math.round(v) }), onInput: (v) => { this.s.fov = v; this.save(); } }).el),
    );
    const head = el('div.es-group-title', { style: 'display:flex;justify-content:space-between;align-items:baseline' },
      el('span', { text: t('settings.keys') }),
      button(t('settings.bind.reset'), () => { this.s.bindings = defaultBindings(); this.save(); this.show('controls'); }, 'is-quiet'));
    this.bindNote = el('div.es-bind-note', { role: 'status', text: t('settings.bind.help') });
    this.panel.append(head, this.bindNote);
    const listed = new Set<string>();
    const groups = UI_CFG.controlGroups.map((g) => ({ title: t(g.key), actions: g.actions.filter((a) => a in CONTROLS.bindings) }));
    for (const g of groups) g.actions.forEach((a) => listed.add(a));
    const rest = Object.keys(CONTROLS.bindings as Bindings).filter((a) => !listed.has(a));
    if (rest.length) groups[groups.length - 1].actions.push(...rest);
    for (const g of groups) {
      this.panel.append(el('div.es-group-title', { text: g.title }));
      const grid = el('div.es-binds');
      for (const action of g.actions) grid.append(this.bindRow(action));
      this.panel.append(grid);
    }
  }

  private bindRow(action: string): HTMLElement {
    const fixed = FIXED_ACTIONS.includes(action);
    const row = el('div.es-bind', { 'data-action': action }, el('span.es-bind-name', { text: actionLabel(action) }));
    for (let slot = 0; slot < MAX_KEYS_PER_ACTION; slot++) {
      const code = this.s.bindings[action]?.[slot] ?? '';
      const btn = el('button.es-key', { type: 'button', 'data-slot': slot, 'data-code': code, text: code ? keyLabel(code) : '—' });
      if (!code) btn.classList.add('is-empty');
      if (fixed) { btn.classList.add('is-fixed'); btn.disabled = true; btn.title = t('settings.bind.fixed'); if (!code) btn.hidden = true; }
      else btn.addEventListener('click', (e) => { e.stopPropagation(); this.beginCapture(action, slot, btn); });
      row.append(btn);
    }
    return row;
  }

  private beginCapture(action: string, slot: number, btn: HTMLButtonElement): void {
    this.endCapture();
    this.capture = { action, slot, btn };
    this.setCapturing(true);
    btn.classList.add('is-capturing');
    btn.textContent = t('settings.bind.press');
    const stop = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); };
    const onKey = (e: KeyboardEvent) => {
      stop(e);
      if (e.repeat) return;
      if (e.code === 'Escape') { this.endCapture(); this.refreshBinds(); return; }
      if (e.code === 'Backspace' || e.code === 'Delete') { this.assign(action, slot, null); return; }
      if (!e.code) return;
      this.assign(action, slot, e.code);
    };
    const onMouse = (e: MouseEvent) => { stop(e); this.removeCapture?.(); this.swallowMouseTail(); this.assign(action, slot, mouseCode(e.button)); };
    const swallow = (e: Event) => stop(e);
    // Capture phase on window: the game's own listeners never see the key being bound. Attached synchronously:
    // we are inside the click that opened the capture, which has already passed the window capture phase.
    // (A setTimeout here is starved by fast input: Chrome runs input tasks before timers.)
    const mouseTypes = ['mouseup', 'click', 'auxclick', 'contextmenu'];
    addEventListener('keydown', onKey, true);
    addEventListener('keyup', swallow, true);
    addEventListener('mousedown', onMouse, true);
    for (const tp of mouseTypes) addEventListener(tp, swallow, true);
    this.removeCapture = () => {
      removeEventListener('keydown', onKey, true);
      removeEventListener('keyup', swallow, true);
      removeEventListener('mousedown', onMouse, true);
      for (const tp of mouseTypes) removeEventListener(tp, swallow, true);
      this.removeCapture = null;
    };
  }

  /** After a mouse button was bound, its mouseup/click/contextmenu must not reach the page either. */
  private swallowMouseTail(): void {
    const types = ['mouseup', 'click', 'auxclick', 'contextmenu'];
    const stop = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); };
    const done = () => {
      for (const tp of types) removeEventListener(tp, stop, true);
      removeEventListener('mousedown', done, true);
      clearTimeout(timer);
    };
    for (const tp of types) addEventListener(tp, stop, true);
    addEventListener('mousedown', done, true); // the next real press ends it
    const timer = setTimeout(done, UI_CFG.bindTailMs);
  }

  private endCapture(): void {
    this.removeCapture?.();
    this.removeCapture = null;
    if (this.capture) this.capture.btn.classList.remove('is-capturing');
    this.capture = null;
    this.setCapturing(false);
  }

  /** Put code in action's slot (null clears it). A code used elsewhere moves here and that action gets the old code. */
  private assign(action: string, slot: number, code: string | null): void {
    const b = this.s.bindings;
    const keys = [...(b[action] ?? [])];
    const old = keys[slot] ?? null;
    let note = t('settings.bind.help');
    if (code === null) {
      if (keys.filter(Boolean).length <= 1) { this.endCapture(); this.refreshBinds(); return; } // keep at least one key
      keys.splice(slot, 1);
    } else {
      const self = keys.indexOf(code);
      if (self >= 0 && self !== slot) { if (old) keys[self] = old; else keys.splice(self, 1); }
      for (const [other, okeys] of Object.entries(b)) {
        if (other === action) continue;
        const j = okeys.indexOf(code);
        if (j < 0) continue;
        if (FIXED_ACTIONS.includes(other)) { this.endCapture(); this.refreshBinds(); return; }
        const next = [...okeys];
        if (old) next[j] = old; else next.splice(j, 1);
        if (!next.length) { // never leave an action without a key: say where it is needed instead
          this.endCapture();
          this.refreshBinds();
          if (this.bindNote) this.bindNote.textContent = t('settings.bind.needed', { key: keyLabel(code), action: actionLabel(other) });
          return;
        }
        b[other] = [...new Set(next)];
        note = t('settings.bind.moved', { key: keyLabel(code), action: actionLabel(other) });
      }
      if (slot >= keys.length) keys.push(code); else keys[slot] = code;
    }
    b[action] = keys.filter(Boolean).slice(0, MAX_KEYS_PER_ACTION);
    this.endCapture();
    this.save();
    this.refreshBinds();
    if (this.bindNote) this.bindNote.textContent = note;
  }

  private refreshBinds(): void {
    this.panel.querySelectorAll<HTMLElement>('.es-bind').forEach((row) => {
      const action = row.dataset.action!;
      row.replaceWith(this.bindRow(action));
    });
  }

  // ───────────── Audio ─────────────
  private audio(): void {
    const [min, max, step] = RANGES.volume;
    for (const bus of VOLUME_BUSES) {
      this.panel.append(this.row(t(`settings.vol.${bus}`), range({
        value: this.s.volumes[bus], min, max, step, label: t(`settings.vol.${bus}`), format: (v) => `${Math.round(v * 100)}%`,
        onInput: (v) => { this.s.volumes[bus] = v; this.save(); },
      }).el));
    }
  }

  // ───────────── Video ─────────────
  private video(): void {
    const qLabel = (q: QualitySetting) => (q === 'auto' ? t('settings.quality.auto') : t((QUALITY as unknown as Record<string, { labelKey: string }>)[q].labelKey));
    const q = seg<QualitySetting>(QUALITY_SETTINGS.map((v) => ({ value: v, label: qLabel(v) })), this.s.quality, (v) => { this.s.quality = v; this.save(); });
    const detected = this.m.detectedQuality ? t('settings.quality.detected', { q: qLabel(this.m.detectedQuality) }) : undefined;
    this.panel.append(this.row(t('settings.quality'), q.el, [detected, t('settings.quality.help')].filter(Boolean).join(' ')));
    const [bmin, bmax, bstep] = RANGES.brightness;
    const mini = emblem({ mode: 'fill' });
    mini.classList.add('es-mini-emblem');
    const paint = (g: number) => { const v = Math.round(calibratedLevel(g) * 255); mini.style.color = `rgb(${v},${v},${v})`; };
    paint(this.s.brightness);
    const br = range({ value: this.s.brightness, min: bmin, max: bmax, step: bstep, label: t('settings.brightness'), format: (v) => v.toFixed(2), onInput: (v) => { this.s.brightness = v; paint(v); this.save(); } });
    const brRow = el('div.es-quality-row', null, br.el, mini, this.h.calibrate ? button(t('settings.calibrate'), () => this.h.calibrate?.(), 'is-quiet') : null);
    this.panel.append(this.row(t('settings.brightness'), brRow));
    this.panel.append(this.row(t('settings.fps'), this.yesNo(this.s.showFps, (v) => { this.s.showFps = v; this.save(); })));
  }

  // ───────────── Network ─────────────
  private network(): void {
    this.panel.append(el('div.es-group-title', { text: t('settings.turn.title') }), el('p.es-lede', { text: t('settings.turn.help') }));
    const warn = el('div.es-error-line');
    const field = (key: 'url' | 'user' | 'pass', type: string, placeholder = '') => {
      const input = el('input.es-input.is-mono', { type, value: this.s.turn[key], placeholder, autocomplete: 'off', spellcheck: 'false', 'data-field': key, 'aria-label': t(`settings.turn.${key}`) });
      input.addEventListener('change', () => {
        this.s.turn[key] = input.value.trim();
        this.save();
        if (key === 'url') warn.textContent = this.s.turn.url && !/^turns?:/i.test(this.s.turn.url) ? t('settings.turn.bad_url') : '';
      });
      return input;
    };
    this.panel.append(
      this.row(t('settings.turn.url'), el('div.es-turn-field', null, field('url', 'text', t('settings.turn.url_placeholder')), warn)),
      this.row(t('settings.turn.user'), el('div.es-turn-field', null, field('user', 'text'))),
      this.row(t('settings.turn.pass'), el('div.es-turn-field', null, field('pass', 'password'))),
    );
  }
}
