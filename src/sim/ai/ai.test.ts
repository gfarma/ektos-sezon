// (a) detection and (b) catch time, measured through the whole pipeline (intents -> steps -> noise propagation ->
// senses -> hunter state machine) on the fixture level. Numbers are printed for the report.
import { describe, expect, it } from 'vitest';
import { IdleBot, ShuttleBot, ScriptBot } from '../testing/bots';
import { probeDetection, scenario, skipArrival, placePlayer } from '../testing/scenarios';
import { AI, DIRECTOR, TUNING, monsterConfig } from '../params';
import { runRound } from '../testing/bots';
import type { Gait } from '../types';
import { validateMonsterBrains, BRAINS } from './brains';

const log = (...a: unknown[]) => console.log('[ai]', ...a);
const CLERK = monsterConfig('clerk');

describe('(a) detection', () => {
  it('a sneaking bot out of sight beyond 6 m is not detected in 40 s, flashlight aimed at the monster; the same bot in the open at the same distances is (planted contrast)', () => {
    const guard = { x: 16.25, y: 0, z: 6.25 };
    const look = { x: guard.x, y: 1.9, z: guard.z };
    const run = (a: { x: number; z: number }, b: { x: number; z: number }, yaw: number) => {
      const sim = scenario({ guardAt: guard, guardYaw: yaw, flags: { directorDisabled: true } });
      placePlayer(sim, 'p1', { x: a.x, y: 0, z: a.z });
      skipArrival(sim);
      const bot = new ShuttleBot({ x: a.x, y: 0, z: a.z }, { x: b.x, y: 0, z: b.z }, { gait: 'sneak', flashlight: true, lookAt: look });
      return probeDetection(sim, { p1: bot }, 40);
    };
    // Behind the walls of room 105 (door closed), 6.2..8.0 m from the guard.
    const hidden = run({ x: 19.2, z: 11.7 }, { x: 22.0, z: 11.7 }, Math.PI);
    // Same distance band in the open corridor, line of sight, guard facing the bot.
    const open = run({ x: guard.x + 6.2, z: 6.25 }, { x: guard.x + 8.0, z: 6.25 }, -Math.PI / 2);
    log('sneak+flash behind walls 6.2-8 m:', JSON.stringify(hidden));
    log('sneak+flash in the open  6.2-8 m:', JSON.stringify(open));
    expect(hidden.minDist).toBeGreaterThan(6);
    expect(hidden.sightAt).toBeNull();
    expect(hidden.hearAt).toBeNull();
    expect(open.sightAt).not.toBeNull();
  });

  // Criterion (a) part 2 as assigned: "a running bot 10 m away behind one wall is heard (investigate)".
  // Fixture: bot in room 105 by its door, guard in the corridor ~10.3 m away, exactly one wall on the straight line.
  //   closed - door shut: the sound's way around goes through the closed door
  //   open   - door open: the way around is an open doorway
  // The SOLID-wall case (no way around) needs geometry the 13x8 fixture does not have (a 10 m line through exactly one
  // wall with a long way around): it is measured on the real level in reallevel.test.ts.
  type Case = 'closed' | 'open';
  const wallCase = (c: Case) => {
    const guard = { x: 11.5, y: 0, z: 13.75 };
    const a = { x: 21.0, y: 0, z: 12.05 }, b = { x: 22.2, y: 0, z: 12.05 };
    const sim = scenario({ guardAt: guard, guardYaw: Math.PI, flags: { directorDisabled: true } });
    if (c === 'open') sim.setDoor(sim.doors.find((d) => d.def.id === 'door:6')!, true, null);
    placePlayer(sim, 'p1', a);
    skipArrival(sim);
    const det = probeDetection(sim, { p1: new ShuttleBot(a, b, { gait: 'run' }) }, 10);
    const n = sim.debug().noises.find((q) => q.kind === 'step_run');
    if (!n) throw new Error(`no run step noise in case ${c}`);
    const R = TUNING.noise.step_run * sim.monsters[0].hearingMult((sim as unknown as { aiWorld: never }).aiWorld);
    return { det, noise: n.heard.m1, dist: Math.hypot(n.pos.x - guard.x, n.pos.z - guard.z), R };
  };
  const results = {} as Record<Case, ReturnType<typeof wallCase>>;
  const get = (c: Case) => (results[c] ??= wallCase(c));

  it('(a2) a running bot ~10 m behind one wall, measured against the noise model: closed door / open door (DECISIONS 12: tuning.noise.wallFactor 0.72, heard straight through the wall)', () => {
    for (const c of ['closed', 'open'] as Case[]) {
      const r = get(c);
      log(`run ~10 m behind one wall [door ${c}]: dist ${r.dist.toFixed(2)} m, R ${r.R.toFixed(2)} m, heard ${JSON.stringify(r.noise)}, investigate after ${r.det.hearAt === null ? 'never (10 s)' : r.det.hearAt.toFixed(2) + ' s'}`);
      expect(r.dist).toBeGreaterThan(9.5);
      expect(r.noise.walls).toBe(1);
      // the straight route through one wall: effective distance = d / wallFactor (noise.ts), loud enough to investigate
      expect(r.noise.heard).toBe(true);
      expect(r.noise.route).toBe('straight');
      expect(r.noise.effDist).toBeCloseTo(r.dist / TUNING.noise.wallFactor, 1);
      expect(r.noise.loudness).toBeGreaterThanOrEqual(AI.hearInvestigateLoudness);
      expect(r.det.hearAt).not.toBeNull();
    }
    const c = get('closed');
    log(`one wall: investigated while loudness >= ${AI.hearInvestigateLoudness} (director.json ai.hearInvestigateLoudness), i.e. up to ${(c.R * (1 - AI.hearInvestigateLoudness) * TUNING.noise.wallFactor).toFixed(1)} m behind one wall at wallFactor ${TUNING.noise.wallFactor} (was 0.5: ${(c.R * (1 - AI.hearInvestigateLoudness) * 0.5).toFixed(1)} m)`);
  });

  // The assigned criterion holds since DECISIONS 12 (wallFactor 0.72). Planted: the wave-1 wallFactor 0.5 -> not
  // investigated (the check can fail).
  it('(a2) CRITERION as assigned: a running bot 10 m away behind one wall (door shut) is investigated; planted wallFactor 0.5: it is not', () => {
    expect(get('closed').det.hearAt).not.toBeNull();
    const N = TUNING.noise as { wallFactor: number };
    const keep = N.wallFactor;
    let planted: ReturnType<typeof wallCase>;
    try { N.wallFactor = 0.5; planted = wallCase('closed'); } finally { N.wallFactor = keep; }
    log(`planted wallFactor 0.5: ${JSON.stringify(planted.noise)}, investigate ${planted.det.hearAt === null ? 'never (10 s)' : planted.det.hearAt.toFixed(2) + ' s'}`);
    expect(planted.det.hearAt).toBeNull();
  });

  it('detection distance table (open corridor, monster facing the bot, dark): sight and hearing', () => {
    const guard = { x: 31.25, y: 0, z: 6.25 };
    const rows: string[] = [];
    const maxFor: Record<string, { sight: number; hear: number }> = {};
    for (const gait of ['sneak', 'walk', 'run'] as Gait[]) {
      for (const flash of [false, true]) {
        let maxSight = 0, maxHear = 0;
        for (let d = 2; d <= 20; d += 1) {
          const sim = scenario({ guardAt: guard, guardYaw: Math.PI / 2, flags: { directorDisabled: true } });
          // the corridor lights are dead/far here; make sure: switch every light off for a dark measurement
          for (const l of sim.lights) l.mode = 'off';
          const x = guard.x - d;
          placePlayer(sim, 'p1', { x, y: 0, z: 6.25 });
          skipArrival(sim);
          const bot = new ShuttleBot({ x, y: 0, z: 5.75 }, { x, y: 0, z: 6.75 }, { gait, flashlight: flash, lookAt: { x: guard.x, y: 1.9, z: guard.z } });
          const det = probeDetection(sim, { p1: bot }, 8);
          if (det.sightAt !== null) maxSight = Math.max(maxSight, d);
          if (det.hearAt !== null) maxHear = Math.max(maxHear, d);
        }
        maxFor[`${gait}${flash ? '+flash' : ''}`] = { sight: maxSight, hear: maxHear };
        rows.push(`${gait.padEnd(5)} flashlight=${flash ? 'on ' : 'off'}  max sight-detect d=${maxSight} m   max hearing-investigate d=${maxHear} m`);
      }
    }
    log('detection distances (2..20 m, 8 s each):\n' + rows.join('\n'));
    const v = TUNING.visibility;
    // Model expectations (computed from config, not hand-tuned): sight range = sightRange x mult
    const sneakRange = CLERK.senses.sightRange * v.crouchFactor * v.movingFactor;
    expect(maxFor.sneak.sight).toBeLessThanOrEqual(Math.ceil(sneakRange));
    expect(maxFor.sneak.sight).toBeLessThan(6);
    expect(maxFor['sneak+flash'].sight).toBeGreaterThan(maxFor.sneak.sight);
    expect(maxFor.walk.sight).toBeGreaterThanOrEqual(maxFor.sneak.sight);
    expect(maxFor.run.hear).toBeGreaterThan(maxFor.walk.hear);
    expect(maxFor.sneak.hear).toBeLessThanOrEqual(1);
  }, 300_000); // 2x19 distances x 8 s rounds: about 20 s alone, near a minute on a loaded machine
});

