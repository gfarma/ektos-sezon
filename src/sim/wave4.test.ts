// Wave 4 ("fear and fairness", DECISIONS 17-22) on the fixture hotel: an encounter has a beginning, a middle and an end;
// the catch rule; the round clock waits for loading; batteries warn; hiding turns the light off; objective text counts
// what was found; the exit target starts; the hunter's grab takes the one aimed at; the Director's first beat, repeats
// and peaks; the Lady's lens reaction; the Mannequins' active bodies and steps; the Guest's solo imitation package.
// Every check has a planted twin that must fail it. Balance numbers on the real level: reallevel.balance.test.ts.
import { describe, expect, it } from 'vitest';
import type { GameEvent, Intent, PlayerId, Vec3 } from './types';
import { SimCore } from './simcore';
import { DIRECTOR, MIMIC, OBJECTIVES, STATUE, TUNING, encounterConfig, monsterConfig } from './params';
import { fixtureLevel } from './testing/level';
import { BotBase, IdleBot, ScriptBot, makeStart, memoryHost, runRound, type Bot, type BotCtx } from './testing/bots';
import { placePlayer, scenario, skipArrival } from './testing/scenarios';
import { HunterBrain } from './ai/hunter';
import { StatueBrain } from './ai/statue';
import { MimicBrain } from './ai/mimic';
import { foundCount, objectiveText, panelText } from './objective';
import { dist2, wrap, yawTo } from './geom';
import strings from '../config/strings/objectives.el.json';

const dt = 1 / TUNING.sim.hz;
const log = (...a: unknown[]) => console.log('[wave4]', ...a);
const E = DIRECTOR.encounter;
const CORRIDOR_W: Vec3 = { x: 12, y: 0, z: 6.25 };
const CORRIDOR_E: Vec3 = { x: 24, y: 0, z: 6.25 };

interface Timeline { spotted: number | null; hush: number | null; chase: number | null; lunge: number | null; lungeStillS: number; caught: number | null; holdS: number }

/** The Clerk guards the east end of the corridor; p1 walks in from the west and stands looking at it (no light). */
function encounter(o: { face?: boolean; plant?: (m: HunterBrain) => void; seconds?: number } = {}): Timeline {
  const s = scenario({ seed: 5, players: 1, guardAt: CORRIDOR_E, guardYaw: Math.PI / 2, flags: { directorDisabled: true } });
  placePlayer(s, 'p1', CORRIDOR_W, -Math.PI / 2);
  skipArrival(s);
  const m = s.monsters[0] as HunterBrain;
  o.plant?.(m);
  const look = { x: CORRIDOR_E.x, y: 1.6, z: CORRIDOR_E.z };
  const away = { x: CORRIDOR_W.x - 10, y: 1.6, z: CORRIDOR_W.z };
  // face false: it walks in looking back the way it came and never turns to the body
  const bot = new ScriptBot([
    { set: { lookAt: o.face === false ? away : look } },
    { goto: { x: 17.5, y: 0, z: 6.25 }, gait: 'walk' },
    { wait: 999 },
  ]);
  if (o.face === false) placePlayer(s, 'p1', CORRIDOR_W, Math.PI / 2);
  const tl: Timeline = { spotted: null, hush: null, chase: null, lunge: null, lungeStillS: 0, caught: null, holdS: 0 };
  let inLunge = false;
  runRound(s, { p1: bot }, {
    maxSeconds: o.seconds ?? 40,
    onTick: (q, evs) => {
      const t = q.time;
      for (const e of evs) {
        if (e.e === 'scare' && e.kind === 'spotted' && e.params?.target === 'p1' && tl.spotted === null) tl.spotted = t;
        if (e.e === 'scare' && e.kind === 'hush' && e.params?.cue === 'charge' && tl.hush === null) tl.hush = t;
        if (e.e === 'caught' && tl.caught === null) tl.caught = t;
      }
      const snap = m.snapshot();
      if (tl.spotted !== null && tl.chase === null && snap.ai === 'stalk' && snap.pose === 'still' && q.monsterSpeedOf(m.id) < 0.01) tl.holdS += dt;
      if (snap.ai === 'chase' && tl.chase === null) tl.chase = t;
      if (snap.pose === 'lunge' && tl.lunge === null) { tl.lunge = t; inLunge = true; }
      if (inLunge) { if (q.monsterSpeedOf(m.id) < 0.05 && snap.pose === 'lunge') tl.lungeStillS += dt; else inLunge = false; }
    },
  });
  return tl;
}

