// The same checks against the REAL level (src/level/generator|collision|navgrid), loaded dynamically.
// If those modules are missing or throw, every test here reports NOT EXERCISED (skipped with the reason), never PASS.
import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import { AI, CAMCORDER, DIRECTOR, KIT, OBJECTIVES, TUNING } from './params';
import type { Action, FloorId, Vec3 } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { BotBase, FuseBot, IdleBot, RandomBot, ScriptBot, ShuttleBot, makeStart, memoryHost, runRound, type Bot, type BotCtx } from './testing/bots';
import { probeDetection, skipArrival } from './testing/scenarios';
import { closedDoorsCrossed, type SimLevel } from './state';
import { propagate } from './noise';
import { losSlack } from './camview';
import { dist2, withY } from './geom';

const log = (...a: unknown[]) => console.log('[real]', ...a);
const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
/** SIM_LONG=1: the long sweeps at full size (default sizes keep the whole sim suite well inside its time limits). */
const LONG = ENV.SIM_LONG === '1';
const ACHIEVABLE_SEEDS = LONG ? 200 : 60;
const probe = await realLevel('lobby' as FloorId, 1);
if (!probe.level) console.log(`[real] NOT EXERCISED: real level unavailable (${probe.reason})`);
const live = probe.level ? describe : describe.skip;

async function lvl(seed: number): Promise<SimLevel> {
  const r = await realLevel('lobby', seed);
  if (!r.level) throw new Error(r.reason);
  return r.level;
}