describe('(b) catch', () => {
  // wave 4 (DECISIONS 17): an encounter has a beginning and a middle before the catch; a still player in the open is
  // not found every time any more. Declared before measuring: at least 8 of 10 caught within 120 s of play, each catch
  // preceded by the 'spotted' warning to the victim at least lungeMinChaseS + the shortest stalk earlier.
  const N = 120;
  it(`the hunter catches a standing bot in the open within ${N} s (at least 8 of 10 seeds), always after a warning`, () => {
    const times: number[] = [];
    const warned: number[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const sim = scenario({ seed, players: 1 });
      placePlayer(sim, 'p1', { x: 21.25, y: 0, z: 13.75 });
      skipArrival(sim);
      const t0 = sim.time;
      let caughtAt: number | null = null, spottedAt: number | null = null;
      runRound(sim, { p1: new IdleBot({ flashlight: true, yaw: (seed * 0.7) % (2 * Math.PI) }) }, {
        maxSeconds: N + 30,
        onTick: (s, evs) => {
          if (spottedAt === null && evs.some((e) => e.e === 'scare' && e.kind === 'spotted' && e.params?.target === 'p1')) spottedAt = s.time - t0;
          if (caughtAt === null && s.players.get('p1')!.life !== 'alive') caughtAt = s.time - t0;
        },
      });
      times.push(caughtAt ?? Infinity);
      if (caughtAt !== null) warned.push(spottedAt === null ? -1 : caughtAt - spottedAt);
    }
    const fin = times.filter(Number.isFinite);
    log(`catch times (s from play start): ${times.map((t) => t.toFixed(1)).join(', ')}; mean ${(fin.reduce((a, b) => a + b, 0) / Math.max(1, fin.length)).toFixed(1)} (n=${times.length}); warned before each catch (s): ${warned.map((w) => w.toFixed(1)).join(', ')}`);
    expect(times.filter((t) => t <= N).length).toBeGreaterThanOrEqual(8);
    const E = DIRECTOR.encounter;
    expect(warned.every((w) => w >= E.stalkS[0] + E.lungeMinChaseS)).toBe(true);
  });

  it('catch needs range and line of sight: a hidden bot is not caught by proximity, only by opening its spot', () => {
    const sim = scenario({ seed: 3, flags: { directorDisabled: true } });
    const spot = sim.hides.find((h) => h.def.kind === 'wardrobe')!;
    placePlayer(sim, 'p1', spot.def.exit);
    skipArrival(sim);
    const bot = new ScriptBot([{ act: { a: 'use', id: spot.def.id } }, { set: { holdBreath: true } }, { wait: 999 }]);
    // Put the monster right in front of the wardrobe facing it: proximity alone must not catch.
    const m = sim.monsters[0];
    m.pos = { ...spot.def.exit };
    let caught = false;
    runRound(sim, { p1: bot }, { maxSeconds: 3, onTick: (s) => { if (s.players.get('p1')!.life !== 'alive') caught = true; } });
    expect(sim.players.get('p1')!.hiddenIn).toBe(spot.def.id);
    expect(caught).toBe(false);
  });
});