describe('an encounter has a beginning, a middle and an end (DECISIONS 17)', () => {
  it('spotted (a sting to the victim, it stands and stares) -> the approach -> the hush before the charge -> a chase; the lunge only after lungeMinChaseS of chase and after a standing wind-up of windupS; planted (no middle, no wind-up): it all comes at once', () => {
    const tl = encounter();
    const fmt = (x: Timeline) => JSON.stringify(Object.fromEntries(Object.entries(x).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 100) / 100 : v])));
    log(`encounter timeline (s): ${fmt(tl)}`);
    const ok = (x: Timeline) => x.spotted !== null && x.chase !== null && x.hush !== null
      && x.holdS >= E.spotHoldS[0] - dt
      && x.chase - x.spotted >= E.spotHoldS[0] + E.stalkS[0] - dt
      && x.hush <= x.chase && x.chase - x.hush >= Math.min(E.hushLeadS, E.stalkS[0]) - 2 * dt
      && (x.lunge === null || (x.lunge - x.chase >= E.lungeMinChaseS - dt && x.lungeStillS >= E.windupS - 2 * dt))
      && (x.caught === null || x.caught - x.spotted >= 2);
    expect(ok(tl)).toBe(true);
    expect(tl.caught).not.toBeNull();
    const planted = encounter({ plant: (m) => { m.enc = { ...m.enc, spotHoldS: [0, 0], stalkS: [0, 0], lungeMinChaseS: 0, windupS: 0 }; } });
    log(`planted (no middle): ${fmt(planted)}`);
    expect(ok(planted)).toBe(false);
  });

  it('the catch rule: a victim who never looks at it is caught only ignoredWarnS after the warning; one who watches it come, much sooner; planted (no seen rule): the one looking away is caught as soon', () => {
    const watching = encounter();
    const away = encounter({ face: false });
    log(`warning -> catch: watching ${((watching.caught ?? NaN) - (watching.spotted ?? NaN)).toFixed(1)} s, looking away ${((away.caught ?? NaN) - (away.spotted ?? NaN)).toFixed(1)} s (ignoredWarnS ${E.ignoredWarnS})`);
    expect(away.caught).not.toBeNull();
    expect(away.caught! - away.spotted!).toBeGreaterThanOrEqual(E.ignoredWarnS - 0.1);
    expect(watching.caught! - watching.spotted!).toBeLessThan(E.ignoredWarnS);
    const planted = encounter({ face: false, plant: (m) => { m.enc = { ...m.enc, seenS: 0, ignoredWarnS: 0 }; } });
    log(`planted, looking away: ${((planted.caught ?? NaN) - (planted.spotted ?? NaN)).toFixed(1)} s`);
    expect(planted.caught! - planted.spotted!).toBeLessThan(E.ignoredWarnS - 0.1);
  });

  it('the catch rule itself (HunterBrain.fairCatch): never a survivor this body never warned (nor a witness who never had it on screen); a warned one in front within catchWarnS; behind, only once seen for seenS or the warning ignoredWarnS old; planted (warned set): the same survivor is fair game', () => {
    const s = scenario({ seed: 5, players: 1, guardAt: CORRIDOR_E, guardYaw: Math.PI / 2, flags: { directorDisabled: true } });
    placePlayer(s, 'p1', { x: 23, y: 0, z: 6.25 }, Math.PI / 2); // 1 m west of the body, facing west: the body behind it
    skipArrival(s);
    s.step(dt);
    const m = s.monsters[0] as HunterBrain;
    const w = s['aiWorld' as keyof SimCore] as unknown as { survivors(): Array<{ id: string }>; time: number };
    const view = () => w.survivors().find((v) => v.id === 'p1')!;
    const fair = () => (m as unknown as { fairCatch(v: unknown): boolean }).fairCatch(view());
    const priv = m as unknown as { warned: Record<string, number>; onScreenT: Record<string, number[]>; t: number };
    const never = fair();
    priv.warned.p1 = priv.t - 0.5; // just warned, the body behind it
    const freshBehind = fair();
    priv.warned.p1 = priv.t - E.catchWarnS - 0.5; // warned a while ago, never looked
    const oldUnseen = fair();
    priv.onScreenT.p1 = Array.from({ length: Math.ceil(E.seenS / dt) + 1 }, (_, i) => priv.t - i * dt);
    const oldSeen = fair();
    priv.onScreenT.p1 = [];
    priv.warned.p1 = priv.t - E.ignoredWarnS - 0.1;
    const ignored = fair();
    log(`fairCatch: never warned ${never}, warned 0.5 s ago behind it ${freshBehind}, warned ${E.catchWarnS + 0.5} s ago never seen ${oldUnseen}, seen ${E.seenS} s ${oldSeen}, warning ${E.ignoredWarnS} s old ${ignored}`);
    expect([never, freshBehind, oldUnseen, oldSeen, ignored]).toEqual([false, false, false, true, true]);
  });
});

