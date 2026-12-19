// In-round HUD. update() runs every frame. Every write goes through a compare-first step on cached primitives
// (seconds, quantized fractions, names), so an unchanged model touches the DOM zero times AND builds no strings,
// arrays or closures (measured in the sandbox: MutationObserver records and heap bytes per call).
import { hasString, t } from '../core/strings';
import { el, setAttr, setClass, setText, svg } from './dom';
import { groupCarried, splitPrompt, tapeCounter, tn } from './format';
import type { AbilityModel, HudModel, HunterHudModel, ObjectiveLine, TimerReason } from './models';
import UI_CFG from './ui.json';
import { TUNING } from '../core/config';
import { boundKey, hunterHints, unlockName } from './catalog';

const H = UI_CFG.hud;
const RING_R = H.downedRingRadius;
const RING_C = 2 * Math.PI * RING_R;
const AB_R = H.abilityRingRadius;
const AB_C = 2 * Math.PI * AB_R;
const NONE: readonly string[] = [];

/**
 * Shown name of an ability: strings ui.ability.<id> when it exists (one name in the lobby briefing and on the HUD,
 * whatever label a caller passes), else the model's label, else ''.
 */
export function abilityName(a: Pick<AbilityModel, 'id' | 'label'>): string {
  if (a.id && hasString(`ui.ability.${a.id}`)) return t(`ui.ability.${a.id}`);
  return a.label ?? '';
}

/** Whole seconds left on a cooldown for display (ceil: "1" until it is ready); -1 = none to show. */
export function cooldownSeconds(cooldown01: number, seconds: number | undefined): number {
  if (!(cooldown01 > 0) || seconds === undefined || !(seconds > 0)) return -1;
  return Math.min(999, Math.ceil(seconds - 1e-6));
}

/**
 * One ability (or the grab) as a ring around its key cap: the ring fills back as the cooldown runs out
 * (dashoffset = circumference x cooldown01, quantized to ui.json hud.abilityQuantum), the seconds left sit under
 * the key, and the name under the ring. set() writes only what changed.
 */
export class AbilityTile {
  readonly el: HTMLElement;
  readonly fg: SVGCircleElement;
  private keyEl = el('span.es-ab-key');
  private secEl = el('span.es-ab-sec');
  private nameEl = el('div.es-ab-name');
  private step = -1;
  private sec = -2;
  private key = '';
  private name = '';
  private readonly steps = Math.round(1 / H.abilityQuantum);

  constructor(extraClass = '') {
    this.fg = svg('circle', { class: 'es-ab-fg', cx: 20, cy: 20, r: AB_R, 'stroke-dasharray': AB_C.toFixed(2), 'stroke-dashoffset': '0', transform: 'rotate(-90 20 20)' });
    const ring = svg('svg', { class: 'es-ab-ring', viewBox: '0 0 40 40', 'aria-hidden': 'true' },
      svg('circle', { class: 'es-ab-bg', cx: 20, cy: 20, r: AB_R }), this.fg);
    this.el = el('div', { class: `es-ab${extraClass ? ' ' + extraClass : ''}` },
      el('div.es-ab-dial', null, ring, el('div.es-ab-cap', null, this.keyEl, this.secEl)), this.nameEl);
  }

  set(key: string, name: string, cooldown01: number, seconds?: number): void {
    if (key !== this.key) { this.key = key; setText(this.keyEl, key); }
    if (name !== this.name) { this.name = name; setText(this.nameEl, name); }
    const step = cooldown01 > 0 ? (cooldown01 < 1 ? Math.round(cooldown01 * this.steps) : this.steps) : 0;
    if (step !== this.step) {
      this.step = step;
      setAttr(this.fg, 'stroke-dashoffset', (AB_C * (step / this.steps)).toFixed(2));
      setClass(this.el, 'is-ready', step === 0);
    }
    const sec = cooldownSeconds(cooldown01, seconds);
    if (sec !== this.sec) { this.sec = sec; setText(this.secEl, sec < 0 ? '' : String(sec)); }
  }
}

