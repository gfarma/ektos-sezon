export const meta = {
  name: 'ektos-sezon-wave3',
  description: 'Wave 3: integration fixes and polish across 7 workstreams (review + fix), then an outside playtest panel on the whole game',
  phases: [
    { title: 'Build', detail: '7 workstreams in parallel, disjoint files' },
    { title: 'Review', detail: 'independent reviewer per workstream' },
    { title: 'Fix', detail: 'fix blocker/major issues' },
    { title: 'Playtest', detail: 'outside judges play the integrated game' },
  ],
}

const ROOT = 'C:\\Users\\George\\Desktop\\Games\\EKTOS_SEZON'
const SCRATCH = 'C:\\Users\\George\\AppData\\Local\\Temp\\claude\\s\\481515572416\\scratchpad'

const COMMON = `You are one of 7 parallel workstreams in WAVE 3 (integration + polish) of "EKTOS SEZON" (ΕΚΤΟΣ ΣΕΖΟΝ, "Off Season"), a browser first-person co-op psychological horror game (Three.js 0.187 + TypeScript 6 + Vite 8) in ${ROOT} (git repo, Windows 11; Git Bash and PowerShell; absolute paths).

STATE: M0–M6 features exist (all six floors lobby/rooms/basement/pool/penthouse/finale, all four monsters Clerk/Mannequins/Lady at the Pool/Guest in 214, Hunt mode, highlight reel, points/unlocks, 30 notes + Archive + true-ending finale). Wave 3 closes the integration gaps the wave-2 workstreams reported and polishes for a real playtest by the owner (George) and his friends on mid-range laptops.

Read first: SPEC.md, docs/BRIEF.md (owner's design bible), docs/OWNERS.md, DECISIONS.md (the architect's decisions 11–16 are new and binding), docs/reports/wave2.md (what every module REALLY exports now — the code is the truth), docs/reports/polish_todo.md, src/sim/types.ts (new: RoundResult.reelStartAt, ClipRef.points, LobbyState.players[i].inRound, MonsterSnap.disguise.of), src/level/api.ts, and the code you touch or call.

Method (binding, the owner's methodology GAME.md):
- Verify at runtime with numbers: measure before, implement, measure again; PASS only when the criterion is met; a FAIL stays FAIL with its numbers.
- A check that cannot fail is not a check: plant the bug, see the check catch it, restore.
- Visual things are LOOKED at (screenshots opened with Read) and measured.
- Zero checks = NOT EXERCISED, never PASS.
- Numbers in config JSON, never in code. No Greek in .ts files (Greek only in src/config/strings/*.el.json via t(), or notes.el.json). Code/comments English. Player-facing Greek plain and short.
- Nothing below the floor. No gore.

Parallel work rules:
- Edit ONLY files your workstream owns (docs/OWNERS.md + your assignment). Others edit theirs at the same time; re-read before relying on them.
- Contract files (SPEC.md, docs/*.md, src/sim/types.ts, src/level/layout.ts, src/level/api.ts, src/core/*.ts, src/config/{tuning,kit,props,monsters,quality,controls}.json, notes.el.json, tools/rules.mjs, package.json, tsconfig.json, eslint.config.js) belong to the architect — EXCEPT where your assignment grants one explicitly. Otherwise list needs in contractRequests.
- No npm install. Leave NO temporary test files inside src/ (they break tsc for everyone): probes go to the scratchpad or _tmp_* in the repo root (gitignored), deleted when done.
- Checks: npx tsc --noEmit -p . ; npx eslint <your paths> ; npx vitest run <your tests> ; node tools/rules.mjs (+ --selftest).
- Browser: npx vite --config tests/vite.e2e.config.ts --port <port> --strictPort --bypass-lock (background; kill after). Ports: net 5301, sim 5302, level 5303, client 5304, render 5305, ui 5306, docs 5307. GPU in headless Chromium: --ignore-gpu-blocklist --enable-gpu --use-angle=d3d11. Game URL params: ?autostart=solo|host|join&floor=<id>&seed=N&quality=low|medium|high&debug=1&nomonster=1&net=local&code=...&players=N; hooks window.__ES (src/debug/hooks.ts). Playwright suite: tests/*.spec.ts (ES_REUSE=1 + your own server on ES_PORT).
- Temp files/screenshots → ${SCRATCH}\\w3-<workstream>\\. Never commit or push.
- Final answer = the structured report for the architect (exact changes, numbers), not a message to a human.`