describe('fairness rules (DECISIONS 20, 22; wave 3 playtest)', () => {
  const intent = (seq: number, pos: Vec3, o: Partial<Intent> = {}): Intent => ({ seq, pos, yaw: 0, pitch: 0, stance: 'stand', gait: 'idle', flashlight: false, camcorder: false, holdBreath: false, ...o });

  it('the round clock waits for every player to load (first intent or markLoaded): the arrival lasts, the time left stays full, the monster sleeps; a player who never loads holds it at most rules.loadWaitMaxS; planted (no wait): the clock runs from the start', () => {
    const mk = (awaitLoad: boolean) => new SimCore({ start: makeStart({ seed: 3, players: 2 }), host: memoryHost(), level: fixtureLevel(), awaitLoad });
    const s = mk(true);
    const p1 = s.players.get('p1')!;
    let seq = 1;
    for (let i = 0; i < Math.round(30 / dt); i++) { s.applyIntent('p1', intent(seq++, p1.pos)); s.step(dt); }
    const at30 = { phase: s.phase, timeLeft: s.snapshot().timeLeft, ai: s.monsters[0].ai, waiting: s.debug().loading.waiting, aliveT: p1.aliveT };
    s.markLoaded('p2');
    for (let i = 0; i < Math.round((TUNING.round.arrivalSeconds + 1) / dt); i++) { s.applyIntent('p1', intent(seq++, p1.pos)); s.step(dt); }
    const after = { phase: s.phase, timeLeft: s.snapshot().timeLeft };
    log(`loading: at 30 s ${JSON.stringify(at30)}; ${TUNING.round.arrivalSeconds + 1} s after p2 loaded ${JSON.stringify(after)}`);
    expect(at30.phase).toBe('arrival');
    expect(at30.timeLeft).toBe(s.start.durationSeconds);
    expect(at30.ai).toBe('dormant');
    expect(at30.waiting).toEqual(['p2']);
    expect(at30.aliveT).toBe(0); // the debrief's time alive counts from the round clock
    expect(after.phase).toBe('play');
    expect(after.timeLeft).toBeCloseTo(s.start.durationSeconds - TUNING.round.arrivalSeconds - 1, 0);
    // a player who never loads: the clock starts anyway at loadWaitMaxS
    const t = mk(true);
    for (let i = 0; i < Math.round((OBJECTIVES.rules.loadWaitMaxS + TUNING.round.arrivalSeconds + 2) / dt); i++) { t.applyIntent('p1', intent(i + 1, t.players.get('p1')!.pos)); t.step(dt); }
    expect(t.phase).toBe('play');
    // planted: no wait (SimCore default): 30 s in, the round is in play
    const u = mk(false);
    for (let i = 0; i < Math.round(30 / dt); i++) u.step(dt);
    expect(u.phase).toBe('play');
    expect(u.players.get('p1')!.aliveT).toBeGreaterThan(29);
  });

  it('hiding turns the flashlight off (no light, no drain while hidden) and back on when it comes out; planted (a client that keeps sending flashlight on while hidden): still off', () => {
    const s = scenario({ seed: 3, flags: { monsterDisabled: true, directorDisabled: true } });
    skipArrival(s);
    const spot = s.hides.find((h) => h.def.kind === 'wardrobe')!;
    placePlayer(s, 'p1', spot.def.exit);
    const p = s.players.get('p1')!;
    let seq = 1;
    s.applyIntent('p1', intent(seq++, p.pos, { flashlight: true }));
    s.step(dt);
    expect(p.flashlight).toBe(true);
    s.applyAction('p1', { a: 'use', id: spot.def.id });
    expect(p.hiddenIn).toBe(spot.def.id);
    const b0 = p.flashBattery;
    for (let i = 0; i < 60; i++) { s.applyIntent('p1', intent(seq++, p.pos, { flashlight: true })); s.step(dt); }
    expect(p.flashlight).toBe(false);
    expect(s.snapshot().players[0].flashlight).toBe(false);
    expect(p.flashBattery).toBe(b0);
    s.applyAction('p1', { a: 'unhide' });
    expect(p.hiddenIn).toBeNull();
    expect(p.flashlight).toBe(true);
  });

  it('objective text counts what was FOUND and what was put in; the panel reads done once the exit opens; the exit target starts (scare exit_powered, dead lights near it come on)', () => {
    const s = scenario({ seed: 3, flags: { monsterDisabled: true, directorDisabled: true } });
    skipArrival(s);
    const st = s.objective.state;
    const kind = st.exit.itemKind;
    const t0 = objectiveText(st, 'clerk').exit;
    const t1 = objectiveText(st, 'clerk', [kind, kind]).exit;
    log(`exit text: ${t0.key} ${JSON.stringify(t0.params)} | carrying two: ${JSON.stringify(t1.params)} | ${(strings as Record<string, string>)[t1.key]}`);
    expect(t0.params.found).toBe(0);
    expect(t1.params.found).toBe(2);
    expect(t1.params.inserted).toBe(0);
    expect(foundCount(st, [kind, kind, kind, kind, kind])).toBe(st.exit.required); // never more than required
    // two kinds with a spare (key_generator: the manager key and a fuel can, one spare can): the fuel can put in, the
    // spare carried, the key still missing: 1 of 2 found when the per-kind inserted counts are known (the Sim's
    // ObjectiveRuntime.delivered); the key put in and the can carried: 2 of 2. Without them (planted: what a client
    // sees today) the spare counts as the key
    const kg = { ...st, exit: { ...st.exit, kind: 'key_generator' as const, itemKind: 'manager_key' as const, required: 2, inserted: 1 } };
    const spare = foundCount(kg, ['fuel_can'], { fuel_can: 1, manager_key: 0 }), both = foundCount(kg, ['fuel_can'], { manager_key: 1 }), blind = foundCount(kg, ['fuel_can']);
    log(`key + generator, a can in and the spare carried: found ${spare}/2 (per kind), key in and a can carried: ${both}/2 | planted (no per-kind counts): ${blind}/2`);
    expect(spare).toBe(1);
    expect(both).toBe(2);
    expect(blind).toBe(2);
    expect((strings as Record<string, string>)[t1.key]).toContain('{found}');
    const pt = panelText(st)!;
    expect((strings as Record<string, string>)[pt.key]).toBeDefined();
    expect(pt.key.endsWith('.done')).toBe(false);
    // run the fuses in (a dead light near the panel first)
    const near = s.lights.filter((l) => dist2(l.def.pos, s.exitTargetPos()) <= OBJECTIVES.power.lightRadiusM);
    for (const l of near) { l.working = false; l.mode = 'off'; }
    const p = s.players.get('p1')!;
    const real = s.items.filter((i) => s.objective.realItems.includes(i.def.id) && !i.used).slice(0, st.exit.required);
    for (const it of real) { it.heldBy = 'p1'; p.carrying.push(it.def.id); }
    placePlayer(s, 'p1', s.exitTargetPos());
    s.drainEvents();
    s.applyAction('p1', { a: 'use', id: st.exit.targetId });
    const evs = s.drainEvents().map((e) => e.ev);
    const powered = evs.find((e): e is Extract<GameEvent, { e: 'scare' }> => e.e === 'scare' && e.kind === 'exit_powered');
    expect(st.exit.open).toBe(true);
    expect(powered?.params?.panel).toBe(s.layout.panel.kind);
    expect(panelText(st)!.key.endsWith('.done')).toBe(true);
    expect((strings as Record<string, string>)[panelText(st)!.key]).toBeDefined();
    const lit = near.filter((l) => l.working && l.mode !== 'off').length;
    log(`exit_powered: ${JSON.stringify(powered)}; dead lights near the target that came on: ${lit}/${near.length}`);
    if (near.length) expect(lit).toBe(Math.min(near.length, OBJECTIVES.power.maxLights));
  });
});

describe("the hunter's grab takes the survivor nearest the crosshair", () => {
  it('two survivors in reach side by side: aiming at either grabs that one; planted (aim at the other): the other', () => {
    const grabbed = (aimAt: PlayerId) => {
      const s = new SimCore({ start: makeStart({ seed: 2, players: 2, hunter: 'p3' }), host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true } });
      const body = s.hunterBody()!;
      skipArrival(s);
      s.step(dt);
      const c = { x: 20, y: 0, z: 6.25 };
      body.pos = { ...c };
      placePlayer(s, 'p1', { x: 19.2, y: 0, z: 5.7 });
      placePlayer(s, 'p2', { x: 19.15, y: 0, z: 6.85 });
      const target = s.players.get(aimAt)!.pos;
      s.applyIntent('p3', { seq: 1, pos: { ...c }, yaw: yawTo(c, target), pitch: -0.2, stance: 'stand', gait: 'idle', flashlight: false, camcorder: false, holdBreath: false });
      s.drainEvents();
      s.applyAction('p3', { a: 'ability', id: 'grab' });
      return s.drainEvents().filter((e) => e.ev.e === 'downed').map((e) => (e.ev as { id: string }).id);
    };
    const a = grabbed('p1'), b = grabbed('p2');
    log(`aim at p1 -> ${JSON.stringify(a)}, aim at p2 -> ${JSON.stringify(b)}`);
    expect(a).toEqual(['p1']);
    expect(b).toEqual(['p2']);
  });
});

