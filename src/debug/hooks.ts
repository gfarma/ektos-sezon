// window.__ES test hooks (Playwright, console). Read-mostly: state(), frameStats(), level(), monster().
// The few that change things go through the same paths as a player (input keys, session actions), except
// teleport(), which moves the predicted body (the host validates it like any other move and may correct it).
import type { App } from '../main';
import type { Action, Vec3 } from '../sim/types';
import { missingStrings } from '../core/strings';

export interface EsHooks {
  ready(): boolean;
  screen(): string;
  state(): Record<string, unknown> | null;
  lobby(): unknown;
  joinCode(): string | null;
  frameStats(windowS?: number): unknown;
  level(): unknown;
  monster(): unknown;
  keys(down?: string[], up?: string[]): void;
  look(dYaw: number, dPitch: number): void;
  mouse(dx: number, dy: number): void;
  setLook(yaw: number, pitch: number): void;
  teleport(x: number, z: number): void;
  action(a: Action): void;
  sim(): unknown;
  debugDown(pid: string, at?: Vec3): unknown;
  debugEnd(): boolean | Promise<boolean>;
  debugMove(x: number, z: number): boolean | Promise<boolean>;
  debugCatch(pid: string): unknown;
  debugSpectate(pid: string): boolean | Promise<boolean>;
  overlay(on?: boolean): unknown;
  missingStrings(): string[];
  lastError(): string | null;
  result(): unknown;
  /** hunt mode, the monster player's side: body, abilities (seconds left), rings showing, grab hint */
  hunter(): unknown;
  /** the debrief reel: playing clip, frames drawn, data source; or why none plays */
  reel(): unknown;
  /** effects implementation in this build (render or client fallback) and their counts */
  fx(): unknown;
  /** hold the monster-proximity distortion at v (0..1), null = the game's own; returns the value in force */
  proximity(v?: number | null): number | null;
  /** hold the level's light flicker still (true: as it is now; false: the shared clock again); returns the held time */
  holdLights(on: boolean): number | null;
  /** open (true) / leave (false) the pause menu as a player would; then: menu up, local flag, Sim stopped, sim time */
  pause(on?: boolean): { menu: boolean; paused: boolean; simPaused: boolean; simTime: number } | null;
}

/** The host Sim's test door (src/sim/simcore.ts SimTestApi): every forced outcome is queued and applied at the start
 *  of the next Sim.step(), through the rule's own code path, so its events drain like any real change. */
interface TestSim {
  test: { down(pid: string): void; spectator(pid: string): void; end(): void; move(pid: string, pos: Vec3): void };
  tick: number;
  ended: boolean;
  players: Map<string, { pos: Vec3; yaw: number; life: string }>;
  monsters: Array<{ id: string; pos: Vec3; yaw: number; controlledBy: string | null }>;
}

function testSim(app: App): TestSim | null {
  const sim = app.session?.debugSim() as unknown as Partial<TestSim> | null;
  return sim?.test && sim.players && sim.monsters ? sim as TestSim : null;
}

