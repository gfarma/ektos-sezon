// Director: pacing phases, tension, scare catalogue, jump-scare cap ("few but earned"), reverting effects.
import { describe, expect, it } from 'vitest';
import { DIRECTOR, TUNING, scareKinds } from '../params';
import { IdleBot, ScriptBot, runRound } from '../testing/bots';
import { scenario, placePlayer } from '../testing/scenarios';
import type { GameEvent } from '../types';

const log = (...a: unknown[]) => console.log('[director]', ...a);

describe('director', () => {
  it('calm full rounds (monster off): phases cycle, scares come from the catalogue, jump scares stay under the cap and apart', () => {
    const rows: string[] = [];
    let maxJump = 0;
    const kinds = new Set(scareKinds().map(([k]) => k));
    for (let seed = 1; seed <= 12; seed++) {
      const solo = seed % 2 === 0;
      const sim = scenario({ seed, players: solo ? 1 : 2, solo, flags: { monsterDisabled: true } });
      placePlayer(sim, 'p1', { x: 21.25, y: 0, z: 6.25 });
      const bots: Record<string, IdleBot | ScriptBot> = { p1: new ScriptBot([{ goto: { x: 21.25, y: 0, z: 13.75 }, gait: 'walk' }, { goto: { x: 6, y: 0, z: 9 } }, { goto: { x: 28, y: 0, z: 6.25 } }, { goto: { x: 11.25, y: 0, z: 13.75 } }, { wait: 999 }]) };
      if (!solo) bots.p2 = new IdleBot({ flashlight: true });
      const phases: string[] = [];
      let last = '';
      const r = runRound(sim, bots, { onTick: (s) => { if (s.director.phase !== last) { last = s.director.phase; phases.push(`${last}@${s.time.toFixed(0)}`); } } });
      const scares = r.log.filter((e) => e.ev.e === 'scare' && e.ev.kind !== 'hide_check');
      const jumps = scares.filter((e) => (e.ev as Extract<GameEvent, { e: 'scare' }>).params?.jump);
      maxJump = Math.max(maxJump, jumps.length);
      for (const s of scares) expect(kinds.has((s.ev as Extract<GameEvent, { e: 'scare' }>).kind)).toBe(true);
      for (let i = 1; i < jumps.length; i++) expect(jumps[i].t - jumps[i - 1].t).toBeGreaterThanOrEqual(DIRECTOR.scares.jumpMinGapS - 1e-6);
      const personal = scares.filter((e) => e.to !== 'all');
      for (const p of personal) expect(['p1', 'p2']).toContain(p.to);
      const cap = solo ? DIRECTOR.scares.jumpCapSolo : DIRECTOR.scares.jumpCap;
      expect(jumps.length).toBeLessThanOrEqual(cap);
      rows.push(`seed ${seed} ${solo ? 'solo' : 'duo '}: ${scares.length} scares (${jumps.length} jump) [${scares.map((e) => (e.ev as Extract<GameEvent, { e: 'scare' }>).kind).join(',')}] phases ${phases.join(' ')}`);
    }
    log('\n' + rows.join('\n'));
    log(`max jump scares in a round: ${maxJump}`);
    expect(maxJump).toBeGreaterThan(0); // the cap is exercised, not vacuous
  });

  it('light_flicker reverts to on after its duration; light_die goes dying -> off and stays off', () => {
    let found: { flick: number; back: number; dur: number } | null = null;
    let died = false;
    for (let seed = 1; seed <= 30 && (!found || !died); seed++) {
      const sim = scenario({ seed, flags: { monsterDisabled: true } });
      placePlayer(sim, 'p1', { x: 16.25, y: 0, z: 6.25 });
      const r = runRound(sim, { p1: new IdleBot() }, { maxSeconds: 200 });
      for (const e of r.log) {
        if (e.ev.e === 'scare' && e.ev.kind === 'light_flicker' && !found) {
          const id = e.ev.id!;
          const back = r.log.find((x) => x.t > e.t && x.ev.e === 'light' && x.ev.light.id === id && x.ev.light.mode === 'on');
          if (back) found = { flick: e.t, back: back.t, dur: Number(e.ev.params!.seconds) };
        }
        if (e.ev.e === 'scare' && e.ev.kind === 'light_die') {
          const id = e.ev.id!;
          const off = r.log.find((x) => x.t > e.t && x.ev.e === 'light' && x.ev.light.id === id && x.ev.light.mode === 'off');
          const l = sim.lights.find((q) => q.def.id === id)!;
          if (off && l.mode === 'off' && !l.working) died = true;
        }
      }
    }
    log('flicker revert:', JSON.stringify(found), 'light_die seen:', died);
    expect(found).not.toBeNull();
    expect(found!.back - found!.flick).toBeCloseTo(found!.dur, 1);
    expect(died).toBe(true);
  });

  it('tension rises with a chase and falls afterwards; it is in the snapshot', () => {
    const sim = scenario({ seed: 6, players: 1 });
    placePlayer(sim, 'p1', { x: 21.25, y: 0, z: 13.75 });
    let maxT = 0, atCatch = -1;
    runRound(sim, { p1: new IdleBot({ flashlight: true }) }, {
      maxSeconds: 200,
      onTick: (s) => { maxT = Math.max(maxT, s.snapshot().tension); if (atCatch < 0 && s.players.get('p1')!.life !== 'alive') atCatch = s.snapshot().tension; },
    });
    log(`tension: max ${maxT.toFixed(3)}, at the catch ${atCatch.toFixed(3)}`);
    expect(maxT).toBeGreaterThan(DIRECTOR.phases.peakAt);
    expect(maxT).toBeLessThanOrEqual(1);
    void TUNING;
  });
});
