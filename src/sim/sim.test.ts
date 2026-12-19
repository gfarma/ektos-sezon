// Round rules through the real Sim pipeline on the fixture level (intents/actions in, events out).
import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import { CAMCORDER, TUNING, DIRECTOR, RULES } from './params';
import { camView } from './camview';
import type { GameEvent, Intent, Vec3 } from './types';
import { SimCore } from './simcore';
import { ClipRecorder, topClips } from './clips';
import { fixtureLevel } from './testing/level';
import { FuseBot, IdleBot, RandomBot, ScriptBot, BotBase, makeStart, memoryHost, runRound, type Bot, type BotCtx } from './testing/bots';
import { scenario, skipArrival, placePlayer } from './testing/scenarios';
import { filmPoint, findShotTargets, objectiveText } from './objective';
import type { Action } from './types';

const log = (...a: unknown[]) => console.log('[sim]', ...a);
const dt = 1 / TUNING.sim.hz;
const evs = (sim: SimCore) => sim.drainEvents().map((e) => e.ev);
const stepN = (sim: SimCore, n: number) => { const out: GameEvent[] = []; for (let i = 0; i < n; i++) { sim.step(dt); out.push(...evs(sim)); } return out; };
const toPlay = (sim: SimCore) => { skipArrival(sim); return stepN(sim, 2); };

function intent(seq: number, pos: Vec3, o: Partial<Intent> = {}): Intent {
  return { seq, pos, yaw: 0, pitch: 0, stance: 'stand', gait: 'walk', flashlight: false, camcorder: false, holdBreath: false, ...o };
}

