// Boot: settings/profile → UI → audio → render context (quality) → first-launch brightness + profile → main menu →
// session (solo / host / join) → lobby → GameClient rounds → debrief. URL params: see src/client/params.ts.
import { QUALITY, TUNING, type QualityId } from './core/config';
import { hasString, t } from './core/strings';
import { createRenderContext, detectQuality, rendererName, type RenderContext } from './render/renderer';
import { AudioEngine } from './audio/audio';
import { UI } from './ui/ui';
import type { LobbyModel } from './ui/models';
import {
  addRoundResult, loadProfile, loadProgress, loadSettings, needsCalibration, needsProfile, onSaved, saveProfile,
  turnServers, type Settings, type StoredProfile,
} from './persist/store';
import {
  createHostSession, createSoloSession, joinSession, NetError, type HostStartOptions, type Profile, type Session, type SessionOptions,
} from './net/session';
import { normalizeRoomCode } from './net/roomcode';
import type * as THREE from 'three';
import type { Sim as SimClass } from './sim/sim';
import type { GameEvent, RoundResult, RoundStart } from './sim/types';
import type { GameClient, RoundStage } from './client/game';
import type { ReelPlayer } from './replay/reel';
import { parseParams, type UrlParams } from './client/params';
import { FpsCounter, FrameStatsLog } from './debug/stats';
import { CLIENT } from './client/config';
import { DebugOverlay } from './debug/overlay';
import { installHooks } from './debug/hooks';

const DETECT_KEY = 'es.detectedQuality';
// Round code loads on demand through a glob (a missing module is a clear runtime error, not a dead menu).
const ROUND_CODE = import.meta.glob(['./sim/sim.ts', './client/game.ts', './core/assets.ts', './replay/reel.ts']);

/** Cached auto-detect result ({ id, gpu }), or null when absent/corrupt. */
function readDetected(): { id: QualityId; gpu: string } | null {
  try { return JSON.parse(localStorage.getItem(DETECT_KEY) ?? 'null') as { id: QualityId; gpu: string } | null; } catch { return null; }
}

type Screen = 'boot' | 'menu' | 'lobby' | 'loading' | 'round' | 'debrief' | 'error' | 'other';

export class App {
  readonly params: UrlParams;
  settings: Settings;
  profile: StoredProfile;
  readonly ui: UI;
  readonly audio: AudioEngine;
  rc!: RenderContext;
  session: Session | null = null;
  game: GameClient | null = null;
  screen: Screen = 'boot';
  detected: QualityId | null = null;
  lastResult: RoundResult | null = null;
  lastError: string | null = null;
  /** the debrief's highlight reel (plays inside the finished round's level) */
  reel: ReelPlayer | null = null;
  /** why no reel plays this debrief (tests / debug): null when one plays */
  reelNote: string | null = null;
  readonly frames = new FrameStatsLog();
  fps: FpsCounter | null = null;
  overlay: DebugOverlay | null = null;
  private sessionUnsub: Array<() => void> = [];
  private lastT = performance.now();
  private gameRoot: HTMLElement;
  private uiRoot: HTMLElement;
  private roundStartedAt = 0;
  private autoStarted = false;
  private assetsReady = false;
  private reelModule: typeof import('./replay/reel') | null = null;
  private pendingStage: RoundStage | null = null;

  constructor() {
    this.params = parseParams(location.search, location.hash);
    this.settings = loadSettings();
    this.profile = loadProfile();
    const app = document.getElementById('app')!;
    this.gameRoot = document.createElement('div');
    this.gameRoot.id = 'game';
    Object.assign(this.gameRoot.style, { position: 'fixed', inset: '0' });
    this.uiRoot = document.createElement('div');
    this.uiRoot.id = 'ui';
    app.append(this.gameRoot, this.uiRoot);
    this.ui = new UI(this.uiRoot);
    this.audio = new AudioEngine();
    // the whole bank loads in the background from boot (rounds await the same promise); UI clicks once it is in
    let audioReady = false;
    this.audio.load().then(() => { audioReady = true; }).catch((e: unknown) => console.warn('[client] audio bank failed to load', e));
    this.ui.onSound = (id) => { if (audioReady) this.audio.play(id, { bus: 'ui' }); };
    const resume = () => { void this.audio.resume(); };
    window.addEventListener('pointerdown', resume, { capture: true });
    window.addEventListener('keydown', resume, { capture: true });
    onSaved('settings', (s) => this.applySettings(s));
    onSaved('profile', (p) => { this.profile = p; this.session?.setProfile(this.netProfile()); });
  }

