// M3 Hunt mode on the fixture level: the monster player's body (host validation), every ability of every monster kind
// (fires, its events, its cooldown, who is told), grab = range + line of sight, noise to the hunter only, who wins.
import { describe, expect, it } from 'vitest';
import { HUNT, TUNING, abilityConfig, huntAbilities, monsterConfig } from './params';
import type { Action, GameEvent, Intent, MonsterKind, PlayerId, Vec3 } from './types';
import { SimCore, type OutEvent, type SimFlags } from './simcore';
import { fixtureLevel } from './testing/level';
import { FuseBot, HunterBot, IdleBot, RandomBot, makeStart, memoryHost, runRound, type Bot } from './testing/bots';
import { skipArrival } from './testing/scenarios';
import { StatueBrain } from './ai/statue';
import { Rng } from '../core/rng';
import { dist2 } from './geom';

const log = (...a: unknown[]) => console.log('[hunt]', ...a);
const dt = 1 / TUNING.sim.hz;
const H: PlayerId = 'p9';

function huntSim(monster: MonsterKind, o: { players?: number; seed?: number; flags?: SimFlags } = {}): SimCore {
  return new SimCore({
    start: makeStart({ seed: o.seed ?? 1, players: o.players ?? 2, monster, hunter: H }),
    host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true, ...(o.flags ?? {}) },
  });
}
const toPlay = (s: SimCore) => { skipArrival(s); for (let i = 0; i < 2; i++) s.step(dt); s.drainEvents(); };
const stepFor = (s: SimCore, sec: number): OutEvent[] => { const out: OutEvent[] = []; for (let i = 0; i < Math.round(sec / dt); i++) { s.step(dt); out.push(...s.drainEvents()); } return out; };
const ability = (s: SimCore, id: string, aim?: Vec3): OutEvent[] => { s.applyAction(H, { a: 'ability', id, aim } as Action); return s.drainEvents(); };
const abilityEv = (evs: OutEvent[], id: string) => evs.find((e) => e.ev.e === 'ability' && e.ev.id === id);
let seq = 0;
const intent = (pos: Vec3, o: Partial<Intent> = {}): Intent => ({ seq: ++seq, pos, yaw: 0, pitch: 0, stance: 'stand', gait: 'run', flashlight: false, camcorder: false, holdBreath: false, ...o });
const place = (s: SimCore, pid: PlayerId, pos: Vec3) => { s.players.get(pid)!.pos = { ...pos, y: 0 }; };

