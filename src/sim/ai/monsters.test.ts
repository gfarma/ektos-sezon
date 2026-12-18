// M5 brains on the fixture level: the Mannequins (statue), the Lady at the Pool (hunter + wet prints), the Guest in 214
// (mimic). Every criterion is a number; the ones that could pass by accident have a planted contrast that must fail.
import { describe, expect, it } from 'vitest';
import { AI, MIMIC, STATUE, TUNING } from '../params';
import type { GameEvent, MonsterKind, PlayerId, Vec3 } from '../types';
import { SimCore, type SimFlags } from '../simcore';
import { fixtureLevel } from '../testing/level';
import { IdleBot, ScriptBot, makeStart, memoryHost, runRound, type Bot } from '../testing/bots';
import { skipArrival } from '../testing/scenarios';
import { StatueBrain } from './statue';
import { MimicBrain } from './mimic';
import { observeRules } from './observe';
import { dist2 } from '../geom';
import { forceShot } from '../testing/shots';

const log = (...a: unknown[]) => console.log('[monsters]', ...a);
const dt = 1 / TUNING.sim.hz;

function sim(monster: MonsterKind, o: { seed?: number; players?: number; flags?: SimFlags; outfits?: string[] } = {}): SimCore {
  return new SimCore({
    start: makeStart({ seed: o.seed ?? 1, players: o.players ?? 1, monster, outfits: o.outfits }),
    host: memoryHost(), level: fixtureLevel(), flags: o.flags,
  });
}

/** Step through the body's dormant start of play (director.json statue.wakeS); nobody moves meanwhile. */
function wake(s: SimCore, m: StatueBrain): void {
  while (s.time - TUNING.round.arrivalSeconds < m.wakeS + dt) s.step(dt);
  s.drainEvents();
}

const CORRIDOR_W: Vec3 = { x: 12, y: 0, z: 6.25 };
const CORRIDOR_E: Vec3 = { x: 22, y: 0, z: 6.25 };

/** One statue body at CORRIDOR_E, one survivor at CORRIDOR_W, 10 m apart in the open corridor. */
function statueScene(bot: Bot, seed = 1): { s: SimCore; m: StatueBrain; run: (sec: number) => { path: number; net: number; caughtAt: number | null; frozenTicks: number; ticks: number } } {
  const s = sim('mannequins', { seed, flags: { monsterCount: 1, monsterSpawn: CORRIDOR_E, monsterYaw: Math.PI / 2, monsterNoBias: true, directorDisabled: true } });
  const m = s.monsters[0] as StatueBrain;
  s.players.get('p1')!.pos = { ...CORRIDOR_W };
  skipArrival(s);
  wake(s, m);
  const run = (sec: number) => {
    const start = { ...m.pos };
    let path = 0, prev = { ...m.pos }, caughtAt = null as number | null, frozenTicks = 0, ticks = 0;
    const t0 = s.time;
    runRound(s, { p1: bot }, {
      maxSeconds: sec,
      onTick: (q, evs) => {
        path += dist2(prev, m.pos); prev = { ...m.pos };
        ticks++; if (m.observed) frozenTicks++;
        if (caughtAt === null && evs.some((e) => e.e === 'caught')) caughtAt = q.time - t0;
      },
    });
    return { path, net: dist2(start, m.pos), caughtAt, frozenTicks, ticks };
  };
  return { s, m, run };
}