const WS = [
{ key: 'net', prompt: `Workstream: net (owns src/net/**, sandbox/net*, src/sandbox/net.ts; you may add "minPlayers": 2 to src/config/hunt.json "rules"-level root if absent — coordinate by reading it first; the sim workstream owns the rest of that file).
1. (The architect already patched HostCore.tick() to drain the Sim's events on every tick — see the comment in tick(); hunt.spec now passes.) Make it robust and PROVE it:  When applyAction (hunter grab, E on an occupied hide spot, the last survivor using the exit) ends the Sim outside sim.step() and the next tick runs no step, nothing drains the events; then simEnded short-circuits later ticks, so caught/downed/roundEnd never reach anyone (client measured 3/7 hide-catch and 1/3 grab runs). Fix: always drain after applyAction/applyIntent and on every tick (even with 0 steps) until the sim's events are empty, then stop. Test: vitest that plants exactly this (action ends the sim between steps) and shows every client receives roundEnd; e2e hunt grab 10/10.
2. RoundResult.reelStartAt: host sets it when sending roundEnd = host clock + lead (net.json); clients' sessions expose serverTime() for the client to start the reel at that moment. Measure the start-time spread across 4 local pages (target < 100 ms).
3. LobbyState.players[i].inRound from the per-slot state you already keep.
4. Hunt needs ≥ 2 players (DECISIONS 14): hostStart refuses a hunt round below hunt.json minPlayers with a clear error code the UI can show ('hunt_needs_players'); add it to NetErrorCode and tell the ui (contractRequests is fine — the ui workstream adds the Greek text).
5. The client reported a joiner getting 'host_left' while its own main thread was busy loading the round (level build can block 0.5–8 s): make the heartbeat timeout tolerant of the CLIENT's own stalls (e.g. measure inter-arrival using the client's own frame gaps, or pause the timer while the client reports loading) — measure with a planted 6 s main-thread block on a client.
6. coop.spec.ts / hunt.spec.ts must be green 3/3 runs (they are the client's files: report failures with cause, do not edit tests).` },

{ key: 'sim', prompt: `Workstream: sim (owns src/sim/** except types.ts, src/config/{director,objectives,hunt}.json, src/config/strings/objectives.el.json, tools/rules/sim-*.mjs).
1. Filming from hide spots: from desk hide spots (lobby seed 1234 hide:1, hide:3; eye y 0.85) the player's view shows the whole Clerk at 6 m but the Sim scores no clip, because the Sim's LOS starts at the opening (rules.hideViewPortFrac 0.8 toward the exit) and is blocked. Make the Sim's camcorder origin for a hidden player match what the client renders (the hide eye from the layout + the look direction), with LOS from there; verify for every hide kind (bed_double, wardrobe, reception_desk, linen_cart, locker, desk_office, counter_steel, laundry_table, sauna_bench, bar_counter, bed_king, suite_wardrobe) that a monster in plain view of the hidden eye produces a clip.
2. Multi-body spawns: use layout.shotTargets kind 'monster_spawn' (the level provides 6 spread points ≥ 28 m from players) for monster bodies instead of nav.randomPoint. Finale: NO shot objective (DECISIONS 16) — only the checkout. ClipRef.points = clipPoints(clip) on every clip in RoundResult (types.ts has the field now).
3. Hunter noise filter (DECISIONS 13): the hunter's 'noise' events only for noises the AI monster itself would hear at the hunter body's position (reuse your propagate/audibility), plus a small always-visible radius from hunt.json (e.g. 2 m) so the hunter is not blind next to a survivor. A hidden survivor holding breath = nothing. Test both ways.
4. generateLevel(floor, seed, { monster }) — the level offers GenOptions.monster so dressing mannequins disappear in Mannequins rounds; call it in buildLevel (sim.ts) and src/sim/testing/level.ts with start.monster (the client does the same in its files).
5. Balance pass with your bots (not a verdict — the playtest is): with tuning.noise.wallFactor now 0.72 (DECISIONS 12) and hunt speedMult raised (DECISIONS 11), re-run the 100-round baselines per monster kind and report the outcome distributions vs wave 2. If solo rounds are ~100% lost for any reasonable bot (FuseBot that hides when the monster is near), tune director/monster numbers so a careful solo player can win sometimes (target: a scripted careful bot escapes in 20–45% of solo Clerk rounds on the lobby floor), keeping co-op tense. Report every number you changed and why.
6. Delete any leftover temporary tests in src/sim (src/sim/_probe etc.); the full sim vitest suite must finish (the (h) 100-round test hit its 900 s limit under load: make it cheaper or split it).` },

{ key: 'level', prompt: `Workstream: level (owns src/level/{generator,collision,navgrid,catalog,view}.ts + tests, src/core/assets.ts, src/config/floors.json, src/config/strings/signs.el.json, tools/rules/level-*.mjs, sandbox/level.html, src/sandbox/level.ts; the 'hide' blocks of src/config/props.json).
1. Replayability (BRIEF §12, M2/M7): every floor and every seed uses the same corridor skeleton (two parallel E-W corridors joined at both ends). Add skeleton variety: at least 3 skeletons per real floor (e.g. the ring, an L with a loop, a T/cross with a loop around a central block, a long corridor with a parallel service corridor), chosen by seed, each with junctions and stairwell/elevator lobbies placed sensibly, all passing the full fairness suite over 500 seeds per floor (loops through the start area, max dead end, hide spots per zone, item spacing, exit distance, 214 reachable, finale key in 214). Top-down PNGs of each skeleton per floor that you LOOK at: does it read like that part of a real hotel?
2. Generation time: keep max ≤ 2 s per round build on this machine (measured max 8 s with retries); the penthouse needs up to 6 attempts — make the first attempt succeed more often; never return a failing layout (a deterministic fallback layout that passes).
3. Perf (Intel UHD Low): the render workstream measured per-frame texture uploads (texParameteri + texSubImage2D ≈ 15% of the frame) probably from BatchedMesh per-frame updates in view.ts cullSort / _updateDrawParameters; find the cause and remove the per-frame uploads (e.g. update instance/visibility textures only when culling results change, sort less often, fewer batches). Report Low/Medium 20 s walk mean/p95/max frame ms per floor before/after, draw calls, triangles (≤ 600k incl. shadows), programs stable.
4. Polish from the architect's look: the «ΑΛΚΥΟΝΙΣ ΜΠΙΤΣ» sign over the reception desk has the tops of its letters clipped (canvas text box) — fix every sign style the same way and check Greek accents/diacritics fit; door_above_out and elevator_above signs hang behind the 12 mm picture rail (kit-props measured 476/476 crossed): place them ≥ wallT + 0.013 m proud; minibar placed in guest rooms/suite; the finale floor must not contain the lobby's electrical room/fuse panel (not its objective); view.ambient 0.05 is invisible (≤ 1/255): set a level of darkness where unlit rooms show only the faintest silhouettes at default brightness (measure mean luma of an unlit room with the flashlight off: target 3–8 of 255), keeping «real darkness»; hide views of bed_king and sauna_bench look into unlit rooms — fine if the silhouettes target is met.
5. GenOptions.monster: keep it, document it in your report (the sim and client pass start.monster now).` },

{ key: 'client', prompt: `Workstream: client (owns src/main.ts, index.html, src/client/** except avatar/, src/replay/**, src/debug/**, tests/**, playwright.config.ts, src/config/client.json, src/config/strings/client.el.json). You are the INTEGRATOR: keep the game booting at all times while the others change their modules; adapt to real exports; finish with the whole suite green.
1. generateLevel(start.floor, start.seed, { monster: start.monster }) in game.ts and the replay's level rebuild (dressing mannequins must not double the monster).
2. Reel: start playback when session.serverTime() >= result.reelStartAt (net adds it; fall back to now if absent); call ui.debriefPlaylist(...) with the clips the reel really covers; captions use ClipRef.points.
3. Finale: show the true ending from RoundResult.finale (outcome finale_complete): start audio playEndingMusic(engine) (src/audio/ambience.ts) before ui.ending, stop it when ending's done; then credits; then the debrief. The objective HUD tick for checkout from obj.exit.checkout.done.
4. Gear: apply strong_flashlight via the render workstream's new Flashlight gear API (render adds e.g. setGear({ intensityMult, rangeMult })) for the local and remote flashlights from each roster entry's gear; then tell the ui to add flashIntensityMult/flashRangeMult to unlocks.json effectsApplied (contractRequests).
5. lights.setFixtures(withLayoutRooms(view.fixtures(), layout)); noise ring lifetime from render.json only (drop the client.json copy); hooks.ts uses Sim.test (down/spectator/end/move) instead of reaching into private methods; autostart=join must not setReady while lobby.inRound; the hunter's locked-door prompt in the closing phase says it can be opened; hidden-desk yaw reporting (ES.state().yaw 0 while the hide yaw is π) fixed.
6. Polish of the first-person view: look at the viewmodel arms + flashlight/camcorder in every floor (screenshots, LOOK) — they must read as hands holding real tools, lit by the world, never clipping into walls; the camcorder raise must feel quick and solid.
7. Before wave 3 the suite was 29/33 then (after the architect's net fix) hunt + finale green. Still failing: tests/monsters.spec.ts 'monster pool_lady: seen by the eye / the camcorder' — something of the Lady (body? shadow? wet prints? a light?) is visible to the NAKED eye (eye.bodyMax − noise ≥ 1): find exactly what and fix it at its owner (a camcorder-only monster must leave no trace for the eye except wet footprints and sounds, which the test must exclude by design). Tests: full Playwright suite (smoke, coop, hunt, floors, monsters, reel, finale, perf) green 3 runs in a row on a quiet machine (stagger with other agents: if the machine is loaded, say so with numbers). perf.spec: Low lobby 20 s walk mean ≤ 16.7 ms with vsync handling as it is now; report every floor. Add tests/determinism.spec.ts: hash JSON.stringify(generateLevel(f, s)) in the page (import '/src/level/generator.ts') vs Node for 6 floors × 22 seeds — equal.` },

{ key: 'render', prompt: `Workstream: render (owns src/render/** except materials.ts, sandbox/render.html, src/sandbox/render.ts, tools/rules/render-*.mjs).
1. Flashlight gear API: Flashlight.setGear({ intensityMult, rangeMult }) applied to intensity/distance/angle/cookie as appropriate, for local and remote flashlights; no program changes at runtime (measure renderer.info.programs before/after toggling).
2. noise ring lifetime: render.json is the single owner (the client drops its copy).
3. Perf with the level workstream: you measured texParameteri + texSubImage2D ≈ 15% of a Low frame. Trace the callers precisely (Chrome profile with stack traces via Playwright CDP Profiler) and tell the level workstream exactly which code uploads what each frame; fix anything on your side (e.g. render targets resized, textures marked needsUpdate per frame, DataTextures in effects).
4. Look pass: screenshots on every floor at Low/Medium/High (eye, camcorder NV, proximity 0.6, hunter vision, downed) on the real game (?autostart=solo&floor=...), LOOK at them, and tune post/exposure/fog/bloom numbers (render.json/quality.json values you own in render.json; quality.json is architect-owned → contractRequests) so: darkness is real but the flashlight beam reads clearly, night vision clearly sees the room, the pool water reads as water, emissive fixtures bloom without washing the screen. Report before/after pairs.` },

{ key: 'ui', prompt: `Workstream: ui (owns src/ui/**, src/persist/**, src/config/strings/ui.el.json, src/config/unlocks.json, sandbox/ui.html, src/sandbox/ui.ts, tools/rules/ui-*.mjs).
1. Strings: err.reel_lost.title/err.reel_lost («Ο οικοδεσπότης έφυγε» / «Έφυγε πριν φτάσουν τα πλάνα και οι πόντοι του γύρου.»), err.hunt_needs_players («Το Κυνήγι θέλει τουλάχιστον δύο παίκτες.»), the hunter hint line naming E (doors, hide spots: opening one spends the grab).
2. Debrief captions use ClipRef.points (drop the recomputation). Lobby: per-slot inRound from LobbyState.players[i].inRound; Hunt start disabled below 2 players with the reason shown.
3. unlocks.json: once the client confirms Flashlight.setGear is wired, add flashIntensityMult/flashRangeMult to effectsApplied (read src/client/game.ts and src/render/flashlight.ts to confirm before adding; ui-gear rule enforces it).
4. Look pass on the real game (not only the sandbox): menu → lobby → round HUD → camcorder OSD → pause → debrief with reel → unlocks → archive → note reader → ending → credits, at 1280×720 and 1920×1080; LOOK at every screen in context over the real 3D scene; fix readability/overflow/clutter; the HUD must stay minimal in a horror game (fade non-critical HUD lines after a few seconds of no change; objective visible on Tab and in the camcorder OSD). Report before/after.` },

{ key: 'docs', prompt: `Workstream: docs (granted for this wave: docs/API.md, SPEC.md, README.md, docs/OWNERS.md — the architect delegates the update to you; change NO code).
Bring the documentation in line with the code as it is now: read docs/reports/wave1.md, docs/reports/wave2.md, every contractRequests item there that asks to document something, and the real exports in src/**. Update: docs/API.md (every module's real public API — signatures as in the code, short semantics, incl. render LightPool/NoiseRings/DecalPool/water/PostChain playback, level LevelView.ambient/compile/GenOptions, net Session (hostStart opts, setPaused, inRound, netStats, notices, error codes), sim Sim/SimCore (test API, SimFlags, debug fields, scare kinds wet_print/bell_ring params, hunt abilities), ui methods added in wave 2, audio additions, client GameClient/deps), SPEC.md (Where data lives table incl. hunt.json, ui.json, defaults.json, render.json, net.json, audio.json contents; Netcode (one reliable PeerJS DataConnection + one negotiated unordered maxRetransmits:0 channel, reel inside roundEnd, chunked); Lights (pool HemisphereLight ambient, eligibility rule); ACCEPTANCE fairness criteria as the level tests enforce them; FORBID: deterministic math in layout code (catalog dsin/dcos…); the statue rule; finale), README.md (how to run, check, test (unit + e2e with ES_REUSE), rebuild assets (textures/audio/blender), deploy; what URL params exist for testing), docs/OWNERS.md rows for files added in wave 2. Verify every signature you write by grepping the code (list mismatches you could not resolve). Keep it concise and correct rather than long.` },
]