/** An open eye (the "they are looking at you" mark). */
function eyeIcon(): SVGSVGElement {
  return svg('svg', { class: 'es-eye', viewBox: '0 0 32 18', 'aria-hidden': 'true' },
    svg('path', { d: 'M1 9 C 8 0, 24 0, 31 9 C 24 18, 8 18, 1 9 Z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }),
    svg('circle', { cx: 16, cy: 9, r: 4.2, fill: 'currentColor' }));
}

/**
 * Hunt mode, the monster player: survivors left (pips + text), the grab hint on the hit key, "they are looking at
 * you" for statue monsters, and reminder lines derived from the monster's config (catalog hunterHints).
 */
export class HunterView {
  readonly el: HTMLElement;
  readonly grab = new AbilityTile('is-grab');
  private pips: HTMLElement;
  private pipEls: HTMLElement[] = [];
  private count = el('div.es-hunt-count');
  private observed: HTMLElement;
  private hints = el('div.es-hunt-hints');
  private reach = el('div.es-ab-reach', { text: t('ui.hunt.in_reach') });
  private monster = '';
  private left = -1; private total = -1;
  private obs: boolean | null = null;
  private inRange: boolean | null = null;

  /** keyOf: label of the key bound to an action (fills a hint's {key}); asked only when the lines are rebuilt */
  constructor(private keyOf: (action: string) => string = boundKey) {
    this.pips = el('div.es-hunt-pips', { 'aria-hidden': 'true' });
    this.observed = el('div.es-hunt-observed', { hidden: true, role: 'status' }, eyeIcon(), el('span', { text: t('ui.hunt.observed') }));
    this.grab.el.append(this.reach);
    this.el = el('div.es-hunter', null, el('div.es-hunt-top', null, this.pips, this.count), this.observed, this.hints);
  }

  update(m: HunterHudModel): void {
    if (m.monster !== this.monster) {
      this.monster = m.monster;
      this.hints.textContent = '';
      this.hints.append(el('div.es-hunt-name', { text: unlockName('monsters', m.monster) }));
      for (const line of hunterHints(m.monster, this.keyOf)) this.hints.append(el('div', { text: line }));
    }
    const total = Math.max(0, Math.min(H_PIPS, m.survivors.total | 0));
    const left = Math.max(0, Math.min(total, m.survivors.left | 0));
    if (total !== this.total) {
      this.total = total;
      this.pips.textContent = '';
      this.pipEls = Array.from({ length: total }, () => el('i'));
      this.pips.append(...this.pipEls);
      this.left = -1;
    }
    if (left !== this.left) {
      this.left = left;
      lightCells(this.pipEls, left);
      setText(this.count, tn('ui.hunt.survivors', left, { total: m.survivors.total }));
    }
    const obs = !!m.observed;
    if (obs !== this.obs) { this.obs = obs; this.observed.hidden = !obs; }
    this.grab.set(m.grab.key, t('ui.ability.grab'), m.grab.cooldown01);
    if (m.grab.inRange !== this.inRange) {
      this.inRange = m.grab.inRange;
      setClass(this.grab.el, 'is-reach', m.grab.inRange);
    }
  }

  /** rebuild the reminder lines on the next update (a line may name a key that was rebound) */
  keysChanged(): void { this.monster = ''; }
}
const H_PIPS = UI_CFG.hunt.maxPips;

/** Whole seconds for counters as a small integer (never negative, NaN -> 0, capped at ~68 years). */
export function wholeSeconds(s: number): number {
  return s > 0 ? Math.min(s, 2e9) | 0 : 0; // NaN > 0 is false
}

/** What the time line says: "closes in", the red "the hotel is closing" (time is up) or why the clock stopped. */
export type TimerLabel = 'closes_in' | 'closing' | TimerReason;

export interface TimerFace {
  label: TimerLabel;
  /** whole seconds to draw */
  seconds: number;
  /** the last minute (warn colour) */
  warn: boolean;
  /** time is up: the hotel closes (red, blinking label, 0:00:00) */
  closing: boolean;
  /** the clock stopped for this player and the label says why (plain colours, always visible) */
  stopped: boolean;
}

/**
 * The time line of the HUD. The red "the hotel is closing" face is only for the real closing phase, or for a round
 * that ended with no time left (ui.json hud.endedTimeEpsS). A round that ended with time left (a solo catch, everyone
 * out) keeps the time it stopped at and says why: HudModel.timerReason when the client gives one, else from the
 * player's own life (escaped / caught (solo) / downed / spectator; a monster player: ended). One survivor (solo, a
 * host alone included) is never "down" or "everyone fell": the catch ended the round, so those read 'caught'. Pure.
 */
export function timerFace(m: Pick<HudModel, 'phase' | 'life' | 'timeLeft' | 'timerReason'>, solo: boolean, endedEpsS: number = H.endedTimeEpsS): TimerFace {
  let reason: TimerReason | null = m.timerReason ?? null;
  if (solo && (reason === 'downed' || reason === 'all_down')) reason = 'caught';
  if (!reason && m.phase === 'ended' && m.timeLeft > endedEpsS) {
    reason = m.life === 'escaped' ? 'escaped'
      : m.life === 'downed' ? (solo ? 'caught' : 'downed')
        : m.life === 'spectator' ? 'spectator' : 'ended';
  }
  if (reason) return { label: reason, seconds: wholeSeconds(m.timeLeft), warn: false, closing: false, stopped: true };
  if (m.phase === 'closing' || m.phase === 'ended') return { label: 'closing', seconds: 0, warn: false, closing: true, stopped: false };
  const warn = m.timeLeft < H.timerWarnBelowS;
  return { label: 'closes_in', seconds: wholeSeconds(m.timeLeft), warn, closing: false, stopped: false };
}

/** strings key of a time label */
export function timerLabelKey(label: TimerLabel): string {
  return label === 'closes_in' ? 'ui.hud.closes_in' : label === 'closing' ? 'ui.hud.closing' : `ui.hud.timer.${label}`;
}

/**
 * Is the body walking right now (the stillness clock)? moving = HudModel.moving (the body moves; absent: unknown),
 * moveHeld = a key bound to ui.json hud.moveActions is held (null: nobody tracks the keys, e.g. a Hud outside UI).
 * Both known: both must say so, so a moving flag that also counts mouse look (or a body pushed while the hand rests)
 * cannot keep a player who only looks around from counting as still. Pure.
 */
export function walkingNow(moving: boolean | undefined, moveHeld: boolean | null): boolean {
  if (moveHeld === null) return moving === true;
  if (moving === undefined) return moveHeld;
  return moving && moveHeld;
}

/**
 * Should the objective line come back because the player stands still? lastMoveS = when the body last walked
 * (walkingNow); any one clock. Looking around is standing still. Only a player who is up and inside.
 */
export function stillWakes(nowS: number, lastMoveS: number, life: HudModel['life'], wakeS: number = H.fade.stillWakeS): boolean {
  return life === 'alive' && nowS - lastMoveS >= wakeS;
}

/**
 * A bar drawn with a scale transform, quantized to whole steps of 1/q. The step is an integer, so an unchanged
 * value is a single integer compare; the style string is built only when the step changes.
 */
export class Bar {
  private last = -1;
  private readonly steps: number;
  constructor(readonly node: HTMLElement, q: number, private readonly axis: 'X' | 'Y' = 'X') { this.steps = Math.round(1 / q); }
  /** returns whether the drawn step changed */
  set(v01: number): boolean {
    const step = v01 > 0 ? (v01 < 1 ? Math.round(v01 * this.steps) : this.steps) : 0;
    if (step === this.last) return false;
    this.last = step;
    this.node.style.transform = `scale${this.axis}(${(step / this.steps).toFixed(4)})`;
    return true;
  }
}

/**
 * Is a HUD line faded out now? It stays up holdS seconds after its last change (lastChangeS = -Infinity: it never
 * changed, so it is faded), and never fades while pinned (it carries something critical: the last minute, a dying
 * battery). Seconds on any one clock.
 */
export function fadedAt(nowS: number, lastChangeS: number, holdS: number, pinned: boolean): boolean {
  return !pinned && !(nowS - lastChangeS <= holdS);
}

/**
 * A non-critical HUD line (objective, timer, flashlight cells, carried items): it fades out ui.json hud.fade.holdS
 * after its last change and comes back on the next one (or on reveal: the scoreboard is open). touch() and tick()
 * are numbers only; the class flips only when the state does.
 */
export class Fader {
  private last = -Infinity;
  private faded = false;
  pinned = false;
  constructor(readonly node: HTMLElement) { node.classList.add('is-fadeable'); }
  touch(nowS: number): void {
    this.last = nowS;
    if (this.quick) { this.quick = false; setClass(this.node, 'is-quick', false); }
  }
  private quick = false;
  /** out now and fast (ui.json hud.fade.dropS), as if its hold ran out long ago; the next touch brings it back */
  drop(): void {
    this.last = -Infinity;
    if (!this.quick) { this.quick = true; setClass(this.node, 'is-quick', true); }
  }
  /** returns true when the line has just faded out (this tick) */
  tick(nowS: number, holdS: number): boolean {
    const f = fadedAt(nowS, this.last, holdS, this.pinned);
    if (f === this.faded) return false;
    this.faded = f;
    setClass(this.node, 'is-faded', f);
    return f;
  }
  get isFaded(): boolean { return this.faded; }
}

/**
 * An objective line split for wrapping: the counts after its last ": " ("found 2/3 · in 1/3") stay together on one
 * line when they are short (ui.json hud.objTailChars); otherwise the whole text wraps freely (tail null).
 */
export function objectiveParts(text: string, maxTail: number = H.objTailChars): { head: string; tail: string | null } {
  const i = text.lastIndexOf(': ');
  if (i <= 0) return { head: text, tail: null };
  const tail = text.slice(i + 2);
  return tail.length > 0 && tail.length <= maxTail ? { head: text.slice(0, i + 1), tail } : { head: text, tail: null };
}

/** Objective lines block, shared by the HUD, the camcorder OSD and the scoreboard (different classes). */
export class ObjectiveList {
  readonly el: HTMLElement;
  private texts: string[] = [];
  private dones: boolean[] = [];
  private progs: boolean[] = [];
  private bars: Array<Bar | null> = [];
  constructor(private cls: { root: string; line: string; prog: string }) {
    this.el = el('div');
    this.el.className = cls.root;
  }

  /** returns whether anything visible changed (a line, or a progress bar step) */
  update(lines: readonly ObjectiveLine[]): boolean {
    let changed = false;
    if (this.changed(lines)) { this.rebuild(lines); changed = true; }
    for (let i = 0; i < lines.length; i++) {
      const b = this.bars[i];
      const p = lines[i].progress;
      if (b && p !== undefined && b.set(p)) changed = true;
    }
    return changed;
  }

  private changed(lines: readonly ObjectiveLine[]): boolean {
    if (lines.length !== this.texts.length) return true;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.text !== this.texts[i] || l.done !== this.dones[i] || (l.progress !== undefined) !== this.progs[i]) return true;
    }
    return false;
  }

  private rebuild(lines: readonly ObjectiveLine[]): void {
    this.texts = lines.map((l) => l.text);
    this.dones = lines.map((l) => l.done);
    this.progs = lines.map((l) => l.progress !== undefined);
    this.el.textContent = '';
    this.bars = [];
    for (const l of lines) {
      const row = el('div');
      row.className = this.cls.line + (l.done ? ' is-done' : '');
      const parts = objectiveParts(l.text);
      if (parts.tail === null) row.append(l.text);
      else row.append(parts.head, ' ', el('span.es-obj-tail', { text: parts.tail }));
      const bar = l.progress !== undefined && !l.done ? el('span', null, el('i')) : null;
      if (bar) { bar.className = this.cls.prog; row.append(bar); }
      this.bars.push(bar ? new Bar(bar.firstChild as HTMLElement, H.barQuantum) : null);
      this.el.append(row);
    }
  }
}

