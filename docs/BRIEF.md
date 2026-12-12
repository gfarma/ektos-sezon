# ΕΚΤΟΣ ΣΕΖΟΝ (Off Season) — Build brief (George's design bible, verbatim)

You are building a browser-based, first-person, co-op psychological horror game in Three.js. Read this whole brief before writing code. It is the design bible; when something is unclear, ask George (the owner) a short question **in plain, non-technical Greek**, and explain your progress to him the same way. Keep technical language for code, commits and notes to yourself.

---

## 1. The one-paragraph pitch

A group of 1–4 friends sneak into an abandoned beach hotel in Chalkidiki, closed for the winter, to shoot footage for their channel. Each carries a handheld camcorder with night vision. The worst things in the hotel can only be seen through the camera. Something that used to work there is still on shift. A round lasts 5–6 minutes: find what opens the exit, get the shot the round asks for, and get out. Get caught and you go down; your friends must come and shake you back up, loudly. Afterwards the group watches a highlight reel of the best footage, which earns points that unlock new floors, new monsters, gear and outfits. Over many runs, scattered notes reveal what happened at the hotel and unlock the true ending.

Tone: **psychological horror and uncanny valley, not gore.** Almost no blood. Fear comes from darkness, sound, things that are *almost* normal, and helplessness.

---

## 2. Fixed decisions (do not change without asking George)