  // ───────────────────────────── boot ─────────────────────────────

  async boot(): Promise<void> {
    const forced = this.params.quality;
    const saved = this.settings.quality !== 'auto' ? this.settings.quality : null;
    let cached = readDetected();
    if (cached && !QUALITY[cached.id]) cached = null;
    const initial: QualityId = forced ?? saved ?? cached?.id ?? 'medium';
    this.rc = createRenderContext(this.gameRoot, QUALITY[initial]);
    // auto quality: detect once per GPU, cache the answer (the setting stays 'auto')
    if (!forced && !saved) {
      const gpu = rendererName(this.rc.renderer);
      if (cached && cached.gpu === gpu) this.detected = cached.id;
      else if (!this.params.test) {
        this.ui.loading(0, 'ui.loading.title');
        this.detected = await detectQuality(this.rc.renderer);
        localStorage.setItem(DETECT_KEY, JSON.stringify({ id: this.detected, gpu }));
      } else this.detected = initial;
      if (this.detected && QUALITY[this.detected] !== this.rc.quality) this.rc.setQuality(QUALITY[this.detected]);
    }
    // FPS is always measured (HUD shows it when settings.showFps); the corner counter is the ?debug=1 one
    this.fps = new FpsCounter(document.body, this.params.debug);
    if (this.params.debug) {
      this.overlay = new DebugOverlay(this);
      window.addEventListener('keydown', (e) => { if (e.code === 'F3') { e.preventDefault(); this.overlay?.toggle(); } });
    }
    for (const b of ['master', 'sfx', 'amb', 'music', 'ui'] as const) this.audio.setBus(b, this.settings.volumes[b]);
    installHooks(this);
    this.rc.renderer.setAnimationLoop(() => this.tick());

    if (this.params.autostart) { await this.autostart(); return; }
    await this.firstLaunch();
    if (this.params.joinCode) { this.openJoin(this.params.joinCode); return; }
    this.menu();
  }

  private async firstLaunch(): Promise<void> {
    if (needsCalibration()) {
      await new Promise<void>((resolve) => {
        this.screen = 'other';
        this.ui.brightness(this.settings.brightness, {
          change: () => { /* the calibration symbol previews itself; the game applies it through PostChain */ },
          done: () => { this.settings = loadSettings(); resolve(); },
        });
      });
    }
    if (needsProfile()) {
      await new Promise<void>((resolve) => {
        this.screen = 'other';
        this.ui.profile({ profile: this.profile, progress: loadProgress(), first: true }, {
          save: () => { this.profile = loadProfile(); resolve(); },
        });
      });
    }
  }

  private applySettings(s: Settings): void {
    const qualityChanged = s.quality !== this.settings.quality;
    this.settings = s;
    if (qualityChanged && !this.params.quality) {
      const id: QualityId = s.quality === 'auto' ? (this.detected ?? 'medium') : s.quality;
      if (QUALITY[id] !== this.rc.quality) this.rc.setQuality(QUALITY[id]);
    }
    this.game?.applySettings(s);
    for (const b of ['master', 'sfx', 'amb', 'music', 'ui'] as const) this.audio.setBus(b, s.volumes[b]);
  }

  netProfile(): Profile {
    return { name: this.profile.name || this.params.name || 'P', outfit: this.profile.outfit, gear: [...this.profile.gear] };
  }

  /** The round code (Sim, level, renderer glue) loads on demand: the menus come up without it. */
  private async loadRoundCode(): Promise<{ Sim: typeof SimClass; GameClient: typeof GameClient }> {
    const need = async <T>(path: string): Promise<T> => {
      const load = ROUND_CODE[path];
      if (!load) throw new Error(`[client] ${path} is missing: the round cannot start`);
      return (await load()) as T;
    };
    const [sim, game, reel] = await Promise.all([
      need<{ Sim: typeof SimClass }>('./sim/sim.ts'),
      need<{ GameClient: typeof GameClient }>('./client/game.ts'),
      need<typeof import('./replay/reel')>('./replay/reel.ts'),
    ]);
    this.reelModule = reel;
    // core/assets.ts (KTX2/Meshopt/Draco decoders for the level view) is optional while the level view is missing
    if (!this.assetsReady) {
      this.assetsReady = true;
      const loadAssets = ROUND_CODE['./core/assets.ts'];
      if (loadAssets) ((await loadAssets()) as { initAssets(r: THREE.WebGLRenderer): void }).initAssets(this.rc.renderer);
      else console.info('[client] src/core/assets.ts is not in this build (GLB decoders not configured)');
    }
    return { Sim: sim.Sim, GameClient: game.GameClient };
  }