/** A hand torch seen from the side: grip, wider head, lens, a short beam. */
function torchIcon(): SVGSVGElement {
  return svg('svg', { viewBox: '0 0 32 16', 'aria-hidden': 'true' },
    svg('rect', { x: 1, y: 5.5, width: 11, height: 5, rx: 1.2, fill: 'currentColor' }),
    svg('path', { d: 'M12 5.5 L16 3 L16 13 L12 10.5 Z', fill: 'currentColor' }),
    svg('rect', { x: 4, y: 6.6, width: 3, height: 1, fill: '#000', opacity: 0.6 }),
    svg('path', { d: 'M17 3.5 L31 0.5 L31 15.5 L17 12.5 Z', fill: 'currentColor', opacity: 0.22 }));
}

/** How many of n battery cells are lit for a 0..1 charge (any charge lights at least one). */
export function litCells(v01: number, n: number): number {
  return v01 > 0 ? (v01 < 1 ? Math.max(1, Math.ceil(v01 * n - 1e-9)) : n) : 0;
}

/** Light the first `lit` cells. Returns the count for the caller to cache. */
export function lightCells(cells: readonly HTMLElement[], lit: number): number {
  for (let i = 0; i < cells.length; i++) setClass(cells[i], 'is-on', i < lit);
  return lit;
}