| Topic | Decision |
|---|---|
| Engine | Three.js (latest stable), TypeScript, Vite. No Unity/Unreal. |
| Platform | Desktop browser only, keyboard + mouse, pointer lock. No mobile, no gamepad (for now). |
| Players | Solo, or co-op up to 4. |
| Modes | **Co-op**: everyone vs AI monster. **Hunt**: one player is the monster, the rest are survivors. |
| Voice chat | **None.** Use a quick-ping system instead (see §9). |
| Round length | 5–6 minutes. Built for replay (5–10+ runs feel different). |
| Hosting | Static site on **GitHub Pages**. No paid game server. |
| Language | All in-game text, signs, notes, UI in **Greek**. Code and comments in English. |
| Visual target | As realistic as a browser allows, with an uncanny edge. Must run on **mid-range laptops** (friends' machines). |
| Assets | Made by you. 3D models via **Blender run headless from the command line only** (never the GUI; George never opens Blender). Free CC0 textures and sounds may be downloaded. |
| Solo death | Caught while solo = round over immediately. No second chance. |
| Content | Psychological horror. No gore, no blood splatter, no on-screen violence beyond the catch. |

---

## 3. Tech stack

- **Three.js** (WebGLRenderer; keep WebGPU as an optional later upgrade), **TypeScript**, **Vite**.
- **pmndrs `postprocessing`** for effects (bloom, vignette, noise, chromatic aberration, custom camcorder/night-vision pass).
- **three-mesh-bvh** for fast collision (capsule vs level) and line-of-sight raycasts. No full physics engine unless needed.
- **Networking: WebRTC peer-to-peer via PeerJS** (free public broker for signalling). Host-authoritative: the host's browser runs the simulation, monster AI and rules; clients send inputs and receive state. Use Google STUN; add an optional TURN config (e.g. a free tier like Open Relay/Metered) for players behind strict routers, and show a clear Greek error if connection fails.
- **Audio:** Web Audio API (Three.js `PositionalAudio` / `AudioListener`), with HRTF panning, distance falloff and simple occlusion (muffle when walls are between source and listener).
- **Assets pipeline:** Blender headless Python scripts → glTF/GLB, Draco or Meshopt compression, textures as **KTX2 (Basis)**.
- **Persistence:** `localStorage` per player for unlocks, points, collected story notes, settings.
- **Deploy:** GitHub Actions → GitHub Pages on every push to `main`.

---

## 4. Lobby and joining

- Main menu (Greek): **Μόνος**, **Δημιουργία δωματίου**, **Σύνδεση με κωδικό**, **Ρυθμίσεις**, **Ξεκλειδώματα**, **Αρχείο** (collected notes).
- Host creates a room → gets a short code (e.g. `ΚΡΒ-482`, using Latin chars for the actual ID) and a shareable link `…/#join=CODE`. Friends open the link and land in the lobby.
- Lobby shows up to 4 players, nickname, outfit, ready state. Host picks mode (Co-op / Hunt), floor, monster (from unlocked), and in Hunt mode who is the monster (or random).
- If the host leaves mid-round, end the round cleanly for everyone with a Greek message. (Host migration is not required.)

---

## 5. Core loop of a round (5–6 min)

1. **Arrival** (≈20 s, calm): players start in the lobby/reception of the floor, lights mostly dead. The round's objective appears in the camcorder HUD.
2. **Objective** — varies per round, always two parts:
   - **Open the exit**: find N items that power or unlock the way out. Examples: 3 fuses for the electrical panel, 2 room keycards, the manager's key + the generator.
   - **Get the shot**: film a specific thing. Examples: «Τράβηξε τον υπάλληλο στο δωμάτιο 214», «Κατέγραψε το ασανσέρ να κινείται μόνο του», «Βίντεο 5 δευτερολέπτων από την πισίνα».
   - Items, rooms and the requested shot are chosen from pools using the round seed.
3. **Escape**: exit opens; at least one player must leave. Leaving without the shot is allowed but scores far less.
4. **Hotel closes**: at the time limit the hotel "closes" (lights die, doors lock, the monster becomes relentless). Anyone still inside is lost.
5. **Debrief**: highlight reel (§8), points, unlocks.

---

## 6. The player

- First person. Walk, sneak (crouch), run. **Running and sprinting make noise**; sneaking is near-silent. Stamina for sprinting.
- **Flashlight** (F): battery drains, flickers when low, batteries found in the level. Light makes you visible to the monster from farther away.
- **Camcorder** (hold right mouse): raises the camera; screen switches to the camcorder view with REC dot, timecode, battery, and **night vision** (green-grey, grainy, sees in darkness). Drains its own battery. Some anomalies and parts of monsters are **only visible through the camcorder** (render them on a layer only the camcorder pass shows).
- **Interact** (E): doors, drawers, items, hiding spots, revives.
- **Hiding**: wardrobes, under beds, behind the reception desk, linen carts. While hidden, the view is restricted; holding breath (hold Shift) reduces noise but drains stamina.
- **Bodies**: other players are visible as **people with a body that moves** (walk/run/crouch/downed), holding a flashlight and camcorder. Keep animations simple and procedural/cheap (a small set of clips or code-driven), not heavy.

---

## 7. Down and revive (inspired by Elden Ring: Nightreign)

- When the monster catches a player in co-op, they **fall down** instead of dying. A **ring** appears above them, visible to teammates (through walls, faint).
- Teammates revive by standing next to them and **hitting them repeatedly** (left click = slap/shake). Each hit fills the ring; if they stop, it drains slowly.
- **Each extra down in the same round needs more hits** (e.g. 3 → 6 → 10).
- **Every hit makes noise** the monster can hear. Reviving is a gamble.
- A downed player can look around and ping, but not move. If the ring drains fully after a long time, or the monster returns and drags them away, they become a **spectator** (follow cam on teammates, camcorder view only).
- All players down = round lost. **Solo: caught = round over.**

---

## 8. Footage, highlight reel and scoring

- While the camcorder is raised, the game evaluates the frame: anomalies, the monster, the objective target in view, distance, duration, how scary (monster close + in frame = big). Each good moment becomes a **clip** (start/end time + score).
- Record a **lightweight replay log** of the whole round on the host: all entity transforms + key events at ~10–15 Hz. This is what makes the reel possible without recording video.
- **Debrief screen**: the game replays the top 3–5 clips by re-rendering the replay log from that player's camcorder point of view, with the camcorder filter. Everyone watches together. Show per-player stats in Greek (πλάνα, φορές που έπεσε, σηκώσεις, χρόνος).
- Points come from: objective done, the requested shot, best clips, revives, escaping. Points are saved per player.

---

## 9. Communication without voice

- **Ping wheel** (hold Q): «Εδώ», «Βρήκα αντικείμενο», «Το τέρας!», «Κρύψου», «Τρέξε», «Βοήθεια». Pings show as markers in the world and a short text on screen.
- Pings are silent to the monster, except «Βοήθεια» from a downed player, which the monster can hear faintly.
- Optional small text chat in the lobby only.

---

## 10. Monsters

Shared AI basics (host-side):
- **Senses**: hearing (noise events with a position and loudness: running, doors, revive hits, dropping items), sight (cone, range reduced in darkness, increased if the player uses the flashlight).
- **States**: patrol → investigate (goes to the last noise) → stalk → chase → search (lost the target, checks nearby hiding spots) → back to patrol.
- **Learning across rounds**: remember which hiding spots players used often (localStorage on the host) and check them more.
- Uncanny motion: wrong timing (too still, then too fast), head turns that lag the body, too-long pauses.

Roster (first one available at start, the rest unlocked):
1. **Ο Υπάλληλος (The Clerk)** — tall, thin hotel employee in a faded uniform. Almost human. His smile is a little too wide and never changes; his proportions are slightly wrong. Through the camcorder his face is visibly wrong. Classic hunter. *Starter monster, vertical slice.*
2. **Οι Κούκλες (The Mannequins)** — shop-window mannequins from the hotel boutique. They move only when no one is looking at them (flashlight or eyes). Several at once.
3. **Η Κυρία της Πισίνας (The Lady at the Pool)** — **invisible without the camcorder**. You hear wet footsteps. You must film to see where she is, which drains the battery.
4. **Ο Ένοικος του 214 (The Guest in 214)** — imitates players: copies their footsteps, opens doors, uses pings. Sometimes there is one person too many in the group.

Monsters never kill on screen with gore. The catch is a short, sharp moment (face up close through static, sound cut), then down.

---

## 11. Hunt mode (one player is the monster)

- The monster player plays the chosen monster in first person: **faster and stronger**, but **sees blurry and dark** (desaturated, heavy vignette, short sharp range).
- **Noise becomes visible**: every noise a survivor makes shows up as an expanding ring/marker for a few seconds. Sneaking survivors are hard to find.
- Abilities on cooldown (e.g. cut the lights in a zone, slam a door, a short sprint lunge). Each monster type has one signature ability matching its AI personality.
- **Monster wins** if all survivors are down or still inside when the hotel closes. **Survivors win** if at least one escapes.
- Survivors' objective and revive rules stay the same.

---

## 12. The hotel and replayability

- **Floors** (start with one, unlock the rest): Ισόγειο/Ρεσεψιόν (start), Όροφος δωματίων, Υπόγειο (κουζίνες, πλυντήρια, λεβητοστάσιο), Πισίνα & Σπα, Ρετιρέ/Σουίτα.
- **Layouts change every run but stay fair**: build each floor from **hand-made modules** (corridor pieces, room types, junctions, stairwells, special rooms) assembled by a seeded generator with rules (guaranteed loop paths so you are never trapped in a dead end with the monster, at least N hiding spots per area, objective items spread apart, exit far from start). The **seed is shared over the network** so every client builds the same hotel.
- Also randomized per run: item positions, which doors are locked, which lights work, the requested shot, scripted scares.
- **Unlocks with points**: new floors, new monsters, outfits for the players, gear upgrades (bigger batteries, stronger flashlight, quieter shoes, a second camcorder battery).
- **Endings**:
  - Per round: «Ξέφυγαν όλοι», «Ξέφυγε μόνο ένας», «Δεν ξέφυγε κανείς», «Ξέφυγαν χωρίς το πλάνο».
  - **True ending**: collect all story notes across many runs (saved in the «Αρχείο»). Then a special final round becomes available that reveals what happened at the hotel.

---

## 13. Story (Greek)

- Hotel name: invent a plausible 1980s–90s Greek resort name (e.g. «Ξενοδοχείο Αιγαίον Μπιτς», Χαλκιδική). It closed suddenly one winter in the late 1990s.
- Write ~30 short notes in Greek, found as letters, guest-book pages, staff memos, cassette labels, VHS tags. They hint at the Clerk, a guest in 214, the pool, and why the season never ended for him. Keep it ambiguous and unsettling, not explicit.
- Greek signage everywhere: «ΡΕΣΕΨΙΟΝ», «ΕΞΟΔΟΣ ΚΙΝΔΥΝΟΥ», «ΑΠΑΓΟΡΕΥΕΤΑΙ Η ΕΙΣΟΔΟΣ», «ΠΙΣΙΝΑ», room numbers, old price lists in drachmas, faded summer posters.

---

## 14. Fear design — five layers

1. **Atmosphere**: real darkness, fog, dust in flashlight beams, dying fluorescent tubes that **flicker and buzz**, rain and sea outside, an elevator that moves by itself.
2. **Helplessness**: no weapons. Only hiding, running, and each other.
3. **Sound as danger**: everything you do makes noise the monster hears. Directional, occluded 3D audio. Silence is a warning too.
4. **Unpredictability — the Director**: a hidden system that tracks tension (monster distance, recent scares, time since last threat, player stress) and decides pacing, like Left 4 Dead's director. It creates calm stretches, then strikes. It spawns ambient events, fake scares, lights dying, doors opening, knocks.
5. **Few but earned scares**: rare jump scares, some fake ones. Uncanny changes: a corridor that wasn't there, a room suddenly made up and tidy, portraits whose eyes follow you, mannequins in new places, the reception bell ringing with no one there.

Solo tuning: the monster is a bit more aggressive and the director tightens pacing, so being alone never feels safe.

---

## 15. Graphics: realistic but runs on laptops

Realism comes mostly from **light, shadow, materials and post-processing**, not polygon count.

- **Baked lighting**: bake global illumination/ambient occlusion into **lightmaps** for each module in Blender (Cycles, headless). This gives the realistic soft look almost for free at runtime.
- **Dynamic lights are few**: each player's flashlight (spotlight with shadows for the local player; cheaper for others), plus a small number of flickering lights near the player. Use light cookies/IES-like textures for the flashlight.
- **Materials**: PBR with CC0 textures (Poly Haven, ambientCG): stained wallpaper, damp plaster, worn carpet, rusty metal, dirty tiles, water.
- **Atmosphere**: exponential fog, volumetric-looking light shafts (cheap cone meshes or a post pass on higher settings), floating dust particles.
- **Post-processing**: tone mapping (ACES/AgX), subtle bloom, vignette, film grain, light chromatic aberration; **monster proximity distorts the image** (tape tracking glitches, warping, desaturation).
- **Camcorder pass**: night vision, scanlines, timecode, REC, battery, compression artefacts.
- **Quality presets: Χαμηλά / Μεσαία / Υψηλά** + auto-detect on first launch. Low: no dynamic shadows except local flashlight at low res, half-resolution rendering with upscaling, minimal post. High: higher shadow maps, light shafts, SSAO.
- **Budgets (Medium)**: ≤ 250 draw calls, ≤ 600k triangles on screen, ≤ 300 MB GPU memory, 60 fps target on an Intel Iris Xe / GTX 1650-class laptop at Low/Medium. Measure and show an FPS counter in debug mode.

---

## 16. Assets — made by you

- **3D models**: write **Blender Python scripts run headless** (`blender -b -P script.py`) that build the modules and props procedurally or from simple primitives + modifiers, UV-unwrap, apply materials, bake lightmaps, and export GLB. Keep every script in the repo so any asset can be regenerated. George never opens the Blender GUI; hand-fixing in Blender is not an option.
- Props: reception desk, beds, wardrobes, bedside tables, old CRT TVs, luggage carts, linen carts, chairs, sun loungers, pool ladders, mannequins, portraits, fuse box, elevator, payphone, etc.
- **Characters** (players and the Clerk): humanoid meshes built in Blender headless with a simple rig. The Clerk's uncanniness should come from proportions (slightly long neck and arms), the fixed smile, and motion, not from detail. Keep triangle counts modest.
- **Textures**: download CC0 from Poly Haven / ambientCG; record source and licence in `ASSETS_LICENSES.md`.
- **Sounds**: download free sounds (Freesound CC0/CC-BY, Sonniss GDC royalty-free bundles, etc.) and generate some in code (drones, hums, tape noise). Record every source and licence in `ASSETS_LICENSES.md`. Credit CC-BY sounds in an in-game credits screen.

---

## 17. Networking details

- Host-authoritative. Host simulates monster AI, items, doors, objective, director, revive rings, timer. Clients send input (movement intent, look direction, actions) at ~30 Hz; host broadcasts snapshots at ~15–20 Hz; clients interpolate other players and predict their own movement.
- Shared **round seed** → identical level generation everywhere.
- Reliable channel for events (pickups, doors, downs, revives, pings, round state); unreliable/unordered channel for transforms.
- Solo mode runs the same host code locally with no network, so there is only one code path.
- Test multiplayer by opening several browser tabs/windows locally and with Playwright (headless Chromium can run multiple contexts).

---

## 18. Controls (shown in Greek in the settings)

WASD move · Mouse look · Shift run · C/Ctrl crouch · F flashlight · Right mouse (hold) camcorder · Left mouse interact-hit/revive · E use/hide · Q (hold) ping wheel · Tab scoreboard/objective · Esc menu. Rebindable. Mouse sensitivity, FOV, volume sliders, brightness calibration screen on first launch («Ρύθμισε τη φωτεινότητα ώστε το σύμβολο μόλις να φαίνεται»).

---

## 19. Milestones — build in this order, show George after each

**M0 — Setup (½ day).** Repo, Vite + TS + Three.js, lint, GitHub Actions deploy to GitHub Pages. A dark test room with flashlight and FPS counter is live at the Pages URL. Tell George the link.

**M1 — Vertical slice (the first playable).** This is the priority. One floor (Ισόγειο/Ρεσεψιόν + one corridor of rooms), hand-assembled from modules with baked lighting. One monster: **Ο Υπάλληλος** with hearing/sight AI. Flashlight, camcorder with night vision, hiding, noise. One objective (3 fuses + one shot). Down & revive. Solo and **co-op up to 4 via link**. Greek UI. Quality presets. Must be genuinely scary and run on a mid-range laptop. **Stop here, deploy, and ask George to play it with friends before continuing.**

**M2 — Replayability.** Seeded module-based level generator for the floor, randomized objectives and shots, the Director, more scares.

**M3 — Hunt mode.** Player-controlled monster with blurry vision, visible noise and abilities.

**M4 — Footage & progression.** Replay log, highlight reel, points, unlock screen, outfits, gear.

**M5 — More content.** New floors (rooms floor, basement, pool, penthouse) and monsters (Mannequins, Lady at the Pool, Guest in 214).

**M6 — Story & endings.** Notes, «Αρχείο», per-round endings, true ending round. Credits.

**M7 — Polish.** Performance pass on low-end laptops, audio mix, balancing, bug fixes, connection-error handling.

---

## 20. How to work

- Before M1, write a short plan (in Greek, plain language) and show it to George; then build.
- After each milestone: deploy, send George the link, and explain in 3–5 plain Greek sentences what he can try and what to look for. Ask for his reaction before the next milestone.
- When a design choice is not covered here, pick the option that makes the game scarier and more fun with friends, note it in `DECISIONS.md`, and mention it to George.
- Keep `DECISIONS.md`, `ASSETS_LICENSES.md` and a `README.md` (how to run locally, how to deploy) up to date.
- Test yourself before handing over: run the game headless with Playwright, take screenshots of key scenes, check the console for errors, open 2–4 tabs to test co-op, and check FPS with the Low preset.
- Never ship anything that needs a paid server or paid service without asking George.