describe('hunt mode: the monster player drives the body (host validation like a survivor)', () => {
  it('speed = chase x hunt.speedMult (x tolerance): legal steps accepted, a teleport clamped + corrected, a wall rejected + corrected, stale seq ignored, frozen in the arrival', () => {
    const s = huntSim('clerk');
    const m = s.hunterBody()!;
    expect(m.controlledBy).toBe(H);
    expect(s.snapshot().players.map((p) => p.id)).toEqual(['p1', 'p2']);
    // arrival: frozen
    const a0 = { ...m.pos };
    s.applyIntent(H, intent({ x: a0.x - 0.1, y: 0, z: a0.z }));
    const ev0 = s.drainEvents();
    expect(dist2(m.pos, a0)).toBe(0);
    expect(ev0.some((e) => e.ev.e === 'correct' && e.to === H)).toBe(true);
    toPlay(s);
    m.pos = { x: 16, y: 0, z: 6.25 };
    const c = monsterConfig('clerk');
    const vmax = c.speed.chase * c.hunt.speedMult;
    // 3 s of legal running at vmax along the corridor: every step accepted
    let pos = { ...m.pos }, refused = 0;
    for (let i = 0; i < 90; i++) {
      s.step(dt);
      pos = { x: pos.x + (i % 2 ? 1 : -1) * 0 + vmax * dt * (i < 45 ? 1 : -1), y: 0, z: 6.25 };
      s.applyIntent(H, intent(pos));
      if (dist2(m.pos, pos) > 1e-6) refused++;
    }
    s.drainEvents();
    // teleport 10 m: clamped, corrected
    const from = { ...m.pos };
    s.step(dt);
    s.applyIntent(H, intent({ x: from.x + 10, y: 0, z: from.z }));
    const tele = dist2(m.pos, from);
    const evT = s.drainEvents();
    // into the corridor's north wall (within the move budget): rejected
    for (let i = 0; i < 10; i++) s.step(dt);
    s.drainEvents();
    const w0 = { ...m.pos };
    s.applyIntent(H, intent({ x: w0.x, y: 0, z: 5.2 }));
    const wallMoved = dist2(m.pos, w0);
    const evW = s.drainEvents();
    // stale seq
    const st = { ...m.pos };
    s.applyIntent(H, { ...intent({ x: st.x + 0.05, y: 0, z: st.z }), seq: 1 });
    log(`hunter vmax ${vmax.toFixed(2)} m/s: legal steps refused ${refused}/90; 10 m teleport moved ${tele.toFixed(2)} m; wall step moved ${wallMoved.toFixed(3)} m`);
    expect(refused).toBe(0);
    expect(tele).toBeLessThan(vmax * TUNING.net.speedTolerance * 0.5);
    expect(evT.some((e) => e.ev.e === 'correct' && e.to === H)).toBe(true);
    expect(wallMoved).toBe(0);
    expect(evW.some((e) => e.ev.e === 'correct' && e.to === H)).toBe(true);
    expect(m.pos.x).toBe(st.x);
  });

  it('a Mannequin body driven by the player obeys the statue rule: observed = not one centimetre (planted: unobserved it moves)', () => {
    const run = (observe: boolean) => {
      const s = huntSim('mannequins', { players: 1 });
      const m = s.hunterBody()! as StatueBrain;
      toPlay(s);
      m.pos = { x: 22, y: 0, z: 6.25 };
      place(s, 'p1', { x: 12, y: 0, z: 6.25 });
      const bot = observe ? new IdleBot({ lookAt: { x: 22, y: 1.1, z: 6.25 } }) : new IdleBot({ yaw: Math.PI / 2 });
      let pos = { ...m.pos }, path = 0, prev = { ...m.pos }, corrects = 0;
      for (let i = 0; i < 60; i++) {
        const out = bot.think({ sim: s, pid: 'p1', dt, rng: new Rng(1), events: [] });
        if (out.intent) s.applyIntent('p1', out.intent);
        s.step(dt);
        pos = { x: pos.x - 2 * dt, y: 0, z: 6.25 };
        s.applyIntent(H, intent(pos, { gait: 'walk' }));
        corrects += s.drainEvents().filter((e) => e.ev.e === 'correct' && e.to === H).length;
        path += dist2(prev, m.pos); prev = { ...m.pos };
      }
      return { path, corrects, pose: m.snapshot().pose };
    };
    const seen = run(true), free = run(false);
    log(`player Mannequin, observed: path ${seen.path.toFixed(3)} m, corrections ${seen.corrects}, pose ${seen.pose} | unobserved: path ${free.path.toFixed(2)} m`);
    expect(seen.path).toBe(0);
    expect(seen.corrects).toBe(1); // one correction per hold, not one per intent
    expect(seen.pose).toBe('frozen');
    expect(free.path).toBeGreaterThan(3);
  });
});

