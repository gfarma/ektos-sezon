// M3 Hunt mode on the fixture level: the monster player's body (host validation), every ability of every monster kind
// (fires, its events, its cooldown, who is told), grab = range + line of sight, noise to the hunter only, who wins.
import { describe, expect, it } from 'vitest';
import { HUNT, TUNING, abilityConfig, huntAbilities, monsterConfig, noiseRadius } from './params';
import { propagate } from './noise';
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

  it("the Clerk's bell on a floor without the reception bell: a bell rings where the monster stands (phantom), flashlights flicker", () => {
    const level = fixtureLevel();
    level.layout.props = level.layout.props.filter((p) => p.kind !== 'bell');
    level.layout.shotTargets = level.layout.shotTargets.filter((t) => t.kind !== 'bell');
    const s = new SimCore({ start: makeStart({ seed: 4, players: 2, monster: 'clerk', hunter: H }), host: memoryHost(), level, flags: { directorDisabled: true } });
    toPlay(s);
    s.players.get('p1')!.flashlight = true;
    const m = s.hunterBody()!;
    m.pos = { x: 20, y: 0, z: 6.25 };
    const evs = ability(s, 'bell');
    const ring = evs.find((e) => e.ev.e === 'scare' && e.ev.kind === 'bell_ring')?.ev as Extract<GameEvent, { e: 'scare' }> | undefined;
    const fired = abilityEv(evs, 'bell');
    log(`no bell on the floor: ability fired ${!!fired}, bell_ring at ${JSON.stringify(ring?.pos)} params ${JSON.stringify(ring?.params)}, flicker ${s.snapshot().players[0].flashFlicker}`);
    expect(fired).toBeDefined();
    expect(ring).toBeDefined();
    expect(ring!.id).toBeUndefined();
    expect(dist2(ring!.pos!, m.pos)).toBeLessThan(1e-9);
    expect(ring!.pos!.y).toBeGreaterThan(0); // at desk height, never under the floor
    expect(ring!.params?.phantom).toBe(1);
    expect(s.snapshot().players[0].flashFlicker).toBe(true);
  });

  it('lights cut just before the hotel closes stay dark (their restore does not light them in the closing); planted: a restore-able light comes back', () => {
    const run = (planted: boolean) => {
      const s = new SimCore({
        start: makeStart({ seed: 2, players: 2, monster: 'clerk', hunter: H, durationSeconds: TUNING.round.arrivalSeconds + 4 }),
        host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true },
      });
      toPlay(s);
      s.hunterBody()!.pos = { x: 12, y: 0, z: 6.25 };
      const ev = ability(s, 'cut_lights', { x: 11.25, y: 0, z: 6.25 });
      const cut = ev.filter((e) => e.ev.e === 'light' && e.ev.light.mode === 'off').map((e) => (e.ev as Extract<GameEvent, { e: 'light' }>).light.id);
      while (s.phase !== 'closing') s.step(dt);
      if (planted) for (const l of s.lights) if (cut.includes(l.def.id)) l.working = true; // the pre-fix state
      const relit = stepFor(s, (abilityConfig('cut_lights')!.durationS ?? 0) + 1).filter((e) => e.ev.e === 'light' && cut.includes(e.ev.light.id) && e.ev.light.mode !== 'off');
      return { cut: cut.length, relit: relit.length };
    };
    const real = run(false), planted = run(true);
    log(`cut ${real.cut} lights 4 s before closing: relit in the closing ${real.relit} | planted: ${planted.relit}`);
    expect(real.cut).toBeGreaterThan(0);
    expect(real.relit).toBe(0);
    expect(planted.relit).toBeGreaterThan(0);
  });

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
  it('noise events go to the hunter only (those it may hear: see the noiseToHunter block); co-op rounds send none', () => {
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
    let afterEnd = 0, endedByGrab = 0;
    for (let i = 0; i < 20; i++) {
      const n = 2 + (i % 3);
      const kind = (['clerk', 'mannequins', 'pool_lady', 'guest214'] as MonsterKind[])[i % 4];
      const s = huntSim(kind, { players: n, seed: 900 + i, flags: { directorDisabled: false } });
      const bots: Record<PlayerId, Bot> = { [H]: new HunterBot({ lunge: true }) };
      for (let k = 1; k <= n; k++) bots[`p${k}`] = new RandomBot(new Rng(9000 + i * 10 + k));
      const { log: L } = runRound(s, bots);
      const end = L.findIndex((e) => e.ev.e === 'roundEnd');
      afterEnd += L.length - 1 - end;
      if (L.slice(Math.max(0, end - 6), end).some((e) => e.ev.e === 'ability' && e.ev.id === 'grab')) endedByGrab++;
      const r = s.result!;
      rows.push({ outcome: r.outcome, monsterWon: r.monsterWon, downs: Object.keys(r.stats).filter((k) => k !== H).reduce((a, k) => a + r.stats[k].downs, 0), hunterPts: r.stats[H].points });
    }
    const won = rows.filter((r) => r.monsterWon).length;
    const outcomes: Record<string, number> = {};
    for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    log(`hunter bot vs random bots, 20 rounds: monster won ${won}/20, outcomes ${JSON.stringify(outcomes)}, downs/round ${(rows.reduce((a, r) => a + r.downs, 0) / 20).toFixed(2)}; rounds ended by a grab ${endedByGrab}, events after roundEnd ${afterEnd}`);
    for (const r of rows) expect(r.monsterWon).toBe(r.outcome === 'none_escaped');
    expect(afterEnd).toBe(0);
  }, 900_000); // 20 rounds: about 90 s alone, over 180 s on a loaded machine
});