live('real level (generator + CollisionWorld + NavGrid)', () => {
  it('class Sim from sim.ts builds its own level from the round seed and runs; its round clock waits for both players to load (DECISIONS 22: 25 s without an intent from p2 = still the arrival)', async () => {
    const { Sim } = await import('./sim');
    const sim = new Sim({ start: makeStart({ seed: 7, players: 2 }), host: memoryHost() });
    for (let i = 0; i < 30 * 25; i++) sim.step(1 / 30);
    expect(sim.phase).toBe('arrival'); // nobody loaded: the clock has not started
    sim.markLoaded('p1'); sim.markLoaded('p2');
    for (let i = 0; i < 30 * 25; i++) sim.step(1 / 30);
    const fuses = sim.items.filter((i) => i.kind === 'fuse');
    log(`Sim(seed 7): ${sim.layout.w}x${sim.layout.h} cells, phase ${sim.phase}, fuses real ${fuses.filter((f) => f.real).length}/${fuses.length}, shot ${sim.objective.state.shot.kind} -> ${sim.objective.target.kind}:${sim.objective.target.id}`);
    expect(sim.phase).toBe('play');
    expect(fuses.filter((f) => f.real).length).toBe(Math.min(fuses.length, 4));
    expect(sim.objective.state.exit.required).toBe(3);
  }, 120_000);

  it('objective chosen for 50 seeds: every shot kind with a target, exit = fuses at the fuse_panel', async () => {
    const kinds: Record<string, number> = {};
    for (let seed = 1; seed <= 50; seed++) {
      const sim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level: await lvl(seed), flags: { monsterDisabled: true } });
      kinds[sim.objective.state.shot.kind] = (kinds[sim.objective.state.shot.kind] ?? 0) + 1;
      expect(sim.objective.state.exit.kind).toBe('fuses');
      if (sim.objective.target.kind !== 'monster') expect(sim.objective.target.pos).not.toBeNull();
    }
    log('shot kinds over 50 seeds:', JSON.stringify(kinds));
    expect(Object.keys(kinds).length).toBeGreaterThanOrEqual(4);
  }, 300_000);

  it('(e) fuse bot: 3 fuses -> panel -> exit opens -> escape, 5 seeds (monster off)', async () => {
    const rows: string[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      const sim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level: await lvl(seed), flags: { monsterDisabled: true } });
      const r = runRound(sim, { p1: new FuseBot() }, { maxSeconds: 330 });
      rows.push(`seed ${seed}: ${sim.result?.outcome} at ${r.seconds.toFixed(1)} s, delivered ${sim.result?.stats.p1.itemsDelivered}, points ${sim.result?.stats.p1.points}`);
      expect(sim.result?.outcome).toBe('escaped_no_shot');
      expect(sim.result?.stats.p1.points).toBe(TUNING.scoring.objective + TUNING.scoring.escape * TUNING.scoring.noShotEscapeFactor);
    }
    log('\n' + rows.join('\n'));
  }, 300_000);

  // wave 4 (DECISIONS 17): an encounter has a beginning and a middle, and a still player in the open is not found every
  // time any more: declared before measuring, at least 8 of 10 caught within 120 s of play (it was every one in 90 s)
  it('(b) the hunter catches a standing bot in the open within 120 s (at least 8 of 10 seeds, bot at a corridor patrol node)', async () => {
    const N = 120;
    const times: number[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const level = await lvl(seed);
      const sim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level });
      const nodes = level.layout.patrol.filter((p) => level.nav.zoneAt(p)?.zone === 'corridor');
      const spot: Vec3 = nodes[Math.floor(nodes.length / 2)] ?? level.layout.patrol[0];
      sim.players.get('p1')!.pos = { ...spot };
      sim.step(TUNING.round.arrivalSeconds - 1 / 30);
      const t0 = sim.time;
      let caught = Infinity;
      runRound(sim, { p1: new IdleBot({ flashlight: true }) }, { maxSeconds: N + 30, onTick: (s) => { if (caught === Infinity && s.players.get('p1')!.life !== 'alive') caught = s.time - t0; } });
      times.push(caught);
    }
    const fin = times.filter(Number.isFinite);
    log(`catch times on the real level (s): ${times.map((t) => t.toFixed(1)).join(', ')}; mean ${(fin.reduce((a, b) => a + b, 0) / Math.max(1, fin.length)).toFixed(1)} max ${Math.max(...times).toFixed(1)} (n=${times.length})`);
    expect(times.filter((t) => t <= N).length).toBeGreaterThanOrEqual(8);
  }, 300_000);

  it('(g) determinism on the real level: same seed + bots -> identical event log', async () => {
    const play = async () => {
      const sim = new SimCore({ start: makeStart({ seed: 11, players: 2 }), host: memoryHost(), level: await lvl(11) });
      const bots: Record<string, Bot> = { p1: new RandomBot(new Rng(1)), p2: new FuseBot() };
      return JSON.stringify(runRound(sim, bots).log);
    };
    const a = await play(), b = await play();
    log(`real-level log bytes ${a.length}`);
    expect(a.length).toBeGreaterThan(500);
    expect(a).toBe(b);
  }, 300_000);

  it('noise: occluders across one wall = 1 on the real collision (else wall attenuation is applied twice)', async () => {
    const level = await lvl(1);
    const L = level.layout;
    // a closed room door: points 1 m either side of it, at ear height, through the leaf
    const d = L.doors.find((q) => q.kind === 'room' && !q.openAtStart && !q.lockedAtStart)!;
    const n = d.side === 0 || d.side === 2 ? { x: 0, z: 1 } : { x: 1, z: 0 };
    const a = { x: d.pos.x + n.x, y: 1.1, z: d.pos.z + n.z }, b = { x: d.pos.x - n.x, y: 1.1, z: d.pos.z - n.z };
    const viaDoor = level.collision.occluders(a, b);
    // the same crossing 0.9 m to the side: through the wall next to the doorway
    const t = { x: n.z, z: n.x };
    const a2 = { x: a.x + t.x * 0.9, y: 1.1, z: a.z + t.z * 0.9 }, b2 = { x: b.x + t.x * 0.9, y: 1.1, z: b.z + t.z * 0.9 };
    const viaWall = level.collision.occluders(a2, b2);
    const hr = propagate({ pos: a2, radius: TUNING.noise.step_run }, b2, 1, { collision: level.collision, nav: level.nav, doors: [] });
    log(`occluders: closed door ${viaDoor}, wall ${viaWall}; run step across that wall: walls ${hr.walls} loudness ${hr.loudness.toFixed(3)}`);
    expect(viaDoor).toBe(1);
    expect(viaWall).toBe(1);
  }, 120_000);

  // (h) the 100-round random-bot baseline moved to reallevel.balance.test.ts (its own file: runs beside this one)

  it(`every offered shot target is achievable (${ACHIEVABLE_SEEDS} seeds): room reachable from both spawns with a point inside it, a reachable filming point for elevator/bell/anomaly, no anomaly in the spawn room`, async () => {
    const P = TUNING.player;
    const byKind: Record<string, { n: number; ok: number }> = {};
    const bad: string[] = [];
    let rawRooms = 0, rawUnreach = 0;
    for (let seed = 1; seed <= ACHIEVABLE_SEEDS; seed++) {
      const level = await lvl(seed);
      const sim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level, flags: { monsterDisabled: true } });
      const L = sim.layout, nav = sim.nav;
      const sp = L.spawn.players[0];
      const spawnRoom = nav.zoneAt(sp)?.room;
      // contrast: numbered rooms (not the spawn room) BEFORE the finder's filter, reachable from the spawn?
      for (const r of L.rooms) {
        if (!r.number || r.id === spawnRoom) continue;
        rawRooms++;
        const [cx, cz] = r.cells[0];
        if (!nav.findPath(sp, nav.nearestWalkable({ x: (cx + 0.5) * KIT.cell, y: 0, z: (cz + 0.5) * KIT.cell }))) rawUnreach++;
      }
      const t = sim.objective.target, k = sim.objective.state.shot.kind;
      const row = byKind[k] ??= { n: 0, ok: 0 };
      row.n++;
      let ok = true, why = '';
      if (t.kind === 'room') {
        ok = !!t.pos && !!nav.findPath(sp, t.pos) && !!nav.findPath(L.spawn.monster, t.pos) && nav.zoneAt(t.pos)?.room === t.room;
        why = 'room unreachable or point outside the room';
      } else if (t.kind === 'elevator' || t.kind === 'bell' || t.kind === 'anomaly') {
        // independent filming-point search (not the finder's): walkable, line of sight from eye height, path from spawn
        const range = t.kind === 'anomaly' ? Number(sim.objective.distM) : Math.min(OBJECTIVES.shotEval.targetRangeM, DIRECTOR.shotTriggers.filmNearM);
        let film = false;
        for (let dx = -range; dx <= range && !film; dx += 0.5) for (let dz = -range; dz <= range && !film; dz += 0.5) {
          const q = { x: t.pos!.x + dx, y: 0, z: t.pos!.z + dz };
          if (Math.hypot(dx, dz) > range || !nav.isWalkable(q)) continue;
          if (!losSlack(sim.collision, { x: q.x, y: P.eyeStand, z: q.z }, t.pos!, CAMCORDER.losSlackM)) continue;
          if (Number.isFinite(nav.pathDistance(sp, q))) film = true;
        }
        ok = film && !(t.kind === 'anomaly' && t.room === spawnRoom);
        why = film ? 'anomaly in the spawn room' : `no reachable filming point within ${range} m`;
      }
      if (ok) row.ok++; else bad.push(`seed ${seed} ${k} ${t.id}: ${why}`);
    }
    log(`achievable shot targets (${ACHIEVABLE_SEEDS} seeds): ${JSON.stringify(byKind)}; contrast: numbered rooms unreachable from the spawn before the filter ${rawUnreach}/${rawRooms}`);
    if (bad.length) log(bad.slice(0, 20).join('\n'));
    expect(bad).toEqual([]);
    expect(rawUnreach).toBeGreaterThan(0); // the filter has something to remove: the check is not vacuous
  }, 900_000);

  // Seeds whose shot is monster_in_room, with the level and the Sim built.
  async function roomSeeds(n: number, flags = {}): Promise<Array<{ seed: number; level: SimLevel; sim: SimCore }>> {
    const out: Array<{ seed: number; level: SimLevel; sim: SimCore }> = [];
    for (let seed = 1; seed <= 400 && out.length < n; seed++) {
      const level = await lvl(seed);
      const sim = new SimCore({ start: makeStart({ seed, players: 2 }), host: memoryHost(), level, flags });
      if (sim.objective.state.shot.kind === 'monster_in_room') out.push({ seed, level, sim });
    }
    return out;
  }

  it('monster_in_room: the director calls the monster into the shot room: first entry within 120 s of play (8 seeds, survivors hidden near the spawn)', async () => {
    const N = 120; // declared before measuring
    const rows: string[] = [];
    const times: number[] = [];
    for (const { seed, sim } of await roomSeeds(8)) {
      const t = sim.objective.target;
      const sp = sim.layout.spawn.players[0];
      const spots = sim.hides.filter((h) => Number.isFinite(sim.nav.pathDistance(sp, h.def.exit)))
        .sort((a, b) => sim.nav.pathDistance(sp, a.def.exit) - sim.nav.pathDistance(sp, b.def.exit));
      const hider = (i: number) => new ScriptBot([{ goto: spots[i].def.exit, tol: 0.4 }, { act: { a: 'use', id: spots[i].def.id } }, { wait: 999 }]);
      let firstIn = null as number | null;
      runRound(sim, { p1: hider(0), p2: hider(1) }, {
        maxSeconds: TUNING.round.durationSeconds,
        onTick: (s) => { if (firstIn === null && s.nav.zoneAt(s.monsters[0].pos)?.room === t.room) firstIn = s.time - TUNING.round.arrivalSeconds; },
        stopWhen: () => firstIn !== null,
      });
      const d = sim.director.debug();
      times.push(firstIn ?? Infinity);
      rows.push(`seed ${seed} ${t.room}: first inside ${firstIn === null ? 'NEVER' : firstIn.toFixed(1) + ' s'} after play start; director calls ${d.room.calls}, visits ${d.room.visits}`);
    }
    log('monster_in_room visits (director on):\n' + rows.join('\n'));
    expect(times.length).toBe(8);
    expect(times.every((x) => x <= N)).toBe(true);
  }, 900_000);

  it('monster_in_room end to end (6 seeds, catches off: the scoring path, not the bot\'s survival): a survivor standing in the shot room films the monster when it comes in; one hidden in the room\'s spot (a wardrobe: louvres) films nothing', async () => {
    // Wave 3 review: a hidden camcorder films only what the client draws (objectives.json hideView). The guest rooms'
    // spots are wardrobes (louvred doors: closed to the camcorder) and beds (from under one only the feet show, the
    // shot needs the head or chest), so a hidden filmer cannot do this shot; one standing at the spot's exit can.
    // (wave 2: filmed from inside the wardrobe, 5-6/6; with catches on, a filmer stepping out next to the monster as it
    // comes in is caught at once: 0/6, measured.)
    class RoomFilmer extends BotBase {
      private stage = 0;
      constructor(private spot: { id: string; exit: Vec3; eye: Vec3 }, private look: Vec3, private room: string, private hide: boolean) { super(); }
      decide(ctx: BotCtx): Action[] {
        const p = ctx.sim.players.get(ctx.pid)!;
        const actions: Action[] = [];
        if (p.life !== 'alive') return actions;
        if (this.stage === 0) {
          if (this.walkTo(ctx, this.spot.exit, actions, 0.4) !== 'moving') { if (this.hide) actions.push({ a: 'use', id: this.spot.id }); this.stage = 1; }
          return actions;
        }
        if (this.hide && !p.hiddenIn) { this.stage = 0; return actions; }
        const m = ctx.sim.monsters[0];
        const inRoom = ctx.sim.nav.zoneAt(m.pos)?.room === this.room;
        this.camcorder = p.camBattery > 0.02; this.flashlight = false; this.gait = 'idle';
        this.lookAt = inRoom ? { ...m.pos, y: 1.3 } : this.look;
        return actions;
      }
    }
    const rows: string[] = [];
    let n = 0, standing = 0, hidden = 0;
    for (const hide of [false, true]) {
      for (const { seed, sim } of await roomSeeds(6, { noCatch: true })) {
        if (!hide) n++;
        const tg = sim.objective.target;
        const look = { ...tg.pos!, y: 1.4 };
        const spot = sim.hides.filter((h) => h.def.room === tg.room)[0]
          ?? sim.hides.slice().sort((a, b) => dist2(a.def.exit, tg.pos!) - dist2(b.def.exit, tg.pos!))[0];
        const sp = sim.layout.spawn.players[0];
        const far = sim.hides.filter((h) => h !== spot && Number.isFinite(sim.nav.pathDistance(sp, h.def.exit)))
          .sort((a, b) => sim.nav.pathDistance(sp, a.def.exit) - sim.nav.pathDistance(sp, b.def.exit))[0];
        const bots: Record<string, Bot> = {
          p1: new RoomFilmer({ id: spot.def.id, exit: spot.def.exit, eye: spot.def.eye }, look, tg.room!, hide),
          p2: new ScriptBot([{ goto: far.def.exit, tol: 0.4 }, { act: { a: 'use', id: far.def.id } }, { set: { holdBreath: true } }, { wait: 999 }]),
        };
        let doneAt = null as number | null, firstIn = null as number | null, inside = 0;
        runRound(sim, bots, {
          maxSeconds: TUNING.round.durationSeconds,
          onTick: (s) => {
            const there = s.nav.zoneAt(s.monsters[0].pos)?.room === tg.room;
            if (there) inside += 1 / TUNING.sim.hz;
            if (firstIn === null && there) firstIn = s.time;
            if (doneAt === null && s.objective.state.shot.done) doneAt = s.time;
          },
          stopWhen: (s) => s.objective.state.shot.done || (hide && firstIn !== null && inside > 20),
        });
        if (doneAt !== null) { if (hide) hidden++; else standing++; }
        rows.push(`${hide ? 'hidden  ' : 'standing'} seed ${seed} ${tg.room} spot ${spot.def.id} (${spot.def.kind}, in room: ${spot.def.room === tg.room}, p1 hidden ${sim.players.get('p1')!.hiddenIn === spot.def.id}): monster first inside ${firstIn?.toFixed(1) ?? 'never'} s, inside ${inside.toFixed(1)} s, shot ${doneAt === null ? 'NOT done' : 'done at ' + doneAt.toFixed(1) + ' s'}`);
      }
    }
    log(`monster_in_room: filmed standing in the room ${standing}/${n}; filmed hidden in the room's spot ${hidden}/${n}\n` + rows.join('\n'));
    expect(n).toBe(6);
    expect(standing).toBeGreaterThanOrEqual(5); // declared before measuring (the wave-2 criterion, now standing)
    expect(hidden).toBe(0); // the hidden camcorder cannot film through louvres, nor a head or chest from under a bed
  }, 900_000);

  // (a) part 2, SOLID wall: a 10 m line through exactly one wall (no closed door on it) and no way around within the
  // hearing radius. Searched on the real level (the fixture has no such geometry).
  let solid: Promise<{ seed: number; a: Vec3; g: Vec3; dist: number; walls: number; pathDist: number; heard: unknown; det: ReturnType<typeof probeDetection>; R: number } | null> | null = null;
  const solidCase = () => (solid ??= (async () => {
    const R = TUNING.noise.step_run * 1.25; // solo hearing (soloAggression 1.25) is the loudest case
    const P = TUNING.player;
    for (let seed = 1; seed <= 6; seed++) {
      const probeSim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level: await lvl(seed), flags: { monsterDisabled: true } });
      const { nav, collision: col } = probeSim;
      const ok = (q: Vec3) => nav.isWalkable(q) && !col.overlapsCapsule(q, P.radius, P.height);
      const ear = (q: Vec3) => withY(q, AI.earHeight);
      const W = probeSim.layout.w * KIT.cell, H = probeSim.layout.h * KIT.cell;
      const pair = (a: Vec3, g: Vec3) => dist2(a, g) >= 9.9 && col.occluders(ear(a), ear(g), AI.maxOccluders) === 1
        && closedDoorsCrossed(probeSim.doors, ear(a), ear(g)) === 0 && nav.pathDistance(a, g) > R + 2;
      for (let x = 1; x < W; x += 1) for (let z = 1; z < H; z += 1) {
        const a = { x, y: 0, z }, b = { x: x + 0.8, y: 0, z };
        if (!ok(a) || !ok(b)) continue;
        for (let k = 0; k < 24; k++) {
          const ang = (k / 24) * Math.PI * 2;
          const g = { x: x + Math.cos(ang) * 10.3, y: 0, z: z + Math.sin(ang) * 10.3 };
          if (!ok(g) || !pair(a, g) || !pair(b, g)) continue;
          const level = await lvl(seed);
          level.layout.patrol = [g]; // the monster stands guard there
          const sim = new SimCore({ start: makeStart({ seed }), host: memoryHost(), level, flags: { monsterSpawn: g, monsterNoBias: true, directorDisabled: true } });
          sim.players.get('p1')!.pos = { ...a };
          skipArrival(sim);
          const det = probeDetection(sim, { p1: new ShuttleBot(a, b, { gait: 'run' }) }, 10);
          const n = sim.debug().noises.find((q) => q.kind === 'step_run');
          return { seed, a, g, dist: dist2(a, g), walls: col.occluders(ear(a), ear(g), AI.maxOccluders), pathDist: nav.pathDistance(a, g), heard: n?.heard.m1 ?? null, det, R };
        }
      }
    }
    return null;
  })());

  it('(a2) SOLID wall on the real level: a running bot ~10 m away behind exactly one wall, no way around within the hearing radius', async () => {
    const r = await solidCase();
    log(r ? `solid wall (seed ${r.seed}): bot ${JSON.stringify(r.a)} guard ${JSON.stringify(r.g)} dist ${r.dist.toFixed(2)} m, walls ${r.walls}, path around ${r.pathDist.toFixed(1)} m, R ${r.R} m; first run step heard ${JSON.stringify(r.heard)}; investigate ${r.det.hearAt === null ? 'never (10 s)' : 'after ' + r.det.hearAt.toFixed(2) + ' s'}. Needs wallFactor >= ${(r.dist / r.R).toFixed(2)} to be heard, >= ${(r.dist / (r.R * (1 - AI.hearInvestigateLoudness))).toFixed(2)} to be investigated (tuning ${TUNING.noise.wallFactor})` : 'solid wall: no 10 m single-wall pair found on seeds 1-6');
    expect(r).not.toBeNull();
    expect(r!.walls).toBe(1);
    expect((r!.heard as { heard: boolean }).heard).toBe(r!.R * TUNING.noise.wallFactor >= r!.dist); // the noise model, as configured
  }, 900_000);

  // The assigned criterion holds since DECISIONS 12 (wallFactor 0.72). Planted: the wave-1 wallFactor 0.5 at the same
  // pair -> not investigated (the check can fail).
  it('(a2) CRITERION as assigned on the real level: a running bot 10 m away behind one SOLID wall is investigated (DECISIONS 12: wallFactor 0.72); planted wallFactor 0.5: it is not', async () => {
    const r = await solidCase();
    expect(r).not.toBeNull();
    expect(r!.det.hearAt).not.toBeNull();
    const N = TUNING.noise as { wallFactor: number };
    const keep = N.wallFactor;
    let planted: number | null;
    try {
      N.wallFactor = 0.5;
      const level = await lvl(r!.seed);
      level.layout.patrol = [r!.g];
      const sim = new SimCore({ start: makeStart({ seed: r!.seed }), host: memoryHost(), level, flags: { monsterSpawn: r!.g, monsterNoBias: true, directorDisabled: true } });
      sim.players.get('p1')!.pos = { ...r!.a };
      skipArrival(sim);
      planted = probeDetection(sim, { p1: new ShuttleBot(r!.a, { x: r!.a.x + 0.8, y: 0, z: r!.a.z }, { gait: 'run' }) }, 10).hearAt;
    } finally { N.wallFactor = keep; }
    log(`solid wall criterion: investigated after ${r!.det.hearAt!.toFixed(2)} s at wallFactor ${keep}; planted 0.5: ${planted === null ? 'never (10 s)' : planted.toFixed(2) + ' s'}`);
    expect(planted).toBeNull();
  }, 900_000);
});

