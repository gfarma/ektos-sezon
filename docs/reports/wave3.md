# Wave 3 reports (integration + polish)

What each workstream built in wave 3 (final report after review fixes; workstreams absent from wave 3 show their wave-2 report). The CODE is the truth.

## textures

### API

src/render/materials.ts. The wave-1 exports keep their signatures: initMaterials(renderer, shared?), getMaterial(id, quality), getMaterialWithAO(id, quality, bakedAO, strength), applyAO(mat, strength, bakedAO?), preloadMaterials(ids, quality, onProgress?), materialIds(), materialDef(id), materialStats(), disposeMaterials().
NEW: export function updateMaterials(timeS: number): void. It sets the offset of every material that has a 'scroll' field: offset = (scroll[m/s] * timeS / tiling) mod 1. The time is absolute (same clock gives the same phase on every client) and only a uniform changes. Call once per frame.
MaterialDef changes:
- maps: { color?: string; normal?: string; orm?: string } | null (any subset of the three)
- new optional scroll?: number[] ([u, v] m/s)
- new optional macro?: number[] ([periodM, albedoAmt, roughAmt, patch?])
Shader patch: EVERY material this module makes now has onBeforeCompile plus customProgramCacheKey. The key is 'es-std-1' for base materials and 'es-direct-ao-1' for AO variants. The patch adds:
- the world-space macro, under define ES_MACRO when quality.textureSize >= materials.json macro.minTextureSize. Per-material amounts are a uniform vec4 esMacro, so there is one program per map family. Without patch: smooth +/- variation of albedo and roughness. With patch (a threshold): darker, smoother patches.
- the existing direct-light AO for AO variants.
Clones must copy onBeforeCompile and customProgramCacheKey; level/view.ts already does this for glass and fuse.

materials.json shape: { _doc, root, lowSuffix, macro: { minTextureSize: 512 }, materials: { id: {...} } }. New per-material fields: scroll, macro. New process ops: crop [u0,v0,u1,v1], duotone {dark, mid?, light, range?, gamma?}, stains.roughness. New source.site 'generated' (id 'ripples', params in process.ripples). The 13 new ids:
- steel_kitchen: ambientCG Metal011
- tile_kitchen: ambientCG Tiles053
- sauna_wood: ambientCG Planks021
- wood_lacquer_black: reuses the wood_dark folder, tint #403c3a, roughness x0.3
- ivory: scalar #e6dcc2, roughness 0.35
- velvet: Poly Haven velour_velvet, deep red
- pool_tile: ambientCG Tiles020, desaturated + grime stains
- pool_water: generated ripples, normal only; scalar #123430, roughness 0.06, transparent 0.86, scroll [0.035, 0.022]
- wet_tile: Poly Haven floor_tiles_08, roughness x0.35
- marble_lux: ambientCG Marble020
- wallpaper_lux: Poly Haven floral_jacquard, duotone to faded damask + stains
- carpet_suite: ambientCG Carpet008, duotone deep green / gold
- concrete_wet: Poly Haven garage_floor, desaturated; damp patches from macro [3, 0.45, 0.6, 0.56]

tools/fetch_textures.mjs exports: loadConfig, lowName, collectFolders, folderHash, builtHash, ktx2Info, unzip, encodeKTX2, renormalize, buildMaps, fetchSource, genRipples. CLI is unchanged. --check now also fails when a folder is STALE (its CREDITS hash differs from the hash of the current materials.json parameters).

tools/rules/materials-files.mjs exports: name, run() (now async), selftest(), check(cfg, props, manifest, io, contractIds = CONTRACT_IDS, expectedHash = () => null), checkSeams(cfg, floorsCfg, cell), CONTRACT_IDS (now including the 13 M5 ids), KIT_SEAM_IDS.

### Notes for the integrator

All 13 M5 ids exist and the materials rule passes (621 checks).

To rebuild textures: TEXTURE_CACHE=C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\textures\cache node tools/fetch_textures.mjs (that cache already holds every source). --check is offline and now also fails when a folder was built from older materials.json parameters (STALE).

Integration steps:
1. Call updateMaterials(roundTimeS) once per frame (it only matters for 'scroll' materials).
2. Decide the water duplication between render/water.ts and materials.json pool_water (see contractRequests).
3. Level: any new zone material on kit floors/walls/ceilings must have 2.5 / tiling = an integer, or the rule fails with the id and axis. It already caught brick on the boiler/generator walls (fixed here).

Re-measuring: the sandbox and Playwright scripts are in C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w2-textures\sandbox_kept. Copy textures.ts to src/sandbox/ and textures.html to sandbox/, the _tmp_*.mjs scripts to the repo root, and run them against npx vite --config tests/vite.e2e.config.ts --port 5206 --strictPort --bypass-lock. Restart Vite after any JSON or sandbox edit: the e2e config ignores file changes, so it serves the cached module.

Nothing was committed or pushed. Temporary repo files (sandbox, _tmp_tex*, public/assets/textures/_calib) were deleted. The other _tmp_* files at the repo root belong to other workstreams.

### deviations

- Seam fix to wave-1 data. Kit UVs are piece-local metres: every piece has u in [-1.25, 1.25] (read from kit.glb). So a texture is continuous across cells only if kit.cell / tiling is an integer. All zone/trim/pool materials were changed (old -> new): - carpet_hotel 1 -> 0.833333 - terrazzo 0.65 -> 0.625 - parquet 3.4 -> 2.5 - tile_bath_floor 2.4 -> 2.5 - concrete 3 -> 2.5 - wallpaper_stained 1.6 -> 1.25 - wood_wainscot 1 -> 0.833333 - tile_bath_wall 1.5 -> 1.25 - paint_service 2 -> 2.5 (stain cells 5 -> 6) - plaster_damp 1.8 -> 2.5 - ceiling_tiles 3.6 -> 2.5, with process.crop = 4x4 of the source's 6x6 panels at grout lines, so panels stay 62.5 cm (stain cells 6 -> 4) - plaster_ceiling 2 -> 2.5 (cells 5 -> 6) - trim_wood 2 -> 2.5 - marble_top 1.2 -> 1.25 - brick [2.4, 1.2] -> [2.5, 1.25] Stain cells were scaled so the architect's stain sizes stay the same. Consequence: textures now repeat an integer number of times per 2.5 m cell.
- concrete_wet's damp patches are world-space (the macro 'patch' mode), not baked. Baked patches at a tiling that divides 2.5 m repeated as an obvious grid; the world-space patches never repeat and stay continuous across cells.
- Macro variation is ON for all presets (macro.minTextureSize 512), including Low. Otherwise concrete_wet would lose its damp patches on Low. The cost on Low is unmeasured (see openIssues); setting minTextureSize to 1024 turns it off on Low.
- Base materials from getMaterial now carry onBeforeCompile and customProgramCacheKey 'es-std-1'; in wave 1 only AO variants had them. Program count per map family is unchanged (measured above).
- pool_water lists only a normal map (maps is now a partial set). Its normal is procedural (tools/fetch_textures.mjs generator 'ripples', CC0 as original work), because ambientCG and Poly Haven have no water normal map.
- Source choices with no direct CC0 match: - carpet_suite = ambientCG Carpet008 (the same source as carpet_hotel) recoloured deep green/gold by duotone - wallpaper_lux = Poly Haven floral_jacquard (a fabric damask) recoloured as faded wallpaper - velvet = deep red (one id, so not also green)
- Folder reuse: wood_lacquer_black reuses the wood_dark folder; ivory is scalar-only. All others are 11 new folders (pool_water is normal-only).
- tools/rules/materials-files.mjs run() is now async (the runner awaits it). It also reads src/config/floors.json and src/config/kit.json, read-only, for the seam check.
- tools/fetch_textures.mjs: folderHash keeps the wave-1 hash formula for full-map downloaded folders, so the 31 untouched wave-1 folders were not rebuilt.

### contractRequests

- docs/API.md, render/materials.ts: - add updateMaterials(timeS: number): void - MaterialDef.maps is a partial set - new MaterialDef fields scroll and macro - every material from this module carries the shared shader patch (clones must copy onBeforeCompile and customProgramCacheKey) - run() of tools/rules/materials-files.mjs is async.
- Assign who calls updateMaterials(roundTimeS) each frame: the client loop or level/view.ts, which already reaches materials.ts through its import.meta.glob MATS. Nobody calls it today.
- Water is described twice. render/water.ts paints its own canvas ripple normal (render.json water), and level/view.ts uses that waterMat() for M_pool_water. materials.json pool_water (a KTX2 ripple normal from the fetch tool, scroll data, seam-checked tiling 1.25) is therefore unused by the level. Choose one: (a) render/water.ts takes getMaterial('pool_water', q).normalMap and keeps its dual-scroll/fresnel shader, or (b) drop pool_water's maps and keep it scalar. Whichever stays, its normal tiling must divide 2.5 m, or the ripples tear at every pool-cell boundary. My rule cannot see render.json.
- SPEC.md, kit section: record that kit pieces carry piece-local metre UVs (u, v in [-cell/2, cell/2] plus an offset per piece). So every material on abutting kit pieces (zone floor/wall/ceiling, M_trim, pool basin/side/coping) needs kit.cell / tiling to be an integer (walls: along-wall axis only). Enforced by tools/rules/materials-files.mjs checkSeams. Level and kit-props should know this when choosing zone materials or changing UV layouts.
- ASSETS_LICENSES.md (architect): link docs/licenses/textures.md, and note that generated textures (asset 'generated:ripples') are original procedural work released as CC0.

### openIssues