describe('statue brain (the Mannequins)', () => {
  it('a body under observation never moves: 0.000 m net AND 0.000 m total path over 20 s, while it has noticed the survivor (a reason to move)', () => {
    const { s, m, run } = statueScene(new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z } }));
    const r = run(20);
    const notice = m.debug().notice.p1 ?? 0;
    log(`observed 20 s: net ${r.net.toFixed(3)} m, path ${r.path.toFixed(3)} m, frozen ${r.frozenTicks}/${r.ticks} ticks, notice ${notice.toFixed(2)}, pose ${m.snapshot().pose}`);
    expect(notice).toBeGreaterThanOrEqual(m.cfg.senses.chaseThreshold); // it wants the survivor
    expect(r.ticks).toBeGreaterThanOrEqual(Math.floor(20 / dt) - 1);
    expect(r.frozenTicks).toBe(r.ticks);
    expect(r.path).toBe(0);
    expect(r.net).toBe(0);
    expect(m.snapshot().pose).toBe('frozen');
    expect(s.players.get('p1')!.life).toBe('alive');
  });

  it('unobserved (the survivor looks away) it comes along the corridor and catches the standing survivor', () => {
    const { m, run } = statueScene(new IdleBot({ yaw: Math.PI / 2 })); // facing -X, the body is at +X
    const r = run(20);
    log(`unobserved: caught after ${r.caughtAt?.toFixed(2)} s, path ${r.path.toFixed(2)} m, frozen ticks ${r.frozenTicks}`);
    expect(r.caughtAt).not.toBeNull();
    expect(r.caughtAt!).toBeLessThan(8);
    expect(r.path).toBeGreaterThan(8);
    expect(r.frozenTicks).toBe(0);
    void m;
  });

  it('a survivor with the camcorder RAISED does not freeze it (DECISIONS #9); planted rule "the camcorder observes" freezes it (the check can fail)', () => {
    const film = () => new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z } });
    const mk = () => { const b = film(); b.camcorder = true; return b; };
    const a = statueScene(mk());
    const real = a.run(15);
    const b = statueScene(mk());
    b.m.rules = observeRules(b.m.rules.rangeM, { camcorderObserves: true }); // PLANTED: the camera looks
    const planted = b.run(15);
    log(`camcorder raised, flashlight off: path ${real.path.toFixed(2)} m, caught ${real.caughtAt?.toFixed(2)} s | planted camera-observes: path ${planted.path.toFixed(3)} m, caught ${planted.caughtAt}`);
    const criterion = (x: { path: number }) => x.path > 1; // it moves while filmed
    expect(criterion(real)).toBe(true);
    expect(real.caughtAt).not.toBeNull();
    expect(criterion(planted)).toBe(false); // the planted rule fails the criterion
  });

  it('wakes one body at a time: dormant for its own wakeS of play (a survivor standing next to it, looking away, is safe), then it catches', () => {
    const s = sim('mannequins', { flags: { monsterCount: 1, monsterSpawn: { x: 17, y: 0, z: 6.25 }, monsterNoBias: true, directorDisabled: true } });
    const m = s.monsters[0] as StatueBrain;
    s.players.get('p1')!.pos = { x: 16, y: 0, z: 6.25 };
    skipArrival(s);
    let caughtAt = null as number | null;
    runRound(s, { p1: new IdleBot({ yaw: Math.PI / 2 }) }, { maxSeconds: STATUE.wakeS[1] + 5, onTick: (q, evs) => { if (caughtAt === null && evs.some((e) => e.e === 'caught')) caughtAt = q.time - TUNING.round.arrivalSeconds; } });
    log(`wake: body ${m.wakeS.toFixed(2)} s (range ${STATUE.wakeS.join('-')}), caught at ${caughtAt?.toFixed(2)} s of play`);
    expect(caughtAt).not.toBeNull();
    expect(caughtAt!).toBeGreaterThanOrEqual(m.wakeS);
    expect(m.wakeS).toBeGreaterThanOrEqual(STATUE.wakeS[0]);
  });

  it('a lit flashlight beam on it freezes it even with the camcorder raised; a wall between the eye and the body does not observe', () => {
    const beam = new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z }, flashlight: true });
    beam.camcorder = true;
    const a = statueScene(beam);
    const r = a.run(10);
    log(`beam + camcorder: path ${r.path.toFixed(3)} m, frozen ${r.frozenTicks}/${r.ticks}`);
    expect(r.path).toBe(0);
    // wall: survivor in the corridor looks south at room 104's wall; the body stands inside room 104 behind it
    const s = sim('mannequins', { flags: { monsterCount: 1, monsterSpawn: { x: 15, y: 0, z: 10.5 }, monsterNoBias: true, directorDisabled: true } });
    const m = s.monsters[0] as StatueBrain;
    s.players.get('p1')!.pos = { x: 15, y: 0, z: 6.0 };
    skipArrival(s);
    wake(s, m);
    let observedTicks = 0, ticks = 0;
    runRound(s, { p1: new IdleBot({ lookAt: { x: 15, y: 1.1, z: 10.5 } }) }, { maxSeconds: 3, onTick: () => { ticks++; if (m.observed) observedTicks++; } });
    log(`wall between: observed ${observedTicks}/${ticks} ticks`);
    expect(ticks).toBeGreaterThan(0);
    expect(observedTicks).toBe(0);
  });

  it('a body that stopped (watched) right beside a LOCKED door goes on once unwatched; planted old door rule: it never moves again', () => {
    // Door 101 (corridor north wall, x 11.25, z 5) is locked; the body stands 0.6 m south of it in the corridor. The
    // survivor east of it watches for 2 s (frozen: movedLast 0), then looks away (east). Real level: pool seed 7137.
    const run = (planted: boolean) => {
      const s = sim('mannequins', { flags: { monsterCount: 1, monsterSpawn: { x: 11.25, y: 0, z: 5.6 }, monsterNoBias: true, directorDisabled: true, noCatch: true } });
      const m = s.monsters[0] as StatueBrain;
      const door = s.doors.find((d) => d.def.label === '101')!;
      door.locked = true;
      s.nav.setDoorState(door.def.id, false, true);
      if (planted) {
        // the wave-1 rule: a door beside the way ahead is returned even when it is locked
        const AIc = AI as unknown as { doorDetectM: number; doorScanExtraM: number; doorPathM: number };
        (m as unknown as { closedDoorAhead: (w: unknown, wp: Vec3) => unknown }).closedDoorAhead = function (this: StatueBrain, w: { doors(): Array<{ open: boolean; def: { pos: Vec3 } }> }, wp: Vec3) {
          const f = { x: wp.x - this.pos.x, z: wp.z - this.pos.z }; const l = Math.hypot(f.x, f.z) || 1;
          const probe = { x: this.pos.x + (f.x / l) * AIc.doorDetectM, y: 0, z: this.pos.z + (f.z / l) * AIc.doorDetectM };
          for (const d of w.doors()) {
            if (d.open || dist2(this.pos, d.def.pos) > AIc.doorDetectM) continue;
            const ax = probe.x - this.pos.x, az = probe.z - this.pos.z, t = Math.max(0, Math.min(1, ((d.def.pos.x - this.pos.x) * ax + (d.def.pos.z - this.pos.z) * az) / (ax * ax + az * az)));
            if (Math.hypot(this.pos.x + ax * t - d.def.pos.x, this.pos.z + az * t - d.def.pos.z) <= AIc.doorPathM && (this as unknown as { movedLast: number }).movedLast === 0) return d;
          }
          return null;
        };
      }
      s.players.get('p1')!.pos = { x: 22, y: 0, z: 6.25 };
      skipArrival(s);
      wake(s, m);
      const bot = new ScriptBot([{ set: { lookAt: { x: 11.25, y: 1.1, z: 5.6 } } }, { wait: 2 }, { set: { lookAt: null, yaw: -Math.PI / 2 } }, { wait: 99 }]);
      let path = 0, prev = { ...m.pos }, watchedPath = 0;
      runRound(s, { p1: bot }, { maxSeconds: 8, onTick: (q) => { const d = dist2(prev, m.pos); if (q.time - TUNING.round.arrivalSeconds - m.wakeS < 2) watchedPath += d; path += d; prev = { ...m.pos }; } });
      return { path, watchedPath };
    };
    const real = run(false), planted = run(true);
    log(`beside a locked door: moved ${real.path.toFixed(2)} m in 8 s (watched part ${real.watchedPath.toFixed(3)} m) | planted old rule: ${planted.path.toFixed(3)} m`);
    const criterion = (r: { path: number }) => r.path > 3;
    expect(criterion(real)).toBe(true);
    expect(criterion(planted)).toBe(false);
  });

  it('every time it starts moving it takes a new pose variant (never the same twice in a row)', () => {
    // a survivor who looks at it for 1.5 s, then away for 0.5 s, six times
    const look = { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z };
    const steps: unknown[] = [];
    for (let i = 0; i < 6; i++) steps.push({ set: { lookAt: look } }, { wait: 1.5 }, { set: { lookAt: null, yaw: Math.PI / 2 } }, { wait: 0.5 });
    const bot = new ScriptBot(steps as never);
    const sc = statueScene(bot);
    const seen: number[] = [];
    let wasMoving = false;
    runRound(sc.s, { p1: bot }, {
      maxSeconds: 12,
      onTick: () => {
        const moving = sc.s.monsterSpeedOf(sc.m.id) > 0;
        if (moving && !wasMoving) seen.push(sc.m.variant);
        wasMoving = moving;
      },
    });
    let repeats = 0;
    for (let i = 1; i < seen.length; i++) if (seen[i] === seen[i - 1]) repeats++;
    log(`variants at each start of movement: ${seen.join(',')}`);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(repeats).toBe(0);
    expect(seen.every((v) => v >= 0 && v < STATUE.variants)).toBe(true);
  });

  it('spawn: 4 bodies at distinct points, none in line of sight of the player spawn, spaced apart', () => {
    const s = sim('mannequins', { players: 4 });
    const ids = s.monsters.map((m) => m.id);
    const pos = s.monsters.map((m) => m.pos);
    let minPair = Infinity;
    for (let i = 0; i < pos.length; i++) for (let j = i + 1; j < pos.length; j++) minPair = Math.min(minPair, dist2(pos[i], pos[j]));
    const eyes = s.layout.spawn.players.map((p) => ({ ...p, y: TUNING.player.eyeStand }));
    const seen = s.monsters.filter((m) => (m as StatueBrain).points().some((q) => eyes.some((e) => s.collision.lineOfSight(e, q))));
    log(`bodies ${ids.join(',')} min pair distance ${minPair.toFixed(2)} m, in sight of spawn: ${seen.length}`);
    expect(ids).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(minPair).toBeGreaterThanOrEqual(STATUE.spawnSpacingM / 2);
    expect(seen.length).toBe(0);
  });

  it('a body that stands unseen with nothing to chase relocates closer, out of sight (mannequins in new places)', () => {
    // survivor hidden from the bodies' senses: in the reception, far away, looking at the reception wall
    const s = sim('mannequins', { seed: 3, flags: { monsterCount: 1, monsterSpawn: { x: 31.25, y: 0, z: 13.75 }, monsterNoBias: true, directorDisabled: true } });
    const m = s.monsters[0] as StatueBrain;
    s.players.get('p1')!.pos = { x: 2, y: 0, z: 2 };
    skipArrival(s);
    wake(s, m);
    const d0 = dist2(m.pos, s.players.get('p1')!.pos);
    let jumps = 0, prev = { ...m.pos }, inSightAtJump = 0;
    runRound(s, { p1: new IdleBot({ yaw: Math.PI / 2 }) }, {
      maxSeconds: 60,
      onTick: (q) => {
        if (dist2(prev, m.pos) > 1.5) {
          jumps++;
          const v = q.debug().players[0];
          void v;
          const eye = { ...q.players.get('p1')!.pos, y: TUNING.player.eyeStand };
          if (m.points().some((p) => q.collision.lineOfSight(eye, p))) inSightAtJump++;
        }
        prev = { ...m.pos };
      },
    });
    const d1 = dist2(m.pos, s.players.get('p1')!.pos);
    log(`reposition: ${jumps} relocations in 60 s, distance ${d0.toFixed(1)} -> ${d1.toFixed(1)} m, in sight at a relocation ${inSightAtJump}, repositions ${(m.debug().detail as { repositions: number }).repositions}`);
    expect(jumps).toBeGreaterThanOrEqual(1);
    expect(inSightAtJump).toBe(0);
    expect(d1).toBeLessThan(d0);
  });

  it('shot mannequin_moved: filming a Mannequin while it moves (camcorder up, flashlight off) completes the shot', () => {
    const bot = new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z } });
    bot.camcorder = true;
    const sc = statueScene(bot);
    forceShot(sc.s, 'mannequin_moved');
    sc.s.drainEvents();
    let doneAt = null as number | null;
    const t0 = sc.s.time;
    runRound(sc.s, { p1: bot }, { maxSeconds: 10, onTick: (q) => { if (doneAt === null && q.objective.state.shot.done) doneAt = q.time - t0; } });
    log(`mannequin_moved done after ${doneAt?.toFixed(2)} s of filming (needs ${sc.s.objective.holdS} s of a moving body in frame)`);
    expect(doneAt).not.toBeNull();
    // contrast: a body that is observed (eyes, no camcorder) never counts as moving
    const sc2 = statueScene(new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z } }));
    forceShot(sc2.s, 'mannequin_moved');
    runRound(sc2.s, { p1: new IdleBot({ lookAt: { x: CORRIDOR_E.x, y: 1.1, z: CORRIDOR_E.z } }) }, { maxSeconds: 6 });
    expect(sc2.s.objective.state.shot.progress).toBe(0);
  });
});

