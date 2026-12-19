// The whole DOM overlay: menus, lobby, HUD, camcorder OSD, overlays. Greek text through t() only.
// One screen at a time in the screen layer; HUD, camcorder OSD, ping wheel, scoreboard and toasts are separate layers.
// Screens that edit persistent data (settings, brightness, profile, unlocks) save through persist/store themselves
// and then call the handler with the new value.
// The profile editor opened while the lobby is up is a child of the lobby: the lobby stays alive (hidden) under it,
// lobby() calls update it there without closing the editor, and save/cancel/Esc close the editor and show the lobby
// again before the handler runs (so the client's usual "back to the lobby" call just patches it).
import './style.css';
import { el } from './dom';
import { Hud } from './hud';
import { CamHud, PingWheel, Scoreboard, Toasts } from './overlays';
import { keyLabel } from './format';
import { hasString, t } from '../core/strings';
import { loadSettings, onSaved } from '../persist/store';
import { abilityReaches } from './catalog';
import type {
  AbilityHitAt, ArchiveModel, BackHandler, BrightnessHandlers, CamHudModel, DebriefHandlers, DebriefModel, EndingHandlers, ErrorHandlers,
  HudModel, JoinHandlers, LobbyHandlers, LobbyModel, MainMenuHandlers, MainMenuModel, NoteReaderHandlers, PauseHandlers,
  PauseModel, PingWheelModel, ProfileHandlers, ProfileModel, ScoreboardModel, ScreenId, SettingsHandlers, SettingsModel,
  ToastKind, UnlocksHandlers, UnlocksModel,
} from './models';
import { NoteReader } from './reader';
import { EndingScreen, endingLines } from './screens/ending';
import UI_CFG from './ui.json';
import { scrollHint, type Screen } from './screens/common';
import type { LicenceRow } from './licenses';
import {
  brightnessScreen, creditsScreen, errorScreen, joinScreen, LoadingScreen, mainMenuScreen, pauseScreen, profileScreen,
} from './screens/menus';
import { LobbyScreen } from './screens/lobby';
import { SettingsScreen } from './screens/settings';
import { DebriefScreen } from './screens/debrief';
import { UnlocksScreen } from './screens/unlocks';
import { ArchiveScreen } from './screens/archive';

export type UiSound = 'ui_click' | 'ui_hover';

const NO_LINES: readonly [] = [];

export class UI {
  readonly root: HTMLElement;
  /** set by the client: plays ui_click / ui_hover through the audio engine */
  onSound: ((id: UiSound) => void) | null = null;
  /** true while the settings screen waits for a key to bind (the game must ignore input) */
  capturingInput = false;

  private hudLayer = el('div.es-layer.es-layer-hud');
  private camLayer = el('div.es-layer.es-layer-cam');
  private screenLayer = el('div.es-layer.es-layer-screen');
  private overlayLayer = el('div.es-layer.es-layer-overlay');
  private toastLayer = el('div.es-layer.es-layer-toast');
  private current: { id: ScreenId; s: Screen } | null = null;
  /** the lobby kept alive (hidden) while its child screen (the profile editor) is open */
  private parked: { id: ScreenId; s: Screen } | null = null;
  private screenHints: Array<() => void> = [];
  /** last prompt() text, kept when no HUD exists yet */
  private promptText: string | null = null;
  private hudView: Hud | null = null;
  private camView: CamHud | null = null;
  private wheel: PingWheel | null = null;
  private board: Scoreboard | null = null;
  private toasts = new Toasts();
  private bindings = loadSettings().bindings;
  private reader: NoteReader;
  private offSaved: () => void;
  private onKey = (e: KeyboardEvent) => {
    if (this.capturingInput || !this.current) return;
    const s = this.current.s;
    if (e.code !== 'Escape') { s.onKey?.(e); return; }
    if (!s.onEsc) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    s.onEsc();
  };

