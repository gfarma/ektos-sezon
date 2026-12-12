# Module APIs (integration contract)

Every module exports exactly these names (more is fine; renaming or changing a signature here is an architecture
change). Types come from `src/sim/types.ts`, `src/level/layout.ts`, `src/level/api.ts`, `src/core/config.ts`.
Owners are in `docs/OWNERS.md`. The client glue (`src/client/game.ts`, `src/main.ts`) is written against this file.

## core (done)
- `core/rng.ts`: `Rng(seed)` `.next() .float() .int() .chance() .pick() .weighted() .shuffle() .fork(label)`,
  `hashString(s)`, `freshSeed()` (host only, not in sim/level).
- `core/strings.ts`: `t(key, params?)`, `hasString(key)`.
- `core/events.ts`: `Emitter<Events>` `.on() .off() .emit()`.
- `core/config.ts`: `TUNING, KIT, PROPS, MONSTERS, QUALITY, CONTROLS`, `propConfig(kind)`, types `QualityId`, `QualityPreset`.
- `core/assets.ts` (owner: level): `initAssets(renderer)`, `loadGLB(url): Promise<GLTF>`, `loadTexture(url, srgb)`,
  `assetUrl(path)` (prefixes `import.meta.env.BASE_URL`). KTX2 + Meshopt + Draco decoders configured here.

## level
- `level/generator.ts`: `generateLevel(floor: FloorId, seed: number): LevelLayout` — deterministic, pure.
- `level/collision.ts`: `class CollisionWorld implements ICollisionWorld` with `static fromLayout(layout)`.
- `level/navgrid.ts`: `class NavGrid implements INavGrid` with `static fromLayout(layout, collision)`.
- `level/view.ts` (render side):
  ```ts
  buildLevelView(layout, ctx: { renderer: WebGLRenderer; quality: QualityPreset; onProgress?(f: number): void }): Promise<LevelView>
  interface LevelView {
    root: THREE.Group;
    update(dt: number, time: number, camera: THREE.Camera): void;      // door/elevator anims, flicker emissives
    setDoor(msg: DoorStateMsg): void;
    setLight(msg: LightStateMsg): void;
    setItem(msg: ItemStateMsg): void;                                   // shows/hides/moves pickups
    setHideOccupied(id: EntityId, occupied: boolean): void;            // e.g. wardrobe door ajar
    fixtures(): FixtureInfo[];                                          // for render/lights.ts LightPool
    interactables(): Interactable[];                                    // for client/player/interact.ts
    playScare(kind: string, id?: EntityId, params?: Record<string, number | string>): void; // bell shake, portrait eyes, elevator
    dispose(): void;
  }
  interface FixtureInfo { id: EntityId; pos: Vec3; color: number; intensity: number; range: number; mode: LightMode; kind: string }
  interface Interactable { id: EntityId; kind: 'door' | 'item' | 'hide' | 'panel' | 'exit' | 'note' | 'elevator' | 'bell' | 'drawer'; pos: Vec3; radius: number; object: THREE.Object3D }
  ```

## sim
- `sim/sim.ts`:
  ```ts
  class Sim {
    constructor(opts: { start: RoundStart; host: SimHost });
    readonly layout: LevelLayout; readonly collision: ICollisionWorld; readonly nav: INavGrid;
    step(dt: number): void;                       // fixed 1/TUNING.sim.hz
    applyIntent(pid: PlayerId, intent: Intent): void;
    applyAction(pid: PlayerId, action: Action): void;
    snapshot(): Snapshot;
    fullState(): FullState;
    drainEvents(): Array<{ to: 'all' | 'hunter' | PlayerId; ev: GameEvent }>;
    playerLeft(pid: PlayerId): void;
    readonly ended: boolean;
    readonly result: RoundResult | null;
    debug(): SimDebug;                            // AI state, senses, noise list, director tension (debug overlay)
  }
  ```

