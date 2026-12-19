// GameClient: the glue between a Session (host-authoritative state) and every presentation module.
// One instance per session; startRound() builds a round (level view, lights, post, avatars), frame() runs it.
// Chain of authority (SPEC): input → LocalPlayerController (prediction) → Intent/Action → host; snapshots and
// events → this class → view/audio/UI. Nothing here decides game state.
// Hunt mode (M3): when the local roster role is 'monster' the same controller drives the monster body (its capsule,
// eye and speeds), the post chain shows hunter vision, abilities go out as Action 'ability'.
import * as THREE from 'three';
import type {
  EntityId, GameEvent, ItemKind, MonsterKind, MonsterSnap, PingKind, PlayerId, PlayerSnap, Role, RoundPhase, RoundStart,
  Snapshot, Vec3,
} from '../sim/types';
import type { HideSpotDef, LevelLayout } from '../level/layout';
import { QUALITY, TUNING } from '../core/config';
import { t } from '../core/strings';
import { generateLevel } from '../level/generator';
import { CollisionWorld } from '../level/collision';
import { buildGrayLevelView, type BuildLevelView, type LevelView } from './grayview';
import { LightPool, layoutRoomOf, withLayoutRooms } from '../render/lights';
import { Atmosphere } from '../render/atmosphere';
import { PostChain } from '../render/post';
import { LAYER, setCameraMode, type CameraMode } from '../render/layers';
import type { RenderContext } from '../render/renderer';
import type { AudioEngine, SoundHandle } from '../audio/audio';
import { Ambience } from '../audio/ambience';
import type { UI } from '../ui/ui';
import type { AbilityModel, CamHudModel, HudModel, ObjectiveLine, ScoreboardModel } from '../ui/models';
import type { Session } from '../net/session';
import { SnapshotInterpolator } from '../net/interp';
import { HumanoidView } from './avatar/humanoid';
import { MonsterView } from './avatar/clerk';
import { loadProgress, saveProgress, type Settings } from '../persist/store';
import { EXIT_CFG, objectiveText } from '../sim/objective';
import DIRECTOR from '../config/director.json';
import { CLIENT, DEG } from './config';
import type { UrlParams } from './params';
import { Input, resolveBindings } from './player/input';
import { LocalPlayerController, NO_MOVE, StepClock, viewDir, wrapAngle, type MoveInput } from './player/controller';
import { pickDowned, pickInteractable, promptKey, type InteractKind, type InteractTarget } from './player/interact';
import { clampHideLook, HideOverlay, HideTween, hideViewYaw } from './player/hiding';
import { PingMarkers, PingWheel } from './player/pings';
import { ReviveRings } from './player/rings';
import { SpectatorCam } from './player/spectator';
import { catchCamPose, catchDuration, type CamPose } from './player/catchcam';
import { ViewModel } from './player/viewmodel';
import { getMaterial, materialDef, updateMaterials } from '../render/materials';
import { RoundModel, doorSound, itemSound } from './model';
import { cellAt, proximity01, smoothProximity, stepRate, stepSoundFor, stepVolume } from './present';
import { loadHeldModels } from './assets';
import { AbilityClock, DriftCheck, abilityKeys, hunterTuning, lungeOf, monsterDef } from './hunt';
import { ReplayRecorder } from '../replay/log';
import { createNoiseRings, createWetPrints, guestFlashMount, type DecalsLike, type NoiseRingsLike } from './fx';
import { flashGear } from './gear';

// The real level view (level workstream) when it is in the build, else the client graybox (src/client/grayview.ts).
const VIEW_MODULE = import.meta.glob<{ buildLevelView: BuildLevelView }>('../level/view.ts');
async function levelViewBuilder(): Promise<{ build: BuildLevelView; real: boolean }> {
  const load = Object.values(VIEW_MODULE)[0];
  if (load) {
    const m = await load();
    if (typeof m.buildLevelView === 'function') return { build: m.buildLevelView, real: true };
  }
  return { build: buildGrayLevelView, real: false };
}

const SFX = CLIENT.sfx;
function hideSound(kind: string | undefined, i: 0 | 1): string {
  const m = CLIENT.hideSounds as Record<string, string[]>;
  return (m[kind ?? ''] ?? m.default)[i];
}
const PLAY_PHASES: RoundPhase[] = ['arrival', 'play', 'escape', 'closing'];
/** What the monster player's E reaches (simcore hunterUse): doors, and hide spots (opened: whoever is inside is caught). */
const HUNTER_USE: ReadonlySet<InteractKind> = new Set<InteractKind>(['door', 'hide']);

export interface GameDeps {
  rc: RenderContext;
  params: UrlParams;
  /** main menu / leave callback from the pause screen */
  onLeave?: () => void;
  /** pause screen "settings" */
  onSettings?: () => void;
}

interface RemotePlayer {
  id: PlayerId;
  view: HumanoidView;
  clock: StepClock;
  last: Vec3 | null;
  speed: number;
  flashIdx: number;
  snap: PlayerSnap | null;
}

interface RemoteMonster {
  id: EntityId;
  kind: string;
  view: MonsterView;
  clock: StepClock;
  hum: SoundHandle | null;
  los: boolean;
  losT: number;
  snap: MonsterSnap | null;
  /** the body was moving in the last frame (client.json monsterMoveSounds: the cue when it starts again) */
  moving: boolean;
  /** seconds until the next 'near' cue may play (client.json monsterNearSounds) */
  nearT: number;
  /** pool remote light this body carries (the Guest in 214 passing as a survivor), -1 = none */
  flashIdx: number;
}

/** Hunt mode: the local player plays the monster. */
interface HunterState {
  kind: MonsterKind;
  /** ability ids on keys 1..4 */
  abilities: string[];
  clock: AbilityClock;
  drift: DriftCheck;
  /** the monster body the host lets us drive (MonsterSnap.controlledBy === localId) */
  controlled: EntityId | null;
  /** the controlled body is observed (statue brain: frozen) */
  observed: boolean;
  /** noise rings (render NoiseRings) */
  rings: NoiseRingsLike | null;
  /** a survivor is within catch range with line of sight (HUD hint only; the host decides the catch) */
  inRange: boolean;
  rangeT: number;
}

/** Everything the reel needs from a finished round (the level stays built: the reel replays inside it). */
export interface RoundStage {
  start: RoundStart;
  layout: LevelLayout;
  collision: CollisionWorld;
  scene: THREE.Scene;
  view: LevelView;
  lights: LightPool;
  atmosphere: Atmosphere;
  post: PostChain;
  camera: THREE.PerspectiveCamera;
  rc: RenderContext;
  /** frames + events recorded by this client during the round (used when RoundResult.reel is absent) */
  recorder: ReplayRecorder;
  /** the hide-spot view overlay on the camera (hidden; the reel shows it while a clip is filmed from a hide spot) */
  overlay: HideOverlay;
  /** free everything (the owner calls it once) */
  dispose(): void;
}

/** Everything that lives exactly one round. */
interface Round {
  start: RoundStart;
  layout: LevelLayout;
  collision: CollisionWorld;
  scene: THREE.Scene;
  view: LevelView;
  lights: LightPool;
  atmosphere: Atmosphere;
  post: PostChain;
  ambience: Ambience | null;
  controller: LocalPlayerController;
  model: RoundModel;
  remotes: Map<PlayerId, RemotePlayer>;
  monsters: Map<EntityId, RemoteMonster>;
  hideDefs: Map<EntityId, HideSpotDef>;
  rings: ReviveRings;
  markers: PingMarkers;
  overlay: HideOverlay;
  viewmodel: ViewModel;
  spectator: SpectatorCam;
  latest: Snapshot | null;
  me: PlayerSnap | null;
  /** local roster role: 'monster' = hunt-mode monster player */
  role: Role;
  hunter: HunterState | null;
  decals: DecalsLike | null;
  /** where the newest wet footprint landed (debug / tests) */
  lastPrint: Vec3 | null;
  recorder: ReplayRecorder;
  /** local presentation state */
  flashOn: boolean;
  camUp: boolean;
  holdBreath: boolean;
  hiddenIn: EntityId | null;
  hideLook: { yaw: number; pitch: number };
  hideTween: HideTween;
  catchT: number;
  catchStart: CamPose | null;
  catchBy: EntityId | null;
  scareFlickerT: number;
  slapT: number;
  hitCooldown: number;
  reviving: { id: PlayerId; t: number } | null;
  proximity: number;
  intentAcc: number;
  seq: number;
  recSeconds: number;
  ended: boolean;
  buzz: Map<EntityId, SoundHandle>;
  buzzT: number;
  scheduled: Array<{ t: number; kind: 'sound'; id: string; pos: Vec3 | null } | { t: number; kind: 'behind'; k: number; n: number }>;
  hushT: number;
  lastPrompt: string | null;
  scoreboardOpen: boolean;
  /** host-owned body position while not alive (followed, not predicted) */
  bodyTarget: Vec3 | null;
  /** the local flashlight is re-aimed for the catch cam */
  catchLight: boolean;
  camMode: CameraMode;
  /** programs after the load-time compile (perf: must not grow) */
  programsAtStart: number;
  /** seconds until a monster's 'spot' sting may play again (client.json monsterCues.spot) */
  spotT: number;
  /** the beam's bounce on the hands now (eased; client.json viewmodel.bounce) */
  vmBounce: number;
  /** how far ahead the lit spot it comes from is (eased, metres), and the latest ray hit (rayM when nothing) */
  vmBounceAt: number;
  vmBounceHit: number;
  stats: { framesIn: number; intentsSent: number; actionsSent: number; eventsIn: number; snapsIn: number; corrections: number; reconciles: number; abilitiesSent: number; noiseEvents: number; noiseRings: number; wetPrints: number; hunterUses: number; heldDenied: number; spotStings: number };
}

let audioInitFor: WeakSet<AudioEngine> | null = null;

/** Optional APIs of modules that other workstreams extend in parallel (looked up at runtime, never assumed). */

export class GameClient {
  readonly camera: THREE.PerspectiveCamera;
  readonly input: Input;
  private round: Round | null = null;
  private interp = new SnapshotInterpolator();
  private queued: GameEvent[] = [];
  private unsub: Array<() => void> = [];
  private loading = false;
  private paused = false;
  private lastLookDelta = { dYaw: 0, dPitch: 0 };
  private wheel = new PingWheel();
  private bindings: ReturnType<typeof resolveBindings>;
  private busLevels = new Map<string, number>();
  /** debug overlay reads this; null when the round is not running */
  debugHook: ((dt: number) => void) | null = null;
  /** debug overlay: noise events (sent to the hunter / debug) */
  noiseHook: ((pos: Vec3, radius: number, kind: string) => void) | null = null;
  /** settings.showFps: the value the HUD shows */
  fpsValue: number | null = null;
  /** false while src/level/view.ts is missing and the graybox stands in */
  viewIsReal = false;
  /** tests (ES.proximity): hold the monster-proximity distortion at this value (null = the game's own) */
  proximityOverride: number | null = null;
  /** tests (ES.holdLights): the level's lights flicker as at this time, frozen (null = the shared sim clock) */
  lightClockOverride: number | null = null;

