// Balance baseline: many random-bot rounds headless, aggregated. Used by balance.test.ts (and re-runnable as a tool).
import { Rng } from '../../core/rng';
import type { FloorId, GameEvent, MonsterKind, RoundOutcome } from '../types';
import { SimCore } from '../simcore';
import { TUNING, monsterConfig } from '../params';
import { fixtureLevel } from './level';
import { RandomBot, makeStart, memoryHost, runRound, type Bot } from './bots';
import { hasShot } from '../objective';
import type { SimLevel } from '../state';

export interface RoundStats {
  seed: number; players: number; outcome: RoundOutcome | 'exception'; seconds: number; error?: string;
  firstSight: number | null; firstHear: number | null; catches: number; downs: number; revives: number; drags: number;
  spectators: number; escapes: number; exitOpened: boolean; shotDone: boolean; shotKind: string; clips: number;
  scares: Record<string, number>; jumpScares: number; hideChecks: number; points: number; ms: number;
}

export function runBaselineRound(seed: number, players: number, level?: () => SimLevel, o: { monster?: MonsterKind; floor?: FloorId } = {}): RoundStats {
  const t0 = performance.now();
  const sim = new SimCore({ start: makeStart({ seed, players, monster: o.monster, floor: o.floor }), host: memoryHost(), level: (level ?? fixtureLevel)() });
  const bots: Record<string, Bot> = {};
  for (let i = 1; i <= players; i++) bots[`p${i}`] = new RandomBot(new Rng(seed * 97 + i));
  const th = monsterConfig(sim.start.monster).senses.stalkThreshold;
  let firstSight: number | null = null, firstHear: number | null = null;
  const st: RoundStats = {
    seed, players, outcome: 'exception', seconds: 0, firstSight: null, firstHear: null, catches: 0, downs: 0, revives: 0, drags: 0,
    spectators: 0, escapes: 0, exitOpened: false, shotDone: false, shotKind: hasShot(sim.objective.state) ? sim.objective.state.shot.kind : 'none', clips: 0, scares: {},
    jumpScares: 0, hideChecks: 0, points: 0, ms: 0,
  };
  const count = (e: GameEvent) => {
    if (e.e === 'caught') st.catches++;
    else if (e.e === 'downed') st.downs++;
    else if (e.e === 'revived') st.revives++;
    else if (e.e === 'dragged') st.drags++;
    else if (e.e === 'spectator') st.spectators++;
    else if (e.e === 'escaped') st.escapes++;
    else if (e.e === 'scare' && e.kind === 'hide_check') st.hideChecks++;
    else if (e.e === 'scare') {
      st.scares[e.kind] = (st.scares[e.kind] ?? 0) + 1;
      if (e.params && e.params.jump) st.jumpScares++;
    }
  };
  try {
    runRound(sim, bots, {
      onTick: (s, events) => {
        for (const e of events) count(e);
        if (s.phase === 'arrival') return;
        const play = s.time - TUNING.round.arrivalSeconds;
        for (const m of s.monsters) {
          if (firstHear === null && m.ai === 'investigate') firstHear = play;
          if (firstSight === null) {
            const n = m.debug().notice;
            for (const k of Object.keys(n)) if (n[k] >= th) { firstSight = play; break; }
          }
        }
      },
    });
    const r = sim.result;
    st.outcome = r ? r.outcome : 'exception';
    if (!r) st.error = 'round did not end';
    st.shotDone = !!r?.shotDone;
    st.exitOpened = sim.objective.state.exit.open;
    st.clips = r ? Object.values(r.stats).reduce((a, s) => a + s.shots, 0) : 0;
    st.points = r ? Object.values(r.stats).reduce((a, s) => a + s.points, 0) / players : 0;
  } catch (e) {
    st.outcome = 'exception';
    st.error = (e as Error).stack?.split('\n').slice(0, 4).join(' | ');
  }
  st.seconds = Math.round(sim.time * 10) / 10;
  st.firstSight = firstSight; st.firstHear = firstHear;
  st.ms = Math.round(performance.now() - t0);
  return st;
}

export function summarize(rows: RoundStats[]): Record<string, unknown> {
  const n = rows.length;
  const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
  const outcomes: Record<string, number> = {};
  for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  const scares: Record<string, number> = {};
  for (const r of rows) for (const k of Object.keys(r.scares).sort()) scares[k] = (scares[k] ?? 0) + r.scares[k];
  const sight = rows.map((r) => r.firstSight).filter((x): x is number => x !== null);
  const hear = rows.map((r) => r.firstHear).filter((x): x is number => x !== null);
  const byPlayers: Record<string, unknown> = {};
  for (const k of [...new Set(rows.map((r) => r.players))].sort()) {
    const g = rows.filter((r) => r.players === k);
    const o: Record<string, number> = {};
    for (const r of g) o[r.outcome] = (o[r.outcome] ?? 0) + 1;
    byPlayers[`${k}p`] = { n: g.length, outcomes: o, meanSeconds: mean(g.map((r) => r.seconds)), catchesPerRound: mean(g.map((r) => r.catches)), revivesPerRound: mean(g.map((r) => r.revives)) };
  }
  return {
    rounds: n,
    exceptions: rows.filter((r) => r.outcome === 'exception').length,
    outcomes,
    byPlayers,
    meanRoundSeconds: mean(rows.map((r) => r.seconds)),
    firstSightAfterPlayS: { mean: mean(sight), n: sight.length, neverSeen: n - sight.length },
    firstInvestigateAfterPlayS: { mean: mean(hear), n: hear.length, never: n - hear.length },
    catchesPerRound: mean(rows.map((r) => r.catches)),
    dragsPerRound: mean(rows.map((r) => r.drags)),
    hideSpotsOpenedPerRound: mean(rows.map((r) => r.hideChecks)),
    revivesPerRound: mean(rows.map((r) => r.revives)),
    exitOpenedRate: mean(rows.map((r) => (r.exitOpened ? 1 : 0))),
    // rounds that ask for a shot (the finale asks for none)
    shotDoneRate: mean(rows.filter((r) => r.shotKind !== 'none').map((r) => (r.shotDone ? 1 : 0))),
    shotDoneByKind: (() => {
      const o: Record<string, string> = {};
      for (const k of [...new Set(rows.map((r) => r.shotKind))].filter((q) => q !== 'none').sort()) {
        const g = rows.filter((r) => r.shotKind === k);
        o[k] = `${g.filter((r) => r.shotDone).length}/${g.length}`;
      }
      return o;
    })(),
    clipsPerRound: mean(rows.map((r) => r.clips)),
    meanPointsPerPlayer: mean(rows.map((r) => r.points)),
    scaresTotal: scares,
    scaresPerRound: mean(rows.map((r) => Object.values(r.scares).reduce((a, b) => a + b, 0))),
    jumpScaresPerRound: { mean: mean(rows.map((r) => r.jumpScares)), max: Math.max(...rows.map((r) => r.jumpScares)) },
    msPerRound: mean(rows.map((r) => r.ms)),
  };
}
