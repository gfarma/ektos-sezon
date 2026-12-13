// (h) 100 random-bot rounds without exceptions: the balance baseline (outcomes, detection time, catches, scares).
import { describe, expect, it } from 'vitest';
import { DIRECTOR } from './params';
import { runBaselineRound, summarize, type RoundStats } from './testing/baseline';

describe('(h) balance baseline', () => {
  it('100 random-bot rounds (25 each of 1..4 players) run without exceptions; summary printed', () => {
    const rows: RoundStats[] = [];
    for (let i = 1; i <= 100; i++) rows.push(runBaselineRound(1000 + i, ((i - 1) % 4) + 1));
    const s = summarize(rows);
    console.log('[balance] ' + JSON.stringify(s, null, 1));
    const bad = rows.filter((r) => r.outcome === 'exception');
    if (bad.length) console.log('[balance] exceptions:', JSON.stringify(bad.map((r) => ({ seed: r.seed, error: r.error }))));
    expect(bad.length).toBe(0);
    expect(rows.length).toBe(100);
    for (const r of rows) expect(r.jumpScares).toBeLessThanOrEqual(r.players === 1 ? DIRECTOR.scares.jumpCapSolo : DIRECTOR.scares.jumpCap);
  }, 600_000);
});