export class Hud {
  readonly el: HTMLElement;
  private obj = new ObjectiveList({ root: 'es-hud-obj', line: 'es-obj-line', prog: 'es-obj-prog' });
  private timer: HTMLElement; private timerFace: HTMLElement; private timerLabel: HTMLElement; private timerValue: HTMLElement; private fps: HTMLElement;
  private flash: HTMLElement; private cells: HTMLElement[] = []; private flashOff: HTMLElement;
  private stamina: HTMLElement; private staminaBar: Bar;
  private carry: HTMLElement; private carryLabels: readonly string[] = [];
  private reticle: HTMLElement; private promptEl: HTMLElement; private promptKey: HTMLElement; private promptText: HTMLElement;
  private reviving: HTMLElement; private revivingText: HTMLElement; private revivingBar: Bar;
  private downed: HTMLElement; private ringFg: SVGCircleElement; private downedHits: HTMLElement;
  private downedTitle: HTMLElement; private downedWait: HTMLElement; private bleed: HTMLElement; private bleedBar: Bar; private ringEl: SVGSVGElement;
  private spectator: HTMLElement; private spectatorName: HTMLElement; private escaped: HTMLElement;
  private abilities: HTMLElement; private abilityRow: HTMLElement; private abilityIds: Array<string | undefined> = [];
  private abilityLabels: Array<string | undefined> = [];
  private abilityTiles: AbilityTile[] = [];
  /** shown names, resolved when the tile list is rebuilt (never per frame) */
  private names: string[] = [];
  private hunter: HunterView | null = null;
  private strikeEl = el('div.es-strike', { role: 'status', 'aria-live': 'polite' });
  private strikeTimer: ReturnType<typeof setTimeout> | null = null;
  private promptValue: string | null = null;
  // last values written (compare-first)
  private tLabel: TimerLabel | null = null;
  private tSec = -1;
  private flashOn: boolean | null = null;
  private ring = -1;
  private readonly ringSteps = Math.round(1 / H.ringQuantum);
  private flashLit = -1;
  private hitsDone = -1; private hitsNeeded = -1;
  private waitSolo: boolean | null = null;
  private revivingName: string | null = null;
  private spectating: string | null = null;
  private fpsShown = -1;
  /** when the body last walked (walkingNow); null until the first update */
  private lastMoveS: number | null = null;
  /** objective lines shown, and whether the player is up (the first fade hint is for them only) */
  private objShown = false;
  private lifeShown: HudModel['life'] | null = null;
  private tMin = -1;
  /** non-critical lines that fade out after ui.json hud.fade.holdS without a change */
  private fObj: Fader; private fTimer: Fader; private fFlash: Fader; private fCarry: Fader;
  /** last objective lines (the camcorder OSD repeats them) */
  lastObjective: readonly ObjectiveLine[] = [];
  /** resolves the ping key label for the downed text (asked when the overlay appears, not every frame) */
  pingKey: () => string = () => 'Q';
  /** label of the key bound to an action, for hunter hints that name a key (asked only when they are rebuilt) */
  keyOf: (action: string) => string = boundKey;
  /** one survivor in the round (UI.solo); HudModel.solo / downed.solo win over it */
  solo = false;
  /** a key bound to ui.json hud.moveActions is held (UI keeps it); null = not tracked (only HudModel.moving counts) */
  moveHeld: boolean | null = null;
  /** the objective line of a survivor who is up faded out (the UI shows "Tab: the objective" the first time) */
  onObjectiveFaded: (() => void) | null = null;