describe('hunt mode: grab', () => {
  it('catches only within tuning.catch.rangeM with line of sight (out of range: nothing; through a wall: nothing); cooldown after a catch', () => {
    const s = huntSim('clerk', { players: 2 });
    toPlay(s);
    const m = s.hunterBody()!;
    const R = TUNING.catch.rangeM;
    // out of range
    place(s, 'p1', { x: 16, y: 0, z: 6.25 });
    place(s, 'p2', { x: 30, y: 0, z: 13.75 });
    m.pos = { x: 16 + R + 0.2, y: 0, z: 6.25 };
    const e1 = ability(s, 'grab');
    // through the wall between the corridor and room 104 (within range)
    place(s, 'p1', { x: 16, y: 0, z: 7.1 });
    m.pos = { x: 16, y: 0, z: 7.95 };
    const wallD = dist2(m.pos, s.players.get('p1')!.pos);
    const e2 = ability(s, 'grab');
    // in range with line of sight
    m.pos = { x: 16 + R - 0.15, y: 0, z: 6.25 };
    place(s, 'p1', { x: 16, y: 0, z: 6.25 });
    const e3 = ability(s, 'grab');
    // p2 right next to it now, but grab is cooling down
    place(s, 'p2', { x: m.pos.x, y: 0, z: 5.6 });
    const e4 = ability(s, 'grab');
    log(`grab: out of range (${(R + 0.2).toFixed(2)} m) caught ${e1.some((e) => e.ev.e === 'caught')}; through a wall at ${wallD.toFixed(2)} m caught ${e2.some((e) => e.ev.e === 'caught')}; in range with LOS caught ${e3.some((e) => e.ev.e === 'caught')}; on cooldown caught ${e4.some((e) => e.ev.e === 'caught')}`);
    expect(e1.some((e) => e.ev.e === 'caught')).toBe(false);
    expect(abilityEv(e1, 'grab')).toBeUndefined(); // a fruitless grab costs nothing
    expect(wallD).toBeLessThanOrEqual(R);
    expect(e2.some((e) => e.ev.e === 'caught')).toBe(false);
    expect(e3.some((e) => e.ev.e === 'caught' && e.ev.id === 'p1')).toBe(true);
    expect(abilityEv(e3, 'grab')!.ev).toMatchObject({ cooldown: HUNT.abilities.grab.cooldownS });
    expect(e4.some((e) => e.ev.e === 'caught')).toBe(false);
    // no auto-catch: a survivor standing in range for 5 s without a grab is not caught
    const s2 = huntSim('clerk', { players: 2 });
    toPlay(s2);
    s2.hunterBody()!.pos = { x: 16.6, y: 0, z: 6.25 };
    place(s2, 'p1', { x: 16, y: 0, z: 6.25 });
    const ev5 = stepFor(s2, 5);
    expect(ev5.some((e) => e.ev.e === 'caught')).toBe(false);
  });

  it("'use' on a hide spot opens it: the hider is caught (grab cooldown)", () => {
    const s = huntSim('clerk', { players: 2 });
    toPlay(s);
    const h = s.hides[0];
    place(s, 'p1', h.def.exit);
    s.applyAction('p1', { a: 'use', id: h.def.id });
    expect(s.players.get('p1')!.hiddenIn).toBe(h.def.id);
    s.drainEvents();
    s.hunterBody()!.pos = { ...h.def.exit };
    s.applyAction(H, { a: 'use', id: h.def.id });
    const ev = s.drainEvents();
    expect(ev.some((e) => e.ev.e === 'scare' && e.ev.kind === 'hide_check')).toBe(true);
    expect(ev.some((e) => e.ev.e === 'caught' && e.ev.id === 'p1')).toBe(true);
  });
});

