// Balance on the REAL level (generator + CollisionWorld + NavGrid), in a file of its own so vitest runs it beside the
// other real-level files (the 100-round baseline alone took up to 900 s under load inside reallevel.test.ts).
// NOT EXERCISED (skipped with the reason) when the level modules are missing or throw.
//   (h) random-bot rounds on the lobby: SIM_LONG=1 runs 100 (default 24, 6 per player count)
//   careful solo bot vs the Clerk on the lobby: SIM_LONG=1 runs 100 (default 40); the wave-3 target band is 20-45 %
import { describe, expect, it } from 'vitest';
import type { FloorId, PlayerId } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { CarefulBot, FuseBot, makeStart, memoryHost, runRound, type Bot } from './testing/bots';
import { runBaselineRound, summarize, type RoundStats } from './testing/baseline';
import type { SimLevel } from './state';

const ENV = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const LONG = ENV.SIM_LONG === '1';
const log = (...a: unknown[]) => console.log('[balance]', ...a);
const probe = await realLevel('lobby' as FloorId, 1);
if (!probe.level) console.log(`[balance] NOT EXERCISED: real level unavailable (${probe.reason})`);
const live = probe.level ? describe : describe.skip;

async function lvl(seed: number): Promise<SimLevel> {
  const r = await realLevel('lobby', seed, 'clerk');
  if (!r.level) throw new Error(r.reason);
  return r.level;
}

/** The careful solo escape band the wave-3 brief asks for (a scripted careful bot vs the Clerk on the lobby). */
const CAREFUL_BAND = { min: 0.2, max: 0.45 };

/** One careful-bot round per seed; players = 1 (solo) or more (co-op, every player careful). */
async function carefulRounds(seeds: number[], players: number): Promise<{ escaped: number; downed: number; exitOpened: number; outcomes: Record<string, number>; hides: number; firstDownS: number[] }> {
  const out = { escaped: 0, downed: 0, exitOpened: 0, outcomes: {} as Record<string, number>, hides: 0, firstDownS: [] as number[] };
  for (const seed of seeds) {
    const s = new SimCore({ start: makeStart({ seed, players, monster: 'clerk', floor: 'lobby' }), host: memoryHost(), level: await lvl(seed) });
    const bots: Record<PlayerId, Bot> = {};
    const cb: CarefulBot[] = [];
    for (let k = 1; k <= players; k++) { const b = new CarefulBot(); cb.push(b); bots[`p${k}`] = b; }
    let first = -1;
    runRound(s, bots, { onTick: (q, evs) => { if (first < 0 && evs.some((e) => e.e === 'downed')) first = q.time; } });
    const r = s.result!;
    out.outcomes[r.outcome] = (out.outcomes[r.outcome] ?? 0) + 1;
    if (Object.values(r.stats).some((x) => x.escaped)) out.escaped++;
    if (first >= 0) { out.downed++; out.firstDownS.push(first); }
    if (s.objective.state.exit.open) out.exitOpened++;
    out.hides += cb.reduce((a, b) => a + b.stats.hides, 0);
  }
  return out;
}

live('balance on the real lobby', () => {
  it(`(h) ${LONG ? 100 : 24} random-bot rounds on the real level without exceptions (balance baseline, 1-4 players)`, async () => {
    const N = LONG ? 100 : 24;
    const rows: RoundStats[] = [];
    for (let i = 1; i <= N; i++) {
      const seed = 2000 + i;
      const level = await lvl(seed);
      rows.push(runBaselineRound(seed, ((i - 1) % 4) + 1, () => level));
    }
    const s = summarize(rows);
    log('(h) baseline ' + JSON.stringify(s, null, 1));
    const bad = rows.filter((r) => r.outcome === 'exception');
    if (bad.length) log('exceptions:', JSON.stringify(bad.map((r) => ({ seed: r.seed, error: r.error }))));
    expect(rows.length).toBe(N);
    expect(bad.length).toBe(0);
  }, 1_800_000);

  it(`a careful solo bot (CarefulBot: the objective, hides when the Clerk comes close) escapes the Clerk on the lobby in ${CAREFUL_BAND.min * 100}-${CAREFUL_BAND.max * 100} % of rounds (${LONG ? 100 : 40} seeds); planted reckless twin (FuseBot: never hides, runs with the light on) escapes less`, async () => {
    const N = LONG ? 100 : 40;
    const seeds = Array.from({ length: N }, (_, i) => 5000 + i);
    const r = await carefulRounds(seeds, 1);
    const rate = r.escaped / N;
    // the contrast: the same objective with no care at all (FuseBot: never hides, runs, flashlight on)
    let reckless = 0;
    for (const seed of seeds.slice(0, 20)) {
      const s = new SimCore({ start: makeStart({ seed, players: 1, monster: 'clerk', floor: 'lobby' }), host: memoryHost(), level: await lvl(seed) });
      runRound(s, { p1: new FuseBot({ gait: 'run', flashlight: true }) });
      if (s.result!.stats.p1.escaped) reckless++;
    }
    const med = r.firstDownS.slice().sort((a, b) => a - b)[Math.floor(r.firstDownS.length / 2)];
    log(`careful solo vs the Clerk, real lobby, ${N} seeds: escaped ${r.escaped}/${N} (${(rate * 100).toFixed(0)} %, band ${CAREFUL_BAND.min * 100}-${CAREFUL_BAND.max * 100} %), downed ${r.downed}, exit opened ${r.exitOpened}, outcomes ${JSON.stringify(r.outcomes)}, hides/round ${(r.hides / N).toFixed(2)}, median first down at ${med?.toFixed(0)} s | reckless twin (never takes cover, runs): escaped ${reckless}/20`);
    expect(rate).toBeGreaterThanOrEqual(CAREFUL_BAND.min);
    expect(rate).toBeLessThanOrEqual(CAREFUL_BAND.max);
    expect(reckless / 20).toBeLessThan(rate);
  }, 1_800_000);

  it(`co-op stays tense: careful bots (2${LONG ? '-4' : ''} players, ${LONG ? 40 : 10} seeds each, they never revive): someone is downed in most rounds, yet someone gets out in some`, async () => {
    const N = LONG ? 40 : 10;
    const rows: string[] = [];
    for (const players of LONG ? [2, 3, 4] : [2]) {
      const r = await carefulRounds(Array.from({ length: N }, (_, i) => 5000 + i), players);
      rows.push(`${players}p: someone escaped ${r.escaped}/${N}, someone downed ${r.downed}/${N}, exit opened ${r.exitOpened}/${N}, outcomes ${JSON.stringify(r.outcomes)}`);
      expect(r.downed / N).toBeGreaterThanOrEqual(0.5);
      expect(r.escaped / N).toBeGreaterThanOrEqual(0.2);
    }
    log(`careful co-op vs the Clerk, real lobby:\n  ${rows.join('\n  ')}`);
  }, 3_600_000);
});