/** Resolves with `done()`'s first truthy answer once a later Sim step ran (polled), or with false after `timeoutMs`. */
function afterStep<T>(sim: TestSim, done: () => T | false, timeoutMs = 3000): Promise<T | false> {
  const tick0 = sim.tick;
  const t0 = performance.now();
  return new Promise((resolve) => {
    const poll = () => {
      const v = sim.tick > tick0 || sim.ended ? done() : false;
      if (v !== false) { resolve(v); return; }
      if (performance.now() - t0 > timeoutMs) { resolve(false); return; }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function v(p: Vec3 | undefined | null): Vec3 | null { return p ? { x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3) } : null; }

export function installHooks(app: App): EsHooks {
  const hooks: EsHooks = {
    // playable: in the round, and the round no longer waits for its players (DECISIONS 22)
    ready: () => app.screen === 'round' && !!app.game?.active && !app.game.waitingForPlayers,
    screen: () => app.screen,
    state: () => {
      const g = app.game;
      const r = g?.currentRound;
      if (!g || !r) return null;
      const c = r.controller;
      const cam = g.camera;
      return {
        localId: g.localId,
        role: app.session?.role,
        phase: r.model.phase,
        life: r.me?.life ?? null,
        pos: v(c.pos),
        hostPos: v(r.me?.pos),
        eye: v({ x: cam.position.x, y: cam.position.y, z: cam.position.z }),
        // the view's look (from a hide spot: the spot's view); bodyYaw is the predicted body's own
        yaw: g.viewLook().yaw, pitch: g.viewLook().pitch, bodyYaw: c.yaw, gait: c.gait, stance: c.stance, stamina: c.stamina,
        hiddenIn: r.hiddenIn, carrying: r.me?.carrying ?? [], flashBattery: r.me?.flashBattery ?? null, camBattery: r.me?.camBattery ?? null,
        flashOn: r.flashOn, camUp: r.camUp, camMode: r.camMode, catchT: r.catchT, proximity: r.proximity,
        downs: r.me?.downs ?? 0, reviveProgress: r.me?.reviveProgress ?? 0,
        remotes: [...r.remotes.values()].map((p) => ({ id: p.id, pos: v(p.snap?.pos), life: p.snap?.life ?? null, visible: p.view.root.visible })),
        monsters: [...r.monsters.values()].map((m) => ({ id: m.id, kind: m.kind, pos: v(m.snap?.pos), ai: m.snap?.ai ?? null, pose: m.snap?.pose ?? null })),
        objective: r.model.objective,
        objectiveText: g.objectiveLines(r).map((l) => l.text),
        doors: r.model.doors.size, items: r.model.items.size,
        rings: r.rings.states(), markers: r.markers.count(),
        hunter: r.hunter ? { kind: r.hunter.kind, controlled: r.hunter.controlled, observed: r.hunter.observed } : null,
        timeLeft: r.latest?.timeLeft ?? null, simTime: r.latest?.time ?? null,
        stats: { ...r.stats },
        roundAgeS: app.roundAgeS(),
      };
    },
    lobby: () => app.session?.lobby() ?? null,
    joinCode: () => {
      const link = app.session?.joinLink();
      if (!link) return null;
      const m = /join=([^&#]+)/.exec(link);
      return m ? decodeURIComponent(m[1]) : null;
    },
    frameStats: (windowS = 5) => {
      const s = app.frames.window(windowS);
      const info = app.rc.renderer.info;
      return { window: s, programsNow: info.programs?.length ?? 0, quality: app.game?.qualityId() ?? null, size: [app.rc.width, app.rc.height], pixelRatio: app.rc.renderer.getPixelRatio() };
    },
    level: () => {
      const r = app.game?.currentRound;
      if (!r) return null;
      const L = r.layout;
      return {
        seed: L.seed, floor: L.floor, w: L.w, h: L.h, rooms: L.rooms.length, doors: L.doors.length, props: L.props.length,
        items: L.items.map((i) => ({ id: i.id, kind: i.kind, pos: i.pos })), hideSpots: L.hideSpots.map((h) => ({ id: h.id, kind: h.kind, eye: h.eye, exit: h.exit, yaw: h.yaw })),
        lights: L.lights.length, spawn: L.spawn, panel: L.panel, exit: L.exit,
        walkable: L.cells.filter((c) => c.zone !== 'void').length,
      };
    },
    monster: () => {
      const r = app.game?.currentRound;
      const m = r ? [...r.monsters.values()][0] : undefined;
      const sim = app.session?.debugSim() as unknown as { debug?: () => { monsters?: unknown[] } } | null;
      return m ? { id: m.id, kind: m.kind, snap: m.snap, debug: sim?.debug?.().monsters?.[0] ?? null } : null;
    },
    keys: (down = [], up = []) => {
      const st = app.game?.input.state;
      if (!st) return;
      for (const c of down) st.codeDown(c);
      for (const c of up) st.codeUp(c);
    },
    // like the mouse: from a hide spot it turns the spot's view (within its limits), otherwise the body's
    look: (dYaw, dPitch) => {
      const g = app.game;
      const r = g?.currentRound;
      if (!g || !r) return;
      const l = g.viewLook();
      if (r.hiddenIn) g.setLook(l.yaw + dYaw, l.pitch + dPitch);
      else r.controller.look(dYaw, dPitch);
    },
    setLook: (yaw, pitch) => app.game?.setLook(yaw, pitch),
    // raw mouse pixels into the input state (headless has no pointer lock, so no movementX): the ping wheel uses it
    mouse: (dx, dy) => app.game?.input.state.addMouse(dx, dy),
    teleport: (x, z) => app.game?.teleport(x, z),
    action: (a) => app.session?.sendAction(a),
    sim: () => app.session?.debugSim() ?? null,
    // Host/solo only, tests: down a player (optionally moved there first) exactly as a monster catch would (Sim.test).
    debugDown: (pid, at) => {
      const sim = testSim(app);
      const p = sim?.players.get(pid);
      if (!sim || !p) return { ok: false, reason: sim ? 'no such player' : 'not host' };
      const by = sim.monsters[0]?.id ?? 'm1';
      if (at) sim.test.move(pid, { ...at });
      sim.test.down(pid);
      return afterStep(sim, () => ({ ok: p.life === 'downed', by, at: v(p.pos) }));
    },
    // Host/solo only, tests: the monster steps up in front of the player and catches them (the catch rule, Sim.test).
    debugCatch: (pid) => {
      const sim = testSim(app);
      const p = sim?.players.get(pid);
      const m = sim?.monsters[0];
      if (!sim || !p || !m) return { ok: false };
      // 1 m in front of the player's view (yaw 0 looks toward -Z), facing them; set between two steps, and the queued
      // catch runs first thing in the next one, before the brain moves the body
      m.pos = { x: p.pos.x - Math.sin(p.yaw) * 1.0, y: 0, z: p.pos.z - Math.cos(p.yaw) * 1.0 };
      m.yaw = p.yaw + Math.PI;
      const mh = m as { headWorld?: number; headTarget?: number };
      if (typeof mh.headWorld === 'number') { mh.headWorld = m.yaw; mh.headTarget = m.yaw; } // looking straight at the victim
      const monster = v(m.pos);
      sim.test.down(pid);
      return afterStep(sim, () => ({ ok: p.life === 'downed', by: m.id, monster }));
    },
    // Host/solo only, tests: a player becomes a spectator now (as after bleed-out / being dragged away).
    debugSpectate: (pid) => {
      const sim = testSim(app);
      const p = sim?.players.get(pid);
      if (!sim || !p) return false;
      sim.test.spectator(pid);
      return afterStep(sim, () => p.life === 'spectator');
    },
    // Host/solo only, tests: move the LOCAL player on both sides (Sim.test.move: the host body, then a 'correct' brings
    // the predicted body); resolves once both are there. The hunt-mode monster player moves the body it drives.
    debugMove: (x, z) => {
      const sim = testSim(app);
      const id = app.session?.localId;
      if (!sim || !id) return false;
      const to = { x, y: 0, z };
      const at = (q: Vec3 | undefined) => !!q && Math.hypot(q.x - x, q.z - z) < 0.05;
      const p = sim.players.get(id);
      if (p) {
        sim.test.move(id, to);
        return afterStep(sim, () => at(p.pos) && at(app.game?.currentRound?.controller.pos));
      }
      const m = sim.monsters.find((b) => b.controlledBy === id);
      if (!m) return false;
      m.pos = to;
      app.game?.teleport(x, z);
      return true;
    },
    // Host/solo only, tests: end the round now (the Sim computes the result as at a normal end).
    debugEnd: () => {
      const sim = testSim(app);
      if (!sim) return false;
      sim.test.end();
      return afterStep(sim, () => sim.ended);
    },
    overlay: (on) => { if (on !== undefined) app.overlay?.toggle(on); return app.overlay ? { visible: app.overlay.visible, ...app.overlay.counts } : null; },
    missingStrings: () => missingStrings(),
    lastError: () => app.lastError,
    result: () => app.lastResult,
    hunter: () => {
      const r = app.game?.currentRound;
      const h = r?.hunter;
      if (!r || !h) return null;
      const now = performance.now() / 1000;
      const body = r.latest?.monsters.find((m) => m.id === h.controlled) ?? null;
      return {
        kind: h.kind, controlled: h.controlled, observed: h.observed, inRange: h.inRange,
        abilities: ['grab', ...h.abilities].map((id) => ({ id, left: +h.clock.left(id, now).toFixed(2) })),
        rings: h.rings?.count() ?? 0, ringsAdded: r.stats.noiseRings, reconciles: r.stats.reconciles, abilitiesSent: r.stats.abilitiesSent,
        pos: v(r.controller.pos), hostPos: v(body?.pos), pose: body?.pose ?? null, eye: v({ x: app.game!.camera.position.x, y: app.game!.camera.position.y, z: app.game!.camera.position.z }),
        camMode: r.camMode, useTarget: app.game!.hunterUseTarget(), uses: r.stats.hunterUses, heldDenied: r.stats.heldDenied,
        phase: r.latest?.phase ?? r.model.phase, simTime: r.latest?.time ?? null,
      };
    },
    reel: () => {
      const rl = app.reel;
      return rl ? { playing: rl.playing, ...rl.stats, sync: app.reelSync } : { playing: false, note: app.reelNote, waiting: !!app.reelPending };
    },
    fx: () => {
      const r = app.game?.currentRound;
      return {
        decals: r?.decals?.count() ?? null, wetPrints: r?.stats.wetPrints ?? null, lastPrint: v(r?.lastPrint), printMinY: r?.decals?.lowestY() ?? null,
        printSent: r?.decals ? r.decals.sentRange() : null,
        noiseRings: r?.hunter?.rings?.count() ?? null,
      };
    },
    pause: (on) => {
      const g = app.game;
      if (!g?.active) return null;
      if (on === true) g.showPause();
      else if (on === false) g.resumeForTest();
      return { menu: app.ui.screen === 'pause', paused: g.isPaused, simPaused: app.session?.paused() ?? false, simTime: app.session?.serverTime() ?? 0 };
    },
    holdLights: (on) => {
      const g = app.game;
      if (!g) return null;
      g.lightClockOverride = on ? (app.session?.serverTime() ?? 0) : null;
      return g.lightClockOverride;
    },
    proximity: (val) => {
      const g = app.game;
      if (!g) return null;
      if (val !== undefined) g.proximityOverride = val;
      return g.proximityOverride;
    },
  };
  (window as unknown as { __ES: EsHooks }).__ES = hooks;
  return hooks;
}
