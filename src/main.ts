// Boot: settings/profile → UI → audio → render context (quality) → first-launch brightness + profile → main menu →
// session (solo / host / join) → lobby → GameClient rounds → debrief. URL params: see src/client/params.ts.
import { QUALITY, TUNING, type QualityId } from './core/config';
import { hasString, t } from './core/strings';
import { createRenderContext, detectQuality, rendererName, type RenderContext } from './render/renderer';
import { AudioEngine } from './audio/audio';
import { playEndingMusic, type EndingMusic } from './audio/ambience';
import { UI } from './ui/ui';
import type { LobbyModel } from './ui/models';
import {
  addRoundResult, loadProfile, loadProgress, loadSettings, needsCalibration, needsProfile, onSaved, saveProfile,
  turnServers, type Settings, type StoredProfile,
} from './persist/store';
import {
  createHostSession, createSoloSession, joinSession, NetError, type HostStartOptions, type Profile, type Session, type SessionOptions,
} from './net/session';
import { displayRoomCode, normalizeRoomCode, roomFromHash } from './net/roomcode';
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
  /** the reel waiting for the group's start (RoundResult.reelStartAt on the host clock) */
  reelPending: { stage: RoundStage; at: number; deadline: number; openedWallMs: number; openedAt: number; make: (seekS: number) => ReelPlayer } | null = null;
  /** when this page's reel started (tests: the start spread across players): the host time it was due, the host clock
   *  then, the seconds skipped to catch up, the wall clock (ms, comparable between pages on one machine) */
  reelSync: { at: number; serverNow: number; seekS: number; wallMs: number; openedWallMs: number; resultAt: number; openedAt: number } | null = null;
  /** the host clock when this page got the round's result (tests: the reel's timeline) */
  resultAt = 0;
  readonly frames = new FrameStatsLog();
  fps: FpsCounter | null = null;
  overlay: DebugOverlay | null = null;
  private sessionUnsub: Array<() => void> = [];
  private lastT = performance.now();
  private gameRoot: HTMLElement;
  private uiRoot: HTMLElement;
  private roundStartedAt = 0;
  private autoStarted = false;
  /** ?autostart=join: still to ready up (held while the lobby is in a round) */
  private autoReady = false;
  private assetsReady = false;
  private reelModule: typeof import('./replay/reel') | null = null;
  private pendingStage: RoundStage | null = null;
  /** the true ending's music (audio playEndingMusic), while the ending and the credits play */
  endingMusic: EndingMusic | null = null;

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
    this.launched = true;
    // an invite link (#join=CODE) joins by itself once the first-launch screens are done (BRIEF 4: open the link and
    // land in the lobby); opening another link in this tab later (hashchange) does the same from the menu
    window.addEventListener('hashchange', () => this.onHashChange());
    const id = roomFromHash(location.hash);
    if (id) { void this.joinFromLink(id); return; }
    this.menu();
  }

  /** the first-launch screens are done (a link opened before that waits for them) */
  private launched = false;

  private onHashChange(): void {
    const id = roomFromHash(location.hash);
    if (!id || !this.launched) return;
    // only from outside a session: a lobby or a round is not left behind for a link
    if (this.session && (this.screen === 'lobby' || this.screen === 'loading' || this.screen === 'round' || this.screen === 'debrief')) {
      console.info(`[client] invite link ${id} ignored: already in a session`);
      return;
    }
    void this.joinFromLink(id);
  }

  /** Join the room of an invite link, saying which room (its Greek code, as the lobby shows it). */
  async joinFromLink(id: string): Promise<Session | null> {
    this.ui.toast(t('client.join.link', { code: displayRoomCode(id) }), 'info');
    return this.startJoin(id);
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
    // ?gear= (autostart tests) takes gear into the round without owning it; the saved profile is untouched
    const gear = this.params.autostart && this.params.gear ? this.params.gear : this.profile.gear;
    return { name: this.profile.name || this.params.name || 'P', outfit: this.profile.outfit, gear: [...gear] };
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
    // a code is shown the way the lobby shows it (Greek letters), whatever form it came in
    const id = code ? normalizeRoomCode(code) : null;
    this.ui.joinDialog(id ? displayRoomCode(id) : code, {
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
    this.maybeAutoReady();
    this.maybeAutoStart();
  }

  private onSessionEvent(ev: GameEvent): void {
    switch (ev.e) {
      case 'roundStart': void this.beginRound(ev.start); break;
      case 'roundEnd': this.onRoundEnd(ev.result); break;
      case 'phase': if (ev.phase === 'lobby') { this.game?.abortLoad(); this.game?.endRound(); this.showLobby(); } break;
      case 'hostLeft': this.onClosed('host_left'); break;
      default: break;
    }
  }

  /** counts round starts: a build that finishes after its round ended (or after a newer start) is not shown */
  private roundToken = 0;
  /** the round token whose result (roundEnd) has arrived */
  private endedToken = -1;

  private async beginRound(start: RoundStart): Promise<void> {
    if (!this.game) return;
    const token = ++this.roundToken;
    this.disposeReel();
    this.screen = 'loading';
    this.lastResult = null;
    this.lastRoundStart = start;
    try {
      const built = await this.game.startRound(start);
      // never a dead round: a build abandoned because its round ended (the debrief comes), the group went back to the
      // lobby or a newer round began, shows nothing; a build that came up after its round ended waits for the debrief;
      // one that finished under another screen (lobby, error) is dropped
      if (!built || token !== this.roundToken) return;
      // built after its result came: the debrief timer takes the stage for the reel; once the debrief is up there is
      // nothing to play it in
      // (the screen may have changed while the build awaited: read it afresh)
      const now = this.screen as Screen;
      if (this.endedToken === token) { if (now === 'debrief') this.game.endRound(); return; }
      if (now !== 'loading') { this.game.endRound(); return; }
      this.screen = 'round';
      this.roundStartedAt = performance.now();
      this.frames.clear();
    } catch (e) {
      console.error('[client] round failed to start', e);
      this.fail(e);
    }
  }

  /** the last roundStart this page saw (a debrief for a round that never finished loading here still has its roster) */
  private lastRoundStart: RoundStart | null = null;

  private onRoundEnd(result: RoundResult): void {
    this.lastResult = result;
    this.endedToken = this.roundToken;
    this.resultAt = this.session?.serverTime() ?? 0;
    // still loading the round that just ended: stop building it, nothing of it will be played
    if (this.game?.isLoading) this.game.abortLoad();
    const delay = TUNING.round.endScreenDelayS * 1000; // the catch cam / last moments play out first
    window.setTimeout(() => this.showDebrief(result), delay);
  }

  private showDebrief(result: RoundResult): void {
    const s = this.session;
    const g = this.game;
    if (!s || !g) return;
    // a newer round began meanwhile ('again' before this page's debrief came up): this result is stale
    if (this.lastResult !== result) return;
    if (g.isLoading) g.abortLoad();
    const round = g.currentRound;
    // a round that never finished loading here still has its players (its roundStart)
    const start = round?.start ?? this.lastRoundStart;
    const roster = start?.roster ?? [];
    const mode = start?.mode ?? 'coop';
    const notes = round ? [...round.model.notes] : [];
    // the level stays built: the reel replays the round inside it
    const stage = g.detachStage();
    const me = result.stats[s.localId];
    const award = addRoundResult(me?.points ?? 0, notes);
    this.pendingStage = stage; // held through the ending sequence; disposeReel() frees it if the debrief never opens
    const open = (): void => { this.pendingStage = null; this.openDebrief(result, roster, mode, award, stage); };
    // the true ending (M6): the ending sequence and the credits come first (ui.ending chains them), under the music
    // box (audio playEndingMusic: it starts on its own beat and fades in; stop() fades it out), then the debrief
    if (result.outcome === 'finale_complete' || result.finale) {
      this.screen = 'other';
      this.stopEndingMusic();
      this.endingMusic = playEndingMusic(this.audio);
      this.ui.ending({ done: () => { this.stopEndingMusic(); open(); } });
    } else open();
  }

  private openDebrief(result: RoundResult, roster: RoundStart['roster'], mode: RoundStart['mode'], award: ReturnType<typeof addRoundResult>, stage: RoundStage | null): void {
    const s = this.session;
    if (!s) { stage?.dispose(); return; }
    this.disposeReel();
    this.screen = 'debrief';
    const hostish = s.role !== 'client';
    // the round's toasts (someone went down ...) do not stay over the debrief (nor its HUD, prompt or OSD)
    this.ui.clear();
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
      skip: () => this.reel?.skip(),
      again: hostish ? () => s.hostStart(this.startOpts()) : undefined,
      lobby: hostish ? () => s.hostReturnToLobby() : undefined,
      menu: () => this.menu(),
    });
    // clips listed but nothing to replay them from: the strip must not wait for a tape that never comes
    if (!this.startReel(result, stage, el) && result.clips.length) this.ui.debriefReelDone();
  }

  /**
   * The highlight reel: RoundResult.reel from the host, else this client's own replay log of the round. It starts when
   * the host clock reaches RoundResult.reelStartAt (DECISIONS 15: the group watches together; without it, at once).
   * Returns false when there is nothing to play.
   */
  private startReel(result: RoundResult, stage: RoundStage | null, el: HTMLElement): boolean {
    const clips = result.clips;
    const s = this.session;
    if (!stage || !s) { this.reelNote = 'no round stage'; stage?.dispose(); return false; }
    if (!clips.length) { this.reelNote = 'no clips'; stage.dispose(); return false; }
    const mod = this.reelModule;
    if (!mod) { this.reelNote = 'reel module not loaded'; stage.dispose(); return false; }
    const own = stage.recorder.extract(clips, { seed: stage.start.seed, floor: stage.start.floor, roster: stage.start.roster }, CLIENT.reel.padS);
    const host = result.reel;
    const useHost = !!host && host.seed === stage.start.seed && host.floor === stage.start.floor && mod.reelClips(clips, host).length > 0;
    const data = useHost ? host! : own;
    if (!mod.reelClips(clips, data).length) { this.reelNote = 'no frames for the clips'; stage.dispose(); return false; }
    this.reelNote = null;
    // the caption and the clip index count only the clips the reel really plays (clips without frames are skipped)
    this.ui.debriefPlaylist(mod.reelClips(clips, data).map((c) => c.index));
    const now = s.serverTime();
    const at = result.reelStartAt ?? now;
    // the local deadline stands in for a host clock that stops moving (or a page that cannot hear it any more)
    const wait = Math.min(CLIENT.reel.syncMaxWaitS, Math.max(0, at - now));
    this.reelPending = {
      stage, at, deadline: performance.now() + wait * 1000, openedWallMs: performance.timeOrigin + performance.now(), openedAt: now,
      make: (seekS) => {
        const p = new mod.ReelPlayer(stage, data, clips, el, {
          onClip: (i, pr) => this.ui.debriefClip(i, pr),
          onDone: () => this.ui.debriefReelDone(),
        }, useHost ? 'host' : 'client');
        p.seek(seekS);
        return p;
      },
    };
    this.maybeStartReel();
    return true;
  }

  /**
   * The waiting reel starts once the host clock says so (or the local deadline passes). A page that opens its debrief
   * after the group's start catches up by the lateness (at most reel.syncMaxLateS: later than that, e.g. after the
   * true ending's credits, nobody is watching together any more and it plays from the top).
   */
  private maybeStartReel(): void {
    const p = this.reelPending;
    const s = this.session;
    if (!p || !s) return;
    const now = s.serverTime();
    if (now < p.at && performance.now() < p.deadline) return;
    this.reelPending = null;
    const late = now - p.at;
    const seek = late > 0 && late <= CLIENT.reel.syncMaxLateS ? late : 0;
    this.reel = p.make(seek);
    this.reelSync = { at: p.at, serverNow: now, seekS: seek, wallMs: performance.timeOrigin + performance.now(), openedWallMs: p.openedWallMs, resultAt: this.resultAt, openedAt: p.openedAt };
  }

  /** The ending's music box fades out (the ending is over, or left: lobby, menu, error, a new round). */
  private stopEndingMusic(): void {
    this.endingMusic?.stop();
    this.endingMusic = null;
  }

  disposeReel(): void {
    this.stopEndingMusic();
    this.reelPending?.stage.dispose();
    this.reelPending = null;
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
      // ready as soon as the lobby allows it: a player who joins while a round runs waits for it to end (net refuses
      // to ready a late joiner and the lobby says so); onLobby retries once the round is over
      this.autoReady = !!s;
      this.maybeAutoReady();
    }
  }

  /** ?autostart=join: ready up once, the first time the lobby is not in a round. */
  private maybeAutoReady(): void {
    const s = this.session;
    if (!this.autoReady || !s || s.role !== 'client' || s.lobby().inRound) return;
    this.autoReady = false;
    s.setReady(true);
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
    else if (this.reelPending) this.maybeStartReel();
    this.fps?.tick(dt, g?.active ? `${this.rc.renderer.info.render.calls} dc` : '');
  }

  roundAgeS(): number { return this.screen === 'round' ? (performance.now() - this.roundStartedAt) / 1000 : 0; }
}

const app = new App();
(window as unknown as { __app: App }).__app = app;
app.boot().catch((e) => {
  console.error('[client] boot failed', e);
});