describe('hunt mode: review fixes (r3)', () => {
  it('a grab that downs the last survivor: the ability event comes out BEFORE roundEnd and nothing follows roundEnd (1 survivor, and 2 with one a spectator); planted r2 order: 1 event after roundEnd', () => {
    const run = (players: number, plant: boolean) => {
      const s = huntSim('clerk', { players });
      toPlay(s);
      if (plant) {
        // the r2 code: the ability ran without holding the end, its event after the catch ended the round
        (s as unknown as { applyMonsterAction: (a: Action) => void }).applyMonsterAction = function (this: SimCore, a: Action) {
          (this as unknown as { hunterAbility: (m: unknown, a: Action) => void }).hunterAbility(this.hunterBody(), a);
        };
      }
      if (players === 2) { s.test.spectator('p2'); s.step(dt); s.drainEvents(); }
      s.hunterBody()!.pos = { x: 16.8, y: 0, z: 6.25 };
      place(s, 'p1', { x: 16, y: 0, z: 6.25 });
      const evs = ability(s, 'grab');
      const order = evs.map((e) => (e.ev.e === 'ability' ? `ability:${e.ev.id}` : e.ev.e));
      const end = order.indexOf('roundEnd');
      return { order, after: end < 0 ? -1 : order.length - 1 - end, ended: s.ended };
    };
    const a = run(1, false), b = run(2, false), p = run(1, true);
    log(`last survivor grabbed: 1 survivor [${a.order.join(', ')}] -> after roundEnd ${a.after}; 2 survivors [${b.order.join(', ')}] -> ${b.after} | planted r2: [${p.order.join(', ')}] -> ${p.after}`);
    expect(a.ended && b.ended).toBe(true);
    expect(a.after).toBe(0);
    expect(b.after).toBe(0);
    expect(a.order).toContain('ability:grab');
    expect(a.order.indexOf('ability:grab')).toBeLessThan(a.order.indexOf('roundEnd'));
    expect(p.after).toBe(1); // the check can fail
  });

  it('grab is lag compensated (hunt.json grab.rewindS): a survivor who ran out of range within rewindS is caught, one who left range earlier is not; planted no rewind: not caught', () => {
    const R = TUNING.catch.rangeM, v = TUNING.player.speedRun, rewind = HUNT.abilities.grab.rewindS;
    // p1 runs east along the corridor from 0.8 m in front of the hunter; grab when it is `ahead` metres beyond range
    const run = (ahead: number, plant: boolean) => {
      const s = huntSim('clerk', { players: 2 });
      toPlay(s);
      const m = s.hunterBody()!;
      m.pos = { x: 16, y: 0, z: 6.25 };
      place(s, 'p1', { x: 16.8, y: 0, z: 6.25 });
      place(s, 'p2', { x: 30, y: 0, z: 13.75 });
      const p = s.players.get('p1')!;
      if (plant) p.posHist.length = 0;
      for (let i = 0; i < 10; i++) { s.step(dt); s.drainEvents(); } // a still start: the history fills at 0.8 m
      let x = 16.8, n = 0;
      const track: Array<{ t: number; x: number }> = [];
      while (x - 16 < R + ahead - 1e-9 && n < 200) {
        x = Math.min(x + v * dt, 16 + R + ahead);
        s.applyIntent('p1', intent({ x, y: 0, z: 6.25 }));
        s.step(dt);
        s.drainEvents();
        track.push({ t: s.time, x: p.pos.x });
        n++;
      }
      // the nearest p1 has been to the hunter within rewindS before the grab (what the hunter saw, at worst)
      const seen = Math.min(...track.filter((q) => s.time - q.t <= rewind + 1e-9).map((q) => q.x - 16), p.pos.x - 16);
      const evs = ability(s, 'grab');
      return { now: p.pos.x - 16, seen, caught: evs.some((e) => e.ev.e === 'caught') };
    };
    const inWin = run(0.3, false), outWin = run(1.2, false), planted = run(0.3, true);
    log(`rewind ${rewind} s at run speed ${v} m/s (range ${R} m): grab at ${inWin.now.toFixed(2)} m (nearest within the rewind ${inWin.seen.toFixed(2)} m) caught ${inWin.caught}; at ${outWin.now.toFixed(2)} m (nearest ${outWin.seen.toFixed(2)} m) caught ${outWin.caught} | planted no rewind at ${planted.now.toFixed(2)} m: caught ${planted.caught}`);
    expect(inWin.now).toBeGreaterThan(R);
    expect(inWin.seen).toBeLessThanOrEqual(R);
    expect(inWin.caught).toBe(true);
    expect(outWin.seen).toBeGreaterThan(R);
    expect(outWin.caught).toBe(false);
    expect(planted.caught).toBe(false);
  });

  it('the way of a move is validated, not only its end: one intent through a wall (hunter and survivor) or through a closed door is refused + corrected; a corner cut after a 0.4 s hitch through an open doorway passes; planted end-only check: they cross', () => {
    const run = (plant: boolean) => {
      const s = huntSim('clerk', { players: 2 });
      toPlay(s);
      if (plant) (s as unknown as { moveCrosses: () => boolean }).moveCrosses = () => false;
      const m = s.hunterBody()!;
      // hunter: corridor (z 6.90) -> room 104 (z 8.40) across the corridor's south wall, 1.5 m (within its budget)
      for (let i = 0; i < 12; i++) s.step(dt);
      s.drainEvents();
      m.pos = { x: 16, y: 0, z: 6.9 };
      s.applyIntent(H, intent({ x: 16, y: 0, z: 8.4 }));
      const hEv = s.drainEvents();
      const hunterCrossed = m.pos.z > 7.5;
      // survivor: the same wall
      place(s, 'p1', { x: 16, y: 0, z: 6.9 });
      s.applyIntent('p1', intent({ x: 16, y: 0, z: 6.9 }));
      for (let i = 0; i < 12; i++) s.step(dt);
      s.drainEvents();
      s.applyIntent('p1', intent({ x: 16, y: 0, z: 8.4 }));
      const sEv = s.drainEvents();
      const survivorCrossed = s.players.get('p1')!.pos.z > 7.5;
      // survivor: through door 104 (closed) at x 13.75, z 7.5
      const door = s.doors.find((d) => d.def.label === '104')!;
      expect(door.open).toBe(false);
      place(s, 'p1', { x: 13.75, y: 0, z: 6.9 });
      for (let i = 0; i < 12; i++) s.step(dt);
      s.drainEvents();
      s.applyIntent('p1', intent({ x: 13.75, y: 0, z: 8.1 }));
      const doorCrossed = s.players.get('p1')!.pos.z > 7.5;
      // survivor: a hitch while turning through the open double door (x 27.85-29.65, z 15): the straight line clips the
      // jamb, the walk around it is legal
      const dbl = s.doors.find((d) => d.def.kind === 'double')!;
      expect(dbl.open).toBe(true);
      place(s, 'p2', { x: 30.6, y: 0, z: 14.5 });
      s.applyIntent('p2', intent({ x: 30.6, y: 0, z: 14.5 }));
      for (let i = 0; i < 12; i++) s.step(dt);
      s.drainEvents();
      const a = { x: 30.6, y: 0, z: 14.5 }, b = { x: 28.6, y: 0, z: 15.7 };
      const clipsJamb = !s.collision.lineOfSight({ ...a, y: 0.9 }, { ...b, y: 0.9 });
      s.applyIntent('p2', intent(b));
      const hitchEv = s.drainEvents();
      const hitchOk = dist2(s.players.get('p2')!.pos, b) < 1e-6;
      return {
        hunterCrossed, survivorCrossed, doorCrossed, hitchOk, clipsJamb,
        hCorr: hEv.some((e) => e.ev.e === 'correct' && e.to === H), sCorr: sEv.some((e) => e.ev.e === 'correct' && e.to === 'p1'),
        hitchCorr: hitchEv.some((e) => e.ev.e === 'correct'),
      };
    };
    const real = run(false), planted = run(true);
    log(`through a wall: hunter crossed ${real.hunterCrossed} (corrected ${real.hCorr}), survivor crossed ${real.survivorCrossed} (corrected ${real.sCorr}); through a closed door: crossed ${real.doorCrossed}; hitch corner cut (straight line clips the jamb ${real.clipsJamb}): accepted ${real.hitchOk}, corrected ${real.hitchCorr} | planted end-only: hunter ${planted.hunterCrossed}, survivor ${planted.survivorCrossed}, door ${planted.doorCrossed}`);
    expect(real.hunterCrossed || real.survivorCrossed || real.doorCrossed).toBe(false);
    expect(real.hCorr && real.sCorr).toBe(true);
    expect(real.clipsJamb).toBe(true);
    expect(real.hitchOk).toBe(true);
    expect(real.hitchCorr).toBe(false);
    expect(planted.hunterCrossed && planted.survivorCrossed && planted.doorCrossed).toBe(true);
  });

  it('ability aim points lie on the floor: an aim below the floor (the pool basin) or at the ceiling gives events and prints at y 0', () => {
    const ys: number[] = [];
    for (const [kind, id] of [['clerk', 'cut_lights'], ['pool_lady', 'drip'], ['guest214', 'fake_ping']] as Array<[MonsterKind, string]>) {
      for (const aimY of [-3, 4]) {
        const s = huntSim(kind, { players: 2 });
        toPlay(s);
        s.hunterBody()!.pos = { x: 12, y: 0, z: 6.25 };
        const evs = [...ability(s, id, { x: 11.25, y: aimY, z: 6.25 }), ...stepFor(s, 4)];
        const ab = abilityEv(evs, id);
        expect(ab).toBeDefined();
        ys.push((ab!.ev as Extract<GameEvent, { e: 'ability' }>).pos?.y ?? Number.NaN);
        for (const e of evs) {
          if (e.ev.e === 'scare' && e.ev.kind === 'wet_print' && e.ev.pos) ys.push(e.ev.pos.y);
          if (e.ev.e === 'ping') ys.push(e.ev.pos.y);
        }
      }
    }
    log(`aim y -3 / +4: ${ys.length} positions (ability events, wet prints, pings), y values ${[...new Set(ys)].join(',')}`);
    expect(ys.length).toBeGreaterThanOrEqual(6);
    expect(ys.every((y) => y === 0)).toBe(true);
  });
});