  constructor() {
    this.el = el('div.es-hud');
    this.timerLabel = el('div.es-timer-label');
    this.timerValue = el('div.es-timer-value');
    this.fps = el('div.es-hud-fps', { hidden: true });
    // the face (label + time) fades; the debug fps line under it stays
    this.timerFace = el('div.es-timer-face', null, this.timerLabel, this.timerValue);
    this.timer = el('div.es-hud-timer', null, this.timerFace, this.fps);
    this.cells = Array.from({ length: H.flashCells }, () => el('i'));
    this.flashOff = el('span.es-flash-off');
    this.flash = el('div.es-flash', { title: t('ui.hud.flash') }, torchIcon(), el('div.es-cells', null, ...this.cells), this.flashOff);
    const staminaFill = el('i');
    this.staminaBar = new Bar(staminaFill, H.barQuantum);
    this.stamina = el('div.es-stamina', { title: t('ui.hud.stamina') }, staminaFill);
    const vitals = el('div.es-hud-vitals', null, this.flash, this.stamina);
    this.carry = el('div.es-hud-carry', { 'aria-label': t('ui.hud.carrying') });
    this.reticle = el('div.es-reticle');
    this.promptKey = el('span.es-keycap');
    this.promptText = el('span');
    this.promptEl = el('div.es-prompt', { hidden: true }, this.promptKey, this.promptText);
    this.revivingText = el('div');
    const revivingFill = el('i');
    this.revivingBar = new Bar(revivingFill, H.barQuantum);
    this.reviving = el('div.es-reviving', { hidden: true }, this.revivingText, el('div.es-reviving-bar', null, revivingFill));
    this.ringFg = svg('circle', { class: 'es-ring-fg', cx: 50, cy: 50, r: RING_R, 'stroke-dasharray': RING_C.toFixed(2), 'stroke-dashoffset': RING_C.toFixed(2), transform: 'rotate(-90 50 50)' });
    const ring = svg('svg', { class: 'es-ring', viewBox: '0 0 100 100' }, svg('circle', { class: 'es-ring-bg', cx: 50, cy: 50, r: RING_R }), this.ringFg);
    this.ringEl = ring as SVGSVGElement;
    this.downedHits = el('div.es-downed-hits');
    this.downedWait = el('div.es-downed-wait');
    const bleedFill = el('i');
    this.bleedBar = new Bar(bleedFill, H.barQuantum);
    this.bleed = el('div.es-bleed', null, bleedFill);
    this.downedTitle = el('div.es-downed-title', { text: t('ui.hud.downed.title') });
    this.downed = el('div.es-downed', { hidden: true }, this.downedTitle, ring, this.downedHits, this.bleed, this.downedWait);
    this.spectatorName = el('div.es-spectator-name');
    this.spectator = el('div.es-spectator', { hidden: true }, el('div.es-spectator-tag', { text: t('ui.hud.spectator') }), this.spectatorName);
    this.escaped = el('div.es-escaped', { hidden: true, text: t('ui.hud.escaped') });
    this.abilityRow = el('div.es-ab-row');
    this.abilities = el('div.es-abilities', { hidden: true }, this.abilityRow);
    this.strikeEl.hidden = true;
    // the strike line's CSS fades run on the same ui.json numbers as its hide timer
    this.strikeEl.style.setProperty('--strike-in', `${H.strikeInS}s`);
    this.strikeEl.style.setProperty('--strike-out', `${H.strikeFadeS}s`);
    this.el.append(this.downed, this.obj.el, this.timer, vitals, this.carry, this.reticle, this.promptEl, this.reviving, this.spectator, this.escaped, this.abilities, this.strikeEl);
    this.fObj = new Fader(this.obj.el);
    this.fTimer = new Fader(this.timerFace);
    this.fFlash = new Fader(this.flash);
    this.fCarry = new Fader(this.carry);
    // the CSS fades run on the same ui.json numbers as the hold
    this.el.style.setProperty('--fade-in', `${H.fade.inS}s`);
    this.el.style.setProperty('--fade-out', `${H.fade.outS}s`);
    this.el.style.setProperty('--fade-drop', `${H.fade.dropS}s`);
  }