  constructor(parent: HTMLElement = document.body) {
    this.root = el('div.es-root', { 'data-es-ui': '1' }, this.hudLayer, this.camLayer, this.screenLayer, this.overlayLayer, this.toastLayer);
    this.toastLayer.append(this.toasts.el);
    // the note reader closes on the keys bound to ui.json note.closeKeys actions (use, menu) and on clicks
    this.reader = new NoteReader(() => UI_CFG.note.closeKeys.flatMap((a) => this.bindings[a] ?? []));
    this.reader.keyName = () => this.key('use');
    // while a note is up the use key closes it: the HUD's interaction prompt is hidden (CSS .is-reading)
    // and when it is put down, the HUD's faded lines come back for their hold (the player looks at the round again)
    this.reader.onOpenChange = (on) => { this.root.classList.toggle('is-reading', on); if (!on) this.hudView?.wake(); };
    this.overlayLayer.append(this.reader.el);
    parent.append(this.root);
    addEventListener('keydown', this.onKey, true);
    // rebound keys: HUD lines that name a key (hunter hints) are rebuilt
    this.offSaved = onSaved('settings', (s) => { this.bindings = s.bindings; this.hudView?.keysChanged(); });
    // UI sounds by delegation: any enabled button in a screen.
    this.screenLayer.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest?.('button');
      if (b && !b.disabled) this.onSound?.('ui_click');
    });
    this.screenLayer.addEventListener('pointerover', (e) => {
      const b = (e.target as HTMLElement).closest?.('button');
      const from = e.relatedTarget as Node | null;
      if (b && !b.disabled && !(from && b.contains(from))) this.onSound?.('ui_hover');
    });
  }

  /** id of the open screen, or null when only the HUD (or nothing) is showing */
  get screen(): ScreenId | null { return this.current?.id ?? null; }

  /** label of the first key bound to an action, for prompts like "[E] ..." (short form) */
  key(action: string, short = true): string { return keyLabel(this.bindings[action]?.[0] ?? '', short); }

  // ───────────── screens ─────────────

  private open<S extends Screen>(id: ScreenId, s: S): S {
    this.closeScreen();
    this.current = { id, s };
    this.screenLayer.append(s.el);
    s.el.dataset.screen = id;
    // every scroller gets a "more below" hint (screens never need to remember it)
    s.el.querySelectorAll<HTMLElement>('.es-scroll').forEach((sc) => this.screenHints.push(scrollHint(sc)));
    this.focusSoon(s);
    return s;
  }

  private focusSoon(s: Screen): void {
    const f = s.focus;
    if (f) requestAnimationFrame(() => { if (this.current?.s === s) f.focus({ preventScroll: true }); });
  }

  private disposeScreen(x: { s: Screen }): void {
    x.s.dispose?.();
    x.s.el.remove();
  }

  /** Remove the open screen (and a lobby parked under it). HUD and overlays stay. */
  closeScreen(): void {
    for (const off of this.screenHints) off();
    this.screenHints = [];
    const covered = !!this.current || !!this.parked;
    if (this.current) this.disposeScreen(this.current);
    this.current = null;
    if (this.parked) this.disposeScreen(this.parked);
    this.parked = null;
    // a screen was over the round (pause, settings): the HUD's faded lines come back for their hold
    if (covered) this.hudView?.wake();
  }

  /** Close the child screen and show the parked lobby again (no-op when nothing is parked). */
  private unpark(): void {
    const p = this.parked;
    if (!p) return;
    this.parked = null;
    this.closeScreen();
    p.s.el.hidden = false;
    this.current = p;
    p.s.el.querySelectorAll<HTMLElement>('.es-scroll').forEach((sc) => this.screenHints.push(scrollHint(sc)));
    this.focusSoon(p.s);
  }

  mainMenu(h: MainMenuHandlers, model: MainMenuModel | null = null): void { this.open('menu', mainMenuScreen(h, model)); }

  /** Name/outfit picker (first launch, menu, lobby). Opened over the lobby it is the lobby's child (see top). */
  profile(model: ProfileModel, h: ProfileHandlers): void {
    let parent = this.parked;
    if (!parent && this.current?.id === 'lobby') {
      parent = this.current;
      this.current = null;
    }
    this.parked = null; // keep it out of closeScreen() while the editor opens
    if (parent) parent.s.el.hidden = true;
    const back = parent ? () => this.unpark() : () => {};
    const wrapped: ProfileHandlers = {
      save: (p) => { back(); h.save(p); },
      cancel: h.cancel ? () => { back(); h.cancel?.(); } : undefined,
    };
    this.open('profile', profileScreen(model, wrapped));
    this.parked = parent;
  }

  joinDialog(code: string, h: JoinHandlers): void { this.open('join', joinScreen(code, h)); }

  /**
   * Called on every lobby change; patches the open lobby in place. While the lobby's child (profile editor) is open,
   * the lobby underneath is updated and the editor stays.
   */
  lobby(model: LobbyModel, h: LobbyHandlers): void {
    if (this.current?.id === 'lobby') { (this.current.s as LobbyScreen).update(model, h); return; }
    if (this.parked?.id === 'lobby') { (this.parked.s as LobbyScreen).update(model, h); return; }
    this.open('lobby', new LobbyScreen(model, h));
  }

  settings(model: SettingsModel, h: SettingsHandlers): void {
    this.open('settings', new SettingsScreen(model, h, (on) => { this.capturingInput = on; }));
  }

  brightness(gamma: number, h: BrightnessHandlers): void { this.open('brightness', brightnessScreen(gamma, h)); }

  /** Progress 0..1 and a strings key for the current step; repeated calls update in place. */
  loading(f01: number, labelKey: string): void {
    const s = this.current?.id === 'loading' ? (this.current.s as LoadingScreen) : this.open('loading', new LoadingScreen());
    s.update(f01, labelKey);
  }

  /** In solo the client also pauses the Sim (session.setPaused); the screen says which of the two it is. */
  pause(h: PauseHandlers | null, model: PauseModel = { solo: false, host: false }): void {
    if (!h) { if (this.current?.id === 'pause') this.closeScreen(); return; }
    this.reader.close(); // a menu over the round puts the note down
    this.open('pause', pauseScreen(h, model));
  }

  /** Returns the element the highlight-reel canvas goes into. */
  debrief(model: DebriefModel, h: DebriefHandlers): HTMLElement {
    this.hud(null); this.camHud(null); this.prompt(null); this.pingWheel(null); this.scoreboard(null);
    return this.open('debrief', new DebriefScreen(model, h)).reel;
  }

  /**
   * The clip the reel is playing (index into DebriefModel.clips) and how far into it (0..1): caption
   * "Shot 2/5 · name · 02:14 · points", the progress strip and the clip index follow. Call it every frame while a
   * clip plays (only visible changes touch the DOM). -1 = not started yet ("the tape rewinds").
   */
  debriefClip(index: number, progress01 = 0): void {
    if (this.current?.id === 'debrief') (this.current.s as DebriefScreen).setClip(index, progress01);
  }

  /**
   * The clips the reel really plays, in order (indices into DebriefModel.clips), e.g. replay/reel reelClips(...)
   * .map((c) => c.index): "Shot n/total", the strip and the clip index numbers then count only those. Call it once
   * the reel exists (before, while or after it plays: the clip playing and an ended reel stay as they are). Without
   * it every listed clip is assumed to play, in list order.
   */
  debriefPlaylist(indices: readonly number[] | null): void {
    if (this.current?.id === 'debrief') (this.current.s as DebriefScreen).setPlaylist(indices);
  }

  /**
   * The reel finished (or was skipped to the end): full strip, "end of tape", no skip button. A looping reel never
   * finishes: it keeps calling debriefClip(), the strip starts over when it comes back to the first clip, and the
   * skip button stays (it moves on to the next clip, wrapping to the first).
   */
  debriefReelDone(): void {
    if (this.current?.id === 'debrief') (this.current.s as DebriefScreen).done();
  }

  /**
   * The true ending: the finale.ending lines one by one (slow fades, white on black), the title card, then the
   * credits; h.done() when the credits are left. opts are for the sandbox and tests (other lines, faster clock).
   */
  ending(h: EndingHandlers, opts: { lines?: readonly string[]; timeScale?: number } = {}): void {
    this.clear();
    this.open('ending', new EndingScreen(opts.lines ?? endingLines(), () => this.credits({ back: () => h.done() }, undefined, t('ui.ending.continue')), opts.timeScale ?? 1));
  }

  unlocks(model: UnlocksModel, h: UnlocksHandlers): void { this.open('unlocks', new UnlocksScreen(model, h)); }

  archive(model: ArchiveModel, h: BackHandler): void { this.open('archive', new ArchiveScreen(model, h)); }

  /** assets: licence rows to list (default: docs/licenses/*.md parsed at build time; the sandbox passes fixtures) */
  credits(h: BackHandler, assets?: readonly LicenceRow[], backLabel?: string): void { this.open('credits', creditsScreen(h, assets, backLabel)); }

  /** key: a NetErrorCode ('ice_failed') or a strings key ('err.ice_failed'); unknown codes show err.unknown. */
  error(key: string, h: ErrorHandlers, params?: Record<string, string | number>): void { this.open('error', errorScreen(key, h, params)); }

  // ───────────── in round ─────────────

  /** Every frame. null hides the HUD (and puts down a note being read). */
  hud(model: HudModel | null): void {
    if (!model) {
      this.reader.close();
      if (this.hudView) { this.hudView.dispose(); this.hudView.el.remove(); this.hudView = null; }
      return;
    }
    // downed, caught, out: the paper drops (the catch is its own moment)
    if (model.life !== 'alive' && this.reader.open) this.reader.close();
    if (!this.hudView) {
      this.hudView = new Hud();
      this.hudView.pingKey = () => this.key('ping');
      this.hudView.keyOf = (action) => this.key(action);
      this.hudView.prompt(this.promptText);
      this.hudLayer.append(this.hudView.el);
    }
    // a screen over the round (the pause menu a real round opens behind, settings): the fade clocks do not run
    if (this.current) this.hudView.wake();
    this.hudView.update(model);
  }

  /** Every frame while the camcorder is raised; null when lowered. */
  camHud(model: CamHudModel | null): void {
    if (!model) {
      if (this.camView) { this.camView.el.remove(); this.camView = null; this.root.classList.remove('is-cam'); }
      return;
    }
    if (!this.camView) { this.camView = new CamHud(); this.camLayer.append(this.camView.el); this.root.classList.add('is-cam'); }
    this.camView.update(model, this.hudView?.lastObjective ?? NO_LINES);
  }

  /** Interaction prompt, e.g. "[E] Take the fuse" (in Greek) (a leading [..] is drawn as a key cap). */
  prompt(text: string | null): void {
    this.promptText = text;
    this.hudView?.prompt(text);
  }

  pingWheel(model: PingWheelModel | null): void {
    if (!model) { if (this.wheel) { this.wheel.el.remove(); this.wheel = null; } return; }
    if (!this.wheel) { this.wheel = new PingWheel(); this.overlayLayer.append(this.wheel.el); }
    this.wheel.update(model);
  }

  /** While shown (Tab held) the HUD's faded lines come back too; they fade again ui.json hud.fade.holdS after. */
  scoreboard(model: ScoreboardModel | null): void {
    if (!model) { if (this.board) { this.board.el.remove(); this.board = null; } return; }
    if (!this.board) { this.board = new Scoreboard(); this.overlayLayer.append(this.board.el); }
    this.board.update(model);
    this.hudView?.reveal();
  }

  toast(text: string, kind: ToastKind = 'info'): void { this.toasts.add(text, kind); }

  /**
   * Survivors: a monster player used an ability (GameEvent 'ability' that is not ours). Shows a short line over the
   * view from strings ui.hunt.hit.<id> only when it reached this player (ui.json hunt.hitReach): the bell for
   * everyone; cut_lights / slam_door only within their reach of at.pos (the event's pos) from at.listener (where
   * this player's view is: the body, or the followed player when spectating). Without both positions a ranged
   * ability shows nothing. Abilities without a line (lunge, grab, the deceptive ones) never show one.
   * Returns whether a line was shown.
   */
  abilityHit(id: string, at?: AbilityHitAt): boolean {
    const key = `ui.hunt.hit.${id}`;
    if (!this.hudView || !hasString(key) || !abilityReaches(id, at)) return false;
    this.hudView.strike(t(key));
    return true;
  }

  /**
   * A story note picked up in the round (id from notes.el.json), held up over the view without pausing anything.
   * Closes on the 'use' key, Esc, a click, pause(), a non-alive HUD, or readNote(null). Shows the Archive count
   * (stored notes + this one) and, when this note completes the Archive, that the finale is open. A note already
   * up is put down first (its closed() fires). Returns false for an unknown id (nothing shown).
   */
  readNote(id: string | null, h?: NoteReaderHandlers): boolean {
    if (!id) { this.reader.close(); return false; }
    return this.reader.show(id, h);
  }

  /** id of the note being read, or null */
  get noteOpen(): string | null { return this.reader.open; }

  /** Everything off: screen, HUD, OSD, overlays, toasts. */
  clear(): void {
    this.reader.close();
    this.closeScreen();
    this.promptText = null; // a new HUD must not show an old round's prompt
    this.hud(null); this.camHud(null); this.pingWheel(null); this.scoreboard(null);
    this.toasts.clear();
  }

  dispose(): void {
    this.clear();
    this.reader.dispose();
    removeEventListener('keydown', this.onKey, true);
    this.offSaved();
    this.root.remove();
  }
}

export { keyLabel, pingLabel, tapeCounter } from './format';
export { pingSegmentAt, PING_ORDER } from './overlays';