describe('the Director: a randomized first beat, no repeats, rare jump scares, peaks that strike', () => {
  it('40 full rounds (a wanderer, catches off): first beats spread over the scares.firstAfterS window, no kind twice in a row, jump scares within the cap, every peak tried a strike; planted (a fixed first beat, no no-repeat window) fails', () => {
    const run = (plant: boolean) => {
      const S = DIRECTOR.scares as unknown as { firstAfterS: number[]; noRepeatLast: number };
      const keep = { f: S.firstAfterS, n: S.noRepeatLast };
      if (plant) { S.firstAfterS = [25, 25]; S.noRepeatLast = 0; }
      try {
        const reps: string[] = [];
        const first: number[] = []; let repeats = 0, beats = 0, jumpsMax = 0, strikes = 0, peaks = 0;
        for (let seed = 1; seed <= 40; seed++) {
          const s = scenario({ seed, players: 1, flags: { noCatch: true } });
          runRound(s, { p1: new IdleBot({ flashlight: true }) });
          // every scare the director sent, picked or forced (shot triggers); strikes, room calls and the wake cue are not
          // scares. A repeat = a PICKED scare of the kind just before it (the elevator / bell shot triggers repeat by design
          // while someone waits to film them: shotTriggers)
          const seq = s.director.log.filter((e) => !e.kind.includes(':') && e.kind !== 'room_visit');
          const kinds = seq.filter((e) => !e.forced).map((e) => e.kind);
          let rep = 0;
          for (let i = 1; i < seq.length; i++) if (!seq[i].forced && seq[i].kind === seq[i - 1].kind) { rep++; reps.push(`${seed}:${seq[i].kind}`); }
          const d = s.director.debug();
          if (d.firstBeatAt !== null) first.push(d.firstBeatAt);
          repeats += rep;
          beats += kinds.length;
          jumpsMax = Math.max(jumpsMax, d.jumpCount);
          peaks += d.peaks;
          strikes += Object.values(d.strikes).reduce((a, b) => a + b, 0);
        }
        if (reps.length) log('repeats:', reps.join(' '));
        return { first, repeats, beats, jumpsMax, peaks, strikes, distinctFirst: new Set(first.map((x) => Math.round(x))).size };
      } finally { S.firstAfterS = keep.f; S.noRepeatLast = keep.n; }
    };
    const r = run(false);
    const sorted = r.first.slice().sort((a, b) => a - b);
    log(`director (40 rounds): first beat s of play min ${sorted[0]} median ${sorted[Math.floor(sorted.length / 2)]} max ${sorted[sorted.length - 1]}, distinct ${r.distinctFirst}; ${r.beats} beats, back-to-back repeats ${r.repeats}; jump scares max/round ${r.jumpsMax}; peaks ${r.peaks}, strikes ${r.strikes}`);
    expect(r.distinctFirst).toBeGreaterThanOrEqual(10);
    expect(r.repeats).toBe(0);
    expect(r.jumpsMax).toBeLessThanOrEqual(DIRECTOR.scares.jumpCapSolo);
    expect(r.strikes).toBeGreaterThan(0);
    const p = run(true);
    log(`planted: distinct first beats ${p.distinctFirst}, repeats ${p.repeats}`);
    expect(p.distinctFirst >= 10 && p.repeats === 0).toBe(false);
  }, 300_000);
});

describe("the Director's staged sighting is seen before it is gone (peaks.sighting)", () => {
  type Staged = { victim: string; until: number; revealAt: number | null; revealBy: string; how: string | null; endAt: number | null; lit: boolean };
  const S = DIRECTOR.peaks.sighting;
  /** The Clerk staged at `at` for p1 (standing at `from`, flashlight on, aimed at its chest); returns when it vanished
   *  after the beam first touched it, and how it ended. nav: replace the world's nav (a world with no place out of
   *  sight to vanish to). */
  const run = (o: { at: Vec3; from: Vec3; revealS?: number[]; noVanishPlace?: boolean; seconds?: number }) => {
    const s = scenario({ seed: 5, players: 1, guardAt: o.at, guardYaw: 0, flags: { directorDisabled: true } });
    placePlayer(s, 'p1', o.from, yawTo(o.from, o.at));
    skipArrival(s);
    s.step(dt);
    const m = s.monsters[0] as HunterBrain;
    const priv = m as unknown as { staged: Staged | null; t: number; litBy(w: unknown, v: unknown): boolean };
    const keep = S.revealS;
    if (o.revealS) (S as { revealS: number[] }).revealS = o.revealS;
    const real = s['aiWorld' as keyof SimCore] as unknown as Record<string, unknown> & { nav: Record<string, unknown> };
    const world = o.noVanishPlace
      ? new Proxy(real, { get: (t, k) => k === 'nav' ? new Proxy(t.nav, { get: (n, kk) => kk === 'randomPoint' ? () => ({ ...s.players.get('p1')!.pos }) : typeof n[kk as string] === 'function' ? (n[kk as string] as (...a: unknown[]) => unknown).bind(n) : n[kk as string] }) : t[k as string] })
      : real;
    (s as unknown as { flags: { monsterDisabled?: boolean } }).flags.monsterDisabled = true; // this test drives the body
    priv.staged = { victim: 'p1', until: s.time + S.maxS, revealAt: null, revealBy: 'lit', how: null, endAt: null, lit: false };
    const p = s.players.get('p1')!;
    const at0 = { ...m.pos };
    let firstLit: number | null = null, vanished: number | null = null, endCue: Record<string, unknown> | null = null, litByNow = false;
    const angleOnly = (() => { const eye = { ...p.pos, y: TUNING.player.eyeStand }; const c = { ...m.pos, y: monsterConfig(m.kind).height * 0.6 }; return dist2(eye, c) <= TUNING.equipment.flashlight.distance; })();
    try {
      for (let i = 0; i < Math.round((o.seconds ?? 8) / dt); i++) {
        s.applyIntent('p1', { seq: i + 1, pos: { ...p.pos }, yaw: yawTo(p.pos, m.pos), pitch: Math.atan2(monsterConfig(m.kind).height * 0.6 - TUNING.player.eyeStand, Math.max(0.5, dist2(p.pos, m.pos))), stance: 'stand', gait: 'idle', flashlight: true, camcorder: false, holdBreath: false });
        s.step(dt);
        m.update(world as never, dt, []);
        const sv = (real.survivors as () => Array<{ id: string }>)().find((v) => v.id === 'p1');
        litByNow = priv.staged ? priv.litBy(real, sv) : litByNow;
        if (firstLit === null && priv.staged?.revealAt !== null && priv.staged?.revealAt !== undefined) firstLit = s.time;
        for (const e of s.drainEvents().map((x) => x.ev)) if (e.e === 'scare' && e.kind === 'sighting' && e.params?.phase === 'end') endCue = e.params;
        // revealed and gone in the same tick (revealS 0): the beam touched it this tick
        if (firstLit === null && endCue && (endCue.how === 'lit' || endCue.how === 'filmed')) firstLit = s.time;
        if (vanished === null && dist2(m.pos, at0) > 1) vanished = s.time;
        if (!priv.staged && vanished === null && endCue === null && priv.staged === null && i > 0) break;
      }
    } finally { (S as { revealS: number[] }).revealS = keep; }
    return { firstLit, vanished, endCue, staged: priv.staged !== null, moved: dist2(m.pos, at0), inBeamRange: angleOnly, litByNow };
  };

  it('lit by the flashlight it stays in the beam revealS, then vanishes (end cue how=lit); planted (revealS 0): gone the tick the beam touches it', () => {
    const at = { x: 24, y: 0, z: 6.25 }, from = { x: 14, y: 0, z: 6.25 };
    const r = run({ at, from }), planted = run({ at, from, revealS: [0, 0] });
    const shown = (x: typeof r) => x.firstLit !== null && x.vanished !== null ? x.vanished - x.firstLit : null;
    log(`staged 10 m down the corridor, lit: in the beam ${shown(r)?.toFixed(2)} s before it vanished (revealS ${JSON.stringify(S.revealS)}), end ${JSON.stringify(r.endCue)} | planted revealS 0: ${shown(planted)?.toFixed(2)} s`);
    expect(shown(r)).not.toBeNull();
    expect(shown(r)!).toBeGreaterThanOrEqual(S.revealS[0] - dt);
    expect(r.endCue?.how).toBe('lit');
    expect(shown(planted)!).toBeLessThan(S.revealS[0] - dt);
  });

  it('a beam on the wall it stands behind does not light it (litBy has line of sight): no reveal, though it is within the beam\'s reach and the beam is aimed at it (the rule before: lit)', () => {
    // the body in room 105, p1 in the corridor, 6 m away, the beam aimed at it through the wall
    const r = run({ at: { x: 20, y: 0, z: 10.5 }, from: { x: 24.5, y: 0, z: 6.25 }, seconds: 3 });
    log(`through the wall: reveal started ${r.firstLit !== null}, litBy ${r.litByNow}, within the beam's reach and aimed at it ${r.inBeamRange}, still staged ${r.staged}`);
    expect(r.inBeamRange).toBe(true);
    expect(r.litByNow).toBe(false);
    expect(r.firstLit).toBeNull();
    expect(r.staged).toBe(true);
  });

  it('no place out of sight to vanish to: no end cue, it stays a body and patrols on after vanishRetryS; planted (a world with such places): it vanishes with the cue', () => {
    const at = { x: 24, y: 0, z: 6.25 }, from = { x: 14, y: 0, z: 6.25 };
    const r = run({ at, from, noVanishPlace: true, seconds: 6 }), planted = run({ at, from, seconds: 6 });
    log(`nowhere to vanish: end cue ${JSON.stringify(r.endCue)}, moved ${r.moved.toFixed(2)} m, still staged ${r.staged} | planted: end cue ${JSON.stringify(planted.endCue)}, moved ${planted.moved.toFixed(1)} m`);
    expect(r.endCue).toBeNull();
    expect(r.staged).toBe(false);
    expect(planted.endCue).not.toBeNull();
    expect(planted.moved).toBeGreaterThan(S.vanishM / 2 - 1);
  });
});

