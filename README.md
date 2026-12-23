# ΕΚΤΟΣ ΣΕΖΟΝ (Off Season)

Co-op psychological horror for the browser (Three.js + TypeScript + Vite). Live at
<https://gfarma.github.io/ektos-sezon/>. Solo, co-op up to 4 (PeerJS, no server), or Hunt (one friend is the monster).

## Run locally

```bash
npm install
npm run dev        # http://localhost:5180
```

Co-op on one machine without internet: open several tabs with `?net=local` (BroadcastChannel transport); the host's
invite link keeps `?net=local`.

## Check

```bash
npm run check      # tsc + eslint (src, tools) + project rules: node tools/rules.mjs (exit code)
node tools/rules.mjs --selftest   # every rule must catch its planted violation
npm run build      # check + production build into dist/
npm run preview    # serve dist/ on http://localhost:4173
```

## Test

Unit tests (Node, `src/**/*.test.ts`):

```bash
npm test                                  # all of them (vitest run)
npx vitest run src/sim                    # one module
LEVEL_FLOORS=pool npx vitest run src/level/generator.test.ts -t "fairness over"   # 500-seed fairness, one floor (5-10 min)
LEVEL_SEEDS=0 npx vitest run src/level/generator.test.ts -t "catch planted|determinism"  # only the quick checks
SIM_LONG=1 npx vitest run src/sim/reallevel.m5.test.ts   # long real-level sweeps (split with SIM_FLOORS / SIM_MONSTERS)
```

Browser tests (Playwright, `tests/*.spec.ts`: smoke, coop, perf, floors, hunt, reel, monsters, finale, determinism).
Playwright starts its own dev server on port 5190 (`tests/vite.e2e.config.ts`: no hot reload, no file watching). To
reuse a server you started yourself:

```bash
npx vite --config tests/vite.e2e.config.ts --port 5190 --strictPort --bypass-lock   # restart it after any edit
ES_PORT=5190 ES_REUSE=1 npx playwright test                 # the whole suite (11-20 min)
ES_PORT=5190 ES_REUSE=1 npx playwright test --project=hunt  # one project
```

Net end-to-end (sandbox page, needs internet for the PeerJS scenarios):
`NET_BASE=http://localhost:5190/sandbox/net.html node src/net/tools/e2e.mjs all`.

### URL parameters (tests and debugging)

| Parameter | Effect |
|---|---|
| `?autostart=solo\|host\|join` | skip the menus and start (test mode: input works without pointer lock, no first-launch screens) |
| `&floor=<id>` | `lobby rooms basement pool penthouse finale` (solo/host) |
| `&monster=<kind>` | `clerk mannequins pool_lady guest214` (solo/host) |
| `&mode=coop\|hunt`, `&hunter=p2\|random` | host: game mode, who plays the monster |
| `&seed=N` | round seed (uint32) |
| `&players=N` | host autostart waits for N ready players |
| `&code=CODE` | `autostart=join`: the room to join (the host's code, e.g. from `__ES.joinCode()`) |
| `&name=...` | player name for autostart |
| `&gear=a,b` | autostart: the gear this player takes into the round, owned or not (the saved profile is not changed) |
| `&net=local` | BroadcastChannel transport (tabs on one machine); `&netLatency=ms&netJitter=ms&netLoss=0..1` simulate a bad link |
| `&quality=low\|medium\|high` | force a preset (skips auto-detect) |
| `&debug=1` | FPS counter and debug overlay (F3: nav grid, AI state, senses, noise, light pool) |
| `&nomonster=1` | Sim test flag: the monster stays in the level but never wakes (dormant) |
| `&nodirector=1`, `&nocatch=1` | Sim test flags: no scares / an awake monster never catches |
| `#join=CODE` | invite link: opens the join dialog |

Test hooks: `window.__ES` (`src/debug/hooks.ts`: state, frameStats, teleport, keys, debugEnd, reel, ...).
Sandboxes: `/sandbox/level.html?seed=N&floor=<id>&q=low&fog=game` (`&skeleton=ring|L|T` forces the corridor plan,
`&map=1` draws a top-down map), `/sandbox/render.html`, `/sandbox/ui.html?screen=<id>`,
`/sandbox/net.html?net=local`.

## Rebuild assets

```bash
npm run assets            # all three below
TEXTURE_CACHE=<dir> node tools/fetch_textures.mjs [--check] [--force=<folder|all>] [--only=a,b]   # CC0 textures -> KTX2
node tools/fetch_audio.mjs [--cache <dir>] [--force]                                            # CC0 sounds
node tools/blender.mjs kit | props [props|items|held] | all | verify | ktx2 [kit|props|items] | preview <glb> <outdir> [px]
```

- Textures come from ambientCG / Poly Haven per `src/config/materials.json`; `--check` is offline and also fails on a
  folder built from older parameters.
- Blender runs headless (`BLENDER=<path to blender.exe>` to override). A run succeeds only if its log has the
  `<TOKEN>=OK` line; the GLBs are then verified in Node. `ES_MODELS_OUT=<dir>` builds elsewhere (compare sha256 with
  `public/assets/models/`: builds are byte-deterministic).
- Characters: `"C:/Program Files/Blender Foundation/Blender 5.1/blender.exe" -b --factory-startup --python-exit-code 1
  --python blender/characters.py > blender/_logs/characters.log 2>&1`, then look for `CHARACTERS=OK` in the log.
- Licences of every downloaded asset: `ASSETS_LICENSES.md`, `docs/licenses/`.

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`: the tests of `.github/workflows/test.yml` (rules, build,
unit tests, browser smoke), then `npm ci`, `npm run build`, upload `dist/` to GitHub Pages. Nothing is uploaded if a
test fails. The same tests run on every pull request. The rest of the browser suite needs a graphics card: run it
locally before merging, including the two smoke tests tagged `@gpu`.

## Documents

- `PLAN.md` — the plan in plain Greek. `DECISIONS.md` — design choices not covered by the brief (Greek).
- `docs/BRIEF.md` — George's design bible. `SPEC.md` — architecture, data, rules, acceptance criteria.
- `docs/API.md` — every module's public API. `docs/OWNERS.md` — who edits which file.
- `docs/reports/` — what each workstream built, wave by wave.
- `ASSETS_LICENSES.md` — source and licence of every downloaded asset.
- `LICENSE` — all rights reserved. `public/THIRD_PARTY_NOTICES.txt` — third-party licences, rebuilt with
  `node tools/notices.mjs`.
