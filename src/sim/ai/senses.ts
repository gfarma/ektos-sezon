// Monster senses: sight (cone + peripheral, range modulated by how visible the survivor is), hearing (noise.ts),
// and a per-survivor notice meter (gain while seen, decay otherwise; thresholds from monsters.json senses).
import type { ICollisionWorld } from '../../level/api';
import type { PlayerId, Vec3 } from '../types';
import type { MonsterSenses } from '../params';
import { AI, TUNING } from '../params';
import { DEG, angleBetween, clamp, dist, forward, sub } from '../geom';
import type { SurvivorView } from './world';

export interface SightResult { visible: boolean; dist: number; peripheral: boolean; effRange: number; mult: number }

const NOT_SEEN = (d: number, mult: number, effRange: number): SightResult => ({ visible: false, dist: d, peripheral: false, effRange, mult });

/**
 * How visible a survivor is to a monster eye: darkness base, lit zone (inside a working light's range) or flashlight
 * (strong when the beam points roughly at the monster, spill otherwise), crouch, movement, camcorder LED.
 */
export function visibilityMult(s: SurvivorView, monsterEye: Vec3): number {
  const v = TUNING.visibility;
  let flash = 1;
  if (s.flashlight) {
    const toMonster = sub(monsterEye, s.eye);
    const aimed = angleBetween(forward(s.yaw, s.pitch), toMonster) <= (TUNING.equipment.flashlight.angleDeg + AI.beamMarginDeg) * DEG;
    flash = aimed ? v.flashlightFactor : 1 + (v.flashlightFactor - 1) * AI.flashSpill;
  }
  const light = Math.max(s.lit ? v.litZoneFactor : 1, flash);
  let m = v.darkness * light;
  if (s.stance === 'crouch') m *= v.crouchFactor;
  if (s.moving) m *= v.movingFactor;
  if (s.camcorder) m *= v.camcorderLedFactor;
  return m;
}

/** Sight test from a monster eye looking along lookYaw (body yaw + head yaw). Hidden / not-alive survivors are not seen. */
export function sightCheck(eye: Vec3, lookYaw: number, senses: MonsterSenses, s: SurvivorView, collision: ICollisionWorld, rangeMult = 1): SightResult {
  const d = dist(eye, s.chest);
  const mult = visibilityMult(s, eye) * rangeMult;
  const range = senses.sightRange * mult;
  const pRange = senses.peripheralRange * mult;
  if (s.life !== 'alive' || s.hiddenIn) return NOT_SEEN(d, mult, range);
  if (d > Math.max(range, pRange)) return NOT_SEEN(d, mult, range);
  const look = forward(lookYaw, 0);
  const to = sub(s.chest, eye);
  const ang = angleBetween({ x: look.x, y: 0, z: look.z }, { x: to.x, y: 0, z: to.z });
  const inMain = ang <= (senses.sightFovDeg * DEG) / 2 && d <= range;
  const inPeri = !inMain && ang <= (senses.peripheralFovDeg * DEG) / 2 && d <= pRange;
  if (!inMain && !inPeri) return NOT_SEEN(d, mult, range);
  if (!collision.lineOfSight(eye, s.chest) && !collision.lineOfSight(eye, s.head)) return NOT_SEEN(d, mult, range);
  return { visible: true, dist: d, peripheral: inPeri, effRange: inMain ? range : pRange, mult };
}

/** Notice meters, one per survivor. */
export class NoticeMeter {
  readonly v: Record<PlayerId, number> = {};

  get(pid: PlayerId): number { return this.v[pid] ?? 0; }

  update(pid: PlayerId, sight: SightResult, dt: number, senses: MonsterSenses, aggression: number): void {
    let n = this.get(pid);
    if (sight.visible) {
      const prox = clamp(1 - sight.dist / Math.max(0.01, sight.effRange), 0, 1);
      const gain = senses.noticeGainPerS * aggression * (sight.peripheral ? AI.peripheralGainMult : 1) * (1 + AI.proximityGainBoost * prox);
      n += gain * dt;
    } else n -= senses.noticeDecayPerS * dt;
    this.v[pid] = clamp(n, 0, senses.chaseThreshold * AI.noticeCapMult);
  }

  /** Hearing a survivor's own noise nudges the meter (never enough alone to reach chase from zero). */
  bump(pid: PlayerId, amount: number, senses: MonsterSenses): void {
    const cap = Math.max(this.get(pid), senses.chaseThreshold * AI.hearNoticeCapFrac);
    this.v[pid] = clamp(this.get(pid) + amount, 0, cap);
  }

  set(pid: PlayerId, value: number): void { this.v[pid] = value; }
  forget(pid: PlayerId): void { delete this.v[pid]; }
}