describe('hunt mode: noise to the hunter (DECISIONS 13, hunt.json noiseToHunter)', () => {
  /** p1's noise at pos: was it sent to the hunter? And did the AI monster of a co-op twin of the round (same level, a
   *  body at the same place, its own updateMonsters propagate) hear it? */
  function setup() {
    const s = huntSim('clerk', { players: 2, seed: 13 });
    toPlay(s);
    const body = s.hunterBody()!;
    const B = { ...body.pos };
    const twin = new SimCore({ start: makeStart({ seed: 13, players: 2, monster: 'clerk' }), host: memoryHost(), level: fixtureLevel(), flags: { directorDisabled: true, monsterDisabled: true, monsterSpawn: B } });
    toPlay(twin);
    return { s, twin, B };
  }
  const sentToHunter = (s: SimCore, kind: 'step_walk', pos: Vec3): boolean => {
    s.drainEvents();
    s.noise(kind, pos, 'p1');
    return s.drainEvents().some((e) => e.ev.e === 'noise' && e.to === 'hunter');
  };
  /** Would the AI body hear it where the hunter stands, with the monster player's hearing (DECISIONS 21: the body's
   *  hearing x hunt.json noiseToHunter.hunterHearingMult)? The twin's own propagate, on its level and doors. */
  const aiHears = (twin: SimCore, kind: string, pos: Vec3, mult = HUNT.noiseToHunter.hunterHearingMult): boolean => {
    const m = twin.monsters[0];
    return propagate({ pos, radius: noiseRadius(kind) }, m.pos, monsterConfig(m.kind).senses.hearing * mult, { collision: twin.collision, nav: twin.nav, doors: twin.doors }).heard;
  };

  it('only the noises the AI monster would hear where the hunter body stands (+ everything within alwaysWithinM); planted audibleOnly false: every noise; planted alwaysWithinM 0: the quiet noises next to the body are gone', () => {
    const { s, twin, B } = setup();
    expect(dist2(twin.monsters[0].pos, B)).toBeLessThan(1e-6);
    const kinds = ['step_sneak', 'step_walk', 'step_run', 'door', 'breath'] as const;
    const samples: Array<{ kind: string; pos: Vec3 }> = [];
    const L = s.layout;
    for (const c of L.cells) {
      if (c.zone === 'void') continue;
      for (const [fx, fz] of [[0.25, 0.25], [0.75, 0.7]]) {
        const pos = { x: (c.cx + fx) * 2.5, y: 0, z: (c.cz + fz) * 2.5 };
        if (!s.nav.isWalkable(pos) || dist2(pos, B) > 26) continue;
        samples.push({ kind: kinds[samples.length % kinds.length], pos });
      }
    }
    // a few right next to the body (inside alwaysWithinM): quiet steps the AI cannot hear from there
    for (const a of [0, 1.6, 3.2, 4.8]) samples.push({ kind: 'step_sneak', pos: s.nav.nearestWalkable({ x: B.x + Math.cos(a) * 1.5, y: 0, z: B.z + Math.sin(a) * 1.5 }) });
    const F = HUNT.noiseToHunter;
    let sent = 0, heard = 0, nearOnly = 0, wrong = 0, blocked = 0;
    const rows: Array<{ sent: boolean; heard: boolean; near: boolean }> = [];
    for (const n of samples) {
      const isSent = sentToHunter(s, n.kind as 'step_walk', n.pos);
      const isHeard = aiHears(twin, n.kind, n.pos);
      const near = dist2(n.pos, B) <= F.alwaysWithinM;
      rows.push({ sent: isSent, heard: isHeard, near });
      if (isSent) sent++;
      if (isHeard) heard++;
      if (near && !isHeard) nearOnly++;
      if (isSent !== (isHeard || near)) wrong++;
      // within the noise's radius in a straight line, yet not heard: walls / closed doors in the way
      if (!isSent && dist2(n.pos, B) <= TUNING.noise[n.kind as 'step_walk'] * monsterConfig('clerk').senses.hearing) blocked++;
    }
    // DECISIONS 21: the monster player hears better than the AI body: noises the plain AI hearing misses reach it
    let betterOnly = 0;
    for (const n of samples) if (aiHears(twin, n.kind, n.pos) && !aiHears(twin, n.kind, n.pos, 1)) betterOnly++;
    // planted: every noise to the hunter (the wave-2 behaviour)
    const keep = { ...F };
    let plantedAll = 0, plantedNear = 0, plantedPlain = 0;
    try {
      (F as { audibleOnly: boolean }).audibleOnly = false;
      for (const n of samples) if (sentToHunter(s, n.kind as 'step_walk', n.pos)) plantedAll++;
      (F as { audibleOnly: boolean }).audibleOnly = true;
      (F as { alwaysWithinM: number }).alwaysWithinM = 0;
      rows.forEach((r, i) => { if (r.near && !r.heard && sentToHunter(s, samples[i].kind as 'step_walk', samples[i].pos)) plantedNear++; });
      // planted: the plain AI hearing (hunterHearingMult 1): fewer noises reach the hunter
      (F as { alwaysWithinM: number }).alwaysWithinM = keep.alwaysWithinM;
      (F as { hunterHearingMult: number }).hunterHearingMult = 1;
      for (const n of samples) if (sentToHunter(s, n.kind as 'step_walk', n.pos)) plantedPlain++;
    } finally { Object.assign(F, keep); }
    log(`noise to the hunter: ${samples.length} noises around the body (${kinds.join('/')}, up to 26 m): sent ${sent}, the AI twin heard ${heard}, near-only (within ${F.alwaysWithinM} m, not heard) ${nearOnly}, not sent although within the straight radius (walls/doors) ${blocked}, rule mismatches ${wrong} | planted audibleOnly false: ${plantedAll}/${samples.length} sent | planted alwaysWithinM 0: ${plantedNear}/${nearOnly} near-only sent`);
    expect(samples.length).toBeGreaterThan(60);
    expect(wrong).toBe(0);
    expect(heard).toBeGreaterThan(5);
    expect(sent).toBeLessThan(samples.length); // something was filtered
    expect(blocked).toBeGreaterThan(0);
    expect(nearOnly).toBeGreaterThan(0);
    expect(plantedAll).toBe(samples.length);
    expect(plantedNear).toBe(0);
    log(`hunterHearingMult ${F.hunterHearingMult}: ${betterOnly} noises heard only with it; sent ${sent} vs planted plain hearing ${plantedPlain}`);
    expect(betterOnly).toBeGreaterThan(0);
    expect(plantedPlain).toBeLessThan(sent);
  });

  it('a hidden survivor next to the hunter: holding breath = no noise at all; breathing = breath rings (within alwaysWithinM)', () => {
    const s = huntSim('clerk', { players: 2, seed: 14 });
    toPlay(s);
    const spot = s.hides.find((h) => h.def.kind === 'wardrobe')!;
    const p1 = s.players.get('p1')!;
    p1.pos = { ...spot.def.exit };
    s.applyAction('p1', { a: 'use', id: spot.def.id });
    s.step(dt);
    expect(p1.hiddenIn).toBe(spot.def.id);
    const body = s.hunterBody()!;
    const at = s.nav.nearestWalkable({ x: spot.def.eye.x + (spot.def.exit.x - spot.def.eye.x) * 1.3, y: 0, z: spot.def.eye.z + (spot.def.exit.z - spot.def.eye.z) * 1.3 });
    body.pos = { ...at };
    const near = dist2(at, spot.def.eye);
    s.drainEvents();
    const run = (sec: number, holdBreath: boolean) => {
      const out: OutEvent[] = [];
      for (let i = 0; i < Math.round(sec / dt); i++) {
        s.applyIntent('p1', intent({ ...p1.pos }, { gait: 'idle', holdBreath }));
        s.applyIntent(H, intent({ ...at }, { gait: 'idle' }));
        s.step(dt);
        out.push(...s.drainEvents());
      }
      return out.filter((e) => e.ev.e === 'noise' && (e.ev as { src: string }).src === 'p1');
    };
    const held = run(4, true);
    const breathing = run(7, false);
    log(`hidden p1 ${near.toFixed(2)} m from the hunter body: holding breath 4 s -> ${held.length} noise events; breathing 7 s -> ${breathing.length} (${[...new Set(breathing.map((e) => (e.ev as { kind: string }).kind))].join(',')}), all to the hunter: ${breathing.every((e) => e.to === 'hunter')}`);
    expect(near).toBeLessThanOrEqual(HUNT.noiseToHunter.alwaysWithinM);
    expect(held.length).toBe(0);
    expect(breathing.length).toBeGreaterThanOrEqual(2);
  });
});