describe('the Lady at the Pool (hunter brain, visibleTo camcorder): wet prints', () => {
  function printsRun(seed: number, seconds: number): { prints: Array<{ pos: Vec3; side: number }>; walked: number } {
    const s = sim('pool_lady', { seed, flags: { directorDisabled: true } });
    s.players.get('p1')!.pos = { x: 2, y: 0, z: 2 };
    skipArrival(s);
    const m = s.monsters[0];
    const prints: Array<{ pos: Vec3; side: number }> = [];
    let walked = 0, prev = { ...m.pos };
    runRound(s, { p1: new IdleBot({ yaw: 0 }) }, {
      maxSeconds: seconds,
      onTick: (_q, evs) => {
        walked += dist2(prev, m.pos); prev = { ...m.pos };
        for (const e of evs) if (e.e === 'scare' && e.kind === 'wet_print') prints.push({ pos: e.pos!, side: Number(e.params?.side) });
      },
    });
    return { prints, walked };
  }
  function spacing(prints: Array<{ pos: Vec3 }>): { median: number; mean: number; n: number } {
    const d: number[] = [];
    for (let i = 1; i < prints.length; i++) d.push(dist2(prints[i - 1].pos, prints[i].pos));
    d.sort((a, b) => a - b);
    return { median: d[Math.floor(d.length / 2)] ?? 0, mean: d.reduce((a, b) => a + b, 0) / Math.max(1, d.length), n: d.length };
  }

  it(`a wet_print every ~${AI.wetPrintSpacingM} m she walks, alternating feet; planted spacing 0.6 m is caught by the same measure`, () => {
    const r = printsRun(5, 60);
    const sp = spacing(r.prints);
    let alternations = 0;
    for (let i = 1; i < r.prints.length; i++) if (r.prints[i].side === -r.prints[i - 1].side) alternations++;
    const perM = r.prints.length / Math.max(1e-6, r.walked);
    log(`prints ${r.prints.length} over ${r.walked.toFixed(1)} m walked (1 per ${(1 / perM).toFixed(3)} m); consecutive print spacing median ${sp.median.toFixed(3)} m, mean ${sp.mean.toFixed(3)} m (n ${sp.n}); feet alternate ${alternations}/${r.prints.length - 1}`);
    const want = AI.wetPrintSpacingM; // the configured spacing, captured before the plant below changes it
    const criterion = (median: number) => Math.abs(median - want) <= 0.2;
    expect(r.prints.length).toBeGreaterThan(20);
    expect(criterion(sp.median)).toBe(true);
    expect(alternations).toBe(r.prints.length - 1);
    expect(r.prints.every((p) => p.pos.y === 0)).toBe(true); // on the floor, never under it
    // planted: half the spacing -> the same criterion fails
    const keep = AI.wetPrintSpacingM;
    (AI as { wetPrintSpacingM: number }).wetPrintSpacingM = 0.6;
    try {
      const pl = spacing(printsRun(5, 30).prints);
      log(`planted spacing 0.6: median ${pl.median.toFixed(3)} m`);
      expect(criterion(pl.median)).toBe(false);
    } finally { (AI as { wetPrintSpacingM: number }).wetPrintSpacingM = keep; }
  });

  it('the Clerk (no wetFootprints) leaves none', () => {
    const s = sim('clerk', { flags: { directorDisabled: true } });
    s.players.get('p1')!.pos = { x: 2, y: 0, z: 2 };
    skipArrival(s);
    const { log: L } = runRound(s, { p1: new IdleBot({ yaw: 0 }) }, { maxSeconds: 30 });
    expect(L.filter((e) => e.ev.e === 'scare' && e.ev.kind === 'wet_print').length).toBe(0);
  });
});