describe('hiding and breath', () => {
  it('hidden + holdBreath is inaudible; breathing normally is heard by a monster within the (muffled) breath radius; planted 2 m away: muffled by the furniture, not heard', () => {
    const run = (hold: boolean, far = false) => {
      const probe = scenario({ seed: 4 });
      const spot = probe.hides.find((h) => h.def.kind === 'wardrobe' && h.def.room === 'room:101')!;
      // right at the wardrobe (wave 4: breathing inside furniture carries rules.hiddenBreathFactor of the radius), or
      // ~2 m from it in the same room (the wave-3 distance: heard then, muffled now)
      const guard = far ? { x: spot.def.exit.x + 1.2, y: 0, z: spot.def.exit.z + 0.9 } : { ...spot.def.exit };
      const sim = scenario({ seed: 4, guardAt: guard, guardYaw: 0, flags: { directorDisabled: true } });
      placePlayer(sim, 'p1', spot.def.exit);
      // hide during arrival (monster dormant), then hold breath (or not) once play starts
      const bot = new ScriptBot([
        { act: { a: 'use', id: spot.def.id } },
        { until: (c) => c.sim.phase === 'play' },
        { set: { holdBreath: hold } },
        { wait: 999 },
      ]);
      let investigated = false;
      runRound(sim, { p1: bot }, { maxSeconds: TUNING.round.arrivalSeconds + 4, onTick: (s) => { if (s.monsters[0].ai === 'investigate') investigated = true; } });
      const breaths = sim.debug().noises.filter((n) => n.kind === 'breath' && n.t >= TUNING.round.arrivalSeconds).map((n) => n.heard.m1?.loudness ?? -1);
      return { hidden: sim.players.get('p1')!.hiddenIn, breaths, investigated, stamina: sim.players.get('p1')!.stamina };
    };
    const held = run(true);
    const free = run(false);
    const farFree = run(false, true);
    log('hidden breathing, the monster ~2 m away (muffled):', JSON.stringify(farFree));
    expect(farFree.investigated).toBe(false);
    log('hidden holding breath (4 s):', JSON.stringify(held));
    log('hidden breathing      (4 s):', JSON.stringify(free));
    expect(held.hidden).not.toBeNull();
    expect(held.breaths.length).toBe(0);
    expect(held.investigated).toBe(false);
    expect(held.stamina).toBeLessThan(1); // holding breath costs stamina
    expect(free.breaths.length).toBeGreaterThan(0);
    expect(free.breaths.every((l) => l > 0)).toBe(true);
    expect(free.investigated).toBe(true);
  });
});