describe('intent validation', () => {
  it('speed clamp: legal speed accepted, teleport clamped + corrected, wall rejected + corrected, frozen when hidden/downed, stale seq ignored', () => {
    const sim = scenario({ players: 2, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    const p = sim.players.get('p1')!;
    placePlayer(sim, 'p1', { x: 15, y: 0, z: 6.25 });
    // 30 ticks of running at exactly 1.2 x speedRun (inside speedTolerance) along the corridor
    let seq = 1, x = 15, corrections = 0;
    for (let i = 0; i < 30; i++) {
      x += TUNING.player.speedRun * 1.2 * dt;
      sim.applyIntent('p1', intent(seq++, { x, y: 0, z: 6.25 }, { gait: 'run' }));
      sim.step(dt);
      corrections += evs(sim).filter((e) => e.e === 'correct').length;
    }
    const legalErr = Math.abs(p.pos.x - x);
    // 2 x speedRun: the host position falls behind and corrections are sent
    let c2 = 0;
    for (let i = 0; i < 90; i++) {
      x += TUNING.player.speedRun * 2 * dt;
      sim.applyIntent('p1', intent(seq++, { x, y: 0, z: 6.25 }, { gait: 'run' }));
      sim.step(dt);
      c2 += evs(sim).filter((e) => e.e === 'correct').length;
    }
    // teleport 6 m
    const before = { ...p.pos };
    sim.applyIntent('p1', intent(seq++, { x: before.x + 6, y: 0, z: 6.25 }));
    const tp = evs(sim).filter((e) => e.e === 'correct');
    const teleMoved = Math.hypot(p.pos.x - before.x, p.pos.z - before.z);
    // inside the wall (corridor north wall at z = 5.0)
    sim.step(0.5); evs(sim);
    const b2 = { ...p.pos };
    sim.applyIntent('p1', intent(seq, { x: b2.x, y: 0, z: 5.05 }));
    const wall = evs(sim).filter((e) => e.e === 'correct');
    // stale seq
    const b3 = { ...p.pos };
    sim.applyIntent('p1', intent(1, { x: b3.x + 0.1, y: 0, z: b3.z }));
    log(`legal 1.2x run: |host-client| = ${legalErr.toFixed(3)} m, corrections ${corrections}; 2x run: corrections ${c2}; teleport 6 m: moved ${teleMoved.toFixed(2)} m, correct events ${tp.length}; into wall: ${wall.length} correct, pos z ${p.pos.z.toFixed(2)}`);
    expect(legalErr).toBeLessThan(0.01);
    expect(corrections).toBe(0);
    expect(c2).toBeGreaterThan(0);
    expect(teleMoved).toBeLessThan(TUNING.player.speedRun * TUNING.net.speedTolerance * DIRECTOR.ai.repathS + 0.01);
    expect(tp.length).toBe(1);
    expect(wall.length).toBe(1);
    expect(p.pos).toEqual(b2);
    expect(p.pos).toEqual(b3);
    // frozen while hidden
    const spot = sim.hides.find((h) => h.def.kind === 'linen_cart')!;
    placePlayer(sim, 'p2', spot.def.exit);
    sim.applyAction('p2', { a: 'use', id: spot.def.id });
    const q = sim.players.get('p2')!;
    const hiddenPos = { ...q.pos };
    sim.applyIntent('p2', intent(1, { x: hiddenPos.x + 0.2, y: 0, z: hiddenPos.z }, { yaw: 1.0 }));
    expect(q.hiddenIn).toBe(spot.def.id);
    expect(q.pos).toEqual(hiddenPos);
    expect(q.yaw).toBe(1.0);
  });
});

describe('batteries and stamina', () => {
  it('flashlight/camcorder drain, flicker flag, battery pickup; run drain, regen delay, exhaustion', () => {
    const sim = scenario({ flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    const p = sim.players.get('p1')!;
    let seq = 1;
    const E = TUNING.equipment;
    sim.applyIntent('p1', intent(seq++, p.pos, { flashlight: true, camcorder: true, gait: 'idle' }));
    stepN(sim, Math.round(60 / dt));
    const flash60 = p.flashBattery, cam60 = p.camBattery;
    expect(flash60).toBeCloseTo(1 - 60 / E.flashBatterySeconds, 2);
    expect(cam60).toBeCloseTo(1 - 60 / E.camBatterySeconds, 2);
    // to just past the camcorder's life, then just past the flashlight's flicker threshold (tuning: 240 s, DECISIONS 20)
    stepN(sim, Math.round((E.camBatterySeconds + 5 - 60) / dt));
    expect(p.camcorder).toBe(false);
    sim.drainEvents();
    const toFlicker = E.flashBatterySeconds * (1 - E.flashFlickerBelow) + 2 - (E.camBatterySeconds + 5);
    const lows: Array<{ to: string; level: unknown }> = [];
    for (let i = 0; i < Math.round(toFlicker / dt); i++) { sim.step(dt); for (const e of sim.drainEvents()) if (e.ev.e === 'scare' && e.ev.kind === 'battery_low') lows.push({ to: e.to, level: e.ev.params?.level }); }
    const snapFlicker = sim.snapshot().players[0].flashFlicker;
    expect(p.flashBattery).toBeLessThan(E.flashFlickerBelow);
    expect(snapFlicker).toBe(true);
    // DECISIONS 20: exactly one 'battery_low' warning, to that player only, at the flicker threshold
    expect(lows.length).toBe(1);
    expect(lows[0].to).toBe('p1');
    stepN(sim, Math.round((E.flashBatterySeconds * E.flashFlickerBelow + 2) / dt));
    expect(p.flashBattery).toBe(0);
    expect(p.flashlight).toBe(false);
    // battery pickup
    const bat = sim.items.find((i) => i.kind === 'battery')!;
    placePlayer(sim, 'p1', bat.pos);
    sim.applyAction('p1', { a: 'use', id: bat.def.id });
    expect(p.flashBattery).toBeCloseTo(E.batteryPickup, 5);
    expect(bat.used).toBe(true);
    // stamina: run along the corridor 3 s
    placePlayer(sim, 'p1', { x: 11, y: 0, z: 6.25 });
    let x = 11;
    for (let i = 0; i < 90; i++) { x += TUNING.player.speedRun * dt; sim.applyIntent('p1', intent(seq++, { x, y: 0, z: 6.25 }, { gait: 'run' })); sim.step(dt); }
    const afterRun = p.stamina;
    expect(afterRun).toBeCloseTo(1 - TUNING.player.staminaRunDrain * 3, 1);
    const idle = (s: number) => { for (let i = 0; i < Math.round(s / dt); i++) { sim.applyIntent('p1', intent(seq++, { x, y: 0, z: 6.25 }, { gait: 'idle' })); sim.step(dt); } };
    idle(1.0);
    const afterDelay = p.stamina;
    idle(2.0);
    const afterRegen = p.stamina;
    log(`stamina: after 3 s run ${afterRun.toFixed(3)}, +1.0 s idle ${afterDelay.toFixed(3)} (regen delay ${TUNING.player.staminaRegenDelayS}), +2 s ${afterRegen.toFixed(3)}`);
    expect(Math.abs(afterDelay - afterRun)).toBeLessThan(TUNING.player.staminaRunDrain * 0.15); // measured speed settles within a few ticks
    expect(afterRegen).toBeGreaterThan(afterRun + TUNING.player.staminaRegen * 1.5);
  });
});

describe('noise from actions', () => {
  it('steps by measured gait (anti-cheat), doors, locked-door rattle, revive hits at the target, help ping from downed only', () => {
    const sim = scenario({ players: 2, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    let seq = 1;
    placePlayer(sim, 'p1', { x: 15, y: 0, z: 6.25 });
    // claims 'sneak' + crouch but moves at walk speed -> heard as step_walk
    let x = 15;
    for (let i = 0; i < 60; i++) { x += TUNING.player.speedWalk * dt; sim.applyIntent('p1', intent(seq++, { x, y: 0, z: 6.25 }, { gait: 'sneak', stance: 'crouch' })); sim.step(dt); }
    const steps = sim.debug().noises.filter((n) => n.src === 'p1' && n.kind.startsWith('step'));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((n) => n.kind === 'step_walk' && n.radius === TUNING.noise.step_walk)).toBe(true);
    // door: open (noise), locked door rattle (noise + door event by p1, state unchanged)
    const d1 = sim.doors.find((d) => d.def.id === 'door:1')!;
    placePlayer(sim, 'p1', { x: d1.def.pos.x, y: 0, z: d1.def.pos.z + 1 });
    sim.applyAction('p1', { a: 'use', id: d1.def.id });
    const e1 = evs(sim);
    expect(d1.open).toBe(true);
    expect(e1.some((e) => e.e === 'door' && e.door.id === 'door:1' && e.door.open)).toBe(true);
    d1.locked = true; d1.open = false; sim.collision.setDoorOpen(d1.def.id, false);
    sim.applyAction('p1', { a: 'use', id: d1.def.id });
    const e2 = evs(sim);
    expect(d1.open).toBe(false);
    expect(e2.some((e) => e.e === 'door' && e.door.locked && e.door.by === 'p1')).toBe(true);
    sim.step(dt);
    const doorNoises = sim.debug().noises.filter((n) => n.kind === 'door');
    expect(doorNoises.length).toBe(2);
    expect(doorNoises[0].radius).toBe(TUNING.noise.door);
    // ping from alive: no noise; help from downed: faint noise
    sim.applyAction('p2', { a: 'ping', kind: 'help', pos: { x: 1, y: 0, z: 1 } });
    sim.step(dt);
    expect(sim.debug().noises.some((n) => n.kind === 'help_ping')).toBe(false);
    sim.catchPlayer('p2', 'm1');
    stepN(sim, Math.ceil(0.7 / dt)); // ping cooldown
    sim.applyAction('p2', { a: 'ping', kind: 'help', pos: { x: 1, y: 0, z: 1 } });
    sim.step(dt);
    const help = sim.debug().noises.filter((n) => n.kind === 'help_ping');
    expect(help.length).toBe(1);
    expect(help[0].radius).toBe(TUNING.noise.help_ping);
    // revive hit noise is AT THE TARGET
    const p2 = sim.players.get('p2')!;
    placePlayer(sim, 'p1', { x: p2.pos.x + 1.0, y: 0, z: p2.pos.z });
    sim.applyAction('p1', { a: 'hit', target: 'p2' });
    sim.step(dt);
    const hit = sim.debug().noises.filter((n) => n.kind === 'revive_hit');
    expect(hit.length).toBe(1);
    expect(hit[0].pos.x).toBeCloseTo(p2.pos.x, 5);
    expect(hit[0].radius).toBe(TUNING.noise.revive_hit);
  });
});

describe('(c) down and revive', () => {
  const R = TUNING.revive;
  const hitEvery = Math.ceil(R.hitCooldownS / dt) + 1;
  function setup() {
    const sim = scenario({ players: 2, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    placePlayer(sim, 'p1', { x: 6, y: 0, z: 9 });
    placePlayer(sim, 'p2', { x: 7, y: 0, z: 9 });
    return sim;
  }
  function revive(sim: SimCore, hits: number): GameEvent[] {
    const out: GameEvent[] = [];
    for (let h = 0; h < hits; h++) { sim.applyAction('p2', { a: 'hit', target: 'p1' }); out.push(...evs(sim)); out.push(...stepN(sim, hitEvery)); }
    return out;
  }

  it('down -> 3 hits -> alive; second down needs 6; third 10; hits faster than the cooldown do not count; grace blocks a re-catch', () => {
    const sim = setup();
    const p1 = sim.players.get('p1')!;
    expect(sim.catchPlayer('p1', 'm1')).toBe(true);
    const d1 = evs(sim).find((e) => e.e === 'downed') as Extract<GameEvent, { e: 'downed' }>;
    expect(d1.needed).toBe(R.hitsPerDown[0]);
    // two hits in the same tick: only one counts
    sim.applyAction('p2', { a: 'hit', target: 'p1' });
    sim.applyAction('p2', { a: 'hit', target: 'p1' });
    expect(p1.reviveProgress).toBeCloseTo(1 / 3, 5);
    stepN(sim, hitEvery);
    const ev = revive(sim, 2);
    expect(p1.life).toBe('alive');
    expect(ev.filter((e) => e.e === 'reviveHit').length).toBe(2);
    expect(ev.some((e) => e.e === 'revived' && e.id === 'p1' && e.by === 'p2')).toBe(true);
    expect(sim.players.get('p2')!.stats.revives).toBe(1);
    // grace after revive
    expect(p1.graceT).toBeGreaterThan(0);
    expect(sim.catchPlayer('p1', 'm1')).toBe(false);
    stepN(sim, Math.ceil(R.graceAfterReviveS / dt) + 1);
    expect(sim.catchPlayer('p1', 'm1')).toBe(true);
    expect(p1.reviveNeeded).toBe(R.hitsPerDown[1]);
    revive(sim, R.hitsPerDown[1] - 1);
    expect(p1.life).toBe('downed');
    revive(sim, 1);
    expect(p1.life).toBe('alive');
    stepN(sim, Math.ceil(R.graceAfterReviveS / dt) + 1);
    sim.catchPlayer('p1', 'm1');
    expect(p1.reviveNeeded).toBe(R.hitsPerDown[2]);
    revive(sim, R.hitsPerDown[2]);
    expect(p1.life).toBe('alive');
    log(`hits needed per down: ${R.hitsPerDown.join(' -> ')} (verified), downs ${p1.downs}`);
  });

  it('progress drains without hits; bleedout turns the downed player into a spectator after bleedoutSeconds', () => {
    const sim = setup();
    const p1 = sim.players.get('p1')!;
    sim.catchPlayer('p1', 'm1');
    revive(sim, 2);
    const p0 = p1.reviveProgress;
    stepN(sim, Math.round(5 / dt));
    const p5 = p1.reviveProgress;
    const expected = p0 - R.drainPerSecond * (5 - (R.hitCooldownS + 0.6) + (hitEvery * dt));
    log(`drain: progress ${p0.toFixed(3)} -> ${p5.toFixed(3)} after 5 s without hits (drainPerSecond ${R.drainPerSecond})`);
    expect(p5).toBeLessThan(p0);
    expect(Math.abs(p5 - expected)).toBeLessThan(0.03);
    // bleedout
    const t0 = sim.time;
    let specAt: number | null = null;
    for (let i = 0; i < Math.round((R.bleedoutSeconds + 5) / dt) && specAt === null; i++) {
      sim.step(dt);
      if (evs(sim).some((e) => e.e === 'spectator' && e.id === 'p1')) specAt = sim.time - t0;
    }
    log(`bleedout: spectator after ${specAt?.toFixed(2)} s more (bleedoutSeconds ${R.bleedoutSeconds}, already bled ~5.5 s)`);
    expect(p1.life).toBe('spectator');
    expect(specAt).not.toBeNull();
    expect(specAt! + 5).toBeGreaterThan(R.bleedoutSeconds - 6);
    expect(specAt! + 5).toBeLessThan(R.bleedoutSeconds + 1);
  });

  it('monster drag: a caught survivor the monster comes back for is dragged away dragSeconds, then becomes a spectator (seed search)', () => {
    let found: { seed: number; dragAt: number; specAt: number; moved: number } | null = null;
    for (let seed = 1; seed <= 40 && !found; seed++) {
      const sim = scenario({ seed, players: 2 });
      placePlayer(sim, 'p1', { x: 21.25, y: 0, z: 13.75 }); // in the open, in the patrol loop
      placePlayer(sim, 'p2', { x: 1.5, y: 0, z: 11.5 });    // far corner of the reception, never reviving
      skipArrival(sim);
      let dragAt = -1, specAt = -1;
      const at: { pos: Vec3 | null } = { pos: null };
      runRound(sim, { p1: new IdleBot({ flashlight: true }), p2: new IdleBot() }, {
        maxSeconds: 150,
        onTick: (s, events) => {
          for (const e of events) {
            if (e.e === 'dragged' && e.id === 'p1') { dragAt = s.time; at.pos = { ...s.players.get('p1')!.pos }; }
            if (e.e === 'spectator' && e.id === 'p1') specAt = s.time;
          }
        },
        stopWhen: () => specAt > 0,
      });
      if (dragAt > 0 && specAt > 0 && at.pos) {
        const p = sim.players.get('p1')!;
        found = { seed, dragAt, specAt, moved: Math.hypot(p.pos.x - at.pos.x, p.pos.z - at.pos.z) };
      }
    }
    log('drag:', JSON.stringify(found));
    expect(found).not.toBeNull();
    expect(found!.specAt - found!.dragAt).toBeCloseTo(TUNING.catch.dragSeconds, 0);
    expect(found!.moved).toBeGreaterThan(TUNING.catch.dragSpeed * TUNING.catch.dragSeconds * 0.4);
  });
});

describe('(d) solo', () => {
  it('a solo catch ends the round at once with none_escaped', () => {
    const sim = scenario({ seed: 3, players: 1 });
    placePlayer(sim, 'p1', { x: 21.25, y: 0, z: 13.75 });
    const r = runRound(sim, { p1: new IdleBot({ flashlight: true }) }, { maxSeconds: 200 });
    const caught = r.log.find((e) => e.ev.e === 'caught');
    const end = r.log.find((e) => e.ev.e === 'roundEnd');
    log(`solo: caught at ${caught?.t}, roundEnd at ${end?.t}, outcome ${sim.result?.outcome}`);
    expect(caught).toBeDefined();
    expect(end!.t).toBe(caught!.t);
    expect(r.log[r.log.length - 1].ev.e).toBe('roundEnd'); // nothing (objective, clips) follows roundEnd in that tick
    expect(sim.result!.outcome).toBe('none_escaped');
    expect(sim.ended).toBe(true);
  });

  it('co-op: everyone down -> round lost (none_escaped)', () => {
    const sim = scenario({ players: 2, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    sim.catchPlayer('p1', 'm1');
    expect(sim.ended).toBe(false);
    sim.catchPlayer('p2', 'm1');
    expect(sim.ended).toBe(true);
    expect(sim.result!.outcome).toBe('none_escaped');
  });
});

/** Films the shot target first (camcorder up, looking at it), then runs the fuses and escapes. */
class ShotThenFuses extends BotBase {
  private fuse = new FuseBot();
  private filmed = false;
  constructor(private spot: Vec3, private look: Vec3) { super(); }
  decide(ctx: BotCtx): Action[] {
    if (!this.filmed) {
      const a: Action[] = [];
      const r = this.walkTo(ctx, this.spot, a, 0.4);
      if (r !== 'moving') { this.camcorder = true; this.lookAt = this.look; }
      if (ctx.sim.objective.state.shot.done) { this.filmed = true; this.camcorder = false; this.lookAt = null; }
      return a;
    }
    return this.fuse.decide(ctx);
  }
  override think(ctx: BotCtx) {
    if (!this.filmed) return super.think(ctx);
    const out = this.fuse.think(ctx);
    return out;
  }
}

describe('(e) objective, escape, points', () => {
  const S = TUNING.scoring;
  it('3 fuses -> panel -> exit opens -> walk out: escaped_no_shot with objective + reduced escape points', () => {
    const sim = scenario({ seed: 5, flags: { monsterDisabled: true } });
    const r = runRound(sim, { p1: new FuseBot() }, { maxSeconds: 300 });
    const kinds = r.log.map((e) => e.ev.e);
    const expectPts = S.objective + S.escape * S.noShotEscapeFactor;
    log(`fuse run: ended ${r.seconds.toFixed(1)} s, outcome ${sim.result?.outcome}, points ${sim.result?.stats.p1.points} (expected ${expectPts}), delivered ${sim.result?.stats.p1.itemsDelivered}`);
    expect(kinds).toContain('escaped');
    expect(sim.result!.outcome).toBe('escaped_no_shot');
    expect(sim.result!.stats.p1.itemsDelivered).toBe(3);
    expect(sim.result!.stats.p1.points).toBe(expectPts);
    expect(r.log.some((e) => e.ev.e === 'phase' && e.ev.phase === 'escape')).toBe(true);
  });

  it('film the anomaly shot, then fuses + exit: all_escaped with objective + shot + escape + clip points', () => {
    let seed = 1, sim: SimCore;
    for (;; seed++) { sim = scenario({ seed, flags: { monsterDisabled: true } }); if (sim.objective.target.kind === 'anomaly') break; }
    const t = sim.objective.target;
    const spot = sim.nav.nearestWalkable({ x: t.pos!.x - 1.5, y: 0, z: t.pos!.z - 1.5 });
    const r = runRound(sim, { p1: new ShotThenFuses(spot, t.pos!) }, { maxSeconds: 300 });
    const res = sim.result!;
    const clipPts = res.clips.filter((c) => c.player === 'p1').reduce((a, c) => a + c.score, 0) * S.clip;
    const expectPts = Math.round(S.objective + S.shot + S.escape + clipPts);
    log(`shot+fuse run (seed ${seed}, target ${t.id} in ${t.room}): ${r.seconds.toFixed(1)} s, outcome ${res.outcome}, points ${res.stats.p1.points} (expected ${expectPts}), clips ${JSON.stringify(res.clips)}`);
    expect(res.shotDone).toBe(true);
    expect(res.outcome).toBe('all_escaped');
    expect(res.stats.p1.points).toBe(expectPts);
    expect(res.clips.length).toBeGreaterThan(0);
    expect(res.clips[0].tags.some((g) => g.startsWith('anomaly:'))).toBe(true);
    const txt = objectiveText(sim.objective.state, 'clerk');
    expect(txt.shot.key).toBe('obj.shot.done');
  });

  it('every exit/shot text key resolves to a string (objectives.el.json) for every seed-chosen objective', async () => {
    const strings = (await import('../config/strings/objectives.el.json')).default as Record<string, string>;
    const missing = new Set<string>();
    for (let seed = 1; seed <= 200; seed++) {
      const sim = scenario({ seed, flags: { monsterDisabled: true } });
      for (const st of [sim.objective.state, { ...sim.objective.state, exit: { ...sim.objective.state.exit, open: true } }]) {
        const txt = objectiveText(st, 'clerk');
        for (const k of [txt.exit.key, txt.shot.key]) if (!strings[k]) missing.add(k);
      }
    }
    expect([...missing]).toEqual([]);
  }, 120_000); // 200 scenarios: about 15 s alone, over 30 s on a loaded machine
});

describe('(f) closing', () => {
  it('at the time limit: closing phase, doors lock, lights die, then ended with none_escaped', () => {
    const dur = 40;
    const sim = scenario({ durationSeconds: dur, flags: { monsterDisabled: true, directorDisabled: true } });
    const r = runRound(sim, { p1: new IdleBot() }, { maxSeconds: dur + TUNING.round.closingSeconds + 2 });
    const closing = r.log.find((e) => e.ev.e === 'phase' && e.ev.phase === 'closing')!;
    const lockEvents = r.log.filter((e) => e.ev.e === 'door' && e.t >= closing.t && e.ev.door.locked);
    const lightOff = r.log.filter((e) => e.ev.e === 'light' && e.ev.light.mode === 'off');
    const end = r.log.find((e) => e.ev.e === 'roundEnd')!;
    const lockable = sim.doors.filter((d) => d.def.id !== sim.layout.exit.doorId && !d.def.lockedAtStart).length;
    log(`closing at ${closing.t}s; door lock events ${lockEvents.length}/${lockable}; lights off ${lightOff.length} by ${lightOff.length ? lightOff[lightOff.length - 1].t : '-'}s; roundEnd at ${end.t}s outcome ${sim.result?.outcome}`);
    expect(closing.t).toBeCloseTo(dur, 1);
    expect(lockEvents.length).toBe(lockable);
    expect(sim.doors.filter((d) => d.def.id !== sim.layout.exit.doorId).every((d) => d.locked)).toBe(true);
    expect(lightOff.length).toBe(sim.layout.lights.filter((l) => l.working).length);
    expect(lightOff[lightOff.length - 1].t).toBeLessThanOrEqual(dur + DIRECTOR.closing.lightsDieOverS + DIRECTOR.closing.dyingS + 0.05);
    expect(end.t).toBeCloseTo(dur + TUNING.round.closingSeconds, 1);
    expect(sim.result!.outcome).toBe('none_escaped');
  });

  it('closing: the monster is relentless (full knowledge, faster): it finds a hidden player far away', () => {
    const dur = 26;
    const sim = scenario({ seed: 3, durationSeconds: dur, players: 1 });
    const spot = sim.hides.find((h) => h.def.room === 'room:107' && h.def.kind === 'wardrobe')!;
    placePlayer(sim, 'p1', spot.def.exit);
    const bot = new ScriptBot([{ act: { a: 'use', id: spot.def.id } }, { wait: 999 }]);
    let maxSpeed = 0, prev: Vec3 | null = null, caughtAt = -1;
    runRound(sim, { p1: bot }, {
      maxSeconds: dur + TUNING.round.closingSeconds,
      onTick: (s) => {
        const m = s.monsters[0];
        if (prev && s.phase === 'closing' && m.ai === 'chase') maxSpeed = Math.max(maxSpeed, Math.hypot(m.pos.x - prev.x, m.pos.z - prev.z) / dt);
        prev = { ...m.pos };
        if (caughtAt < 0 && s.players.get('p1')!.life !== 'alive') caughtAt = s.time;
      },
    });
    const c = TUNING;
    void c;
    log(`relentless: hidden player caught at ${caughtAt.toFixed(1)} s (closing at ${dur} s), max chase speed ${maxSpeed.toFixed(2)} m/s`);
    expect(caughtAt).toBeGreaterThan(dur);
    expect(caughtAt).toBeLessThan(dur + TUNING.round.closingSeconds);
  });
});

describe('(g) determinism', () => {
  function play(seed: number) {
    const sim = new SimCore({ start: makeStart({ seed, players: 3 }), host: memoryHost(), level: fixtureLevel() });
    const bots: Record<string, Bot> = { p1: new RandomBot(new Rng(seed * 11 + 1)), p2: new RandomBot(new Rng(seed * 11 + 2)), p3: new FuseBot() };
    const r = runRound(sim, bots);
    return JSON.stringify(r.log);
  }
  it('same seed + same scripted intents -> byte-identical event log; a different seed differs (planted)', () => {
    const a = play(42), b = play(42), c = play(43);
    log(`event log bytes: run1 ${a.length}, run2 ${b.length}, other seed ${c.length}`);
    expect(a.length).toBeGreaterThan(1000);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe('hunt mode (minimal, M3)', () => {
  it('the monster player\'s intents drive the monster (speed clamped); ability grab catches in range with LOS', () => {
    const start = makeStart({ seed: 3, players: 2 });
    start.mode = 'hunt';
    start.roster[1].role = 'monster';
    const sim = new SimCore({ start, host: memoryHost(), level: fixtureLevel() });
    skipArrival(sim); stepN(sim, 2);
    const m = sim.monsters[0];
    expect(m.controlledBy).toBe('p2');
    expect(sim.snapshot().players.length).toBe(1);
    const p1 = sim.players.get('p1')!;
    placePlayer(sim, 'p1', { x: 16.25, y: 0, z: 6.25 });
    const from = { ...m.pos };
    sim.applyIntent('p2', intent(1, { x: from.x + 10, y: 0, z: from.z }, { gait: 'run' }));
    const moved = Math.hypot(m.pos.x - from.x, m.pos.z - from.z);
    expect(moved).toBeLessThan(1); // 10 m teleport clamped
    const atStale = { ...m.pos };
    sim.applyIntent('p2', intent(1, { x: atStale.x + 0.3, y: 0, z: atStale.z }, { gait: 'run' })); // stale seq: ignored
    expect(m.pos.x).toBe(atStale.x);
    m.pos = { x: 17.2, y: 0, z: 6.25 };
    sim.applyAction('p2', { a: 'ability', id: 'grab' });
    expect(p1.life).toBe('downed');
    // survivors' noise goes to the hunter only
    evs(sim);
    const p3 = { ...p1.pos };
    void p3;
    sim.noise('door', { x: 16, y: 0, z: 6 }, 'p1');
    const out = sim.drainEvents().filter((e) => e.ev.e === 'noise');
    expect(out.length).toBe(1);
    expect(out[0].to).toBe('hunter');
  });
});

describe('shots, clips, memory, leaving', () => {
  it('monster_close shot: filming the monster within the distance for the required seconds completes it', () => {
    let seed = 1, sim: SimCore;
    for (;; seed++) { sim = scenario({ seed, guardAt: { x: 21.25, y: 0, z: 6.25 }, guardYaw: -Math.PI / 2, flags: { directorDisabled: true } }); if (sim.objective.state.shot.kind === 'monster_close') break; }
    const dist = Number(sim.objective.state.shot.params.dist);
    placePlayer(sim, 'p1', { x: 21.25 - (dist - 0.8), y: 0, z: 6.25 });
    skipArrival(sim);
    const m = sim.monsters[0];
    const bot = new ScriptBot([{ set: { camcorder: true, lookAt: { x: 21.25, y: 1.5, z: 6.25 }, stance: 'crouch' } }, { wait: 999 }]);
    let doneAt = -1;
    runRound(sim, { p1: bot }, { maxSeconds: 6, onTick: (s) => { if (doneAt < 0 && s.objective.state.shot.done) doneAt = s.time; }, stopWhen: (s) => s.objective.state.shot.done });
    log(`monster_close (seed ${seed}, dist ${dist} m, ${sim.objective.holdS} s): done at +${(doneAt - TUNING.round.arrivalSeconds).toFixed(2)} s, by ${sim.objective.state.shot.by}, monster ai ${m.ai}`);
    expect(sim.objective.state.shot.done).toBe(true);
    expect(sim.objective.state.shot.by).toBe('p1');
  });

  it('elevator_moving: the director triggers the elevator >= 2 times when a player stays near enough to film it; filming during the window completes the shot', () => {
    let seed = 1, sim: SimCore;
    for (;; seed++) { sim = scenario({ seed, flags: { monsterDisabled: true } }); if (sim.objective.state.shot.kind === 'elevator_moving') break; }
    const t = sim.objective.target.pos!;
    placePlayer(sim, 'p1', { x: 5, y: 0, z: 6.25 });
    // Stand near the elevator, no camcorder: count triggers over the round
    const watcher = new ScriptBot([{ set: { lookAt: t } }, { wait: 999 }]);
    const r = runRound(sim, { p1: watcher }, { maxSeconds: 200 });
    const trig = r.log.filter((e) => e.ev.e === 'scare' && e.ev.kind === 'elevator_move');
    log(`elevator triggers with a player near (seed ${seed}): ${trig.length} at ${trig.map((e) => e.t.toFixed(1)).join(', ')} (none before play + ${DIRECTOR.shotTriggers.firstAfterS} s)`);
    expect(trig.length).toBeGreaterThanOrEqual(DIRECTOR.shotTriggers.minTriggers);
    expect(trig[0].t).toBeGreaterThanOrEqual(TUNING.round.arrivalSeconds + DIRECTOR.shotTriggers.firstAfterS - 0.01);
    // Same seed, now filming: shot done
    const sim2 = scenario({ seed, flags: { monsterDisabled: true } });
    placePlayer(sim2, 'p1', { x: 5, y: 0, z: 6.25 });
    const filmer = new ScriptBot([{ set: { lookAt: t, camcorder: true } }, { wait: 999 }]);
    runRound(sim2, { p1: filmer }, { maxSeconds: 120, stopWhen: (s) => s.objective.state.shot.done });
    expect(sim2.objective.state.shot.done).toBe(true);
  });

  it('ClipRecorder: merges gaps <= mergeGapS, splits at maxClipS, drops clips under minScore; topClips sorted best first', () => {
    const C = TUNING.clips;
    const rec = new ClipRecorder();
    const f = 1 / C.evalHz;
    let t = 0;
    for (let i = 0; i < 10; i++) { rec.frame('p1', t, 30, ['monster']); t += f; }       // 2 s at 30/s = 60
    t += C.mergeGapS - f; for (let i = 0; i < 5; i++) { rec.frame('p1', t, 30, ['monster_close']); t += f; } // merged
    t += C.mergeGapS + 1; rec.frame('p1', t, 0, []);
    for (let i = 0; i < 3; i++) { rec.frame('p2', t, 10, ['anomaly:x']); t += f; } // 6 < minScore: dropped
    t += 5; rec.frame('p2', t, 0, []);
    for (let i = 0; i < (C.maxClipS + 2) * C.evalHz; i++) { rec.frame('p3', t, 20, ['monster']); t += f; }
    const all = rec.finish();
    const p1 = all.filter((c) => c.player === 'p1');
    const p3 = all.filter((c) => c.player === 'p3');
    log('clips:', JSON.stringify(all));
    expect(p1.length).toBe(1);
    expect(p1[0].tags).toEqual(['monster', 'monster_close']);
    expect(p1[0].score).toBeCloseTo(15 * 30 * f, 5);
    expect(all.some((c) => c.player === 'p2')).toBe(false);
    expect(p3.length).toBe(2);
    expect(p3[0].t1 - p3[0].t0).toBeLessThanOrEqual(C.maxClipS + f);
    const top = topClips(all);
    for (let i = 1; i < top.length; i++) expect(top[i - 1].score).toBeGreaterThanOrEqual(top[i].score);
  });

  it('AI memory: hide-spot kinds used and zones where players were found are saved at round end', () => {
    const host = memoryHost({ hideKindUse: { wardrobe: 2 }, zoneUse: {}, rounds: 4 });
    const sim = new SimCore({ start: makeStart({ seed: 9, players: 2 }), host, level: fixtureLevel(), flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    const spot = sim.hides.find((h) => h.def.kind === 'under_bed')!;
    placePlayer(sim, 'p1', spot.def.exit);
    sim.applyAction('p1', { a: 'use', id: spot.def.id });
    sim.applyAction('p1', { a: 'unhide' });
    sim.catchPlayer('p1', 'm1');
    sim.catchPlayer('p2', 'm1');
    expect(sim.ended).toBe(true);
    const saved = host.saved[host.saved.length - 1];
    log('saved AI memory:', JSON.stringify(saved));
    expect(saved.rounds).toBe(5);
    expect(saved.hideKindUse.under_bed).toBe(1);
    expect(saved.hideKindUse.wardrobe).toBe(2);
    expect(Object.values(saved.zoneUse).reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('a player leaving drops carried items and becomes a spectator; the last one leaving ends the round', () => {
    const sim = scenario({ players: 2, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    const fuse = sim.items.find((i) => i.kind === 'fuse' && !i.used)!;
    placePlayer(sim, 'p1', fuse.pos);
    sim.applyAction('p1', { a: 'use', id: fuse.def.id });
    expect(fuse.heldBy).toBe('p1');
    sim.playerLeft('p1');
    const e = evs(sim);
    expect(fuse.heldBy).toBeNull();
    expect(e.some((x) => x.e === 'spectator' && x.id === 'p1')).toBe(true);
    expect(sim.ended).toBe(false);
    sim.playerLeft('p2');
    expect(sim.ended).toBe(true);
  });

  it('snapshot and fullState are JSON round-trippable and complete', () => {
    const sim = scenario({ players: 4 });
    stepN(sim, 10);
    const s = sim.snapshot(), f = sim.fullState();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
    expect(JSON.parse(JSON.stringify(f))).toEqual(f);
    expect(s.players.length).toBe(4);
    expect(s.monsters.length).toBe(1);
    expect(f.doors.length).toBe(sim.layout.doors.length);
    expect(f.items.length).toBe(sim.layout.items.length);
    expect(f.items.filter((i) => i.kind === 'fuse' && !i.used).length).toBe(Math.min(sim.layout.items.filter((i) => i.kind === 'fuse').length, 4));
    const d = sim.debug();
    expect(d.monsters[0].senses.range).toBeGreaterThan(0);
    expect(typeof d.director.tension).toBe('number');
  });
});

describe('footsteps, stamina and "moving" do not depend on the client frame rate or network jitter', () => {
  // Walk (or run) along the north corridor x 11 <-> 31.5 (it ends at 32.5). The client either sends one intent per rendered frame at `fps`, or
  // 30 Hz intents that arrive after 40 ms + uniform jitter 0..jitterMs (late ones arrive out of order and the stale
  // ones are dropped by seq), or in bursts of `burst` intents. Footstep noises are counted at the Sim's noise() entry.
  type Feed = { name: string; fps?: number; jitterMs?: number; burst?: number };
  const move = (feed: Feed, gait: 'walk' | 'run', seconds: number) => {
    const sim = scenario({ players: 1, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    placePlayer(sim, 'p1', { x: 11, y: 0, z: 6.25 });
    const p = sim.players.get('p1')!;
    let steps = 0, movingTicks = 0;
    const orig = sim.noise.bind(sim);
    sim.noise = (kind, pos, src, radius) => { if (kind.startsWith('step_')) steps++; orig(kind, pos, src, radius); };
    const rng = new Rng(5);
    const speed = gait === 'run' ? TUNING.player.speedRun : TUNING.player.speedWalk;
    let x = 11, dir = 1, seq = 1, nextFrame = 0;
    const queue: Array<{ at: number; it: Intent }> = [];
    const ticks = Math.round(seconds / dt);
    for (let i = 0; i < ticks; i++) {
      const t = i * dt;
      if (x + dir * speed * dt > 31.5 || x + dir * speed * dt < 11) dir = -dir;
      x += dir * speed * dt;
      const it = intent(seq++, { x, y: 0, z: 6.25 }, { gait });
      if (feed.fps) { if (t + 1e-9 >= nextFrame) { nextFrame += 1 / feed.fps; queue.push({ at: t, it }); } }
      else queue.push({ at: t + (feed.jitterMs !== undefined ? 0.04 + rng.float(0, feed.jitterMs / 1000) : 0), it });
      if (feed.burst) { if (queue.length >= feed.burst) for (const q of queue.splice(0)) sim.applyIntent('p1', q.it); }
      else {
        queue.sort((a, b) => a.at - b.at);
        while (queue.length && queue[0].at <= t + 1e-9) sim.applyIntent('p1', queue.shift()!.it);
      }
      sim.step(dt);
      if (p.moving) movingTicks++;
    }
    // settle 0.5 s: the intents still in flight (latency/jitter/bursts) arrive, nothing new is sent
    for (let i = 0; i < Math.round(0.5 / dt); i++) {
      const t = (ticks + i) * dt;
      queue.sort((a, b) => a.at - b.at);
      while (queue.length && (feed.burst || queue[0].at <= t + 1e-9)) sim.applyIntent('p1', queue.shift()!.it);
      sim.step(dt);
    }
    return { steps, stamina: p.stamina, movingFrac: movingTicks / ticks };
  };
  const feeds: Feed[] = [
    { name: '30 Hz' }, { name: '20 fps', fps: 20 }, { name: '12 fps', fps: 12 }, { name: '9 fps', fps: 9 }, { name: '7 fps', fps: 7 },
    { name: 'jitter 40 ms', jitterMs: 40 }, { name: 'jitter 80 ms', jitterMs: 80 }, { name: 'jitter 120 ms', jitterMs: 120 },
    { name: 'bursts of 3', burst: 3 },
  ];

  it('the same walk makes the same footsteps at 30/20/12/9/7 fps, with 0-120 ms jitter and in bursts; a run drains the same stamina', () => {
    const rows = feeds.map((f) => ({ f, walk: move(f, 'walk', 10), run: move(f, 'run', 3) }));
    const ref = rows[0];
    log('footsteps vs client feed (walk 10 s = 23 m, run 3 s = 14.1 m):\n' + rows.map((r) =>
      `  ${r.f.name.padEnd(14)} walk steps ${r.walk.steps} (moving ${(r.walk.movingFrac * 100).toFixed(0)}% of ticks)  run steps ${r.run.steps}  stamina after run ${r.run.stamina.toFixed(3)}`).join('\n'));
    const strideWalk = TUNING.player.speedWalk * TUNING.player.stepIntervalWalk;
    expect(ref.walk.steps).toBeGreaterThanOrEqual(Math.floor(23 / strideWalk) - 1);
    for (const r of rows) {
      expect(Math.abs(r.walk.steps - ref.walk.steps)).toBeLessThanOrEqual(1);
      expect(Math.abs(r.run.steps - ref.run.steps)).toBeLessThanOrEqual(1);
      expect(Math.abs(r.run.stamina - ref.run.stamina)).toBeLessThanOrEqual(0.02);
      expect(r.walk.movingFrac).toBeGreaterThan(0.95);
    }
  });

  it('planted: with a one-tick speed window (the old per-intent timing), a 9 fps client goes silent (the check can fail)', () => {
    const R = RULES as { speedWindowS: number };
    const keep = R.speedWindowS;
    try {
      R.speedWindowS = dt;
      const planted = move({ name: '9 fps', fps: 9 }, 'walk', 10);
      R.speedWindowS = keep;
      const real = move({ name: '9 fps', fps: 9 }, 'walk', 10);
      log(`planted one-tick window at 9 fps: walk steps ${planted.steps} (moving ${(planted.movingFrac * 100).toFixed(0)}%), with the ${keep} s window: ${real.steps}`);
      expect(planted.steps).toBeLessThan(real.steps - 3);
    } finally { R.speedWindowS = keep; }
  });
});

describe('use needs line of sight', () => {
  it('items behind a wall are not picked up from within reach; the same distance with line of sight works (contrast)', () => {
    const sim = scenario({ players: 1, flags: { monsterDisabled: true, directorDisabled: true } });
    toPlay(sim);
    const P = TUNING.player;
    const rows: string[] = [];
    let wallTried = 0, wallTaken = 0, openTried = 0, openTaken = 0;
    for (const it of sim.items) {
      if (it.used || it.heldBy) continue;
      let wallP: Vec3 | null = null, openP: Vec3 | null = null;
      for (let a = 0; a < 48; a++) {
        const ang = (a / 48) * Math.PI * 2;
        const q = { x: it.pos.x + Math.cos(ang) * 2.2, y: 0, z: it.pos.z + Math.sin(ang) * 2.2 };
        if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, P.radius, P.height)) continue;
        const los = sim.collision.lineOfSight({ x: q.x, y: P.eyeStand, z: q.z }, { x: it.pos.x, y: Math.max(it.pos.y, 0.4), z: it.pos.z });
        if (!los && !wallP) wallP = q;
        if (los && !openP) openP = q;
      }
      if (wallP) {
        wallTried++;
        placePlayer(sim, 'p1', wallP);
        sim.applyAction('p1', { a: 'use', id: it.def.id });
        const took = !!it.heldBy || it.used;
        if (took) wallTaken++;
        rows.push(`${it.def.id} (${it.kind}) through a wall from 2.2 m: ${took ? 'TAKEN' : 'refused'}`);
      }
      if (openP && !it.heldBy && !it.used) {
        openTried++;
        placePlayer(sim, 'p1', openP);
        sim.applyAction('p1', { a: 'use', id: it.def.id });
        const took = !!it.heldBy || it.used;
        if (took) openTaken++;
        rows.push(`${it.def.id} (${it.kind}) in sight from 2.2 m: ${took ? 'taken' : 'REFUSED'}`);
      }
    }
    // a hide spot in room 101 from the corridor behind its wall (within reach of the exit point)
    const spot = sim.hides.find((h) => h.def.room === 'room:101')!;
    placePlayer(sim, 'p1', { x: spot.def.exit.x, y: 0, z: 6.0 });
    const reach = Math.hypot(spot.def.exit.x - spot.def.exit.x, spot.def.exit.z - 6.0);
    sim.applyAction('p1', { a: 'use', id: spot.def.id });
    const hidThroughWall = sim.players.get('p1')!.hiddenIn;
    log(`use through walls: items taken ${wallTaken}/${wallTried}; in sight ${openTaken}/${openTried}; hide spot ${spot.def.id} from the corridor ${reach.toFixed(2)} m away behind the wall: ${hidThroughWall ? 'ENTERED' : 'refused'}\n  ` + rows.join('\n  '));
    expect(wallTried).toBeGreaterThan(0);
    expect(wallTaken).toBe(0);
    expect(openTried).toBeGreaterThan(0);
    expect(openTaken).toBe(openTried);
    expect(hidThroughWall).toBeNull();
  });
});

describe('downed survivors can film', () => {
  it('a downed survivor raises the camcorder (battery drains) and filming the monster from the floor completes monster_close', () => {
    let seed = 1, sim: SimCore;
    const guard = { x: 21.25, y: 0, z: 6.25 };
    for (;; seed++) { sim = scenario({ seed, players: 2, guardAt: guard, guardYaw: Math.PI / 2, flags: { directorDisabled: true, monsterDisabled: true } }); if (sim.objective.state.shot.kind === 'monster_close') break; }
    const dist = Number(sim.objective.state.shot.params.dist);
    placePlayer(sim, 'p1', { x: guard.x - (dist - 1), y: 0, z: 6.25 });
    placePlayer(sim, 'p2', { x: 5, y: 0, z: 6.25 });
    toPlay(sim);
    sim.catchPlayer('p1', 'm1');
    const p1 = sim.players.get('p1')!;
    expect(p1.life).toBe('downed');
    expect(p1.camcorder).toBe(false);
    const bat0 = p1.camBattery;
    const yaw = Math.atan2(-(guard.x - p1.pos.x), -(guard.z - p1.pos.z));
    let seq = 100, doneAt = -1;
    const t0 = sim.time;
    for (let i = 0; i < Math.round(5 / dt) && doneAt < 0; i++) {
      sim.applyIntent('p1', intent(seq++, p1.pos, { yaw, pitch: 0.2, camcorder: true, gait: 'idle' }));
      sim.step(dt);
      if (sim.objective.state.shot.done) doneAt = sim.time - t0;
    }
    const snap = sim.snapshot().players.find((q) => q.id === 'p1')!;
    log(`downed filming (seed ${seed}, dist ${dist} m, hold ${sim.objective.holdS} s): camcorder ${snap.camcorder}, battery ${bat0.toFixed(4)} -> ${p1.camBattery.toFixed(4)}, shot done after ${doneAt.toFixed(2)} s by ${sim.objective.state.shot.by}`);
    expect(snap.camcorder).toBe(true);
    expect(p1.camBattery).toBeLessThan(bat0);
    expect(sim.objective.state.shot.done).toBe(true);
    expect(sim.objective.state.shot.by).toBe('p1');
  });
});

describe('no free shots', () => {
  it('filming the anomaly during arrival gives no progress; it counts from play on. Anomalies in the spawn room are never offered', () => {
    let seed = 1, sim: SimCore;
    for (;; seed++) { sim = scenario({ seed, flags: { monsterDisabled: true, directorDisabled: true } }); if (sim.objective.state.shot.kind === 'anomaly') break; }
    const t = sim.objective.target.pos!;
    const spot = filmPoint(sim, t, Number(sim.objective.distM) - 0.5)!;
    placePlayer(sim, 'p1', spot);
    const bot = new ScriptBot([{ set: { camcorder: true, lookAt: t } }, { wait: 999 }]);
    let progAtPlay = -1, doneAt = -1;
    runRound(sim, { p1: bot }, {
      maxSeconds: TUNING.round.arrivalSeconds + 6,
      onTick: (s) => {
        if (progAtPlay < 0 && s.phase === 'play') progAtPlay = s.objective.state.shot.progress;
        if (doneAt < 0 && s.objective.state.shot.done) doneAt = s.time;
      },
    });
    // a planted anomaly in reception (the spawn room) is not a target; the fixture's own ones are
    const lv = fixtureLevel();
    lv.layout.anomalies.push({ id: 'anom:planted', kind: 'handprints', pos: { x: 5, y: 1, z: 9 }, yaw: 0, room: 'reception', camcorderOnly: true });
    const targets = findShotTargets('anomaly', lv).map((q) => q.id);
    log(`anomaly (seed ${seed}, ${sim.objective.target.id}): filmed from t=0, progress at play start ${progAtPlay}, done at ${doneAt.toFixed(2)} s (play at ${TUNING.round.arrivalSeconds} s, hold ${sim.objective.holdS} s); anomaly targets with a planted reception one: ${targets.join(', ')}`);
    expect(progAtPlay).toBe(0);
    expect(doneAt).toBeGreaterThanOrEqual(TUNING.round.arrivalSeconds + sim.objective.holdS - 0.05);
    expect(targets).not.toContain('anom:planted');
    expect(targets.length).toBeGreaterThan(0);
  });
});

describe('camcorder frame = what the client renders', () => {
  it('the scored vertical FOV is client.json camera.fovCamcorder; horizontal edge at the camcorder aspect (planted points either side)', async () => {
    const client = (await import('../config/client.json')).default;
    expect(CAMCORDER.fovDeg).toBe(client.camera.fovCamcorder);
    const halfH = Math.atan(Math.tan((CAMCORDER.fovDeg * Math.PI) / 360) * CAMCORDER.aspect) * 180 / Math.PI;
    const sim = scenario({ flags: { monsterDisabled: true, directorDisabled: true } });
    const eye = { x: 4, y: 1.6, z: 7 }; // reception (open floor): no wall within 3 m in front
    // yaw -PI/2 looks toward +X (forward = (-sin yaw, 0, -cos yaw)); a target `deg` to the side, 3 m away
    const at = (deg: number) => ({ x: eye.x + 3 * Math.cos((deg * Math.PI) / 180), y: 1.6, z: eye.z - 3 * Math.sin((deg * Math.PI) / 180) });
    const pose = { eye, yaw: -Math.PI / 2, pitch: 0 };
    expect(sim.collision.lineOfSight(eye, at(halfH + 2))).toBe(true); // 'outside' is the frustum, not a wall
    const inside = camView(pose, at(halfH - 2), sim.collision).inView, outside = camView(pose, at(halfH + 2), sim.collision).inView;
    log(`camcorder: vertical ${CAMCORDER.fovDeg} deg (client.json), aspect ${CAMCORDER.aspect} -> horizontal ${(2 * halfH).toFixed(1)} deg; point at ${(halfH - 2).toFixed(1)} deg in frame ${inside}, at ${(halfH + 2).toFixed(1)} deg ${outside}`);
    expect(inside).toBe(true);
    expect(outside).toBe(false);
  });
});
