// Camcorder OSD, ping wheel, scoreboard, toasts. All diffed on cached primitives: unchanged input means no DOM writes
// and no strings or arrays built (the OSD and the scoreboard are updated every frame while shown).
import { t } from '../core/strings';
import CLIENT from '../config/client.json';
import { el, setClass, setText, svg } from './dom';
import { dateStamp, defaultCamDate, osdClock, pingLabel, tapeCounter } from './format';
import { ObjectiveList, lightCells, litCells, wholeSeconds } from './hud';
import type { CamHudModel, ObjectiveLine, PingWheelModel, ScoreboardModel, ScoreboardRow, ToastKind } from './models';
import type { PingKind } from '../sim/types';
import { unlockName } from './catalog';
import UI_CFG from './ui.json';

// ───────────────────────────── camcorder OSD ─────────────────────────────

export class CamHud {
  readonly el: HTMLElement;
  private rec: HTMLElement; private tc: HTMLElement; private cells: HTMLElement[]; private low: HTMLElement;
  private nv: HTMLElement; private date: HTMLElement; private clock: HTMLElement;
  private obj = new ObjectiveList({ root: 'es-cam-obj', line: 'es-cam-line', prog: 'es-cam-prog' });
  /** the default date stamp is fixed for the life of the OSD (no Date object per frame) */
  private readonly today = defaultCamDate();
  private tcSec = -1; private lowState = -1; private clockMin = -1; private lit = -1;
  private dDay = -1; private dMonth = -1; private dYear = -1;

  constructor() {
    const corners = ['tl', 'tr', 'bl', 'br'].map((c) => el('div', { class: `es-cam-corner ${c}` }));
    this.rec = el('div.es-cam-rec', null, el('i'), el('span', { text: t('ui.cam.rec') }));
    this.tc = el('div.es-cam-tc');
    this.cells = Array.from({ length: UI_CFG.cam.batteryBars }, () => el('i'));
    this.low = el('span.es-cam-low', { hidden: true });
    const batt = el('div.es-batt', null, el('div.es-batt-body', null, ...this.cells), el('div.es-batt-tip'));
    this.nv = el('div', { text: t('ui.cam.nv') });
    this.date = el('div');
    this.clock = el('div');
    const frame = el('div.es-cam-frame', null, ...corners,
      el('div.es-cam-tl', null, this.rec, this.obj.el),
      el('div.es-cam-tr', null, this.tc, el('div.es-cam-batt', null, this.low, batt)),
      el('div.es-cam-bl', null, this.nv),
      el('div.es-cam-br', null, this.date, this.clock));
    this.el = el('div.es-cam', null, frame);
  }

  update(m: CamHudModel, fallbackObjective: readonly ObjectiveLine[]): void {
    setClass(this.rec, 'is-off', !m.rec);
    const sec = wholeSeconds(m.recSeconds);
    if (sec !== this.tcSec) { this.tcSec = sec; setText(this.tc, tapeCounter(sec)); }
    const lit = litCells(m.battery, this.cells.length);
    if (lit !== this.lit) this.lit = lightCells(this.cells, lit);
    const low = !(m.battery > 0) ? 2 : m.battery < UI_CFG.cam.lowBatteryBelow ? 1 : 0; // 0 fine, 1 low, 2 empty (NaN = empty)
    if (low !== this.lowState) {
      this.lowState = low;
      this.low.hidden = low === 0;
      setText(this.low, low === 2 ? t('ui.cam.battery_empty') : low === 1 ? t('ui.cam.battery_low') : '');
    }
    if (this.nv.hidden === m.nightVision) this.nv.hidden = !m.nightVision;
    const d = m.date ?? this.today;
    if (d.day !== this.dDay || d.month !== this.dMonth || d.year !== this.dYear) {
      this.dDay = d.day; this.dMonth = d.month; this.dYear = d.year;
      setText(this.date, dateStamp(d));
    }
    const min = Math.floor(wholeSeconds(m.roundSeconds) / 60);
    if (min !== this.clockMin) { this.clockMin = min; setText(this.clock, osdClock(m.roundSeconds)); }
    this.obj.update(m.objective ?? fallbackObjective);
  }
}

