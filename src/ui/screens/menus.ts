// Main menu, profile picker, join dialog, brightness calibration, loading, pause, error, credits.
import { hasString, t } from '../../core/strings';
import { el } from '../dom';
import { emblem } from '../emblem';
import { outfitFigure } from '../figure';
import { extractJoinCode, points, tn } from '../format';
import { catalog } from '../catalog';
import { loadLicences, summarise, type LicenceRow } from '../licenses';
import { NAME_MAX, RANGES, loadSettings, sanitizeName, saveProfile, saveSettings } from '../../persist/store';
import type {
  BackHandler, BrightnessHandlers, ErrorHandlers, JoinHandlers, MainMenuHandlers, MainMenuModel, PauseHandlers, PauseModel,
  ProfileHandlers, ProfileModel,
} from '../models';
import { backButton, button, page, range, screen, type Screen } from './common';
import UI_CFG from '../ui.json';
import CREDITS from '../credits.json';
import NET from '../../net/net.json';
import { HUNT_MIN_PLAYERS } from './lobby';

// ───────────────────────────── main menu ─────────────────────────────

export function mainMenuScreen(h: MainMenuHandlers, m: MainMenuModel | null): Screen {
  const title = el('h1.es-title', { 'aria-label': t('menu.title') });
  [...t('menu.title')].forEach((ch, i) => {
    const span = el('span', { 'aria-hidden': 'true', text: ch });
    if (i === UI_CFG.menu.deadLetter) span.className = 'is-dead';
    title.append(span);
  });
  const brand = el('div.es-brand', null, emblem({ mode: 'fill' }), title, el('p.es-subtitle', { text: t('menu.subtitle') }));
  const hint = el('div.es-menu-hint');
  const items: Array<[string, (() => void) | undefined, boolean] | null> = [
    ['solo', h.solo, false], ['host', h.host, false], ['join', h.join, false], null,
    ['unlocks', h.unlocks, true], ['archive', h.archive, true], ['settings', h.settings, true], ['credits', h.credits, true],
  ];
  const ledger = el('ul.es-ledger');
  let first: HTMLElement | null = null;
  for (const it of items) {
    if (!it) { ledger.append(el('li.es-ledger-gap', { 'aria-hidden': 'true' })); continue; }
    const [id, fn, minor] = it;
    const b = el('button', { type: 'button', class: `es-ledger-item${minor ? ' is-minor' : ''}`, text: t(`menu.${id}`), 'data-id': id });
    const showHint = () => { hint.textContent = t(`menu.hint.${id}`); };
    b.addEventListener('mouseenter', showHint);
    b.addEventListener('focus', showHint);
    b.addEventListener('click', () => fn?.());
    first ??= b;
    ledger.append(el('li', null, b));
  }
  const left = el('div.es-menu-left', null, brand, ledger, hint);
  const right = el('div.es-menu-right');
  if (m) {
    const guestName = el('div.es-guest-name', { text: m.name || t('menu.guest') });
    const change = h.profile ? el('button.es-link', { type: 'button', text: t('menu.profile') }) : null;
    change?.addEventListener('click', () => h.profile?.());
    right.append(el('div.es-guest', null, outfitFigure(m.outfit), guestName,
      el('div.es-guest-points', { text: t('menu.points', { points: points(m.points) }) }), change ?? el('span')));
  }
  return { el: screen(el('div.es-menu', null, left, right)), focus: first };
}

// ───────────────────────────── profile picker ─────────────────────────────