const BUILD_SCHEMA = {
  type: 'object',
  properties: {
    files: { type: 'array', items: { type: 'string' } },
    api: { type: 'string' },
    verification: { type: 'array', items: { type: 'string' } },
    deviations: { type: 'array', items: { type: 'string' } },
    contractRequests: { type: 'array', items: { type: 'string' } },
    openIssues: { type: 'array', items: { type: 'string' } },
    notesForIntegrator: { type: 'string' },
  },
  required: ['files', 'api', 'verification', 'deviations', 'contractRequests', 'openIssues', 'notesForIntegrator'],
}
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ok', 'needs_fix'] },
    issues: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string', enum: ['blocker', 'major', 'minor'] }, file: { type: 'string' }, problem: { type: 'string' }, evidence: { type: 'string' } }, required: ['severity', 'file', 'problem', 'evidence'] } },
    reran: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'issues', 'reran'],
}
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    findings: { type: 'array', items: { type: 'object', properties: {
      severity: { type: 'string', enum: ['blocker', 'major', 'minor'] }, where: { type: 'string' }, what: { type: 'string' }, evidence: { type: 'string' }, suggestion: { type: 'string' },
    }, required: ['severity', 'where', 'what', 'evidence', 'suggestion'] } },
    likes: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['findings', 'likes', 'summary'],
}