  private async sessionOptions(): Promise<SessionOptions> {
    const { Sim } = await this.loadRoundCode();
    return {
      transport: this.params.net,
      turn: turnServers(this.settings),
      // ?nomonster=1 / ?nodirector=1 / ?nocatch=1 (tests): SimFlags — the monster exists but never wakes / no scares /
      // an awake monster never catches
      simFactory: (o) => new Sim({ ...o, flags: { monsterDisabled: this.params.nomonster, directorDisabled: this.params.nodirector, noCatch: this.params.nocatch } }),
    };
  }

  /**
   * Every round this session starts: ?seed=N (tests) forces the seed, otherwise the host rolls a fresh one; ?floor=
   * (tests) forces the floor (the lobby's choice was set to it too, applyParamSetup).
   */
  private startOpts(): HostStartOptions | undefined {
    const o: HostStartOptions = {};
    if (this.params.seed !== null) o.seed = this.params.seed;
    if (this.params.floor) o.floor = this.params.floor;
    return Object.keys(o).length ? o : undefined;
  }

  // ───────────────────────────── menus ─────────────────────────────

  menu(): void {
    this.leaveSession();
    this.screen = 'menu';
    const prog = loadProgress();
    this.ui.mainMenu({
      solo: () => void this.startSolo(),
      host: () => void this.startHost(),
      join: () => this.openJoin(''),
      unlocks: () => { this.screen = 'other'; this.ui.unlocks({ progress: loadProgress(), profile: this.profile }, { back: () => this.menu(), changed: (st) => { this.profile = st.profile; } }); },
      archive: () => { this.screen = 'other'; this.ui.archive({ found: loadProgress().notes }, { back: () => this.menu() }); },
      settings: () => this.openSettings(() => this.menu()),
      credits: () => { this.screen = 'other'; this.ui.credits({ back: () => this.menu() }); },
      profile: () => this.openProfile(() => this.menu()),
    }, { name: this.profile.name, outfit: this.profile.outfit, points: prog.points });
  }

  openSettings(back: () => void): void {
    this.screen = this.game?.active ? this.screen : 'other';
    this.ui.settings({ settings: this.settings, detectedQuality: this.detected }, {
      change: (s) => this.applySettings(s),
      close: back,
      calibrate: () => this.ui.brightness(this.settings.brightness, {
        change: (g) => this.game?.currentRound?.post.setBrightness(g),
        done: () => { this.settings = loadSettings(); this.openSettings(back); },
      }),
    });
  }

  openProfile(back: () => void): void {
    this.ui.profile({ profile: this.profile, progress: loadProgress(), first: false }, {
      save: () => { this.profile = loadProfile(); this.session?.setProfile(this.netProfile()); back(); },
      cancel: back,
    });
  }

  openJoin(code: string): void {
    this.screen = 'other';
    this.ui.joinDialog(code, {
      submit: (c) => void this.startJoin(c),
      cancel: () => this.menu(),
      normalize: normalizeRoomCode,
    });
  }

  // ───────────────────────────── sessions ─────────────────────────────

  async startSolo(): Promise<Session | null> {
    try {
      const opts = await this.sessionOptions();
      const s = createSoloSession(this.netProfile(), { simFactory: opts.simFactory });
      await this.adopt(s);
      this.showLobby();
      return s;
    } catch (e) {
      this.fail(e);
      return null;
    }
  }

  async startHost(): Promise<Session | null> {
    this.ui.loading(0, 'ui.loading.step.players');
    try {
      const s = await createHostSession(this.netProfile(), await this.sessionOptions());
      await this.adopt(s);
      this.showLobby();
      return s;
    } catch (e) {
      this.fail(e);
      return null;
    }
  }