describe('hunt mode: every ability of every monster kind fires, makes its events, respects its cooldown, tells the right people', () => {
  interface Case { setup?: (s: SimCore) => void; aim?: Vec3; check: (s: SimCore, evs: OutEvent[]) => string }
  const CASES: Record<string, Case> = {
    grab: {
      setup: (s) => { s.hunterBody()!.pos = { x: 16.8, y: 0, z: 6.25 }; place(s, 'p1', { x: 16, y: 0, z: 6.25 }); },
      check: (_s, evs) => { expect(evs.some((e) => e.ev.e === 'downed')).toBe(true); return 'downed'; },
    },
    cut_lights: {
      setup: (s) => { s.hunterBody()!.pos = { x: 12, y: 0, z: 6.25 }; },
      aim: { x: 11.25, y: 0, z: 6.25 },
      check: (s, evs) => {
        const off = evs.filter((e) => e.ev.e === 'light' && e.ev.light.mode === 'off').map((e) => (e.ev as Extract<GameEvent, { e: 'light' }>).light.id);
        expect(off.length).toBeGreaterThan(0);
        const back = stepFor(s, (abilityConfig('cut_lights')!.durationS ?? 0) + 0.2).filter((e) => e.ev.e === 'light' && off.includes((e.ev as Extract<GameEvent, { e: 'light' }>).light.id));
        expect(back.length).toBe(off.length);
        return `${off.length} lights off, ${back.length} back after ${abilityConfig('cut_lights')!.durationS} s`;
      },
    },
    slam_door: {
      setup: (s) => { const m = s.hunterBody()!; m.pos = { x: 13.75, y: 0, z: 6.0 }; m.yaw = Math.PI; },
      check: (s, evs) => {
        const door = evs.find((e) => e.ev.e === 'door' && e.ev.door.locked);
        expect(door).toBeDefined();
        const id = (door!.ev as Extract<GameEvent, { e: 'door' }>).door.id;
        const noise = evs.filter((e) => e.ev.e === 'noise' && e.ev.kind === 'door_slam');
        expect(noise.length).toBe(1);
        expect(noise[0].to).toBe('hunter');
        const later = stepFor(s, (abilityConfig('slam_door')!.lockS ?? 0) + 0.2).filter((e) => e.ev.e === 'door' && e.ev.door.id === id && !e.ev.door.locked);
        expect(later.length).toBe(1);
        return `${id} slammed + locked, unlocked after ${abilityConfig('slam_door')!.lockS} s`;
      },
    },
    lunge: {
      check: (s) => {
        const d = s.debug().hunt!;
        expect(d.lunging).toBe(true);
        const m = s.hunterBody()!;
        const c = monsterConfig(m.kind);
        // in the lunge the body may cover lunge x mult x tolerance per second
        const p0 = { ...m.pos };
        s.step(dt);
        s.applyIntent(H, intent({ x: p0.x + c.speed.lunge * c.hunt.speedMult * dt, y: 0, z: p0.z }));
        expect(dist2(m.pos, p0)).toBeGreaterThan(c.speed.chase * c.hunt.speedMult * dt * TUNING.net.speedTolerance * 0.99);
        expect(m.snapshot().pose).toBe('lunge');
        return 'pose lunge, faster than chase';
      },
      setup: (s) => { s.hunterBody()!.pos = { x: 16, y: 0, z: 6.25 }; },
    },
    bell: {
      setup: (s) => { s.players.get('p1')!.flashlight = true; s.players.get('p2')!.flashlight = true; },
      check: (s, evs) => {
        const ring = evs.find((e) => e.ev.e === 'scare' && e.ev.kind === 'bell_ring');
        expect(ring?.to).toBe('all');
        const fl = s.snapshot().players.filter((p) => p.flashFlicker).length;
        expect(fl).toBe(2);
        stepFor(s, (abilityConfig('bell')!.flickerS ?? 0) + 0.2);
        expect(s.snapshot().players.filter((p) => p.flashFlicker).length).toBe(0);
        return `bell_ring to all, ${fl} flashlights flicker for ${abilityConfig('bell')!.flickerS} s`;
      },
    },
    swap: {
      check: (s) => {
        const ctl = s.snapshot().monsters.filter((m) => m.controlledBy === H).map((m) => m.id);
        expect(ctl).toEqual(['m2']);
        return `control m1 -> ${ctl[0]}`;
      },
    },
    reposition: {
      setup: (s) => { place(s, 'p1', { x: 2, y: 0, z: 2 }); },
      aim: { x: 21.25, y: 0, z: 13.75 },
      check: (s) => {
        const moved = s.monsters.filter((m) => !m.controlledBy && dist2(m.pos, { x: 21.25, y: 0, z: 13.75 }) <= (abilityConfig('reposition')!.searchRadiusM ?? 0) + 0.01);
        expect(moved.length).toBeGreaterThanOrEqual(1);
        return `${moved.map((m) => m.id).join(',')} relocated near the aim`;
      },
    },
    drip: {
      setup: (s) => { s.hunterBody()!.pos = { x: 16, y: 0, z: 6.25 }; },
      aim: { x: 21.25, y: 0, z: 13.75 },
      check: (s) => {
        const prints = stepFor(s, 5).filter((e) => e.ev.e === 'scare' && e.ev.kind === 'wet_print');
        expect(prints.length).toBeGreaterThanOrEqual(3);
        expect(prints.every((e) => e.to === 'all')).toBe(true);
        return `${prints.length} wet prints`;
      },
    },
    fake_ping: {
      check: (_s, evs) => {
        const p = evs.find((e) => e.ev.e === 'ping');
        expect(p?.to).toBe('all');
        const from = (p!.ev as Extract<GameEvent, { e: 'ping' }>).from;
        expect(['p1', 'p2']).toContain(from);
        return `ping from ${from}`;
      },
    },
  };

  for (const kind of ['clerk', 'mannequins', 'pool_lady', 'guest214'] as MonsterKind[]) {
    it(`${kind}: ${huntAbilities(kind).join(', ')}`, () => {
      const lines: string[] = [];
      for (const id of huntAbilities(kind)) {
        const cfg = abilityConfig(id)!;
        const C = CASES[id];
        expect(C, `test case for ${id}`).toBeDefined();
        const s = huntSim(kind, { players: 2, seed: 3 });
        toPlay(s);
        place(s, 'p1', { x: 2, y: 0, z: 9 });
        place(s, 'p2', { x: 3, y: 0, z: 10 });
        C.setup?.(s);
        s.drainEvents();
        const e1 = ability(s, id, C.aim);
        const a = abilityEv(e1, id);
        expect(a, `${kind} ${id} fired`).toBeDefined();
        expect(a!.to).toBe(cfg.announce === 'all' ? 'all' : 'hunter');
        expect((a!.ev as Extract<GameEvent, { e: 'ability' }>).cooldown).toBe(cfg.cooldownS);
        const what = C.check(s, e1);
        // cooldown: refused right away (unless the check already used up the cooldown)
        const left = s.debug().hunt!.cooldowns[id];
        const e2 = ability(s, id, C.aim);
        if (left > 0) expect(abilityEv(e2, id), `${kind} ${id} refused on cooldown`).toBeUndefined();
        lines.push(`${id} -> ${a!.to}, cd ${cfg.cooldownS} s, ${what}; again at once: ${abilityEv(e2, id) ? 'FIRED' : 'refused'} (${left.toFixed(1)} s left)`);
      }
      // an ability the monster does not have is refused
      const s = huntSim(kind, { players: 2 });
      toPlay(s);
      const foreign = Object.keys(HUNT.abilities).find((id) => !huntAbilities(kind).includes(id))!;
      expect(abilityEv(ability(s, foreign), foreign)).toBeUndefined();
      log(`${kind}: ${lines.join(' | ')} | foreign '${foreign}' refused`);
    });
  }

  it('after its cooldown an ability fires again (cut_lights, clerk)', () => {
    const s = huntSim('clerk', { players: 2 });
    toPlay(s);
    s.hunterBody()!.pos = { x: 12, y: 0, z: 6.25 };
    const aim = { x: 11.25, y: 0, z: 6.25 };
    expect(abilityEv(ability(s, 'cut_lights', aim), 'cut_lights')).toBeDefined();
    stepFor(s, abilityConfig('cut_lights')!.cooldownS - 1);
    expect(abilityEv(ability(s, 'cut_lights', aim), 'cut_lights')).toBeUndefined();
    stepFor(s, 1.2);
    expect(abilityEv(ability(s, 'cut_lights', aim), 'cut_lights')).toBeDefined();
  });
});

