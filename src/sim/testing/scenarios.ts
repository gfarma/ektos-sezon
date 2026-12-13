// Shared scenario helpers for the sim tests (fixture level, guard monster, arrival skip, detection probes).
import type { PlayerId, Vec3 } from '../types';
import { SimCore, type SimFlags } from '../simcore';
import { TUNING, monsterConfig } from '../params';
import { fixtureLevel } from './level';
import { makeStart, memoryHost, runRound, type Bot } from './bots';
import type { SimLevel } from '../state';
import type { AIMemory } from '../types';

export interface ScenarioOpts {
  seed?: number; players?: number; solo?: boolean; durationSeconds?: number;
  /** Monster stands guard here (single patrol node = it lingers and looks around). */
  guardAt?: Vec3; guardYaw?: number;
  flags?: SimFlags; level?: SimLevel; memory?: AIMemory;
}

export function scenario(o: ScenarioOpts = {}): SimCore {
  const level = o.level ?? fixtureLevel(o.guardAt ? { patrol: [o.guardAt] } : {});
  const flags: SimFlags = { ...(o.flags ?? {}) };
  if (o.guardAt) { flags.monsterSpawn = o.guardAt; flags.monsterYaw = o.guardYaw ?? 0; flags.monsterNoBias = true; }
  return new SimCore({
    start: makeStart({ seed: o.seed ?? 1, players: o.players ?? 1, solo: o.solo, durationSeconds: o.durationSeconds }),
    host: memoryHost(o.memory), level, flags,
  });
}

/** Advance to the last tick of the arrival phase in one step (monster dormant, director idle). */
export function skipArrival(sim: SimCore): void {
  sim.step(TUNING.round.arrivalSeconds - 1 / TUNING.sim.hz);
  sim.drainEvents();
}

export function placePlayer(sim: SimCore, pid: PlayerId, pos: Vec3, yaw = 0): void {
  const p = sim.players.get(pid)!;
  p.pos = { ...pos, y: 0 };
  p.yaw = yaw;
}

export interface Detection { sightAt: number | null; hearAt: number | null; state: string; notice: number; minDist: number }

/** Run until detection (notice >= stalkThreshold = sight; investigate/stalk/chase toward the bot = hearing) or timeout. */
export function probeDetection(sim: SimCore, bots: Record<PlayerId, Bot>, seconds: number, pid: PlayerId = 'p1'): Detection {
  const m = sim.monsters[0];
  const th = monsterConfig(sim.start.monster).senses.stalkThreshold;
  const t0 = sim.time;
  let sightAt: number | null = null, hearAt: number | null = null, minDist = Infinity;
  runRound(sim, bots, {
    maxSeconds: seconds,
    onTick: (s) => {
      const p = s.players.get(pid)!;
      minDist = Math.min(minDist, Math.hypot(p.pos.x - m.pos.x, p.pos.z - m.pos.z));
      const d = m.debug();
      if (sightAt === null && (d.notice[pid] ?? 0) >= th) sightAt = s.time - t0;
      if (hearAt === null && m.ai === 'investigate') hearAt = s.time - t0;
    },
    stopWhen: () => sightAt !== null && hearAt !== null,
  });
  return { sightAt, hearAt, state: m.ai, notice: m.debug().notice[pid] ?? 0, minDist };
}

export { memoryHost };