describe('the Lady at the Pool reacts to the lens (encounter.byMonster.pool_lady)', () => {
  const L = encounterConfig('pool_lady').lens!;
  const cap = encounterConfig('pool_lady').sightCapM!;
  /** The Lady at the east end of the corridor, facing away; p1 at fromX films her for 4 s (flashlight off), then looks
   *  away for 4 s. darkness: tuning visibility.darkness for the run (a brighter place: she could see farther). walk: she
   *  patrols on east, away from the filmer (patrol nodes at the corridor's east end and around its corner), instead of
   *  standing guard. headGain: how much nearer to the lens (rad) her head's direction got while filmed. */
  const run = (o: { fromX: number; plant?: 'noLens' | 'noCap'; darkness?: number; facing?: boolean; walk?: boolean }) => {
    const V = TUNING.visibility as { darkness: number };
    const keep = V.darkness;
    if (o.darkness) V.darkness = o.darkness;
    try {
      const yaw = o.facing ? Math.PI / 2 : -Math.PI / 2;
      const s = o.walk
        ? scenario({ seed: 4, players: 1, level: fixtureLevel({ patrol: [{ x: 31.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 13.75 }] }), flags: { directorDisabled: true, monsterNoBias: true, monsterSpawn: CORRIDOR_E, monsterYaw: yaw } })
        : scenario({ seed: 4, players: 1, guardAt: CORRIDOR_E, guardYaw: yaw, flags: { directorDisabled: true } });
      (s.start as { monster: string }).monster = 'pool_lady';
      const lady = new HunterBrain({ id: 'm1', kind: 'pool_lady', pos: { ...CORRIDOR_E }, yaw, rng: s.director.rng.fork('lady') });
      s.monsters.splice(0, 1, lady);
      lady.start(s['aiWorld' as keyof SimCore] as never);
      lady.enc.wakeMinM = 0; // placed on purpose: she wakes here
      if (o.plant === 'noLens') lady.enc = { ...lady.enc, lens: undefined };
      if (o.plant === 'noCap') lady.enc = { ...lady.enc, sightCapM: undefined };
      const at = { x: o.fromX, y: 0, z: 6.25 };
      placePlayer(s, 'p1', at, yawTo(at, CORRIDOR_E));
      skipArrival(s);
      const look = { x: CORRIDOR_E.x, y: 1.3, z: CORRIDOR_E.z };
      const bot = new ScriptBot([{ set: { lookAt: look, camcorder: true, flashlight: false } }, { wait: 4 }, { set: { camcorder: false, lookAt: { x: 2, y: 1.3, z: 6.25 } } }, { wait: 4 }]);
      let aggro = false, still = 0, filmed = 0, headTurn = 0, minD = Infinity, vanishedAt = -1, err0: number | null = null, errMin = Infinity;
      const d0 = dist2(lady.pos, at);
      runRound(s, { p1: bot }, {
        maxSeconds: 8,
        onTick: (q) => {
          const snap = lady.snapshot();
          if (q.players.get('p1')!.camcorder && (snap.ai === 'stalk' || snap.ai === 'chase')) aggro = true;
          if (q.players.get('p1')!.camcorder) {
            filmed++;
            if (q.monsterSpeedOf(lady.id) < 0.01) still++;
            headTurn = Math.max(headTurn, Math.abs(snap.headYaw));
            const err = Math.abs(wrap(snap.yaw + snap.headYaw - yawTo(lady.pos, q.players.get('p1')!.pos)));
            err0 ??= err;
            errMin = Math.min(errMin, err);
          }
          const v = (lady.debug().detail as { lensVanishes: number }).lensVanishes;
          if (v > 0 && vanishedAt < 0) { vanishedAt = q.time; minD = dist2(lady.pos, at); }
        },
      });
      return { aggro, still: still / Math.max(1, filmed), headTurn, headGain: (err0 ?? 0) - errMin, d0, dAfter: minD, vanishes: (lady.debug().detail as { lensVanishes: number }).lensVanishes };
    } finally { V.darkness = keep; }
  };

  it('filmed from beyond sightCapM while she patrols away, she neither aggroes nor walks on: she stops, turns her head to the lens; when the filming stops she vanishes and turns up closer (never nearer than minDistM); planted (no lens): she walks on, her head stays away, she never vanishes', () => {
    const film = run({ fromX: 14, walk: true });
    const planted = run({ fromX: 14, walk: true, plant: 'noLens' });
    const fmt = (x: typeof film) => `aggro while filmed ${x.aggro}, still ${(x.still * 100).toFixed(0)} %, head ${x.headGain.toFixed(2)} rad nearer the lens, vanished ${x.vanishes}x${x.vanishes ? ` to ${x.dAfter.toFixed(1)} m` : ''}`;
    log(`filmed from ${film.d0.toFixed(1)} m: ${fmt(film)} | planted no lens: ${fmt(planted)}`);
    const ok = (x: typeof film) => !x.aggro && x.still > 0.9 && x.headGain > 0.5 && x.vanishes === 1 && x.dAfter < x.d0 - L.closerM[0] + 0.5 && x.dAfter >= L.minDistM - 0.3;
    expect(film.d0).toBeGreaterThan(cap);
    expect(film.aggro).toBe(false);
    expect(film.still).toBeGreaterThan(0.9);
    expect(film.headGain).toBeGreaterThan(0.5);
    expect(film.vanishes).toBe(1);
    expect(film.dAfter).toBeLessThan(film.d0 - L.closerM[0] + 0.5);
    expect(film.dAfter).toBeGreaterThanOrEqual(L.minDistM - 0.3);
    expect(ok(film)).toBe(true);
    // each part fails on the twin: she walks on (still), her head stays away (headGain), she never vanishes
    expect(planted.still).toBeLessThan(0.9);
    expect(planted.headGain).toBeLessThan(0.5);
    expect(planted.vanishes).toBe(0);
  });

  it('sightCapM: in a brighter place (darkness x1.6), facing the filmer, filming her from 8 m does not aggro her; planted (no cap): it does', () => {
    const capped = run({ fromX: 16, darkness: 1.6, facing: true });
    const planted = run({ fromX: 16, darkness: 1.6, plant: 'noCap', facing: true });
    log(`brighter, filmed from ${capped.d0.toFixed(1)} m: aggro ${capped.aggro} | planted no cap: aggro ${planted.aggro}`);
    expect(capped.d0).toBeGreaterThan(cap);
    expect(capped.aggro).toBe(false);
    expect(planted.aggro).toBe(true);
  });
});