describe('hunt mode: rounds', () => {
  it('noise events go to the hunter only (every one of them); co-op rounds send none', () => {
    const s = huntSim('clerk', { players: 3, seed: 8, flags: { directorDisabled: false } });
    const bots: Record<PlayerId, Bot> = { [H]: new HunterBot({ lunge: true }) };
    for (let i = 1; i <= 3; i++) bots[`p${i}`] = new RandomBot(new Rng(800 + i));
    const { log: L } = runRound(s, bots, { maxSeconds: 120 });
    const noise = L.filter((e) => e.ev.e === 'noise');
    const wrong = noise.filter((e) => e.to !== 'hunter');
    const c = new SimCore({ start: makeStart({ seed: 8, players: 3 }), host: memoryHost(), level: fixtureLevel() });
    const cb: Record<PlayerId, Bot> = {};
    for (let i = 1; i <= 3; i++) cb[`p${i}`] = new RandomBot(new Rng(800 + i));
    const { log: CL } = runRound(c, cb, { maxSeconds: 120 });
    log(`hunt: ${noise.length} noise events, ${wrong.length} not to the hunter; co-op: ${CL.filter((e) => e.ev.e === 'noise').length}`);
    expect(noise.length).toBeGreaterThan(10);
    expect(wrong.length).toBe(0);
    expect(CL.filter((e) => e.ev.e === 'noise').length).toBe(0);
  });

  it('monsterWon both ways: a scripted hunter downs both standing survivors (monster wins, win + downs points); a survivor escapes past an idle hunter (survivors win)', () => {
    // (a) hunter vs two idle survivors
    const s = huntSim('clerk', { players: 2, seed: 5 });
    place(s, 'p1', { x: 16, y: 0, z: 6.25 });
    place(s, 'p2', { x: 21, y: 0, z: 13.75 });
    runRound(s, { [H]: new HunterBot({ lunge: true }), p1: new IdleBot({ yaw: 0 }), p2: new IdleBot({ yaw: 0 }) }, { maxSeconds: 400 });
    const r = s.result!;
    const S = TUNING.scoring;
    log(`(a) outcome ${r.outcome}, monsterWon ${r.monsterWon}, ended at ${s.time.toFixed(1)} s, hunter points ${r.stats[H].points}, downs ${r.stats.p1.downs + r.stats.p2.downs}`);
    expect(r.monsterWon).toBe(true);
    expect(r.outcome).toBe('none_escaped');
    const downs = r.stats.p1.downs + r.stats.p2.downs;
    expect(downs).toBeGreaterThanOrEqual(2);
    expect(r.stats[H].points).toBe(Math.round(S.huntMonsterWin + downs * S.huntMonsterDown));
    // (b) a survivor runs the objective and walks out; the hunter stands still in a far corner
    const s2 = huntSim('clerk', { players: 1, seed: 5 });
    const hb = new HunterBot();
    hb.hold = true;
    runRound(s2, { [H]: hb, p1: new FuseBot() }, { maxSeconds: 400 });
    const r2 = s2.result!;
    log(`(b) outcome ${r2.outcome}, monsterWon ${r2.monsterWon}, escaped ${r2.stats.p1.escaped}, hunter points ${r2.stats[H].points}`);
    expect(r2.stats.p1.escaped).toBe(true);
    expect(r2.monsterWon).toBe(false);
    expect(r2.stats[H].points).toBe(0);
  });

  it('a scripted hunter bot vs random survivor bots (20 rounds, 2-4 survivors): no exceptions; downs and outcomes reported', () => {
    const rows: Array<{ outcome: string; monsterWon: boolean; downs: number; hunterPts: number }> = [];
    for (let i = 0; i < 20; i++) {
      const n = 2 + (i % 3);
      const kind = (['clerk', 'mannequins', 'pool_lady', 'guest214'] as MonsterKind[])[i % 4];
      const s = huntSim(kind, { players: n, seed: 900 + i, flags: { directorDisabled: false } });
      const bots: Record<PlayerId, Bot> = { [H]: new HunterBot({ lunge: true }) };
      for (let k = 1; k <= n; k++) bots[`p${k}`] = new RandomBot(new Rng(9000 + i * 10 + k));
      runRound(s, bots);
      const r = s.result!;
      rows.push({ outcome: r.outcome, monsterWon: r.monsterWon, downs: Object.keys(r.stats).filter((k) => k !== H).reduce((a, k) => a + r.stats[k].downs, 0), hunterPts: r.stats[H].points });
    }
    const won = rows.filter((r) => r.monsterWon).length;
    const outcomes: Record<string, number> = {};
    for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    log(`hunter bot vs random bots, 20 rounds: monster won ${won}/20, outcomes ${JSON.stringify(outcomes)}, downs/round ${(rows.reduce((a, r) => a + r.downs, 0) / 20).toFixed(2)}`);
    for (const r of rows) expect(r.monsterWon).toBe(r.outcome === 'none_escaped');
  });
});
