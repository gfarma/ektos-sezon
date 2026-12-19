// Wave 2 (M3-M6) checks against the REAL level (generator + CollisionWorld + NavGrid), loaded dynamically: NOT EXERCISED
// (skipped with the reason) when the level modules are missing or throw. Long sweeps run with SIM_LONG=1:
//   objective variety 200 seeds per floor (default 12: the default suite stays well inside its time limits), bot completion 200 per floor (default 4),
//   random-bot rounds 100 per monster kind on its floors (default 8).
import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import { MIMIC, REEL, TUNING, huntAbilities } from './params';
import type { ClipRef, FloorId, MonsterKind, PlayerId, RoundOutcome } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { FuseBot, HunterBot, ObjectiveBot, RandomBot, ScriptBot, makeStart, memoryHost, runRound, type Bot } from './testing/bots';
import { runBaselineRound, summarize, type RoundStats } from './testing/baseline';
import { EXIT_CFG, FLOOR_POOLS, chooseObjective, exitEligible, filmPoint, findShotTargets, floorHasShot, hasShot, objectiveText, shotAllowedFor } from './objective';
import { StatueBrain } from './ai/statue';
import { MimicBrain } from './ai/mimic';
import { dist2 } from './geom';
import type { SimLevel } from './state';
import strings from '../config/strings/objectives.el.json';

const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const LONG = ENV.SIM_LONG === '1';
/** Optional filters to split the long sweeps over several processes: SIM_FLOORS=lobby,rooms SIM_MONSTERS=clerk */
const only = <T extends string>(all: T[], v: string | undefined): T[] => (v ? all.filter((x) => v.split(',').includes(x)) : all);
const log = (...a: unknown[]) => console.log('[real-m5]', ...a);
const probe = await realLevel('lobby' as FloorId, 1);
if (!probe.level) console.log(`[real-m5] NOT EXERCISED: real level unavailable (${probe.reason})`);
const live = probe.level ? describe : describe.skip;
const FLOORS: FloorId[] = only<FloorId>(['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'], ENV.SIM_FLOORS);
const ALL_MONSTERS: MonsterKind[] = ['clerk', 'mannequins', 'pool_lady', 'guest214'];
const MONSTERS: MonsterKind[] = only<MonsterKind>(ALL_MONSTERS, ENV.SIM_MONSTERS);
/** Mannequins spawn check: levels per floor (penthouse, lobby). */
const SPAWN_SEEDS = LONG ? 20 : 10;
/** Where each monster is met (a test choice; monsters.json has no floor field). */
const MONSTER_FLOORS: Record<MonsterKind, FloorId[]> = { clerk: ['lobby', 'finale'], mannequins: ['penthouse', 'lobby'], pool_lady: ['pool'], guest214: ['rooms'] };

/** The real level as the round builds it (sim.ts buildLevel): the round's monster drops the dressing that doubles it. */
async function lvl(floor: FloorId, seed: number, monster?: MonsterKind): Promise<SimLevel> {
  const r = await realLevel(floor, seed, monster);
  if (!r.level) throw new Error(r.reason);
  return r.level;
}