describe('the Mannequins in solo (director.json statue)', () => {
  it('only activeStartSolo bodies wake; each director peak wakes one more; the closing wakes them all', () => {
    const s = new SimCore({ start: makeStart({ seed: 6, players: 1, monster: 'mannequins' }), host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true } });
    skipArrival(s);
    const bodies = s.monsters as StatueBrain[];
    const awake = () => bodies.filter((b) => (b as unknown as { isActive(w: unknown): boolean }).isActive(s['aiWorld' as keyof SimCore])).length;
    const a0 = awake();
    (s.director as unknown as { peaks: number }).peaks = 1;
    const a1 = awake();
    log(`active bodies: start ${a0} (activeStartSolo ${JSON.stringify(STATUE.activeStartSolo)}), after one peak ${a1}, of ${bodies.length}`);
    expect(a0).toBeGreaterThanOrEqual(STATUE.activeStartSolo[0]);
    expect(a0).toBeLessThanOrEqual(STATUE.activeStartSolo[1]);
    expect(a1).toBe(Math.min(bodies.length, a0 + STATUE.addPerPeak));
    const co = new SimCore({ start: makeStart({ seed: 6, players: 2, monster: 'mannequins' }), host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true } });
    const coAwake = (co.monsters as StatueBrain[]).filter((b) => (b as unknown as { isActive(w: unknown): boolean }).isActive(co['aiWorld' as keyof SimCore])).length;
    expect(coAwake).toBe(Math.min(co.monsters.length, STATUE.activeStart));
  });
});