// ───────────────────────────── ping wheel ─────────────────────────────

export const PING_ORDER: readonly PingKind[] = CLIENT.ping.order as PingKind[];

/**
 * Which wheel segment a mouse offset (px from where Q was pressed, y down) points at; -1 inside the dead zone.
 * Segment i is centred on client.json ping.startAngleDeg + i * 360/n, clockwise on screen: the same geometry
 * the wheel is drawn with, so the client should use this instead of its own maths.
 */
export function pingSegmentAt(dx: number, dy: number, deadzonePx: number = CLIENT.ping.deadzonePx): number {
  if (Math.hypot(dx, dy) < deadzonePx) return -1;
  const n = PING_ORDER.length;
  const step = 360 / n;
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  const rel = ang - CLIENT.ping.startAngleDeg;
  return ((Math.round(rel / step) % n) + n) % n;
}

function polar(r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [r * Math.cos(a), r * Math.sin(a)];
}

function wrapLabel(text: string): string[] {
  const words = text.split(' ');
  if (words.length < 2 || text.length <= UI_CFG.pingWheel.wrapAboveChars) return [text];
  const half = Math.ceil(words.length / 2);
  return [words.slice(0, half).join(' '), words.slice(half).join(' ')];
}

export class PingWheel {
  readonly el: HTMLElement;
  private segs: SVGGElement[] = [];
  private selected = -2;

  constructor() {
    const R = 48;
    const r = R * UI_CFG.pingWheel.innerFrac;
    const n = PING_ORDER.length;
    const step = 360 / n;
    const gap = UI_CFG.pingWheel.gapDeg;
    const root = svg('svg', { viewBox: '-50 -50 100 100', 'aria-hidden': 'true' });
    PING_ORDER.forEach((kind, i) => {
      const c = CLIENT.ping.startAngleDeg + i * step;
      const a0 = c - step / 2 + gap;
      const a1 = c + step / 2 - gap;
      const [x0, y0] = polar(R, a0); const [x1, y1] = polar(R, a1);
      const [x2, y2] = polar(r, a1); const [x3, y3] = polar(r, a0);
      const d = `M${x0.toFixed(2)} ${y0.toFixed(2)} A${R} ${R} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)} L${x2.toFixed(2)} ${y2.toFixed(2)} A${r} ${r} 0 0 0 ${x3.toFixed(2)} ${y3.toFixed(2)} Z`;
      const [lx, ly] = polar((R + r) / 2, c);
      const lines = wrapLabel(pingLabel(kind));
      const text = svg('text', { x: lx.toFixed(2), y: ly.toFixed(2) });
      lines.forEach((line, li) => {
        const ts = svg('tspan', { x: lx.toFixed(2), dy: li === 0 ? `${(-(lines.length - 1) * 0.6).toFixed(2)}em` : '1.2em' });
        ts.textContent = line;
        text.appendChild(ts);
      });
      const g = svg('g', { class: 'es-wheel-seg', 'data-kind': kind }, svg('path', { d }), text);
      this.segs.push(g);
      root.appendChild(g);
    });
    root.appendChild(svg('circle', { cx: 0, cy: 0, r: 1.2, fill: 'rgba(231,224,207,0.6)' }));
    this.el = el('div.es-wheel', null);
    this.el.appendChild(root);
  }

  update(m: PingWheelModel): void {
    if (m.selected === this.selected) return;
    this.selected = m.selected;
    this.segs.forEach((g, i) => setClass(g, 'is-on', i === m.selected));
  }
}

// ───────────────────────────── scoreboard ─────────────────────────────

const ROW_FIELDS = ['id', 'name', 'outfit', 'life', 'role', 'downs', 'shots', 'revives', 'connected', 'isLocal'] as const;

function sameRows(a: readonly ScoreboardRow[], b: readonly ScoreboardRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    for (let f = 0; f < ROW_FIELDS.length; f++) if (a[i][ROW_FIELDS[f]] !== b[i][ROW_FIELDS[f]]) return false;
  }
  return true;
}