## net
- `net/session.ts`:
  ```ts
  interface Profile { name: string; outfit: string; gear: string[] }
  interface SessionEvents { lobby: LobbyState; event: GameEvent; snapshot: Snapshot; error: { code: NetErrorCode; detail?: string }; closed: { reason: 'host_left' | 'kicked' | 'closed' | 'failed' } }
  type NetErrorCode = 'broker_unreachable' | 'room_not_found' | 'room_full' | 'ice_failed' | 'timeout' | 'host_left' | 'version_mismatch';
  interface Session {
    readonly role: 'solo' | 'host' | 'client';
    readonly localId: PlayerId;
    lobby(): LobbyState;
    on<K extends keyof SessionEvents>(type: K, fn: (p: SessionEvents[K]) => void): () => void;
    sendIntent(i: Intent): void;
    sendAction(a: Action): void;
    setProfile(p: Profile): void;
    setReady(ready: boolean): void;
    hostSetup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void;
    hostStart(): void;                         // host/solo: builds Sim from a fresh seed, broadcasts roundStart + full
    hostReturnToLobby(): void;
    joinLink(): string | null;                 // host: location URL with #join=CODE
    serverTime(): number;                      // estimated host sim time now (seconds), for interpolation
    debugSim(): Sim | null;                    // host/solo only
    close(): void;
  }
  createSoloSession(profile: Profile): Session
  createHostSession(profile: Profile, opts?: { transport?: 'peer' | 'local'; turn?: RTCIceServer[] }): Promise<Session>
  joinSession(code: string, profile: Profile, opts?: { transport?: 'peer' | 'local'; turn?: RTCIceServer[] }): Promise<Session>
  ```
- `net/interp.ts`: `class SnapshotInterpolator { push(s: Snapshot, recvMs: number); sample(nowMs: number): { players: Map<PlayerId, PlayerSnap>; monsters: Map<EntityId, MonsterSnap>; latest: Snapshot | null } }`
- `net/roomcode.ts`: `makeRoomCode(): { display: string; id: string }`, `normalizeRoomCode(input: string): string | null`, `displayRoomCode(id)`.

## render
- `render/renderer.ts`: `createRenderContext(container: HTMLElement, quality: QualityPreset): RenderContext`
  `{ renderer; setQuality(q); resize(); canvas }`; `detectQuality(renderer): Promise<QualityId>`.
- `render/post.ts`: `class PostChain { constructor(rc, scene, camera); setQuality(q); setCamcorder(s: { on: boolean; battery: number; nightVision: boolean }); setProximity(f01: number); setHunterVision(on: boolean); setDowned(on: boolean); flash(kind: 'catch' | 'scare' | 'static', seconds: number); setBrightness(gamma: number); render(dt: number) }`
- `render/lights.ts`: `class LightPool { constructor(scene, quality); readonly local: Flashlight; remote(i: 0..2): Flashlight; ir: THREE.SpotLight; setFixtures(f: FixtureInfo[]); update(dt, viewerPos: THREE.Vector3) }`
- `render/flashlight.ts`: `class Flashlight { light: THREE.SpotLight; setOn(on); setFlicker(f01); attachTo(obj: Object3D, offset) }` (cookie texture generated in code).
- `render/atmosphere.ts`: `class Atmosphere { constructor(scene, quality); update(dt, camera, flashlightOn) }` (fog, dust, shafts).
- `render/materials.ts`: `applyAO(mat, strength)` (AO on uv1 also darkens direct light), `getMaterial(id, quality): MeshStandardMaterial` (from materials.json; fallback colour if textures missing).
- `render/layers.ts`: `LAYER = { WORLD: 0, CAM_ONLY: 1, EYE_ONLY: 2, HUNTER_ONLY: 3, VIEWMODEL: 4 }`, `setCameraMode(camera, mode: 'eye' | 'camcorder' | 'hunter')`.