describe('the Guest in 214 in solo: the imitation package before it ever hunts (director.json mimic.solo)', () => {
  it('echo steps (your own, delayS late, where you were), a door found open, a ping where nobody is, a figure at the end of a corridor; only then the hunt (stalk, with the warning)', () => {
    const s = new SimCore({ start: makeStart({ seed: 8, players: 1, monster: 'guest214' }), host: memoryHost(), level: fixtureLevel() });
    const m = s.monsters[0] as MimicBrain;
    skipArrival(s);
    // p1 walks the corridor ring for the round, closing the doors it passes now and then
    const ring = [{ x: 11.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 13.75 }, { x: 11.25, y: 0, z: 13.75 }];
    const route: unknown[] = [];
    for (let i = 0; i < 12; i++) for (const p of ring) route.push({ goto: p, gait: 'walk' });
    const bot: Bot = new ScriptBot(route as never);
    const echoes: Array<{ t: number; pos: Vec3 }> = [];
    const trail: Array<{ t: number; pos: Vec3 }> = [];
    let huntAt: number | null = null, spottedAt: number | null = null;
    runRound(s, { p1: bot }, {
      maxSeconds: MIMIC.solo.latestHuntS + 20,
      onTick: (q, evs) => {
        trail.push({ t: q.time, pos: { ...q.players.get('p1')!.pos } });
        for (const e of evs) {
          if (e.e === 'scare' && e.kind === 'echo_step' && e.pos) echoes.push({ t: q.time, pos: e.pos });
          if (e.e === 'scare' && e.kind === 'spotted' && spottedAt === null) spottedAt = q.time;
        }
        if (huntAt === null && m.mode === 'hunt') huntAt = q.time - TUNING.round.arrivalSeconds;
      },
      stopWhen: () => huntAt !== null && spottedAt !== null,
    });
    const beats = m.beatsPlayed.map((b) => b.beat);
    // each echo sits where p1 was delayS earlier
    const err = echoes.map((e) => { const at = trail.find((q) => q.t >= e.t - MIMIC.solo.delayS - 1e-6)!; return dist2(at.pos, e.pos); });
    log(`beats ${JSON.stringify(m.beatsPlayed)}; echo steps ${echoes.length} (max offset from where p1 was ${MIMIC.solo.delayS} s earlier: ${Math.max(0, ...err).toFixed(2)} m); fake pings ${m.fakePings.length}; hunt at ${huntAt === null ? null : (huntAt as number).toFixed(1)} s of play, warning at ${spottedAt === null ? null : (spottedAt - TUNING.round.arrivalSeconds).toFixed(1)}`);
    expect(beats).toEqual(MIMIC.solo.beats);
    expect(echoes.length).toBeGreaterThan(3);
    expect(Math.max(...err)).toBeLessThan(0.2);
    expect(m.fakePings.length).toBeGreaterThanOrEqual(1);
    expect(huntAt).not.toBeNull();
    expect(huntAt!).toBeGreaterThanOrEqual(m.beatsPlayed[m.beatsPlayed.length - 1].t);
    expect(spottedAt).not.toBeNull();
  }, 120_000);
});

describe('the Guest in 214 revealed by the camcorder (mimic faceRevealS)', () => {
  /** Films whatever body it watches: camcorder up, aimed at the monster's head, standing still. */
  class FilmBot extends BotBase {
    constructor(private readonly film: boolean) { super(); this.gait = 'idle'; this.aimPitch = true; }
    decide(ctx: BotCtx): [] {
      const m = ctx.sim.monsters[0];
      this.lookAt = { x: m.pos.x, y: monsterConfig(m.kind).height * 0.93, z: m.pos.z };
      this.camcorder = this.film;
      return [];
    }
  }
  const run = (plant: boolean) => {
    const s = new SimCore({ start: makeStart({ seed: 8, players: 2, monster: 'guest214' }), host: memoryHost(), level: fixtureLevel({ patrol: [CORRIDOR_E] }), flags: { directorDisabled: true, monsterNoBias: true, monsterSpawn: CORRIDOR_E, monsterYaw: Math.PI / 2 } });
    const m = s.monsters[0] as MimicBrain;
    placePlayer(s, 'p1', { x: 18, y: 0, z: 6.25 }, -Math.PI / 2);
    placePlayer(s, 'p2', { x: 16, y: 0, z: 6.25 }, -Math.PI / 2);
    skipArrival(s);
    // planted: the wave-4 bug (the face reveal went straight to the chase: no spotted moment, no warning)
    if (plant) (m as unknown as { enterStalk(w: unknown, pid: string, o?: { charge?: boolean }): void }).enterStalk = function (this: { enterChase(pid: string): void }, _w: unknown, pid: string) { this.enterChase(pid); };
    const at: { revealAt: number | null; spottedAt: number | null; caughtAt: number | null } = { revealAt: null, spottedAt: null, caughtAt: null };
    runRound(s, { p1: new FilmBot(true), p2: new FilmBot(false) }, {
      maxSeconds: 30,
      onTick: (q, evs) => {
        if (at.revealAt === null && m.mode === 'hunt') at.revealAt = q.time;
        for (const e of evs) {
          if (e.e === 'scare' && e.kind === 'spotted' && e.params?.target === 'p1' && at.spottedAt === null) at.spottedAt = q.time;
          if (e.e === 'downed' && e.id === 'p1' && at.caughtAt === null) at.caughtAt = q.time;
        }
      },
      stopWhen: () => at.caughtAt !== null,
    });
    return { trigger: (m.debug().detail as { trigger: string | null }).trigger, ...at, dist: dist2(m.pos, s.players.get('p1')!.pos) };
  };

  it('filming its face for faceRevealS: it charges WITH the spotted moment (the warning), and the filmer who watches it come is caught; planted (straight to the chase, no warning): the catch rule never lets it catch', () => {
    const real = run(false), planted = run(true);
    const f = (x: ReturnType<typeof run>) => `reveal ${x.revealAt?.toFixed(2)} s, spotted ${x.spottedAt?.toFixed(2)}, caught ${x.caughtAt?.toFixed(2)}, ${x.dist.toFixed(2)} m apart at the end`;
    log(`face reveal: ${f(real)} | planted (no warning): ${f(planted)}`);
    expect(real.revealAt).not.toBeNull();
    expect(real.spottedAt).not.toBeNull();
    expect(real.caughtAt).not.toBeNull();
    expect(real.caughtAt! - real.spottedAt!).toBeGreaterThanOrEqual(E.spotHoldS[0] - dt);
    expect(planted.revealAt).not.toBeNull();
    expect(planted.caughtAt).toBeNull();
  });
});

describe('the encounter config resolves per round and kind', () => {
  it('co-op rounds take encounter.coop on top, the Lady her byMonster block; every hunter-brain kind has the required numbers', () => {
    const solo = encounterConfig('clerk'), co = encounterConfig('clerk', true), lady = encounterConfig('pool_lady');
    for (const [k, v] of Object.entries((DIRECTOR.encounter as unknown as { coop: Record<string, unknown> }).coop)) expect(co[k as keyof typeof co]).toEqual(v);
    expect(solo.sightCapM).toBeUndefined();
    expect(lady.sightCapM).toBeGreaterThan(0);
    for (const kind of ['clerk', 'pool_lady', 'guest214'] as const) {
      expect(monsterConfig(kind).brain === 'hunter' || monsterConfig(kind).brain === 'mimic').toBe(true);
      const c = encounterConfig(kind);
      for (const f of ['spotHoldS', 'stalkS', 'lungeMinChaseS', 'windupS', 'catchWarnS', 'seenS', 'ignoredWarnS'] as const) expect(c[f]).toBeDefined();
    }
  });
});