export class Scoreboard {
  readonly el: HTMLElement;
  private rows: ScoreboardRow[] = [];
  private meta3: [string, string, string] = ['', '', ''];
  private built = false;
  private sec = -1;
  private obj = new ObjectiveList({ root: 'es-board-obj', line: 'es-obj-line', prog: 'es-obj-prog' });
  private meta: HTMLElement; private time: HTMLElement; private body: HTMLTableSectionElement;

  constructor() {
    this.meta = el('div.es-board-meta');
    this.time = el('div.es-timer-value');
    this.body = el('tbody');
    const head = el('thead', null, el('tr', null,
      el('th', { text: t('ui.score.player') }), el('th', { text: t('ui.score.state') }),
      el('th', { class: 'is-num', text: t('ui.score.shots') }), el('th', { class: 'is-num', text: t('ui.score.downs') }),
      el('th', { class: 'is-num', 'data-col': 'revives', text: t('ui.score.revives') })));
    this.el = el('div.es-board', null,
      el('div.es-board-head', null, this.meta, this.time),
      this.obj.el,
      el('table.es-table', null, head, this.body));
  }

  update(m: ScoreboardModel): void {
    const sec = wholeSeconds(m.timeLeft);
    if (sec !== this.sec) { this.sec = sec; setText(this.time, tapeCounter(sec)); }
    this.obj.update(m.objective);
    const k = this.meta3;
    if (this.built && m.floor === k[0] && m.monster === k[1] && m.mode === k[2] && sameRows(m.rows, this.rows)) return;
    this.built = true;
    this.meta3 = [m.floor, m.monster, m.mode];
    this.rows = m.rows.map((r) => ({ ...r }));
    // one survivor (solo): nobody can raise anybody, no revives column (the Sim's solo rule: co-op, one survivor),
    // and the header says "alone", not "co-op"
    const solo = m.mode !== 'hunt' && m.rows.filter((r) => r.role !== 'monster').length === 1;
    setClass(this.el, 'is-solo', solo);
    setText(this.meta, `${unlockName('floors', m.floor)}, ${unlockName('monsters', m.monster)}, ${t(solo ? 'lobby.title.solo' : `lobby.mode.${m.mode}`)}`);
    this.body.textContent = '';
    for (const r of m.rows) {
      const state = r.role === 'monster'
        ? el('span.es-role', { text: t('ui.role.monster') })
        : el('span.es-life', { 'data-life': r.life, text: t(`ui.life.${r.life}`) });
      // long names end in an ellipsis (full name in the title); the offline note stays readable
      const name = el('td', null, el('div.es-namecell', null, el('span.es-pname', { text: r.name, title: r.name }),
        r.connected ? null : el('span.es-faded.es-small', { text: `(${t('ui.score.offline')})` })));
      const tr = el('tr', { class: r.isLocal ? 'is-local' : '' }, name, el('td', null, state),
        el('td', { class: 'is-num', text: String(r.shots) }), el('td', { class: 'is-num', text: String(r.downs) }),
        el('td', { class: 'is-num', 'data-col': 'revives', text: String(r.revives) }));
      this.body.append(tr);
    }
  }
}

// ───────────────────────────── toasts ─────────────────────────────

export class Toasts {
  readonly el = el('div.es-toasts', { role: 'status', 'aria-live': 'polite' });
  private timers = new Set<ReturnType<typeof setTimeout>>();

  add(text: string, kind: ToastKind = 'info'): void {
    const cfg = UI_CFG.toast;
    const node = el('div.es-toast', { 'data-kind': kind, text });
    this.el.append(node);
    while (this.el.childElementCount > cfg.max) this.el.firstElementChild?.remove();
    const life = (kind === 'ping' ? CLIENT.ping.toastS : cfg.seconds) * 1000;
    const t1 = setTimeout(() => {
      node.classList.add('is-out');
      const t2 = setTimeout(() => { node.remove(); this.timers.delete(t2); }, cfg.fadeS * 1000);
      this.timers.add(t2);
      this.timers.delete(t1);
    }, life);
    this.timers.add(t1);
  }

  clear(): void {
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    this.el.textContent = '';
  }
}
