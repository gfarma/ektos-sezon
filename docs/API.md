# Module APIs (integration contract)

What every module exports today (wave 3), checked against the code. The CODE is the truth: where this file and the
code disagree, fix this file. Renaming or changing a signature listed here is an architecture change. Shared types:
`src/sim/types.ts`, `src/level/layout.ts`, `src/level/api.ts`, `src/core/config.ts`. Owners: `docs/OWNERS.md`.
Only the public surface other modules use is listed; tests, sandboxes and debug tools use more (read the file).

Conventions used everywhere:
- Units: metres, seconds, radians (config `*Deg` fields are degrees). +Y up; floor at y = 0.
- Yaw: a CAMERA yaw (`Intent.yaw`, `PlayerSnap.yaw`, `MonsterSnap.yaw`, `layout.spawn.yaw`, `HideSpotDef.yaw`) is 0 when
  looking toward −Z, forward = (−sin yaw, 0, −cos yaw). An OBJECT yaw (props, doors, panel, exit) faces (sin, cos);
  `catalog.cameraYaw(objectYaw)` converts. `PropDef.pos` is the GLB node origin.
- Entity ids are prefixed (`door:` `item:` `hide:` `light:` `prop:` `anom:` `sign:` `panel:` `exit:` `note:` `spawn:`).

## core (architect)
- `core/rng.ts`: `class Rng(seed: number | string)` `.next() .nextU32() .float(min, max) .int(min, max) .chance(p)
  .pick(arr) .weighted(items, weight) .shuffle(arr) .fork(label)`; `hashString(s)`; `freshSeed()` (host only, never in
  sim/level).
- `core/strings.ts`: `t(key, params?)`, `hasString(key)`, `missingStrings()`. Table = every `src/config/strings/*.el.json`.
- `core/events.ts`: `Emitter<E>` `.on(type, fn): () => void` `.off(type, fn) .emit(type, payload) .clear()`.
- `core/config.ts`: `TUNING, KIT, PROPS, MONSTERS, QUALITY, CONTROLS`, `propConfig(kind)`, types `Tuning, Kit,
  PropsConfig, PropKind, PropDefConfig, QualityId ('low'|'medium'|'high'), QualityPreset`.
- `core/assets.ts` (owner: level): `initAssets(renderer)` (once, idempotent), `sharedKTX2(): KTX2Loader | null`,
  `loadGLB(url): Promise<GLTF>` (cached, shared: clone what you mutate), `loadTexture(url, srgb)`, `assetUrl(path)`
  (prefixes `import.meta.env.BASE_URL`), `clearAssetCache()`. Decoders: KTX2 (transcoder in `public/libs/basis/`) and
  Meshopt. A Draco loader points at `libs/draco/`, which is not shipped: no GLB uses Draco. kit/props/items.glb need
  `KHR_texture_basisu`; held.glb and characters.glb do not.