  /**
   * The player asked to see where they are (Tab, held or pressed: the scoreboard key): every faded line comes back
   * (objective, time, flashlight cells, carried items) and fades again after its hold.
   */
  reveal(nowS: number = performance.now() / 1000): void {
    this.fObj.touch(nowS); this.fTimer.touch(nowS); this.fFlash.touch(nowS); this.fCarry.touch(nowS);
    this.tickFades(nowS);
  }

  /**
   * Something covered the round (pause, settings, the note reader): every faded line comes back and fades again
   * after its hold, counted from when the view is clear. A player who reads the pause menu at the start of a round
   * for longer than the hold must not come back to an empty HUD. UI calls it every frame while a screen is open and
   * once when the cover goes.
   */
  wake(nowS: number = performance.now() / 1000): void {
    this.fObj.touch(nowS); this.fTimer.touch(nowS); this.fFlash.touch(nowS); this.fCarry.touch(nowS);
    this.tickFades(nowS);
  }

  private tickFades(nowS: number): void {
    const hold = H.fade.holdS;
    // the objective is the most to read (two sentences): it stays up longer
    const objGone = this.fObj.tick(nowS, H.fade.objectiveHoldS);
    this.fTimer.tick(nowS, hold); this.fFlash.tick(nowS, hold); this.fCarry.tick(nowS, hold);
    if (objGone && this.objShown) this.onObjectiveFaded?.();
  }

  /** the objective line is faded out right now (tests, the sandbox) */
  get objectiveFaded(): boolean { return this.fObj.isFaded; }

  /** nowS: seconds on any clock (the fades of non-critical lines run on it); default performance.now() */
  update(m: HudModel, nowS: number = performance.now() / 1000): void {
    this.lastObjective = m.objective;
    // caught, out, escaped: the catch is its own moment, the to-do list steps aside at once (a later change of the
    // objective, e.g. a teammate's fuse, still brings it back)
    if (m.life !== this.lifeShown) {
      if (this.lifeShown === 'alive' && m.life !== 'alive') { this.fObj.drop(); this.fCarry.drop(); }
      this.lifeShown = m.life;
    }
    if (this.obj.update(m.objective)) this.fObj.touch(nowS);
    // a player who stands still (lost, listening, reading the room) gets the objective back, and keeps it while still
    if (this.lastMoveS === null) this.lastMoveS = nowS;
    if (walkingNow(m.moving, this.moveHeld)) this.lastMoveS = nowS;
    if (stillWakes(nowS, this.lastMoveS, m.life)) this.fObj.touch(nowS);
    this.objShown = m.objective.length > 0 && m.life === 'alive' && m.role === 'survivor';
    this.updateTimer(m, nowS);
    this.updateVitals(m, nowS);
    if (this.updateCarry(m.life === 'alive' ? m.carrying : NONE)) this.fCarry.touch(nowS);
    this.tickFades(nowS);
    this.updateDowned(m);
    this.updateReviving(m.reviving ?? null);
    const spect = m.life === 'spectator' && !!m.spectating;
    this.show(this.spectator, spect);
    if (spect && m.spectating !== this.spectating) {
      this.spectating = m.spectating!;
      setText(this.spectatorName, t('ui.hud.spectating', { name: this.spectating }));
    }
    // co-op: "out, wait for the others"; solo: nothing in the middle (the clock says "escaped" and the client's toast
    // "you got out": a third line would only repeat them)
    this.show(this.escaped, m.life === 'escaped' && !this.soloOf(m));
    this.updateHunter(m.hunter ?? null);
    this.updateAbilities(m.abilities ?? null);
    setClass(this.reticle, 'is-hidden', m.life !== 'alive');
    const showFps = m.fps !== null && m.fps !== undefined;
    this.show(this.fps, showFps);
    if (showFps) {
      const f = Math.round(m.fps!);
      if (f !== this.fpsShown) { this.fpsShown = f; setText(this.fps, t('ui.hud.fps', { fps: f })); }
    }
  }

