# ΕΚΤΟΣ ΣΕΖΟΝ — SPEC

Design bible: `docs/BRIEF.md` (George's brief, verbatim). Method: the owner's `GAME.md` notes (not part of this repository).
This file is the developer contract: what is fixed, where data lives, what is forbidden, what must be measured.
Module APIs: `docs/API.md`. Design choices in plain Greek: `DECISIONS.md`. File owners: `docs/OWNERS.md`.
Player-facing text is Greek; code, comments, this file are English.

---

## CONTEXT

- Web: Vite 8 + TypeScript 6 + three 0.187 (WebGLRenderer) + `postprocessing` 6 + `three-mesh-bvh` 0.10 + `peerjs` 1.5.
- Static site on GitHub Pages (`gfarma/ektos-sezon`), deploy by `.github/workflows/deploy.yml` on push to `main`
  (`npm ci`, `npm run build`, upload `dist/`). `vite.config.ts base './'` (works under any Pages sub-path).
- Blender 5.1 headless (`C:/Program Files/Blender Foundation/Blender 5.1/blender.exe -b --factory-startup
  --python-exit-code 1 --python <script> -- <args>`), scripts in `blender/`, output GLB in `public/assets/models/`.
  Every script prints `<TOKEN>=OK` at the end; the wrapper `tools/blender.mjs` reads the LOG FILE and fails on a missing
  token. Builds are byte-deterministic (rebuild with `ES_MODELS_OUT=<dir>` and compare sha256).
- Tests: `vitest` (`src/**/*.test.ts`, Node: sim, AI, generator, net codec, avatars, ui logic) and Playwright
  (`tests/*.spec.ts`, real browser with GPU: smoke, coop, perf, floors, hunt, reel, monsters, finale, determinism) against
  `tests/vite.e2e.config.ts` (the project config with no HMR / file watching) on port `ES_PORT` (default 5190).
- Commands: `npm run dev` (5180), `npm run check` (tsc + eslint + `node tools/rules.mjs`), `npm run build` (check +
  vite build), `npm test` (vitest), `npm run test:e2e` (Playwright), `npm run assets` (textures + audio + Blender).
  How-to details: `README.md`.

## ARCHITECTURE

### Chain of authority (who drives whom)

```
input (keyboard/mouse) → LocalPlayerController (client, predicts own movement against the same collision)
        → Intent (30 Hz, unreliable) + Action (reliable) ──→ [HOST] Sim.step (30 Hz fixed)
                                                              │  rules · monster AI · director · noise · revive · objective
        View ←── interpolated Snapshot (15 Hz, unreliable) ←──┤
        View ←── GameEvent (reliable, ordered) ←──────────────┘
```

- **One code path.** Solo = a host session (`net/session.ts` HostCore) with no remote peers. The host's own client
  talks to its Sim through the same `Session` interface as a remote client (direct call instead of a data channel).
- **Host-authoritative for everything except the local body's movement.** The client predicts its own position with
  the shared `CollisionWorld`; the host validates every intent (speed clamp, inside-wall check, frozen when downed/
  hidden, and the WAY of the move: a move through a closed door leaf, or through a wall/solid prop with no walking route
  ≤ `sweepPathFactor` × its length + `sweepPathSlackM`, is refused) and sends `correct` if it rejects one. Everything
  else (AI, items, doors, objective, revive, timer, scores, batteries, stamina) is decided only by the Sim.
- **The Sim is pure.** `src/sim/**` and `src/level/{layout,generator,collision,navgrid,catalog}.ts` never import from
  `client/`, `render/`, `ui/`, `audio/`, never touch `document`/`window`/WebGL. They run in Node under vitest.
  Persistence reaches the Sim only through the injected `SimHost` interface.
- **Clients never simulate rules.** They render snapshots, play events, and generate presentation (footstep sounds of
  remote players from their snapshot gait, door animation from door state).
- **Shared seed → identical level everywhere.** `generateLevel(floor, seed, { monster })` is deterministic (seeded PRNG
  only, no `Math.random`, no iteration over unordered keys, exactly-rounded math only). `roundStart` carries the seed
  and the monster, not the layout; host (`sim.ts buildLevel`) and clients (`game.ts`, the reel) pass the same three.
  The seed also picks the corridor skeleton (`ring`, `L`, `T`: floors.json `params.skeletons`). A seed whose re-rolls
  all miss the generator's own fairness check gets the floor's fallback plan (`params.fallback`) under the same seed,
  so the result is still a function of (floor, seed, monster).

### Units, axes, scale

- Metre. +Y up. three.js right-handed. Character forward = **+Z local** (glTF). Blender models face **−Y** with Z up;
  the glTF exporter maps Blender (x, y, z) → glTF (x, z, −y), so −Y becomes +Z.
- Camera yaw (Intent, PlayerSnap, MonsterSnap, spawn, hide spots): 0 = looking toward −Z, forward = (−sin, 0, −cos).
  Object yaw (props, doors, panel, exit): faces (sin, cos). `catalog.cameraYaw()` converts.
- Reference height: the survivor, **1.75 m** (eyes 1.62 standing, 1.05 crouched). The Clerk is **2.05 m** with neck
  and forearms 15 % longer than human proportion. Every rig is measured on its skeleton and scaled to these.
- Level grid: `CELL = 2.5 m`. Cell (cx, cz) spans world X ∈ [cx·CELL, (cx+1)·CELL], Z ∈ [cz·CELL, (cz+1)·CELL].
  Ceiling `WALL_H = 2.8`, half-wall thickness `WALL_T = 0.1` (each cell owns the half-wall on its side of an edge),
  doorway 1.0 × 2.1 m centred on the edge. Sides: `0 = N (−Z)`, `1 = E (+X)`, `2 = S (+Z)`, `3 = W (−X)`.
  These constants live in `src/config/kit.json` and are read by Blender scripts, the generator, collision and rules.
- Kit UVs are piece-local metres (u, v ∈ [−cell/2, cell/2] plus a per-piece offset). So every material on abutting kit
  pieces (zone floor/wall/ceiling, `M_trim`, pool basin/side/coping) needs `kit.cell / tiling` to be an integer
  (walls: along the wall only), or it tears at every cell edge. `tools/rules/materials-files.mjs` enforces it.

### Where data lives (numbers are data, never code)

| File | Contents | Read by |
|---|---|---|
| `src/config/tuning.json` | balance: sim/snapshot Hz, interp delay, round timers, player speeds/stamina/radius/eyes, equipment (flashlight, camcorder batteries), noise radii + wall/door factors, revive, catch, visibility, scoring, clips | sim, client, net, render |
| `src/config/kit.json` | grid/kit constants, kit pieces, material slots, pool depth/water/coping, door leaf gaps, arch and elevator widths | Blender, generator, collision, view, rules |
| `src/config/props.json` | prop kinds: GLB node, size, collision boxes, hide block (eye/yaw/exit), interact point, light anchor, materials; items; handheld | Blender, generator, collision, view, rules |
| `src/config/floors.json` | per floor (`extends` inherits): zones (`hideExempt`), room templates, generator + fairness params (`skeletons`, `generatorAttempts`, `fallback`, `selfCheck`, `hideView`, `monsterSpawns`), `available`; shared nav, kitSlots, fixtures, light states, flicker, signs, view feel numbers (ambient, bell, eyes, cull ...) | generator, catalog, view, ui, rules |
| `src/config/objectives.json` | exit kinds and shot kinds (pools per floor), shot evaluation, camcorder frame, text, objective scoring, reel sampling, round rules (intent/interaction validation) | sim |
| `src/config/monsters.json` | roster: brain, `visibleTo`, size, speeds, senses, behaviour, sounds, `hunt { speedMult, sightRange, abilities }` | sim, client, ui |
| `src/config/director.json` | tension, pacing phases, hints, scare catalogue (weights, cooldowns), shot triggers, room visits, closing, hunter AI numbers, `statue` (Mannequins), `mimic` (Guest) | sim |
| `src/config/hunt.json` | Hunt mode: `minPlayers`, `noiseToHunter { audibleOnly, alwaysWithinM }`, per-ability cooldown, `announce` ('all' / 'hunter'), radii/durations/aim limits, grab `rewindS`; `alwaysAllowed`, `extraAbilities`, `moveBudgetStartS` | sim, net, client, ui |
| `src/config/quality.json` | Low/Medium/High presets (render scale, pixel ratio, MSAA, shadows, light pool size, bloom, SSAO, shafts, dust, fog, texture size, anisotropy, AO strength) + auto-detect | render, view, ui |
| `src/config/materials.json` | `{ root, lowSuffix, macro, materials }`: PBR maps (any subset of color/normal/orm), tiling, tint, scroll, macro variation, fetch `process` ops | render/materials, tools/fetch_textures, rule |
| `src/config/audio.json` | sound bank (files / synth / bed, `loopAs`, compose/mix), engine numbers (buses, occlusion, duck, safety clipper, `loadSliceMs`, `lateDropS`), synth params (a block may inherit via `base`), ambience (per-floor beds, zones, phases, heartbeat, events, phrases in `ambience.phrases` + `floors.X.phrases`, ending music `ambience.ending`, reverbs), provenance (`sources`, `assets`) | audio, rules |
| `src/config/controls.json` | default key bindings + label keys | client, ui |
| `src/config/unlocks.json` | costs (the only place for floor costs), outfits, gear + effect names, `effectTargets` (tuning paths), `availability { monstersComingSoon, effectsApplied }`, gear slots | ui/persist, sim |
| `src/config/client.json` | client feel: camera (FOV, `fovCamcorder`), controller, head bob, hide, pings, rings, downed (`eyeY`), catch cam, viewmodel, hunter view, reel playback (incl. `reel.syncMaxWaitS`, `syncMaxLateS`), wet prints, monster cues, event sounds | client (the Sim reads `camera.fovCamcorder`, `downed.eyeY`) |
| `src/config/strings/*.el.json` | **all** Greek UI text (flat keys, `{param}` placeholders, each key defined once): ui, client, objectives, monsters, signs | `core/strings.ts t()` |
| `src/config/notes.el.json` | the 30 story notes + the finale (title, intro, objective, ending lines) | ui, persist, level |
| `src/render/render.json` | render feel: renderer/bench, post (tape, camcorder, proximity, hunter, downed, flash, playback, bloom, AO), light pool (assign interval, fades, occlusion, `minorKinds`), flashlight cookie + `gearRange`, noise rings (incl. `lifeS`, the only owner), decals, water, atmosphere | render |
| `src/net/net.json` | max players, name length (`profile.maxNameChars`), PeerJS prefix, STUN, channel ids/chunking (`relChunkChars`, `relMaxChunks`), timeouts, heartbeats, `stallCreditS`, `loadSilenceS`, clock (`clockRttSlackMs`, `clockJumpMs`)/interp, `reelStartMarginS`, quantisation (`quant`, `reelQuant`), `wireRev` | net, ui |
| `src/net/roomcode.json` | room code alphabet and format | net |
| `src/ui/ui.json` | UI presentation numbers: toasts, HUD (incl. `hud.fade` of non-critical lines), hunt hints + `hitReach`, note reader, reel strip, ending timing, camcorder OSD, brightness, lobby, ping wheel, control groups, clip tag priority | ui |
| `src/ui/credits.json` | software / tools credits (assets come from `docs/licenses/*.md`) | ui |
| `src/persist/defaults.json` | settings defaults, ranges (fov, sensitivity, volume, brightness), storage keys, binding limits, progress version | ui/persist |
| `src/client/avatar/{anim,outfits,rig}.json` | procedural animation numbers, outfits/skins/hair, rig measurements (`rig.json` is written by `blender/characters.py`) | avatars |

### Names (fixed before code)

- Player ids `p1..p4` (slot order in the lobby; host is `p1`). Monster ids `m1..`. Level entity ids are prefixed:
  `door:`, `item:`, `hide:`, `light:`, `prop:`, `anom:`, `sign:`, `panel:`, `exit:`, `note:`, `spawn:`.
- Round phases: `lobby → loading → arrival → play → escape → closing → ended`.
  `arrival` ≈20 s calm (monster dormant). `escape` = exit open. `closing` = time is up: lights die, doors lock, monster
  relentless, `tuning.round.closingSeconds` then `ended`.
- Player life: `alive | downed | spectator | escaped`. Gait: `idle | sneak | walk | run`. Stance: `stand | crouch`.
- Monster AI state: `dormant | patrol | investigate | stalk | chase | search | catch | drag`.
  Monster pose (what the view animates): `still | walk | run | lunge | search | grab | drag | twitch | frozen`.
- Monsters: `clerk` (brain hunter), `mannequins` (statue, several bodies), `pool_lady` (hunter, `visibleTo:
  'camcorder'`), `guest214` (mimic).
- Render layers: `0 WORLD`, `1 CAM_ONLY` (seen only through the camcorder), `2 EYE_ONLY` (seen only with the naked
  eye), `3 HUNTER_ONLY` (Hunt mode monster player), `4 VIEWMODEL`.
- Blender node prefixes inside GLBs: `KIT_*` kit pieces, `PROP_*` props, `ITEM_*`, `HELD_*`, `CHR_*` characters,
  `COL_*` collision (validation only), `ANCHOR_*` attach points, named for what attaches (`ANCHOR_hinge_L_stairs`,
  `ANCHOR_sign`, `ANCHOR_call`, `ANCHOR_fuse_0`, `ANCHOR_light_flashlight`, `ANCHOR_fp_hand_R` ...). The level view
  collects every `ANCHOR_*` child of a kit piece or prop by full name; door hinges are looked up by the prefix
  `ANCHOR_hinge_L` / `ANCHOR_hinge_R`.
- Characters (`characters.glb`): `CHR_survivor` (body, `_face_normal`, `_face_wrong`, outfit parts), `CHR_clerk`,
  `CHR_pool_lady`, `CHR_mannequin`, `CHR_fp_arms > CHR_fp_arm_R/L > ANCHOR_fp_hand_R/L`. Wrong faces are on
  `CAM_ONLY`, normal faces on `EYE_ONLY`.
- Bone names (all humanoids): `root, pelvis, spine, chest, neck, head, shoulder_L/R, upperarm_L/R, forearm_L/R,
  hand_L/R, thigh_L/R, shin_L/R, foot_L/R, toe_L/R`. Procedural animation drives these by name.

### Module map (each owner touches only its folder)

| Folder | Owns |
|---|---|
| `src/core/` | rng, events, assets loader, config access, strings `t()` |
| `src/sim/` | Sim, rules (round, objective, revive, noise, scoring, hunt abilities, clips, reel frames), `ai/` (senses, brains hunter/statue/mimic, observation), `director/` |
| `src/level/` | layout types, generator, catalog (+ deterministic math), collision (BVH), navgrid, view builder (`view.ts`, the only three-render file here) |
| `src/net/` | protocol + codec, transports (PeerJS, BroadcastChannel local, loopback), sessions, interpolation, room codes, ticker |
| `src/client/` | GameClient glue, input, controller, interaction, hiding, viewmodel, pings, spectator, hunt view, fx; `avatar/` humanoid + monster views |
| `src/render/` | renderer, post chain (camcorder / proximity / hunter / playback), light pool, flashlight, atmosphere, noise rings, decals, water, materials |
| `src/audio/` | audio engine, buses, positional + occlusion, procedural synths and ambience, bank |
| `src/ui/` | all DOM screens and HUD, CSS |
| `src/replay/` | client replay log, frames, reel player |
| `src/persist/` | localStorage settings/profile/progress/AI memory, unlock availability |
| `src/debug/` | FPS/frame stats, overlays, `window.__ES` test hooks |

### Lights

Three.js recompiles every material when the NUMBER of lights changes. So every light of a round is created once, at
round start, by `render/lights.ts` `LightPool`: the local flashlight (with shadow), 3 remote flashlights, 1 camcorder
IR spotlight, ONE `HemisphereLight` ambient fill, and `quality.lightPool` point lights. The level view builds no light:
its fill level is `LevelView.ambient()` (floors.json `view.ambient`), handed to `LightPool.setAmbient()`.
Lights are switched with `intensity`, never `visible`, never added/removed/cloned mid-round, never on a non-WORLD
layer; `tools/rules/render-lights.mjs` and the pool's own audit enforce it.

Pool point lights cast no shadow, so they are given only to ELIGIBLE fixtures, re-assigned every
`render.json lights.assignIntervalS` with cross-fades: a fixture is eligible if it is in the viewer's room and within
its range, or the viewer has line of sight to it (`setVisibility(collision.lineOfSight, layoutRoomOf(layout))`; rooms
from `withLayoutRooms`). One fixture is held by at most one slot. Minor kinds (`render.json lights.minorKinds`, exit
signs) only take slots that working fixtures leave free. The IR light shines only in frames rendered in camcorder or
hunter mode. Fixture flicker is `render/flicker.ts fixtureFlicker()`, shared by the light and the emissive tube.

### Netcode

- PeerJS, peer id `net.json peerIdPrefix` + room id on the public broker; Google STUN (`net.json stun`); optional TURN
  from the settings.
- Per client ONE PeerJS `DataConnection` labelled `rel` (reliable, ordered, raw: actions, events, lobby) plus ONE
  negotiated `RTCDataChannel` `unrel` on the same `RTCPeerConnection` (`{ negotiated: true, id: net.json
  unrelChannelId, ordered: false, maxRetransmits: 0 }`: intents, snapshots). PeerJS `reliable:false` only drops
  ordering and still retransmits, and a second DataConnection would open a second `RTCPeerConnection`.
- Messages are JSON with short keys and positional arrays (`net/codec.ts`), one codec for every transport.
  `PROTOCOL_VERSION = <package version>+<hash of the wire shape>`; mismatched builds refuse with `version_mismatch`.
- `rel` messages longer than `relChunkChars` are chunked (at most `relMaxChunks` parts); a message that would need more
  is never sent. Events go out batched per recipient per host tick.
- The highlight reel travels packed (mm / mrad / ms, `net.json reelQuant`) INSIDE the `roundEnd` event as
  `RoundResult.reel`; there is no separate reel message. An oversize `roundEnd` goes out without its reel, so every
  player still gets the result. `RoundResult.reelStartAt` is the host clock at the round end plus
  `tuning.round.endScreenDelayS` plus `net.json reelStartMarginS`; every client starts the reel when
  `session.serverTime()` reaches it (DECISIONS 15), waiting at most `client.json reel.syncMaxWaitS`; a page that opens
  its debrief later seeks forward by its lateness when that is ≤ `reel.syncMaxLateS`, else plays from the start.
- The host drains the Sim's events after every step, intent, action and tick, so a round ended by an action between
  steps still reaches everyone. Silence timeouts (`tuning.net.pingTimeoutS`) do not count a page's own stalls
  (`net.json stallCreditS`) or a peer that is loading its round (`loadSilenceS`).
- Local test transport over `BroadcastChannel` (`?net=local`) so co-op runs in several tabs without internet.
- Clients render remote entities `tuning.net.interpDelayMs` behind the newest snapshot.
- A host that leaves on purpose sends a farewell through the broker before closing links; a crashed host is noticed
  at the heartbeat timeout. Broker loss on a running host is a non-fatal `notice`, not an `error`.
- Late joiners are accepted, wait in the lobby (`LobbyState.inRound`, `players[i].inRound`) and play the next round.

## FORBID

- `Math.random()` anywhere in `src/sim/` or `src/level/` (use `core/rng.ts`). Iterating a `Map`/object to make a
  gameplay choice without sorting keys first.
- In layout code (`level/generator.ts`, `level/catalog.ts`): `Math.sin/cos/tan/asin/acos/atan/atan2/exp/log*/pow/
  hypot/cbrt` and `**`. They differ in the last bits between Node and browsers and break "same seed → same level".
  Use `catalog.ts` `dSinCos, dsin, dcos, datan, datan2, dlog, dhypot`. `tools/rules/level-detmath.mjs` enforces it.
- Greek characters in any `.ts` file. All player-facing text goes through `t()` and `src/config/strings/*.el.json`
  (story text: `notes.el.json`).
- Numbers for balance/feel inside code (speeds, radii, timers, costs, hit counts). They live in config JSON.
- Adding, removing or cloning a `THREE.Light`, or toggling `light.visible`, after round start.
- `if (kind === 'clerk')`-style branching per monster/prop/item/ability in shared code. A difference between kinds is a
  field in the config (e.g. `monsters.json: visibleTo: "camcorder"`), a brain class or ability function registered in a
  table, not an if-chain.
- Clients changing game state. A client sends intents/actions; only the Sim decides.
- Hand-written copies of data that can be derived (prop sizes typed twice, Greek objective text duplicated in code).
- Anything under the floor: no mesh, bone or effect below y = 0 of the floor it stands on (GAME.md §6). The pool basin
  pieces are the one designed exception (not walkable, behind a barrier collider).
- Paid services, accounts or keys in the repo.
- Gore.

## RULES OF THE MONSTERS (Sim)

- **Statue rule (Mannequins, `sim/ai/observe.ts`, DECISIONS 9).** A body is observed when the eye of any alive, downed
  or hidden (from the hide spot's eye) survivor could have it ON SCREEN, or when it stands in a lit flashlight beam,
  with line of sight to one of its points (`director.json statue.pointsFrac`: top of head, chest, knee, feet). "On
  screen" = the widest view a client may show: vertical `statue.observerVFovDeg` (≥ the largest FOV setting, checked
  by `tools/rules/sim-config.mjs`) at `observerAspect` (21:9), every edge widened by `observerMarginDeg` and sideways by
  the body's angular radius, tested for every yaw the view sweeps in the next `turnLeadS`. A raised camcorder does NOT
  observe. Observed = pose `frozen`: not a centimetre of movement, no turn, no catch. Unobserved bodies move fast,
  relocate unseen, never open hide spots. The client holds everything drawn while `frozen`.
- **Lady at the Pool:** `visibleTo: 'camcorder'`: her body is on `CAM_ONLY`; the naked eye gets only wet footprints
  (scare `wet_print`) and sounds.
- **Guest in 214 (mimic):** wears a survivor's look (`MonsterSnap.disguise { outfit, name, of }`), walks with the
  group, opens doors, sends fake pings (DECISIONS 10); turns hunter on a survivor left alone or filming its face.
- Caught while solo = the round ends at once (BRIEF §2).

## ACCEPTANCE (measured at runtime, numbers)

- `npm run check` exits 0; every rule reports PASS with a checked count > 0; each rule has a planted-violation self
  test (`node tools/rules.mjs --selftest`) that must FAIL on purpose. Zero checks = NOT EXERCISED, never PASS.
- Determinism: the same (floor, seed, monster) gives a byte-identical layout JSON in two runs (`generator.test.ts`)
  and in Node vs browser (`tests/determinism.spec.ts`: SHA-256 of every floor × 22 seeds, plus a planted one-ulp
  change that must hash differently).
- Fairness (`src/level/generator.test.ts`, 500 seeds per floor; `LEVEL_SEEDS=0` fails on purpose), every seed:
  - every walkable cell reachable from the spawn; a loop through the start area of ≥ `minLoopCells` cells; no dead end
    deeper than `maxDeadEnd` cells;
  - hide spots: ≥ `minHideSpotsPerZone` per zone AND per room, except zones whose floors.json entry has `hideExempt`
    (a reason string); from every corridor cell the nearest, and from every reachable cell the 2nd-nearest, hide spot
    ≤ `maxHideDistanceM` walk; hide view depth (median of 9 rays, ±20°) ≥ `hideView.clearM − stepM`; no hide exit
    overlaps a solid (player capsule); seeds 1–100: from every hide exit the best of 8 walking directions covers
    ≥ 0.5 m in 0.5 s;
  - objective items: the right count, all reachable, pairwise path ≥ `minItemSpacing` m; panel reachable;
    spawn → exit path ≥ `minExitDistance` m; guest-room count within `guestRooms` on guest floors; no required prop
    skipped;
  - nav paths never cross a pool basin; inner path pieces ≥ the largest agent radius (0.34 m) from solids and the
    basin edge, end pieces ≥ the player radius;
  - 2xx floors: room 214 present, unlocked and reachable; finale: the key inside 214, the reception bell reachable;
  - dressing: no sign inside a prop, a sign over the exit, direction signs ≤ `exitSignEvery` corridor cells apart.
- Lights: `renderer.info.programs.length` does not grow after `post.prewarm()` (no recompiles mid-round).
- Floor rule: lowest vertex of every skinned character in every procedural pose ∈ [−0.005, +0.03] m of the floor.
- Prop sizes: every `PROP_*` node bbox in the GLB within 2 cm of `props.json` size.
- Performance (Low preset, 1280×720, Playwright with GPU, vsync and the frame-rate limit off): mean frame time over a
  20 s scripted walk ≤ 16.7 ms on this laptop's Intel UHD iGPU; report p95, hitches > 33.4 ms, draw calls (≤ 250) and
  triangles (≤ 600k) from `renderer.info` over the same window, with sample count.
- Co-op: 4 Playwright pages joined through `?net=local`, positions of p2 seen by p3 within 0.5 m of p2's own after
  interpolation delay; a downed player revived by another; the round ends for all with the same outcome.
- Zero console errors in solo and 4-player runs.

---

## Milestones (design fixed; M1 built in wave 1, M3–M6 in wave 2, wave 3 integrates and polishes)

### M1 — Vertical slice (done)
- Ground floor, the Clerk, walk/sneak/run, stamina, flashlight, camcorder (night vision, `CAM_ONLY`), hiding, noise,
  fuses → panel → exit, one shot, closing, down & revive, solo and co-op up to 4 (`#join=CODE`), Greek UI, pings,
  settings, brightness calibration, quality presets + auto-detect, debug overlay (`?debug=1`, F3), rules and tests.

### M3 — Hunt mode
- Needs ≥ `hunt.json minPlayers` (2) connected players (DECISIONS 14): `hostStart` refuses with `hunt_needs_players`.
- The monster player's `Intent` drives the monster entity (`MonsterSnap.controlledBy`), speeds × `monsters.json
  <kind>.hunt.speedMult`, so every hunter is faster than a running survivor (DECISIONS 11); the brain is bypassed;
  the body is held through the arrival.
- Catch = `Action { a:'ability', id:'grab' }` within `tuning.catch.rangeM` with LOS, lag-compensated over
  `hunt.json abilities.grab.rewindS` (no auto-catch for a human hunter); `use` on an occupied hide spot opens it and
  catches (spends the grab cooldown).
- Abilities (`monsters.json <kind>.hunt.abilities`, numbers in `hunt.json`): every monster has `cut_lights` and
  `slam_door`; Clerk, Lady and Guest also `lunge`; then the signature: `bell` (Clerk), `swap` + `reposition`
  (Mannequins, no lunge), `drip` (Lady), `fake_ping` (Guest). `grab` is always allowed (`hunt.json alwaysAllowed`).
  Deceptive ones announce to the hunter only.
- Hunter view: `post.setHunterVision(true)` + `lightPool.setIR(true)`; noise events (`to: 'hunter'`) drawn by
  `render/noiseRings.ts` on `LAYER.HUNTER_ONLY` (lifetime `render.json noiseRings.lifeS`). The hunter is told only what
  the monster itself would hear at its body (`hunt.json noiseToHunter`: `propagate()` with the body's hearing, plus
  every noise within `alwaysWithinM`; DECISIONS 13).
- Win: monster wins if no survivor escapes; survivors win if ≥ 1 escapes.

### M4 — Footage & progression
- The Sim records reel frames (`sim/reel.ts`) and scores clips (`tuning.clips`, `ClipRef.points`); at `roundEnd` the
  host sends the top clips and the frames covering them inside `RoundResult.reel` (see Netcode). The client keeps its
  own replay log (`src/replay/log.ts`) as a fallback.
- Debrief reel (`src/replay/reel.ts`): replays inside the round's level (kept by `GameClient.detachStage()`), places
  avatars/monsters from the frames, renders from the clip owner's camcorder pose (a hide spot's eye when filmed from
  hiding) with the post chain in playback mode; starts on every client at `RoundResult.reelStartAt`.
- Points per player → `persist` progress; unlock screen spends them; outfits recolour `HumanoidView`; gear effects are
  multipliers the Sim reads from the roster entry (`unlocks.json effectTargets`); gear is sold only when every effect
  is in `availability.effectsApplied`.

### M5 — Floors and monsters
- Floors `rooms` (guest-room floor 2xx incl. 214), `basement` (kitchen, laundry, boiler room), `pool` (indoor pool &
  spa: the basin is NOT walkable, behind a barrier collider; water `render/water.ts`), `penthouse` (suite). Each =
  zones + templates in floors.json + kit pieces/props built by Blender. Monster bodies of several-body brains start at
  the level's `monster_spawn` points.

### M6 — Story and endings
- 30 notes in `src/config/notes.el.json`, placed by the generator per floor; picking one adds it to the player's
  Αρχείο (localStorage). All 30 → the `finale` floor unlocks: reception at night, room 214 open, ONE objective
  (DECISIONS 16): take the key of 214, bring it to reception, ring the bell — no shot. Taking the key makes the monster
  relentless after `relentlessDelayS`. Ringing it ends the round with `outcome: 'finale_complete'`, `RoundResult.finale
  = true` (`objective.exit.open` stays false). Clients then play `playEndingMusic` + `ui.ending` (the ending lines of
  `notes.el.json finale`), then the credits (every CC-BY asset), then the debrief.

### M7 — Polish
- Performance pass on the Low preset with the Intel iGPU, audio mix, balance from Sim bot rounds, connection errors,
  replayability (corridor skeletons ring / L / T per seed: done in wave 3), the playtest with George's friends.
