// Balance on the REAL level (generator + CollisionWorld + NavGrid), in a file of its own so vitest runs it beside the
// other real-level files (the 100-round baseline alone took up to 900 s under load inside reallevel.test.ts).
// NOT EXERCISED (skipped with the reason) when the level modules are missing or throw.
//   (h) random-bot rounds on the lobby: SIM_LONG=1 runs 100 (default 24, 6 per player count)
//   wave 4: careful human bots (testing/human.ts) vs the Clerk on the lobby, solo (SIM_LONG=1: 50 seeds, default 30) and
//   four in co-op (SIM_LONG=1: 50 seeds, default 12), with the encounter meter (testing/encounter.ts). ONE bot model for
//   both (wave 4 review): a careful human who does not know where the items are (it finds them by looking, room by room);
//   in co-op the four keep together, share what they find and where they looked, and slap a caught teammate up. The bot
//   that knows where every item lies (the wave-3 CarefulBot's knowledge) is reported beside it, never asserted.
import { describe, expect, it } from 'vitest';
import type { FloorId, PlayerId } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { makeStart, memoryHost, runRound, type Bot } from './testing/bots';
import { HumanBot } from './testing/human';
import { HunterBrain } from './ai/hunter';
import { EncounterMeter, summarizeEncounters, type EncounterSummary } from './testing/encounter';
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

/** One careful-human round per seed (testing/human.ts HumanBot: perceives the monster only on screen and lit, or by its
 *  steps; reacts 0.4-0.7 s later; looks around; hides or runs along the nav graph; closes doors behind it), measured
 *  with the encounter meter (testing/encounter.ts). knowsItems: it knows where the items lie (the wave-3 CarefulBot did
 *  too); false: it finds them by looking room by room. */
async function humanRounds(seeds: number[], players: number, o: { floor?: FloorId; knowsItems?: boolean; plant?: (s: SimCore) => void } = {}): Promise<EncounterSummary & { allOut: number }> {
  const rows = [];
  for (const seed of seeds) {
    const floor = o.floor ?? 'lobby';
    const r = await realLevel(floor, seed, 'clerk');
    if (!r.level) throw new Error(r.reason);
    const s = new SimCore({ start: makeStart({ seed, players, monster: 'clerk', floor }), host: memoryHost(), level: r.level });
    o.plant?.(s);
    const bots: Record<PlayerId, Bot> = {};
    for (let k = 1; k <= players; k++) bots[`p${k}`] = new HumanBot({ knowsItems: o.knowsItems ?? false });
    const meter = new EncounterMeter();
    runRound(s, bots, { seed, onTick: (q, evs) => meter.tick(q, evs) });
    meter.finish(s);
    const res = s.result!;
    rows.push({ episodes: meter.episodes, won: Object.values(res.stats).some((x) => x.escaped) || !!res.finale, outcome: res.outcome, seconds: s.time, firstEncounterS: null, all: Object.values(res.stats).every((x) => x.escaped) });
  }
  return { ...summarizeEncounters(rows), allOut: rows.filter((r) => r.all).length };
}