phase('Build')
const built = await pipeline(
  WS,
  (ws) => agent(`${COMMON}\n\n${ws.prompt}`, { label: `build:${ws.key}`, phase: 'Build', schema: BUILD_SCHEMA }),
  (report, ws) => {
    if (!report) return null
    return agent(`${COMMON}\n\nYou are the INDEPENDENT REVIEWER of wave-3 workstream "${ws.key}". Find what is wrong; do not confirm. Do not edit files.\nAssignment:\n---\n${ws.prompt}\n---\nIts report:\n${JSON.stringify(report, null, 2)}\n\nRe-run its verification with numbers; check the result in the real game where it applies; read the code for real bugs; check claims that could not fail; check ownership and that no temporary files were left in src/. Severity blocker/major/minor; needs_fix if any blocker/major.`, { label: `review:${ws.key}`, phase: 'Review', schema: REVIEW_SCHEMA })
      .then((review) => ({ report, review }))
  },
  (prev, ws) => {
    if (!prev) return null
    const serious = (prev.review?.issues || []).filter((i) => i.severity !== 'minor')
    if (!prev.review || prev.review.verdict === 'ok' || serious.length === 0) return { ws: ws.key, ...prev, fix: null }
    return agent(`${COMMON}\n\nYou continue wave-3 workstream "${ws.key}". Fix the reviewer's blocker and major issues (and cheap minor ones), re-run the affected verification with numbers, and return an updated full report.\nAssignment:\n---\n${ws.prompt}\n---\nPrevious report:\n${JSON.stringify(prev.report, null, 2)}\n\nReviewer findings:\n${JSON.stringify(prev.review, null, 2)}`, { label: `fix:${ws.key}`, phase: 'Fix', schema: BUILD_SCHEMA })
      .then((fix) => ({ ws: ws.key, ...prev, fix }))
  },
)