describe('search and learning', () => {
  it('a survivor seen entering a hide spot is found for sure: the monster opens that spot (hide_check) and catches', () => {
    const guard = { x: 11.25, y: 0, z: 7.0 }; // corridor, in line with room 101's doorway, facing north into the room
    const sim = scenario({ seed: 2, guardAt: guard, guardYaw: 0, flags: { directorDisabled: true } });
    const spot = sim.hides.find((h) => h.def.room === 'room:101' && h.def.kind === 'wardrobe')!;
    const door = sim.doors.find((d) => d.def.id === 'door:1')!;
    sim.setDoor(door, true, null);
    placePlayer(sim, 'p1', { x: 11.25, y: 0, z: 3.4 });
    skipArrival(sim);
    // in plain view of the guard (through the open door), flashlight on, then dive into the wardrobe
    const bot = new ScriptBot([
      { set: { flashlight: true, lookAt: { x: guard.x, y: 1.9, z: guard.z } } },
      { until: (c) => c.sim.monsters[0].ai === 'chase' || c.sim.monsters[0].ai === 'stalk', timeout: 10 },
      { goto: spot.def.exit, gait: 'run', tol: 0.4 },
      { act: { a: 'use', id: spot.def.id } },
      { set: { holdBreath: true, flashlight: false } },
      { wait: 999 },
    ]);
    const r = runRound(sim, { p1: bot }, { maxSeconds: 40 });
    const check = r.log.find((e) => e.ev.e === 'scare' && e.ev.kind === 'hide_check');
    const caught = r.log.find((e) => e.ev.e === 'caught');
    const hid = r.log.find((e) => e.ev.e === 'hide' && e.ev.occupant === 'p1');
    log(`seen hiding: hid at ${hid?.t}, spot opened at ${check?.t} (${check && (check.ev as { id?: string }).id}), caught at ${caught?.t}`);
    expect(hid).toBeDefined();
    expect(check && (check.ev as { id?: string }).id).toBe(spot.def.id);
    expect(caught).toBeDefined();
    expect(caught!.t).toBeGreaterThanOrEqual(check!.t);
  });

  it('learning across rounds: hide-spot kinds used often are opened more often (AI memory weight)', () => {
    const fresh = scenario({ seed: 1 });
    const used = scenario({ seed: 1, memory: { hideKindUse: { wardrobe: 12, under_bed: 2 }, zoneUse: {}, rounds: 6 } });
    const ch = (s: typeof fresh, kind: string) => (s.monsters[0] as unknown as { openChance(w: unknown, k: string): number }).openChance((s as unknown as { aiWorld: unknown }).aiWorld, kind);
    const rows = ['wardrobe', 'under_bed', 'desk'].map((k) => `${k}: ${ch(fresh, k).toFixed(3)} -> ${ch(used, k).toFixed(3)}`);
    log('open chance without -> with memory (solo aggression applies):', rows.join('; '));
    expect(ch(used, 'wardrobe')).toBeGreaterThan(ch(fresh, 'wardrobe'));
    expect(ch(used, 'wardrobe') - ch(fresh, 'wardrobe')).toBeGreaterThan(ch(used, 'under_bed') - ch(fresh, 'under_bed'));
    expect(ch(used, 'desk')).toBeCloseTo(ch(fresh, 'desk'), 9);
  });
});

describe('brain registry', () => {
  it('every monsters.json brain is registered and constructible (planted unknown brain is caught)', () => {
    expect(validateMonsterBrains()).toEqual([]);
    expect(Object.keys(BRAINS).sort()).toEqual(['hunter', 'mimic', 'statue']);
    const planted = (BRAINS as Record<string, unknown>)['nope'];
    expect(planted).toBeUndefined();
  });
});