  prompt(text: string | null): void {
    if (text === this.promptValue) return;
    this.promptValue = text;
    this.show(this.promptEl, !!text);
    setClass(this.reticle, 'is-active', !!text);
    if (!text) return;
    const { key, rest } = splitPrompt(text);
    this.show(this.promptKey, key !== null);
    if (key !== null) setText(this.promptKey, key);
    setText(this.promptText, rest);
  }

  private show(node: HTMLElement, on: boolean): boolean {
    if (node.hidden === !on) return false;
    node.hidden = !on;
    return true;
  }

  /**
   * One survivor in the round: the model's flag, the downed panel's, or the UI's own context (UI.isSolo: the lobby
   * roster). Any one is enough: the Sim plays a host alone as solo (sim solo = RoundStart.solo || one survivor) while
   * RoundStart.solo is false for a hosted room.
   */
  private soloOf(m: HudModel): boolean { return m.solo === true || m.downed?.solo === true || this.solo; }

  private updateTimer(m: HudModel, nowS: number): void {
    const f = timerFace(m, this.soloOf(m));
    if (f.label !== this.tLabel) {
      this.tLabel = f.label;
      setClass(this.timer, 'is-closing', f.closing);
      setClass(this.timer, 'is-stopped', f.stopped);
      this.timer.dataset.label = f.label;
      setText(this.timerLabel, t(timerLabelKey(f.label)));
      this.fTimer.touch(nowS);
    }
    setClass(this.timer, 'is-warn', f.warn);
    if (f.seconds !== this.tSec) { this.tSec = f.seconds; setText(this.timerValue, tapeCounter(f.seconds)); }
    // the time counts every second, so its "change" is the minute: up for holdS at each new minute, always up in
    // the last ui.json timerWarnBelowS seconds, while the hotel closes and while it says why it stopped
    const min = Math.floor(f.seconds / 60);
    if (min !== this.tMin) { this.tMin = min; this.fTimer.touch(nowS); }
    this.fTimer.pinned = f.closing || f.warn || f.stopped;
  }

  private updateVitals(m: HudModel, nowS: number): void {
    const survivor = m.role === 'survivor' && m.life === 'alive';
    this.show(this.flash.parentElement as HTMLElement, survivor);
    if (!survivor) return;
    const lit = litCells(m.flashBattery, this.cells.length);
    if (lit !== this.flashLit) { this.flashLit = lightCells(this.cells, lit); this.fFlash.touch(nowS); }
    const low = m.flashBattery < TUNING.equipment.flashFlickerBelow;
    setClass(this.flash, 'is-low', low);
    // a dying battery is not a detail: the cells stay up while it flickers
    this.fFlash.pinned = low;
    setClass(this.flash, 'is-off', !m.flashlightOn);
    if (m.flashlightOn !== this.flashOn) {
      this.flashOn = m.flashlightOn;
      setText(this.flashOff, m.flashlightOn ? '' : t('ui.hud.flash_off'));
      this.fFlash.touch(nowS);
    }
    setClass(this.stamina, 'is-full', m.stamina >= H.staminaHideAboveFull);
    setClass(this.stamina, 'is-low', m.stamina < TUNING.player.staminaMinToRun);
    this.staminaBar.set(m.stamina);
  }

  /** returns whether the carried items changed */
  private updateCarry(labels: readonly string[]): boolean {
    const prev = this.carryLabels;
    let same = labels.length === prev.length;
    for (let i = 0; same && i < labels.length; i++) same = labels[i] === prev[i];
    if (same) return false;
    this.carryLabels = labels.slice();
    this.carry.textContent = '';
    for (const text of groupCarried(labels)) this.carry.append(el('div.es-chip', { text }));
    return true;
  }