// Barrier: the playtest panel needs the whole integrated game.
phase('Playtest')
const JUDGE_COMMON = `You are an outside playtester of a browser horror game in ${ROOT} (run it locally; do NOT edit any file in the repo; work files go to ${SCRATCH}\\w3-judge-<your name>\\). Start a dev server: npx vite --config tests/vite.e2e.config.ts --port <your port> --strictPort --bypass-lock (background; kill after). Drive it with Playwright (Chromium with --ignore-gpu-blocklist --enable-gpu --use-angle=d3d11 --autoplay-policy=no-user-gesture-required; scripts copied to the repo root as _tmp_<name>.mjs, run from there, deleted after). Real keyboard and mouse input (page.keyboard, page.mouse) wherever possible; headless has no pointer lock, so window.__ES.look(dYaw, dPitch) / setLook(yaw, pitch) may turn the view. URL: http://localhost:<port>/?autostart=solo&floor=<lobby|rooms|basement|pool|penthouse|finale>&seed=N&quality=medium (add &net=local&autostart=host|join&code=XYZ123&players=N&name=... for several pages in ONE browser context). Take many screenshots and LOOK at them (Read tool). You are judged on concrete, reproducible findings with evidence (screenshot path, numbers, steps), not on opinions.`
const JUDGES = [
  { key: 'viewer', prompt: `${JUDGE_COMMON}\nYour port: 5311. You are the VIEWER (GAME.md §9 "Ο θεατής"): you do NOT read SPEC.md, BRIEF.md, docs/ or the code. You only see the game. Play several solo rounds on different floors and with different monsters (the lobby lets you pick monsters/floors; or use the URL). For each key moment (start of round, finding an item, putting it in, the monster spotting you, a chase, being caught, hiding, filming with the camcorder (hold right mouse), the exit opening, escaping, the debrief), save the frames and write down what you think happened and why, only from what is on screen. Report: every moment where you could not tell what was happening or what to do next (objective unclear, prompt missing, why you were caught, where to go, what an icon means); what confused you most; what you liked. Greek text: judge whether a Greek player would understand it.` },
  { key: 'scare', prompt: `${JUDGE_COMMON}\nYour port: 5312. You are a horror-game critic. Read docs/BRIEF.md §1, §10, §14 only (the intended fear design), not the code. Play solo rounds on every floor with every monster (Clerk, Mannequins, Lady at the Pool, Guest in 214) and judge against the brief: is it actually scary? Darkness real but readable? Do the monsters behave uncanny (too still, then too fast; head turns lagging)? Are there calm stretches and then strikes (the Director)? Are scares earned or cheap/repetitive? Does sound carry danger? Technical problems you see (things floating, clipping into walls, under the floor, popping lights, flicker that hurts the eyes, frame drops — report frame stats from window.__ES.frameStats(5)). Rank your top 10 changes that would most increase fear and fun, each with evidence.` },
  { key: 'coop', prompt: `${JUDGE_COMMON}\nYour port: 5313. You test PLAYING WITH FRIENDS: 4 pages in one browser context with &net=local (host + 3 joiners) in Co-op, and 2–3 pages in Hunt mode (one player is the monster). Read docs/BRIEF.md §4, §7, §9, §11 only. Check: joining by code and by link, the lobby, everyone sees everyone's bodies move correctly, pings (hold Q), downs and slap-revives (left click), spectators, the hunter's view (blurry, noise rings) and abilities (1–4), win/lose for both sides, the debrief with the highlight reel playing in sync on all pages, 'Ξανά' starting another round, a player leaving mid-round, the host leaving. Report every desync, stuck state, missing feedback, or rule that does not match the brief, with steps and evidence.` },
]
const judged = await parallel(JUDGES.map((j) => () => agent(j.prompt, { label: `judge:${j.key}`, phase: 'Playtest', schema: JUDGE_SCHEMA }).then((r) => ({ judge: j.key, ...r }))))

return { built: built.map((r, i) => r || { ws: WS[i].key, failed: true }), judged: judged.filter(Boolean) }