  async startJoin(code: string): Promise<Session | null> {
    this.ui.loading(0, 'ui.loading.step.players');
    try {
      await this.loadRoundCode();
      const s = await joinSession(code, this.netProfile(), { transport: this.params.net, turn: turnServers(this.settings) });
      await this.adopt(s);
      this.showLobby();
      return s;
    } catch (e) {
      this.fail(e, () => void this.startJoin(code));
      return null;
    }
  }

  private async adopt(s: Session): Promise<void> {
    const { GameClient } = await this.loadRoundCode();
    this.leaveSession();
    this.session = s;
    // the GameClient exists for the whole session, so it is subscribed before any roundStart arrives
    this.game = new GameClient(s, this.ui, this.audio, this.settings, {
      rc: this.rc, params: this.params,
      onLeave: () => this.menu(),
      onSettings: () => this.openSettings(() => { if (this.game?.active) this.game.showPause(); else this.showLobby(); }),
    });
    this.game.noiseHook = (p, r, k) => this.overlay?.addNoise(p, r, k);
    if (this.overlay?.visible) this.overlay.toggle(true);
    this.sessionUnsub.push(
      s.on('lobby', () => this.onLobby()),
      s.on('event', (ev) => this.onSessionEvent(ev)),
      s.on('error', (err) => this.onNetError(err.code, err.detail)),
      s.on('closed', (c) => this.onClosed(c.reason, c.code)),
      s.on('notice', (n) => { if (this.screen === 'round' || this.screen === 'lobby') this.ui.toast(t(`client.notice.${n.code}`), 'warn'); }),
    );
  }

  leaveSession(): void {
    this.disposeReel();
    for (const u of this.sessionUnsub) u();
    this.sessionUnsub = [];
    this.game?.dispose();
    this.game = null;
    const s = this.session;
    this.session = null;
    s?.close();
  }

  showLobby(): void {
    const s = this.session;
    if (!s) return;
    this.disposeReel();
    this.screen = 'lobby';
    const model: LobbyModel = {
      lobby: s.lobby(), localId: s.localId, role: s.role, joinLink: s.joinLink(), progress: loadProgress(),
    };
    this.ui.lobby(model, {
      setReady: (r) => s.setReady(r),
      setup: (p) => s.hostSetup(p),
      start: () => s.hostStart(this.startOpts()),
      leave: () => this.menu(),
      editProfile: () => this.openProfile(() => this.showLobby()),
    });
  }

  private onLobby(): void {
    if (this.screen === 'lobby') this.showLobby();
    this.maybeAutoStart();
  }

  private onSessionEvent(ev: GameEvent): void {
    switch (ev.e) {
      case 'roundStart': void this.beginRound(ev.start); break;
      case 'roundEnd': this.onRoundEnd(ev.result); break;
      case 'phase': if (ev.phase === 'lobby') { this.game?.endRound(); this.showLobby(); } break;
      case 'hostLeft': this.onClosed('host_left'); break;
      default: break;
    }
  }

  private async beginRound(start: RoundStart): Promise<void> {
    if (!this.game) return;
    this.disposeReel();
    this.screen = 'loading';
    this.lastResult = null;
    try {
      await this.game.startRound(start);
      this.screen = 'round';
      this.roundStartedAt = performance.now();
      this.frames.clear();
    } catch (e) {
      console.error('[client] round failed to start', e);
      this.fail(e);
    }
  }

  private onRoundEnd(result: RoundResult): void {
    this.lastResult = result;
    const delay = TUNING.round.endScreenDelayS * 1000; // the catch cam / last moments play out first
    window.setTimeout(() => this.showDebrief(result), delay);
  }

  private showDebrief(result: RoundResult): void {
    const s = this.session;
    const g = this.game;
    if (!s || !g) return;
    const round = g.currentRound;
    const roster = round?.start.roster ?? [];
    const mode = round?.start.mode ?? 'coop';
    const notes = round ? [...round.model.notes] : [];
    // the level stays built: the reel replays the round inside it
    const stage = g.detachStage();
    const me = result.stats[s.localId];
    const award = addRoundResult(me?.points ?? 0, notes);
    this.pendingStage = stage; // held through the ending sequence; disposeReel() frees it if the debrief never opens
    const open = (): void => { this.pendingStage = null; this.openDebrief(result, roster, mode, award, stage); };
    // the true ending (M6): the ending sequence and the credits come first, then the round's debrief
    if (result.outcome === 'finale_complete' || result.finale) {
      this.screen = 'other';
      this.ui.ending({ done: open });
    } else open();
  }