export function profileScreen(m: ProfileModel, h: ProfileHandlers): Screen {
  let outfit = m.profile.outfit;
  const preview = el('div.es-profile-preview', null, outfitFigure(outfit));
  // no maxlength attribute: the browser would cut before the whitespace clean-up (pasted "  a   b  " lost letters)
  const input = el('input.es-input', { type: 'text', placeholder: t('ui.profile.name_placeholder'), autocomplete: 'off', spellcheck: 'false', value: m.profile.name, id: 'es-name' });
  const err = el('div.es-error-line');
  const tiles = el('div.es-tiles', { role: 'group', 'aria-label': t('ui.profile.outfit') });
  for (const o of catalog('outfits', m.progress)) {
    const tile = el('button.es-tile', { type: 'button', 'aria-pressed': String(o.id === outfit), 'data-id': o.id, title: o.owned ? o.name : t('ui.profile.outfit_locked', { cost: points(o.cost) }) },
      outfitFigure(o.id), el('span.es-tile-name', { text: o.name }), o.owned ? null : el('span.es-tile-sub', { text: t('ui.cost', { cost: points(o.cost) }) }));
    if (!o.owned) { tile.classList.add('is-locked'); tile.setAttribute('aria-disabled', 'true'); }
    tile.addEventListener('click', () => {
      if (!o.owned) return;
      outfit = o.id;
      tiles.querySelectorAll('.es-tile').forEach((x) => x.setAttribute('aria-pressed', String((x as HTMLElement).dataset.id === outfit)));
      preview.replaceChildren(outfitFigure(outfit));
    });
    tiles.append(tile);
  }
  const save = button(t('ui.profile.save'), () => submit(), 'is-primary');
  const submit = () => {
    const name = sanitizeName(input.value);
    if (!name) { err.textContent = t('ui.profile.name_needed'); input.focus(); return; }
    const profile = { name, outfit, gear: m.profile.gear };
    saveProfile(profile);
    h.save(profile);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  input.addEventListener('input', () => {
    // normalise while typing (no leading or doubled spaces), then cap at NAME_MAX characters
    const v = [...input.value.replace(/^\s+/, '').replace(/\s{2,}/g, ' ')].slice(0, NAME_MAX).join('');
    if (v !== input.value) input.value = v;
    if (err.textContent && sanitizeName(v)) err.textContent = '';
  });
  const form = el('div.es-profile-form', null,
    el('div.es-field', null, el('label', { for: 'es-name', text: t('ui.profile.name') }), input, err),
    el('div.es-field', null, el('div.es-label', { text: t('ui.profile.outfit') }), tiles));
  const foot = [h.cancel && !m.first ? button(t('ui.cancel'), () => h.cancel?.()) : null, save].filter((x): x is HTMLButtonElement => !!x);
  const body = el('div.es-profile', null, preview, form);
  return {
    el: screen(page({ title: m.first ? t('ui.profile.title_first') : t('ui.profile.title'), body, foot })),
    focus: input,
    onEsc: !m.first && h.cancel ? () => h.cancel?.() : undefined,
  };
}

// ───────────────────────────── join ─────────────────────────────

export function joinScreen(code: string, h: JoinHandlers): Screen {
  const input = el('input.es-input.is-mono', { type: 'text', placeholder: t('lobby.join.placeholder'), autocomplete: 'off', spellcheck: 'false', value: code, id: 'es-join', 'aria-label': t('lobby.join.title') });
  const err = el('div.es-error-line', { role: 'alert' });
  const submit = () => {
    const raw = extractJoinCode(input.value);
    const norm = h.normalize ? h.normalize(raw) : raw.trim() || null;
    if (!norm) { err.textContent = t('lobby.join.bad'); input.focus(); input.select(); return; }
    err.textContent = '';
    h.submit(norm);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  input.addEventListener('input', () => { err.textContent = ''; });
  const dialog = el('div.es-dialog', null,
    el('h1.es-h1', { text: t('lobby.join.title') }),
    el('p.es-lede', { text: t('lobby.join.help') }),
    input, err,
    el('div.es-dialog-foot', null, button(t('ui.back'), () => h.cancel()), button(t('lobby.join.go'), submit, 'is-primary')));
  return { el: screen(dialog), focus: input, onEsc: () => h.cancel() };
}

// ───────────────────────────── brightness ─────────────────────────────

/**
 * Displayed sRGB value of something shown at sRGB `level` once brightness gamma g is applied: out = level^(1/g) on
 * sRGB-encoded values, the curve render/effects/grade.ts applies (pow on linearToSrgb(c), then back to linear for
 * the output encode). Checked against the real PostChain by rendering and reading pixels (see the ui report).
 */
export function calibratedLevel(gamma: number, level: number = UI_CFG.brightness.symbolLevel): number {
  return Math.pow(level, 1 / gamma);
}

export function brightnessScreen(gamma: number, h: BrightnessHandlers): Screen {
  const [min, max, step] = RANGES.brightness;
  const start = Math.min(max, Math.max(min, gamma));
  let g = start;
  const mark = emblem({ mode: 'fill' });
  const paint = () => {
    const v = Math.round(calibratedLevel(g) * 255);
    mark.style.color = `rgb(${v}, ${v}, ${v})`;
    mark.dataset.level = String(v);
  };
  paint();
  const slider = range({
    value: g, min, max, step, label: t('ui.brightness.slider'), format: (v) => v.toFixed(2),
    onInput: (v) => { g = v; paint(); h.change(v); },
  });
  const done = button(t('ui.brightness.done'), () => {
    const s = loadSettings();
    s.brightness = g; s.calibrated = true;
    saveSettings(s);
    h.done(g);
  }, 'is-primary');
  // Leaving without saving: only once a calibration exists (the first launch must confirm one). The preview goes back
  // to the starting value; without a cancel handler the client gets done(start), which is what is stored.
  const canLeave = !!h.cancel || loadSettings().calibrated;
  const leave = () => {
    h.change(start);
    if (h.cancel) h.cancel(); else h.done(start);
  };
  const cancel = canLeave ? button(t('ui.cancel'), leave) : null;
  const body = el('div.es-bright', null,
    el('p.es-bright-help', { text: t('ui.brightness.help') }),
    mark, slider.el, el('div.es-bright-actions', null, cancel, done),
    el('p.es-bright-note', { text: t('ui.brightness.note') }));
  return { el: screen(body, { scan: false }), focus: slider.input, onEsc: canLeave ? leave : undefined };
}

// ───────────────────────────── loading ─────────────────────────────

export class LoadingScreen implements Screen {
  readonly el: HTMLElement;
  private step = el('div.es-loading-step');
  private fill = el('div.es-loading-fill');
  private pct = el('span.es-mono');
  private flavour = el('div.es-loading-flavour');
  private lines: string[] = [];
  private idx = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastPct = -1;

  /** solo: the flavour lines about teammates (ui.json loading.coopOnly) are left out */
  constructor(solo = false) {
    const coopOnly: readonly number[] = UI_CFG.loading.coopOnly;
    for (let i = 1; hasString(`ui.loading.flavour.${i}`); i++) if (!(solo && coopOnly.includes(i))) this.lines.push(t(`ui.loading.flavour.${i}`));
    this.idx = Math.floor(Math.random() * Math.max(1, this.lines.length));
    this.flavour.textContent = this.lines[this.idx] ?? '';
    const box = el('div.es-loading', null, emblem({ mode: 'line' }), this.step,
      el('div.es-loading-bar', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, this.fill),
      el('div.es-loading-meta', null, el('span', { text: t('ui.loading.title') }), this.pct),
      this.flavour);
    this.el = screen(box);
    this.timer = setInterval(() => this.rotate(), UI_CFG.loading.flavourEveryS * 1000);
  }

  update(f01: number, labelKey: string): void {
    const p = Math.round(Math.max(0, Math.min(1, f01)) * 100);
    if (p !== this.lastPct) {
      this.lastPct = p;
      this.fill.style.transform = `scaleX(${p / 100})`;
      this.pct.textContent = `${p}%`;
      this.fill.parentElement?.setAttribute('aria-valuenow', String(p));
    }
    const label = t(labelKey);
    if (this.step.textContent !== label) this.step.textContent = label;
  }

  private rotate(): void {
    if (this.lines.length < 2) return;
    this.flavour.classList.add('is-out');
    setTimeout(() => {
      this.idx = (this.idx + 1) % this.lines.length;
      this.flavour.textContent = this.lines[this.idx];
      this.flavour.classList.remove('is-out');
    }, 500);
  }

  dispose(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

// ───────────────────────────── pause ─────────────────────────────

export function pauseScreen(h: PauseHandlers, m: PauseModel): Screen {
  const warn = el('div.es-pause-warn');
  let armed = false;
  const leave = el('button.es-ledger-item', { type: 'button', text: t('ui.pause.leave') });
  leave.addEventListener('click', () => {
    if (!m.host || m.solo || armed) { h.leave(); return; }
    armed = true;
    warn.textContent = t('ui.pause.leave_host');
    leave.textContent = t('ui.pause.confirm');
  });
  const item = (text: string, fn: () => void) => {
    const b = el('button.es-ledger-item', { type: 'button', text });
    b.addEventListener('click', fn);
    return el('li', null, b);
  };
  const resume = item(t('ui.pause.resume'), () => h.resume());
  const box = el('div.es-pause', null,
    el('h1.es-h1', { text: t('ui.pause.title') }),
    // solo: the client stopped the Sim (session.setPaused); together: the round goes on without you
    el('p', { class: `es-lede es-pause-state${m.solo ? ' is-paused' : ' is-live'}`, text: t(m.solo ? 'ui.pause.solo' : 'ui.pause.live') }),
    el('ul.es-ledger', null, resume, item(t('ui.pause.settings'), () => h.settings()), el('li', null, leave)),
    warn);
  return { el: screen(box, { veil: true, scan: false }), focus: resume.firstElementChild as HTMLElement };
}

// ───────────────────────────── error ─────────────────────────────

/**
 * The player reads the Greek title and body only. The raw code ('room_full') is for us: it sits on the box as
 * data-code always (tests), and is printed under the text only with debug (?debug=1, UI.debug).
 */
export function errorScreen(key: string, h: ErrorHandlers, params: Record<string, string | number> = {}, debug = false): Screen {
  const code = key.startsWith('err.') ? key.slice(4) : key;
  const base = hasString(`err.${code}`) ? `err.${code}` : 'err.unknown';
  // numbers some error texts name come from the config that enforces them (room size, the Hunt minimum)
  const p = { max: NET.maxPlayers, min: HUNT_MIN_PLAYERS, ...params };
  const back = button(t('err.back'), () => h.back(), 'is-primary');
  const actions = el('div.es-error-actions', null, back,
    h.retry ? button(t('err.retry'), () => h.retry?.()) : null,
    h.settings ? button(t('err.settings'), () => h.settings?.()) : null);
  const box = el('div.es-error', { role: 'alert', 'data-code': code },
    el('h1.es-h1', { text: t(`${base}.title`, p) }),
    el('p.es-error-body', { text: t(base, p) }),
    debug ? el('div.es-error-code', { text: code }) : null,
    actions);
  return { el: screen(el('div', null, el('div.es-tracking'), box)), focus: back, onEsc: () => h.back() };
}

// ───────────────────────────── credits ─────────────────────────────

/** backLabel: the leave button's text (default "Back"; after the ending "Continue"). */
export function creditsScreen(h: BackHandler, assetRows?: readonly LicenceRow[], backLabel?: string): Screen {
  const soft = el('ul', null, ...CREDITS.software.map((s) => el('li', null,
    el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', text: s.name }), el('span.es-lic', { text: s.licence }))),
  ...CREDITS.tools.map((name) => el('li', { text: name })));
  const rows = assetRows ?? loadLicences();
  const sum = summarise(rows);
  const assets = el('ul');
  if (!rows.length) assets.append(el('li.es-faded', { text: t('ui.credits.no_assets') }));
  for (const c of sum.counts) assets.append(el('li', { text: tn('ui.credits.licence_count', c.n, { licence: c.licence }) }));
  const ccby = el('ul');
  if (!sum.attribution.length) ccby.append(el('li.es-faded', { text: t('ui.credits.no_ccby') }));
  for (const r of sum.attribution) {
    const text = t('ui.credits.ccby_row', { title: r.title || r.source, author: r.author || '?', licence: r.licence });
    ccby.append(el('li', null, r.source ? el('a', { href: r.source, target: '_blank', rel: 'noopener noreferrer', text }) : text));
  }
  const left = el('section.es-scroll', null,
    el('p.es-lede', { text: t('ui.credits.for') }),
    el('p.es-faded', { text: t('ui.credits.made') }),
    el('h2.es-h2', { text: t('ui.credits.tech') }), soft);
  const right = el('section.es-scroll', null,
    el('h2.es-h2', { text: t('ui.credits.assets') }), assets,
    el('h2.es-h2', { text: t('ui.credits.ccby') }), ccby);
  const back = backLabel ? button(backLabel, () => h.back(), 'is-primary') : backButton(() => h.back());
  return { el: screen(page({ title: t('ui.credits.title'), body: el('div.es-credits', null, left, right), foot: [back] })), focus: back, onEsc: () => h.back() };
}