- Macro cost on Low (Intel UHD) is not measured: the GPU was shared with the other workstreams and identical runs varied by about 3 ms/frame. The M7 perf pass should measure it with a quiet GPU. The knob is materials.json macro.minTextureSize (1024 disables it on Low; the only visual loss is concrete_wet's damp patches).
- Because tilings divide the cell, each texture repeats exactly per 2.5 m cell. The macro tone variation breaks uniformity but not repeated salient features: paint_service, plaster_damp and wallpaper_stained stains repeat per wall piece. A proper fix is world-space UVs for kit floor/wall/ceiling slots: a define in this module's patch, with level/view.ts opting in per slot. That would remove both the seam constraint and the per-cell repeat. Cross-workstream, not done.
- steel_kitchen has no environment map, so it reads as metal only through the flashlight's broad specular lobe; at a coaxial light it looks bright grey. velvet has no sheen (MeshStandardMaterial) and reads as deep red fabric. Accepted.
- terrazzo's macro repetition metric is NOT EXERCISED: it saturated at 255 under the test light.
- The wave-1 open issue on visible tile repetition is partly addressed (macro tone variation plus no seams). The missing-tile marks on tile_bath_wall still repeat, now every 1.25 m.
- Colours and tints are my judgement from lit screenshots (dated 80s/90s Greek hotel palette). George's playtest may change them; they are all data in materials.json.

## audio

### API

src/audio/audio.ts
  export type { BusId } from './bank'; export type BusName = 'master' | BusId;
  export interface PlayOptions { pos?: Vec3; volume?: number; rate?: number; loop?: boolean; bus?: BusId; when?: number; priority?: number }
  export interface SoundHandle { stop(fadeS?: number): void; setPos(p: Vec3): void; setVolume(v: number): void; readonly playing: boolean }
  export interface VariantReport; export interface EngineStats { expectedFiles; loadedFiles; failedFiles: string[]; bytes; overrides: string[]; unknownOverrides: string[]; sounds; silentSounds: string[]; synthSounds; voices; virtual; maxVoices; loadMs; lateDropped }
  export class AudioEngine {
    constructor(opts?: { context?: BaseAudioContext; random?: () => number; baseUrl?: string; panningModel?: PanningModelType });
    get context(): BaseAudioContext; init(camera: THREE.Camera): void; resume(): Promise<void>;
    load(onProgress?: (f01: number) => void, only?: string[]): Promise<void>;
    play(id: string, o?: PlayOptions): SoundHandle;
    setOcclusion(fn: (from: Vec3, to: Vec3) => number): void; setBus(bus: BusName, v01: number): void; duck(amount01: number, seconds: number): void;
    hush(level01: number, attackS: number, holdS: number, releaseS: number): void;
    setReverb(ir: AudioBuffer | null, sends?: Partial<Record<BusId, number>>, fadeS?: number): void;   // used by Ambience per floor
    reverbInput(bus: BusId): AudioNode; reverbInfo(): { active: boolean; durS: number; sends: Partial<Record<BusId, number>> };
    busInput(bus: BusId): AudioNode; addTicker(fn: (dt: number, now: number) => void): () => void; listenerPos(out?: Vec3): Vec3; bufferOf(id: string, k?: number): AudioBuffer | null;
    update(dt: number, listener: { pos: Vec3; yaw: number }): void;
    shareBuffersFrom(other: AudioEngine): void; has(id: string): boolean; stats(): EngineStats; reports(): VariantReport[]; samples(id: string, variant: number): Float32Array | null;
    variantCount(id: string): number; bufferInfo(id: string): Array<{ channels; duration; sampleRate }>; ids(): string[];
    debugVoices(): Array<{ id; panning; model; cutoff; occ; occN }>; dispose(): void;
  }
src/audio/ambience.ts
  export type AmbLayer = string; export const AMB_LAYERS: readonly AmbLayer[]  // bed names from audio.json ambience.beds + 'drone','hiss','events','heartbeat','loops','reverb'
  export function modProblems(m: ModCfg, filters: number): string[]
  export class Ambience {
    constructor(engine: AudioEngine, opts?: { layers?: AmbLayer[]; seed?: number });
    start(floor: FloorId): void;        // builds that floor's beds, events, loops (finale: music_box) and room reverb; fades in over startFadeS
    setFloor(floor: FloorId): void;     // NEW: cross-fades beds/loops (floorFadeS) and the reverb (reverbFadeS); no-op for the same floor; before start() it only records the floor
    stop(): void; setTension(t01: number, immediate?: boolean): void; setZone(zone: string): void; setPhase(p: RoundPhase): void;
    setCamcorder(on: boolean): void; createBuzz(pos: Vec3): SoundHandle; hush(seconds: number): void; schedule(until: number): void;
    debug(): { tension; counts: Record<string, number>; buzzes; running; hushed; catchUps; beds: Record<string, 'synth' | 'override'>; floor: FloorId; levels: Record<string, number>; loops: string[]; reverb: { active; durS; sends } };
  }
src/audio/bank.ts (pure): previous exports plus MixSpec { variants; layers: Array<{ id; atS?; gainDb? }> }, SoundEntryRaw.mix / SoundEntry.mix, validateBank checks mix entries;
  NEW settleOverride(entry, r: ResolvedVariants, decodedOk: (url) => boolean, baseDir, overrideDir): ResolvedVariants  // all override files failed -> built-in variants
  NEW buildRecipe(entry, overridden: boolean): { fromFiles: boolean; compose: boolean; mix: boolean }               // an override plays as is: no compose, no mix
src/audio/procedural.ts (pure): SYNTHS adds hum_down, piano, music_box (params pick a generator with `gen`: tv_static -> radio_static, lady_whisper -> whisper); renderSynth(name, params, sr, rnd); bed generators rainLoop, noiseLoop, rumbleLoop, humLoop, lapLoop, clockLoop, renderBed(p, sr, rnd), BED_GENS; reverbIR(sr, p, rnd): [Float32Array, Float32Array] (unit energy per channel).
Bank (audio.json): 76 ids, 118 files (2.385 MB), 17 procedural. New ids: wet_step (6 variants), mannequin_creak (3), mannequin_scrape (4), power_down (mix = breaker + hum_down, 4), breaker (2), hum_down (synth 2), door_slam_hunt (4), lunge_whoosh (3), bell_hunt (compose of the bell recordings, 4), lady_whisper (synth 4), piano_note (synth 4), music_box (synth loop 22.5 s, bus music), pipe_knock (compose 6), water_plop (3); drip keeps loopAs drip_loop. Bed ids (override seam only): amb_rain, amb_sea, amb_wind, amb_hiss, amb_rain_far, amb_wind_far, amb_howl, amb_boiler, amb_fluo_hum, amb_vent, amb_lapping, amb_tv, amb_clock.
Per-floor ambience (audio.json ambience.floors): lobby = rain, sea, wind + creak/tick/thunder, reverb hall; rooms = rain_far, wind_far, tv, sea + creak/tick/thunder/pipe_knock, corridor; basement = boiler, fluo_hum + drip/pipe_knock/tick/creak/thunder, concrete; pool = lapping, vent, rain_far + drip/plop/creak/thunder/pipe_knock, pool (3.0 s); penthouse = howl, rain, sea, clock + creak/piano/thunder/tick, suite; finale = rain_far 0.35, sea 0.15, creak/tick sparse, loop music_box, drone x0.35, night.
Tools: node tools/fetch_audio.mjs [--cache dir] [--force] -> FETCH_AUDIO=OK|FAIL; tools/rules/audio-bank.mjs and tools/rules/audio-refs.mjs export name, run(), selftest(), check(), audio-refs also collectIds(configs, tsFiles).

### Notes for the integrator

Suggested client wiring (client-owned). Put the ids in client.json under a key ending in Sounds (e.g. abilitySounds) so tools/rules/audio-refs.mjs checks them.
- 'ability' event (announce 'all'), survivors, at ev.pos: cut_lights -> power_down at the aim point; slam_door -> door_slam_hunt at the door (skip doorSound's door_slam for that change, or it doubles); lunge -> lunge_whoosh at the monster; bell -> bell_hunt at the reception bell (the 'bell_ring' scare plays 'bell' today).
- Mannequins: steps already play mannequin_creak from monsters.json. Play mannequin_scrape, positional at the body, when an unobserved body starts to move or is repositioned.
- Lady: wet_step steps and 'drip' (which becomes drip_loop) already work through monsters.json. Play lady_whisper, positional, when she is within about 3 m of the local survivor, at most every 6 to 10 s.
- Guest 214: use the player step ids (stepSoundFor).

Floors:
- Ambience.start(start.floor) per round is enough. The finale music box starts by itself with start('finale').
- Ambience.setFloor(floor) cross-fades beds, loops and reverb if a floor ever changes inside a round.
- game.ts needs no change for the per-floor ambience.

Override seam: an override replaces an id whole, mix and compose ids included. If its files all fail, the built-in sound plays and the console warns "[audio] '<id>': every override file failed, using the built-in sound".

Reproduce everything: copy the probes from C:/Users/George/AppData/Local/Temp/claude/s/481515572416/scratchpad/w2-audio/probe2/ into the repo root as _tmp_audio_*.mjs, start vite on the port in the scripts (5217), then run `TAG=x bash probe2/runall.sh regress floors mix threats game2 wavs`. Logs go to the w2-audio folder.

Cleanup: a stale vite (PID 31412) from the earlier interrupted run still holds :5207.

### deviations

- Browser checks ran on ports 5217 and 5227, not 5207. Port 5207 is held by a stale vite (PID 31412, started 06:33 by the interrupted earlier run of this workstream). It has file watching off, so it serves stale modules. I did not kill it because this session did not start it; the integrator can stop it.
- Override seam behaviour changed in a way that touches a wave-1 id. An override now replaces compose entries whole (knock, pipe_knock, bell_hunt): the dropped file plays as is and is not re-assembled into several hits. If every override file fails, the built-in sound plays instead of silence.
- The fix for quiet monster steps uses distance parameters (ref 1.5, rolloff 0.6: the sound carries along corridors) plus volume x1.5, not volume alone. Volume alone would have made the Lady louder than the Clerk up close.
- lady_whisper, piano_note, music_box and hum_down are synthesized, as the brief allows (synth ok / procedural). Every physical event is a CC0 recording: wet steps, mannequin creak and scrape, slams, whoosh, bell, breaker, pipe knocks, plops. power_down is a new `mix` entry: a recorded breaker clunk plus a synthesized hum winding down.
- bell_hunt is its own id (3 to 5 rings composed from the 3 bell recordings: an impatient guest) and does not reuse 'bell'. The mimic uses the player step ids; no new id.
- The heartbeat is still part of Ambience and its level is unchanged. At chase its beat peaks are louder than the Clerk's far steps (see openIssues). The declared median-based criterion passes.

### contractRequests

- docs/API.md audio section should match the code: PlayOptions.when/priority; AudioEngine.load(onProgress?, only?), hush(), setReverb(), reverbInput(), reverbInfo(), busInput(), addTicker(), listenerPos(out?), bufferOf(), has(), stats() incl. lateDropped, shareBuffersFrom(), dispose(); Ambience constructor opts {layers?, seed?}, setFloor(floor), setCamcorder(), createBuzz(), hush(seconds), schedule(), debug() with {floor, levels, loops, reverb, beds, catchUps}. Also extend the list of sound ids used by other modules with the wave-2 ids.
- SPEC.md 'Where data lives' row for src/config/audio.json: sound bank (files | synth | bed | mix | compose, loopAs) + engine/occlusion/duck/safety numbers + synth params + per-floor ambience (beds, events, loops, reverb presets, zones) + provenance.
- monsters.json (optional): pool_lady.sounds.breath = 'drip_loop' makes the intent explicit ('drip' already redirects through loopAs). If you want data-driven wiring for the new monster cues, add sound keys, e.g. mannequins 'move': 'mannequin_scrape' and pool_lady 'near': 'lady_whisper'. Today the client reads only step, breath and catch; 'spot' is not read anywhere.

### openIssues

- Nobody has listened to any of this. Every level and the threat retune were chosen from measurements only. Anything can be replaced with no code change via public/assets/audio/override/manifest.json, now including every amb_* bed.
- Heartbeat at chase (tension 0.9): beat peaks are -18.7 dB momentary P90. That is 4.0 dB over the Clerk's steps at 9 to 6 m (-22.7) and 1.4 dB over your own running steps (-20.1). If the Clerk's direction gets lost in playtests, the knob is audio.json ambience.heartbeat.volume[1] (now 0.6).
- Pool: ambient drip events (14/min, scattered 1.5 to 8 m) use the same drop synth as the Lady's drip_loop (1.67/s, follows her). This may blur her tell, or work as deliberate ambiguity; it needs a playtest decision.
- The new sound ids are not wired by the client yet: door_slam_hunt, lunge_whoosh, bell_hunt, power_down, mannequin_scrape, lady_whisper (see notesForIntegrator). The audio-refs rule lists them as unused.
- Load time: the bank takes 4.4 to 11 s in-game on this busy machine (cold dev server up to 19 s in a probe, warm 2.2 to 4.6 s). Ambience build at round start is 206 to 339 ms of main thread per floor, and 1455 ms the first time on a page (JIT plus IR). Both happen inside loading. Beds are not cached across rounds.
- Vorbis decoding was exercised only in Chromium. In the earlier harness run, the final floors render once hit the 90 s offline-render timeout under CPU contention. A rerun with no other probes running completed with identical numbers.

## kit

(no report)

## characters

### API

characters.glb (scene root nodes): CHR_survivor (armature) > CHR_survivor_body, CHR_survivor_face_normal, CHR_survivor_face_wrong (head mask + NEW neck sleeve, M_skin_wrong), CHR_survivor_part_<hood|beanie|backpack|scarf|cap>. CHR_clerk > CHR_clerk_body, CHR_clerk_face_normal, CHR_clerk_face_wrong (head mask + NEW neck sleeve; M_skin_wrong now #a9aaa2). CHR_pool_lady (22 bones, 1.70 m) > CHR_pool_lady_body. CHR_mannequin (22 bones, 1.85 m) > CHR_mannequin_body (M_plastic now #d8c2b3 roughness 0.6 = materials.json mannequin_plastic colour/roughness). CHR_fp_arms (empty) > CHR_fp_arm_R / CHR_fp_arm_L > ANCHOR_fp_hand_R / ANCHOR_fp_hand_L. Material slots unchanged.
rig.json: keys survivor, clerk, lady, mannequin (unchanged).

src/client/avatar/clerk.ts
  export class MonsterView {
    static load(_kind: MonsterKind): Promise<void>
    static setRoster(roster: readonly DisguiseRosterEntry[] | null): void   // NEW: RosterEntry[] fits; the Guest copies the player's skin/hair too
    constructor(kind: MonsterKind)
    readonly kind: MonsterKind; readonly presenter: MonsterPresenter
    get root(): THREE.Group; get body(): AvatarBody; get faces(): MonsterFaces; get style(): { walkAbove: number; runAbove: number }
    setState(s: MonsterSnap, dt: number): void; update(dt: number, viewer: THREE.Vector3): void; lowestPointY(): number; dispose(): void
  }
  export class ProcMonster implements MonsterPresenter { constructor(kind: MonsterKind, which: 'clerk' | 'lady') }   // RNG now seeded from MonsterSnap.id
  export { monsterMaxSpeed } from './monster'; export type { MonsterPresenter } from './monster'
  export { setDisguiseRoster, disguiseSeed, type DisguiseRosterEntry } from './guest'   // NEW re-exports

src/client/avatar/guest.ts
  export interface DisguiseRosterEntry { readonly id: string; readonly name: string; readonly outfit: string }   // NEW
  export function setDisguiseRoster(r: readonly DisguiseRosterEntry[] | null): void                               // NEW
  export function disguiseSeed(d: { outfit: string; name: string }): string   // NEW: copied player's id (name+outfit, then name, then unique outfit), else the outfit id
  export class GuestPresenter implements MonsterPresenter { constructor(kind: MonsterKind); readonly view: HumanoidView; get wearing(): string; get seededAs(): string /* NEW */ }

src/client/avatar/mannequin.ts
  export class MannequinPresenter implements MonsterPresenter { constructor(kind: MonsterKind); get state(): { variant: number; moving: boolean; held: boolean /* NEW */; speed: number } }
  export interface MannequinPose; export const MANNEQUIN_POSES: readonly MannequinPose[]
  Behaviour: a glide.holdPoses pose ('frozen') holds EVERYTHING drawn (position, yaw incl. jitter, tilt, arm, variant) from the first frame it arrives until a non-hold pose; 'still' (unobserved rest) catches up with the true position at once; moving = a glide.movingPoses pose or displaced faster than glide.moveSpeed in a frame; glide samples at glide.hz, early when the true position is > glide.maxLagM ahead; a jump > glide.holdSnapM while held is drawn (teleport). RNG seeded from MonsterSnap.id. No per-frame allocation (pose cache compares numbers).

src/client/avatar/fparms.ts (unchanged)
  export interface FpArms { readonly R: THREE.Group; readonly L: THREE.Group; readonly anchors: Record<Side, THREE.Object3D>; readonly outfit: OutfitDef; dispose(): void }
  export function loadFpArms(): Promise<void>
  export function createFpArms(outfit: string, variant: string | number = outfit): FpArms

src/client/avatar/humanoid.ts (unchanged API)
  export class HumanoidView { constructor(outfit: string, variant: string | number = outfit, opts: { maxLegalSpeed?: number } = {}); readonly faces; get outfit(): OutfitDef; setOutfit(outfit, variant = outfit): void; setFaceMode(mode: FaceMode): void; get faceModeNow(): FaceMode; get transition(): number; static load, root, body, onFootstep, style, facingYaw, setState, update, handAnchor, flashlightMount, eyeWorld, lowestPointY, dispose }
  export type FaceMode = 'player' | 'impostor'; export function outfitColours(o: OutfitDef, seed: number); export function recolour(root, colours); HumanoidState, OutfitSlot, OutfitDef, outfitTable, resolveOutfit

src/client/avatar/monster.ts (unchanged): MonsterDefLite, monsterDef, monsterMaxSpeed, MonsterFaces, MonsterPresenter, PresenterName, modelNode, presenterOf, applyMonsterLayers, wrapAngle.
src/client/avatar/assets.ts (unchanged): CharacterNode, CHARACTER_NODES, cloneFpArm, loadAvatarAssets, setAvatarAssets, parseGLB, avatarAssetsReady, cloneCharacter, heldSource, cloneHeld.
src/client/avatar/body.ts (unchanged): RigKey 'survivor'|'clerk'|'lady'|'mannequin'; AvatarBody.solveLegsGuarded.
src/client/avatar/floor.ts (unchanged): monsterCases, sweepMonster, runMonsterCase, monsterStressCases, fuzzMonsterCase (+ wave-1 wrappers).

anim.json data changed: mannequin.glide gains maxLagM 0.45, holdPoses ["frozen"], holdSnapM 1.5; mannequin.reach gains aimYawDeg -22, aimPitchDeg -14; mannequin pose 2 'head tilted 90' = pelvis roll -2, spine roll -3, chest roll -7, neck [8,0,50], head [12,0,40]; survivor.wrongFace.lighten 1.04 -> 0.86 (ashen).
tools/rules/characters-glb.mjs: unchanged (exports name, BONES, measure, check, configs, run, selftest; 70 checks, 13 plants).

### Notes for the integrator

What changed for the client: nothing breaks. Keep `new MonsterView(kind)` and, every frame, `setState(interpolatedSnap, realDt)` then `update(dt, camera.position)`. One new call: `MonsterView.setRoster(start.roster)` at round start and `MonsterView.setRoster(null)` at round end; do the same in the replay with the reel's roster. It makes the Guest in 214 copy the player's skin and hair, not only the outfit.

Mannequins: when a 'frozen' snapshot arrives, nothing drawn changes until the body is unobserved again. Interpolation takes the pose from the newer snapshot, so 'frozen' shows up about 70 ms before the interpolated position stops; the hold already covers that. The drawn body can stay up to about 0.45 m behind the Sim's position while frozen (glide.maxLagM). 'still' catches up at once. Bodies jitter independently now (RNG per MonsterSnap.id). Tunables (anim.json mannequin.glide / reach): hz 6, maxLagM 0.45, holdPoses ['frozen'], holdSnapM 1.5, aimYawDeg -22, aimPitchDeg -14.

Level: in a Mannequins round, please also gate the storage-room mannequin dressing (see contractRequests).

Rebuild: `"C:/Program Files/Blender Foundation/Blender 5.1/blender.exe" -b --factory-startup --python-exit-code 1 --python blender/characters.py > blender/_logs/characters.log 2>&1`, then grep the log for CHARACTERS=OK. Takes about 30 s on the loaded machine; output is byte-deterministic (sha256 b635fd43bcd34cbf...). Add `-- --preview <dir>` for Eevee previews.

Checks:
- `npx vitest run src/client/avatar`: 44 tests, 86-340 s depending on load. monsters.test.ts holds the wave-2 contracts, including the new freeze-after-moving, glide lag, unobserved catch-up and guest-roster tests, each with a planted counter-case.
- `node tools/rules.mjs` (characters-glb: 70 checks) and `--selftest` (13 plants).

Browser checks: copy sandbox_kept/* into the repo root and start `npx vite --config tests/vite.e2e.config.ts --port 5204 --strictPort --bypass-lock` (restart it after edits; watching is off). Then:
- `node _tmp_chr_shots.mjs <outdir> name=scene=face3m&kind=clerk&view=cam ...`, then `node _tmp_chr_crop.mjs <dir> <out.png> 6 10 a_n a_w ...`. The crop script prints the head-rect and face-core metrics; the acceptance metric is face core >= 10%.
- `node _tmp_chr_ingame.mjs <outdir> 5204 hold` runs the real-game freeze test (set ONLY_PLANT=1 to run only the planted holdPoses [] case).
- `node _tmp_chr_ingame.mjs <outdir> 5204 shots` takes eye/camcorder shots of every kind.
Delete the copies afterwards.

### deviations

- Hold semantics: while 'frozen', the drawn mannequin stays where its last unobserved sample put it, up to glide.maxLagM (0.45 m) plus one frame behind the true position (measured: 0.450 m Node, 0.436 m in game). The Sim's catch and collision use the true position. Raising glide.hz or lowering maxLagM shrinks this.
- To bound that offset, the glide samples early whenever the true position gets more than maxLagM ahead. Above about 2.7 m/s the stop-motion is therefore faster than glide.hz: about 10 steps/s at 5.4 m/s and about 13-15/s at 7.56 m/s.
- Moving is now 'a moving pose, or displaced faster than glide.moveSpeed in this frame' (raw per-frame speed; it was the smoothed speed). So 'still' catches up at once, and no glide steps leak after a stop. The smoothed speed is still reported in state.
- The reaching arm (variant 1) re-aims at the local camera at every glide sample and when the body comes to rest unobserved, never while held. It aims 22 deg toward its right and 14 deg down from the camera, so it reads as a reach from the camera it points at (the reviewer's suggestion).
- The Guest's skin and hair need the roster. The disguise carries outfit + name but no player id, so MonsterView.setRoster(roster) / setDisguiseRoster gives the lookup (name + outfit, then name, then a unique outfit). Without a roster it falls back to the outfit id, i.e. the wave-1 behaviour (planted case: 16/36 skins differ).
- Survivor wrongFace.lighten 1.04 -> 0.86 and clerk M_skin_wrong -> #a9aaa2: 'greyer skin' now means ashen and slightly darker, not lighter. Both camcorder faces gained a neck sleeve, so through the camcorder the neck is grey too.
- Mannequin plastic now uses materials.json mannequin_plastic's flat colour and roughness (#d8c2b3, 0.6), but no texture and no base stand: the monster glides and crouches, and a disc under the feet would sink into it. Gating the storage dressing is requested from level instead.
- floor.test.ts 'every outfit' test timeout raised to 180 s (12 outfits x every state took 30.05 s on the loaded machine; it passed its checks).

### contractRequests

- client (src/client/game.ts, src/replay/reel.ts): call `MonsterView.setRoster(start.roster)` once the round's roster is known (game.ts round start, next to the remote HumanoidViews built with r.id), and `MonsterView.setRoster(null)` when the round ends. In reel.ts, call it with the reel's roster before building MonsterViews. Without this call the Guest in 214 wears the right outfit but a different skin (16/36 in the planted test).
- level (src/config/floors.json): the storage rooms' { kind: 'mannequin', ..., chance: 0.5 } dressing (line ~301) has no "unlessMonster": "mannequins". The boutique entry has it. In a Mannequins round the static PROP_mannequin, with its base stand, is easy to tell from the monster bodies. Please add the gate, or ask characters for a stand variant if decor mannequins should stay.
- types.ts MonsterSnap.disguise: optionally add the copied player's id (`of: PlayerId`, sim/ai/mimic.ts already has disguiseOf). The Guest would then seed by id with no roster lookup (setRoster stays as a fallback).
- monsters.json mannequins.model: 'PROP_mannequin' -> 'CHR_mannequin' (then anim.json monsterViews.modelAlias can go); optionally a per-kind presenter field instead of anim.json monsterViews.byModel.
- SPEC 'Names' / docs/API.md: CHR_pool_lady, CHR_mannequin, CHR_survivor_face_normal/_wrong, CHR_fp_arms > CHR_fp_arm_R/L > ANCHOR_fp_hand_R/L, MonsterView.setRoster / setDisguiseRoster / disguiseSeed, MannequinPresenter.state.held, and the mannequin hold rule (a 'frozen' snapshot changes nothing drawn).
- docs/OWNERS.md: list tools/rules/characters-glb.mjs under characters.
- tsconfig: @types/node plus a test tsconfig (tests still use an untyped dynamic import of node:fs).

### openIssues

- Turn-in-place single-frame foot-slide spikes (wave-1) not addressed: survivor 0.524 m/s, clerk 0.446 m/s single-frame max; p95 0.000.
- The in-game freeze test drove a halted sim body by script (pose 'run' then 'frozen'). The statue AI's own observe -> 'frozen' path (an eye or beam turning onto a moving body) was not driven end to end in the browser.
- The camcorder wrong face is ashen now with no jaw seam, but the ringed round hollows still read partly as a mask. 'Almost human' is a judgement no metric here checks. The post chain's proximity tear wipes the face in some camcorder frames at 3 m (1 of 3 here; render's effect).
- Lady hair: less glossy and no splayed tips at the shoulders now, but the clumps are still flat tubes. Lean poses and robe/hair/body self-intersection are unchecked.
- Fall/get-up is still a linear plank-like blend, not a knee fold. Revive and catch have no dedicated motion.
- Until the client calls MonsterView.setRoster, the Guest's face colour differs from the copied player's (outfit matches).
- Decor mannequins in storage rooms stay distinguishable from the monster (base stand) until level gates them; the monster's plastic colour and roughness now match the prop's material definition.
- Mannequin variant 2 (head on the shoulder) and the reach aim were judged by eye from the front, 3/4 view and in game; no metric.
- Nothing was checked on the Low preset or with the light pool's shadow budget for the new bodies.

## level

### API

This round's changes, on top of the previous report. Everything not listed is unchanged: GenOptions { monster, skeleton, maxAttempts }, fallbackLevel, signProud, lastGenStats, drawSign, debugSigns.

level/view.ts
- LevelView.ambient() now returns the CURRENT fill (eye adaptation):
  - value = the floor's base fill × the factor of the kind of room the camera is in. The factors live in floors.<id>.ambient.rooms; a missing kind counts as 1. Lookup goes floors.<id>.ambient, then the floor it extends, then view.ambient.
  - update() eases the factor in log space: view.ambient.adaptUpS 1.5 s when it rises (eyes getting used to the dark) and adaptDownS 0.35 s when it falls (no flash on leaving a dark room). It is clamped to factorRange [0.25, 8]. Outside every room it holds its value.
  - Before the first update() it is the base (factor 1). A caller that reads it once per round therefore gets exactly the previous behaviour.
  - Contract: call it after view.update() every frame and pass it to LightPool.setAmbient.
- Cull viewers:
  - Each frame the viewers are the camera plus every shadow-casting Spot, Point or Directional light that is on (castShadow, visible, intensity > 0, in the scene, and within its reach + the fog distance of the camera).
  - Lights are found by a scan of the view's scene graph, repeated every view.cull.lightScanUpdates (120) updates and whenever the scene's child count changes.
  - Each viewer floods its own cells (one bit each, max 16) through open portals inside its own frustum (SpotLightShadow.updateMatrices) and reach.
  - An instance is kept if any viewer has one of its cells and its sphere passes that viewer's frustum and reach. Every pass draws this one set, and uploads still happen only when it changes.
  - view.cull.shadowLights false = camera only. That is the old behaviour and the plant.
- ViewStats.cull adds:
  - viewers: 1 + the lights in use
  - lightCells: cells reached by the lights' floods
  - viewerOverflow: lights left out past 15
- compile() restores the previous debugCullBypass state instead of forcing false.

level/generator.ts
- Filler templates go to the least-used kind of their list on the floor so far, ties broken by seed. This covers band fills, the core fill and the wing junction picks. Generator.tplUsed counts every template decision.
- On 'bands' floors the north band (and the wing) is now filled after the west, east and south bands.
- Wing bands take plan.wingFill when it is set (multiBand takes per-segment fills).
- One of the two junction rooms (side chosen by seed) is skeletons.stair.

level/catalog.ts
- BandPlan.wingFill?: BandSpec['fill']
- SkeletonSpec.stair?: string
- FloorParams.maxSameRoom?: number

floors.json
- New template lobby.templates.wing_stair: a locked fire stair, zone stair, signs sign.stairs_short + sign.no_entry. All floors inherit it.
- lobby params:
  - skeletons.stair 'wing_stair'
  - maxSameRoom 6
- plan.wingFill, w [2,3]:
  - basement [lockers, linen, staff, storage, storeroom]
  - pool [treatment, relax_room, showers, staff, linen]
  - penthouse [guest_bedroom, guest_bath, card_room, library, dressing]
- rooms plan.core.fill gains staff.
- view.ambient: adaptUpS 1.5, adaptDownS 0.35, factorRange [0.25, 8].
- floors.<id>.ambient = { color, intensity, rooms: {kind: factor} } on all 6 floors.
  - Bases are unchanged: 0.7 / 0.7 / 0.7 / 1.1 / 1.2 / 0.7.
  - 11..17 factors per floor, measured. Examples: lobby office 4.91, lounge 3.54, corridor 0.64; pool corridor 0.48, showers 0.59; penthouse library 3.15, pantry 0.49.
- view.cull: shadowLights true, lightScanUpdates 120.

sandbox/level.ts (sandbox/level.html)
- __LV.remoteLight(on, from?, to?): a teammate's shadow-casting spot light.
- __LV.cullShadowLights(on): the plant.
- The ambient is applied from view.ambient() after every update.

### Notes for the integrator

Nothing is committed. My Vite on 5303 is stopped, and no _tmp_level_* file is left in the repo root. All probes are in C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-level\scripts2:
- _tmp_level_leaksb.mjs: sandbox leak check + plant
- _tmp_level_leak.mjs: reviewer's in-game leak probe
- _tmp_level_cullcmp.mjs
- _tmp_level_amb.mjs: ambient calibration and verification
- _tmp_level_ab.mjs: interleaved A/B
- _tmp_level_perf.mjs: 20 s walk
- _tmp_level_time*: generation time
- _tmp_level_rep*: template repeats
- _tmp_level_maps.mjs + _tmp_level_montage.mjs
Run them from the repo root against a Vite on 5303 (PORT env).

Where the evidence is (under C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-level\):
- leak\: in-game High shots and cmp_*.png
- leaksb\after.log and leaksb\cullcmp_after.log
- amb\:
  - p1_s*.json: before
  - p2_s*.json: calibration
  - v_s1 / v_s3, final_s7.json, final_corr_s7.json
  - final\*.png and sheet_final6.png
- maps2\sheet_<floor>_<seed>.png
- fair5\<floor>.log: 500-seed fairness
- perf2\: ab_low / ab_medium (+ _r2 re-runs) .jsonl, walk20.jsonl
- gentime3.log

Integration:
1. Client: one per-frame line, view.ambient() into lights.setAmbient after view.update. Without it nothing regresses: ambient() returns the base until update() moves it, and a once-per-round read gets the base.
2. The cull now scans the view's scene graph for shadow-casting lights, so nothing needs wiring. LightPool lights are found automatically (local flashlight, remotes when castShadow, i.e. High). Keep passing view.update(dt, t, camera) after the camera pose and after lights.update; game.ts already does this (lights.update at 967, view.update at 991).
3. Layouts changed on every floor:
   - wing junction stairwell
   - least-used filler dealing
   - wing fills
   - north band filled last on bands floors
   Seed-specific tests I ran pass, except sim reallevel (b) lobby seed 3 (see contractRequests).

Vitest here now hides test console output unless --silent=false is passed. Use it to see the fairness numbers:
LEVEL_FLOORS=<floor> npx vitest run src/level/generator.test.ts -t "fairness over|dressing over" --silent=false

floors.json stays LF line endings.

### deviations

- The ambient is per room kind ('eye adaptation'), not one darkness level. The target range of 3..8 cannot hold for every room with a single fill: material albedo differs about 14x (dark-panelled office 0.92 vs tiled pool corridor 13.24 at the same fill). The fill now eases toward a measured factor per room kind of the camera's room: rising takes 1.5 s, falling 0.35 s. Side effect: from inside an adapted dark room, the next space reads brighter until you step out, as with real eyes.
- The adaptation reaches the game only through the client. view.ambient() moves after update(), but game.ts hands it to LightPool once per round. Until the client calls it every frame, the game keeps the base fill: the previous behaviour and the reviewer's numbers. Before the first update(), ambient() returns factor 1 so nothing regresses.
- Leak fix: every shadow-casting light that is on becomes an extra viewer of the one culled set (its own flood, frustum and reach). There are no per-pass draw lists, which would bring the per-pass uploads back. Shadow passes still draw the whole union (triangles A vs per-pass culling: lobby Low 325k vs 292k). On High with teammates' lights on, the set grows by their floods (1..52 cells per light measured).
- Variety: every filler list now deals the least-used template on the floor, and the north band is filled after the other three. Basement, pool and penthouse get a wing-specific fill (plan.wingFill). Rooms core.fill gains staff. Every layout on every floor changes, ring layouts of bands floors included; the lobby/finale ring layouts are unchanged, only their wing junctions changed.
- Junctions: one junction per wing is a locked stairwell (wing_stair). No elevator lobby was added.
- Still not built (as before): the 'long corridor with a parallel service corridor' skeleton.

### contractRequests

- client, src/client/game.ts: hand the ambient to the lights every frame. Right after r.view.update(dt, lightTime, this.camera) (line ~991) add: const a = r.view.ambient(); r.lights.setAmbient(a.color, a.intensity); Keep the round-start call. The reel can do the same if it renders a LevelView with its own LightPool. Without this the per-room darkness stays inactive in the game.
- client, src/client/grayview.ts:132/135 (from the review): when layout.panel.kind is 'bell' (its id is a prop id), skip the 'panel' proxy interactable, as view.ts does. client.prompt.panel.bell does not exist.
- sim, src/sim/reallevel.test.ts (b): this check fails on lobby seed 3 with the new layouts (L wing + stairwell; standing bot never found in 120 s). It depends on patrol luck and fixed seeds, so every layout change can flip it. Either make it layout-robust (e.g. the share of seeds caught, or director pressure toward a player who has not moved) or treat it as a real AI finding: on winged floors a still player can go unfound for over 2 minutes.
- src/level/layout.ts (unchanged request): add 'bell' to LevelLayout.panel.kind, and document that panel.id may be a prop id.
- docs/API.md level section: - LevelView.ambient() is now the current adapted fill (base before the first update); call it after update() every frame and pass it to LightPool.setAmbient. - ViewStats.cull.viewers, lightCells and viewerOverflow. - The cull contract: every pass draws one set, culled for the camera AND each shadow-casting light that is on, found by a scan of the view's scene. - floors.json keys: skeletons.stair, plan.wingFill, params.maxSameRoom, view.ambient.adaptUpS / adaptDownS / factorRange, floors.<id>.ambient.rooms, view.cull.shadowLights / lightScanUpdates. - Plus last round's list: GenOptions.skeleton / maxAttempts, fallbackLevel, lastGenStats fields, signProud, SkeletonKind / SkeletonSpec, PanelSpec.useProp, debugSigns, debugCullBypass, drawSign / SignFit.
- SPEC acceptance: - Ambient: an unlit room of every kind measures mean luma 3..8 (centre 70%, 4 yaws, flashlight off, default brightness) with the per-frame hand-off. - Fairness: skeletons ring / L / T each pass; never a failing layout; items within 1.6 m of a key-free reachable cell; at most params.maxSameRoom of one non-guest template. - Generation time is measured as CPU per build.
- kit-props, tools/rules/glb-props.mjs (unchanged request): SIGN_PROUD 0.006 should read floors.json signDefaults (13 mm proud across a trim band).
- render (optional, now more relevant): a way to give shadow passes a smaller set than the camera's union, e.g. a SHADOW_ONLY layer or a per-light list, without per-pass draw-list uploads.

### openIssues

- In the game, the ambient adaptation is inactive until the client's one-line per-frame hand-off lands (contract request). Until then the reviewer's per-kind numbers still describe the game.
- The ambient factors are measured, not derived. They were measured at the centre of each kind's largest room and at 6 corridor spots on seeds 1, 2 and 3, verified on seed 7. If a material or template changes, re-measure with C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-level\scripts2\_tmp_level_amb.mjs (MODE=fixed for calibration, MODE=view to verify, CORR=6 for corridors).
- The corridor varies within itself: spots near windows or lit things read brighter. 2 of 36 corridor spots on seed 7 were over 8 (basement 10.9, pool 8.5). Seed 2's pool corridor-centroid spot read 8.4 at the old factor.
- Medium perf: the gain is small. Median mean frame is 0.2..1.1 ms better on every floor, but within noise on lobby, rooms and finale. Medium p95 is worse on rooms (31.6 vs 28.7 ms). This machine is shared: whole rounds stalled for seconds in both modes and had to be re-run.
- The sim test reallevel.test.ts (b) now fails on lobby seed 3 (see verification).
- Generation wall time exceeds 2 s at times on this loaded machine (finale 5.9 s, pool 2.6 s, penthouse 2.2 s) while CPU per build is at most 408 ms (780 ms on the cold first build).
- Night vision, and the hunter's dark sight under the adapted fill, were not re-measured this round.
- Still NOT EXERCISED (from before): the over-opening sign standoff (0 signs over an opening in 5677).

## sim

### API

CHANGED THIS ROUND (reviewer fixes)

sim/camview.ts
- The field CamPose.own is replaced by CamPose.hide?: HideFrame.
- New: HideFrame { own: OwnBox[]; open: OwnBox[]; overlay: OverlayMask | null }. own is the hiding furniture's collision boxes. open is its openings, as world boxes (an empty list means no clear view out). overlay is the client's overlay for the spot's kind.
- New: OverlayMask { base: 'open' | 'opaque'; rects; ellipses? }. Ellipses are [cu, cv, ru, rv, (amp, freq, phase)*].
- New: overlayCovers(mask, h, v). It answers whether a camcorder frame point (h, v in -1..1) is under the opaque part of the overlay. Overlay u = (h / fit + 1) / 2, v = (1 - v / fit) / 2.
- New: ownExitT(eye, target, own). It returns the distance at which the ray leaves the own boxes: 0 if the eye is in none, the full length if the target is inside them.
- leaveOwn is kept and now uses ownExitT.
- camView with pose.hide works in 3 steps: (1) a frame point under the overlay is a miss; (2) a ray from an eye inside the own boxes must leave them inside one of the openings (within hideView.openTolM), else it is a miss; (3) losSlack from the exit point. An eye outside the own boxes (reception_desk, bar_counter, linen_cart) is unchanged: the furniture blocks like any solid.

sim/params.ts
- New: HIDE_VIEW (= objectives.json hideView): openTolM, overlayFit, defaultOverlay, overlays, props.

sim/simcore.ts
- camPose(p) for a hidden player = { hide eye, intent yaw/pitch, hide: hideFrame(spot) }.
- hideFrame is cached per spot:
  - own = propBoxes(prop)
  - open = hideView.props[prop.kind], placed with level/catalog localBoxToWorld
  - overlay = hideView.overlays[spot.kind], else defaultOverlay
- survivorViews() fills SurvivorView.hide for a hidden survivor.
- Clips, the monster_close tag, objective shot progress and victim clips all use camPose. So does the Guest's face trigger, through SurvivorView.hide.

sim/ai/world.ts
- SurvivorView gains hide?: HideFrame.

sim/ai/observe.ts
- New export: eyeSees(s, p, collision). It is the line of sight from the survivor's eye, leaving out only hide.own while the ray is inside it (no openings, no overlay: conservative).
- observedHow (eye and beam) and inAnySight use it. So the statue rule and the relocation rule now count hidden eyes inside furniture.

sim/ai/mimic.ts
- The 'face' trigger passes hide: s.hide to camViewAny, the same frame as the clip scorer.

sim/testing/propglb.ts (new, tests only)
- propTriangles(glbBytes, kind, childYawRad) returns the props.glb triangles of PROP_<kind> and its children in the props.json frame. The door is turned by childYawRad (floors.json view.hideAjarRad 0.22 while the spot is occupied).
- rayTris(o, dir, tris, maxT) is a Moller-Trumbore ray test.
- boxWorld(boxes) is an ICollisionWorld of oriented boxes (lineOfSight/raycast only).

Config (mine)
objectives.json gets a new block hideView:
- openTolM 0.005, overlayFit 1.02, defaultOverlay 'wardrobe'.
- overlays per HideSpotDef.kind (wardrobe, locker, under_bed, desk, linen_cart). These mirror src/client/player/hiding.ts DRAW, opaque where alpha >= 0.5.
- props: prop-local opening boxes. bed_double, bed_single and bed_king are open below 0.215 m at the foot and 0.235 m at the sides. desk_office's knee hole is open up to 0.665 m. counter_steel is open 0.18-0.82 m (sides up to 0.86). laundry_table is open 0.18-0.69 m (sides up to 0.74). sauna_bench is open in front up to 0.415 m and at the sides up to 0.37 m. wardrobe, suite_wardrobe and locker are [] (closed).
- The doc for rules.hideViewPortFrac is updated (still unused by the Sim).
director.json: the statue _doc now explains how hidden eyes see. No numbers changed this round.

tools/rules/sim-config.mjs
Now also checks hideView:
- every props.json hide prop whose eye is inside its own collision boxes has an openings entry
- every hide kind has an overlay, and defaultOverlay exists
- rects and ellipses are well formed
- openTolM >= 0 and overlayFit >= 1
- keys are real hide props
The selftest plants a missing bed_double entry and a bad desk overlay base.

UNCHANGED FROM THE PREVIOUS REPORT (still valid)
- objective.ts: hasShot / floorHasShot / NO_SHOT_PARAM / NO_SHOT_TEXT_KEY and objectiveText().shot.none. The finale has no shot.
- brains.ts: levelSpawnPoints and the statue spawn order.
- sim.ts: buildLevel(start with monster). testing/level.ts: realLevel(floor, seed, monster?).
- bots.ts: CarefulBot. baseline.ts: shotKind 'none'.
- hunt.json noiseToHunter { audibleOnly: true, alwaysWithinM: 2 } and hunterHears.
- RoundResult.clips[].points = clipPoints.
- director.json phases.peakMaxS 42.

### Notes for the integrator

Nothing is committed.

Files changed this round:
- src/sim/camview.ts, params.ts, simcore.ts
- src/sim/ai/observe.ts, world.ts, mimic.ts
- src/sim/hidefilm.test.ts (rewritten)
- src/sim/reallevel.test.ts (the monster_in_room end-to-end test)
- src/sim/testing/propglb.ts (new; tests only, reads public/assets/models/props.glb via node:fs in the test)
- src/config/objectives.json (hideView), src/config/director.json (doc only)
- tools/rules/sim-config.mjs
The rest of the wave-3 sim work is as in the previous report.

Cleanup:
- My _tmp_sim_* probes are deleted from the repo root; copies are in C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-sim\fix2\probes.
- No probe or tmp files in src/.
- My Vite on 5302 is stopped (port free).

Evidence is in C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-sim\fix2:
- suite_final2.txt: the final full suite, 3 min 31 s
- hidefilm5.txt
- balance.txt
- base\long_rand_*.txt: the 100-round baselines
- pw_parity.mjs (browser parity and overlay pixel checks), parity_all.txt, parity_*.json, overlay_*.json
- pw_hide_after.txt and hide_*.png (the reviewer's harness re-run; counter, laundry and locker screenshots looked at)
- reel_spec.txt and pw-reel\ (client tests/reel.spec.ts, 2 passed)

Wiring for others:
1. The client's hide overlay is now also a Sim rule. If the client edits hiding.ts DRAW, hideView.overlays must follow (contract request: draw from it).
2. tests/reel.spec.ts passes unchanged, but its 'eye blocked' and 'opening blocked (Sim)' pre-filters reject spots the Sim can now film from.
3. The UI should take 'shot asked' from floorHasShot (finale).

Run commands:
- npx vitest run src/sim: about 3.5-15 min depending on load
- npx vitest run src/sim/hidefilm.test.ts: about 1 min; needs the level modules and props.glb, else NOT EXERCISED with the reason
- browser parity: start Vite on 5302, then node <scratchpad>/w3-sim/fix2/pw_parity.mjs <outDir> overlay|parity '<cases json>'

### deviations

- Wardrobe, suite_wardrobe and locker are closed to the camcorder by rule (hideView.props = []). This is a design call, not a pixel match. The client shows slivers: the louvres and the ajar door crack pass 12.5-16.6 % of rays geometrically, and in the browser 20-206 scored points per kind. A striped view between slats is not scored as a clip. The overlay slats and the 3D louvres have almost the same angular pitch, about 6.9 degrees, but are out of phase, so together they hide nearly everything straight ahead. Consequence: the monster_in_room shot can no longer be done from hiding in a guest room (wardrobes are closed; from under a bed only the feet show). Its end-to-end test now films standing with catches off (5/6), and the hidden twin films 0/6.
- Observers (the statue rule) are deliberately looser than the camcorder: they leave out only the own collision boxes, with no openings and no overlay. So a hidden player in a wardrobe freezes Mannequins it may see only between slats. This is conservative under DECISIONS 9 (no one ever sees one move).
- Simplifications in the hide-view model: - Table and bench legs are not modelled (counter_steel 1.2 %, laundry_table 0.7 %, sauna_bench 3.8 % of the GLB rays; in the browser 14 counter scored points). A point behind a 4 cm leg counts as seen. - The under_bed overlay's wavy skirt edge is a straight cut at v 0.42 (71 of 32768 pixels). - The linen gap is the polar form of the client's 48-segment polygon (247 of 32768 pixels).
- hideView.overlays copies the client's drawing code (src/client/player/hiding.ts DRAW) as data. No Node check can compare it with canvas code. It was checked pixel by pixel in the browser, with pw_parity.mjs in overlay mode. The Node test's overlay oracle is this same data; only the furniture part of that oracle (props.glb) is independent.
- A wider desk_office opening (the 3 cm slit in front of the end panel) passed the GLB oracle better but made 57 Sim-only points in the browser, so it was reverted. The browser is the reference.
- monster_in_room end-to-end test: the declared criterion was kept (at least 5/6), but the filmer changed from hidden in the wardrobe to standing at its exit, with catches off. That keeps it a check of the scoring path. A survival rate is a balance question (CarefulBot).
- Carried over: rules.hideViewPortFrac is kept only for tests/reel.spec.ts; the finale's no-shot marker is params.none = 1 with a placeholder kind; peakMaxS 35 -> 42 is the only balance number changed this wave; long tests default to smaller sizes (SIM_LONG=1 for the full ones); the elevator trigger test counts Director.shotTriggers.
- hunt.json gained _minPlayers / minPlayers (DECISIONS 14) from the net workstream, in a sim-owned file. Accepted as is, untouched; net/session.ts reads it.

### contractRequests

- Architect (design decision), wardrobes and lockers as filming spots. Should the camcorder film from a wardrobe, suite wardrobe or locker? - Now: closed by rule. The client shows slats and slivers. - If yes, the client must make the louvres see-through for real: align the overlay slats with the 3D louvres, or drop one of the two. Today they have almost the same angular pitch but are out of phase. Then I add striped openings for them in hideView.props. - Related: from under a bed only the feet show, and clips need the head or chest (objectives.json shotEval.monsterPointsFrac 0.9 / 0.6). 'Feet walking past the bed' as a clip would be a scoring-rule change.
- Client, src/client/player/hiding.ts: draw the hide overlays from objectives.json hideView.overlays (rects, ellipses, overlayFit), so there is one source. Or move that block to client.json and I read it there, as with camera.fovCamcorder. Until then, after any overlay edit, re-run the browser pixel check (pw_parity.mjs overlay mode).
- Client, tests/reel.spec.ts: - Drop the hideViewPortFrac pre-filter ('opening blocked (Sim)') and its plain 'eye blocked' check. - Ask the Sim instead: camview.camView(sim.camPose(p), point, sim.collision).inView, which is importable in the page as /src/sim/camview.ts. After that I remove rules.hideViewPortFrac. The spec passes today.
- UI / architect: the debrief prints 'debrief.shot.missed' for a lost finale round, because nothing sets models.ts shotAsked. Either set shotAsked = floorHasShot(start.floor) (src/sim/objective.ts export), or add RoundResult.shotAsked to types.ts and I fill it. RoundResult.finale is set only when the true ending completes, so it cannot be used.
- types.ts (carried over): an explicit no-shot flag, ObjectiveState.shot.none?: true or a ShotKind 'none'. It replaces the params.none marker; hasShot() is the only place to change.
- docs/API.md and SPEC.md, please document: - camview: CamPose.hide / HideFrame / OverlayMask / overlayCovers / ownExitT (CamPose.own and losFrom are gone) - SurvivorView.hide; observe.eyeSees; params.HIDE_VIEW; objectives.json hideView - testing/propglb.ts and the hidefilm.test.ts oracles - the rule that wardrobes, suite wardrobes and lockers are closed to the camcorder, and that observers are conservative - carried over from the previous report: hasShot/floorHasShot, levelSpawnPoints, buildLevel/realLevel with the monster, hunt.json noiseToHunter, RoundResult.clips[].points, peakMaxS 42, CarefulBot and reallevel.balance.test.ts, (a2) no longer KNOWN FAIL
- Level (FYI): world collision does not match what is drawn in two places the parity sweep found. Neither is hide-specific; both affect the camcorder everywhere. - lobby/9101: a drawn wood_dark object about 2.5 m from linen_cart hide:42 has no collision box, so the Sim films through it (12 scored points). - In front of the office desks' knee hole, a collision box (probably the chair) blocks where the client shows gaps (39 scored points).

### openIssues

- Design (see the decision request): with closed wardrobes, filming from hiding is only possible from desks, counters, tables, the reception desk, the bar counter and the linen cart. In guest rooms the monster_in_room shot has to be filmed in the open, and stepping out of the wardrobe next to the incoming monster got caught 0/6 (bot, catches on). The playtest should say whether that shot is too hard.
- The overlay data is a hand copy of client code. A change to hiding.ts diverges silently until the browser pixel check is re-run: pw_parity.mjs overlay mode, script in the scratchpad.
- A hidden player in a wardrobe freezes Mannequins it may see only between slats (conservative observers). This may make wardrobes strong against Mannequins in hunt and co-op; the baseline moved only slightly (catches 3.61 -> 3.65).
- NOT EXERCISED in the browser: hidden observers and the Guest face trigger (SimCore on real levels only), and the hunter noise filter (Sim level only, by me and the reviewer).
- Carried over: - These are bot numbers, not a verdict: CarefulBot knows the monster's position and never revives. - careful solo 28 %, in the lower half of the band and moving with the generator. Re-run `SIM_LONG=1 npx vitest run src/sim/reallevel.balance.test.ts` after level changes. - The scripted hunter beats random bots 9-10/10; hunt is not measured against careful survivors. - Mannequin reel JSON KNOWN FAIL: about 520 KB against 400 KB.

## net

### API

session.ts
- HostCore drains the Sim's events after every intent, action and player leaving (input() -> pump(): drain, flush, and if the Sim ended, send the last snapshot and markEnded). Every tick also drains, including ticks that step nothing (paused, ended). A Sim exception on one input is logged and counted in HostStats.inputErrors; the round goes on. A throw in drainEvents/snapshot inside pump() is still sim_failed.
- RoundResult.reelStartAt is stamped on every roundEnd: the host clock at the end + tuning.round.endScreenDelayS + net.json reelStartMarginS (solo: no margin). The end clock is taken once with clockS(now), so there is no jump. After the end, clockS() runs on in wall time from there (wave 2 froze it).
- LobbyState.players[i].inRound = (a round exists) && slot.inRound. It is always a boolean.
- hostStart refuses a hunt round when connected players < hunt.json minPlayers: an 'error' event { code: 'hunt_needs_players', detail }, console.warn, HostStats.huntRefused++. Nothing starts and a debrief is left alone. The check runs before the Sim module is loaded, so a queued start is refused at once.
- Silence tolerance:
  - Host: a tick that comes >= net.json stallCreditS (1.5 s) after the previous one credits the gap to every slot's lastHeard (and to pending hellos). A slot that has not sent an intent since roundStart (Slot.loading) is dropped only after loadSilenceS (30 s), otherwise after pingTimeoutS - heartbeatCheckS.
  - Client: a heartbeat >= stallCreditS late credits the gap. The client tolerates host silence up to loadSilenceS while the host's own game loads, from roundStart until a pong says loaded.
- HostStats gains eventsBetweenSteps, inputErrors, stalls, stallMsMax, huntRefused. NetStats gains stalls, stallMsMax, hostLoading, clockJumps (client side).
protocol.ts
- NetErrorCode and NET_ERROR_CODES gain 'hunt_needs_players'.
- HostMsg pong gains l: boolean (the host's own player has not sent an intent this round yet).
codec.ts
- pong is ['po', c, s, k, l?1:0] (5 elements; 4 is rejected).
- MonsterSnap.disguise travels as [outfit, name] or [outfit, name, of]. 'of' uses player-id encoding; it was dropped before.
- decLobby checks that each player is an object with a string id and an optional boolean inRound.
clock.ts
- new ClockSync(size, rttSlackMs = 20, jumpMs = 100). The estimate is the median offset of the samples whose round trip is at most rttSlackMs over the window's smallest, so late pongs are left out.
- A good sample more than jumpMs off the estimate restarts the window (the host clock jumped). ClockSync.jumps counts these restarts.
net.json
- New keys: stallCreditS 1.5, loadSilenceS 30, clockRttSlackMs 20, clockJumpMs 100, reelStartMarginS 1.5. Each has a _doc.
- wireRev 2 -> 3. PROTOCOL_VERSION is now 0.0.1+1du9q4p (was 0.0.1+1tvdfn4).
hunt.json: root minPlayers: 2 (with _minPlayers doc).
testing.ts: FakeSimOptions.endOnHit (a 'hit' action ends the round inside applyAction with caught + downed + phase ended + roundEnd), endOnLastLeave; FakeSim.endNow() ends the round outside any call.
sandbox/e2e
- Sandbox URL params ?blockOnStartMs=N&blockId=pK|all (that page's main thread is busy for N ms when its roundStart arrives).
- New sandbox fields: box.blocks, and box.reelStart {startAt, predicted, fired, leadMs}.
- New e2e scenarios: 'stall' (5 cases) and 'reelsync' (4 cases). Env vars: NET_STALL_ONLY, NET_NO_PEER, NET_REELSYNC_MAX_MS.

### Notes for the integrator

Nothing is committed or pushed. No server or probe of mine is left running (port 5301 is free). The repo holds no _tmp_ file of mine. Plants ran in a scratch copy; its junctions were removed with rmdir (targets intact).

To rerun:
- Unit tests and plants: npx vitest run src/net; node src/net/tools/plant.mjs. Run plants only in a copy: they mutate src/net in place.
- Net e2e: start npx vite --config tests/vite.e2e.config.ts --port 5301 --strictPort --bypass-lock (restart after edits; it does not watch). Then NET_BASE=http://localhost:5301/sandbox/net.html node src/net/tools/e2e.mjs stall|reelsync|all.

Before/after for the stall item is the 'stall' scenario. The sandbox ?blockOnStartMs block is the plant: on the old code, 12 s blocks fail 9 checks.

The architect's tick() patch is kept and extended. input() now sends at once whatever an intent, action or leaving raised. The tick's between-steps drain stays as the backstop, and ended/paused ticks drain too. Plants prove each layer.

The client already starts the reel from reelStartAt (with seek for late pages). Its coop.spec measured 7.5 ms and 1.2 ms spreads in the game.

For the playtest: a slow laptop loading a round no longer gets anyone kicked, up to 30 s of continuous block (was 7.75 s).

### deviations

- Wire change beyond the assignment: MonsterSnap.disguise.of (new in types.ts) travels as a third disguise element; until now the codec dropped it silently. Together with the pong loading flag this bumps net.json wireRev 2 -> 3. PROTOCOL_VERSION is 0.0.1+1du9q4p.
- After the round ends, the host clock runs on in wall time from where it was (wave 2 froze it). Without this no client could reach reelStartAt. reelStartAt's base is that continuous end clock, not steps*DT.
- Heartbeat tolerance uses both mechanisms: a page's own stall (heartbeat or tick gap >= stallCreditS 1.5 s) is nobody's silence, and a loading peer gets loadSilenceS (30 s). A player loads until its first intent; the host until a pong says its own player has sent an intent. Consequence: a crash during loading is detected after 30 s instead of 7.75 s, and a dead peer is detected later by the length of the page's own stall.
- ClockSync rewritten: round-trip filter (clockRttSlackMs) and window restart on a host clock jump (clockJumpMs). Measured need: a reel start 600 ms off after a host hitch.
- A Sim exception in applyIntent / applyAction / playerLeft is caught, logged and counted (inputErrors); the round continues. Before, it escaped into the transport handler.
- src/net/session.test.ts: one line added (the host sends an intent), because the 'host vanishes' test now needs the host's game to count as loaded.
- The task's planted 6 s block did NOT reproduce host_left on the old code; failures start above the 7.75 s timeout. The e2e uses 6 s and 12 s blocks.
- A ping on receiving roundEnd was tried and removed: no check could catch it.
- Hunt grab 10/10 was measured with a probe script (archived at C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-net\grab_probe.mjs), not hunt.spec (tests/** is the client's).

### contractRequests

- client (src/main.ts onNetError): handle 'hunt_needs_players' as a toast that keeps the lobby or debrief. Today it goes to showError, whose button leaves for the menu, so a host pressing 'again' in Hunt after a player left would lose the room. The ui strings err.hunt_needs_players(.title) already exist.
- ui (src/ui/screens/lobby.ts canStart): read hunt.json minPlayers instead of ui.json lobby.huntMinPlayers (one number, two sources). LobbyState.players[i].inRound is now always a boolean; playingNow() can rely on it.
- sim (src/sim/ai/mimic.ts snapshot): add disguise.of = this.disguiseOf if the client should know whose look the Guest wears. net now carries it.
- architect (docs/API.md): add NetStats stalls, stallMsMax, hostLoading, clockJumps; pong l flag; net.json stallCreditS, loadSilenceS, clockRttSlackMs, clockJumpMs, reelStartMarginS, wireRev 3; PROTOCOL_VERSION 0.0.1+1du9q4p; MonsterSnap.disguise.of on the wire; ClockSync(size, rttSlackMs, jumpMs). HostStats, the reelStartAt rule and hunt_needs_players are already documented as built.
- client (tests): coop.spec 'no reel plays on p3' is now timing-dependent, because the reel waits for reelStartAt and a 2-clip reel had finished at the check (playing false, framesDrawn 553). Check reel().sync / framesDrawn > 0 instead. hunt.spec arrival test: under load the pages were ready at sim 11.9-18.0 s of the 20 s arrival, so it was NOT EXERCISED. coop.spec gives the first page only 30 s for a join code, which a cold dev server under load exceeded.

### openIssues

- coop.spec / hunt.spec are not green 3/3; none of the failures is traced to net:
- (a) coop: p3's 10 revive clicks sent 0 actions (GameClient.action never called; client input path); intermittent, run 1 only.
- (b) coop: the reel had already finished at the check (test timing).
- (c) coop: cold dev server, no join code in 30 s.
- (d) hunt test 1: 0 noise events with the old spec (DECISIONS 13 noiseToHunter). The client's new spec passed with 8 and 6 events.
- (e) hunt test 1: bell 'left 0 s' in run 4, 43.03 s in run 3. The hunter is the host, so its action uses an in-process link that cannot lose it.
- (f) mannequins: the body stayed observed after the survivor looked away (run 1; sim).
- (g) arrival/E: pages ready late in the 20 s arrival under load.
- reellost_peer 'tab close' failed in 1 of 4 runs. The host tab closed while 2 of 3 players were still receiving a 1.1 MB packed reel; both the WebRTC close and the broker farewell were lost or late, so the heartbeat caught it at 7.66-8.06 s. The other runs took 5-102 ms. This path was not changed in wave 3.
- A host or player that crashes while loading a round is detected after loadSilenceS (30 s), not 7.75 s.
- Nothing ran over the internet beyond PeerJS on one machine (reel-start sync there: 4.8 ms). reelStartMarginS 1.5 s covers reels up to about 0.85 s of transfer at 5 Mbit/s; later pages catch up by seeking (client.json reel.syncMaxLateS).
- transport.test.ts is load-sensitive: it failed once at exactly 30 events under parallel load and passed 3/3 alone.

## render

### API

flashlight.ts
- NEW `export interface FlashlightGear { intensityMult: number; rangeMult: number }`
- NEW `Flashlight.setGear(g: Partial<FlashlightGear>): void`. Each multiplier is clamped to render.json flashlight.gearRange [0.5, 2.0]. A missing or non-finite value counts as 1.
  - intensityMult scales light.intensity (tuning intensity or remoteIntensity × gear × flicker × battery) and the volumetric cone's uIntensity.
  - rangeMult scales light.distance (opts.distance × rangeMult). three's SpotLightShadow takes the shadow-camera far plane from the distance, so it follows. It also scales the volumetric cone length (uLength and a uniform scale); the floor cut is computed on the longer cone.
  - Angle and cookie do not change. The Sim's beam (observe.ts BEAM_HALF from tuning angleDeg) does not change with gear, and the drawn beam must not promise more than the Sim does.
  - Values only: no castShadow, map or light-count change, so no recompile. It is safe to call at any time, e.g. when a remote slot passes to another player.
- NEW `get gear(): Readonly<FlashlightGear>` returns one object, updated in place.
- `level` is unchanged (0..1, on × flicker × battery). Gear never enters it.
- It works the same on LightPool.local and LightPool.remote(0..2). The client's src/client/gear.ts setFlashGear (duck-typed `setGear`) already matches this signature.

noiseRings.ts
- NEW `export const NOISE_RING_LIFE_S: number` (= render.json noiseRings.lifeS), the single owner.
- NoiseRingsOptions no longer has `lifeS`; only `capacity?` is left. `NoiseRings.lifeS` is always render.json's value; an override passed through a cast is ignored.

render.json
- NEW flashlight.gearRange [0.5, 2.0] plus a `_gear` doc.
- renderer.exposure 1.4 → 1.6.
- lights.fixtureIntensityScale 1.0 → 0.85.
- water.roughness 0.16 → 0.18.
- water.normalScale 1.0 → 0.55.

### Notes for the integrator

Scratchpad (not in the repo): C:/Users/George/AppData/Local/Temp/claude/s/481515572416/scratchpad/w3-render/
- Before sheets: look_before/sheet_<floor>_<quality>.png (18).
- In-page before/after pairs: ab_w3/pairs_{lobby_medium,pool_medium,pool_low,basement_medium,finale_high}.png, numbers in ab_w3/ab_*.json.
- Water zoom: pair_water_zoom.png.
- Sweeps: sweep/sheet_*.png.
- Perf trace: tex_trace_lobby_low.json, tex_trace_pool_{low,high}.json, profile_lobby_low_before.{json,cpuprofile}.
- Gear: gear_{high,low}.json and gear_high_{plain,strong}.png.
- Probe scripts: tex_trace.mjs, profile.mjs, gear_programs.mjs, look.mjs, ab_look.mjs, sweep.mjs.

Notes:
- The e2e Vite config ignores file watching, so restart the server after any render.json edit before measuring.
- The look pass found two things outside render, both reported to level: the clipped «ΑΛΚΥΟΝΙΣ ΜΠΙΤΣ» sign (already on their list), and the first-person arms and flashlight drawn as dark unlit silhouettes in dark rooms (penthouse/basement/finale shots), which the client's task 6 also covers.
- Nothing committed.

### deviations

- Hunter vision in the look pass is not a real 2-player hunt round. Inside a solo round I called post.setHunterVision(true) and held the camcorder so the game turns IR on; the own flashlight was off; LightPool.remote(0) sat on a dummy 9 m ahead as a survivor's beam. It is the same post and IR pipeline, but not the hunter's body or camera height.
- Before/after for the look pass uses in-page A/B (old render.json values set at runtime vs new, plus a second old shot as the noise floor) rather than screenshots from two builds. The level changed seed 4242's layout during my run, so cross-build pairs showed other rooms.
- In-page A/B after-pairs were not run for rooms, penthouse and finale at Medium, or for lobby/rooms/basement/penthouse at Low/High. Before sheets exist for all 18 floor × quality runs. The value changes are global (exposure, fixture scale, water), and the five measured runs behave the same way.
- Cookie, spill angle, bloom, NV, hunter, downed, proximity and fog colour numbers are unchanged. Sweeps showed no measurable or visible gain from them; bloom already meets its criterion.

### contractRequests

- tuning.json (architect): equipment.flashlight.intensity 34 → 48 and remoteIntensity 26 → 36 (×1.4). This is the only lever that lifts the beam without lifting lit rooms. Measured with setGear(1.4): finale lobby beam centre 3.88 → 5.97 (7.11 with the new exposure); near wall 36.8 → 46.8 with clip 0%; lobby lounge 2.0 → ~3.2. Rooms lit by fixtures and unlit rooms are unchanged. Optional: big rooms at 10 m or more stay dark anyway (inverse square, fog and dark materials).
- ui (unlocks.json): flashIntensityMult and flashRangeMult can go into availability.effectsApplied. Flashlight.setGear exists and is wired by the client: gear.ts setFlashGear in game.ts for the local flashlight (~l.329), the remotes (~l.369 and l.1280 for the guest lamp), and reel.ts ~l.316. Programs are stable: 28/28 on High, 23/23 on Low.
- docs/API.md render section: Flashlight.setGear / gear / FlashlightGear, NOISE_RING_LIFE_S, NoiseRingsOptions without lifeS, render.json flashlight.gearRange.
- level (perf, task 3), exact cause: three's BatchedMesh._updateDrawParameters re-uploads _indirectTexture on every pass of every BatchedMesh, because view.ts (~l.1102–1104) sets perObjectFrustumCulled = true + sortObjects = true + setCustomSort(cullSort). Measured on Low: 56 uploads/frame in the main pass + 41 in the flashlight shadow pass + 3 transparent, for 75 BatchedMeshes (59 cast). In total 114 texSubImage2D + 456 texParameteri per frame; that path costs ≈ 1.64 ms of an 8.0 ms frame. - The shadow map renders BEFORE the main pass (WebGLRenderer.render), so a shadow pass that reuses the view list sees last frame's list. - Options: (1) cull once on camera or cell change with setVisibleAt and turn perObjectFrustumCulled/sortObjects off. _visibilityChanged then gives one upload per change, and both passes early-out. - (2) Override onBeforeShadow to keep the main list. This has a one-frame lag; the flashlight frustum is the view frustum plus about 0.3 m. - (3) Fewer batches, or castShadow only where the flashlight needs it. - One noisy in-page sketch of (2) with a 4-frame list: mean 7.46 ms vs 8.08/8.44 ms. Indicative only: shared-load runs had withheld windows.
- level (look): the basement's lit rooms are 2–4× brighter than other floors: mean 106–142 luma vs lobby/pool lit 10–45. Causes: fluo 13 cd, up to 5 pool lights in one room on Medium (7 on High), pale walls and a white ceiling. The fluo tubes themselves do not glow because their emissive stays under the bloom threshold of 1.6 HDR. Consider floors.json fixtures.fluo.intensity ~8–9 or fewer working tubes, and a stronger fluo_tube emissive.
- level (ambient calibration): renderer.exposure is now 1.6 (was 1.4), so ambient-lit pixels are ×1.14 in linear. Measured unlit rooms with the flashlight off: 0.46→0.52, 0.52→0.59, 0.63→0.68 mean luma, all still under the 3–8 target. Measure view.ambient with the new render.json.
- client (minor): debug/overlay.ts imports render.json directly. render.json's _doc says it is read only through src/render/*.ts; use `import { NOISE_RING_LIFE_S } from '../render/noiseRings'`.

### openIssues

- Beam in big rooms: FAIL. Lobby lounge beam centre 4.97 → 6.03 luma at Medium, finale lobby 6.2 → 7.5 at High; target is 'reads clearly'. In small and medium rooms it PASSES: centre 22–54. The remedy is outside render (the tuning intensity request above).
- Water: improved but not perfect. Under the beam the highlights now form ripple streaks; scattered single specks remain at Low (pixelRatio 0.5). Water on the pool floor reads as dark teal with ripples; there is no environment reflection (that would need a planar or cube reflection, a cost decision).
- Hunter vision and downed are LOOKED only: hunter via the solo approximation; downed and proximity are animated, so A/B pairs are not comparable. NOT EXERCISED: hunt-mode noise rings in a real 2+ player round, on my side.
- The perf fix itself is the level workstream's (BatchedMesh in view.ts). Render-owned code has no per-frame texture uploads. Frame-time numbers were taken on a shared machine (CPU load 11–54%, other agents' browsers on the same Intel GPU).

## ui

### API

NEW THIS ROUND (fixes for the review)
src/ui/hud.ts
  Hud.wake(nowS = performance.now()/1000): void   // NEW. Touches all four faders (objective, time, torch cells, carried items) and ticks them. Every faded line comes back and fades again after its hold.
src/ui/ui.ts (no signature changes)
  - UI.hud(model): while a screen is open over the round (this.current: pause, settings ...), it calls hudView.wake() every frame, so the fade clocks do not run under a screen.
  - UI.closeScreen(): if a screen (or the parked lobby) was open, it calls hudView?.wake(). The lines are up when the player looks at the round again.
  - The note reader's onOpenChange(false) calls hudView?.wake(). The reader does not hold the fades while it is up, because the round runs behind it; putting the note down brings the lines back.
src/ui/screens/debrief.ts
  export function shotLineKey(m: Pick<DebriefModel,'shotAsked'|'shotDone'|'outcome'>): string | null   // NEW (pure). Returns null for shotAsked === false or outcome 'finale_complete'. Otherwise 'debrief.shot.done' or 'debrief.shot.missed'. DebriefScreen uses it.
src/ui/screens/menus.ts
  errorScreen default params: { max: NET.maxPlayers, min: HUNT_MIN_PLAYERS, ...params }   // CHANGED: + min (hunt.json minPlayers)
Strings: err.hunt_needs_players = «Το Κυνήγι θέλει τουλάχιστον {min} παίκτες.» (CHANGED: was the word «δύο»). The error screen fills {min}.
CSS: `.es-root.is-cam .es-flash:not(.is-low) { visibility: hidden }`. With the camcorder up, a dying torch's blinking cells stay visible. Before, the cells were hidden whatever the battery.
Sandbox: debrief accepts &shot=missed (shotDone false) and &shot=none (shotAsked false).
tools/rules/ui-hunt.mjs: err.hunt_needs_players must carry exactly {min}, and lobby.hunt_min exactly {n}. The selftest gains a plant: the minimum written as a word.

UNCHANGED FROM THE PREVIOUS REPORT
src/ui/hud.ts
  export function fadedAt(nowS, lastChangeS, holdS, pinned): boolean
  export class Fader { constructor(node); pinned; touch(nowS); tick(nowS, holdS) }
  Bar.set(v01): boolean; ObjectiveList.update(lines): boolean
  Hud.update(m, nowS?): objective, time, torch cells and carried items fade after ui.json hud.fade.
    - Holds: objective objectiveHoldS 10 s, the others holdS 6 s. Fade-out outS 1.6 s, fade-in inS 0.3 s.
    - The time is pinned in the last timerWarnBelowS seconds and while the hotel closes.
    - The cells are pinned while the battery flickers.
  Hud.reveal(nowS?): cells and carried items, called by the scoreboard.
  Hud.keyOf; Hud.keysChanged(); HunterView(keyOf) and keysChanged().
src/ui/catalog.ts
  boundKey(action)
  hunterHints(kind, keyOf = boundKey): an entry without "field" shows for every monster; keyAction fills {key}.
src/ui/ui.ts: scoreboard() calls hud.reveal(). A settings save rebuilds HUD lines that name a key.
src/ui/screens/debrief.ts: reelCaption shows Math.round(ClipRef.points), or ui.reel.caption_nopoints. clipPoints() was removed.
src/ui/models.ts: DebriefModel.shotAsked?: boolean
src/ui/screens/lobby.ts: playingNow(lobby, p) reads only the per-slot inRound flag. HUNT_MIN_PLAYERS = hunt.json minPlayers.
ui.json:
  - + hud.fade { holdS 6, objectiveHoldS 10, inS 0.3, outS 1.6 }
  - hunt.hints + { key: 'ui.hunt.hint.use', keyAction: 'use' }
  - lobby.huntMinPlayers removed
Strings: err.reel_lost(.title), err.hunt_needs_players.title, err.sim_failed(.title), ui.hunt.hint.use, ui.reel.caption_nopoints, lobby.hunt_min with {n}.
unlocks.json: effectsApplied + flashIntensityMult, flashRangeMult.

### Notes for the integrator

Wave 3, ui workstream: the review is resolved. One major and three minor issues are fixed, each checked with numbers and a plant that fails.

**What changed this round**
- **Major: empty HUD after the pause menu.**
  - A real round opens behind the pause menu. Reading it for more than the hold (6 s, or 10 s for the objective) used to return the player to a HUD with no objective, time or torch cells.
  - Now the fade clocks are held while any screen is over the round, and every line comes back when the screen closes or a note is put down (Hud.wake).
  - Measured on the real start path (menu, Μόνος, Ξεκίνα, no autostart) at 1280 and 1920: 6 of 6 PASS. After 12 s paused, Resume shows all three at 1. They fade again on schedule at 8.2 s and 12.2 s.
  - Settings visit and note reader: PASS. With wake planted empty: 4 of 6 FAIL, the same 0/0/0 the reviewer measured.
- **Minor: torch warning under the camcorder.** With the camcorder up, a dying torch's blinking cells stay visible (`.es-flash:not(.is-low)`). Real game 3 of 3; the old rule planted: FAIL.
- **Minor: shot line had no checks.** The debrief shot line is now a pure function, shotLineKey, with unit tests (plant caught) and a sandbox flag (&shot=none / &shot=missed), checked at 2 sizes.
- **Minor: Hunt minimum.**
  - err.hunt_needs_players now fills {min} from hunt.json minPlayers, as the lobby line does with {n}.
  - The ui-hunt rule enforces both placeholders (plants caught 1/2/1).
  - In the real game the error screen reads «Το Κυνήγι θέλει τουλάχιστον 2 παίκτες.».

**Unchanged from the first report:** the strings, ClipRef.points captions, the lobby inRound cards, the Hunt start limit, the strong flashlight (unlocks.json effectsApplied) and the HUD look and contrast work.

**Client changes still wanted** (see contractRequests):
1. Make hunt_needs_players a toast plus the lobby, not the error screen. The toast must pass { min }.
2. Pass shotAsked=false for the finale floor.

**Checks this round**
- tsc 0, eslint 0, vitest 56/56, rules OK, selftest OK.
- Sandbox sweep: 190 screens, 0 issues.
- Fade regression: 10/10. Its earlier failures were probe timing; it now schedules on the page clock.
- Lobby and error probe: 5/5.

**How to rerun**
1. Start Vite: run C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-ui\restart.ps1 (port 5306). Restart it after any edit.
2. Copy a script from C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-ui\fix\ (pause, camlow, sbx, rulecheck) or from C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-ui\ (fade, lobby, sweep, gear, hunter, look) to the repo root as _tmp_ui_<name>.mjs.
3. Run `node _tmp_ui_<name>.mjs`, then delete it.

Env options:
- pause: PLANT=1, PAUSE_S, SIZE=1920x1080.
- camlow and fade: PLANT=1.
- sweep: takes an output dir argument.

Expected results:
- pause: 6/6. With PLANT=1: 4 FAIL.
- camlow: 3/3. With PLANT=1: 1 FAIL.
- sbx: 9/9.
- fade: 10/10. With PLANT=1: 7 FAIL.
- lobby: 5/5.
- sweep: 190 screens, 0 issues.

I touched only ui-owned files. No commit, no push.

### deviations

- The fades are held while a screen is over the round and all lines are woken when it closes. This combines the reviewer's two suggestions: - Every frame with a screen open, hud() touches all four faders. Closing a screen wakes them once more. - The note reader does not hold the fades while it is up, because the round runs on behind it and it is not a menu. Putting the note down wakes them. - While the pause menu is up, the objective and time are visible above its dim backdrop (looked at). That is by design: the player sees what they were doing.
- err.hunt_needs_players now shows the number as a digit filled from hunt.json minPlayers («…τουλάχιστον 2 παίκτες.»). The assignment's wording had the word «δύο». - Reason: one number in both places, matching lobby.hunt_min, which already uses a digit. The ui-hunt rule now enforces the placeholder. - The title «Λίγοι παίκτες για Κυνήγι» is unchanged.
- With the camcorder up, a dying torch's cells show outside the viewfinder frame, bottom-left, where the HUD always puts them. They are not moved inside the OSD.
- Carried over from the previous report: - The camcorder OSD text has no plate; it uses a black outline instead (edge contrast 4.99–17). - The objective and the time sit on a feathered plate. - Tab brings back only the cells and carried items. - The time's 'change' is the minute; the objective holds 10 s, the other lines 6 s. - playingNow reads only the per-slot flag. - The Hunt minimum lives only in hunt.json. - The caption has no number when ClipRef.points is missing. - err.sim_failed was added. - The torch cells are hidden under the camcorder, now except while the battery is dying.

### contractRequests

- client, src/main.ts onNetError: treat 'hunt_needs_players' as non-fatal (net documents that the session lives on). Show a toast and showLobby() instead of showError(). - The string now has {min}, so the toast must fill it: ui.toast(t('err.hunt_needs_players', { min: HUNT.minPlayers }), 'warn'). HUNT is hunt.json; HUNT_MIN_PLAYERS from src/ui/screens/lobby.ts also works. - Without the param the toast would show a raw '{min}'. The error screen fills it itself. - Measured: the host currently gets the full error screen, whose only exit is 'Πίσω στο μενού', and that closes the room.
- client, src/main.ts openDebrief: pass shotAsked: round.start.floor !== 'finale' (DebriefModel.shotAsked, optional). Without it, a lost finale round still prints «Το πλάνο δεν τραβήχτηκε.». The UI side (shotLineKey) is unit-tested and checked in the sandbox.
- client, tests: the HUD objective fades to opacity 0 after ui.json hud.fade.objectiveHoldS (10 s) without a change. Playwright's toBeVisible ignores opacity, so those checks no longer prove the text is on screen after 10 s. - To check what the player sees later, open the scoreboard (Tab: .es-board-obj) or raise the camcorder (.es-cam-obj). - Any screen over the round, and putting a note down, now brings the HUD lines back for their hold.
- docs/API.md, ui section (docs workstream / architect): - Hud.update(m, nowS?), Hud.reveal(), Hud.wake(), the fade behaviour (ui.json hud.fade), Fader, fadedAt. - UI wakes the HUD while a screen is open, when a screen closes and when a note is put down. UI.scoreboard reveals the cells and carried items. - DebriefModel.shotAsked? and debrief.shotLineKey(m). - errorScreen's default params now include {min} (hunt.json minPlayers) next to {max}. - catalog.boundKey and hunterHints(kind, keyOf?). - lobby.playingNow reads the per-slot flag only; HUNT_MIN_PLAYERS comes from hunt.json. - debrief.clipPoints was removed. - Strings: err.reel_lost, err.hunt_needs_players (with {min}), err.sim_failed, ui.hunt.hint.use, ui.reel.caption_nopoints.
- SPEC 'Where data lives': - ui.json gains hud.fade (holdS, objectiveHoldS, inS, outS). - The Hunt player minimum lives only in hunt.json minPlayers. The lobby line and the error screen fill it in; ui.json lobby.huntMinPlayers was removed.

### openIssues

- Real game NOT EXERCISED: shotAsked=false on a lost finale round. It needs the client's openDebrief change (contract request). Unit test and sandbox only.
- Camcorder OSD objective: median-background contrast 1.8–3.1 over bright night vision. That is a FAIL on that metric, by design; legibility comes from the black outline (edge contrast 4.99–17). If the owner finds it hard to read in play, the cheap fix is a faint dark band behind the OSD's top-left block.
- Note reader lines under the paper: edge contrast 4.74–4.75. Passes, with a small margin; unchanged from wave 2.
- Under the camcorder, the dying-torch cells are small: 120×18 px at 1280, outside the viewfinder frame. They blink in the warn colour. If playtesters miss them, they could move inside the frame next to the camcorder battery.
- Probe timing on a loaded machine: Node-side ready() polls can lag the page by several seconds. My fade probe now schedules on the page's own clock. Any other workstream timing HUD fades from Node should do the same.
- In headless Chromium the 'Συνέχεια' click got a real pointer lock. While locked, every later click lands on the spot where the lock was taken. A mid-round pause in a probe should release the lock (document.exitPointerLock()) rather than call showPause() while locked.
- The ending is still per client and a skip is local (wave-2 note, unchanged).

## client

### API

Changes in this fix round (everything in the previous report still holds):

ViewModel (src/client/player/viewmodel.ts):
- The self-light no longer writes the material emissive. Every hand and tool material is cloned once and gets a shader patch.
- NEW export patchLift(shader, u: LiftUniforms). It adds, after #include <emissivemap_fragment>: totalEmissiveRadiance += diffuseColor.rgb * (vmAmbient + vmBounce * clamp((dot(normal, normalize(vmSrc + vViewPosition)) + vmWrap) / (1 + vmWrap), 0, 1)).
- So the light uses the textured albedo (colour x map) and the mapped normal, never a flat colour.
- NEW export VM_LIFT_KEY 'es-vm-lift-1': the customProgramCacheKey of every lifted material.
- NEW export interface LiftUniforms { vmAmbient, vmBounce, vmSrc, vmWrap }.
- NEW readonly liftUniforms: one shared uniform set, so a single write per frame lights every material.
- NEW getter liftedMaterials (for tests).
- update(dt, {..., bounce?, bounceAt?: number | null}). bounceAt is the distance in metres to the lit spot. The bounce shines from (0, 0, -max(srcMinM, bounceAt) x scale) in view space.
- lift still reports ambient + bounce.
- useModels now frees the procedural stand-ins it replaces (they were leaked before).
- A material's own emissive is kept. Before, it was overwritten with colour x level.

GameClient (src/client/game.ts):
- Round.vmBounceAt (eased) and Round.vmBounceHit. beamBounce() records the hit distance (rayM when the ray hits nothing) and passes bounceAt to the viewmodel.

client.json:
- viewmodel.bounce gains srcMinM 0.75 (apparent metres) and wrap 0.4. Its _doc and viewmodel._ambientDoc were rewritten.

Tests:
- tests/monsters.spec.ts: NEW blockDiff(a, b, k = 8, q = 0.9). It takes 8x8 block means, then the mean of the top decile of block differences. The camcorder gates are now blockNoise < SEEN_BLOCK (20) and blockBody - blockNoise > SEEN_BLOCK. The eye gates are unchanged (mean over the box, SEEN 3; the Lady's bodyMax - noise < 1).
- tests/coop.spec.ts: for each page, serverNow - seekS - result.reelStartAt must be in [-0.005, 0.1] s. Every page's debrief must open before reelStartAt. The cross-page spread < 100 ms stays.
- tests/determinism.spec.ts: 336 cases.
  - generateLevel(f, s) for 6 floors x 22 seeds.
  - generateLevel(f, s, { monster: 'mannequins' }) for all 132.
  - clerk / pool_lady / guest214 for seeds 0, 42, 4242, 2^32-1 on every floor.
  - The 'mannequins' option must change at least one layout.

### Notes for the integrator

Nothing committed. Vite on 5304 and the load sampler are stopped. No client temp files are in the repo or in src/. The untracked src/net/session.wave3.test.ts, src/sim/hidefilm.test.ts, src/sim/reallevel.balance.test.ts, src/sim/testing/propglb.ts and src/ui/wave3.test.ts belong to other workstreams. src/client/gear.ts and src/client/gear.test.ts are the client's new files.

Evidence (all under C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-client):
- Bounce on/off frames and pairs: wash\. Key images: rooms-d0.3-before-pair.png, rooms-w04-pair.png, grid-d03.png, grid-medium.png, grid-medwash2.png.
- Look frames on all 6 floors, Low and Medium: look\after2\. Key images: grid-wall-low.png, grid-raise-low.png, raise-zoom.png, rev-cases.png, grid-medium-idle.png, grid-medium-side.png.
- Suite logs: pw-run8.txt to pw-run11.txt, plus plants in pw-plant-coop.txt and pw-mon-plant.txt.
- Load logs: load-run8.txt and load-run9.txt.
- Probes: probes\wash.mjs, look2.mjs, medwash2.mjs, blockmetric.mjs.

What changed for other workstreams:
- The viewmodel materials carry customProgramCacheKey 'es-vm-lift-1' and their own onBeforeCompile. Do not copy the world materials' patch onto them.
- monsters.spec now gates the camcorder with blockDiff. If a monster or post change moves those numbers, look at the 'block measure' lines.

### deviations

- The viewmodel bounce is a shader term on the hand and tool materials (onBeforeCompile and a shared uniform set), not an emissive colour. It adds one program variant per material parameter set at round start. Programs were checked as stable from round start through the camcorder raise on every floor, at Low and Medium.
- The bounce comes from the lit spot ahead, but never nearer than srcMinM (0.75 apparent metres). The tools are drawn scaled toward the eye: a wall at 0.3 m sits behind their apparent depth and would otherwise light them from behind.
- monsters.spec: the camcorder 'seen' gate now uses the grain-proof block measure (SEEN_BLOCK 20). The old mean-over-box camcorder numbers are still printed but no longer gated. The naked-eye gates, including the Lady's 'not seen', keep the mean over the box: no grain there, noise 0.00-0.01.
- The Medium/High wash-out of the hands near bright walls is left to render: it is bloom, measured above, and the bounce does not contribute to it.

### contractRequests

- render (playtest-relevant): at Medium/High, bloom veils the whole lower screen, the hands and tools included, whenever the beam lights a wall within about 0.5 m. Measured on the rooms floor, wall at 0.31 m, viewmodel region: mean 216.0 / sd 14.1 with bloom, 171.8 / 58.7 with the bloom luminance threshold raised to 99, 124.8 / 55.0 with the flashlight off. The client's bounce adds nothing there (158.3 vs 158.0). Suggestion: draw LAYER.VIEWMODEL after bloom, or clamp the beam's near-field HDR before the luminance pass (render.json bloom.threshold 1.6 is exceeded by the wall in the beam's near field). Frames: C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w3-client\wash\grid-medwash2.png and look\after2\grid-medium-side.png.
- docs/API.md: document ViewModel.patchLift, VM_LIFT_KEY, LiftUniforms, liftUniforms, liftedMaterials and update({ bounceAt }); the client.json keys viewmodel.bounce.srcMinM and viewmodel.bounce.wrap; the monsters.spec camcorder block measure (SEEN_BLOCK). Also everything listed in the previous report: client/gear.ts flashGear; GameClient.viewLook and lightClockOverride; ViewModel.raisedPose and lift; ReelPlayer.seek; App.reelPending, reelSync and endingMusic; UrlParams.gear; reel.sync*; viewmodel.raiseEasePow and camcorderViewAt; ES.holdLights; the ES debug hooks on Sim.test returning promises; ES.state().bodyYaw.
- ui: unlocks.json effectsApplied already lists flashIntensityMult and flashRangeMult. The client applies them through src/client/gear.ts, so no change is needed.

### openIssues

- Bloom at Medium/High whitens the hands and tools (and the lower screen) at bright walls within about 0.5 m. This is render's to fix (see contractRequests); the client cannot reach the post chain.
- The camcorder raise has no visible left forearm or sleeve: the left hand's fingers are on the camcorder's side, and the skin is close to the beige 'plastic_old' body. They read as one shape at pose 0.78-0.94 (look/after2/raise-zoom.png). The arm geometry and colours belong to characters (fparms) and kit (held.glb); pointing it out for the next look pass.
- The late-joiner autoReady path, the reel catch-up seek above 0.05 s and strong_flashlight on a remote beam in a real co-op round were exercised only by the reviewer's probes (their numbers in the review), not by a client test.