## audio
- `audio/audio.ts`:
  ```ts
  class AudioEngine {
    constructor(); init(camera: THREE.Camera): void; resume(): Promise<void>;   // after a user gesture
    load(onProgress?): Promise<void>;                                          // audio.json bank
    play(id: string, o?: { pos?: Vec3; volume?: number; rate?: number; loop?: boolean; bus?: 'sfx' | 'ui' | 'amb' | 'music' }): SoundHandle;
    setOcclusion(fn: (from: Vec3, to: Vec3) => number): void;                 // number of occluders → lowpass + gain
    setBus(bus: 'master' | 'sfx' | 'ui' | 'amb' | 'music', v01: number): void;
    duck(amount01: number, seconds: number): void;                             // catch moment: cut sound
    update(dt: number, listener: { pos: Vec3; yaw: number }): void;
  }
  interface SoundHandle { stop(fadeS?: number): void; setPos(p: Vec3): void; setVolume(v: number): void; readonly playing: boolean }
  ```
- `audio/ambience.ts`: `class Ambience { constructor(engine); start(floor: FloorId); setTension(t01); setZone(zone: string); setPhase(p: RoundPhase); stop() }`
  (rain, sea, wind, building creaks, drones that follow tension, fluorescent buzz near working fixtures).
- Sound ids used by other modules are listed in `src/config/audio.json` (e.g. `step_carpet`, `step_tile`, `door_open`,
  `door_close`, `door_slam`, `door_locked`, `slap`, `pickup`, `fuse_insert`, `panel_on`, `exit_open`, `bell`,
  `elevator_ding`, `elevator_move`, `knock`, `clerk_step`, `clerk_hum`, `clerk_spot`, `catch_sting`, `breath_hold`,
  `breath_release`, `heartbeat`, `cam_on`, `cam_off`, `flash_click`, `ping`, `ui_click`, `ui_hover`, `static_burst`).

## ui
- `ui/ui.ts`: `class UI` (DOM overlay, Greek, uses `t()`), every method takes plain data and handlers:
  `mainMenu(h)`, `joinDialog(code, h)`, `lobby(model, h)`, `settings(model, h)`, `brightness(gamma, h)`,
  `loading(f01, labelKey)`, `hud(model: HudModel)` (cheap, called every frame), `camHud(model | null)`,
  `prompt(text | null)`, `pingWheel(model | null)`, `scoreboard(model | null)`, `toast(text, kind)`,
  `pause(h | null)`, `debrief(model, h): HTMLElement` (returns the element where the reel canvas goes),
  `unlocks(model, h)`, `archive(model, h)`, `credits(h)`, `error(key, h)`, `clear()`.
  Models are exported TypeScript interfaces in `ui/models.ts`.
- `persist/store.ts` (owner: ui): `loadSettings()/saveSettings()`, `loadProfile()/saveProfile()`, `loadProgress()/
  saveProgress()` (points, unlocks, notes), `aiMemoryHost(): SimHost` (localStorage-backed AI memory).

## client avatars (owner: characters)
- `client/avatar/humanoid.ts`: `class HumanoidView { static load(): Promise<void>; constructor(outfit: string); root: Object3D; setState(s: { gait: Gait; stance: Stance; life: PlayerLife; speed: number; yaw: number; pitch: number; flashlight: boolean; camcorder: boolean; hidden: boolean }); update(dt: number); handAnchor(side: 'L' | 'R'): Object3D; lowestPointY(): number; dispose() }`
- `client/avatar/clerk.ts`: `class MonsterView { static load(kind: MonsterKind): Promise<void>; constructor(kind: MonsterKind); root; setState(s: MonsterSnap, dt: number); update(dt: number, viewer: THREE.Vector3); lowestPointY(): number; dispose() }`
  (uncanny motion is presentation of `pose`/`headYaw`; camcorder-only wrong face on `LAYER.CAM_ONLY`, normal face on `LAYER.EYE_ONLY`).

## client glue (owner: client)
- `src/main.ts` boots: settings → brightness (first launch) → main menu → session → lobby → `GameClient` round → debrief.
- `client/game.ts`: `class GameClient { constructor(session, ui, audio, settings); startRound(start: RoundStart): Promise<void>; frame(dt); dispose() }`.
