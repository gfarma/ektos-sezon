// Wave 2 (M3-M6) checks against the REAL level (generator + CollisionWorld + NavGrid), loaded dynamically: NOT EXERCISED
// (skipped with the reason) when the level modules are missing or throw. Long sweeps run with SIM_LONG=1:
//   objective variety 200 seeds per floor (default 30), bot completion 200 per floor (default 4),
//   random-bot rounds 100 per monster kind on its floors (default 8).
import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import { REEL, TUNING } from './params';
import type { ClipRef, FloorId, MonsterKind, PlayerId, RoundOutcome } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { ObjectiveBot, RandomBot, makeStart, memoryHost, runRound, type Bot } from './testing/bots';
import { runBaselineRound, summarize, type RoundStats } from './testing/baseline';
import { FLOOR_POOLS, chooseObjective, exitEligible, objectiveText, shotAllowedFor } from './objective';
import { StatueBrain } from './ai/statue';
import { dist2 } from './geom';
import type { SimLevel } from './state';
import strings from '../config/strings/objectives.el.json';

const LONG = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SIM_LONG === '1';
const log = (...a: unknown[]) => console.log('[real-m5]', ...a);
const probe = await realLevel('lobby' as FloorId, 1);
if (!probe.level) console.log(`[real-m5] NOT EXERCISED: real level unavailable (${probe.reason})`);
const live = probe.level ? describe : describe.skip;
const FLOORS: FloorId[] = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const MONSTERS: MonsterKind[] = ['clerk', 'mannequins', 'pool_lady', 'guest214'];
/** Where each monster is met (a test choice; monsters.json has no floor field). */
const MONSTER_FLOORS: Record<MonsterKind, FloorId[]> = { clerk: ['lobby', 'finale'], mannequins: ['penthouse', 'lobby'], pool_lady: ['pool'], guest214: ['rooms'] };

async function lvl(floor: FloorId, seed: number): Promise<SimLevel> {
  const r = await realLevel(floor, seed);
  if (!r.level) throw new Error(r.reason);
  return r.level;
}

live('real level, wave 2 (M3-M6)', () => {
  it(`objective variety per floor (${LONG ? 200 : 30} seeds each, every monster): only pool kinds the layout supports and the monster allows; distribution reported`, async () => {
    const N = LONG ? 200 : 30;
    const rows: string[] = [];
    let bad = 0;
    for (const floor of FLOORS) {
      const exits: Record<string, number> = {};
      const shots: Record<string, Record<string, number>> = {};
      const pool = FLOOR_POOLS[floor]!;
      for (let seed = 1; seed <= N; seed++) {
        const L = await lvl(floor, 7000 + seed);
        for (const monster of MONSTERS) {
          const o = chooseObjective({ ...L, floor, monster }, new Rng(seed * 31 + monster.length));
          if (monster === 'clerk') exits[o.state.exit.kind] = (exits[o.state.exit.kind] ?? 0) + 1;
          (shots[monster] ??= {})[o.state.shot.kind] = (shots[monster][o.state.shot.kind] ?? 0) + 1;
          const poolOk = Object.keys(pool.exits).some((k) => pool.exits[k] > 0 && exitEligible(L.layout, k));
          if ((poolOk && !(pool.exits[o.state.exit.kind] > 0)) || !exitEligible(L.layout, o.state.exit.kind)) bad++;
          if (!(pool.shots[o.state.shot.kind] > 0) || !shotAllowedFor(o.state.shot.kind, monster)) bad++;
          const t = objectiveText(o.state, monster);
          if (typeof (strings as Record<string, string>)[t.exit.key] !== 'string' || typeof (strings as Record<string, string>)[t.shot.key] !== 'string') bad++;
        }
      }
      const L1 = await lvl(floor, 7001);
      rows.push(`${floor} (panel ${L1.layout.panel.kind}, item kinds ${[...new Set(L1.layout.items.map((i) => i.kind))].sort().join('/')}, room 214 ${L1.layout.rooms.some((r) => r.number === '214')}): exits ${JSON.stringify(exits)}; shots ${Object.keys(shots).map((m) => `${m} ${JSON.stringify(shots[m])}`).join('; ')}`);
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
        const monster = MONSTERS[seed % MONSTERS.length];
        const L = await lvl(floor, 7100 + seed);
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
        const L = await lvl(floor, seed);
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

  it('Mannequins spawn on the real level (20 seeds): 4 distinct bodies, none in line of sight of a player spawn; minimum spacing reported', async () => {
    let seen = 0, minPair = Infinity, closeSpawn = Infinity;
    for (let seed = 1; seed <= 20; seed++) {
      const L = await lvl('penthouse', 7400 + seed);
      const s = new SimCore({ start: makeStart({ seed, players: 4, monster: 'mannequins', floor: 'penthouse' }), host: memoryHost(), level: L });
      const eyes = L.layout.spawn.players.map((p) => ({ ...p, y: TUNING.player.eyeStand }));
      for (const m of s.monsters as StatueBrain[]) if (m.points().some((q) => eyes.some((e) => L.collision.lineOfSight(e, q)))) seen++;
      for (let i = 0; i < s.monsters.length; i++) for (let j = i + 1; j < s.monsters.length; j++) minPair = Math.min(minPair, dist2(s.monsters[i].pos, s.monsters[j].pos));
      for (const m of s.monsters) closeSpawn = Math.min(closeSpawn, L.nav.pathDistance(L.layout.spawn.players[0], m.pos));
      expect(s.monsters.length).toBe(4);
    }
    log(`mannequin spawn (20 real seeds): bodies in sight of the spawn ${seen}, min pair distance ${minPair.toFixed(2)} m, nearest walking distance from the spawn ${closeSpawn.toFixed(1)} m`);
    expect(seen).toBe(0);
    expect(minPair).toBeGreaterThan(1);
  }, 600_000);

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
