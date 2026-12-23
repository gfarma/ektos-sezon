# File ownership (parallel work)

Each workstream edits only its own files. Contract files belong to the architect; request changes in your report
(`contractRequests`) instead of editing them, unless an assignment grants one explicitly. New project rules go in
`tools/rules/<name>.mjs` (one file per rule, owned by whoever writes it; listed below). Tests sit next to the code they
test and belong to that code's owner.

| Workstream | Owns |
|---|---|
| architect | `SPEC.md`, `DECISIONS.md`, `PLAN.md`, `ASSETS_LICENSES.md`, `README.md`, `docs/*.md`, `docs/reports/**`, `src/sim/types.ts`, `src/level/layout.ts`, `src/level/api.ts`, `src/core/{rng,strings,events,config}.ts`, `src/config/{tuning,kit,props,monsters,quality,controls}.json` (props.json `hide` blocks: level), `src/config/notes.el.json`, `src/config/strings/monsters.el.json`, `tools/rules.mjs`, `tools/notices.mjs`, `public/THIRD_PARTY_NOTICES.txt`, `LICENSE`, `CLAUDE.md`, `tools/rules/{greek-in-code,sim-purity,strings-unique,notes,no-private-data,licence-notices}.mjs`, `package.json`, `tsconfig.json`, `eslint.config.js`, `vite.config.ts`, `vitest.config.ts`, `.github/**` |
| textures | `tools/fetch_textures.mjs`, `public/assets/textures/**`, `public/libs/basis/**` (the KTX2 transcoder `core/assets.ts` loads; no Draco decoder ships), `src/config/materials.json`, `src/render/materials.ts` (+ `materials.test.ts`), `docs/licenses/textures.md`, `tools/rules/materials-files.mjs` |
| audio | `tools/fetch_audio.mjs`, `public/assets/audio/**`, `src/config/audio.json`, `src/audio/**`, `docs/licenses/audio.md`, `tools/rules/{audio-bank,audio-refs}.mjs` |
| kit-props | `blender/common.py`, `blender/kit.py`, `blender/props.py`, `tools/blender.mjs`, `public/assets/models/{kit,props,items,held}.glb`, `tools/rules/glb-*.mjs` |
| characters | `blender/characters.py`, `public/assets/models/characters.glb`, `src/client/avatar/**` (incl. `anim.json`, `outfits.json`, `rig.json`, `fparms.ts`, `guest.ts`, `mannequin.ts`, `monster.ts`), `tools/rules/characters-glb.mjs` |
| level | `src/level/{generator,collision,navgrid,catalog,view}.ts` (+ tests, incl. `detmath.test.ts`), `src/core/assets.ts`, `src/config/floors.json`, `src/config/strings/signs.el.json`, `tools/rules/level-*.mjs` (`level-floors`, `level-hide`, `level-detmath`), `sandbox/level.html`, `src/sandbox/level.ts`; in `src/config/props.json` ONLY the `hide` blocks (eye/yaw/exit), verified in-engine |
| sim | `src/sim/**` except `types.ts` (incl. `hunt.ts`, `reel.ts`, `ai/statue.ts`, `ai/mimic.ts`, `ai/observe.ts`, `testing/**`), `src/config/{director,objectives,hunt}.json`, `src/config/strings/objectives.el.json`, `tools/rules/sim-config.mjs` |
| net | `src/net/**` (incl. `net.json`, `roomcode.json`, `tools/{e2e,plant,vite.config}.mjs`), `sandbox/net.html`, `src/sandbox/net.ts` |
| render | `src/render/**` except `materials.ts` (incl. `render.json`, `noiseRings.ts`, `decals.ts`, `water.ts`, `uploads.ts`, `effects/**`), `sandbox/render.html`, `src/sandbox/render.ts`, `tools/rules/render-*.mjs` (`render-lights`, `render-program-keys`) |
| ui | `src/ui/**` (incl. `ui.json`, `credits.json`, `reader.ts`, `screens/ending.ts`), `src/persist/**` (incl. `defaults.json`), `src/config/strings/ui.el.json`, `src/config/unlocks.json`, `sandbox/ui.html`, `src/sandbox/ui.ts`, `tools/rules/ui-*.mjs` (`ui-keys`, `ui-gear`, `ui-hunt`) |
| client | `src/main.ts`, `index.html`, `src/client/**` except `avatar/` (incl. `fx.ts`, `hunt.ts`, `grayview.ts`), `src/replay/**`, `src/debug/**`, `tests/**` (incl. `vite.e2e.config.ts`), `playwright.config.ts`, `src/config/client.json`, `src/config/strings/client.el.json` |

Wave 3: the same table; its new files fall under the rows above by folder (`src/client/gear.ts`,
`tests/determinism.spec.ts`: client; `src/net/session.wave3.test.ts`: net; `src/sim/{hidefilm,reallevel.balance}.test.ts`:
sim; `src/ui/wave3.test.ts`: ui). The docs workstream of wave 3 was granted `docs/API.md`, `SPEC.md`, `README.md` and
this file. `docs/reports/wave1.md` and `wave2.md` record what each module really exported after each wave.

Note: `tools/rules/ui-keys.mjs` reads `docs/API.md` (the `type NetErrorCode = ...;` line and the
`closed: { reason: ... }` line) and checks that every code has an `err.<code>` / `err.<code>.title` string. Keep
those two lines in that shape.