  private updateDowned(m: HudModel): void {
    const d = m.life === 'downed' ? m.downed ?? null : null;
    const appeared = this.show(this.downed, !!d) && !!d;
    if (!d) return;
    const ring = d.progress > 0 ? (d.progress < 1 ? Math.round(d.progress * this.ringSteps) : this.ringSteps) : 0;
    if (ring !== this.ring) { this.ring = ring; setAttr(this.ringFg, 'stroke-dashoffset', (RING_C * (1 - ring / this.ringSteps)).toFixed(2)); }
    const done = Math.min(d.needed, Math.floor(d.progress * d.needed + 1e-6));
    if (done !== this.hitsDone || d.needed !== this.hitsNeeded) {
      this.hitsDone = done; this.hitsNeeded = d.needed;
      setText(this.downedHits, t('ui.hud.downed.hits', { done, needed: d.needed }));
    }
    this.bleedBar.set(d.bleedout);
    const solo = this.soloOf(m);
    if (appeared || solo !== this.waitSolo) {
      this.waitSolo = solo;
      // solo: one line, "it caught you" (the round is over; "you fell", the hits and "wait for help" are co-op words)
      setText(this.downedTitle, t(solo ? 'ui.hud.downed.solo' : 'ui.hud.downed.title'));
      if (!solo) setText(this.downedWait, t('ui.hud.downed.wait', { key: this.pingKey() }));
    }
    this.show(this.downedWait, !solo);
    this.show(this.downedHits, !solo);
    this.show(this.bleed, !solo);
    // solo: nobody can raise you, so no revive ring (BRIEF §7: caught = round over)
    const ringHidden = this.ringEl.style.display === 'none';
    if (ringHidden !== solo) this.ringEl.style.display = solo ? 'none' : '';
  }

  private updateReviving(r: { name: string; progress: number } | null): void {
    this.show(this.reviving, !!r);
    if (!r) return;
    if (r.name !== this.revivingName) { this.revivingName = r.name; setText(this.revivingText, t('ui.hud.reviving', { name: r.name })); }
    this.revivingBar.set(r.progress);
  }

  /** A short line over the view (survivors: an ability of the monster player hit them). Replaces the previous one. */
  strike(text: string): void {
    if (this.strikeTimer) clearTimeout(this.strikeTimer);
    this.strikeEl.textContent = text;
    this.strikeEl.hidden = false;
    // restart the fade-in animation
    this.strikeEl.classList.remove('is-on', 'is-out');
    void this.strikeEl.offsetWidth;
    this.strikeEl.classList.add('is-on');
    this.strikeTimer = setTimeout(() => {
      this.strikeEl.classList.add('is-out');
      this.strikeTimer = setTimeout(() => { this.strikeEl.hidden = true; this.strikeTimer = null; }, H.strikeFadeS * 1000);
    }, H.strikeS * 1000);
  }

  dispose(): void { if (this.strikeTimer) clearTimeout(this.strikeTimer); this.strikeTimer = null; }

  private updateHunter(m: HunterHudModel | null): void {
    if (!m) {
      if (this.hunter) { this.hunter.el.remove(); this.hunter.grab.el.remove(); this.hunter = null; this.el.classList.remove('is-hunter'); }
      return;
    }
    if (!this.hunter) {
      this.hunter = new HunterView(this.keyOf);
      this.el.append(this.hunter.el);
      this.abilities.prepend(this.hunter.grab.el);
      this.el.classList.add('is-hunter');
    }
    this.hunter.update(m);
  }

  /** The key bindings changed (settings saved mid-round): lines that name a key are rebuilt on the next update. */
  keysChanged(): void { this.hunter?.keysChanged(); }

  private updateAbilities(list: readonly AbilityModel[] | null): void {
    this.show(this.abilities, (!!list && list.length > 0) || !!this.hunter);
    if (!list) {
      if (this.abilityTiles.length) { this.abilityRow.textContent = ''; this.abilityTiles = []; this.abilityIds = []; this.abilityLabels = []; this.names = []; }
      return;
    }
    let same = list.length === this.abilityTiles.length;
    for (let i = 0; same && i < list.length; i++) same = list[i].id === this.abilityIds[i] && list[i].label === this.abilityLabels[i];
    if (!same) {
      this.abilityIds = list.map((a) => a.id);
      this.abilityLabels = list.map((a) => a.label);
      this.names = list.map(abilityName);
      this.abilityRow.textContent = '';
      this.abilityTiles = list.map((a) => {
        const tile = new AbilityTile();
        if (a.id) tile.el.dataset.ability = a.id;
        this.abilityRow.append(tile.el);
        return tile;
      });
    }
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      this.abilityTiles[i].set(a.key, this.names[i], a.cooldown01, a.seconds);
    }
  }
}
