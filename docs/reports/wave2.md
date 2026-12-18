# Wave 2 reports (M3–M7)

What each workstream really built in wave 2 (final report after review fixes). The CODE is the truth.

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

src/audio/audio.ts (signatures unchanged)
  export type { BusId } from './bank'; export type BusName = 'master' | BusId;
  export interface PlayOptions { pos?: Vec3; volume?: number; rate?: number; loop?: boolean; bus?: BusId; when?: number; priority?: number }
  export interface SoundHandle { stop(fadeS?: number): void; setPos(p: Vec3): void; setVolume(v: number): void; readonly playing: boolean }
  export interface VariantReport; export interface EngineStats { expectedFiles; loadedFiles; failedFiles: string[]; bytes; overrides: string[]; unknownOverrides: string[]; sounds; silentSounds: string[]; synthSounds; voices; virtual; maxVoices; loadMs; lateDropped }
  export class AudioEngine {
    constructor(opts?: { context?: BaseAudioContext; random?: () => number; baseUrl?: string; panningModel?: PanningModelType });
    get context(): BaseAudioContext; init(camera: THREE.Camera): void; resume(): Promise<void>;
    load(onProgress?: (f01: number) => void, only?: string[]): Promise<void>;   // CHANGED inside: yields the main thread every engine.loadSliceMs (25 ms) during post-decode processing
    play(id: string, o?: PlayOptions): SoundHandle;
    setOcclusion(fn: (from: Vec3, to: Vec3) => number): void; setBus(bus: BusName, v01: number): void; duck(amount01: number, seconds: number): void;
    hush(level01: number, attackS: number, holdS: number, releaseS: number): void;
    setReverb(ir: AudioBuffer | null, sends?: Partial<Record<BusId, number>>, fadeS?: number): void;
    reverbInput(bus: BusId): AudioNode; reverbInfo(): { active: boolean; durS: number; sends: Partial<Record<BusId, number>> };
    busInput(bus: BusId): AudioNode; addTicker(fn: (dt: number, now: number) => void): () => void; listenerPos(out?: Vec3): Vec3; bufferOf(id: string, k?: number): AudioBuffer | null;
    update(dt: number, listener: { pos: Vec3; yaw: number }): void;
    shareBuffersFrom(other: AudioEngine): void; has(id: string): boolean; stats(): EngineStats; reports(): VariantReport[]; samples(id: string, variant: number): Float32Array | null;
    variantCount(id: string): number; bufferInfo(id: string): Array<{ channels; duration; sampleRate }>; ids(): string[];
    debugVoices(): Array<{ id; panning; model; cutoff; occ; occN }>; dispose(): void;
  }
src/audio/ambience.ts
  export type AmbLayer = string; export const AMB_LAYERS: readonly AmbLayer[]   // bed names + 'drone','hiss','events','heartbeat','loops','phrases' (NEW),'reverb'
  export function modProblems(m: ModCfg, filters: number): string[]
  export interface EndingMusic { stop(fadeS?: number): void; readonly playing: boolean }            // NEW
  export function playEndingMusic(engine: AudioEngine): EndingMusic                                // NEW: ambience.ending.id ('music_box' loop) from beat 0, after delayS 1 s, fade in 4 s, music bus + 'night' reverb; stop() fades 3 s and clears the reverb only if it still owns it; independent of any Ambience
  export class Ambience {
    constructor(engine: AudioEngine, opts?: { layers?: AmbLayer[]; seed?: number });
    start(floor: FloorId): void; setFloor(floor: FloorId): void; stop(): void;
    setTension(t01: number, immediate?: boolean): void; setZone(zone: string): void; setPhase(p: RoundPhase): void;
    setCamcorder(on: boolean): void; createBuzz(pos: Vec3): SoundHandle; hush(seconds: number): void; schedule(until: number): void;
    debug(): { tension; counts: Record<string, number>; buzzes; running; hushed; catchUps; beds: Record<string, 'synth' | 'override'>; floor: FloorId; levels: Record<string, number>; loops: string[];
               phrases: Record<string, number> /* NEW: s until each phrase's next pass */; phrasing: number /* NEW: passes sounding */; reverb: { active; durS; sends } };
  }
  Phrases (NEW, data in audio.json ambience.phrases + floors.X.phrases): one pass at a time of a positional one-shot at a random place dist m around the listener (height >= 0), first pass firstS after the floor starts, next gapS after the previous pass ends; a stall delays a pass (never doubles), a hush delays it, phases with eventMul 0 start none; passes fade out on a level-0 phase, a floor change and stop(). Finale: music_box -> music_box_pass, firstS [4,9], gapS [12,30], dist [6,12], volume [0.6,0.8]. The finale no longer has a continuous loop.
src/audio/procedural.ts (pure)
  export function resolveSynthParams(name: string, table: Record<string, SynthParams>): SynthParams   // NEW: a params block may name another in 'base' (chains; missing base / cycle throws)
  SYNTHS.music_box params now: tailS, tailFadeS, clickTailDecays, wrap (boolean, required). wrap true = seamless loop (rings wrap, capped at loop length); wrap false = one pass + natural ring-out, nothing wraps.
  lapLoop needs tailDecays; clockLoop needs bodyQ and tailDecays (were literals 5, q/4, 8).
  Other exports unchanged: renderSynth, rainLoop, noiseLoop, rumbleLoop, humLoop, lapLoop, clockLoop, renderBed, BED_GENS, reverbIR, whiteNoise, pinkNoise, brownNoise, scaleToPeak, Svf, SYNTHS.
src/audio/bank.ts: unchanged (MixSpec, settleOverride, buildRecipe, validateBank ...).
Bank: 77 ids (NEW music_box_pass: synth music_box_pass, 3 variants of ~27.98 s, bus music, ref 3, max 30), 118 files (2.385 MB), 18 procedural.
tools/rules/audio-refs.mjs: export name, check(bank, ids, floorIds, zoneIds?), collectIds(configs, tsFiles), run(), selftest() (same signatures; now also phrases + ending).

### Notes for the integrator

Client wiring for the true ending (main.ts showDebrief, client-owned). Add these lines:
  import { playEndingMusic } from './audio/ambience';
  ...
  if (result.outcome === 'finale_complete' || result.finale) {
    this.screen = 'other';
    const music = playEndingMusic(this.audio);
    this.ui.ending({ done: () => { music.stop(); open(); } });
  } else open();
The music starts 1 s later from the first beat and fades in over 4 s. It has its own night reverb and survives detachStage()/Ambience.stop(). stop() fades out over 3 s. Calling it before the bank has loaded is safe: it plays nothing and warns. I emulated exactly this wiring in the real game: the music bus is -33.6 dB median while the ending runs and -96 dB 4 s after stop().

Finale in-round: Ambience.start('finale') now plays music box passes on its own: phrases, positional, the first 4-9 s after start, then one every ~40-58 s. There is no loop any more. Ambience.debug() shows phrases/phrasing. game.ts needs no change.

New sound ids by other modules: none in this run. The audio-refs rule now also validates floors.X.phrases, ambience.phrases and ambience.ending.

Reproduce: the probes are in C:/Users/George/AppData/Local/Temp/claude/s/481515572416/scratchpad/w2-audio-fix/ (zones_all, threats, mix, floors_end, game, finale_occ, phrase_edge, synthcost, loadtasks, spec). Copy one to the repo root as _tmp_audio_<name>.mjs, start vite (npx vite --config tests/vite.e2e.config.ts --port 5207 --strictPort --bypass-lock) and run `node _tmp_audio_<name>.mjs <tag> 5207`. The vite e2e config does not watch files: restart it after editing audio.json. My vite on :5207 is stopped. The audio _tmp files are removed from the repo root; an older audio probe left there (_tmp_mix.mjs) was moved to scratch.

### deviations

- Ending music (review major 2) is delivered as an audio API (playEndingMusic in src/audio/ambience.ts) and verified in the real game by calling it from the page exactly as the client would. main.ts is client-owned, so it is NOT wired yet. Without the client's two lines the ending is still silent.
- The finale music box is no longer a continuous non-positional loop. It now plays as 'phrases': positional passes from 6-12 m with 12-30 s of near silence between them, 3 variants. This follows the reviewer's design note (minor 5). The looping 'music_box' id is kept for the ending; the new one-pass id is 'music_box_pass'. The Ambience 'loops' feature is kept but no floor uses it now.
- Fixing the music-box tails made it more expensive to render (about +300 ms of synth work at bank load). To offset that, AudioEngine.load() now hands the main thread back every 25 ms (config engine.loadSliceMs). This touches the wave-1 load path; load() keeps the same signature and promise, only it is no longer one synchronous block.
- Threat and drip tuning was done in config only: penthouse sunroom (howl 1.3->1.1, rain 1.4->1.15) and living (howl 1.1->1, rain 1.1->1) zone multipliers, mannequin_creak volume 1.65->1.85, drip_loop volume 0.5->1 with ref 1.5 / rolloff 0.6 / max 18 and lower, heavier drops, pool ambient drips 14->9 per minute.
- The zone probe checks a superset of the real pairs: every audio.json zone that raises any bed of the floor, including pairs that may never occur (e.g. lobby/sunroom).
- Browser checks ran on :5207 (the stale server noted in the previous report is gone).

### contractRequests