  private openDebrief(result: RoundResult, roster: RoundStart['roster'], mode: RoundStart['mode'], award: ReturnType<typeof addRoundResult>, stage: RoundStage | null): void {
    const s = this.session;
    if (!s) { stage?.dispose(); return; }
    this.disposeReel();
    this.screen = 'debrief';
    const hostish = s.role !== 'client';
    let reel: ReelPlayer | null = null;
    const el = this.ui.debrief({
      outcome: result.outcome,
      mode,
      monsterWon: result.monsterWon,
      shotDone: result.shotDone,
      players: roster.map((r) => ({
        id: r.id, name: r.name, outfit: r.outfit, role: r.role, isLocal: r.id === s.localId,
        stats: result.stats[r.id] ?? { shots: 0, downs: 0, revives: 0, timeAlive: 0, escaped: false, points: 0, itemsDelivered: 0 },
      })),
      clips: result.clips,
      points: { before: award.before, earned: award.earned, after: award.after },
      newNotes: award.newNotes,
      progress: loadProgress(),
    }, {
      skip: () => reel?.skip(),
      again: hostish ? () => s.hostStart(this.startOpts()) : undefined,
      lobby: hostish ? () => s.hostReturnToLobby() : undefined,
      menu: () => this.menu(),
    });
    reel = this.startReel(result, stage, el);
    this.reel = reel;
    // clips listed but nothing to replay them from: the strip must not wait for a tape that never comes
    if (!reel && result.clips.length) this.ui.debriefReelDone();
  }

  /** The highlight reel: RoundResult.reel from the host, else this client's own replay log of the round. */
  private startReel(result: RoundResult, stage: RoundStage | null, el: HTMLElement): ReelPlayer | null {
    const clips = result.clips;
    if (!stage) { this.reelNote = 'no round stage'; return null; }
    if (!clips.length) { this.reelNote = 'no clips'; stage.dispose(); return null; }
    const mod = this.reelModule;
    if (!mod) { this.reelNote = 'reel module not loaded'; stage.dispose(); return null; }
    const own = stage.recorder.extract(clips, { seed: stage.start.seed, floor: stage.start.floor, roster: stage.start.roster }, CLIENT.reel.padS);
    const host = result.reel;
    const useHost = !!host && host.seed === stage.start.seed && host.floor === stage.start.floor && mod.reelClips(clips, host).length > 0;
    const data = useHost ? host! : own;
    if (!mod.reelClips(clips, data).length) { this.reelNote = 'no frames for the clips'; stage.dispose(); return null; }
    this.reelNote = null;
    // the caption and the clip index count only the clips the reel really plays (clips without frames are skipped)
    this.ui.debriefPlaylist(mod.reelClips(clips, data).map((c) => c.index));
    return new mod.ReelPlayer(stage, data, clips, el, {
      onClip: (i, p) => this.ui.debriefClip(i, p),
      onDone: () => this.ui.debriefReelDone(),
    }, useHost ? 'host' : 'client');
  }

  disposeReel(): void {
    this.reel?.dispose();
    this.reel = null;
    this.pendingStage?.dispose();
    this.pendingStage = null;
  }

  private onNetError(code: string, detail?: string): void {
    console.warn(`[client] session error ${code}${detail ? ': ' + detail : ''}`);
    this.lastError = code;
    // broker hiccups while already connected are survivable: only a toast in the round
    if (code === 'broker_unreachable' && (this.screen === 'round' || this.screen === 'lobby')) return;
    this.showError(code);
  }