/** Wave 4 acceptance (DECISIONS 17), careful human solo vs the Clerk. */
const SOLO = { win: [0.2, 0.45], startToCatchS: 6, inView: 0.8, escape: [0.25, 0.6] };
const COOP = { win: [0.45, 0.75] };
const fmt = (x: EncounterSummary & { allOut?: number }) => `win (someone out) ${x.wins}/${x.rounds} (${(x.winRate * 100).toFixed(0)} %)${x.allOut !== undefined ? `, everyone out ${x.allOut}` : ''}, catches ${x.catches} (from a hiding place ${x.spotCatches}), median first stalk/chase -> catch ${x.medianStartToCatchS} s, on the victim's screen >= 1 s of the last 5 s in ${x.inViewCatches}/${x.catches} (${(x.inViewRate * 100).toFixed(0)} %; caught in the open ${(x.openInViewRate * 100).toFixed(0)} %), escaped ${x.chaseEscapes} of ${x.chaseEpisodes} chases (${(x.escapeFromChaseRate * 100).toFixed(0)} %), outcomes ${JSON.stringify(x.outcomes)}`;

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

  it(`wave 4 (DECISIONS 17): careful human, solo, the Clerk on the lobby, ${LONG ? 50 : 30} seeds: an encounter has a middle (median first stalk/chase -> catch >= ${SOLO.startToCatchS} s), the victim saw it coming (>= ${SOLO.inView * 100} % of catches with it on screen >= 1 s of the last 5 s); SIM_LONG: chases can be escaped (${SOLO.escape[0] * 100}-${SOLO.escape[1] * 100} %) and the round is winnable (${SOLO.win[0] * 100}-${SOLO.win[1] * 100} %)`, async () => {
    const x = await humanRounds(Array.from({ length: LONG ? 50 : 30 }, (_, i) => 5000 + i), 1);
    log(`careful human (searching) solo vs the Clerk, real lobby: ${fmt(x)}`);
    if (LONG) {
      const know = await humanRounds(Array.from({ length: 50 }, (_, i) => 5000 + i), 1, { knowsItems: true });
      log(`  reference, knowing where the items lie (not asserted): ${fmt(know)}`);
    }
    expect(x.medianStartToCatchS).not.toBeNull();
    expect(x.medianStartToCatchS!).toBeGreaterThanOrEqual(SOLO.startToCatchS);
    expect(x.inViewRate).toBeGreaterThanOrEqual(SOLO.inView);
    // the rates of a handful of rounds swing with the level (the generator's plans): the bands are asserted on 50 seeds
    if (LONG) {
      expect(x.escapeFromChaseRate).toBeGreaterThanOrEqual(SOLO.escape[0]);
      expect(x.escapeFromChaseRate).toBeLessThanOrEqual(SOLO.escape[1]);
      expect(x.winRate).toBeGreaterThanOrEqual(SOLO.win[0]);
      expect(x.winRate).toBeLessThanOrEqual(SOLO.win[1]);
    }
    // planted: the wave-3 encounter (no spotted hold, no approach, no wind-up, no catch rule): the meter must see it fail
    const old = await humanRounds(Array.from({ length: 20 }, (_, i) => 5000 + i), 1, { plant: (s) => { for (const m of s.monsters) if (m instanceof HunterBrain) m.enc = { ...m.enc, spotHoldS: [0, 0], reSpotHoldS: 0, stalkS: [0, 0], lungeMinChaseS: 0, windupS: 0, catchWarnS: 0, seenS: 0, ignoredWarnS: 0 }; } });
    log(`planted (the wave-3 encounter): ${fmt(old)}`);
    expect(old.medianStartToCatchS! >= SOLO.startToCatchS && old.inViewRate >= SOLO.inView).toBe(false);
  }, 1_800_000);

  it(`wave 4: four careful humans in co-op on the lobby (${LONG ? 50 : 12} seeds), the same bot model as solo: asserted (${COOP.win[0] * 100}-${COOP.win[1] * 100} % someone gets out, SIM_LONG); the bots that know where the items lie reported (not asserted)`, async () => {
    const seeds = Array.from({ length: LONG ? 50 : 12 }, (_, i) => 5000 + i);
    const search = await humanRounds(seeds, 4, { knowsItems: false });
    const know = LONG ? await humanRounds(seeds, 4, { knowsItems: true }) : null;
    log(`careful humans x4 vs the Clerk, real lobby, searching for the items: ${fmt(search)}${know ? `\n  reference, knowing where the items lie (not asserted): ${fmt(know)}` : ''}`);
    expect(search.catches).toBeGreaterThan(0);
    if (LONG) { expect(search.winRate).toBeGreaterThanOrEqual(COOP.win[0]); expect(search.winRate).toBeLessThanOrEqual(COOP.win[1]); }
  }, 3_600_000);
});