## level
- `level/generator.ts`
  - `generateLevel(floor: FloorId, seed: number, opts?: GenOptions): LevelLayout` — deterministic and pure; re-rolls
    internally (`params.generatorAttempts`) until its own fairness self-check passes; the layout keeps the seed.
  - `interface GenOptions { monster?: MonsterKind; skeleton?: SkeletonKind; maxAttempts?: number }`. `monster`: props
    of rules marked `unlessMonster: <monster>` (the boutique / storage mannequins in a Mannequins round) are left out;
    host and every client must pass the same `start.monster` (the game passes only this). `skeleton` forces the corridor
    skeleton (tests, the map sandbox; otherwise the seed picks one by `params.skeletons.weights`). `maxAttempts`
    overrides `params.generatorAttempts` (0 = straight to the fallback).
  - When every attempt misses its self-check, the result is the floor's fallback plan (`params.fallback { seed,
    skeleton }`) under the requested seed: still a pure function of (floor, seed). `fallbackLevel(floor): { layout;
    skeleton; selfCheck: string[] }` builds that plan.
  - `withoutDressing(L, monster): LevelLayout` (pure), `lastGenStats { skipped, relaxed, reasons, attemptFailures,
    skeleton, fallback, attempts }` (debug, the last call), `hingeEndOf(d): 1 | -1`, `MinHeap`.
  - Layout extras: `shotTargets` kinds include `'monster_spawn'` (ids `spawn:1..N`, farthest-point spread, ≥
    `params.monsterSpawns.minFromSpawnM` raster walk from the players) and `'dressing:<monster>'` (props dropped by
    `GenOptions.monster`). Note items carry a `noteId` from `notes.el.json`; the finale's `room_key` is always in
    `room:214`.
- `level/collision.ts`: `class CollisionWorld implements ICollisionWorld`, `static fromLayout(layout)`. Extras:
  `archBoxes, propBoxes, barrierBoxes` (pool basins: stop capsules, not rays), `staticBoxes()`, `closedDoors()`,
  `isDoorOpen(id)`, test switches `stepFraction`, `floorAndCeiling` (rays stop at y = 0 and y = `WALL_H`).
- `level/navgrid.ts`: `class NavGrid implements INavGrid`, `static fromLayout(layout, collision?)`. Beyond `api.ts`:
  `randomPoint(rng, filter?, opts?: { includeLocked?: boolean })` (default: only cells reachable from the spawn with
  the current locks), `findPath(from, to, opts?: { allowLocked?; maxExpand? })` keeps every smoothed inner segment
  `clearM` (= `floors.json nav.pathClearM`, 0.34) from static solids — exact segment-to-box test, no sampling;
  `readonly clearM`, `clearanceSmoothing` (tests), `passable(i, allowLocked?)`, `distanceField(sources, opts?)`,
  `reachable(p, allowLocked?)`, `raster`, `lastExpanded`.
- `level/catalog.ts` (pure helpers shared by generator, collision, view, rules): kit constants `CELL WALL_H WALL_T
  DOOR_W DOOR_H DOUBLE_W DOOR_T ARCH_W ARCH_H ELEVATOR_W POOL_DEPTH POOL_WATER_Y NAV FLOORS`; `resolveFloor(id)`;
  geometry (`edgeFrame`, `halfWallBoxes`, `propBoxes`, `hideSpotWorld`, `interactWorld`, `portraitFaceWorld`,
  `lightAnchorWorld`, `layoutRaster`, `Raster` ...); yaw helpers `sideYaw`, `yawDir`, `cameraYaw`, `wrap`.
  Deterministic math for layout code (bit-identical in Node and every browser): `dSinCos(x): [sin, cos]`, `dsin`,
  `dcos`, `datan`, `datan2`, `dlog`, `dhypot`. `FloorParams.signKeys?`, `FloorParams.hideView { clearM, halfDeg,
  degStep, stepM }`, `FloorParams.skeletons?: SkeletonSpec { weights, wing, junction }`, `FloorParams.fallback?`,
  `type SkeletonKind = 'ring' | 'L' | 'T'`, `FLOORS.nav { res, inflate, bandMin, bandMax, basinBarrierTop, pathClearM }`.
- `level/view.ts` (the only three.js file in level):
  ```ts
  buildLevelView(layout, ctx: { renderer: WebGLRenderer; quality: QualityPreset; onProgress?(f: number): void; ambient?: boolean }): Promise<LevelView>
  interface LevelView {
    root: THREE.Group;                                  // add to the Scene (the view reads scene.fog for its cull distance)
    update(dt: number, time: number, camera: THREE.Camera): void;   // every frame BEFORE rendering: doors, scares, fixture glow, cull, water clock
    setDoor(msg: DoorStateMsg): void; setLight(msg: LightStateMsg): void; setItem(msg: ItemStateMsg): void;
    setHideOccupied(id: EntityId, occupied: boolean): void;
    fixtures(): FixtureInfo[];                          // for render/lights.ts LightPool
    interactables(): Interactable[];                    // for client/player/interact.ts
    playScare(kind: string, id?: EntityId, params?: Record<string, number | string>): void;
    ambient(): { color: number; intensity: number };    // the level's fill light; the VIEW CREATES NO LIGHT: pass it to LightPool.setAmbient
    compile(renderer: THREE.WebGLRenderer, camera: THREE.Camera, scene?: THREE.Object3D): void;
    stats(): ViewStats; debugSigns(): Array<SignFit & { id; text }>; debugDoorLeaf(id): number[] | null;
    debugScares(): { eyes: string[]; beds: string[] };
    debugMinY(): { minY: number; mesh: string; checked: number; basin: number };
    debugHideView(id, opts?: { yawDeg?; pitchDeg?; maxM?; n? }): { open: number; rays: number; prop: string; fallback: boolean } | null;
    dispose(): void;
  }
  interface FixtureInfo { id: EntityId; pos: Vec3; color: number; intensity: number; range: number; mode: LightMode; kind: string }
  interface Interactable { id: EntityId; kind: 'door' | 'item' | 'hide' | 'panel' | 'exit' | 'note' | 'elevator' | 'bell' | 'drawer'; pos: Vec3; radius: number; object: THREE.Object3D }
  ```
  - `compile(renderer, camera, scene)`: compiles every material of `scene` with all layers into a 1×1 linear render
    target (the variant the post chain draws with), plus one offscreen frame with nothing culled and every shadow map
    refreshed. Call once after the round scene and its lights are assembled; it runs by itself at the first
    `update()` otherwise.
  - `playScare` ids: `'portrait_eyes'` (id = portrait prop or anomaly id; none = every anomaly portrait;
    `params.seconds`), `'made_bed'` (bed prop or anomaly id), `'elevator' | 'elevator_move'`, `'bell' | 'bell_ring'`.
    An unknown kind or id does nothing.
  - Pool water is `render/water.ts` (`WaterSurface`); `update()` drives `setWaterTime(t)` with its `time`.

## sim
- `sim/sim.ts`: `class Sim extends SimCore { constructor(opts: SimOptions & { flags?: SimFlags }) }` — builds the real
  level with `buildLevel(start): SimLevel` (`generateLevel` → `CollisionWorld` → `NavGrid`) unless `opts.level` is
  given. `buildLevel(start: Pick<RoundStart, 'floor' | 'seed'> & Partial<Pick<RoundStart, 'monster'>>)` passes the
  monster on (`GenOptions.monster`). Re-exports the types below.
- `sim/simcore.ts`:
  ```ts
  interface SimOptions { start: RoundStart; host: SimHost; level?: SimLevel; flags?: SimFlags }
  interface SimFlags { monsterDisabled?; directorDisabled?; monsterSpawn?: Vec3; monsterYaw?: number; monsterNoBias?; monsterCount?: number; noCatch? }   // tests only
  type EventTarget = 'all' | 'hunter' | PlayerId;  interface OutEvent { to: EventTarget; ev: GameEvent }
  class SimCore {
    readonly layout; readonly collision: ICollisionWorld; readonly nav: INavGrid; readonly start: RoundStart;
    tick; time; phase: RoundPhase; ended: boolean; result: RoundResult | null;
    step(dt: number): void;                          // fixed 1/TUNING.sim.hz
    applyIntent(pid: PlayerId, intent: Intent): void; applyAction(pid: PlayerId, action: Action): void;
    snapshot(): Snapshot; fullState(): FullState;
    drainEvents(): OutEvent[];                       // the first queued event is { e:'phase', phase:'arrival' }
    playerLeft(pid: PlayerId): void;
    debug(): SimDebug;
    readonly test: SimTestApi;                       // tests / e2e: down(pid), spectator(pid), end(), move(pid, pos) — queued, applied at the next step() through the real rule paths
    points: Record<PlayerId, PointsBreakdown>;       // set at round end; gearUsed: Record<PlayerId, { used; ignored }>
    survivorList(): readonly PlayerState[];          // cached, roster order: do not mutate
    readonly reel: ReelRecorder;
  }
  ```
  `SimDebug { tick; time; phase; timeLeft; tension; director; monsters; noises; players: Array<…>; objective; clips;
  lights; hunt: { hunter, body, abilities, cooldowns, budget, lunging } | null; finale: { relentless, done }; reel: {
  frames, capacity } }`. `RoundStart.durationSeconds` includes the arrival.
- Rules the clients must know:
  - Host validation: speed clamp, inside-wall check, frozen when downed/hidden/observed, and the WAY of every move: a
    move crossing a closed door leaf, or a wall/solid prop with no walking route ≤ `sweepPathFactor` × d +
    `sweepPathSlackM` (`objectives.json rules`), is refused with `correct`.
  - `use`, `hit` and hide entry need line of sight from the eye (`rules.interactLosSlackM` slack at the target).
  - Shot timing: progress starts at `play`; bell/elevator triggers after `director.json shotTriggers.firstAfterS`.
  - Downed survivors may film (batteries drain); hidden survivors' footage counts.
- Scare events `{ e:'scare', kind, id?, pos?, params? }` sent by the Sim (presentation only): the director's kinds
  (`director.json scares`), plus:
  - `'bell_ring'`: `params.seconds` (director / hunter `bell`); `params.phantom = 1` and no `id` when the floor has no
    reception bell (it rings at `pos`); `params { by, finale: 1 }` when the finale's checkout rings it.
  - `'wet_print'`: `id` = the monster, `pos` on the floor, `params { yaw, side }` (side −1 left, +1 right).
  - `'hide_check'`: `id` = hide spot, `params.by` = the monster.
- Hunt mode (`sim/hunt.ts`, numbers in `src/config/hunt.json`): the hunter's Intent drives its body (speeds ×
  `monsters.json <kind>.hunt.speedMult`, brain bypassed). `Action { a:'ability', id, aim? }`; allowed ids =
  `monsters.json <kind>.hunt.abilities` + `hunt.json alwaysAllowed` (`grab`) + `extraAbilities.<kind>`.
  `ABILITIES: Record<id, fn>` — `grab` (catch within `tuning.catch.rangeM` with LOS, lag-compensated over
  `abilities.grab.rewindS`; `use` on an occupied hide spot also catches and spends the grab cooldown), `cut_lights`,
  `slam_door`, `lunge`, `bell` (Clerk), `swap` and `reposition` (Mannequins), `drip` (Lady), `fake_ping` (Guest).
  A refused or fruitless ability costs nothing and sends nothing; a used one emits `{ e:'ability', by, id, pos?,
  cooldown }` to `hunt.json abilities.<id>.announce` ('all' or 'hunter' for deceptive ones). Aim points are on the
  floor (y 0), clamped to `aimMaxM`. The hunter's last grab orders events caught → downed → ability → phase →
  roundEnd; nothing follows roundEnd.
- Statue rule (Mannequins, `sim/ai/observe.ts`): a body is observed — pose `'frozen'`, no move, no turn, no catch —
  when any alive, downed or hidden survivor could have it on screen (widest client view: `director.json statue`
  `observerVFovDeg` at `observerAspect`, +`observerMarginDeg`, tested over the yaws swept in the next `turnLeadS`) with
  LOS to one of its `pointsFrac` points, or when it is inside a lit flashlight beam. A raised camcorder does not
  observe. Exports `observeRules(rangeM, over?)`, `bodyPoints(pos, height)`, `watching(s)`, `observedHow(...)`,
  `observers(...)`, `isObserved(...)`, `inAnySight(...)`.
- Other exports: `sim/clips.ts` `ClipRecorder`, `clipPoints(c): number`, `topClips(all, n?)`; `sim/objective.ts`
  `chooseObjective(ctx: FinderCtx, rng)`, `findShotTargets(kind, ctx)`, `filmPoint(ctx, target, range)`,
  `objectiveText(s, monster): { exit: {key, params}, shot: {key, params, none?} }` (a finale exit reads as done when
  `inserted >= required`; a shotless round gets `shot.key = NO_SHOT_TEXT_KEY` and `none: true`), `hasShot(s)` /
  `floorHasShot(floor)` (false for a floor whose pool lists no shot kind: the finale, DECISIONS 16; its
  `ObjectiveState.shot.params` carries `NO_SHOT_PARAM`; read it through `hasShot`, never the kind), `EXIT_CFG`, `SHOT_CFG`,
  `FLOOR_POOLS`; `sim/camview.ts` `camView(pose: CamPose, ...)`, `camViewAny`, `losSlack` (`CamPose { eye, yaw,
  pitch, own? }`: a hidden player films from the hide eye, the ray ignoring only the furniture's own boxes);
  `sim/reel.ts` `ReelRecorder`, `playerFrame`, `monsterFrame`; `sim/params.ts` config views (`HUNT`, `STATUE`,
  `MIMIC`, `REEL`, `SCORING`, `CAMCORDER`, `abilityConfig(id)`, `huntAbilities(kind)`, `gearMultipliers(gearIds)`,
  `simGearEffects()`, `monsterConfig(kind)`, `scareKinds()`); `sim/ai/brains.ts` `BRAINS`, `createBrain`,
  `spawnBodies`, `levelSpawnPoints(layout, nav): Vec3[]` (the level's `monster_spawn` points, farthest first, snapped to
  the walkable grid).

## net
- `net/session.ts`:
  ```ts
  interface Profile { name: string; outfit: string; gear: string[] }
  type SessionEvents = {
    lobby: LobbyState; event: GameEvent; snapshot: Snapshot;
    error: { code: NetErrorCode; detail?: string };
    notice: { code: NetNoticeCode; detail?: string };                 // non-fatal; nothing closes
    closed: { reason: 'host_left' | 'kicked' | 'closed' | 'failed'; code?: NetErrorCode };
  };
  type NetErrorCode = 'broker_unreachable' | 'room_not_found' | 'room_full' | 'ice_failed' | 'timeout' | 'host_left' | 'version_mismatch' | 'sim_failed' | 'reel_lost' | 'hunt_needs_players';
  type NetNoticeCode = 'broker_lost' | 'broker_back';                  // host only: the PeerJS broker dropped / came back
  interface HostStartOptions { seed?: number; floor?: FloorId }
  interface Session {
    readonly role: 'solo' | 'host' | 'client';
    readonly localId: PlayerId;
    lobby(): LobbyState;                       // host/solo: current synchronously after setReady/setProfile/hostSetup
    on<K extends keyof SessionEvents>(type: K, fn: (p: SessionEvents[K]) => void): () => void;   // a throwing handler is logged + counted, the rest still run
    sendIntent(i: Intent): void;
    sendAction(a: Action): void;
    setProfile(p: Profile): void;
    setReady(ready: boolean): void;
    hostSetup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void;
    hostStart(opts?: HostStartOptions): void;  // builds the Sim (seed: opts.seed coerced to uint32, else fresh; floor: opts.floor, which also becomes the lobby floor); sends roundStart + full; a hunt round below hunt.json minPlayers is refused (error 'hunt_needs_players')
    hostReturnToLobby(): void;                 // every player gets { e:'phase', phase:'lobby' } then a lobby with ready=false
    joinLink(): string | null;                 // host: page URL + '#join=CODE' ('local' transport keeps '?net=local...')
    serverTime(): number;                      // host sim time now (s); clients: ping/pong clock sync
    debugSim(): Sim | null;                    // host/solo: whatever simFactory built
    setPaused(on: boolean): boolean;           // solo, or a host with NO remote player connected; returns paused-after-call
    paused(): boolean;
    inRound(): boolean;                        // host has a round (or its debrief) running
    netStats(): NetStats;
    close(): void;                             // a leaving host sends a farewell first
  }
  createSoloSession(profile: Profile, opts?: Pick<SessionOptions, 'simHost' | 'simFactory' | 'ticker'>): Session
  createHostSession(profile: Profile, opts?: SessionOptions): Promise<Session>
  joinSession(code: string, profile: Profile, opts?: SessionOptions): Promise<Session>
  interface SessionOptions { transport?: 'peer' | 'local' | Transport; turn?: RTCIceServer[]; broker?: { host; port; path?; secure? }; simHost?: SimHost; simFactory?: SimFactory; conditions?: LinkConditions; ticker?: 'worker' | 'interval'; signal?: AbortSignal; roomCode?: string }
  memoryAIHost(): SimHost;  exports NetError, RoomTakenError, SimLike, SimFactory, NetStats, HostStats
  ```
  - Errors: `createHostSession` / `joinSession` reject `NetError` (`e.code`), `signal.reason` when aborted (name
    `AbortError`: the user backed out), `RangeError` for a `roomCode` that is not a room code, `RoomTakenError` for a
    taken `roomCode`. `sim_failed`: the host's Sim threw, the round was aborted to the lobby (host session only).
    `reel_lost` (only as `closed.code`): the host left after this client saw the round end but before its `roundEnd`
    arrived. `hunt_needs_players` (host only, an `error` event, nothing closes): `hostStart` refused a Hunt round with
    fewer connected players than `hunt.json minPlayers` (DECISIONS 14). `closed.code` is absent for `'closed'`,
    `'ice_failed'` for `'failed'`, the host's reject code for `'kicked'`.
  - `LobbyState.inRound` and `players[i].inRound` (types.ts): a late joiner waits in the lobby for the next round.
  - `NetStats { role, transport, roomId, rttMs, clockSamples, snapshotsReceived, snapshotSerialFirst,
    snapshotSerialLast, snapshotLoss, staleSnapshots, eventsReceived, malformed, handlerErrors, joinMs, stalls,
    stallMsMax, hostLoading, clockJumps, unordered, link, host }` (`stalls` / `stallMsMax`: this page's own long
    tasks; `hostLoading`: client, the host said it is still loading the round; `clockJumps`: client, clock-sync restarts
    because the host clock jumped by ≥ `net.json clockJumpMs`);
    `HostStats { ticker, steps, droppedSteps, maxCatchUp, snapshotsSent, snapBytesLast, snapBytesMax, eventsSent,
    eventsBetweenSteps, simErrors, inputErrors, paused, evCharsMax, oversizeEv, stalls, stallMsMax, huntRefused,
    players, simTime, malformed }`.
  - The host drains the Sim's events after every step, intent, action and tick (also ticks that step nothing), so
    an action that ends the round between steps still delivers caught / downed / roundEnd. A peer is dropped after
    `tuning.net.pingTimeoutS` of silence, not counting this page's own stalls (`net.json stallCreditS`) or a peer
    that is loading its round (`loadSilenceS`).
  - Highlight reel: travels packed inside the `roundEnd` event (`RoundResult.reel`). `RoundResult.reelStartAt`
    (types.ts) = host clock at the round end + `tuning.round.endScreenDelayS` + `net.json reelStartMarginS` (solo: no
    margin); every client starts the reel when `serverTime()` reaches it, at once when it is absent (DECISIONS 15).
    After the round ends the host clock keeps running in wall time so that moment is reached everywhere.
- `net/protocol.ts`: `NET` (net.json), `PROTOCOL_VERSION = '<package version>+<wire-shape hash>'` (builds that would
  misread each other refuse with `version_mismatch`), `WIRE_SHAPE`, `REEL_REV`, `REEL_OPT`, `maxRelChars()`,
  `NET_ERROR_CODES`, `NET_NOTICE_CODES`, `NetError(code, detail?)`, enum tables (`PHASES ... FLOORS, ACTION_KINDS`),
  `sanitizeProfile(p)`. Bump `net.json wireRev` when `codec.ts` changes a positional layout.
- `net/codec.ts`: `encodeClient/decodeClient`, `encodeHost/decodeHost`, `sanitizeAction`, `wireBytes`,
  `packReel(r): unknown[]`, `unpackReel(v): ReelData | null` (mm / mrad / ms per `net.json reelQuant`).
- `net/interp.ts`: `class SnapshotInterpolator { constructor(opts?: { delayMs?; extrapolateMs?; clock? }); push(s, recvMs);
  sample(nowMs, out?: InterpSample): InterpSample; serverMs(nowMs); reset(); stats }`; `createInterpSample()`;
  `InterpSample { players: Map; monsters: Map; latest; renderTime; mode }`; `angleDelta`, `wrapAngle`, `lerpAngle`.
- `net/roomcode.ts`: `makeRoomCode(rng?): { id; display }`, `normalizeRoomCode(input): string | null`,
  `displayRoomCode(id)`, `roomLink(id, loc?, query?)`, `roomFromHash(hash?)`.
- `net/transport.ts`: `Link` (`send, attach, close, stats, describe?, iceRtt?, pendingRel?`), `Transport` (`listen,
  connect, close, farewell?(): number`), `LoopbackTransport`, `LocalTransport` (BroadcastChannel, `?net=local`),
  `createLinkPair`, `conditionsFromUrl` (`?netLatency&netJitter&netLoss`). `net/peer.ts`: `PeerTransport`, `PeerLink`,
  `FAREWELL_CONN_ID`, `isFarewell`. `net/ticker.ts`: `startTicker(periodMs, fn, prefer?)`, `RateDivider`.
  `net/testing.ts`: `FakeSim`, `fakeSimFactory`, `makeTestReel`.

## render
- `render/renderer.ts`: `createRenderContext(container, quality): RenderContext { renderer; canvas; quality; width;
  height; setQuality(q); resize(); onChange(fn): () => void; dispose() }`; `detectQuality(renderer): Promise<QualityId>`,
  `detectQualityDetailed(renderer, opts?)`, `rendererName`, `qualityIdOf`, `shadowTypeFromConfig`.
- `render/post.ts`: `class PostChain`
  - `constructor(rc, scene, camera: PerspectiveCamera)`; `readonly composer`
  - `setQuality(q)`, `setCamcorder(s: { on; battery; nightVision })`, `setProximity(f01)`, `setHunterVision(on)`,
    `setDowned(on)`, `flash(kind: 'catch' | 'scare' | 'static', seconds, elapsedS = 0)`, `setBrightness(gamma)`,
    `render(dt)`, `prewarm(): number`, `setTime(t)`, `settle()`, `get cameraMode`, `setAOOverride(on | null)`,
    `setToneMapping('agx' | 'aces')`, `dispose()`.
  - Reel playback: `setPlayback(on)` (tape look; turning it on cues tracking lines), `get isPlayback`,
    `playbackCue(seconds?, elapsedS?)` (at each clip start), `setView(scene, camera)` (render another scene/camera on
    the same chain: compiles nothing, keeps SSAO on the new camera; prewarm once after the first switch; go back by
    passing the round's scene and camera to `setView` again, then `setPlayback(false)`).
  - During a round PostChain OWNS the camera layers: use `setCamcorder` / `setHunterVision`, never `setCameraMode`
    on the round camera (it is undone with one warning). `prewarm()` after everything that will ever be drawn
    (level, avatars, monsters, viewmodel, rings, decals) and every light is in the scene.
  - Brightness: g in [0.5, 2.2], 1 = neutral, out = in^(1/g) on sRGB-encoded values (the same curve as
    `ui/screens/menus.ts calibratedLevel`).
- `render/layers.ts`: `LAYER = { WORLD: 0, CAM_ONLY: 1, EYE_ONLY: 2, HUNTER_ONLY: 3, VIEWMODEL: 4 }`, `CameraMode`,
  `MODE_LAYERS`, `setCameraMode(camera, mode)` (cameras outside a round), `cameraModeMask`, `cameraModeOf`,
  `setLayer(obj, layer, recursive = true): number` (lights stay on WORLD; returns lights skipped).
- `render/lights.ts`: `class LightPool`
  - `constructor(scene, quality)`; `readonly local: Flashlight`, `readonly ir: SpotLight`, `readonly ambient:
    HemisphereLight` (intensity 0 until `setAmbient`); `remote(i: 0 | 1 | 2): Flashlight`.
  - `setAmbient(sky, intensity, ground?)` (from `LevelView.ambient()`), `setFixtures(list: FixtureLike[])`,
    `setFixtureMode(id, mode)`, `setVisibility(visible: VisibilityFn | null, roomOf: RoomFn | null = null)`,
    `setOcclusion(test: Pick<ICollisionWorld, 'lineOfSight'> | null)`, `attachToCamera(camera)`, `setIR(on)` (a
    request: the IR light shines only in frames rendered in camcorder/hunter mode), `setQuality(q)`,
    `update(dt, viewerPos: Vector3, time?)`, `assignment(): PoolSlotInfo[]`, `lights(): Light[]` (a copy of the fixed
    set `[local, remote0..2, ir, ambient, ...slots]`), `get lastPicks` (ONE object updated in place: copy it to keep
    it), `get lastLosTests`, `dispose()`.
  - `FixtureLike { id; pos; color; intensity; range; mode; kind?; room? }`; `layoutRoomOf(layout): RoomFn`;
    `withLayoutRooms(list, layout)` (fills `room` from `layout.lights`).
  - Eligibility (pool point lights cast no shadow): a fixture is eligible if it is in the viewer's room and within its
    range, or the viewer can see it (`setVisibility`); each fixture is held by at most one slot; minor kinds
    (`render.json lights.minorKinds`, e.g. exit signs) only take slots left free.
- `render/flashlight.ts`: `class Flashlight { light; cone; constructor(opts: FlashlightOptions); addTo(scene); setOn(on);
  get isOn; setFlicker(f01); setBattery(b01); get level; setGear(g: Partial<FlashlightGear>); get gear;
  attachTo(obj, offset, aim = {x:0,y:0,z:-1}); detach(); setShadow(cast, mapSize); update(dt, time); dispose() }`;
  `FlashlightGear { intensityMult; rangeMult }` (brightness of light + cone; reach: cut-off distance, shadow far plane,
  cone length; each clamped to `render.json flashlight.gearRange`, missing = 1; values only, no recompile; the cone
  angle never changes, so the drawn beam promises no more than the Sim's); `get gear` is one object updated in place.
  `createFlashlightCookie()`, `flashlightConeDeg(coreDeg)`, `cookieRingRadius()`.
- `render/flicker.ts`: `fixtureFlicker(seed, mode, t)` (the level's emissive and the pool light use the same
  function), `flickerSeed(id)`, `flickerPattern`, `flashlightFlicker`, `hash01`.
- `render/atmosphere.ts`: `class Atmosphere { fog; dust; shafts; constructor(scene, quality); setSpotlights(
  flashlight, ir?); setFixtures(list); setQuality(q); update(dt, camera, flashlightOn, time?); dispose() }`.
- `render/noiseRings.ts` (hunter view): `class NoiseRings { constructor(opts?: NoiseRingsOptions); readonly mesh
  (LAYER.HUNTER_ONLY, depthTest false); capacity; lifeS; add(pos, radius, kind?); update(dt, time?); get now; get live;
  clear(); dispose() }`, `NoiseRingsOptions { capacity? }`. The ring lifetime has one owner, `render.json
  noiseRings.lifeS`, exported as `NOISE_RING_LIFE_S` (the instance's `lifeS` is read-only; no override). Every `add()`
  in one frame reaches the GPU.
- `render/decals.ts`: `class DecalPool { constructor(look: 'wet' | 'grime' (render.json decals.looks), opts?: {
  capacity?; layer? }); readonly mesh: InstancedMesh; capacity; add(kind, pos, forward, normal?, mirror?): number;
  addStep(kind, x, floorY, z, yaw, left): number; update(dt, time?); get now; get live; clear(); dispose() }`;
  `createDecalAtlas()`. Wet prints: `new DecalPool('wet')`; handprints: `new DecalPool('grime', { layer:
  LAYER.CAM_ONLY })`.
- `render/water.ts`: `createWaterNormalMap()`, `createWaterMaterial()`, `updateWater(dt)`, `setWaterTime(t)`,
  `class WaterSurface(rect: WaterRect, y, material?) { mesh; dispose() }`.
- `render/uploads.ts`: `SlotUploads` (internal: partial GPU uploads for NoiseRings/DecalPool from a fixed pool).
- `render/materials.ts` (owner: textures): `initMaterials(renderer, shared?: KTX2Loader)` (pass `sharedKTX2()`),
  `getMaterial(id, quality)` (returned at once with the fallback colour; maps bind when loaded),
  `getMaterialWithAO(id, quality, bakedAO, strength)`, `applyAO(mat, strength, bakedAO?)`,
  `preloadMaterials(ids, quality, onProgress?)`, `updateMaterials(timeS)` (scrolls `scroll` materials; absolute time,
  call every frame), `materialIds()`, `materialDef(id)`, `materialStats()`, `disposeMaterials()`. Every material
  carries the shared shader patch: a clone must copy `onBeforeCompile` and `customProgramCacheKey`. Clone only after
  `preloadMaterials` (earlier clones never receive late-bound maps).

## audio
- `audio/audio.ts`:
  ```ts
  type BusId = 'sfx' | 'ui' | 'amb' | 'music'; type BusName = 'master' | BusId;
  interface PlayOptions { pos?: Vec3; volume?: number; rate?: number; loop?: boolean; bus?: BusId; when?: number; priority?: number }
  interface SoundHandle { stop(fadeS?: number): void; setPos(p: Vec3): void; setVolume(v: number): void; readonly playing: boolean }  // a virtual loop stays playing
  class AudioEngine {
    constructor(opts?: { context?: BaseAudioContext; random?: () => number; baseUrl?: string; panningModel?: PanningModelType });
    get context(); init(camera: THREE.Camera): void; resume(): Promise<void>;        // resume after a user gesture; never throws
    load(onProgress?: (f01: number) => void, only?: string[]): Promise<void>;        // idempotent; yields the main thread every engine.loadSliceMs
    play(id: string, o?: PlayOptions): SoundHandle;                                  // a one-shot > engine.lateDropS late is dropped
    setOcclusion(fn: (from: Vec3, to: Vec3) => number): void; setBus(bus: BusName, v01: number): void;
    duck(amount01: number, seconds: number): void; hush(level01, attackS, holdS, releaseS): void;
    setReverb(ir: AudioBuffer | null, sends?, fadeS?): void; reverbInput(bus); reverbInfo(); busInput(bus); addTicker(fn): () => void;
    listenerPos(out?: Vec3): Vec3; bufferOf(id, k?): AudioBuffer | null; has(id): boolean; shareBuffersFrom(other): void;
    update(dt: number, listener: { pos: Vec3; yaw: number }): void;                  // every frame, also while paused
    stats(): EngineStats; ids(): string[]; dispose(): void;
  }
  ```
- `audio/ambience.ts`: `class Ambience { constructor(engine, opts?: { layers?: AmbLayer[]; seed?: number });
  start(floor); setFloor(floor); stop(); setTension(t01, immediate?); setZone(zone); setPhase(p); setCamcorder(on);
  createBuzz(pos): SoundHandle; hush(seconds); schedule(until); debug() }` (`debug()`: tension, counts, buzzes,
  running, hushed, catchUps, beds, floor, levels, loops, phrases (s until each phrase's next pass), phrasing, reverb).
  `AMB_LAYERS` (beds + drone, hiss, events, heartbeat, loops, phrases, reverb).
  `playEndingMusic(engine): EndingMusic { stop(fadeS?); playing }` — the true ending's music box; independent of any
  Ambience; safe before the bank loads (plays nothing).
- `audio/procedural.ts` (pure): `renderSynth`, `resolveSynthParams(name, table)` (a params block may name another in
  `base`), `SYNTHS`, bed generators. `audio/bank.ts` (pure): `parseBank`, `validateBank`, ...
- Sound ids are the keys of `src/config/audio.json sounds`; the `audio-refs` rule fails on any id another module names
  that the bank lacks.

## ui
- `ui/ui.ts` `class UI` (DOM overlay, Greek through `t()`; models and handlers are the interfaces in `ui/models.ts`):
  - `constructor(parent = document.body)`; `root`; `onSound: ((id) => void) | null`; `capturingInput`; `get screen`;
    `key(action, short?)`; `closeScreen()`; `clear()`; `dispose()`.
  - Screens: `mainMenu(h, model?)`, `profile(model, h)` (opened from the lobby it is the lobby's child),
    `joinDialog(code, h)`, `lobby(model, h)` (patches in place, adopts the latest handlers), `settings(model, h)`,
    `brightness(gamma, h)` (`BrightnessHandlers.cancel?`), `loading(f01, labelKey)`, `pause(h | null, model?)`,
    `debrief(model, h): HTMLElement` (the element the reel canvas goes into), `unlocks(model, h)`, `archive(model, h)`,
    `credits(h, assets?, backLabel?)`, `ending(h: EndingHandlers, opts?: { lines?; timeScale? })` (the ending lines,
    then the credits; `h.done` after both), `error(key, h, params?)`.
  - Debrief reel: `debriefClip(index, progress01 = 0)`, `debriefPlaylist(indices | null)` (the clips the reel really
    plays, e.g. `reelClips(clips, data).map(c => c.index)`), `debriefReelDone()` (non-looping reel ended).
  - Per frame (cheap): `hud(model | null)` (`HudModel.hunter` for Hunt), `camHud(model | null)`, `prompt(text |
    null)`, `pingWheel(model | null)`, `scoreboard(model | null)`. Events: `toast(text, kind?)`,
    `abilityHit(id, at?: { pos?; listener? }): boolean` (a survivor's line only when the ability reached them, per
    `ui.json hunt.hitReach`).
  - Notes: `readNote(id | null, h?): boolean`, `get noteOpen(): string | null`.
- `persist/store.ts` (owner: ui): `loadSettings/saveSettings`, `loadProfile/saveProfile`, `loadProgress/saveProgress`
  (`Progress { v, points, unlocked, notes, unseen, rounds }`), `addRoundResult(points, notes?): RoundAward` (reports
  new notes once), `buyUnlock(kind, id)`, `equipOutfit(id)`, `toggleGear(id)` (reasons include `'unavailable'`),
  `needsProfile()`, `needsCalibration()`, `turnServers(s)`, `aiMemoryHost(): SimHost`, `QUALITY_IDS`,
  `QUALITY_SETTINGS`, `NAME_MAX` (= `net.json profile.maxNameChars`), `setStorage(s)` (tests).
- `persist/unlocks.ts` (pure): `isAvailable(kind, id)` (floors: `floors.json available`; monsters: `monsters.json
  available` if present, else not in `unlocks.json availability.monstersComingSoon`; gear: every effect in
  `availability.effectsApplied`), `gearEffects(ids)`, `effectTargets(effect)`, `outfitDef(id)`, `unlockEntries`,
  `isOwned`, `allNotesFound`.

## client avatars (owner: characters)
- `client/avatar/humanoid.ts`: `class HumanoidView { static load(); constructor(outfit, variant = outfit, opts?: {
  maxLegalSpeed? }); root; body; faces; get outfit; onFootstep: ((side) => void) | null; style; get facingYaw;
  setOutfit(outfit, variant?); setFaceMode('player' | 'impostor'); setState(s: HumanoidState); update(dt);
  handAnchor(side); flashlightMount(): { obj; offset; aim }; eyeWorld(out?); lowestPointY(); dispose() }`.
  The view owns `root.rotation` (the body yaw, which lags the look); the client owns `root.position` (written before
  `update`) and `root.visible`; the view hides its inner model for hidden/spectator/escaped. Construct with
  `(roster.outfit, roster.id)` so two players in one outfit differ.
- `client/avatar/clerk.ts`: `class MonsterView { static load(kind); static setRoster(roster | null); constructor(kind);
  kind; presenter; get root; get body; get faces; get style; setState(s: MonsterSnap, dt /* the real dt: strides come
  from position deltas */); update(dt, viewer: Vector3); lowestPointY(); dispose() }`. `setRoster(start.roster)` at
  round start and with the reel's roster, `null` at round end (the Guest copies the player's skin and hair). Also
  `monsterMaxSpeed(kind)`, `setDisguiseRoster`, `disguiseSeed`. Mannequins: a `'frozen'` snapshot changes nothing
  drawn until the body is unobserved again.
- `client/avatar/fparms.ts`: `loadFpArms()`, `createFpArms(outfit, variant?): FpArms`.

## client glue (owner: client)
- `src/main.ts` `App` boots: settings → brightness (first launch) → main menu → session → lobby → `GameClient` round
  → debrief (true ending: `playEndingMusic` + `ui.ending` first).
- `client/game.ts`:
  ```ts
  interface GameDeps { rc: RenderContext; params: UrlParams; onLeave?(): void; onSettings?(): void }
  class GameClient {
    constructor(session: Session, ui: UI, audio: AudioEngine, settings: Settings, deps: GameDeps);
    readonly camera: THREE.PerspectiveCamera; readonly input: Input;
    get localId(); get active(); get currentRound(); get isHunter(); get isPaused();
    applySettings(s: Settings): void;
    startRound(start: RoundStart): Promise<void>;   // builds level, lights, post, avatars (main drives it)
    frame(dt: number): void;
    endRound(keepQueue?: boolean): void;
    detachStage(keepQueue?: boolean): RoundStage | null;   // hand the built round to the reel
    showPause(): void; dispose(): void;
    // tests / debug: debugHook, noiseHook, fpsValue, viewIsReal, proximityOverride, resumeForTest(), hunterUseTarget(), aim(r, only?), objectiveLines(r), scoreboard(r, objective), nameOf(id), itemLabel(kind), entityPos(id), teleport(x, z, y?), lookDir(), setLook(yaw, pitch), viewLook(), qualityId()
  }
  interface RoundStage { start; layout; collision; scene; view; lights; atmosphere; post; camera; rc; recorder: ReplayRecorder; overlay: HideOverlay; dispose(): void }
  ```
- `client/fx.ts`: `createNoiseRings(scene)`, `createWetPrints(scene)`, `guestFlashMount(m)` (render pools behind
  `NoiseRingsLike` / `DecalsLike`). `client/gear.ts` (pure): `flashGear(gear, remote): FlashGear { intensityMult,
  rangeMult }` (the Sim's `gearMultipliers` read at the flashlight tuning paths; `remote`: another player's lamp).
  `game.ts` and the reel pass it to `Flashlight.setGear` for the local and each remote flashlight (a remote slot with
  no player gets `flashGear([], true)`).
- `replay/reel.ts`: `class ReelPlayer(stage: RoundStage, data: ReelData, clips, host: HTMLElement, cb: ReelCallbacks,
  source?) { canvas; stats; playing; skip(); seek(seconds); update(dt); dispose() }`, `reelClips(clips, data): Array<{ clip; index }>`,
  `reelEye`, `reelEyeY`. `replay/log.ts`: `ReplayRecorder(hz) { pushSnapshot; pushEvent; extract(clips, meta, padS?) }`
  (fallback when `RoundResult.reel` is absent), `windows`, `reelCovers`, `firstStates`, `stateKey`, `fullToEvents`.
  `replay/frames.ts`: `frameFromSnapshot`, `sampleFrames`, `speedAt`, `HideTracker`.
- `client/params.ts`: `parseParams(search, hash): UrlParams` (URL parameters: README).
- `debug/hooks.ts`: `installHooks(app): EsHooks` → `window.__ES` (`ready, screen, state, lobby, joinCode, frameStats,
  level, monster, keys, look, mouse, setLook, teleport, action, sim, debugDown, debugEnd, debugMove, debugCatch,
  debugSpectate, overlay, missingStrings, lastError, result, hunter, reel, fx, proximity, pause`).

## Round setup order (client, every round; as `client/game.ts startRound` does it)
1. `generateLevel(start.floor, start.seed, { monster: start.monster })` → `CollisionWorld.fromLayout(layout)` (the
   Sim's `buildLevel(start)` does the same on the host, plus `NavGrid.fromLayout(layout, collision)`).
2. `await buildLevelView(layout, { renderer, quality, onProgress })`; `scene.add(view.root)`.
3. `lights = new LightPool(scene, q)`; `lights.setFixtures(withLayoutRooms(view.fixtures(), layout))`;
   `lights.setVisibility((a, b) => collision.lineOfSight(a, b), layoutRoomOf(layout))`; `const a = view.ambient();
   lights.setAmbient(a.color, a.intensity)`; `lights.attachToCamera(camera)`; `lights.local.setGear(flashGear(gear,
   false))` (each remote slot: `setGear(flashGear(theirGear, true))`).
4. `new Atmosphere(scene, q)` (`setSpotlights(lights.local.light, lights.ir)`, `setFixtures`), `new PostChain(rc,
   scene, camera)`, avatars, `MonsterView.setRoster(start.roster)`, monsters, noise rings / decal pools — everything
   that will ever be drawn.
5. `view.compile(renderer, camera, scene)` then `post.prewarm()` (programs must not grow after this).
6. Every frame: camera → `updateMaterials(simTime)` → `lights.update(dt, cameraPos, simTime)` →
   `atmosphere.update(dt, camera, lit, simTime)` → post setters → `view.update(dt, simTime, camera)` →
   `post.render(dt)` → read `renderer.info` (it then covers the whole frame). `simTime = session.serverTime()`.
7. Round end: `detachStage()` hands the built stage to the reel; `stage.dispose()` frees it afterwards.