  private onClosed(reason: 'host_left' | 'kicked' | 'closed' | 'failed', netCode?: string): void {
    if (reason === 'closed') return; // we closed it ourselves
    const byReason = reason === 'failed' ? 'ice_failed' : reason === 'kicked' ? 'kicked' : 'host_left';
    // a more precise code when the UI has words for it (reel_lost: the host left before the round's result came)
    const code = netCode && hasString(`err.${netCode}`) ? netCode : byReason;
    this.lastError = code;
    // the round's result is already here (the debrief, or the ending before it): the host leaving changes nothing
    // the player is looking at; only 'again' / 'lobby' are gone, and those are the host's buttons anyway
    if (code === 'host_left' && this.lastResult && (this.screen === 'debrief' || this.screen === 'other' || this.screen === 'round')) {
      this.ui.toast(t('client.toast.host_left'), 'warn');
      return;
    }
    this.game?.endRound();
    this.showError(code);
  }

  private showError(code: string, retry?: () => void): void {
    this.screen = 'error';
    this.game?.endRound();
    this.disposeReel();
    // a code without its own words (sim_failed ...) reads as the generic error, never as a raw key
    if (!hasString(`err.${code}`)) code = 'unknown';
    this.ui.error(`err.${code}`, {
      back: () => this.menu(),
      retry,
      settings: code === 'ice_failed' ? () => this.openSettings(() => this.menu()) : undefined,
    });
  }

  private fail(e: unknown, retry?: () => void): void {
    const code = e instanceof NetError ? e.code : 'unknown';
    if (!(e instanceof NetError)) console.error(e);
    this.lastError = code;
    this.showError(code, retry);
  }

  // ───────────────────────────── tests: ?autostart ─────────────────────────────

  private async autostart(): Promise<void> {
    const p = this.params;
    if (!this.profile.name) {
      const name = p.name ?? (p.autostart === 'join' ? 'Bot' : 'Host');
      saveProfile({ name, outfit: this.profile.outfit, gear: [] });
      this.profile = loadProfile();
    } else if (p.name) {
      this.profile = { ...this.profile, name: p.name };
    }
    if (p.autostart === 'solo') {
      const s = await this.startSolo();
      if (s) this.applyParamSetup(s);
      s?.hostStart(this.startOpts());
      return;
    }
    if (p.autostart === 'host') {
      const s = await this.startHost();
      if (s) this.applyParamSetup(s);
      s?.setReady(true);
      this.maybeAutoStart();
      return;
    }
    if (p.autostart === 'join' && p.code) {
      const s = await this.startJoin(p.code);
      s?.setReady(true);
    }
  }

  /** ?floor= / ?monster= / ?mode= / ?hunter= (tests): the lobby choices a host would make, through the same call. */
  private applyParamSetup(s: Session): void {
    const p = this.params;
    const setup: Parameters<Session['hostSetup']>[0] = {};
    if (p.floor) setup.floor = p.floor;
    if (p.monster) setup.monster = p.monster;
    if (p.mode && s.role === 'host') setup.mode = p.mode;
    if (p.hunter && s.role === 'host') setup.monsterPlayer = p.hunter;
    if (Object.keys(setup).length) s.hostSetup(setup);
  }

  private maybeAutoStart(): void {
    const s = this.session;
    if (!s || this.params.autostart !== 'host' || this.autoStarted || s.role !== 'host') return;
    const players = s.lobby().players.filter((x) => x.connected);
    if (players.length >= this.params.players && players.every((x) => x.ready)) {
      this.autoStarted = true;
      s.hostStart(this.startOpts());
    }
  }

  // ───────────────────────────── loop ─────────────────────────────

  private tick(): void {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - this.lastT) / 1000));
    this.lastT = now;
    const g = this.game;
    if (g?.currentRound) { // keeps rendering after roundEnd until the debrief (the catch cam, the last seconds)
      g.fpsValue = this.settings.showFps ? (this.fps?.value ?? null) : null;
      const c0 = performance.now();
      g.frame(dt);
      const cpuMs = performance.now() - c0;
      const info = this.rc.renderer.info;
      this.frames.push({ t: now, ms: dt * 1000, cpuMs, calls: info.render.calls, triangles: info.render.triangles, programs: info.programs?.length ?? 0 });
    }
    else if (this.reel) this.reel.update(dt);
    this.fps?.tick(dt, g?.active ? `${this.rc.renderer.info.render.calls} dc` : '');
  }

  roundAgeS(): number { return this.screen === 'round' ? (performance.now() - this.roundStartedAt) / 1000 : 0; }
}

const app = new App();
(window as unknown as { __app: App }).__app = app;
app.boot().catch((e) => {
  console.error('[client] boot failed', e);
});