  constructor(readonly session: Session, readonly ui: UI, readonly audio: AudioEngine, public settings: Settings, readonly deps: GameDeps) {
    const c = CLIENT.camera;
    this.camera = new THREE.PerspectiveCamera(settings.fov || c.fov, deps.rc.width / Math.max(1, deps.rc.height), c.near, c.far);
    this.camera.name = 'playerCamera';
    setCameraMode(this.camera, 'eye');
    this.bindings = resolveBindings(settings.bindings);
    this.input = new Input(deps.rc.canvas, this.bindings, {
      sensitivity: settings.sensitivity, invertY: settings.invertY, allowWithoutLock: deps.params.test,
    });
    this.input.attach();
    this.unsub.push(this.input.onLockChange((locked) => this.onLock(locked)));
    this.unsub.push(deps.rc.onChange((what) => {
      this.camera.aspect = deps.rc.width / Math.max(1, deps.rc.height);
      this.camera.updateProjectionMatrix();
      if (what === 'quality' && this.round) this.round.post.setQuality(deps.rc.quality);
    }));
    if (!audioInitFor) audioInitFor = new WeakSet();
    if (!audioInitFor.has(audio)) { audio.init(this.camera); audioInitFor.add(audio); }
    this.unsub.push(session.on('event', (ev) => this.onEvent(ev)));
    this.unsub.push(session.on('snapshot', (s) => this.onSnapshot(s)));
  }

  get localId(): PlayerId { return this.session.localId; }
  get active(): boolean { return !!this.round && !this.round.ended; }
  get currentRound(): Readonly<Round> | null { return this.round; }
  /** hunt mode: the local player is the monster this round */
  get isHunter(): boolean { return !!this.round?.hunter; }

  applySettings(s: Settings): void {
    this.settings = s;
    this.bindings = resolveBindings(s.bindings);
    this.input.state.setBindings(this.bindings);
    this.input.opts.sensitivity = s.sensitivity;
    this.input.opts.invertY = s.invertY;
    this.camera.fov = s.fov;
    this.camera.updateProjectionMatrix();
    this.round?.post.setBrightness(s.brightness);
    this.busLevels.clear();
  }

  // ───────────────────────────── round lifecycle ─────────────────────────────

  async startRound(start: RoundStart): Promise<void> {
    this.endRound(true);
    this.loading = true;
    const rc = this.deps.rc;
    const ui = this.ui;
    try {
      ui.loading(0, 'ui.loading.step.level');
      // the round's monster takes part: dressing that would double it (boutique mannequins in a Mannequins round) is
      // left out, on the host's Sim (sim.ts buildLevel) and on every client alike; the reel replays in this same layout
      const layout = generateLevel(start.floor, start.seed, { monster: start.monster });
      const collision = CollisionWorld.fromLayout(layout);
      const scene = new THREE.Scene();
      scene.name = 'round';
      const quality = rc.quality;
      const builder = await levelViewBuilder();
      this.viewIsReal = builder.real;
      const view = await builder.build(layout, {
        renderer: rc.renderer, quality,
        onProgress: (f: number) => ui.loading(f * 0.7, 'ui.loading.step.models'),
      });
      scene.add(view.root);
      ui.loading(0.72, 'ui.loading.step.players');
      await HumanoidView.load();
      await MonsterView.load(start.monster);
      ui.loading(0.85, 'ui.loading.step.sounds');
      await this.audio.load((f: number) => ui.loading(0.85 + f * 0.1, 'ui.loading.step.sounds'));
      const me = start.roster.find((r) => r.id === this.localId);
      const held = await loadHeldModels(me?.outfit ?? 'default', this.localId).catch((e: unknown) => {
        console.warn('[client] held models failed', e);
        return { flashlight: null, camcorder: null, arms: null, source: 'error' };
      });

      const role: Role = me?.role ?? 'survivor';
      const hunting = role === 'monster' && start.mode === 'hunt';

      const lights = new LightPool(scene, quality);
      // fixtures carry their room from the layout (exact for wall-mounted ones, a cell lookup can land next door)
      lights.setFixtures(withLayoutRooms(view.fixtures(), layout));
      // a pool light serves a fixture in the viewer's room or in sight of the viewer, never one behind a wall
      lights.setVisibility((a, b) => collision.lineOfSight(a, b), layoutRoomOf(layout));
      const amb = view.ambient?.(); // the level's fixed fill (the graybox has none)
      if (amb) lights.setAmbient(amb.color, amb.intensity);
      lights.attachToCamera(this.camera);
      // strong_flashlight (unlocks.json gear): this player's own beam, from the roster's gear like the Sim reads it
      lights.local.setGear(flashGear(me?.gear, false));
      const atmosphere = new Atmosphere(scene, quality);
      atmosphere.setSpotlights(lights.local.light, lights.ir);
      atmosphere.setFixtures(view.fixtures());
      scene.add(this.camera);
      const post = new PostChain(rc, scene, this.camera);
      post.setBrightness(this.settings.brightness);

      // survivors spawn by their index among survivors (the Sim's order); the hunter at the monster spawn
      const survivors = start.roster.filter((r) => r.role === 'survivor');
      const spawnIdx = Math.max(0, survivors.findIndex((r) => r.id === this.localId));
      const spawn = hunting ? layout.spawn.monster : layout.spawn.players[spawnIdx % Math.max(1, layout.spawn.players.length)] ?? { x: 0, y: 0, z: 0 };
      const controller = new LocalPlayerController(spawn, layout.spawn.yaw, hunting ? hunterTuning(start.monster) : undefined);

      const viewmodel = new ViewModel();
      viewmodel.useModels(held.flashlight, held.camcorder, (id) => (materialDef(id) ? getMaterial(id, quality) : null), held.arms);
      this.camera.add(viewmodel.root);
      const overlay = new HideOverlay(LAYER.WORLD);
      this.camera.add(overlay.mesh);
      const rings = new ReviveRings();
      const markers = new PingMarkers((k) => t(`ui.ping.${k}`));
      scene.add(rings.group, markers.group);
      const decals = createWetPrints(scene);

      let ambience: Ambience | null = null;
      try { ambience = new Ambience(this.audio); ambience.start(start.floor); } catch (e) { console.warn('[client] ambience failed', e); }
      this.audio.setOcclusion((a, b) => collision.occluders(a, b));

      const remotes = new Map<PlayerId, RemotePlayer>();
      let flashIdx = 0;
      for (const r of start.roster) {
        if (r.id === this.localId || r.role !== 'survivor') continue;
        const v = new HumanoidView(r.outfit, r.id);
        v.root.name = `avatar:${r.id}`;
        scene.add(v.root);
        const idx = flashIdx++;
        if (idx < 3) {
          v.root.updateMatrixWorld(true);
          const mount = v.flashlightMount(); // the lens of the held flashlight, in the right-hand anchor space
          lights.remote(idx as 0 | 1 | 2).attachTo(mount.obj, mount.offset, mount.aim);
          lights.remote(idx as 0 | 1 | 2).setGear(flashGear(r.gear, true));
        }
        remotes.set(r.id, { id: r.id, view: v, clock: new StepClock(), last: null, speed: 0, flashIdx: idx < 3 ? idx : -1, snap: null });
      }

      // monsters exist from the start (ids m1..mN like the Sim): prewarm then compiles their materials too. The Guest
      // in 214 copies a player's skin and hair as well as the outfit: it looks them up in the round's roster.
      MonsterView.setRoster(start.roster);
      const monsterViews = new Map<EntityId, RemoteMonster>();
      const mcount = Math.max(1, monsterDef(start.monster).count ?? 1);
      for (let i = 1; i <= mcount; i++) monsterViews.set(`m${i}`, this.makeMonster(scene, `m${i}`, start.monster, layout.spawn.monster));
      // a body passing as a survivor (the Guest in 214) holds a lit flashlight like them: it takes a free remote light
      // (2-3 players leave one free; a dark lamp in the group would give the disguise away)
      for (const m of monsterViews.values()) {
        if (flashIdx >= 3 || !this.attachGuestLight(lights, m, flashIdx)) continue;
        flashIdx++;
      }

      const hunter: HunterState | null = hunting ? {
        kind: start.monster, abilities: abilityKeys(start.monster), clock: new AbilityClock(), drift: new DriftCheck(),
        controlled: null, observed: false, rings: createNoiseRings(scene), inRange: false, rangeT: 0,
      } : null;
      if (hunter) {
        post.setHunterVision(true);
        lights.setIR(true); // the hunter's own dim sight (gated to hunter frames by the pool)
      }
      const round: Round = {
        start, layout, collision, scene, view, lights, atmosphere, post, ambience, controller, model: new RoundModel(),
        remotes, monsters: monsterViews, hideDefs: new Map(layout.hideSpots.map((h: HideSpotDef) => [h.id, h] as [EntityId, HideSpotDef])),
        rings, markers, overlay, viewmodel, spectator: new SpectatorCam(), latest: null, me: null, role, hunter, decals, lastPrint: null,
        recorder: new ReplayRecorder(CLIENT.reel.hz),
        flashOn: !hunting, camUp: false, holdBreath: false, hiddenIn: null, hideLook: { yaw: 0, pitch: 0 }, hideTween: new HideTween(),
        catchT: -1, catchStart: null, catchBy: null, scareFlickerT: 0, slapT: 0, hitCooldown: 0, reviving: null,
        proximity: 0, intentAcc: 0, seq: 0, recSeconds: 0, ended: false, buzz: new Map(), buzzT: 0, scheduled: [], hushT: 0,
        lastPrompt: null, scoreboardOpen: false, camMode: hunting ? 'hunter' : 'eye', bodyTarget: null, catchLight: false, programsAtStart: 0, spotT: 0, vmBounce: 0, vmBounceAt: CLIENT.viewmodel.bounce.rayM, vmBounceHit: CLIENT.viewmodel.bounce.rayM,
        stats: { framesIn: 0, intentsSent: 0, actionsSent: 0, eventsIn: 0, snapsIn: 0, corrections: 0, reconciles: 0, abilitiesSent: 0, noiseEvents: 0, noiseRings: 0, wetPrints: 0, hunterUses: 0, heldDenied: 0, spotStings: 0 },
      };
      ui.loading(0.97, 'ui.loading.step.start');
      this.round = round;
      this.placeCamera(round, 0, 'alive', new Map(), new Map());
      round.programsAtStart = this.prewarm(round);
      console.info(`[client] round ready: seed ${start.seed}, floor ${start.floor}, role ${role}, programs after prewarm ${round.programsAtStart}`);
      ui.loading(1, 'ui.loading.step.start');
      this.loading = false;
      // events that arrived while loading (full state first)
      const q = this.queued;
      this.queued = [];
      for (const ev of q) this.handleEvent(ev);
      ui.clear();
      if (!this.deps.params.test && !this.input.locked) this.showPause();
      else this.input.requestLock();
    } catch (e) {
      this.loading = false;
      throw e;
    }
  }

  /**
   * Compile every program the round can need now, not in the middle of it (SPEC: renderer.info.programs must not
   * grow after the start). Called once everything that will ever be drawn is in the scene (level, avatars, monsters,
   * viewmodel, rings, decals) and every light exists: the level's own compile (its fog cull off, every instance), then
   * the post chain's prewarm (each camera mode; every material against the composer's linear target; one offscreen
   * frame with everything visible, unculled, on every layer, all shadow maps refreshed).
   */
  private prewarm(r: Round): number {
    r.view.compile?.(this.deps.rc.renderer, this.camera, r.scene);
    return r.post.prewarm();
  }

