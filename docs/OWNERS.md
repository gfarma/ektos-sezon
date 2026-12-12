# File ownership (parallel work)

Each workstream edits only its own files. Contract files (`SPEC.md`, `docs/API.md`, `src/sim/types.ts`,
`src/level/layout.ts`, `src/level/api.ts`, `src/core/{rng,strings,events,config}.ts`, `tools/rules.mjs`) belong to
the architect; request changes in your report instead of editing them. New project rules go in `tools/rules/<name>.mjs`
(one file per rule, owned by whoever writes it).

| Workstream | Owns |
|---|---|
| textures | `tools/fetch_textures.mjs`, `public/assets/textures/**`, `src/config/materials.json`, `src/render/materials.ts`, `docs/licenses/textures.md` |
| audio | `tools/fetch_audio.mjs`, `public/assets/audio/**`, `src/config/audio.json`, `src/audio/**`, `docs/licenses/audio.md` |
| kit-props | `blender/common.py`, `blender/kit.py`, `blender/props.py`, `tools/blender.mjs`, `public/assets/models/{kit,props,items,held}.glb`, `tools/rules/glb-*.mjs` |
| characters | `blender/characters.py`, `public/assets/models/characters.glb`, `src/client/avatar/**` |
| level | `src/level/{generator,collision,navgrid,catalog,view}.ts` (+ tests), `src/core/assets.ts`, `src/config/floors.json`, `src/config/strings/signs.el.json`, `tools/rules/level-*.mjs` |
| sim | `src/sim/**` except `types.ts`, `src/config/{director,objectives}.json`, `src/config/strings/objectives.el.json` |
| net | `src/net/**` |
| render | `src/render/**` except `materials.ts`, `sandbox/render.html`, `src/sandbox/render.ts` |
| ui | `src/ui/**`, `src/persist/**`, `src/config/strings/ui.el.json`, `src/config/unlocks.json`, `sandbox/ui.html`, `src/sandbox/ui.ts` |
| client | `src/main.ts`, `src/client/**` except `avatar/`, `src/debug/**`, `tests/**`, `playwright.config.ts` |