describe('the Guest in 214 (mimic brain)', () => {
  const OUTFITS = ['raincoat', 'bomber', 'denim', 'staff'];

  it('takes the look (outfit + name) of a real survivor at round start; fake pings come "from" that survivor', () => {
    const s = sim('guest214', { seed: 4, players: 3, outfits: OUTFITS, flags: { directorDisabled: true } });
    const m = s.monsters[0] as MimicBrain;
    const snap = s.snapshot().monsters[0];
    const src = s.start.roster.find((r) => r.id === m.disguiseOf)!;
    log(`disguise ${JSON.stringify(snap.disguise)} copied from ${m.disguiseOf} (${src.name}, ${src.outfit})`);
    expect(snap.disguise).toEqual({ outfit: src.outfit, name: src.name });
    // walk the three together around the corridor ring for 3 minutes, collect pings
    const loop = [{ x: 11.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 13.75 }, { x: 11.25, y: 0, z: 13.75 }];
    const route = [] as Array<{ goto: Vec3 }>;
    for (let k = 0; k < 6; k++) for (const p of loop) route.push({ goto: p });
    const bots: Record<PlayerId, Bot> = {};
    for (const id of ['p1', 'p2', 'p3']) { bots[id] = new ScriptBot(route.map((r) => ({ goto: { ...r.goto, x: r.goto.x + (id === 'p2' ? 0.8 : id === 'p3' ? -0.8 : 0) } }))); }
    for (const id of ['p1', 'p2', 'p3']) s.players.get(id)!.pos = { x: 11.25 + (id === 'p2' ? 0.8 : id === 'p3' ? -0.8 : 0), y: 0, z: 6.25 };
    skipArrival(s);
    const { log: L } = runRound(s, bots, { maxSeconds: 180 });
    const pings = L.filter((e) => e.ev.e === 'ping').map((e) => e.ev as Extract<GameEvent, { e: 'ping' }>);
    log(`fake pings recorded by the brain ${m.fakePings.length}; ping events ${pings.length}: ${pings.map((p) => `${p.from}:${p.kind}`).join(' ')}`);
    expect(m.fakePings.length).toBeGreaterThanOrEqual(2);
    for (const fp of m.fakePings) expect(s.start.roster.some((r) => r.id === fp.from)).toBe(true);
    expect(m.fakePings.every((fp) => fp.from === m.disguiseOf)).toBe(true); // the copied survivor stayed alive
    expect(pings.length).toBe(m.fakePings.length); // bots do not ping: every ping is a fake one
  });

  it('walks with a group of survivors ("one person too many"): inside 4-7 m of the group centre most of the time once it joined', () => {
    const s = sim('guest214', { seed: 2, players: 3, outfits: OUTFITS, flags: { directorDisabled: true } });
    const m = s.monsters[0] as MimicBrain;
    const loop = [{ x: 11.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 13.75 }, { x: 11.25, y: 0, z: 13.75 }];
    const offs: Record<string, number> = { p1: 0, p2: 0.8, p3: -0.8 };
    const bots: Record<PlayerId, Bot> = {};
    for (const id of Object.keys(offs)) {
      const steps = [] as Array<{ goto: Vec3 }>;
      for (let k = 0; k < 6; k++) for (const p of loop) steps.push({ goto: { x: p.x + offs[id], y: 0, z: p.z } });
      bots[id] = new ScriptBot(steps);
      s.players.get(id)!.pos = { x: 11.25 + offs[id], y: 0, z: 6.25 };
    }
    skipArrival(s);
    let joinedAt = null as number | null, inBand = 0, after = 0, hunted = false;
    runRound(s, bots, {
      maxSeconds: 150,
      onTick: (q) => {
        const ps = ['p1', 'p2', 'p3'].map((id) => q.players.get(id)!.pos);
        const c = { x: (ps[0].x + ps[1].x + ps[2].x) / 3, y: 0, z: (ps[0].z + ps[1].z + ps[2].z) / 3 };
        const d = dist2(m.pos, c);
        const band = d >= 4 - 0.5 && d <= 7 + 0.5;
        if (joinedAt === null && band) joinedAt = q.time;
        if (joinedAt !== null) { after++; if (band) inBand++; }
        if (m.mode === 'hunt') hunted = true;
      },
    });
    const frac = inBand / Math.max(1, after);
    log(`mimic joined the group after ${joinedAt === null ? 'never' : (joinedAt - 20).toFixed(1)} s of play; inside 4-7 m (+-0.5) ${(frac * 100).toFixed(1)} % of ${after} ticks after; hunted: ${hunted}`);
    expect(joinedAt).not.toBeNull();
    expect(frac).toBeGreaterThanOrEqual(0.6);
    expect(hunted).toBe(false);
  });

  it('turns hunter when a survivor stays alone (and goes for that one); filming its face for faceRevealS also reveals it', () => {
    const s = sim('guest214', { seed: 6, players: 2, outfits: OUTFITS, flags: { directorDisabled: true } });
    const m = s.monsters[0] as MimicBrain;
    s.players.get('p1')!.pos = { x: 2, y: 0, z: 2 };
    s.players.get('p2')!.pos = { x: 31.25, y: 0, z: 17 };
    skipArrival(s);
    let at = null as number | null;
    const t0 = s.time;
    runRound(s, { p1: new IdleBot({ yaw: 0 }), p2: new IdleBot({ yaw: 0 }) }, { maxSeconds: 20, stopWhen: (q) => { if (m.mode === 'hunt' && at === null) at = q.time - t0; return at !== null; } });
    const d = m.debug();
    log(`alone (two survivors ~35 m apart): hunt after ${at?.toFixed(2)} s (aloneHuntAfterS ${MIMIC.aloneHuntAfterS}), trigger ${(d.detail as { trigger: string }).trigger}, target ${m.targetId}`);
    expect(at).not.toBeNull();
    expect((d.detail as { trigger: string }).trigger).toBe('alone');
    // face: a survivor right next to a teammate films the mimic from 5 m
    const s2 = sim('guest214', { seed: 7, players: 2, outfits: OUTFITS, flags: { directorDisabled: true, monsterSpawn: { x: 22, y: 0, z: 6.25 }, monsterNoBias: true } });
    const m2 = s2.monsters[0] as MimicBrain;
    s2.players.get('p1')!.pos = { x: 16.5, y: 0, z: 6.25 };
    s2.players.get('p2')!.pos = { x: 16.5, y: 0, z: 5.6 };
    skipArrival(s2);
    const filmer = new IdleBot({ lookAt: m2.pos });
    filmer.camcorder = true;
    let at2 = null as number | null;
    const t2 = s2.time;
    runRound(s2, { p1: filmer, p2: new IdleBot({ yaw: Math.PI / 2 }) }, {
      maxSeconds: 15,
      onTick: () => { filmer.lookAt = { ...m2.pos, y: 1.6 }; },
      stopWhen: (q) => { if (m2.mode === 'hunt' && at2 === null) at2 = q.time - t2; return at2 !== null; },
    });
    log(`face filmed: revealed after ${at2?.toFixed(2)} s, trigger ${(m2.debug().detail as { trigger: string }).trigger}, ai ${m2.ai}, target ${m2.targetId}`);
    expect(at2).not.toBeNull();
    expect((m2.debug().detail as { trigger: string }).trigger).toBe('face');
    expect(m2.targetId).toBe('p1');
  });
});