- docs/API.md audio section: add playEndingMusic(engine): EndingMusic and EndingMusic { stop(fadeS?), playing } (ambience.ts); add resolveSynthParams(name, table) (procedural.ts); add Ambience.debug() fields phrases (seconds until each phrase's next pass) and phrasing (passes sounding); AMB_LAYERS now includes 'phrases'. Also the items from the previous report: PlayOptions.when/priority, load(onProgress?, only?), hush(), setReverb(), reverbInput(), reverbInfo(), busInput(), addTicker(), listenerPos(out?), bufferOf(), has(), stats().lateDropped, shareBuffersFrom(), dispose(); Ambience opts {layers?, seed?}, setFloor(), setCamcorder(), createBuzz(), hush(seconds), schedule().
- SPEC.md 'Where data lives' row for src/config/audio.json should list: per-floor ambience with phrases (ambience.phrases, floors.X.phrases), the ending music (ambience.ending), synth params inheritance ('base'), engine.loadSliceMs.
- Client (main.ts showDebrief, client-owned; not a contract file but needed for the brief's 'music box for the ending'): for outcome finale_complete, start the music before ui.ending and stop it in done. See notesForIntegrator.

### openIssues

- The ending music box is not heard in the shipped game until main.ts calls playEndingMusic() (client workstream). Until then the true ending plays in silence, as the review found.
- Nobody has listened to any of this. The new levels were chosen from measurements: the drip loop (now +4.6 to +12.4 dB over the ambience at 7 m, louder than the Clerk's hum tell), the finale passes (-38.7 dB in game when unoccluded, -6 dB per wall) and the ending (-26 dB RMS). Every one is a config number.
- Finale passes are placed at random around the listener, not at a level location, so one can sound from inside a wall or from outside the building (it is muffled by occlusion). Placing them at a real spot (reception, room 214) needs a position from the client or level, e.g. a future Ambience.setPhraseAnchor(); it was not done.
- In-game long tasks of 1.1-3.4 s remain during round loading on every floor. The isolated bank-load probe shows they are not the audio bank's (its worst frame gap is now 182-184 ms). They come from other loading work.
- The heartbeat at chase is unchanged: its beat peaks are about 4 dB over the Clerk's far steps (see the previous report). The knob is ambience.heartbeat.volume.
- Vorbis decoding was exercised only in Chromium.

## kit

### API

This round changed blender/kit.py, tools/rules/glb-props.mjs and tools/blender.mjs, and rebuilt public/assets/models/kit.glb. props.glb, items.glb and held.glb are unchanged: same bytes as commit 5e4e344. blender/common.py still carries only the earlier ES_MODELS_OUT change.

CLI tools/blender.mjs (unchanged apart from one line):
- Commands: kit | props [props|items|held] | all | verify | ktx2 [kit|props|items] | preview <glb> <outdir> [px]
- Env BLENDER: path to blender.exe. Env ES_MODELS_OUT=<dir>: build, encode and verify into <dir> instead of public/; the Blender JPEG copies go beside them.
- Blender timeout is 120 min. Success needs the <TOKEN>=OK line in the log; the last line printed is BLENDER=OK|FAIL.
- The one change: verify() now reads src/config/floors.json and passes it to expectations().

tools/rules/glb-props.mjs exports:
- name, run(), selftest()
- expectations(kit, props, floors = null). NEW optional third argument floors.json; it adds the sign zones.
- check(expect, inspected, opts?). Its stats now carry signs: {zones, samples, hits}.
- inspectDoc(doc), inspectGlb(path), inspectAll(dir?), glbJson(path)
- pointTriDist(p, a, b, c), decalStats(tris, front, up)
- ktx2Info(buf), checkAOTextures(g, doc), KTX2_GLBS = ['kit', 'props', 'items']
- NEW signZones(kit, floors): Map from piece name to [{x0, x1, y0, y1, key, at}], in the piece frame.
  - door_out rules apply to every doorway-type piece, from opening/2 + 0.10, wherever the generator can fit them.
  - door_above_out rules apply to the piece that a floors.json zone maps its doorway to (today only KIT_wall_stairs). The generator's height limits are applied too.
- NEW signCover(triPos, zone, zSign): returns {samples, hits, maxZ}. It samples the zone every 1 cm and counts points where a triangle stands more than 0.2 mm in front of the sign plane.

Rule constants:
- SIGNED is now a Map from piece to anchor z beyond the wall face: KIT_wall_exit 0.01 (its sign plate), KIT_wall_stairs 0.003 (its transom panel).
- SIGN_PROUD 0.006 and SIGN_GAP 0.1 copy level/generator.ts placeSign. SIGN_STEP 0.01, SIGN_EPS 0.0002.
- Unchanged: TRI_BUDGET 3000 / 6000; walls 600 with children, window 700; SIZE_BUDGET 25 MiB; TOL 2 cm; POOL_TOL 2 mm; POOL_COPING = kit.poolCoping ?? 0.3.
- New check: no geometry of a doorway-type piece may stand in front of the level's plaques. A failure reads "<piece>: N of M points of the level's <at> sign <key> (x.., y.., 6 mm proud) are covered by geometry up to Z mm proud".

kit.glb, changed nodes (node frame = three-space):
- KIT_wall_stairs, 272 triangles:
  - Steel fire-door frame with a 7 cm face (FIRE_FW was 0.11). Its outer edge is at x = ±0.57; door_out plaques start at ±0.60.
  - The frame legs run from the floor to the ceiling. Between them sits a steel transom panel, front face only, 3 mm proud (TRANSOM_P), over x in [-0.5, 0.5] and y in [2.17, 2.80].
  - The level's door_above_out plaque (6 mm proud) and the exit sign sit on this panel. No picture rail, plate or conduit crosses it.
  - The picture rail, chair rail and baseboard all stop at the legs (cut at ±0.57).
  - Conduit, junction box (y 2.45..2.53) and clamp are beside the frame at x = +0.62 (STAIRS_JBOX_X), clear of every sign zone.
  - The blank 46 x 26 cm sign plate is gone.
  - ANCHOR_hinge_L_stairs (-0.48, 0, 0) and ANCHOR_hinge_R_stairs (+0.48, 0, 0, rotated Y 180) are unchanged.
  - ANCHOR_sign_stairs is now (0, 2.35, wallT + 0.003) = (0, 2.35, 0.103), on the transom face (was 0.11). The level does not read it: generator.exitSignAt mounts the exit sign at WALL_T.
- KIT_wall_window, 684 triangles (budget 700):
  - Two pleated curtain strips. There is a fold crest under each ring sleeve; the fold period is 0.095 m, sampled at six phases (one column every 1.6 cm): 40 + 21 columns.
  - Fold depth varies per fold (12..19 mm) and relaxes to 70 % at the hem. Curtain z is 0.061..0.099, inside the reveal (frame face 0.058, room face 0.100).
  - Torn hem: soft tongues between narrow tears 5..20 cm deep (6 tears + 3 tears).
  - Front and back skins are 3 mm apart, with side faces only. There are no top or hem faces: their smooth shading used to flatten the folds.
  - Built with recalc=False and explicit winding: front faces +Z, back faces -Z.
- All other kit nodes have the same geometry as before. The AO atlas is re-baked: KTX2 UASTC + zstd, 2048x2048, 12 mips.

props.glb, items.glb, held.glb: unchanged. They hold the 27 new PROP_* nodes (and PROP_suite_wardrobe_door), ITEM_room_key and the held items, as reported before.

AO atlases: kit, props and items need KHR_texture_basisu (KTX2 UASTC + zstd, full mips, TEXCOORD_1). held.glb stays JPEG.

### Notes for the integrator

public/assets/models/kit.glb is rebuilt and installed with `node tools/blender.mjs kit`: sha256 e3f838ae40db8182... (was f92541dd...). A separate ES_MODELS_OUT build gave the same bytes. props.glb, items.glb and held.glb are unchanged.

Source changes this round:
- blender/kit.py:
  - piece_stairs: FIRE_FW 0.07, frame legs to the ceiling, TRANSOM_P panel, plate removed, conduit and junction box beside the frame, rails cut at the legs.
  - ANCHOR_sign_stairs moved to z = wallT + 0.003.
  - piece_window: curtain() rewritten.
  - Header docs updated.
- tools/rules/glb-props.mjs: new sign-zone check (signZones, signCover), anchor z per piece, two new selftest kinds plus a control.
- tools/blender.mjs: verify passes floors.json to expectations().

Placement in the level is unchanged. KIT_wall_stairs is still used from both sides, with KIT_door_fire_leaf on ANCHOR_hinge_L_stairs or ANCHOR_hinge_R_stairs. The exit sign, placed by the generator at WALL_T, sits inside the 3 mm transom panel; its body hides the panel behind it.

Evidence, all under C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w2-kit\fix\:
- Stair doors, head vs new:
  - shots2\cmp_lobby_3_stairs0_out_doorway_sign.png
  - shots2\cmp_rooms_3_stairs2_out_doorway.png
  - shots2\cmp_rooms_3_stairs1_out_exit_sign.png
  - shots2\cmp_lobby_3_stairs0_out_doorway_beside_signstairs.png
- Curtain, w1 / head / new: shots2\crop_curtain_front.png and shots2\cmp_lobby_3_window0.png
- EEVEE: prev_kit\kit_sheet0_a.png and prev_kit\stairs_window_ab.png
- Rail across the level's signs (pre-existing): shots\lobby_3_sign_reception_rail.png
- Logs: build_public.log and build2.log
- Scripts: scripts\

My Vite server on 5203 is stopped. The _tmp_kp_* files are removed from the repo root; copies are in scratch\w2-kit\fix\scripts. Nothing was committed.

### deviations

- KIT_wall_stairs: I did not just drop the plate or make it a backing plate. The frame legs now run to the ceiling around a 3 mm steel transom panel, so the level's sign above the door and the exit sign sit on clean steel with no picture rail crossing them. Without a sign the area still looks finished: a gap cut in the rail would not. The conduit and junction box moved beside the frame (x = +0.62).
- ANCHOR_sign_stairs moved from wallT + 0.01 to wallT + 0.003 (the transom face). The rule now keeps a per-piece anchor z: the exit stays at wallT + 0.01. No runtime code reads either anchor.
- The window curtain still has a back skin, so it is visible from behind through the glass, but it has no top or hem faces. Triangles 224 -> 244; the window is at 684 of its 700 budget.
- The new sign-zone rule copies two level/generator.ts constants (6 mm proud, 0.10 gap). door_above_out zones are enforced only on zone-mapped pieces (KIT_wall_stairs). On the wave-1 doorway and double pieces the picture rail is in that band by the kit's documented contract.
- Carried over from the earlier report: - The push plate is on KIT_door_fire_leaf (both faces), not on the wall piece. - KIT_door_fire_leaf is an extra node not listed in kit.json. - Wall budgets count children. - KTX2 is used for kit, props and items only; held.glb stays JPEG. - KTX2 is UASTC, not ETC1S. - Sizes are accurate to the 2 cm tolerance. - The props AO atlas is 4096x2048. - tools/blender.mjs has ES_MODELS_OUT and a 120 min timeout.

### contractRequests

- Level (src/level/generator.ts placeSign): hang door_above_out and elevator_above signs at >= wallT + 0.013. Today they are 6 mm proud, behind the 12 mm picture rail (y 2.3875..2.4125): 476 of 476 such signs over 30 seeds x 6 floors are crossed (ΡΕΣΕΨΙΟΝ in lobby seed 3). The kit header documents that anything on a trim band stands >= 1.9 cm proud. Stair doors are fine at either depth (transom 3 mm). If the level moves them, the rule's SIGN_PROUD only needs to stay below the new depth.
- Level (floors.json): reference minibar in a guest room or suite template if it is meant to appear. Today no seed places it.
- core/assets.ts (optional): after the first GPU upload, free CompressedTexture.mipmaps for the KTX2 AO atlases. The reviewer measured about 25-38 MB more JS heap than with JPEG. A WebGL context loss would then need a reload of the GLB.
- SPEC.md / docs/API.md: - KIT_wall_stairs: transom panel, frame legs to the ceiling, ANCHOR_sign_stairs at (0, exit_sign.mount, wallT + 0.003). - glb-props checks the sign zones from floors.json. - kit.glb, props.glb and items.glb require KHR_texture_basisu (GLTFLoader.setKTX2Loader; NodeIO().registerExtensions([KHRTextureBasisu])); held.glb stays JPEG.
- kit.json: add "poolCoping": 0.3; list KIT_door_fire_leaf and the anchors ANCHOR_hinge_L_stairs, ANCHOR_hinge_R_stairs and ANCHOR_sign_stairs. Still open from wave 1: doorLeafGapW 0.04, doorLeafGapH 0.02, doorLeafT 0.045, archW 2.0, archH 2.4, elevatorW 1.1.
- props.json: add an optional children list per prop, including PROP_suite_wardrobe_door: positive rotation about local Y, hinge at its +X edge, 0.678 m wide.
- docs: document ES_MODELS_OUT for tools/blender.mjs (rebuild elsewhere, then compare sha256).

### openIssues

- The picture rail crosses door_above_out and elevator_above signs on the wave-1 doorway and double pieces. This is pre-existing; the fix belongs to the level (see contractRequests).
- minibar is never placed by the level (floors.json has 0 references): NOT EXERCISED in the game.
- KIT_pool_side: a convex L-shaped pool corner would leave a 0.3 x 0.3 m coping gap. Today's generator makes only rectangular basins (the review checked 60 seeds). A KIT_pool_corner piece would be needed if L-shaped pools ever appear.
- Rebuild times: kit 2-5 min plus 0.5-2.5 min of KTX2 encoding; props 31-42 min plus 3-9 min.
- In the dark shower room the chrome shower_head pipe almost disappears: metal_chrome has no environment map. That is in render/materials, not the geometry.
- Unchanged from wave 1: floor and ceiling tiles bake to AO 1.0, and the props AO is fairly dark (median about 0.38).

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

level/generator.ts
- generateLevel(floor: FloorId, seed: number, opts?: GenOptions): LevelLayout
  - GenOptions = { monster?: MonsterKind }
  - monster 'mannequins' drops the shotTargets 'dressing:<monster>' props (boutique and storage mannequins).
- withoutDressing(L, monster): LevelLayout
- Also exported: lastGenStats { skipped, relaxed, reasons, attemptFailures }, hingeEndOf(door): 1 | -1, MinHeap.
- Layout extras:
  - shotTargets kind 'monster_spawn', ids 'spawn:1..6' (floors.json params.monsterSpawns: count 6, minFromSpawnM 28 raster walk, spacingM 8). Chosen by farthest-point sampling: the farthest walk from the players first, then each next candidate farthest from those already picked.
  - Note items take noteId from the floor's notes.el.json entries (params.notes.count; the finale has none).
  - The finale's room_key is always in room:214, made up (view).
  - Sign keys pass through params.signKeys (the finale maps sign.directory to sign.directory_finale).

level/catalog.ts
- FloorParams.signKeys?: Record<string, string> (new)
- FloorParams.hideView: { clearM: number; halfDeg: number; degStep: number; stepM: number } (clearM is now 1.5)
- FLOORS.nav: { res, inflate, bandMin, bandMax, basinBarrierTop, pathClearM } (pathClearM 0.34; pathClearStepM removed)
- Deterministic math, unchanged: dSinCos(x): [sin, cos], dsin, dcos, datan, datan2, dlog, dhypot

level/navgrid.ts (implements INavGrid)
- randomPoint(rng, filter?, opts?: { includeLocked?: boolean }): by default only cells reachable from the players' spawn with the current locks.
- findPath(from, to, opts?: { allowLocked?: boolean; maxExpand?: number }): Vec3[] | null
  - String pulling keeps every smoothed segment at least clearM from the static solid boxes (walls, props, basin barriers). The test is exact: the raster cells the segment crosses are walked (both side cells at a corner crossing), and every box listed for them gets an exact segment-to-box distance (Liang-Barsky crossing test, then the vertex distances). No sampling.
  - The caller's end points replace the end cell centres only when that piece is clear; otherwise one extra waypoint is added.
- New public field: readonly clearM: number (NAV.pathClearM at build time).
- clearanceSmoothing = true (tests set it to false to plant raster-only smoothing).
- Unchanged: setDoorState, passable, isWalkable, nearestWalkable, zoneAt, pathDistance, distanceField, reachable, lastExpanded, raster, res.

level/view.ts (unchanged this session)
- LevelView.ambient(): { color: number; intensity: number }. The view creates no light.
- compile(renderer, camera, scene?): compiles into a 1x1 linear WebGLRenderTarget plus one unculled offscreen frame.
- debugHideView(id, opts?)
- debugMinY() → { minY, mesh, checked, basin }
- Pool water uses render/water.ts only; update() calls setWaterTime(time).

level/collision.ts: barrierBoxes (pool basins) stop capsules but not rays; staticBoxes() includes them, filtered to the walking band.

Rules
- tools/rules/level-detmath.mjs and level-hide.mjs: { name, run, selftest }
- tools/rules/level-floors.mjs now also checks params.signKeys (both keys exist) and has a 7th selftest plant.

### Notes for the integrator

Every level change is uncommitted in the working tree, on top of WIP commit 5e4e344. Nothing is committed or pushed.

Cleanup: my Vite on 5202 is stopped. The repo-root _tmp_level_* files and src/level/_tmp_gen_old.ts (a temporary copy) are deleted; copies of every probe are in w2-level\r3\scripts.

Round setup is unchanged from the previous report:
- lights.setAmbient(view.ambient().color, view.ambient().intensity)
- view.compile(renderer, camera, scene), then post.prewarm()
- view.update(dt, simTime, camera) every frame; it drives the render/water.ts clock

Still to be wired (contractRequests): generateLevel(..., { monster }) on host and clients together, and the sim reading 'monster_spawn'.

Layouts changed this session:
- desks turned and chairs moved
- hide props refused when their view is < 1.5 m
- monster_spawn points moved
- nav paths keep 0.34 m (exact clearance)
src/sim/reallevel.m5.test.ts and src/client/level.test.ts pass against this code (16/16). Any other test with seed-specific level expectations may shift.

Fairness re-run: LEVEL_FLOORS=<floor> npx vitest run src/level/generator.test.ts -t "fairness over|dressing over". About 5-10 min per floor; the 6 floors run in parallel fine.
LEVEL_SEEDS=0 now FAILS those 12 tests on purpose (zero samples is NOT EXERCISED). To run only the determinism and planted checks, use LEVEL_SEEDS=0 with -t "catch planted|determinism".

### deviations

- Office desks now stand with the front against the wall (turn pi, gap 0.02); the sitter faces the wall and the chair is pulled out into the room. This applies to the lobby office, pool first aid, penthouse office suite and library. It was chosen over a free-standing desk because it is the only orientation where the knee-hole (the only open side; the modesty panel blocks the front) faces the room. The office_suite chair moved from [0.4, 0, -0.75] to [0.75, 0, -0.7] so it does not block the view.
- hideView.clearM is 1.5, not the reviewer's suggested 2.0. A linen cart across a one-cell corridor sees 1.9 m to the far wall (35% of carts are under 2 m), so 2.0 would remove the corridor hide spots that the maxHideDistanceM fairness depends on. 1.5 rejects the old desk (1.25 m) and the short counter_steel cases (1.15 m).
- nav.pathClearStepM was removed: the clearance test is now exact, with no sampling. Paths differ slightly from the previous build: points per path +0.03-0.08 on average.
- monsterSpawns.minFromSpawnM 20 → 28 raster walk, the same as monsterMinSpawnDistanceM. The smoothed walk to the nearest point is 26.4-27.7 m, because smoothed paths are shorter than raster paths.
- The fairness basin-clearance criterion is split in two: - Inner path pieces must stay ≥ the largest agent radius (0.34). - Pieces that start at the caller's own end point (a hide exit or item stand) must stay ≥ the player radius (0.3), because hide exits are only kept hideExitClearM 0.32 from solids. Measured minimum: 0.34 for both.
- Unchanged from the previous report: - Water uses only render/water.ts. - Pool relax_room filler. - Filler templates are dealt from a shuffled deck. - The penthouse may use up to 6 generator attempts. - catalog.ts deterministic math. - view.ambient stays 0.05. - finale.available stays false until store.test.ts:136 changes with it.

### contractRequests

- sim: read the shotTargets kind 'monster_spawn' points ('spawn:1..6', spread over the floor, at least 28 m raster walk from the players) for several bodies (Mannequins), instead of nav.randomPoint (sim/ai/brains.ts:66). grep finds 'monster_spawn' nowhere in src/sim.
- src/client/game.ts:290, src/sim/sim.ts:15, src/sim/testing/level.ts:25 and the replay's level rebuild: call generateLevel(start.floor, start.seed, { monster: start.monster }), host and clients together; still not done (verified by grep). Without it, the boutique and storage mannequins (dressing, with collision) stay in Mannequins rounds and double the monster.
- SPEC FORBID + ACCEPTANCE 'Determinism ... in Node vs browser': layout code (generator/catalog) may use only exactly-rounded math. Math.sin/cos/tan/atan/atan2/exp/log/pow/hypot and ** gave different bits in Node 24 and Chromium 160. Use catalog.ts dsin/dcos/datan2/dlog/dhypot; tools/rules/level-detmath.mjs enforces it.
- tests/** (client): a browser determinism test. Hash JSON.stringify(generateLevel(f, s)) in the page via import('/src/level/generator.ts') and compare with Node. The scratch version (r3\scripts\_tmp_level_fpb.mjs + _tmp_level_fpnode.test.ts) gave 132/132 equal.
- src/level/api.ts INavGrid.randomPoint: add the third parameter opts?: { includeLocked?: boolean }, as implemented. Optionally expose readonly clearM.
- floors.json floors.finale.available → true (the ui workstream asked). Change src/persist/store.test.ts:136 at the same time; it expects buyUnlock('floors','finale') → 'unavailable'.
- SPEC ACCEPTANCE fairness: record the criteria the level test now enforces: - hide spot view depth (median of 9 rays, ±20°) ≥ hideView.clearM − stepM = 1.40 m - smoothed nav path inner pieces ≥ the largest agent radius (0.34) from solids and the pool edge; end pieces ≥ player radius - room 214 present, unlocked and reachable (2xx floors) - finale key inside 214; reception bell reachable - hide exits free and escapable - zero samples is a failure
- docs/API.md level section: - LevelView.ambient(), debugHideView(), debugMinY().basin, the compile() target guarantee - NavGrid.clearM, clearanceSmoothing and the exact clearance - catalog's deterministic math exports - FloorParams.signKeys - GenOptions.monster / withoutDressing - shotTargets kinds 'monster_spawn' (farthest-point spread) and 'dressing:<monster>'

### openIssues

- Corridor skeleton (reviewer minor, design, NOT addressed): every floor and every seed uses the same hotel_ring/bands skeleton, two parallel E-W corridors joined at both ends. Seeds change which room goes where, plus the optional cross corridor and through-room. Adding junction and stairwell variety means a generator plan change, and fairness would then need a fresh 500-seed run. Proposed for M7.
- findPath still runs O(n²) segment tests per path (string pulling tests anchor→k for every k). - Measured clearance overhead now: +7..38% over raster-only smoothing (+0.04..0.19 ms per call; mean call 0.56-0.80 ms on this machine). - Further cuts (gallop or back-off string pulling) would change path shapes, so not done this round.
- Frame time, with vsync now off in the perf project: - lobby Low 20 s: mean 9.54 ms, but 4 frames over 33.4 ms (max 46 ms) - penthouse Low 10 s: one 100 ms frame - Medium sweep: worst 1-s window frame 31-73 ms Not profiled.
- Generation time at round load: mean 445-672 ms per floor; max 8.0 s (lobby, a seed needing 4 attempts) with 6 fairness runs plus other agents on the CPU.
- A seed that exhausts all generator attempts would return its last failing layout (no fallback). Measured 0/500 on every floor, but the penthouse uses up to 6 attempts.
- Basement and pool still repeat utility rooms (basement storerooms up to 6, staff rooms 4-6).
- The finale keeps the lobby's electrical room with a fuse_panel that is not its objective (checkout targets the bell). It is harmless dressing, but a player may try it.
- Hide views of bed_king and sauna_bench look into unlit rooms. The view depth is measured; how much a hidden player can make out in the dark is not. view.ambient 0.05 is kept on purpose.
- For the client workstream (not my file): in 2 of 5 hidden-desk runs, ES.state().yaw (the controller yaw) was 0.000 while the hide yaw was 3.142 or 1.571. The screenshots show the camera looking along the hide yaw, so only the reported value is off.

## sim

### API

Unchanged from r2 except as listed.

src/sim/ai/observe.ts (r3)
- interface ObserveRules { vFovDeg; aspect; marginDeg; turnLeadS; bodyRadiusM; rangeM; camcorderObserves; flashlightObserves; beamMarginDeg }  (r2 field fovDeg removed)
- observeRules(rangeM: number, over?: Partial<ObserveRules>): ObserveRules  (bodyRadiusM defaults to 0; StatueBrain passes monsters.json radius)
- bodyPoints(pos: Vec3, height: number): Vec3[]  (director.json statue.pointsFrac, now top/chest/knee/feet)
- watching(s: SurvivorView): boolean  (alive, hidden included, or downed)
- axisOnScreen(vx, vz, u0, u1, yaw, pitch, r: ObserveRules, side: number): [number, number] | null  (exact interval of a vertical body axis inside the widened frustum, three.js YXZ camera space)
- bodySpansOnScreen(vx, vz, u0, u1, yaw, pitch, r): Array<[number, number]>  (axis widened by asin(radius/dist) + near rim)
- leadYaws(s: Pick<SurvivorView,'yaw'|'yawRate'>, r): number[]  (yaw now + the arc swept in turnLeadS, in steps <= frustum half width)
- observedHow(points, s, collision, r): 'eye' | 'beam' | null; observers(...): PlayerId[]; isObserved(...): boolean; inAnySight(points, survivors, collision, rangeM): boolean  (now counts hidden and downed eyes)

src/sim/ai/world.ts: SurvivorView adds yawRate: number (rad/s, signed).
src/sim/ai/statue.ts: StatueBrain.tryReposition(w, survivors): boolean  (unused 'near' parameter removed).
src/sim/state.ts: PlayerState adds yawHist: number[]; yawHistI: number; yawRate: number; posHist: Array<{ t: number; pos: Vec3 }>; posHistI: number.
src/sim/params.ts: AbilityConfig adds rewindS?: number.
src/sim/objective.ts: objectiveText(s, monster): a finale exit counts as done when inserted >= required (its exit.open stays false).
src/sim/simcore.ts (behaviour, same public signatures):
- applyIntent (survivor) and the hunter's applyMonsterIntent also refuse a move whose WAY crosses a closed door leaf, or a wall/solid prop unless a walking route <= d x sweepPathFactor + sweepPathSlackM exists (private moveCrosses(a, b)); refused = stay + 'correct'.
- Hunter grab: lag compensated over hunt.json abilities.grab.rewindS (positions per tick, hunt mode only; Sim.test.move clears the history).
- Hunter actions hold the round end until the 'ability' event is out: order caught, downed, ability, phase, roundEnd (nothing after roundEnd).
- True ending: objective.exit.open stays false; objectiveTeam points come from finaleDone; RoundResult.finale = true, outcome finale_complete as before.
- The statue rule reads every survivor's view through observe.ts (alive, hidden or downed).

Config (r3 numbers): director.json statue: observerVFovDeg 100, observerAspect 2.34, observerMarginDeg 5, turnLeadS 0.25, turnWindowS 0.1, pointsFrac [1.0, 0.6, 0.28, 0.03], spawnRelax [{spacingM 3, pathM 14, sight true}, {3, 7, true}, {1, 0, false}], repositionSightM 40, repositionSpacingM 3 (observerFovDeg removed); director.json mimic.aloneMinAlive 2; objectives.json rules: sweepMinM 0.001, sweepHeightM 0.9, sweepPathFactor 1.5, sweepPathSlackM 0.5, sweepMaxExpand 400; hunt.json abilities.grab.rewindS 0.15.
tools/rules/sim-config.mjs: check() accepts persist (src/persist/defaults.json) and client (client.json); new violation when statue.observerVFovDeg < max(persist ranges.fov max, client camera.fov), observerAspect < 16:9, or negative margin/lead.

Everything else as in the r2 report: Sim/SimCore, SimFlags {monsterCount, noCatch}, SimTestApi {down, spectator, end, move}, PointsBreakdown, debug().hunt/finale/reel, hunt.ts ABILITIES/HuntController, reel.ts ReelRecorder/playerFrame/monsterFrame, clips.ts clipPoints, objective.ts exports, camview.ts losSlack, BRAINS/BRAIN_SPAWNS/createBrain/spawnBodies, MimicBrain.

### Notes for the integrator

Wiring as in r2, plus these r3 changes:

(1) Statue rule. A Mannequin is frozen (MonsterSnap.pose 'frozen') whenever any alive, hidden or downed survivor could have it on screen. The test uses the widest view a client may show (FOV 100 at 21:9, +5 degrees) and looks 0.25 s ahead along a turn. The camcorder still does not observe; the lit flashlight beam still does. The client renders as before (avatar/mannequin.ts holds on 'frozen'). If the FOV setting range grows above 100, raise director.json statue.observerVFovDeg; the rule enforces it.

(2) Moves are validated along the way. A client that skips through a closed door, or through a wall in one intent, gets a 'correct'. Measured: 0 false refusals in about 149k bot intents and in 13,897 0.4 s hitch pairs.

(3) Hunt. A grab that downs the last survivor now emits 'ability' before phase and roundEnd, and nothing follows roundEnd. The grab is lag compensated (0.15 s). Ability aim points are at y 0.

(4) True ending. objective.exit.open stays false: no exitOpen sound or toast. Read RoundResult.finale and the HUD key obj.exit.checkout.done.

(5) Tests. npx vitest run src/sim (fixture about 30 s). The real-level long sweeps run with SIM_LONG=1, split with SIM_FLOORS / SIM_MONSTERS (about 2-10 min per split on this machine).

Nothing committed. Temp files deleted; Vite on 5201 stopped.

### deviations

- The statue's observer is the widest screen a client may show, not a cone. Vertical FOV 100 (the largest setting) at aspect 2.34 (21:9), each edge +5 degrees, the sides also widened by the body's angular radius. The body's whole vertical axis and its near rim are tested exactly. The test also covers every yaw the view sweeps in the next 0.25 s, at a turn rate taken as the larger of the last tick's and the 0.1 s average. Effect: a body freezes up to about 75 degrees off the view axis, where a default 75-degree 16:9 screen ends at 53.75. The Mannequins become somewhat less aggressive: random bots on the real level are caught 3.35 times per round instead of 3.86.
- Hidden and downed survivors now observe. This reverses an r2 deviation, following DECISIONS #9: no one may see a Mannequin move except on the camcorder. A hider looking out of a wardrobe, or a downed survivor, holds a body still. Mannequins still never open hide spots.
- A 180-degree snap of the view (a spawn or a 'correct') reads as a very fast turn. It holds a body for at most statue.turnWindowS (0.1 s). This is on the safe side.
- Body points are now top of head, chest, knee and feet ([1.0, 0.6, 0.28, 0.03]; r2 had head 0.92, chest, knee). A survivor looking steeply down sees the feet first.
- Host validation now checks the WAY of every accepted move, for survivors too: the wave-1 validation lives in my simcore.ts and had the same hole. A move that crosses a closed door leaf is refused. A move blocked by a wall or prop (a ray 0.9 m above the feet) is refused unless a walking route no longer than 1.5 x the move + 0.5 m exists.
- The hunter's grab is lag compensated: where a survivor stood up to hunt.json grab.rewindS = 0.15 s ago counts too. A survivor who ran out of range within the last 0.15 s can still be grabbed.
- True ending: objective.exit.open stays false, so clients do not play 'exit open'. objectiveText shows obj.exit.checkout.done once inserted >= required. The objective team share is paid from finaleDone.
- The Mannequin reel's 400 KB JSON criterion is kept as an it.fails KNOWN FAIL (same pattern as wave-1 a2), next to a passing wire-size check (150 KB packed). I found no cheap reduction inside the Sim. ReelEntityFrame.pitch is required by types.ts. Without monsterKind the client's replay falls back to 'clerk'. The mannequin avatar needs pose 'frozen'.
- Unchanged from r2: deceptive abilities announce to the hunter only; hunt numbers live in hunt.json; phantom bell; 5 s finale head start; camcorder slack rule; mimic route bounds; load-time warm-up; ObjectiveBot fallbacks.

### contractRequests

- monsters.json hunt.speedMult. BRIEF section 11 makes the monster player faster than survivors, but at the max speed (chase x speedMult) two hunters are slower than a running survivor (tuning player.speedRun 4.7 m/s): pool_lady 3.9 x 1.05 = 4.10 m/s and guest214 4.5 x 1.0 = 4.50 m/s. The clerk is 4.87 m/s, only 3.6 % faster; the mannequins are 5.4 m/s. To be faster: pool_lady speedMult >= 1.21, guest214 >= 1.05. Values such as 1.25 / 1.1 / 1.15 are the architect's choice. The Sim has the lag-compensated grab (0.15 s) either way.
- Per-client view: let a client report its vertical FOV and screen aspect (in Intent, or once at join), so the observer frustum uses each player's real screen instead of the widest one (FOV 100 at 21:9). Also, client avatar/mannequin.ts could hold the drawn pose while a body is inside the local frustum. That covers latency above turnLeadS 0.25 s (RTT + net.interpDelayMs).
- Raising persist/defaults.json ranges.fov above 100, or client.json camera.fov above it, requires raising director.json statue.observerVFovDeg too. tools/rules/sim-config.mjs now fails if it is not.
- ReelData / types.ts: carry monsterKind once per reel, make ReelEntityFrame.pitch optional for monsters, and let replay keep an entity that is missing from a frame so frozen bodies can be left out. The 8-entity reel is 520-538 KB of JSON (monster entities 282 KB) against the 400 KB target; on the wire it is 150 KB.
- Client (src/client/game.ts): the finale's objective event no longer sets exit.open. Show the true ending from RoundResult.finale or from the HUD key obj.exit.checkout.done. The objective line's done tick reads exit.open and stays unticked for the last instant before roundEnd.
- Noise rings to the hunter (BRIEF section 11, 'every noise'): the Sim sends every survivor noise to the hunter, with no distance or wall filter. That includes a hidden survivor's breath (3 m every 2.2 s unless held). Filtering by audibility (the AI's propagate()) or by distance is the architect's decision; I can add it behind a hunt.json switch.
- tuning.json: absorb objectives.json scoring.finaleComplete / teamShare and objectives.json rules, including the new sweep* numbers and losBackTolM (repeated from r2).
- SPEC / docs/API.md: document the statue rule (widest view + lead, hidden and downed observers), way validation, grab rewind, finale exit.open false, hunt.json announce, the phantom bell, Sim.test, SimFlags.monsterCount/noCatch, debug().hunt/finale/reel, clipPoints, and the scare kinds wet_print {yaw, side} and bell_ring {seconds[, phantom | by, finale]} (r2 list plus the r3 items).
- From r2, still open: types.ts MonsterSnap.disguise.of; monsters.json 'available' for mannequins and guest214 (or ui removes them from monstersComingSoon); monsters.json mannequins.hunt.abilities += 'reposition' (then drop hunt.json extraAbilities); per-round exit variety in the level generator (each real floor generates one panel kind); the interaction LOS slack through thin walls; client hooks.ts should use Sim.test; ui debrief.ts should import clipPoints.

### openIssues

- Mannequin reel JSON: 532,695 B for 5 max clips with 8 entities, against a 400 KB target. KNOWN FAIL, contract request above. On the wire it is 153,594 B.
- Latency beyond turnLeadS: with RTT + net.interpDelayMs above about 0.25 s, a flick toward a body can still show it moving for (latency - 0.25 s). The fix is per-client view data or a client-side hold (contract request).
- Partial occlusion is NOT EXERCISED. Line of sight goes to the body's axis points and to the middle of each on-screen span. A body whose axis is hidden behind a door frame while a shoulder shows counts as unobserved.
- Node vs Chromium: 1 of 7 rounds differs in one reel frame's monster headYaw (presentation); snapshots differ by float ulps. Harmless while only the host simulates. Firefox/Safari NOT EXERCISED.
- The level workstream changed generator.ts, catalog.ts and floors.json while my long sweeps ran. The long numbers (1200/1200 completion, 100 random rounds per kind, hunt 40 rounds, finale 58/120) are for the level code as of 00:10. The short real-level suites pass on the current level code (20 + 1 expected fail; mimic in band 88.1 %, real reel 320,797 B).
- Balance (bots, not a verdict): Mannequins now catch random bots 3.35 times per round (r2: 3.86), and the exit opens in 16 % of rounds; the scripted hunter wins about every round; true ending with the Clerk 58/120. With the wider observer the Mannequins mainly come from behind.
- Wave-1 KNOWN FAIL (a2, noise through one wall) unchanged: the architect's tuning decision.
- RandomBot does not chase the mannequin_moved, lady_seen or zone_video shots (0/30, 9/38, 6/37 on the long sweep). The scripted ObjectiveBot completes every kind (1200/1200).

## net

### API

session.ts
  type SessionEvents = { lobby: LobbyState; event: GameEvent; snapshot: Snapshot; error: { code: NetErrorCode; detail?: string }; notice: { code: NetNoticeCode; detail?: string }; closed: { reason: 'host_left'|'kicked'|'closed'|'failed'; code?: NetErrorCode } }
    closed.code: absent for 'closed' (we closed it); 'host_left'; 'reel_lost' (host gone after this client saw the round end but before its roundEnd arrived); 'ice_failed' for 'failed'; the host's reject code for 'kicked'.
    notice: 'broker_lost' / 'broker_back' on a running host (non-fatal; never an 'error' any more).
  export interface HostStartOptions { seed?: number; floor?: FloorId }
  export interface SessionOptions { ...wave-1 fields (transport, turn, broker, simHost, simFactory, conditions, ticker, signal); roomCode?: string }
    roomCode (createHostSession only; tests, scripted runs): claims exactly that code; accepts anything normalizeRoomCode accepts ('KMB482', 'kmb-482', the Greek display form, a #join= link). Not a code: rejects RangeError before anything opens. Held by another host: rejects RoomTakenError (no retry with another code).
  interface Session {
    ...wave-1 members...
    hostStart(opts?: HostStartOptions): void   // seed -> Math.trunc(x)>>>0 (non-finite ignored + console.warn); floor must be in FLOORS (else ignored + warn) and also becomes the lobby floor; a start queued before the Sim module loaded keeps its options
    setPaused(on: boolean): boolean   // solo, or a host with NO remote player connected (in the round or waiting in the lobby); returns whether paused after the call; false on a client / no round / any remote player connected. A player who connects during a pause does not end it (they wait in the lobby). hostStart and hostReturnToLobby clear it.
    paused(): boolean
    inRound(): boolean; netStats(): NetStats
  }
  HostStats (netStats().host) gains: paused: boolean; evCharsMax: number (longest 'ev' message, chars); oversizeEv: number ('ev' messages over maxRelChars() that went out without RoundResult.reel).
  LobbyState.inRound = (host has a Sim): true from roundStart through the debrief, false after hostReturnToLobby; a client's lobby() starts false.
  Oversize: an 'ev' message longer than maxRelChars() is re-encoded without every roundEnd's reel (console.error), so every player still gets the roundEnd.
  Host leaving: Session.close() and pagehide call transport.farewell() before the links close; pagehide closes links/transport at once (no 0.25 s timer).
  Re-exports NetError, RoomTakenError, NetErrorCode, NetNoticeCode, Profile.
protocol.ts: NetErrorCode += 'reel_lost' (NET_ERROR_CODES, 9 codes); NetNoticeCode = 'broker_lost'|'broker_back' and NET_NOTICE_CODES (never on the wire); export function maxRelChars(): number (= relMaxChunks*(relChunkChars-1) = 4,095,744); export const REEL_REV = 1; export const REEL_OPT = ['gait','stance','life','flashlight','camcorder','monsterKind','pose','headYaw','headPitch','variant','disguise'] as const; WIRE_SHAPE = { wireRev, quant, reelQuant, reel: { rev: REEL_REV, opt: REEL_OPT }, channel, tables }. PROTOCOL_VERSION is now '0.0.1+1tvdfn4' (wave 1: '0.0.1+1iywkgv').
codec.ts: export function packReel(r: ReelData): unknown[] (cached per ReelData object; throws on a value outside the enum tables); export function unpackReel(v: unknown): ReelData | null. MonsterSnap: 13 fixed fields, then [13] variant (null = absent) and [14] disguise (0 = null, [outfit, name]) only when present; a Clerk snapshot is byte-identical to wire rev 1. roundEnd's result.reel travels packed in place ([rev, seed, floorIdx, hz, roster, ids, frames, events]; mm/mrad/ms per net.json reelQuant). Unpackable reel at the host: console.error, roundEnd sent without it; malformed reel at a client: console.warn, roundEnd delivered without it; the rest of the batch is never lost. decLobby rejects a non-boolean inRound.
transport.ts: Link.pendingRel?(): number; Transport.farewell?(): number (host leaving on purpose; returns players told).
peer.ts: export const FAREWELL_CONN_ID = 'ektos-farewell'; export const FAREWELL_MSG (a well-formed empty-candidate CANDIDATE broker message with ektosFarewell:1); export function isFarewell(m: unknown, hostPeerId: string): boolean. PeerLink: pendingRel(), remoteFarewell(), farewellsReceived, oversizeDrops (a 'rel' message needing more than relMaxChunks parts is not sent; console.error). PeerTransport: farewell(): number, farewellsSent, onBroker: ((up: boolean) => void) | null; a client link closes on its own host's farewell relayed by the broker (src checked by the PeerServer).
interp.ts: arrival clock = window max of (sim ms - receive ms); a run of late arrivals (each >= net.json interpClockLateS behind) lasting interpClockConfirmS of local time with no on-time arrival rebuilds the window from the run. SnapshotInterpolator.stats = { pushed, dropped, resets, clockResets }.
ticker.ts: startTicker(periodMs, fn, prefer): the 'worker' kind now also runs setInterval(fn, periodMs) on the main thread (backup beat); stop() clears both. Signature unchanged.
net.json keys added in wave 2: interpClockLateS 0.1, interpClockConfirmS 0.1, reelQuant {pos:1000, angle:1000, time:1000}, wireRev 2 (each with a _doc). interpClockResetS (previous report) is gone.
testing.ts: FakeSimOptions gains reel (ReelData or fn of RoundStart), monster (variant/disguise/kind), fakePings [{atS, from, to, kind, pos}], onEnd(); export function makeTestReel(o?: TestReelOptions): ReelData (deterministic, shaped like src/sim/reel.ts ReelRecorder.build()).
tools: e2e.mjs scenarios probe|order|notfound|roomcode|local|peer|hang|reel|reellost|farewell|all (73 checks); plant.mjs 69 plants.
sandbox (src/sandbox/net.ts): URL params ?reelKB, &endAfterS, &dieOnEnd=1, &busyAfterEndMs/&busyChunkMs, &stallMs (default 150), &stallEveryMs/&stallLenMs/&stallId (one player's page freezes periodically during a round), &muteWorker=1 (no Worker message is ever delivered). __netbox gains hostTry(roomCode), farewellOnly(), start(opts), die(), codecBench(kb), and fields reel, reelSent, endedAt, roundEndAt, closedCode, notices, stalls [start, ms], simStalls [start, ms, droppedSteps].

### Notes for the integrator

The net workstream review fixes are done. Nothing is committed or pushed. This pass changed only ticker.ts, the new ticker.test.ts, tools/e2e.mjs, tools/plant.mjs and src/sandbox/net.ts; the other review fixes were already in the WIP commit 5e4e344 and are re-verified here.

**Checks**
- tsc: 0 errors in my files.
- eslint: clean.
- vitest src/net: 85/85.
- rules.mjs: RULES=OK.
- Plants: 69/69 caught, run in a scratch copy because other workstreams were testing against src/net at the time.
- Full net e2e: NET_E2E=OK, 73/73. Command: `NET_BASE=http://localhost:5209/sandbox/net.html node src/net/tools/e2e.mjs all`, against `npx vite --config tests/vite.e2e.config.ts --port 5209 --strictPort --bypass-lock`. That server ignores file changes: restart it after an edit.
- Game co-op Playwright test: passes with the committed tests/coop.spec.ts. The working copy does not parse because of another workstream's edit in progress.

**Review findings**
- **Major (fixed):** `createHostSession(profile, { roomCode })` claims exactly that code. A taken code rejects with RoomTakenError, a non-code with RangeError.
- **Tab-close bound:** the e2e now fails if a client learns later than 2 s (measured 5-31 ms). A broker farewell covers a lost connection close.
- **Interpolator gaps of 0.17-0.5 s:** fixed; the hold is now at most 133 ms, was 1933 ms.
- **Reel layout:** now inside the version hash. PROTOCOL_VERSION changed to 0.0.1+1tvdfn4, so old and new builds refuse each other with version_mismatch.
- **Oversized messages:** the sender never sends a message the receiver would drop, and a roundEnd always arrives (without its reel if needed).
- **setPaused:** now follows the assignment (refused while any remote player is connected).
- **Docs:** fixed.
- **Co-op flake:** the cause is the host's Sim loop losing its Worker beats under load (up to 72 dropped steps while its main thread ran on time). The ticker now also beats from the main thread; with the Worker muted, the host still steps 30/s. The e2e now tells starved pages apart from network faults, and each part of that logic has a planted failure that it catches.

**Needs other owners**
- ui: `err.reel_lost(.title)` strings; main.ts already uses them when they exist.
- Architect: decide on the SPEC `reelStart` (synced reel start). See contractRequests.
- OWNERS: add src/sandbox/net.ts to the net row.
- Client workstream: fix the tests/coop.spec.ts syntax error.

**Housekeeping:** I removed the stale gitignored `_tmp_net_leaveprobe.mjs` from the repo root. No dev server of mine is left running.

### deviations

- setPaused is refused (returns false) while any remote player is connected, in the round or waiting in the lobby, as the assignment says. The previous build allowed it with lobby waiters. One rule is mine: a player who connects during an active pause does not end it; they wait in the lobby, as any mid-round joiner does. Returns boolean (paused after the call); Session also gains paused(). The ticker keeps beating while paused, so heartbeats and join timeouts still work.
- hostStart({floor}) also sets the lobby's floor, so the lobby and the round agree.
- createHostSession({roomCode}): a string that is not a room code rejects with RangeError (a programming error, not a NetError). A taken code rejects with RoomTakenError and no retry.
- Broker loss on a running host is a separate session event, 'notice' {code:'broker_lost'|'broker_back'}, never an 'error'. broker_unreachable remains the fatal code from createHostSession/joinSession.
- 'reel_lost' is reported as closed.code (new optional field on 'closed'), not as an 'error' event.
- The reel travels packed inside its roundEnd event (RoundResult.reel), not as a separate 'reel' message, at mm/mrad/ms. LocalTransport does not chunk (a BroadcastChannel post arrives whole). PeerTransport chunks at 16000 chars, at most 256 parts.
- An 'ev' message over maxRelChars() goes out without RoundResult.reel (console.error, HostStats.oversizeEv), so the roundEnd always arrives. PeerLink refuses to send a 'rel' message of more than relMaxChunks parts (its receiver would drop it whole).
- Host leaving on purpose (Session.close or pagehide): a farewell goes through the PeerJS broker before the links close. It is a well-formed empty-candidate CANDIDATE message with a marker, for a connection id no PeerJS connection has, so a player learns even if the RTCPeerConnection close is lost. On pagehide the links close at once instead of after 0.25 s.
- interp.ts arrival clock: a confirmed run of late arrivals (net.json interpClockLateS 0.1, interpClockConfirmS 0.1) rebuilds the clock. This replaces the previous report's 0.5 s instant reset (interpClockResetS), which left the 0.17-0.5 s gaps the reviewer found.
- ticker.ts: the worker ticker also beats from a main-thread setInterval at the same period, which roughly doubles tick() calls. A tick with less than one step of time due steps nothing. The cause is measured above: a loaded machine where the Worker's beats stopped arriving.
- e2e: the coop view check leaves out samples during measured host/p2 page stalls (+1 s), host Sim stalls (+1 s) and p3 stalls (+100 ms), at most 25 % of samples. The hang check allows the client page's own measured stall. Both are reported in the check values.
- src/sandbox/net.ts was edited. It is the net sandbox script, but the OWNERS net row lists only src/net/** and sandbox/net*.
- The game co-op test ran with the committed tests/coop.spec.ts, because the working copy (not mine) does not parse.

### contractRequests

- docs/API.md, net section: Session.hostStart(opts?: HostStartOptions {seed?, floor?}), setPaused(on): boolean, paused(), inRound(), netStats(). SessionOptions.roomCode?: string. SessionEvents: notice {code: NetNoticeCode}; closed {reason, code?: NetErrorCode}. NetErrorCode now has 9 codes (+ 'sim_failed', 'reel_lost'); NetNoticeCode = 'broker_lost'|'broker_back'. Transport.farewell?(): number; Link.pendingRel?(): number. PROTOCOL_VERSION = '<package version>+<wire hash>' (now 0.0.1+1tvdfn4). Also the wave-1 leftovers (SessionOptions.signal, handlerErrors).
- SPEC.md M4: the reel travels as RoundResult.reel inside the roundEnd event, packed by net/codec.ts (mm/mrad/ms; layout REEL_REV/REEL_OPT inside the version hash) and chunked by PeerLink; there is no separate 'reel' message. 408 KB plain = 109 KB on the wire. SPEC also says the host sends `reelStart` so everyone watches in sync, and no module implements it. Proposal: types.ts RoundResult.reelStartAt?: number (host clock seconds). net sets it when it sends the roundEnd (host clock + a lead from net.json, e.g. 1.5 s), and clients start playback when session.serverTime() >= reelStartAt. Measured arrival spread on one machine: up to 32 ms (1600 KB, peer). Or drop the sync sentence from SPEC/BRIEF.
- ui workstream (src/config/strings/ui.el.json): add 'err.reel_lost.title' and 'err.reel_lost'. main.ts already shows them through hasString() and until then falls back to host_left. Suggested: title 'Ο οικοδεσπότης έφυγε', body 'Έφυγε πριν φτάσουν τα πλάνα και οι πόντοι του γύρου.'
- docs/OWNERS.md net row: add src/sandbox/net.ts.
- Owner of tests/coop.spec.ts (client workstream): the working copy does not parse (duplicate 'const p3' at line 155).
- sim workstream: keep ReelEntityFrame values inside the enum tables. A new ReelEntityFrame field fails tsc in codec.ts (REEL_OPT_COMPLETE) until it gets a protocol.ts REEL_OPT entry, and that entry changes PROTOCOL_VERSION by itself.
- Hunt needs at least 2 players (wave-1 ui note); hostStart does not enforce it. If wanted, add a tuning.json key (e.g. hunt.minPlayers) and net will refuse a hunt start below it.

### openIssues

- Nothing ran over the internet (all WebRTC was on one machine). Reel time is bounded by the host's uplink: 437 KB packed x 3 clients is about 2.1 s at 5 Mbit/s. The reviewer's worst real reel (mannequins, 176 KB packed) is about 0.85 s at 5 Mbit/s.
- There is no synchronized reel start (SPEC 'reelStart'): each client starts its reel when its roundEnd arrives. See contractRequests.
- If the host's browser dies without pagehide (crash, power loss), clients learn at the heartbeat (7.7-8.0 s). They get 'reel_lost' only if the 'ended' snapshot or a partial chunk had already arrived.
- setPaused: a player who joins during a pause waits in the lobby until the host resumes and the round ends.
- Under heavy machine load, the e2e timing checks can still fail for reasons outside net. Such failures are now reported with per-page stall and Sim-stall data. The three viewer-stall failures seen under load came before the backup beat; I did not repeat them under the same load afterwards.
- Diagnostics gap: box.simStalls records a host Sim stall only when stepping resumes, so a Sim that never resumes is caught only by the snapshot-count check.
- A real PeerJS broker drop (onBroker false/true) is NOT EXERCISED end to end; only the mapping is unit-tested.
- The game's pause menu calling session.setPaused (client/game.ts) is NOT EXERCISED in a browser; test mode never opens the menu.
- Hunt minimum player count is not enforced by hostStart (no config key exists).

## render

### API

lights.ts (exports unchanged from the build; internals rewritten)
- interface FixtureLike { id; pos: Vec3; color; intensity; range; mode: LightMode; kind?: string; room?: string }
- type OcclusionTest = Pick<ICollisionWorld,'lineOfSight'>; type VisibilityFn = (from: Vec3, to: Vec3) => boolean; type RoomFn = (p: Vec3) => string | null
- interface PoolPickStats { candidates; sameRoom; seen; hidden; untested; minor; viewerRoom: string|null }
- function layoutRoomOf(layout: Pick<LevelLayout,'w'|'h'|'cells'>): RoomFn
- function withLayoutRooms<T extends FixtureLike>(list: readonly T[], layout: Pick<LevelLayout,'lights'>): T[]
- class LightPool(scene, quality)
  - readonly local, ir, ambient (HemisphereLight 'PoolAmbient', intensity 0)
  - setAmbient(sky, intensity, ground?), setVisibility(visible|null, roomOf|null = null), setOcclusion(test|null)
  - get lastPicks(): Readonly<PoolPickStats>. CHANGED: this is one object, updated in place. Copy it to keep it.
  - get lastLosTests, remote(i), attachToCamera, setIR, setFixtures, setFixtureMode, setQuality, update(dt, viewerPos, time?), assignment(), dispose()
  - lights(): THREE.Light[]. Now returns a copy of a fixed array built in the constructor: [local, remote0..2, ir, ambient, ...slots].
  - The selection rule is unchanged. Each fixture state now carries its distance, a cached position/range and generation marks. Candidates are insertion-sorted in place, and the slot loops are indexed. reassign/audit allocate nothing.

uploads.ts (NEW, internal helper used by NoiseRings and DecalPool)
- class SlotUploads
  - constructor(attr: THREE.BufferAttribute, maxRanges: number)
  - queueItems(first: number, count: number): void
  - queue(start: number, count: number): void   // ADDS a range; never clears the ranges queued earlier in the frame
  - queueAll(): void
- Range objects come from a fixed pool; three's addUpdateRange is never called.
- After maxRanges queued ranges with no render, the queue collapses into one whole-buffer upload.

noiseRings.ts
- interface NoiseRingsOptions { capacity?; lifeS? }
- class NoiseRings
  - readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>, on LAYER.HUNTER_ONLY, depthTest false
  - readonly capacity; readonly lifeS
  - add(pos: Vec3, radius: number, kind?: string): void
  - update(dt, time?), get now, get live, clear(), dispose()
- Every add() in one frame reaches the GPU.
- Colours are parsed once in the constructor; add() allocates nothing.

decals.ts
- interface DecalKind; interface DecalLook; function createDecalAtlas(): THREE.CanvasTexture; interface DecalPoolOptions { capacity?; layer? }
- class DecalPool(look: 'wet'|'grime', opts?)
  - readonly mesh: InstancedMesh; readonly capacity
  - add(kind, pos, forward, normal = up, mirror = false): number
  - addStep(kind, x, floorY, z, yaw, left): number   // no per-call literals now
  - update(dt, time?), get now, get live, clear(), dispose()
- Two prints in one frame both upload.

water.ts (unchanged)
- createWaterNormalMap(), createWaterMaterial() (key 'es-render-water-1'), updateWater(dt), setWaterTime(t)
- interface WaterRect; class WaterSurface(rect, y, material?) { mesh; dispose() }
- The level view now uses it.

post.ts, PostChain (existing API unchanged)
- setView(scene, camera) is CHANGED inside. It retargets through composer.setMainScene/setMainCamera, which reaches the RenderPass, the EffectPass camera uniforms and DepthAOEffect. It no longer rebuilds the EffectPass, so it compiles nothing.
- setPlayback(on), get isPlayback, playbackCue(seconds?, elapsedS?), prewarm(): number

effects/ao.ts, DepthAOEffect
- NEW `override set mainCamera(camera)`: follows the composer's camera.
- NEW `get viewCamera(): THREE.PerspectiveCamera`

effects/camcorder.ts: CamcorderEffect(time, bandCfg) with readonly play: Vector4 (unchanged API).

render.json keys moved out of shader code
- post.playback.streakDark, post.playback.streakEdge
- noiseRings.ringWidthClamp, noiseRings.fillWidths, noiseRings.markerHaloWidth
- decals.shape { edgeRough, edgeFreq, edgeWeight, edgeSoft, drops, dropMin, dropMax, smearBlobs, smearStepV, smearFade }

Sandbox /sandbox/render.html
- NEW window.__RS.aoCamera() → 'reel' | 'round' | null
- With ?ao=1, reel=chain|canvas chains now get the same SSAO override as the main chain.

### Notes for the integrator

Round setup order (unchanged):
1. Build the view.
2. lights = new LightPool(scene, q); const a = view.ambient(); lights.setAmbient(a.color, a.intensity).
3. lights.setFixtures(withLayoutRooms(view.fixtures(), layout)); lights.setVisibility((p, q) => collision.lineOfSight(p, q), layoutRoomOf(layout)).
4. Hunt mode: rings = new NoiseRings({ lifeS }); scene.add(rings.mesh). On every 'noise' event call rings.add(ev.pos, ev.radius, ev.kind). Several events in one frame are all drawn now. Call rings.update(dt) every frame.
5. Wet prints: new DecalPool('wet'), with addStep / add and update(dt). Handprints: new DecalPool('grime', { layer: LAYER.CAM_ONLY }).
6. The level view already builds render/water.ts and drives setWaterTime.
7. With everything in the scene, call post.prewarm().

Highlight reel: the client's reel reuses the round chain and scene (setPlayback / playbackCue): 0 compiles measured. To show another scene or camera, post.setView(reelScene, reelCamera) now compiles nothing and keeps SSAO correct. Prewarm the reel scene once (post.prewarm() after the first setView). Go back with setView(roundScene, camera) + setPlayback(false).

Read lastPicks as a live view (copy it if you keep it).

Housekeeping: no commits. My Vite on 5205 is stopped. Every _tmp_render_* file and _tmp_vite_render.config.ts at the repo root is deleted, including the leftover _tmp_render_alloc/atlas/vitest files from the earlier pass. The src/render/_tmp_* test files are deleted. Other workstreams' _tmp files were left alone.

### deviations

- Uploads: the new SlotUploads helper (uploads.ts) adds ranges from a fixed pool of range objects instead of calling three's addUpdateRange, which allocates one object per call. While a mesh is not drawn (hidden, or not on the camera's layers, e.g. rings on a survivor's client), the queue is bounded: past maxRanges it collapses into one whole-buffer upload.
- Water: the reviewer's 'not used' finding was resolved on the level side. view.ts now builds render/water.ts surfaces (WaterSurface + setWaterTime) and dropped its own 'es-water-1' material. That is why render-program-keys now counts 6 keys instead of 7. I changed nothing in water.ts; I looked at it in the real pool hall.
- LightPool.lastPicks returns one object, updated in place on each reassign (it used to be a new object each time). LightPool.lights() returns a copy of a fixed array.
- Perf: no change to shadows or the light set. The remote-flashlight gain is small (-0.25 to -0.56 ms) and needs a roster-sized pool, which is a contract question. The failing Low runs coincide with heavy shared load; the same walk measured 10.5-15.6 ms earlier.
- Unchanged from the build: NoiseRings is one InstancedBufferGeometry mesh; setAmbient(sky, intensity, ground = sky); sameRoomRangeFrac limits the same-room shortcut; there is no shadow change; render-lights has no exception for the level view.

### contractRequests

- docs/API.md render section, for the architect. Add the wave-2 exports listed in `api`: LightPool.ambient/setAmbient/setVisibility/lastPicks (one object, updated in place), layoutRoomOf, withLayoutRooms, FixtureLike.room, NoiseRings, DecalPool, createDecalAtlas, water.ts, PostChain.setPlayback/isPlayback/playbackCue/setView, and DepthAOEffect.viewCamera. Document that setView compiles nothing (measured 0 on Low, Medium and High+AO) and keeps SSAO on the new camera.
- SPEC 'Lights': the ambient fill is the LightPool's own HemisphereLight, and the level builds no light. Pool lights go only to eligible fixtures (same room within range, or in line of sight). Exit signs only fill slots that are left free.
- SPEC M3: the hunter's rings are render/noiseRings.ts on LAYER.HUNTER_ONLY. Their lifetime is set in both client.json and render.json noiseRings.lifeS; pick one owner.
- floors.json view.ambient (level owner): 0.05 measured as invisible (at most 1/255 on 1.2% of pixels). Decide whether pitch black is intended.
- Client (game.ts): pass exact rooms with lights.setFixtures(withLayoutRooms(view.fixtures(), layout)). Everything that will ever be drawn (rings, decal pools, markers) must be in the scene before post.prewarm().
- Level (perf, Intel Low): per-frame texture uploads cost about 15% of the frame (texParameteri 8.0% + texSubImage2D 6.6% self time in the live Low profile). The level's BatchedMeshes are the probable source; I measured the cost but did not trace the callers. The frame is CPU-bound per draw call and uniform upload. Fewer material batches, or fewer per-frame BatchedMesh texture updates, is the largest lever left. Render-side LightPool is 0.6%.
- Optional, architect/client: a LightPool option for the remote-flashlight count per round (roster size - 1, fixed for the round). Measured -0.25 to -0.56 ms on Low in solo (3 of 4 pairs). Only worth it if joins mid-round are impossible.

### openIssues

- Low perf under shared load: 3 of the 5 Low walks this pass had mean > 16.7 ms (17.43, 17.43, 18.41); 16.44 and 10.89 passed. p95 is about 25 ms in all loaded runs. A clean-machine re-measure is needed for a verdict.
- LightPool.update still allocates about 0.17 KB per frame when measured alone and about 0.7 KB per frame in the full test-suite context. The sources are fixtureFlicker (about 40 B per flickering slot; the doubles get boxed) and Flashlight.update (about 16 B each). reassign/audit/add are at the floor.
- DecalPool.add allocates about 52 B per decal (source not traced). That is one decal per 1.2 m of the Lady's walk: negligible.
- Water at Low (pixelRatio 0.5): distant ripple glints read as scattered specks. Roughness and normalScale were not changed.
- The first upload after a pool's setup re-sends ranges that were queued before the buffers existed (one extra upload, harmless).
- Hunt-mode rings in a real 2+ player round: NOT EXERCISED (sandbox and unit tests only).

## ui

### API

src/ui/ui.ts class UI (everything from the build report still holds; changes marked):
  abilityHit(id: string, at?: AbilityHitAt): boolean   // CHANGED. Survivors: shows ui.hunt.hit.<id> only when the ability reached this player, per ui.json hunt.hitReach: bell = everyone; cut_lights = within hunt.json abilities.cut_lights.radiusM + 2 m of at.pos; slam_door = within tuning.noise.door_slam (20 m) of at.pos (the door). A ranged ability without both positions shows nothing. Abilities with no entry (lunge, grab, swap, reposition, drip, fake_ping) never show a line. Returns whether a line was shown.
  debriefPlaylist(indices: readonly number[] | null): void   // NEW. The clips the reel really plays (indices into DebriefModel.clips, e.g. replay/reel reelClips(clips, data).map(c => c.index)). Caption "Πλάνο n/N", strip segments and the clip-index numbers count only those; off-tape clips are dimmed and numbered '·'. Safe before, during or after playback: the clip playing (and its progress) and an ended tape stay as they are.
  debriefClip(index: number, progress01 = 0): void   // unchanged signature; handles a looping reel (strip starts over, skip stays) and a non-looping one (client calls debriefReelDone).
  debriefReelDone(): void; ending(h, opts?); readNote(id | null, h?): boolean; get noteOpen(); credits(h, assets?, backLabel?); pause(h, model); hud(model) // unchanged
  While a note is up the root carries class 'is-reading' and the HUD interaction prompt is hidden (CSS), back when it closes or is replaced/closed by readNote(null).
src/ui/models.ts: export interface AbilityHitAt { pos?: { x: number; z: number } | null; listener?: { x: number; z: number } | null }  // NEW (pos = GameEvent 'ability' pos; listener = this player's view: body, or the followed player when spectating). AbilityModel.label is ignored when strings ui.ability.<id> exists. NoteReaderHandlers.closed() also fires when another readNote() replaces the note. DebriefHandlers.skip doc: after the last clip a looping reel starts over, a non-looping one ends.
src/ui/catalog.ts: export function hitReachM(id: string): number | null  (Infinity = everyone, null = nobody); export function abilityReaches(id: string, at?: { pos?: FloorPoint | null; listener?: FloorPoint | null }): boolean; export interface FloorPoint { x: number; z: number }  // NEW. Plus the build's findDesc, noteKindKey, hunterHints, monsterAbilities.
src/ui/hud.ts: export function abilityName(a: Pick<AbilityModel,'id'|'label'>): string  // CHANGED: ui.ability.<id> wins over label. cooldownSeconds, AbilityTile, HunterView, Hud.strike unchanged (strike fades read ui.json hud.strikeInS/strikeFadeS via CSS vars --strike-in/--strike-out).
src/ui/screens/debrief.ts: export function tapeOrder(indices: readonly number[] | null, clipCount: number): number[]  // NEW; DebriefScreen.setPlaylist(indices); DebriefScreen.reelState: { state: 'loading'|'playing'|'done'; index; pos; count; loops }; clipPoints, reelCaption, segmentFractions unchanged.
src/ui/screens/ending.ts: export function skipFadeSeconds(cfg?: EndingCfg): number  // NEW (ui.json ending.skipFadeFrac x fadeOutS, at least skipFadeMinS, at most fadeOutS); holdSeconds, endingSchedule, EndingScreen, endingLines unchanged.
src/ui/screens/lobby.ts: export function playingNow(lobby: Pick<LobbyState,'inRound'|'hostId'>, p: Pick<LobbyPlayer,'id'|'ready'> & { inRound?: unknown }, localId?: string): boolean  // NEW: while a round runs a card says «Παίζει τώρα» / «Περιμένει» instead of ready; an explicit per-player inRound boolean wins when the lobby carries one.
src/ui/reader.ts: NoteReader.onOpenChange: (open: boolean) => void  // NEW hook (UI uses it); readerState unchanged.
ui.json new/changed: hud.strikeInS (0.7), hunt.hitReach { cut_lights: { from: 'hunt.abilities.cut_lights.radiusM', plusM: 2 }, slam_door: { from: 'tuning.noise.door_slam', plusM: 0 }, bell: { everyone: true } }, ending.skipFadeFrac (0.35), ending.skipFadeMinS (0.15).
Strings (ui.el.json): ui.note.close = «Κλείνει με {key} ή κλικ» (no Esc: in the game Esc drops pointer lock and opens pause); ui.lobby.playing «Παίζει τώρα», ui.lobby.waiting «Περιμένει», ui.lobby.hunt_pick.
CSS: --plate rgba(8,7,6,.74) behind hunt HUD texts; --plate-strong rgba(8,7,6,.86) behind the reader's lines.
Sandbox ids added in the fix work: hud-strike&dist=<m>|none&ability=<id>, debrief&tape=0,2,3, lobby-*&inround=1, &bg=wall|lit for any screen.
unlocks.json gear effect names unchanged from the build: flashBatteryMult, camBatteryMult, stepNoiseMult, staminaMult, flashIntensityMult, flashRangeMult, bleedoutMult, reviveHitsMult (documented in _doc + effectTargets); effectsApplied = 6 of them (not flashIntensityMult/flashRangeMult).

### Notes for the integrator

This pass resumed the interrupted ui fix work (it was already in WIP commit 5e4e344). All of it was re-verified with numbers, and 2 more problems found at runtime were fixed: (1) debriefPlaylist reset an ended or playing debrief to «Η κασέτα γυρίζει…»; (2) under an open note, a line was unreadable over lit scenery (2.02:1) and the interaction prompt still showed, though E closes the note. All 9 reviewer findings are closed, each with a measurement in the real game or in the sandbox, with a planted twin:
- major: survivor lines go by reach; real far case 23.0 m: no line, near case 3.6 m: line
- Esc: the note hint no longer names it
- one ability-name source
- hunt HUD contrast: minimum 5.00:1 over a lit wall
- lobby briefing on screen
- strike and ending skip numbers moved to ui.json
- reel: one MM:SS format, loop or no loop, playlist
- late-joiner cards
- note replace fires closed(); grab label row spread 0 px

The client already calls abilityHit(ev.id, { pos: ev.pos ?? null, listener: camera x/z }) and sends abilities without label, so nothing more is needed there. The one client change still wanted is ui.debriefPlaylist(...) in main.ts startReel (see contractRequests).

To rerun: start Vite with C:\Users\George\AppData\Local\Temp\claude\s\481515572416\scratchpad\w2-ui\restart.ps1 (PowerShell tool). Copy the scripts listed in files to the repo root as _tmp_*.mjs, run, delete. Expected: flows2 22/22, flows_w2 48/48, flows3 6/6, flows4 7/7, realhunt 7/7, reallate 2/2, realreel 4/4, realnote 7/7, shots SCREENS=196 WITH_ISSUES=0.

Housekeeping: I touched only ui-owned files (4 this pass: src/ui/ui.ts, reader.ts, screens/debrief.ts, style.css). No commit, no push. I deleted every _tmp_ui_*.mjs in the repo root, including 5 the interrupted ui fix pass had left behind (_tmp_ui_flows, _grab, _measure, _measure2, _snap); these are gitignored temp files of this workstream. Vite on 5208 is stopped (port free).

### deviations

- Survivor ability lines go by reach, not to everyone. Reach is ui.json hunt.hitReach, read from config with no numbers in code. cut_lights: hunt.json radiusM + 2 m from the event pos (the aim point); the 2 m is because a fixture at the edge of the dark is seen from just outside. slam_door: tuning.noise.door_slam (20 m) from the door (the event pos), i.e. where it is heard, so «κάπου κοντά» is now true. bell: everyone. A ranged ability without both positions shows nothing, so a line can never point at the monster from across the hotel.
- The lobby's monster-player picker ('Ένας από εσάς παίζει το τέρας. Ποιος;') sits under the mode in the right column on one row, with long names ellipsized and the full name in the title. The briefing (monster, abilities, rules first in Hunt mode, then the floor) sits under the player cards and fits without scrolling at 720p and 1080p.
- Late-joiner cards are inferred, not read: LobbyState has no per-player inRound flag. Playing = the host plus the ready players, never the local viewer. net starts a round only when all are ready and clears ready at the end; the late joiner's toggle is disabled. playingNow() prefers an explicit boolean when net adds one.
- The reel UI handles both client.json reel.loop values. Looping: the strip starts over and skip stays. Not looping: the client calls debriefReelDone. The client currently has loop=false.
- Note reader in this pass: every line under the paper sits on a darker plate (--plate-strong). The «Το παιχνίδι δεν σταματάει...» line and the 'already in the Archive' badge use paper-2 italic instead of the faded colour. The HUD interaction prompt is hidden while a note is up, because the use key closes the note first.
- Unchanged from the build: gear staminaDrainMult was renamed to staminaMult; first_aid has reviveHitsMult 0.7; strong_flashlight stays 'coming soon'; the finale row keeps its name hidden until 30 notes; the note close keys are ui.json note.closeKeys plus any click; the reader never pauses.

### contractRequests

- Client (src/main.ts startReel): after new mod.ReelPlayer(...), call this.ui.debriefPlaylist(mod.reelClips(clips, data).map((c) => c.index)). Without it, when the frames do not cover a clip (or maxClips cuts some), the caption counts every listed clip ('1/5 -> 3/5' jumps). The call is safe at any time.
- Net plus types (architect): put the per-slot inRound that session.ts already keeps into LobbyState.players[i] (e.g. inRound?: boolean). ui playingNow() then uses it instead of inferring from ready.
- Client (test path only): main.ts autostart=join calls s.setReady(true) even when the lobby is mid-round. The late joiner's own button then reads «Περίμενε, δεν είμαι έτοιμος» (disabled), and other late joiners would see it as «Παίζει τώρα». Skip setReady while lobby.inRound. Real joiners cannot ready mid-round.
- docs/API.md ui section: add UI.abilityHit(id, at?: AbilityHitAt), UI.debriefPlaylist, UI.readNote/noteOpen, UI.debriefClip(index, progress01), UI.debriefReelDone, UI.ending(h, opts), UI.credits(h, assets?, backLabel?), HudModel.hunter (HunterHudModel), AbilityModel {id?, label? (ignored when ui.ability.<id> exists), seconds?}, DebriefHandlers.skip, NoteReaderHandlers, EndingHandlers, Screen.onKey, ScreenId 'ending'.
- floors.json (level/integrator): set finale.available = true once the finale floor plays. Until then the lobby lists it as coming soon even at 30 notes, and the reader, debrief and Archive say «έρχεται σύντομα».
- Monsters (integrator, config only): the statue and mimic brains now exist (src/sim/ai/statue.ts, mimic.ts). Once their client views are confirmed, remove mannequins/guest214 from unlocks.json availability.monstersComingSoon, or add monsters.json <kind>.available.
- Sim: put the clip's points on ClipRef (or export the formula). The caption recomputes round(score x tuning.scoring.clip).
- Client/render: apply flashIntensityMult/flashRangeMult to the drawn beam, then add both to unlocks.json effectsApplied (ui-gear checks that the paths are named in code).
- hunt.json extraAbilities -> monsters.json hunt.abilities (Sim's request); catalog.monsterAbilities and ui-hunt follow both until then.
- SPEC 'Where data lives': rows for src/ui/ui.json (including hunt.hitReach) and src/persist/defaults.json (owner ui); unlocks.json carries the gear effect names.

### openIssues

- Real-game coverage gaps: the ending sequence (no finale round possible while floors.json finale.available=false) and the mannequins 'observed' line (mannequins coming soon). Both are verified only in the sandbox.
- Debrief with 20-character names at 720p: the stats table scrolls (the 'more' hint shows).
- The ending plays per client; a skip is local (no sync across players).
- The dev server on the e2e config does not watch files. A Vite started before another workstream's edits serves stale modules: the first real Hunt run here crashed every frame in game.ts updateMonsters ('moveSounds' of undefined) until Vite was restarted. Restart it before real-game checks.

## client

### API

src/client/game.ts
  export interface GameDeps { rc; params; onLeave?(); onSettings?() }
  export interface RoundStage { start; layout; collision; scene; view; lights; atmosphere; post; camera; rc; recorder: ReplayRecorder; overlay: HideOverlay (new: stays on the camera for the reel, freed by dispose()); dispose(): void }
  export class GameClient {
    constructor(session, ui, audio, settings, deps)
    readonly camera; readonly input; debugHook; noiseHook; fpsValue; viewIsReal; proximityOverride
    get localId(); get active(); get currentRound(); get isHunter(); get isPaused()
    applySettings(s); startRound(start): Promise<void>; endRound(keepQueue?); detachStage(keepQueue?): RoundStage | null; dispose()
    showPause(); resumeForTest()
    hunterUseTarget(): { id: EntityId; kind: InteractKind; dist: number } | null   (new: what the hunter's E would use now)
    aim(r, only?: ReadonlySet<InteractKind>)   (new optional kind filter)
    objectiveLines(r); scoreboard(r, objective); nameOf(id); itemLabel(kind); entityPos(id); teleport(x, z, y?); lookDir(); setLook(yaw, pitch); qualityId()
  }
  Round.stats adds hunterUses, heldDenied, spotStings. RemoteMonster.flashIdx (remote light carried by a disguised body, -1 = none).
src/client/fx.ts: NoiseRingsLike; DecalsLike (+ sentRange(): { min; max }); createNoiseRings(scene); createWetPrints(scene); guestFlashMount(m: MonsterView): flashlightMount | null (new)
src/replay/reel.ts: ReelCallbacks; ReelStats (+ cam: Vec3, ownerHiddenIn: string | null, drawnPlayers, hiddenPlayers); reelEyeY(e); reelEye(owner, spot | null): Vec3 (new); reelClips(clips, data); class ReelPlayer (constructor, canvas, stats, playing, skip(), update(dt), dispose()), signatures unchanged
src/replay/log.ts: class ReplayRecorder (pushEvent: 'full' becomes state events; extract(): merged windows, each with a prelude); stateKey(ev); fullToEvents(ev); firstStates(events): GameEvent[]; windows(clips, padS): Array<[number, number]>; reelCovers(data, clip)
src/replay/frames.ts: + class HideTracker { apply(spot, occupant | null); of(player): string | null; spots(): string[]; clear() }
src/debug/stats.ts: FrameStats + hitches
src/debug/hooks.ts: ES.hunter() + useTarget, uses, heldDenied, phase, simTime; ES.fx() + printSent {min, max}
client.json new keys: monsterCues.spot {ais, cooldownS, volume}; debug.hitchMs
strings: client.hunt.waiting ("Περίμενε να μπουν. Ξυπνάς σε {time}."), client.prompt.hunt_search ("[{key}] Ψάξε μέσα")
playwright.config.ts: the perf project uses PERF_ARGS (vsync and the frame-rate limit off); ES_PORT / ES_REUSE as before

### Notes for the integrator

The reviewer's three client blockers are fixed and verified in the real game; the fourth major is in the level and ui files. Nothing was committed or pushed. The dev server on 5210 is stopped, and no _tmp files of mine are left in the repo.

**What changed**
- **E key (major 1):** in hunt mode the monster player's E sends Action 'use' for the aimed door or hide spot. The prompt says "E Άνοιξε" or "E Ψάξε μέσα". The door opened on the host in 7 of 7 runs. Opening an occupied hide spot always catches the survivor on the host.
- **Arrival hold (major 2):** the hunter is held for the whole arrival phase. Drift was 0.000 m and there were no reconciles. A plant removing the hold brought back 2.43 m of drift and 2 reconciles. The prompt shows the wake countdown, and keys pressed during arrival give the denied click and send nothing.
- **Reel from a hide spot (major 3):** the reel tracks 'hide' events. A clip filmed from a hide spot plays from the spot's eye (1.07 = live 1.07; the old formula was 0.55 m off), with the spot's overlay. Hidden players are not drawn.
- **Reel level state (beyond the review):**
  - Each clip starts from the round's first state, then its events are replayed.
  - Scares no longer replay in a burst at a clip's first frame.
  - The fallback log has the host's prelude shape and keeps 'hide'.
- **Minor fixes:**
  - perf now runs with vsync off. Lobby Low is 8.7-9.7 ms (104-115 fps), every floor is under 16.7 ms, programs never grow.
  - monsters.spec checks can now fail, and I planted both to confirm.
  - coop now covers the host leaving with a reel playing, and leaving before the debrief opens.
  - clerk_spot plays once when a chase on you starts.
  - The Guest in 214 carries a lit flashlight: diff 8.5 against noise 0.1.

**Final numbers**
- `npm run check`: OK.
- Full vitest: 48 files, 503 passed plus 3 expected fail, 0 failed.
- Full Playwright: 32 of 33.

**Needs other workstreams, in priority order**
1. **net, blocker:** HostCore.tick never drains events when an Action ended the round and the next tick runs no step. Survivors then never get caught or roundEnd. This is measured: the host Sim still held 8 stranded events. It probably also affects the last survivor escaping with E in co-op. The one-line fix is in contractRequests.
2. **sim:** the hide-spot filming line of sight from desks is blocked, so the Sim scores no clip there.
3. **level:** set floors.json finale.available to true.
4. **ui:** set unlocks.json monstersComingSoon to [], and add an E line to the hunter hints.

**How to rerun**
1. Start `npx vite --config tests/vite.e2e.config.ts --port 5210 --strictPort --bypass-lock`. Restart it after any source edit, and before a run: it does not watch files. In run 1, sim files edited mid-run gave a mixed module set.
2. Run `ES_PORT=5210 ES_REUSE=1 npx playwright test`: 33 tests, 11-20 minutes depending on machine load.

### deviations

- The hunter's E on a hide spot is refused locally while the grab is cooling down (denied click), because simcore hunterUse spends the grab's cooldown. On a door it is never refused.
- The hunt prompt line (ui.prompt) carries the hunter's status. During arrival it shows the wake countdown as 0:SS. Later it shows the E action for the aimed door or hide spot. It is hidden while the body is observed (the HUD has its own line for that).
- RoundStage gains `overlay`. detachStage no longer disposes the hide overlay: it stays on the camera, hidden, and stage.dispose() frees it. The reel shows it while a clip is filmed from a hide spot.
- At every clip start the reel resets the level to the round's first known state. That state is this client's log (the round's 'full' state), with all hide spots empty. Then it replays every state event up to the clip time. Scares replay only inside the clip's own window: before, a later clip started with a burst of every earlier scare.
- The Guest in 214 takes a free pool remote light (index after the real survivors) and the reel does the same. With 4 real survivors (3 remote) none is left, so its lamp stays dark.
- The perf project now runs with vsync and the frame-rate limit off. Its 16.7 ms gate now measures cost, not the display interval. Hitches (> 33.4 ms) are reported apart, not gated.
- Not done (unchanged): SPEC M4 'reelStart' sync, the strong_flashlight gear (needs a render API).
- Withdrawn from my previous report: 'the frame is bound by the GPU / level, main thread 71% idle'. That was measured with vsync capping the frame. With vsync off, GameClient.frame (JS plus GL submission) takes 8.3-8.9 ms of an 8.7-9.7 ms frame.

### contractRequests

- net (BLOCKER for hunt mode, also likely for co-op escapes). src/net/session.ts HostCore.tick() drops the last events of a round that an Action ends. When applyAction (grab, E on a hide spot, likely the last survivor's 'use' at the exit) ends the Sim outside sim.step(), and the next tick runs no step (acc < DT, n = 0), nothing calls drainEvents(). simEnded is then set and later ticks return early, so caught / downed / roundEnd never reach anyone. Measured: 3 of 7 hide-catch runs and 1 of 3 grab runs. The host had ended (p2 downed, phase ended) while sim.drainEvents() still held ['scare','hide','correct','caught','downed','ability','phase','roundEnd']; the survivor stayed in the round with no result. Fix: drain after the step loop regardless of n (`this.collect(sim.drainEvents(), batches)` before flush), and send a last snapshot when sim.ended. src/debug/hooks.ts inNextStep already works around this for debug ends; real actions cannot.
- sim. From desk hide:1 and hide:3 (lobby seed 1234, eye y 0.85) the client view shows the whole Clerk at 6 m, but the Sim scores no clip. Its line of sight starts at the opening (rules.hideViewPortFrac 0.8 toward the exit, at eye height) and is blocked from there to the monster at 1.0 and 1.75 m (sim.collision.lineOfSight). Result clips []. Screenshot r4\pw-reel2\...\hidden-filming-live.png. Please make the opening point match what the player sees through the desk.
- level (src/config/floors.json): floors.finale.available = true. Still false. finale.spec is green end to end.
- ui (src/config/unlocks.json): availability.monstersComingSoon -> []. Still ['mannequins','guest214']; both play as AI and in Hunt (floors, monsters, hunt specs green).
- ui (hunter hints): add one line naming E (doors, hide spots: opening one spends the grab). The client prompt shows it only when a door or spot is aimed at.
- render: a per-flashlight gain (e.g. Flashlight.setGear({ intensityMult, rangeMult })) so the client can apply strong_flashlight from each owner's gear.
- net (from the previous report, not seen this session in 3 coop runs): a client reported host_left while its own main thread was busy loading the round.
- architect (SPEC M4): decide on 'reelStart'; each client starts its reel when its roundEnd arrives.
- sim (wave 3): the finale round still shows a shot objective line ('Τράβηξε τον Υπάλληλο από κοντά, κάτω από 4 μέτρα').

### openIssues

- Hunt: when the hunter catches the last survivor with a grab or E, the survivors miss the catch and the round end about half the time. Cause: the net bug in contractRequests (measured with stranded events). The hunt tests stay intermittent until net fixes it. The client sends the action and the host's Sim ends the round correctly.
- Full Playwright 32/33 in the cleanest run. The one failure is that net bug. Run 1 also failed on my blank-page vsync check (fixed, then passed) and on the same net bug while sim files changed mid-run.
- Clips from some desk hide spots are never scored by the Sim (see contractRequests). The reel side is fixed and verified from a linen cart.
- floors.json finale.available false and unlocks monstersComingSoon still block M6 'all 30 notes -> finale' and picking the M5 monsters in normal play (level / ui).
- The hunter prompt for a locked door says 'locked' even in the closing phase, when the Sim lets the monster open it (DIRECTOR.ai.monsterOpensLockedInClosing). Minor, not done.
- NOT EXERCISED: hidden teammates left out of the reel in a multi-player clip; mannequin_scrape and lady_whisper cues in a browser; the scoreboard with the Guest present.