describe('a door shut in its face holds it (encounter.doorBlockedS)', () => {
  it('chasing p1 into room 104, the door p1 just closed holds the Clerk doorBlockedS (it tries the handle); planted (the plain doorOpenS): it opens sooner', () => {
    const run = (plant: boolean) => {
      const s = scenario({ seed: 5, players: 1, guardAt: { x: 10.75, y: 0, z: 6.25 }, guardYaw: -Math.PI / 2, flags: { directorDisabled: true } });
      const door = s.doors.find((d) => d.def.label === '104')!;
      s.setDoor(door, true, null);
      placePlayer(s, 'p1', { x: 13.75, y: 0, z: 8.6 }, 0);
      skipArrival(s);
      const m = s.monsters[0] as HunterBrain;
      if (plant) m.enc = { ...m.enc, doorBlockedS: [m.beh.doorOpenS, m.beh.doorOpenS] };
      const priv = m as unknown as { warned: Record<string, number>; enterChase(pid: string): void; t: number };
      priv.warned.p1 = s.time - 10;
      // p1 waits inside room 104 and shuts the door when the body, chasing it, is close to the doorway
      const bot = new ScriptBot([{ until: () => dist2(m.pos, door.def.pos) < 2.4, timeout: 6 }, { act: { a: 'use', id: door.def.id } }, { wait: 999 }]);
      let closedAt: number | null = null, openedAt: number | null = null;
      runRound(s, { p1: bot }, {
        maxSeconds: 8,
        onTick: (q, evs) => {
          if (q.time < 21) priv.enterChase('p1');
          for (const e of evs) if (e.e === 'door' && e.door.id === door.def.id) {
            if (!e.door.open && e.door.by === 'p1' && closedAt === null) closedAt = q.time;
            if (e.door.open && e.door.by === m.id && closedAt !== null && openedAt === null) openedAt = q.time;
          }
        },
      });
      return { held: closedAt !== null && openedAt !== null ? openedAt - closedAt : null };
    };
    const real = run(false), planted = run(true);
    log(`door shut in its face: opened after ${real.held?.toFixed(2)} s (doorBlockedS ${JSON.stringify(E.doorBlockedS)}); planted plain doorOpenS: ${planted.held?.toFixed(2)} s`);
    expect(real.held).not.toBeNull();
    expect(real.held!).toBeGreaterThanOrEqual(E.doorBlockedS[0] - 0.1);
    expect(planted.held!).toBeLessThan(E.doorBlockedS[0] - 0.1);
  });
});

describe('the breather is earned (encounter.breatherS), the waking body forgets what it heard in its old place', () => {
  it('a hunt that only ever HEARD its target ends in a search with no breather; contrast (it saw them during this hunt): the breather', () => {
    const run = (seen: boolean) => {
      const s = scenario({ seed: 5, players: 1, guardAt: CORRIDOR_E, guardYaw: Math.PI / 2, flags: { directorDisabled: true } });
      s.setDoor(s.doors.find((d) => d.def.label === '104')!, false, null);
      placePlayer(s, 'p1', { x: 13.75, y: 0, z: 8.6 }, 0); // behind the closed door of 104 all along
      skipArrival(s);
      s.step(dt); s.step(dt);
      const m = s.monsters[0] as HunterBrain;
      const priv = m as unknown as {
        t: number; warned: Record<string, number>; engagedAt: Record<string, number>; lastSeen: Record<string, number>;
        lastKnown: Record<string, { pos: Vec3; t: number }>; calm: Record<string, unknown>; sights: Record<string, { visible: boolean }>;
        notice: { set(p: string, v: number): void }; enterStalk(w: unknown, p: string): void;
      };
      // it lost them a while ago and now hears them run: the second encounter (the short hold, then the chase)
      priv.warned.p1 = priv.t - 17; priv.engagedAt.p1 = priv.t - 15; priv.lastSeen.p1 = priv.t - 17;
      priv.lastKnown.p1 = { pos: { x: 18, y: 0, z: 6.25 }, t: priv.t };
      priv.notice.set('p1', 0.6);
      priv.enterStalk((s as unknown as { aiWorld: unknown }).aiWorld, 'p1');
      if (seen) priv.lastSeen.p1 = priv.t;
      let chased = false, saw = false, endedAs: string | null = null, calm = false;
      for (let i = 0; i < 12 / dt && endedAs === null; i++) {
        s.step(dt);
        if (priv.sights.p1?.visible) saw = true;
        if (m.ai === 'chase') chased = true;
        else if (chased) { endedAs = m.ai; calm = !!priv.calm.p1; }
      }
      return { chased, saw, endedAs, calm };
    };
    const heard = run(false), seen = run(true);
    log(`chase lost, only heard: ${JSON.stringify(heard)}; seen during the hunt: ${JSON.stringify(seen)}`);
    for (const r of [heard, seen]) { expect(r.chased).toBe(true); expect(r.saw).toBe(false); expect(r.endedAs).toBe('search'); }
    expect(seen.calm).toBe(true);
    expect(heard.calm).toBe(false);
  });

  it('a step heard on the waking tick from the old place does not draw the moved body back; contrast (it stays where it slept): it goes to look', () => {
    const run = (moves: boolean) => {
      const s = scenario({ seed: 5, players: 1, guardAt: { x: 10.75, y: 0, z: 6.25 }, guardYaw: -Math.PI / 2, flags: { directorDisabled: true } });
      s.setDoor(s.doors.find((d) => d.def.label === '104')!, false, null);
      placePlayer(s, 'p1', { x: 13.75, y: 0, z: 8.6 }, 0);
      const m = s.monsters[0] as HunterBrain;
      if (moves) m.enc = { ...m.enc, wakeMinM: 8 };
      skipArrival(s);
      const before = { ...m.pos };
      for (let i = 0; i < 10 && m.ai === 'dormant'; i++) {
        s.noise('step_run', { x: 13.75, y: 0, z: 8.6 }, 'p1');
        s.step(dt);
      }
      return { moved: dist2(before, m.pos), ai: m.ai, heard: (m as unknown as { heardLog: unknown[] }).heardLog.length };
    };
    const moved = run(true), stayed = run(false);
    log(`waking with a step in earshot: moved ${JSON.stringify(moved)}; stayed ${JSON.stringify(stayed)}`);
    expect(moved.moved).toBeGreaterThan(4);
    expect(moved.ai).toBe('patrol');
    expect(stayed.moved).toBeLessThan(0.5);
    expect(stayed.ai).toBe('investigate');
  });
});