live('real level, wave 2 (M3-M6)', () => {
  it(`objective variety per floor (${LONG ? 200 : 12} seeds each, every monster): only pool kinds the layout supports and the monster allows; distribution reported`, async () => {
    const N = LONG ? 200 : 12;
    const rows: string[] = [];
    let bad = 0;
    for (const floor of FLOORS) {
      const exits: Record<string, number> = {};
      const shots: Record<string, Record<string, number>> = {};
      const pool = FLOOR_POOLS[floor]!;
      const pref = { n: 0, hit: 0 }; // room shots with preferred rooms (rooms floor: 214)
      for (let seed = 1; seed <= N; seed++) {
        const L = await lvl(floor, 7000 + seed);
        for (const monster of ALL_MONSTERS) {
          const o = chooseObjective({ ...L, floor, monster }, new Rng(seed * 31 + monster.length));
          if (monster === 'clerk') exits[o.state.exit.kind] = (exits[o.state.exit.kind] ?? 0) + 1;
          const prefer = pool.rooms?.[o.state.shot.kind];
          if (prefer) { pref.n++; if (prefer.includes(String(o.state.shot.params.room))) pref.hit++; }
          (shots[monster] ??= {})[o.state.shot.kind] = (shots[monster][o.state.shot.kind] ?? 0) + 1;
          const poolOk = Object.keys(pool.exits).some((k) => pool.exits[k] > 0 && exitEligible(L.layout, k));
          if ((poolOk && !(pool.exits[o.state.exit.kind] > 0)) || !exitEligible(L.layout, o.state.exit.kind)) bad++;
          if (floorHasShot(floor) ? !hasShot(o.state) || !(pool.shots[o.state.shot.kind] > 0) || !shotAllowedFor(o.state.shot.kind, monster) : hasShot(o.state)) bad++;
          const t = objectiveText(o.state, monster);
          if (typeof (strings as Record<string, string>)[t.exit.key] !== 'string' || typeof (strings as Record<string, string>)[t.shot.key] !== 'string') bad++;
        }
      }
      const L1 = await lvl(floor, 7001);
      rows.push(`${floor} (panel ${L1.layout.panel.kind}, item kinds ${[...new Set(L1.layout.items.map((i) => i.kind))].sort().join('/')}, room 214 ${L1.layout.rooms.some((r) => r.number === '214')}, preferred room chosen ${pref.hit}/${pref.n}): exits ${JSON.stringify(exits)}; shots ${Object.keys(shots).map((m) => `${m} ${JSON.stringify(shots[m])}`).join('; ')}`);
    }
    log(`variety on the real generator:\n  ${rows.join('\n  ')}`);
    expect(bad).toBe(0);
  }, 3_600_000);

  it(`every chosen objective is completed by a scripted bot (no catches) on the real level: ${LONG ? 200 : 4} seeds per floor, completion rate per floor`, async () => {
    const N = LONG ? 200 : 4;
    const rows: string[] = [];
    let total = 0, ok = 0;
    for (const floor of FLOORS) {
      let fOk = 0;
      const fails: string[] = [];
      for (let seed = 1; seed <= N; seed++) {
        const monster = ALL_MONSTERS[seed % ALL_MONSTERS.length];
        const L = await lvl(floor, 7100 + seed, monster);
        const flags = monster === 'mannequins' ? { noCatch: true, monsterCount: 1 } : { noCatch: true };
        const s = new SimCore({ start: makeStart({ seed: 7100 + seed, players: 1, monster, floor }), host: memoryHost(), level: L, flags });
        runRound(s, { p1: new ObjectiveBot() });
        const r = s.result!;
        const done = r.finale === true || (r.outcome === 'all_escaped' && r.shotDone);
        total++;
        if (done) { ok++; fOk++; } else fails.push(`${seed}/${monster}: ${s.objective.state.exit.kind}+${s.objective.state.shot.kind} -> ${r.outcome} (exit ${s.objective.state.exit.open}, shot ${s.objective.state.shot.progress})`);
      }
      rows.push(`${floor}: ${fOk}/${N}${fails.length ? ' | fails ' + fails.slice(0, 6).join('; ') : ''}`);
    }
    log(`objective completion by a scripted bot on the real level: ${ok}/${total}\n  ${rows.join('\n  ')}`);
    expect(total).toBeGreaterThan(0);
    expect(ok / total).toBeGreaterThanOrEqual(0.9);
  }, 3_600_000);

  it(`random-bot rounds per monster kind on its floors (${LONG ? 100 : 8} each, 1-4 players): no exceptions; outcome distribution`, async () => {
    const N = LONG ? 100 : 8;
    const lines: string[] = [];
    let exceptions = 0;
    for (const monster of MONSTERS) {
      const rows: RoundStats[] = [];
      for (let i = 1; i <= N; i++) {
        const floor = MONSTER_FLOORS[monster][i % MONSTER_FLOORS[monster].length];
        const seed = 7300 + i;
        const L = await lvl(floor, seed, monster);
        rows.push(runBaselineRound(seed, ((i - 1) % 4) + 1, () => L, { monster, floor }));
      }
      const sm = summarize(rows) as Record<string, unknown>;
      exceptions += rows.filter((r) => r.outcome === 'exception').length;
      const bad = rows.filter((r) => r.outcome === 'exception').map((r) => `${r.seed}: ${r.error}`);
      lines.push(`${monster} on ${MONSTER_FLOORS[monster].join('/')}: outcomes ${JSON.stringify(sm.outcomes)}, exit opened ${sm.exitOpenedRate}, shot ${sm.shotDoneRate} ${JSON.stringify(sm.shotDoneByKind)}, catches/round ${sm.catchesPerRound}, mean ${sm.meanRoundSeconds} s, ${sm.msPerRound} ms/round${bad.length ? ' EXCEPTIONS ' + bad.slice(0, 3).join(' | ') : ''}`);
    }
    log(`random bots per monster (real level):\n  ${lines.join('\n  ')}`);
    expect(exceptions).toBe(0);
  }, 3_600_000);

  it(`the finale with the Clerk on the real level (${LONG ? 40 : 8} seeds x 1-3 running bots): completion rate; never completed before the play phase`, async () => {
    const N = LONG ? 40 : 8;
    let done = 0, n = 0, inArrival = 0;
    const per: string[] = [];
    for (const players of [1, 2, 3]) {
      let d = 0;
      for (let seed = 1; seed <= N; seed++) {
        const L = await lvl('finale', 8000 + seed, 'clerk');
        const s = new SimCore({ start: makeStart({ seed: 8000 + seed, players, monster: 'clerk', floor: 'finale' }), host: memoryHost(), level: L });
        const bots: Record<PlayerId, Bot> = {};
        for (let i = 1; i <= players; i++) bots[`p${i}`] = new FuseBot({ gait: 'run' });
        // the phase the round was in when the bell took the key (the tick before the round ended)
        let prev: string = s.phase, phaseAtDone = '';
        runRound(s, bots, { onTick: (q, evs) => { if (!phaseAtDone && evs.some((e) => e.e === 'scare' && e.kind === 'bell_ring' && e.params?.finale)) phaseAtDone = prev; prev = q.phase; } });
        n++;
        if (s.result!.finale) { done++; d++; if (phaseAtDone === 'arrival') inArrival++; }
      }
      per.push(`${players}p ${d}/${N}`);
    }
    log(`finale with the Clerk (running FuseBots, head start ${EXIT_CFG.checkout.relentlessDelayS} s): completed ${done}/${n} (${per.join(', ')}); completed during the arrival ${inArrival}`);
    expect(inArrival).toBe(0);
    expect(done).toBeGreaterThan(0);
  }, 3_600_000);

  it('the Guest in 214 walks with a group of three on the real rooms floor (5 seeds): fraction of time inside followDistM (+-0.5 m) of the group centre once it joined', async () => {
    const rows: string[] = [];
    let inBand = 0, after = 0, hunted = 0, joined = 0;
    for (let seed = 1; seed <= 5; seed++) {
      const L = await lvl('rooms', 7600 + seed, 'guest214');
      const s = new SimCore({ start: makeStart({ seed: 7600 + seed, players: 3, monster: 'guest214', floor: 'rooms', outfits: ['raincoat', 'bomber', 'denim'] }), host: memoryHost(), level: L, flags: { directorDisabled: true } });
      const m = s.monsters[0] as MimicBrain;
      // the three walk the same patrol tour together (seeded order), a step apart
      const nodes = L.layout.patrol.map((p) => L.nav.nearestWalkable(p));
      new Rng(seed).shuffle(nodes);
      const tour = nodes.slice(0, 8).map((p) => ({ goto: p, tol: 0.8 }));
      const bots: Record<PlayerId, Bot> = {};
      for (const id of ['p1', 'p2', 'p3']) bots[id] = new ScriptBot(tour.map((t) => ({ ...t })));
      const [dMin, dMax] = MIMIC.followDistM as [number, number];
      let jt = null as number | null, a = 0, b = 0;
      runRound(s, bots, {
        maxSeconds: 160,
        onTick: (q) => {
          if (q.phase === 'arrival') return;
          const ps = ['p1', 'p2', 'p3'].map((id) => q.players.get(id)!).filter((p) => p.life === 'alive');
          if (ps.length < 2) return;
          const c = { x: ps.reduce((x, p) => x + p.pos.x, 0) / ps.length, y: 0, z: ps.reduce((z, p) => z + p.pos.z, 0) / ps.length };
          const d = dist2(m.pos, c);
          const band = d >= dMin - 0.5 && d <= dMax + 0.5;
          if (jt === null && band) jt = q.time;
          if (jt !== null) { b++; if (band) a++; }
          if (m.mode === 'hunt') hunted++;
        },
      });
      if (jt !== null) joined++;
      inBand += a; after += b;
      rows.push(`seed ${7600 + seed}: joined ${jt === null ? 'never' : `after ${(jt - TUNING.round.arrivalSeconds).toFixed(1)} s of play`}, in band ${b ? ((100 * a) / b).toFixed(1) : '-'} % of ${b} ticks`);
    }
    log(`mimic with a group on the real rooms floor: in band ${((100 * inBand) / Math.max(1, after)).toFixed(1)} % overall; joined ${joined}/5; ticks in hunt mode ${hunted}\n  ${rows.join('\n  ')}`);
    expect(joined).toBe(5);
    expect(inBand / Math.max(1, after)).toBeGreaterThanOrEqual(0.5);
  }, 600_000);

  it(`hunt mode on the real level: a scripted hunter (every ability of its kind, every 7 s) vs random bots, every monster kind on its floors (${LONG ? 10 : 3} rounds each): no exceptions; abilities fired; monsterWon = no survivor escaped and no true ending`, async () => {
    const N = LONG ? 10 : 3;
    const lines: string[] = [];
    let exceptions = 0, wrongWin = 0;
    for (const monster of MONSTERS) {
      const fired: Record<string, number> = {};
      let won = 0;
      for (let i = 1; i <= N; i++) {
        const floor = MONSTER_FLOORS[monster][i % MONSTER_FLOORS[monster].length];
        const seed = 7700 + i;
        const L = await lvl(floor, seed, monster);
        const players = 1 + (i % 3);
        try {
          const s = new SimCore({ start: makeStart({ seed, players, monster, floor, hunter: 'p9' }), host: memoryHost(), level: L });
          const ids = huntAbilities(monster).filter((a) => a !== 'grab');
          const script = Array.from({ length: 40 }, (_, k) => ({ at: TUNING.round.arrivalSeconds + 5 + k * 7, act: { a: 'ability' as const, id: ids[k % ids.length], aim: undefined } }));
          const bots: Record<PlayerId, Bot> = { p9: new HunterBot({ lunge: true, script }) };
          for (let k = 1; k <= players; k++) bots[`p${k}`] = new RandomBot(new Rng(seed * 7 + k));
          const { log: Lg } = runRound(s, bots);
          for (const e of Lg) if (e.ev.e === 'ability') fired[e.ev.id] = (fired[e.ev.id] ?? 0) + 1;
          const r = s.result!;
          if (r.monsterWon) won++;
          const escaped = Object.keys(r.stats).some((k) => k !== 'p9' && r.stats[k].escaped);
          // BRIEF §11: survivors win if one escapes; the true ending (finale) is a survivor win too
          const survivorsWon = escaped || r.finale === true;
          if (r.monsterWon === survivorsWon) { wrongWin++; lines.push(`${monster} ${floor} ${seed}: WRONG monsterWon ${r.monsterWon}, outcome ${r.outcome}, finale ${r.finale}`); }
          if (r.finale) lines.push(`${monster} ${floor} ${seed}: true ending completed in hunt mode (outcome ${r.outcome}, monsterWon ${r.monsterWon})`);
        } catch (e) { exceptions++; lines.push(`${monster} ${floor} ${seed}: EXCEPTION ${(e as Error).message}`); }
      }
      lines.push(`${monster}: monster won ${won}/${N}; abilities fired ${JSON.stringify(fired)}`);
    }
    log(`hunt on the real level:\n  ${lines.join('\n  ')}`);
    expect(exceptions).toBe(0);
    expect(wrongWin).toBe(0);
  }, 3_600_000);

  it(`no shot target is filmable only through a wall (${LONG ? 12 : 3} seeds per floor): every offered anomaly / bell / elevator film point sees its target with plain line of sight or from the target's own room`, async () => {
    const N = LONG ? 12 : 3;
    const tally: Record<string, { n: number; otherRoom: number; throughWall: number }> = {};
    const bad: string[] = [];
    for (const floor of ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'] as FloorId[]) {
      for (let seed = 1; seed <= N; seed++) {
        const L = await lvl(floor, 9300 + seed);
        for (const kind of ['anomaly', 'bell', 'elevator']) {
          for (const t of findShotTargets(kind, L)) {
            const fp = filmPoint(L, t.pos!, kind === 'anomaly' ? 7 : 10);
            if (!fp) continue;
            const row = (tally[kind] ??= { n: 0, otherRoom: 0, throughWall: 0 });
            row.n++;
            const other = L.nav.zoneAt(fp)?.room !== t.room;
            if (other) row.otherRoom++;
            if (other && !L.collision.lineOfSight({ ...fp, y: TUNING.player.eyeStand }, t.pos!)) { row.throughWall++; bad.push(`${floor}:${9300 + seed} ${t.id}`); }
          }
        }
      }
    }
    log(`film points on ${6 * N} real levels: ${JSON.stringify(tally)}${bad.length ? ' THROUGH A WALL: ' + bad.slice(0, 6).join(', ') : ''}`);
    expect(Object.values(tally).reduce((a, r) => a + r.n, 0)).toBeGreaterThan(0);
    expect(bad.length).toBe(0);
  }, 3_600_000);

  it(`Mannequins spawn on the real level (${SPAWN_SEEDS} seeds each, penthouse + lobby): 4 distinct bodies on the level's spread points (shotTargets monster_spawn), none in line of sight of a player spawn; walking distance and spacing reported; planted (no monster_spawn points): the old patrol/random spawn is nearer`, async () => {
    const levels = new Map<string, SimLevel>();
    const get = async (floor: FloorId, seed: number) => { const k = floor + seed; if (!levels.has(k)) levels.set(k, await lvl(floor, seed, 'mannequins')); return levels.get(k)!; };
    const run = async (strip: boolean) => {
      let seen = 0, minPair = Infinity, closeSpawn = Infinity, onPoints = 0, bodies = 0, levelPoints = 0;
      const near: number[] = [];
      for (const floor of ['penthouse', 'lobby'] as FloorId[]) {
        for (let seed = 1; seed <= SPAWN_SEEDS; seed++) {
          const L0 = await get(floor, 7400 + seed);
          const pts = L0.layout.shotTargets.filter((t) => t.kind === 'monster_spawn');
          levelPoints += pts.length;
          const L: SimLevel = strip ? { ...L0, layout: { ...L0.layout, shotTargets: L0.layout.shotTargets.filter((t) => t.kind !== 'monster_spawn') } } : L0;
          const s = new SimCore({ start: makeStart({ seed, players: 4, monster: 'mannequins', floor }), host: memoryHost(), level: L });
          const eyes = L.layout.spawn.players.map((p) => ({ ...p, y: TUNING.player.eyeStand }));
          for (const m of s.monsters as StatueBrain[]) if (m.points().some((q) => eyes.some((e) => L.collision.lineOfSight(e, q)))) seen++;
          for (let i = 0; i < s.monsters.length; i++) for (let j = i + 1; j < s.monsters.length; j++) minPair = Math.min(minPair, dist2(s.monsters[i].pos, s.monsters[j].pos));
          let nearest = Infinity;
          for (const m of s.monsters) {
            bodies++;
            if (pts.some((p) => dist2(L.nav.nearestWalkable(p.pos), m.pos) < 1e-6)) onPoints++;
            nearest = Math.min(nearest, L.nav.pathDistance(L.layout.spawn.players[0], m.pos));
          }
          near.push(nearest);
          closeSpawn = Math.min(closeSpawn, nearest);
          expect(s.monsters.length).toBe(4);
        }
      }
      near.sort((a, b) => a - b);
      return { seen, minPair, closeSpawn, onPoints, bodies, levelPoints, medianNearest: near[Math.floor(near.length / 2)] };
    };
    const now = await run(false);
    const old = await run(true);
    log(`mannequin spawn (${2 * SPAWN_SEEDS} real levels): bodies on the level's monster_spawn points ${now.onPoints}/${now.bodies} (points offered ${now.levelPoints}), in sight of the spawn ${now.seen}, min pair distance ${now.minPair.toFixed(2)} m, nearest body's walk from the spawn min ${now.closeSpawn.toFixed(1)} m median ${now.medianNearest.toFixed(1)} m | planted (points stripped, old patrol/random): on points ${old.onPoints}/${old.bodies}, in sight ${old.seen}, min pair ${old.minPair.toFixed(2)} m, nearest walk min ${old.closeSpawn.toFixed(1)} m median ${old.medianNearest.toFixed(1)} m`);
    expect(now.seen).toBe(0);
    expect(now.minPair).toBeGreaterThan(1);
    expect(now.onPoints).toBeGreaterThanOrEqual(Math.floor(now.bodies * 0.9));
    expect(old.onPoints).toBeLessThan(old.bodies / 4); // a patrol node may coincide with a point (2/160 measured)
    expect(now.medianNearest).toBeGreaterThan(old.medianNearest);
  }, 900_000);

  it('reel on the real level: a full 4-player round (no catches), 5 max-length clips -> bytes reported (target < 400 KB with 5 entities)', async () => {
    const L = await lvl('lobby', 7501);
    const s = new SimCore({ start: makeStart({ seed: 7501, players: 4 }), host: memoryHost(), level: L, flags: { noCatch: true } });
    const bots: Record<PlayerId, Bot> = {};
    for (let i = 1; i <= 4; i++) bots[`p${i}`] = new RandomBot(new Rng(7501 + i));
    runRound(s, bots);
    const clips: ClipRef[] = [40, 100, 160, 220, 280].map((t0, i) => ({ player: `p${(i % 4) + 1}`, t0: t0 + REEL.padS, t1: t0 + REEL.padS + TUNING.clips.maxClipS, score: 9 - i, tags: [] }));
    const reel = s.reel.build(clips, { seed: 7501, floor: 'lobby', roster: s.start.roster });
    const bytes = JSON.stringify(reel).length;
    const own = JSON.stringify(s.result!.reel).length;
    log(`real-level reel: round ${s.time.toFixed(0)} s, ${s.reel.frameCount} frames recorded; 5 x ${TUNING.clips.maxClipS} s clips -> ${reel.frames.length} frames, ${reel.events.length} events, ${bytes} bytes (${(bytes / 1024).toFixed(1)} KB); own ${s.result!.clips.length} top clips -> ${own} bytes; outcome ${s.result!.outcome as RoundOutcome}`);
    expect(bytes).toBeLessThan(400 * 1024);
  }, 600_000);
});