  /** Round over (roundEnd / leaving): stop input and sounds, keep nothing. */
  endRound(keepQueue = false): void {
    const stage = this.detachStage(keepQueue);
    stage?.dispose();
  }

  /**
   * Round over, but the level stays built for the reel: stops input, sounds, avatars and HUD, and hands the level,
   * lights, post chain and the round's replay log to the caller, who disposes them (stage.dispose()).
   */
  detachStage(keepQueue = false): RoundStage | null {
    const r = this.round;
    this.round = null;
    if (!keepQueue) this.queued = [];
    this.wheel.cancel();
    this.input.state.releaseAll();
    this.input.exitLock();
    this.setPaused(false);
    if (!r) return null;
    r.ended = true;
    for (const h of r.buzz.values()) h.stop(0.2);
    for (const m of r.monsters.values()) { m.hum?.stop(0.3); m.view.dispose(); m.view.root.removeFromParent(); }
    for (const p of r.remotes.values()) { p.view.dispose(); p.view.root.removeFromParent(); }
    for (let i = 0; i < 3; i++) r.lights.remote(i as 0 | 1 | 2).setOn(false);
    r.ambience?.stop();
    r.rings.dispose();
    r.markers.dispose();
    r.hunter?.rings?.dispose();
    r.decals?.dispose();
    this.camera.remove(r.viewmodel.root);
    r.viewmodel.dispose();
    r.overlay.show(null); // stays on the camera for the reel (a clip filmed from a hide spot), freed with the stage
    this.ui.camHud(null);
    this.ui.prompt(null);
    this.ui.pingWheel(null);
    this.ui.scoreboard(null);
    this.ui.pause(null);
    if (r.hunter) r.post.setHunterVision(false);
    const camera = this.camera;
    let disposed = false;
    return {
      start: r.start, layout: r.layout, collision: r.collision, scene: r.scene, view: r.view, lights: r.lights,
      atmosphere: r.atmosphere, post: r.post, camera, rc: this.deps.rc, recorder: r.recorder, overlay: r.overlay,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        camera.remove(r.overlay.mesh);
        r.overlay.dispose();
        r.lights.dispose();
        r.atmosphere.dispose();
        r.post.dispose();
        r.view.dispose();
        r.scene.remove(camera);
      },
    };
  }

  dispose(): void {
    this.endRound();
    for (const u of this.unsub) u();
    this.unsub = [];
    this.input.detach();
  }

  // ───────────────────────────── session input ─────────────────────────────

  private onSnapshot(s: Snapshot): void {
    this.interp.push(s, performance.now());
    const r = this.round;
    if (!r) return;
    r.stats.snapsIn++;
    r.latest = s;
    r.recorder.pushSnapshot(s);
    const me = s.players.find((p) => p.id === this.localId) ?? null;
    if (me) this.applyOwnSnap(r, me);
    r.me = me;
    if (r.hunter) this.applyOwnMonster(r, s);
    r.ambience?.setTension(s.tension);
  }

  private onEvent(ev: GameEvent): void {
    if (ev.e === 'roundStart') {
      // main drives startRound(); everything after this is queued until the level is built
      this.queued = [];
      this.interp.reset();
      return;
    }
    if (this.loading || !this.round) { this.queued.push(ev); return; }
    this.handleEvent(ev);
  }

  private onLock(locked: boolean): void {
    if (!this.round || this.round.ended) return;
    if (locked) { this.paused = false; this.setPaused(false); this.ui.pause(null); return; }
    if (!this.deps.params.test) this.showPause();
  }

  showPause(): void {
    this.paused = true;
    // solo (or a host alone in the round): the Sim stops too; otherwise the round goes on behind the menu
    const stopped = this.setPaused(true);
    this.ui.pause({
      resume: () => this.input.requestLock(),
      settings: () => this.deps.onSettings?.(),
      leave: () => this.deps.onLeave?.(),
    }, { solo: stopped, host: this.session.role === 'host' });
  }

  /** The pause menu is up (local; the Sim stops only in solo, see setPaused). */
  get isPaused(): boolean { return this.paused; }

  /** Tests (headless runs never hold the pointer lock): what getting the lock back after the pause menu does. */
  resumeForTest(): void { this.onLock(true); }

  /** Session.setPaused: honoured only when nobody else is in the round; returns whether the Sim is paused now. */
  private simPaused = false;
  private setPaused(p: boolean): boolean {
    if (p === this.simPaused) return p;
    if (this.session.role === 'client') return false; // only the host's Sim can stop (net ignores it on a client)
    this.simPaused = this.session.setPaused(p);
    return this.simPaused;
  }

  // ───────────────────────────── own authoritative fields ─────────────────────────────

  private applyOwnSnap(r: Round, me: PlayerSnap): void {
    const prev = r.me;
    r.controller.syncStamina(me.stamina);
    // hiding transitions come from the host
    if (me.hiddenIn !== r.hiddenIn) {
      const eye = this.camera.position.clone();
      const from = { x: eye.x, y: eye.y, z: eye.z };
      if (me.hiddenIn) {
        const def = r.hideDefs.get(me.hiddenIn);
        r.hideTween.begin(from, r.controller.yaw, r.controller.pitch);
        r.hideLook = { yaw: def ? hideViewYaw(def) : r.controller.yaw, pitch: 0 };
        r.overlay.show(def?.kind ?? 'wardrobe');
        this.sfx(hideSound(def?.kind, 0), def ? def.eye : undefined, 0.6);
      } else {
        const def = r.hiddenIn ? r.hideDefs.get(r.hiddenIn) : undefined;
        // the host puts the body at the spot exit (or the nearest walkable point): this snapshot already says where
        r.controller.teleport(me.pos);
        r.controller.yaw = r.hideLook.yaw;
        r.controller.pitch = r.hideLook.pitch;
        r.hideTween.begin(from, r.hideLook.yaw, r.hideLook.pitch);
        r.overlay.show(null);
        if (r.holdBreath) { r.holdBreath = false; this.sfx(SFX.breathRelease); }
        this.sfx(hideSound(def?.kind, 1), def ? def.eye : undefined, 0.6);
      }
      r.hiddenIn = me.hiddenIn;
    }
    if (prev && prev.life !== me.life) {
      if (me.life === 'alive' && prev.life === 'downed') {
        // revived: stand up where the host says
        r.controller.teleport(me.pos);
        r.catchT = -1;
      }
      if (me.life === 'spectator' || me.life === 'escaped') r.spectator.reset();
    }
    if (me.life !== 'alive' && r.camUp && me.life !== 'downed') r.camUp = false;
    // not alive: the host owns the body (downed where caught, dragged by the monster) — the client only follows
    if (me.life === 'downed' || me.life === 'spectator' || me.life === 'escaped') r.bodyTarget = { ...me.pos };
    else r.bodyTarget = null;
  }

  /** Hunt mode: which body is ours (swap moves it), observed (frozen) state, drift back to the host's body. */
  private applyOwnMonster(r: Round, s: Snapshot): void {
    const h = r.hunter!;
    const mine = s.monsters.find((m) => m.controlledBy === this.localId) ?? null;
    if (!mine) { h.controlled = null; return; }
    if (mine.id !== h.controlled) {
      // first snapshot, or control passed to another body (mannequins 'swap'): the view jumps into it and looks down
      // the longest free line from it, the body's own facing first (a statue often stands facing a wall: measured, a
      // swap into a body nose-to-wall showed one flat white wall in the flashlight of the survivor watching it)
      h.controlled = mine.id;
      r.controller.teleport(mine.pos);
      r.controller.yaw = this.openYaw(r, mine.pos, monsterDef(h.kind).height * CLIENT.catchCam.headFrac, mine.yaw);
      r.controller.pitch = 0;
      h.drift.reset();
    }
    h.observed = mine.pose === 'frozen';
  }

  /** The yaw (of hunter.lookDirs around) with the longest clear view from pos at eye height; `fallback` wins ties. */
  private openYaw(r: Round, pos: Vec3, eyeY: number, fallback: number): number {
    const n = CLIENT.hunter.lookDirs;
    const L = CLIENT.hunter.aimRayM;
    const o = { x: pos.x, y: pos.y + eyeY, z: pos.z };
    let best = fallback, bestD = -1;
    for (let i = 0; i < n; i++) {
      const yaw = fallback + (i * Math.PI * 2) / n;
      const d = viewDir(yaw, 0);
      const hit = r.collision.raycast(o, d, L);
      const dist = hit ? hit.dist : L;
      if (dist > bestD + 1e-6) { bestD = dist; best = yaw; }
    }
    return wrapAngle(best);
  }

  // ───────────────────────────── events → presentation ─────────────────────────────

  private handleEvent(ev: GameEvent): void {
    const r = this.round;
    if (!r) return;
    r.stats.eventsIn++;
    r.recorder.pushEvent(r.latest?.time ?? 0, ev);
    const changes = r.model.apply(ev);
    const isFull = ev.e === 'full';
    for (const c of changes) {
      switch (c.k) {
        case 'door': {
          r.view.setDoor(c.door);
          r.collision.setDoorOpen(c.door.id, c.door.open);
          const id = doorSound(c, isFull, SFX);
          // queued for this frame, not played at once: an ability event in the same host tick may replace it
          // (a hunter's slam_door plays its own heavier slam, client.json abilityReplacedSounds)
          if (id) r.scheduled.push({ t: 0, kind: 'sound', id, pos: this.entityPos(c.door.id) ?? null });
          break;
        }
        case 'item': {
          r.view.setItem(c.item);
          const id = itemSound(c, isFull, SFX);
          if (id) this.sfx(id, c.item.pos, 0.8);
          if (!isFull && c.item.heldBy === this.localId && !c.prev?.heldBy && c.item.kind !== 'note') this.toast(t('client.toast.picked', { item: this.itemLabel(c.item.kind) }), 'good');
          break;
        }
        case 'light':
          r.view.setLight(c.light);
          r.lights.setFixtureMode(c.light.id, c.light.mode);
          if (!isFull) r.atmosphere.setFixtures(r.view.fixtures());
          break;
        case 'hide':
          r.view.setHideOccupied(c.id, c.occupant !== null);
          break;
        case 'objective': {
          if (isFull || !c.prev) break;
          if (c.objective.exit.inserted > c.prev.exit.inserted) this.sfx(SFX.insert, this.entityPos(c.objective.exit.targetId));
          if (c.objective.exit.open && !c.prev.exit.open) {
            this.sfx(SFX.exitOpen, r.layout.exit.pos);
            this.sfx(SFX.panelOn, this.entityPos(c.objective.exit.targetId), 0.8);
            this.toast(t(r.hunter ? 'client.toast.exit_open_hunter' : 'client.toast.exit_open'), r.hunter ? 'bad' : 'good');
          }
          if (c.objective.shot.done && !c.prev.shot.done && !r.hunter) this.toast(t('client.toast.shot_done', { name: this.nameOf(c.objective.shot.by) }), 'good');
          break;
        }
        case 'phase':
          r.ambience?.setPhase(c.phase);
          if (c.phase === 'play' && c.prev === 'arrival') this.toast(t(r.hunter ? 'client.toast.phase_play_hunter' : 'client.toast.phase_play'), 'warn');
          if (c.phase === 'escape' && !r.hunter) this.toast(t('client.toast.phase_escape'), 'good');
          if (c.phase === 'closing') this.toast(t('client.toast.phase_closing'), 'bad');
          break;
      }
    }
    if (isFull) {
      const fx = r.view.fixtures();
      r.lights.setFixtures(withLayoutRooms(fx, r.layout));
      r.atmosphere.setFixtures(fx);
    }
    switch (ev.e) {
      case 'downed':
        if (ev.id !== this.localId) this.toast(t('client.toast.downed', { name: this.nameOf(ev.id) }), r.hunter ? 'good' : 'bad');
        this.sfx(SFX.downed, this.playerPos(ev.id), 0.5);
        break;
      case 'reviveHit':
        if (ev.by !== this.localId) this.sfx(SFX.slap, this.playerPos(ev.target));
        if (ev.by === this.localId) r.reviving = { id: ev.target, t: 1.5 };
        break;
      case 'revived':
        this.toast(ev.id === this.localId ? t('client.toast.revived_me', { name: this.nameOf(ev.by) }) : t('client.toast.revived', { name: this.nameOf(ev.id), by: this.nameOf(ev.by) }), r.hunter ? 'bad' : 'good');
        if (r.reviving?.id === ev.id) r.reviving = null;
        break;
      case 'dragged':
        this.toast(t('client.toast.dragged', { name: this.nameOf(ev.id) }), 'bad');
        break;
      case 'spectator':
        if (ev.id !== this.localId) this.toast(t('client.toast.lost', { name: this.nameOf(ev.id) }), 'bad');
        break;
      case 'caught':
        if (ev.id === this.localId) this.beginCatch(r, ev.by);
        break;
      case 'escaped':
        this.toast(ev.id === this.localId ? t('client.toast.escaped_me') : t('client.toast.escaped', { name: this.nameOf(ev.id) }), r.hunter ? 'bad' : 'good');
        break;
      case 'ping': {
        // pings are the survivors' voice: the monster player is not told (the host may still send them)
        if (r.hunter) break;
        // the Guest in 214 pings with a survivor's name: nameOf() resolves a monster id through its disguise
        r.markers.add(ev.kind, ev.pos, this.nameOf(ev.from));
        this.toast(t('ui.ping.from', { name: this.nameOf(ev.from), ping: t(`ui.ping.${ev.kind}`) }), 'ping');
        this.audio.play(SFX.ping, { bus: 'ui', volume: 0.7 });
        break;
      }
      case 'scare': this.onScare(r, ev); break;
      case 'correct':
        if (ev.id === this.localId) { r.controller.correct(ev.pos); r.stats.corrections++; }
        break;
      case 'note':
        if (ev.by === this.localId) {
          r.model.notes.push(ev.id);
          const prog = loadProgress();
          // held up over the view (the round goes on); the Archive count includes this note
          if (!this.ui.readNote(ev.id)) this.toast(t('client.toast.note'), 'good');
          if (!prog.notes.includes(ev.id)) { prog.notes = [...prog.notes, ev.id]; saveProgress(prog); }
          this.sfx(SFX.note);
        }
        break;
      case 'noise':
        r.stats.noiseEvents++;
        this.noiseHook?.(ev.pos, ev.radius, ev.kind);
        if (r.hunter?.rings && ev.radius > 0) { r.hunter.rings.add(ev.pos, ev.radius, ev.kind); r.stats.noiseRings++; }
        break;
      case 'ability': {
        // the world sound of an ability everyone is told about (hunt.json announce 'all'), at the event's position;
        // it replaces the plainer sound its own world change queued this frame (the bell scare, the door's slam)
        const snd = (CLIENT.abilitySounds as Record<string, string>)[ev.id];
        if (snd && ev.pos) {
          const rep = (CLIENT.abilityReplacedSounds as Record<string, string>)[ev.id];
          if (rep) r.scheduled = r.scheduled.filter((b) => !(b.kind === 'sound' && b.id === rep && b.t <= 0));
          r.scheduled.push({ t: 0, kind: 'sound', id: snd, pos: { ...ev.pos } });
        }
        if (r.hunter && this.isMine(r, ev.by)) {
          r.hunter.clock.used(ev.id, ev.cooldown, performance.now() / 1000);
          if (ev.id === 'lunge') { const l = lungeOf(r.hunter.kind); r.controller.lunge(l.speed, l.seconds); }
          if (!snd) this.sfx(SFX.ability, undefined, 0.5);
        } else if (!r.hunter) {
          // survivors: a short line for the abilities that announce themselves, when they reached this view
          // (the body, or the followed player while spectating: the camera is there either way)
          const cam = this.camera.position;
          this.ui.abilityHit(ev.id, { pos: ev.pos ?? null, listener: { x: cam.x, z: cam.z } });
        }
        break;
      }
      case 'roundEnd':
        r.ended = true;
        this.input.exitLock();
        this.ui.pause(null);
        break;
      default: break;
    }
  }

  /** An 'ability' event's `by` is the monster entity (or the hunter's player id). */
  private isMine(r: Round, by: string): boolean {
    if (by === this.localId) return true;
    const h = r.hunter;
    if (!h) return false;
    if (by === h.controlled) return true;
    return r.latest?.monsters.some((m) => m.id === by && m.controlledBy === this.localId) ?? false;
  }

  private onScare(r: Round, ev: Extract<GameEvent, { e: 'scare' }>): void {
    if (ev.kind === CLIENT.wetPrints.kind) {
      // the Lady at the Pool: wet footprints on the floor (render decals), heard as a wet step
      if (ev.pos && r.decals) { r.decals.add(ev.pos, Number(ev.params?.yaw ?? 0), Number(ev.params?.side ?? 0)); r.stats.wetPrints++; r.lastPrint = { ...ev.pos }; }
      return;
    }
    r.view.playScare(ev.kind, ev.id, ev.params);
    const pos = ev.pos ?? (ev.id ? this.entityPos(ev.id) : undefined);
    const id = (CLIENT.scareSounds as Record<string, string>)[ev.kind];
    if (id) {
      const rep = (CLIENT.scareRepeat as Record<string, { param: string; intervalS: number }>)[ev.kind];
      const n = rep ? Math.max(1, Math.round(Number(ev.params?.[rep.param] ?? 1))) : 1;
      for (let i = 0; i < n; i++) r.scheduled.push({ t: i * (rep?.intervalS ?? 0), kind: 'sound', id, pos: pos ?? null });
    }
    if (CLIENT.scareFlicker.kinds.includes(ev.kind)) r.scareFlickerT = CLIENT.scareFlicker.seconds;
    const fb = CLIENT.scareFootstepsBehind;
    if (ev.kind === fb.kind) {
      const n = Math.max(1, Math.round(Number(ev.params?.[fb.param] ?? fb.defaultCount)));
      for (let i = 0; i < n; i++) r.scheduled.push({ t: i * fb.intervalS, kind: 'behind', k: i, n });
    }
    if (ev.kind === CLIENT.hush.kind) {
      const s = Number(ev.params?.[CLIENT.hush.param] ?? CLIENT.hush.defaultS);
      r.hushT = s;
      r.ambience?.hush(s);
    }
  }

  private beginCatch(r: Round, by: EntityId): void {
    r.catchT = 0;
    // the held flashlight comes up under the chin of the camera: the face is lit for its one second
    const o = CLIENT.catchCam.lightOffset;
    r.lights.local.attachTo(this.camera, { x: o[0], y: o[1], z: o[2] });
    r.catchLight = true;
    r.catchBy = by;
    const p = this.camera.position;
    r.catchStart = { pos: { x: p.x, y: p.y, z: p.z }, yaw: r.controller.yaw, pitch: r.controller.pitch, roll: 0, fov: this.camera.fov };
    const c = CLIENT.catchCam;
    r.post.flash('catch', c.flashS);
    this.audio.duck(c.duck, c.duckS);
    const kind = r.monsters.get(by)?.kind ?? r.start.monster;
    const sting = monsterDef(kind).sounds.catch || SFX.catchSting;
    this.audio.play(sting, { bus: 'sfx', volume: 1 });
    r.camUp = false;
    this.wheel.cancel();
    this.ui.pingWheel(null);
  }

  // ───────────────────────────── frame ─────────────────────────────

  frame(dt: number): void {
    const r = this.round;
    if (!r || this.loading) return;
    r.stats.framesIn++;
    const now = performance.now();
    const inp = this.input.state;
    const live = this.input.active && !r.ended && !this.paused && !this.ui.capturingInput;
    const me = r.me;
    const hunter = r.hunter;
    const life = hunter ? 'alive' : me?.life ?? 'alive';
    const phase = r.latest?.phase ?? r.model.phase; // the snapshot carries the phase every tick; events may lag a frame
    const downed = life === 'downed';
    const watching = life === 'spectator' || life === 'escaped';
    const catching = r.catchT >= 0 && r.catchT < catchDuration();
    const hidden = !!r.hiddenIn;

    // ── look (the wheel eats the mouse while open)
    const look = live ? this.input.look() : { dYaw: 0, dPitch: 0 };
    if (this.wheel.open) {
      const k = 1 / (CLIENT.look.radPerPixel * Math.max(0.05, this.settings.sensitivity));
      this.wheel.move(-look.dYaw * k, -look.dPitch * k * (this.settings.invertY ? -1 : 1));
      this.lastLookDelta = { dYaw: 0, dPitch: 0 };
    } else if (!catching && !watching) {
      if (hidden) {
        const def = r.hiddenIn ? r.hideDefs.get(r.hiddenIn) : undefined;
        const c = clampHideLook(r.hideLook.yaw + look.dYaw, r.hideLook.pitch + look.dPitch, def ? hideViewYaw(def) : r.hideLook.yaw, def?.kind ?? 'default');
        r.hideLook = c;
      } else {
        r.controller.look(look.dYaw, look.dPitch);
        if (downed) {
          r.controller.pitch = Math.max(CLIENT.downed.pitchMinDeg * DEG, Math.min(CLIENT.downed.pitchMaxDeg * DEG, r.controller.pitch));
        }
      }
      this.lastLookDelta = look;
    }

    // ── discrete inputs
    if (live && !catching) {
      if (hunter) this.handleHunterButtons(r, hunter, phase === 'arrival');
      else this.handleButtons(r, life, hidden, watching);
    } else if (this.wheel.open) { this.wheel.cancel(); this.ui.pingWheel(null); }
    r.hitCooldown = Math.max(0, r.hitCooldown - dt);

    // ── movement prediction (the hunter: the monster body; a watched body cannot move, the host would refuse it;
    //    nor can it move while the survivors arrive: the Sim holds it for the whole arrival phase)
    const frozen = !live || life !== 'alive' || hidden || catching || !PLAY_PHASES.includes(phase) || r.ended
      || (!!hunter && (hunter.observed || !hunter.controlled || phase === 'arrival'));
    const move: MoveInput = live && !this.wheel.open ? {
      forward: (inp.down('forward') ? 1 : 0) - (inp.down('back') ? 1 : 0),
      strafe: (inp.down('right') ? 1 : 0) - (inp.down('left') ? 1 : 0),
      run: inp.down('run') && !hidden,
      crouchPressed: inp.pressed('crouch'),
      crouchHeld: inp.down('crouch'),
    } : NO_MOVE;
    if (hunter) r.controller.syncStamina(1); // a monster has no stamina
    const cf = r.controller.update(dt, move, r.collision, { frozen });
    if (r.bodyTarget) {
      const b = r.bodyTarget, p = r.controller.pos;
      const d = Math.hypot(b.x - p.x, b.z - p.z);
      if (d > CLIENT.correction.snapM) r.controller.teleport(b);
      else if (d > 1e-3) { const k = Math.min(1, dt * 10); r.controller.pos = { x: p.x + (b.x - p.x) * k, y: b.y, z: p.z + (b.z - p.z) * k }; }
    }
    if (hunter) this.reconcileHunter(r, hunter, dt, now / 1000);
    // the monster's own steps come from its snapshot pose (updateMonsters), like everyone hears them
    if (cf.steps > 0 && !frozen && !hunter) this.footstep(r.layout, r.controller.pos, cf.gait, 1);

    // ── hold breath (Shift while hidden)
    const wantBreath = hidden && live && inp.down('run') && (me?.stamina ?? 1) > 0;
    if (wantBreath !== r.holdBreath) {
      r.holdBreath = wantBreath;
      this.sfx(wantBreath ? SFX.breathHold : SFX.breathRelease, undefined, 0.8);
    }

    // ── camcorder (hold RMB; the monster has none)
    const camAllowed = !hunter && (life === 'alive' || downed) && (me?.camBattery ?? 1) > 0 && !catching;
    const wantCam = live && camAllowed && inp.down('camcorder');
    if (wantCam !== r.camUp) { r.camUp = wantCam; this.sfx(wantCam ? SFX.camOn : SFX.camOff, undefined, 0.5); }
    if (r.camUp) r.recSeconds += dt;

    // ── intent
    r.intentAcc += dt;
    const iv = 1 / TUNING.net.intentHz;
    if (r.intentAcc >= iv) {
      r.intentAcc = Math.min(r.intentAcc - iv, iv);
      const yawSent = hidden ? r.hideLook.yaw : r.controller.yaw;
      this.session.sendIntent({
        seq: ++r.seq, pos: { ...r.controller.pos }, yaw: yawSent, pitch: hidden ? r.hideLook.pitch : r.controller.pitch,
        stance: r.controller.stance, gait: frozen ? 'idle' : r.controller.gait,
        flashlight: r.flashOn, camcorder: r.camUp, holdBreath: r.holdBreath,
      });
      r.stats.intentsSent++;
    }

    // ── remote entities
    const sample = this.interp.sample(now);
    this.updateRemotes(r, dt, sample.players);
    this.updateMonsters(r, dt, sample.monsters);

    // ── camera
    if (r.catchT >= 0) r.catchT += dt;
    if (r.catchLight && r.catchT >= catchDuration()) { r.lights.attachToCamera(this.camera); r.catchLight = false; }
    this.placeCamera(r, dt, life, sample.players, sample.monsters);

    // ── viewmodel (survivors only: the monster's view is its own eyes)
    const bob = r.controller.bob();
    const vmVisible = !hunter && life === 'alive' && !hidden && !catching;
    const bounceK = Math.min(1, CLIENT.viewmodel.bounce.lerpPerS * dt);
    r.vmBounce += (this.beamBounce(r, vmVisible) - r.vmBounce) * bounceK;
    r.vmBounceAt += (r.vmBounceHit - r.vmBounceAt) * bounceK;
    r.viewmodel.update(dt, {
      visible: vmVisible,
      raised: r.camUp, flashOn: this.flashlightLit(r), recording: r.camUp,
      lookDYaw: this.lastLookDelta.dYaw, lookDPitch: this.lastLookDelta.dPitch, bobX: bob.x, bobY: bob.y,
      bounce: r.vmBounce, bounceAt: r.vmBounceAt,
    });

    // ── lights
    r.scareFlickerT = Math.max(0, r.scareFlickerT - dt);
    const lit = this.flashlightLit(r);
    r.lights.local.setOn(lit);
    r.lights.local.setFlicker(r.scareFlickerT > 0 ? 1 : me?.flashFlicker ? CLIENT.flicker.lowBatteryDepth : 0);
    r.lights.local.setBattery(me?.flashBattery ?? 1);
    r.lights.setIR(hunter ? true : r.camUp);
    const camPos = this.camera.getWorldPosition(new THREE.Vector3());
    const simTime = r.latest ? this.session.serverTime() : 0;
    // the fixtures' flicker clock (tests may hold it: lightClockOverride)
    const lightTime = this.lightClockOverride ?? simTime;
    updateMaterials(simTime); // scrolling maps (materials.json 'scroll'): the same phase on every client
    r.lights.update(dt, camPos, lightTime);
    r.atmosphere.update(dt, this.camera, lit, lightTime);

    // ── post (PostChain owns the camera layers: eye / camcorder / hunter can never disagree with the image)
    const camcorderView = !hunter && ((r.camUp && r.viewmodel.raisedPose >= CLIENT.viewmodel.camcorderViewAt) || watching);
    const camBattery = me?.camBattery ?? 1;
    r.post.setCamcorder({ on: camcorderView, battery: camBattery, nightVision: true });
    const newMode = r.post.cameraMode;
    if (newMode !== r.camMode) r.ambience?.setCamcorder(newMode === 'camcorder');
    r.camMode = newMode;
    // the hunter IS the monster: no proximity distortion from its own body
    r.proximity = hunter ? 0 : smoothProximity(r.proximity, this.monsterProximity(r, dt), dt);
    // during the catch the face must read through the static: the proximity glitch is held at catchCam.proximity
    const prox = catching ? Math.min(r.proximity, CLIENT.catchCam.proximity) : r.proximity;
    r.post.setProximity(this.proximityOverride ?? prox);
    r.post.setDowned(downed && !catching);
    const fovTarget = camcorderView ? CLIENT.camera.fovCamcorder : this.settings.fov;
    if (!catching) {
      this.camera.fov += (fovTarget - this.camera.fov) * Math.min(1, CLIENT.camera.fovLerp * dt);
      this.camera.updateProjectionMatrix();
    }
    r.overlay.fit(this.camera);

    // ── level + world overlays
    r.view.update(dt, lightTime, this.camera);
    const downedList: Array<{ id: PlayerId; pos: Vec3; progress: number; needed: number; bleedout: number }> = [];
    if (!hunter) {
      for (const [id, p] of sample.players) {
        if (p.life !== 'downed' || id === this.localId) continue;
        downedList.push({ id, pos: p.pos, progress: p.reviveProgress, needed: p.reviveNeeded, bleedout: p.bleedout });
      }
    }
    r.rings.update(dt, downedList, camPos, (top) => r.collision.lineOfSight({ x: camPos.x, y: camPos.y, z: camPos.z }, top));
    r.markers.update(dt, this.camera);
    hunter?.rings?.update(dt);
    r.decals?.update(dt);

    // ── audio
    this.updateAudio(r, dt, life, hidden);

    // ── UI
    this.updateUi(r, life, camcorderView);

    if (this.debugHook) this.debugHook(dt);

    // ── render
    r.post.render(dt);
    inp.endFrame();
  }

  /** The beam's bounce onto the hands (client.json viewmodel.bounce): what the view ray hits first, how near, how lit.
   *  Also leaves the hit distance in r.vmBounceHit (where the bounce shines from). */
  private beamBounce(r: Round, visible: boolean): number {
    const B = CLIENT.viewmodel.bounce;
    if (!visible || !this.flashlightLit(r)) return 0;
    const eye = this.camera.position;
    const d = viewDir(r.controller.yaw, r.controller.pitch);
    const hit = r.collision.raycast({ x: eye.x, y: eye.y, z: eye.z }, d, B.rayM);
    r.vmBounceHit = hit ? hit.dist : B.rayM;
    if (!hit) return 0;
    const level = r.lights.local.light.intensity / Math.max(1e-6, TUNING.equipment.flashlight.intensity);
    return B.max * Math.min(1, (B.refM / Math.max(1e-3, hit.dist)) ** 2) * level;
  }

  private flashlightLit(r: Round): boolean {
    if (r.hunter) return false;
    const me = r.me;
    if (!r.flashOn) return false;
    if (me && me.flashBattery <= 0) return false;
    const life = me?.life ?? 'alive';
    return life === 'alive' || life === 'downed';
  }

  private handleButtons(r: Round, life: string, hidden: boolean, watching: boolean): void {
    const inp = this.input.state;
    const me = r.me;
    if (inp.pressed('flashlight') && (life === 'alive' || life === 'downed')) {
      r.flashOn = !r.flashOn;
      this.sfx(SFX.flashClick, undefined, 0.6);
    }
    // ping wheel
    if (inp.pressed('ping') && !watching) {
      this.wheel.begin(life === 'downed');
    }
    if (this.wheel.open) {
      this.ui.pingWheel({ selected: this.wheel.selected });
      if (inp.released('ping')) {
        const kind = this.wheel.end();
        this.ui.pingWheel(null);
        if (kind) this.sendPing(r, kind);
      }
    }
    // use
    if (inp.pressed('use')) {
      if (hidden) this.action({ a: 'unhide' });
      else if (life === 'alive') {
        const aim = this.aim(r);
        if (aim) this.action({ a: 'use', id: aim.id });
      }
    }
    // hit / spectator cycle
    if (inp.pressed('hit')) {
      if (watching) {
        const players = r.latest?.players ?? [];
        const tgt = r.spectator.cycle(players, this.localId);
        if (tgt) this.action({ a: 'spectate', target: tgt });
      } else if (life === 'alive' && !hidden && r.hitCooldown <= 0) {
        const target = this.reviveTarget(r);
        r.viewmodel.slap();
        r.slapT = CLIENT.slap.shakeS;
        r.hitCooldown = Math.max(TUNING.revive.hitCooldownS, CLIENT.slap.cooldownS);
        if (target) {
          this.action({ a: 'hit', target });
          this.sfx(SFX.slap, this.playerPos(target));
        }
      }
    }
    if (inp.pressed('drop') && life === 'alive' && (me?.carrying.length ?? 0) > 0) this.action({ a: 'drop' });
    // scoreboard
    const sb = inp.down('scoreboard');
    if (sb !== r.scoreboardOpen) { r.scoreboardOpen = sb; if (!sb) this.ui.scoreboard(null); }
  }

  /**
   * Hunt mode: LMB grabs, 1..4 fire the monster's abilities at the aim point, E uses the aimed door or hide spot (a
   * hide spot is opened: whoever is inside is caught; it costs the grab's cooldown, simcore hunterUse). The host
   * decides everything. While the survivors arrive (`held`) the host refuses all of it: the denied click, nothing sent.
   */
  private handleHunterButtons(r: Round, h: HunterState, held: boolean): void {
    const inp = this.input.state;
    const now = performance.now() / 1000;
    const denied = () => { this.sfx(SFX.abilityDenied, undefined, 0.4); if (held) r.stats.heldDenied++; };
    if (inp.pressed('hit')) {
      if (held || !h.clock.ready('grab', now)) denied();
      else {
        this.action({ a: 'ability', id: 'grab', aim: this.aimPoint(r) });
        r.stats.abilitiesSent++;
      }
    }
    if (inp.pressed('use')) {
      const aim = this.aim(r, HUNTER_USE);
      if (held || (aim?.kind === 'hide' && !h.clock.ready('grab', now))) denied();
      else if (aim) { this.action({ a: 'use', id: aim.id }); r.stats.hunterUses++; }
    }
    const keys = ['ability1', 'ability2', 'ability3', 'ability4'] as const;
    for (let i = 0; i < keys.length; i++) {
      const id = h.abilities[i];
      if (!id || !inp.pressed(keys[i])) continue;
      if (held || !h.clock.ready(id, now)) { denied(); continue; }
      this.action({ a: 'ability', id, aim: this.aimPoint(r) });
      r.stats.abilitiesSent++;
    }
    const sb = inp.down('scoreboard');
    if (sb !== r.scoreboardOpen) { r.scoreboardOpen = sb; if (!sb) this.ui.scoreboard(null); }
  }

  /** Where the camera looks: the first surface along the view ray, else the ray's end (hunter.aimRayM). */
  private aimPoint(r: Round): Vec3 {
    const eye = this.camera.getWorldPosition(new THREE.Vector3());
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    const o = { x: eye.x, y: eye.y, z: eye.z }, d = { x: dir.x, y: dir.y, z: dir.z };
    const L = CLIENT.hunter.aimRayM;
    const hit = r.collision.raycast(o, d, L);
    return hit ? { ...hit.point } : { x: o.x + d.x * L, y: o.y + d.y * L, z: o.z + d.z * L };
  }

  /** The predicted monster body follows the host's when they drift apart (the host sends no 'correct' for it). */
  private reconcileHunter(r: Round, h: HunterState, dt: number, nowS: number): void {
    h.drift.record(nowS, r.controller.pos);
    const host = h.controlled ? r.latest?.monsters.find((m) => m.id === h.controlled) : undefined;
    if (!host) return;
    if (h.drift.check(host.pos, dt)) { r.controller.teleport(host.pos); r.stats.reconciles++; }
    // grab hint: a survivor in catch range with line of sight (presentation only)
    h.rangeT -= dt;
    if (h.rangeT <= 0) {
      h.rangeT = 1 / CLIENT.rings.losHz;
      const c = monsterDef(h.kind);
      const eye = { x: r.controller.pos.x, y: r.controller.pos.y + c.height * CLIENT.catchCam.headFrac, z: r.controller.pos.z };
      const chest = TUNING.player.height * CLIENT.hunter.chestFrac;
      h.inRange = (r.latest?.players ?? []).some((p) => p.life === 'alive' && !p.hiddenIn
        && Math.hypot(p.pos.x - r.controller.pos.x, p.pos.z - r.controller.pos.z) <= TUNING.catch.rangeM
        && r.collision.lineOfSight(eye, { x: p.pos.x, y: p.pos.y + chest, z: p.pos.z }));
    }
  }

  private action(a: Parameters<Session['sendAction']>[0]): void {
    this.session.sendAction(a);
    if (this.round) this.round.stats.actionsSent++;
  }

  private sendPing(r: Round, kind: PingKind): void {
    const eye = this.camera.getWorldPosition(new THREE.Vector3());
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    const o = { x: eye.x, y: eye.y, z: eye.z };
    const d = { x: dir.x, y: dir.y, z: dir.z };
    const hit = r.collision.raycast(o, d, CLIENT.ping.rayMaxM);
    const pos = hit ? hit.point : { x: o.x + d.x * CLIENT.ping.rayMaxM, y: o.y + d.y * CLIENT.ping.rayMaxM, z: o.z + d.z * CLIENT.ping.rayMaxM };
    // a downed player's "help" marks themselves
    const p = kind === 'help' && r.me?.life === 'downed' ? { ...r.controller.pos, y: r.controller.pos.y + 0.3 } : pos;
    this.action({ a: 'ping', kind, pos: p });
  }

  /** Hunt mode: what the monster player's E would use now (a door or a hide spot), null when nothing / not hunting. */
  hunterUseTarget(): { id: EntityId; kind: InteractTarget['kind']; dist: number } | null {
    const r = this.round;
    return r?.hunter ? this.aim(r, HUNTER_USE) : null;
  }

  /** Aimed interactable (excluding items someone holds or that were used); `only` limits the kinds (the hunter's E). */
  aim(r: Round, only?: ReadonlySet<InteractKind>): { id: EntityId; kind: InteractTarget['kind']; dist: number } | null {
    const eye = this.camera.getWorldPosition(new THREE.Vector3());
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    const list: InteractTarget[] = [];
    for (const it of r.view.interactables()) {
      if (only && !only.has(it.kind)) continue;
      if (it.kind === 'item' || it.kind === 'note') {
        const st = r.model.items.get(it.id);
        if (st && (st.heldBy || st.used)) continue;
      }
      const wp = it.object ? it.object.getWorldPosition(new THREE.Vector3()) : null;
      const hd = it.kind === 'hide' ? r.hideDefs.get(it.id) : undefined;
      const losPos = hd ? { x: hd.exit.x, y: eye.y, z: hd.exit.z } : undefined;
      list.push({ id: it.id, kind: it.kind, pos: wp && it.kind === 'item' ? { x: wp.x, y: wp.y, z: wp.z } : it.pos, radius: it.radius, losPos });
    }
    return pickInteractable({ x: eye.x, y: eye.y, z: eye.z }, { x: dir.x, y: dir.y, z: dir.z }, list, TUNING.player.interactRange, r.collision);
  }

  private reviveTarget(r: Round): PlayerId | null {
    const sample = r.latest?.players ?? [];
    const downed = sample.filter((p) => p.life === 'downed' && p.id !== this.localId).map((p) => ({ id: p.id, pos: r.remotes.get(p.id)?.snap?.pos ?? p.pos }));
    if (!downed.length) return null;
    const eye = this.camera.getWorldPosition(new THREE.Vector3());
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    return pickDowned({ x: eye.x, y: eye.y, z: eye.z }, { x: dir.x, y: dir.y, z: dir.z }, r.controller.pos, downed, TUNING.player.reviveRange);
  }

  // ───────────────────────────── camera ─────────────────────────────

  private placeCamera(r: Round, dt: number, life: string, players: Map<PlayerId, PlayerSnap>, monsters: Map<EntityId, MonsterSnap>): void {
    const cam = this.camera;
    let pos: Vec3, yaw: number, pitch: number, roll = 0;
    const c = r.controller;
    if (r.catchT >= 0 && r.catchStart && r.catchT < catchDuration() + (life === 'downed' ? 0 : 0.5)) {
      const m = r.catchBy ? monsters.get(r.catchBy) : undefined;
      const def = monsterDef(m?.kind ?? r.start.monster);
      const head = m ? { x: m.pos.x, y: m.pos.y + def.height * CLIENT.catchCam.headFrac, z: m.pos.z } : { ...r.catchStart.pos, z: r.catchStart.pos.z - 1 };
      const pose = catchCamPose(r.catchT, r.catchStart, head, c.pos, this.settings.fov);
      pos = pose.pos; yaw = pose.yaw; pitch = pose.pitch; roll = pose.roll;
      cam.fov = pose.fov;
      cam.updateProjectionMatrix();
      if (pose.phase === 'done') { c.yaw = yaw; c.pitch = pitch; }
    } else if (life === 'spectator' || life === 'escaped') {
      const list = [...players.values()];
      const target = r.spectator.ensure(list, this.localId);
      const tp = target ? players.get(target) : undefined;
      if (tp) {
        const p = r.spectator.pose(dt, tp, r.collision);
        pos = p.pos; yaw = p.yaw; pitch = p.pitch;
      } else {
        pos = c.eye(); yaw = c.yaw; pitch = c.pitch;
      }
    } else if (r.hiddenIn) {
      const def = r.hideDefs.get(r.hiddenIn);
      const to = { pos: def ? def.eye : c.eye(), yaw: r.hideLook.yaw, pitch: r.hideLook.pitch };
      const p = r.hideTween.active ? r.hideTween.step(dt, to) : to;
      pos = p.pos; yaw = p.yaw; pitch = p.pitch;
    } else if (life === 'downed') {
      pos = { x: c.pos.x, y: c.pos.y + CLIENT.downed.eyeY, z: c.pos.z };
      yaw = c.yaw; pitch = c.pitch; roll = CLIENT.downed.rollDeg * DEG;
    } else {
      const b = c.bob();
      const e = c.eye();
      // bob in camera space: sideways along the right vector
      const rx = Math.cos(c.yaw), rz = -Math.sin(c.yaw);
      const free = { pos: { x: e.x + rx * b.x, y: e.y + b.y, z: e.z + rz * b.x }, yaw: c.yaw, pitch: c.pitch };
      const p = r.hideTween.active ? r.hideTween.step(dt, free) : free;
      pos = p.pos; yaw = p.yaw; pitch = p.pitch; roll = b.roll;
    }
    // slap shake
    if (r.slapT > 0) {
      r.slapT = Math.max(0, r.slapT - dt);
      const a = CLIENT.slap.shakeAmp * (r.slapT / CLIENT.slap.shakeS);
      pos = { x: pos.x + a * Math.sin(r.slapT * 90), y: pos.y + a * Math.sin(r.slapT * 77), z: pos.z };
    }
    cam.position.set(pos.x, pos.y, pos.z);
    cam.rotation.set(pitch, yaw, roll, 'YXZ');
    cam.updateMatrixWorld();
  }

  // ───────────────────────────── remote players / monsters ─────────────────────────────

  private updateRemotes(r: Round, dt: number, players: Map<PlayerId, PlayerSnap>): void {
    const camPos = this.camera.position;
    for (const [id, rp] of r.remotes) {
      const s = players.get(id);
      rp.snap = s ?? null;
      if (!s) { rp.view.root.visible = false; continue; }
      const hidden = !!s.hiddenIn;
      rp.view.root.visible = !(hidden && CLIENT.remote.hiddenHide) && s.life !== 'spectator' && s.life !== 'escaped';
      if (rp.last && dt > 0) {
        const sp = Math.hypot(s.pos.x - rp.last.x, s.pos.z - rp.last.z) / dt;
        rp.speed += (sp - rp.speed) * Math.min(1, 10 * dt);
      }
      rp.last = { ...s.pos };
      rp.view.root.position.set(s.pos.x, s.pos.y, s.pos.z);
      rp.view.setState({
        gait: s.gait, stance: s.stance, life: s.life, speed: rp.speed, yaw: s.yaw, pitch: s.pitch,
        flashlight: s.flashlight, camcorder: s.camcorder, hidden,
      });
      rp.view.update(dt);
      if (rp.flashIdx >= 0) {
        const fl = r.lights.remote(rp.flashIdx as 0 | 1 | 2);
        fl.setOn(s.flashlight && (s.life === 'alive' || s.life === 'downed') && !hidden && s.flashBattery > 0);
        fl.setFlicker(s.flashFlicker ? CLIENT.flicker.lowBatteryDepth : 0);
      }
      // footsteps from the snapshot gait (presentation only)
      const moving = rp.speed > CLIENT.footsteps.remoteMinSpeed && s.life === 'alive' && !hidden;
      const steps = moving ? rp.clock.advance(dt, s.gait) : 0;
      if (steps > 0 && Math.hypot(s.pos.x - camPos.x, s.pos.z - camPos.z) < CLIENT.footsteps.remoteMaxDistM) this.footstep(r.layout, s.pos, s.gait, 1);
    }
  }

  private makeMonster(scene: THREE.Scene, id: EntityId, kind: MonsterKind, pos: Vec3): RemoteMonster {
    const view = new MonsterView(kind);
    view.root.name = `monster:${id}`;
    view.root.position.set(pos.x, pos.y, pos.z);
    scene.add(view.root);
    return { id, kind, view, clock: new StepClock(), hum: null, los: false, losT: 0, snap: null, moving: false, nearT: 0, flashIdx: -1 };
  }

  /** Remote light `idx` follows the flashlight of a body drawn as a survivor; false when the body has none. */
  private attachGuestLight(lights: LightPool, m: RemoteMonster, idx: number): boolean {
    const mount = guestFlashMount(m.view);
    if (!mount) return false;
    m.view.root.updateMatrixWorld(true);
    lights.remote(idx as 0 | 1 | 2).attachTo(mount.obj, mount.offset, mount.aim);
    lights.remote(idx as 0 | 1 | 2).setGear(flashGear([], true)); // a plain lamp (it carries no one's gear)
    m.flashIdx = idx;
    return true;
  }

  private updateMonsters(r: Round, dt: number, monsters: Map<EntityId, MonsterSnap>): void {
    const viewer = this.camera.position;
    r.spotT = Math.max(0, r.spotT - dt);
    for (const [id, s] of monsters) {
      let m = r.monsters.get(id);
      if (!m || m.kind !== s.kind) {
        const light = m?.flashIdx ?? -1;
        if (m) { m.hum?.stop(0.2); m.view.dispose(); r.scene.remove(m.view.root); }
        m = this.makeMonster(r.scene, id, s.kind, s.pos);
        if (light >= 0 && !this.attachGuestLight(r.lights, m, light)) r.lights.remote(light as 0 | 1 | 2).setOn(false);
        r.monsters.set(id, m);
      }
      const own = s.controlledBy === this.localId; // the hunter's own body: seen from inside, never drawn
      if (!m.hum) {
        const def = monsterDef(s.kind);
        const vol = CLIENT.monsterAudio.humVolume * (own ? CLIENT.hunter.ownHumVolume : 1);
        if (def.sounds.breath) m.hum = this.audio.play(def.sounds.breath, { pos: s.pos, loop: true, volume: vol, bus: 'sfx' });
      }
      // cues by kind (client.json): a body that starts moving after standing still, or turns up elsewhere (the
      // Mannequins' scrape: one moved while nobody looked), and a presence heard up close (the Lady's whisper)
      const prev = m.snap;
      const mc = CLIENT.monsterCues;
      const movingNow = !!(CLIENT.monsterAudio.stepPoses as Record<string, string>)[s.pose];
      const jumped = !!prev && Math.hypot(s.pos.x - prev.pos.x, s.pos.z - prev.pos.z) > mc.jumpM;
      const dView = Math.hypot(s.pos.x - viewer.x, s.pos.z - viewer.z);
      const mv = (mc.moveSounds as Record<string, string>)[s.kind];
      if (mv && !own && prev && ((movingNow && !m.moving) || jumped) && dView < CLIENT.monsterAudio.maxDistM) this.audio.play(mv, { pos: s.pos, bus: 'sfx' });
      m.moving = movingNow;
      const near = (mc.nearSounds as Record<string, { id: string; distM: number; intervalS: number[] }>)[s.kind];
      m.nearT -= dt;
      if (near && !own && m.nearT <= 0 && dView <= near.distM) {
        this.audio.play(near.id, { pos: s.pos, bus: 'sfx' });
        m.nearT = near.intervalS[0] + Math.random() * (near.intervalS[1] - near.intervalS[0]);
      }
      // the sting when it starts chasing YOU (monsters.json sounds.spot): survivors, alive, once per cooldown
      const sp = CLIENT.monsterCues.spot;
      const spotSnd = monsterDef(s.kind).sounds.spot;
      const onMe = sp.ais.includes(s.ai) && s.targetId === this.localId;
      const wasOnMe = !!prev && sp.ais.includes(prev.ai) && prev.targetId === this.localId;
      if (spotSnd && onMe && !wasOnMe && !r.hunter && (r.me?.life ?? 'alive') === 'alive' && r.spotT <= 0) {
        this.audio.play(spotSnd, { bus: 'sfx', volume: sp.volume });
        r.spotT = sp.cooldownS;
        r.stats.spotStings++;
      }
      m.snap = s;
      m.view.root.visible = !own;
      m.view.setState(s, dt);
      m.view.update(dt, viewer);
      if (m.flashIdx >= 0) r.lights.remote(m.flashIdx as 0 | 1 | 2).setOn(!own && s.ai !== 'drag');
      m.hum?.setPos(s.pos);
      // footsteps by pose
      const ma = CLIENT.monsterAudio;
      const gait = (ma.stepPoses as Record<string, string>)[s.pose];
      if (gait) {
        const iv = gait === 'run' ? ma.stepIntervalRun : ma.stepIntervalWalk;
        const before = Math.floor(m.clock.phase / Math.PI);
        m.clock.phase += (Math.PI * dt) / iv;
        const stepSnd = monsterDef(m.kind).sounds.step;
        const stepped = Math.floor(m.clock.phase / Math.PI) > before && Math.hypot(s.pos.x - viewer.x, s.pos.z - viewer.z) < ma.maxDistM;
        // a body in disguise (MonsterSnap.disguise: passing as one of the group) steps like a survivor, on the floor's
        // own surface sound; otherwise the kind's own step (monsters.json sounds.step), if it has one
        if (stepped && s.disguise && !own) this.footstep(r.layout, s.pos, gait, 1);
        else if (stepped && stepSnd) {
          this.audio.play(stepSnd, { pos: s.pos, volume: ma.stepVolume, bus: 'sfx', rate: 1 + (Math.random() - 0.5) * CLIENT.footsteps.rateJitter });
        }
      }
    }
    for (const [id, m] of r.monsters) if (!monsters.has(id) && r.latest && !r.latest.monsters.some((x) => x.id === id)) {
      if (m.flashIdx >= 0) r.lights.remote(m.flashIdx as 0 | 1 | 2).setOn(false);
      m.hum?.stop(0.3); m.view.dispose(); r.scene.remove(m.view.root); r.monsters.delete(id);
    }
  }

  private monsterProximity(r: Round, dt: number): number {
    const eye = this.camera.position;
    let best = 0;
    for (const m of r.monsters.values()) {
      const s = m.snap;
      if (!s) continue;
      if (s.disguise && CLIENT.proximity.disguisedQuietAi.includes(s.ai)) continue; // passing as one of the group
      const def = monsterDef(m.kind);
      const head = { x: s.pos.x, y: s.pos.y + def.height * CLIENT.catchCam.headFrac, z: s.pos.z };
      const dist = Math.hypot(head.x - eye.x, head.y - eye.y, head.z - eye.z);
      m.losT -= dt;
      if (m.losT <= 0) { m.losT = 1 / CLIENT.rings.losHz; m.los = r.collision.lineOfSight({ x: eye.x, y: eye.y, z: eye.z }, head); }
      best = Math.max(best, proximity01(dist, m.los));
    }
    return best;
  }

  // ───────────────────────────── audio ─────────────────────────────

  private updateAudio(r: Round, dt: number, life: string, hidden: boolean): void {
    const cam = this.camera;
    const yaw = r.hiddenIn ? r.hideLook.yaw : r.controller.yaw;
    this.audio.update(dt, { pos: { x: cam.position.x, y: cam.position.y, z: cam.position.z }, yaw });
    // muffle while hidden / holding breath
    const H = CLIENT.hide;
    const sfxM = hidden ? (r.holdBreath ? H.breathMuffleSfx : H.muffleSfx) : 1;
    const ambM = hidden ? (r.holdBreath ? H.breathMuffleAmb : H.muffleAmb) : 1;
    const v = this.settings.volumes;
    this.setBus('master', v.master);
    this.setBus('sfx', v.sfx * sfxM);
    this.setBus('amb', v.amb * ambM);
    this.setBus('music', v.music);
    this.setBus('ui', v.ui);
    // zone for the ambience
    const cell = cellAt(r.layout, r.controller.pos);
    if (cell) r.ambience?.setZone(cell.zone);
    // scheduled one-shots: repeated scare sounds and footsteps behind the player
    for (let i = r.scheduled.length - 1; i >= 0; i--) {
      const b = r.scheduled[i];
      b.t -= dt;
      if (b.t > 0) continue;
      r.scheduled.splice(i, 1);
      if (b.kind === 'sound') { this.audio.play(b.id, { pos: b.pos ?? undefined, bus: b.pos ? 'sfx' : 'ui' }); continue; }
      // footsteps behind: a point behind the listener (yaw 0 looks toward -Z, so behind is +Z), approaching
      const fb = CLIENT.scareFootstepsBehind;
      const d = fb.distM - fb.approachM * b.k;
      const p = { x: cam.position.x + Math.sin(yaw) * d, y: r.controller.pos.y, z: cam.position.z + Math.cos(yaw) * d };
      const cellB = cellAt(r.layout, p);
      this.audio.play(stepSoundFor(cellB?.floorMat), { pos: p, volume: stepVolume('walk') * (0.6 + 0.4 * (b.k + 1) / b.n), bus: 'sfx' });
    }
    r.hushT = Math.max(0, r.hushT - dt);
    // fluorescent buzz at the nearest working tubes
    r.buzzT -= dt;
    if (r.buzzT <= 0 && r.ambience) {
      r.buzzT = CLIENT.fluoBuzz.rescanS;
      const fb = CLIENT.fluoBuzz;
      const near = r.view.fixtures()
        .filter((f) => fb.kinds.includes(f.kind) && f.mode !== 'off')
        .map((f) => ({ f, d: Math.hypot(f.pos.x - cam.position.x, f.pos.y - cam.position.y, f.pos.z - cam.position.z) }))
        .filter((x) => x.d < fb.radiusM)
        .sort((a, b) => a.d - b.d || (a.f.id < b.f.id ? -1 : 1))
        .slice(0, fb.maxLoops);
      const keep = new Set(near.map((x) => x.f.id));
      for (const [id, h] of r.buzz) if (!keep.has(id)) { h.stop(0.4); r.buzz.delete(id); }
      for (const { f } of near) if (!r.buzz.has(f.id)) r.buzz.set(f.id, r.ambience.createBuzz(f.pos));
    }
    void life;
  }

  private setBus(bus: 'master' | 'sfx' | 'ui' | 'amb' | 'music', v: number): void {
    const prev = this.busLevels.get(bus);
    if (prev !== undefined && Math.abs(prev - v) < 1e-3) return;
    this.busLevels.set(bus, v);
    this.audio.setBus(bus, v);
  }

  private footstep(layout: LevelLayout, pos: Vec3, gait: string, scale: number): void {
    const cell = cellAt(layout, pos);
    const g = gait as 'sneak' | 'walk' | 'run';
    const vol = stepVolume(g) * scale;
    if (vol <= 0) return;
    this.audio.play(stepSoundFor(cell?.floorMat), {
      pos, volume: vol, bus: 'sfx', rate: stepRate(g) * (1 + (Math.random() - 0.5) * CLIENT.footsteps.rateJitter),
    });
  }

  private sfx(id: string, pos?: Vec3, volume = 1): void {
    if (!id) return;
    this.audio.play(id, { pos, volume, bus: pos ? 'sfx' : 'ui' });
  }

  // ───────────────────────────── UI ─────────────────────────────

  objectiveLines(r: Round): ObjectiveLine[] {
    const o = r.model.objective;
    if (!o) return [];
    if (r.hunter) {
      // the monster player sees how far the survivors are with the exit (the hunt HUD counts who is still standing)
      return [{ text: t(o.exit.open ? 'client.hunt.exit_open' : 'client.hunt.exit_closed', { inserted: o.exit.inserted, required: o.exit.required }), done: false }];
    }
    const txt = objectiveText(o, r.start.monster);
    // the exit line is ticked when its text says it is done: an open exit, or the finale's checkout once the key is in
    // (that exit never opens: the round ends there; objectives.json openTextKey)
    const exitDone = o.exit.open || txt.exit.key === (EXIT_CFG[o.exit.kind]?.openTextKey ?? 'obj.exit.open');
    const lines: ObjectiveLine[] = [{ text: t(txt.exit.key, txt.exit.params), done: exitDone }];
    // a round without a shot (the finale: DECISIONS 16) shows only the exit line
    if (!(txt.shot as { none?: boolean }).none) {
      lines.push({ text: t(txt.shot.key, txt.shot.params), done: o.shot.done, progress: o.shot.done ? undefined : o.shot.progress > 0 ? o.shot.progress : undefined });
    }
    return lines;
  }

  /** Hunt HUD: abilities 1..4 with the host's cooldowns. */
  private abilityModels(h: HunterState): AbilityModel[] {
    const now = performance.now() / 1000;
    const keys = ['ability1', 'ability2', 'ability3', 'ability4'];
    // names come from the ui's strings (ui.ability.<id>): one source for the HUD and the lobby's hunt hints
    return h.abilities.map((id, i) => ({
      id, key: this.ui.key(keys[i]),
      cooldown01: h.clock.fraction(id, now), seconds: Math.ceil(h.clock.left(id, now)) || undefined,
    }));
  }

  private updateUi(r: Round, life: string, camcorderView: boolean): void {
    const me = r.me;
    const h = r.hunter;
    const objective = this.objectiveLines(r);
    const survivorsNow = r.latest?.players ?? [];
    const hud: HudModel = {
      phase: r.model.phase,
      life: h ? 'alive' : (me?.life ?? 'alive'),
      role: h ? 'monster' : me?.role ?? 'survivor',
      objective,
      timeLeft: r.latest?.timeLeft ?? r.start.durationSeconds,
      stamina: h ? 1 : r.controller.stamina,
      flashBattery: me?.flashBattery ?? 1,
      flashlightOn: this.flashlightLit(r),
      carrying: (me?.carrying ?? []).map((k) => this.itemLabel(k)),
      // the downed panel waits until the catch cam has played (the catch is its own moment)
      downed: life === 'downed' && me && !(r.catchT >= 0 && r.catchT < catchDuration()) ? { progress: me.reviveProgress, needed: me.reviveNeeded, bleedout: me.bleedout, solo: r.start.solo } : null,
      reviving: r.reviving ? { name: this.nameOf(r.reviving.id), progress: r.latest?.players.find((p) => p.id === r.reviving!.id)?.reviveProgress ?? 0 } : null,
      spectating: (life === 'spectator' || life === 'escaped') && r.spectator.target ? this.nameOf(r.spectator.target) : null,
      abilities: h ? this.abilityModels(h) : null,
      hunter: h ? {
        monster: h.kind,
        grab: { key: this.ui.key('hit'), cooldown01: h.clock.fraction('grab', performance.now() / 1000), inRange: h.inRange },
        survivors: { left: survivorsNow.filter((p) => p.life === 'alive').length, total: survivorsNow.length },
        observed: h.observed,
      } : null,
      fps: this.fpsValue,
    };
    if (r.reviving) { r.reviving.t -= 1 / 60; if (r.reviving.t <= 0) r.reviving = null; }
    this.ui.hud(hud);
    if (camcorderView) {
      const cam: CamHudModel = {
        rec: r.camUp || life === 'spectator' || life === 'escaped',
        recSeconds: r.recSeconds,
        roundSeconds: r.latest ? this.session.serverTime() : 0,
        battery: me?.camBattery ?? 1,
        nightVision: true,
        objective,
      };
      this.ui.camHud(cam);
    } else this.ui.camHud(null);
    // prompt
    let prompt: string | null = null;
    if (h) {
      // the hunt HUD shows 'observed' and the grab hint itself (HudModel.hunter); the prompt line says why nothing moves
      // while the survivors arrive, then names what E does with the aimed door or hide spot
      if ((r.latest?.phase ?? r.model.phase) === 'arrival') {
        const left = Math.max(0, Math.ceil(TUNING.round.arrivalSeconds - (r.latest?.time ?? 0)));
        prompt = t('client.hunt.waiting', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` });
      } else if (!h.observed) {
        const aim = this.aim(r, HUNTER_USE);
        const useKey = this.ui.key('use');
        if (aim?.kind === 'hide') prompt = t('client.prompt.hunt_search', { key: useKey });
        else if (aim) {
          // while the hotel closes the monster breaks locked doors open (the same rule the host applies)
          const forceLocked = (r.latest?.phase ?? r.model.phase) === 'closing' && DIRECTOR.ai.monsterOpensLockedInClosing;
          const pk = promptKey(aim, { doors: r.model.doors, items: r.model.items, carrying: [], exitItemKind: null, exitOpen: false, hidden: false, forceLocked });
          if (pk) prompt = t(pk.key, { ...(pk.params ?? {}), key: useKey });
        }
      }
    } else if (life === 'alive' && !this.wheel.open) {
      const aim = r.hiddenIn ? null : this.aim(r);
      const o = r.model.objective;
      const pk = promptKey(aim, {
        doors: r.model.doors, items: r.model.items, carrying: me?.carrying ?? [], exitItemKind: o?.exit.itemKind ?? null,
        exitOpen: o?.exit.open ?? false, hidden: !!r.hiddenIn, panelKind: r.layout.panel.kind,
      });
      const useKey = this.ui.key('use');
      if (pk) {
        const params = { ...(pk.params ?? {}), key: useKey } as Record<string, string | number>;
        if (typeof params.item === 'string') params.item = this.itemLabel(params.item as ItemKind);
        prompt = t(pk.key, params);
      } else if (!r.hiddenIn && this.reviveTarget(r)) {
        prompt = t('client.prompt.revive', { key: this.ui.key('hit'), name: this.nameOf(this.reviveTarget(r)) });
      }
    }
    if (prompt !== r.lastPrompt) { r.lastPrompt = prompt; this.ui.prompt(prompt); }
    if (r.scoreboardOpen) this.ui.scoreboard(this.scoreboard(r, objective));
  }

  /** Real players only (the roster): the Guest in 214 never gets a row, so the group counts one person too many. */
  scoreboard(r: Round, objective: ObjectiveLine[]): ScoreboardModel {
    const lobby = this.session.lobby();
    const snaps = r.latest?.players ?? [];
    return {
      rows: r.start.roster.map((e) => {
        const s = snaps.find((p) => p.id === e.id);
        const lp = lobby.players.find((p) => p.id === e.id);
        return {
          id: e.id, name: e.name, outfit: e.outfit, life: s?.life ?? 'alive', role: e.role, downs: s?.downs ?? 0,
          shots: 0, revives: 0, connected: lp?.connected ?? true, isLocal: e.id === this.localId,
        };
      }),
      objective,
      timeLeft: r.latest?.timeLeft ?? 0,
      floor: r.start.floor,
      monster: r.start.monster,
      mode: r.start.mode,
    };
  }

  private toast(text: string, kind: 'info' | 'ping' | 'good' | 'warn' | 'bad'): void { this.ui.toast(text, kind); }

  // ───────────────────────────── lookups ─────────────────────────────

  /** A player's name; a monster id resolves to the survivor it pretends to be (the Guest in 214's disguise). */
  nameOf(id: PlayerId | null | undefined): string {
    if (!id) return '';
    const e = this.round?.start.roster.find((x) => x.id === id) ?? this.session.lobby().players.find((x) => x.id === id);
    if (e) return e.name || id;
    const m = this.round?.latest?.monsters.find((x) => x.id === id) ?? this.round?.monsters.get(id)?.snap;
    return m?.disguise?.name || id;
  }

  itemLabel(kind: ItemKind | string): string { return t(`client.item.${kind}`); }

  private feet(): Vec3 { return this.round ? { ...this.round.controller.pos } : { x: 0, y: 0, z: 0 }; }

  private playerPos(id: PlayerId): Vec3 | undefined {
    if (id === this.localId) return this.feet();
    const r = this.round;
    const rp = r?.remotes.get(id);
    return rp?.snap?.pos ?? r?.latest?.players.find((p) => p.id === id)?.pos;
  }

  /** World position of a level entity (doors, panel, exit, items, hide spots, lights, props). */
  entityPos(id: EntityId): Vec3 | undefined {
    const r = this.round;
    if (!r) return undefined;
    const L = r.layout;
    if (id.startsWith('door:')) return L.doors.find((d) => d.id === id)?.pos;
    if (id === L.panel.id) return L.panel.pos;
    if (id === L.exit.id) return L.exit.pos;
    if (id.startsWith('item:')) return r.model.items.get(id)?.pos ?? L.items.find((i) => i.id === id)?.pos;
    if (id.startsWith('hide:')) return r.hideDefs.get(id)?.eye;
    if (id.startsWith('light:')) return L.lights.find((l) => l.id === id)?.pos;
    if (id.startsWith('prop:')) return L.props.find((p) => p.id === id)?.pos;
    if (id.startsWith('anom:')) return L.anomalies.find((a) => a.id === id)?.pos;
    return L.shotTargets.find((s) => s.id === id)?.pos;
  }

  /** Test hook: put the local body somewhere (the host will validate/correct like any other move). */
  teleport(x: number, z: number, y = 0): void {
    this.round?.controller.teleport({ x, y, z });
    this.round?.hunter?.drift.reset();
  }

  /** View direction helper for tests. */
  lookDir(): Vec3 {
    const l = this.viewLook();
    return viewDir(l.yaw, l.pitch);
  }

  /** Look somewhere (tests): from a hide spot only within the spot's own view limits, like the mouse. */
  setLook(yaw: number, pitch: number): void {
    const r = this.round;
    if (!r) return;
    if (r.hiddenIn) {
      const def = r.hideDefs.get(r.hiddenIn);
      r.hideLook = clampHideLook(yaw, pitch, def ? hideViewYaw(def) : r.hideLook.yaw, def?.kind ?? 'default');
      return;
    }
    r.controller.yaw = wrapAngle(yaw);
    r.controller.pitch = pitch;
  }

  /** The look the player has now (the camera's, before catch cam / spectating): from a hide spot the spot's view, not
   *  the body's (the body keeps the yaw it had when it climbed in). */
  viewLook(): { yaw: number; pitch: number } {
    const r = this.round;
    if (!r) return { yaw: 0, pitch: 0 };
    return r.hiddenIn ? { yaw: r.hideLook.yaw, pitch: r.hideLook.pitch } : { yaw: r.controller.yaw, pitch: r.controller.pitch };
  }

  qualityId(): string {
    const q = this.deps.rc.quality;
    return q === QUALITY.low ? 'low' : q === QUALITY.medium ? 'medium' : 'high';
  }
}
