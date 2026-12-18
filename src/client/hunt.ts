// Hunt mode, the monster player's side (pure, unit-tested): the controller tuning of a monster body, the ability
// keys, cooldowns from the host's 'ability' events, and the drift check that keeps the predicted body on the host's.
// Balance numbers come from monsters.json / hunt.json (sim); client.json hunter holds only feel numbers.
import type { MonsterKind, Vec3 } from '../sim/types';
import { MONSTERS, TUNING } from '../core/config';
import huntJson from '../config/hunt.json';
import { CLIENT } from './config';

type PlayerTuning = typeof TUNING.player;
type MonsterDef = (typeof MONSTERS)['clerk'];

export function monsterDef(kind: string): MonsterDef {
  return (MONSTERS as unknown as Record<string, MonsterDef>)[kind] ?? MONSTERS.clerk;
}

/**
 * The LocalPlayerController tuning for a monster body: its capsule (monsters.json radius/height), the eye just under
 * the top of the head (client.json hunter.eyeBelowTopM), gait speeds from monsters.json speed.* x hunt.speedMult
 * (the Sim validates against speed.chase x speedMult), no stamina, no crouch eye drop.
 */
export function hunterTuning(kind: MonsterKind | string): PlayerTuning {
  const m = monsterDef(kind);
  const H = CLIENT.hunter;
  const sp = m.speed as unknown as Record<string, number>;
  const keys = H.gaitSpeed as Record<'sneak' | 'walk' | 'run', string>;
  const mult = m.hunt.speedMult;
  const eye = Math.max(0.5, m.height - H.eyeBelowTopM);
  const tp = TUNING.player;
  return {
    ...tp,
    radius: m.radius,
    height: m.height,
    crouchHeight: m.height,
    eyeStand: eye,
    eyeCrouch: eye,
    speedSneak: (sp[keys.sneak] ?? tp.speedSneak) * mult,
    speedWalk: (sp[keys.walk] ?? tp.speedWalk) * mult,
    speedRun: (sp[keys.run] ?? tp.speedRun) * mult,
    staminaRunDrain: 0,
    staminaMinToRun: 0,
    staminaBreathDrain: 0,
    headBobWalk: tp.headBobWalk * H.bobScale,
    headBobRun: tp.headBobRun * H.bobScale,
  };
}

/** Lunge burst speed of a kind (monsters.json speed.lunge x hunt.speedMult), seconds from hunt.json. */
export function lungeOf(kind: MonsterKind | string): { speed: number; seconds: number } {
  const m = monsterDef(kind);
  const a = (huntJson.abilities as Record<string, { durationS?: number }>).lunge;
  return { speed: m.speed.lunge * m.hunt.speedMult, seconds: a?.durationS ?? 0 };
}

/** Ability ids on keys 1..4: monsters.json hunt.abilities, then hunt.json extraAbilities for the kind. */
export function abilityKeys(kind: MonsterKind | string): string[] {
  const extra = (huntJson.extraAbilities as Record<string, string[]>)[kind] ?? [];
  const list = [...monsterDef(kind).hunt.abilities, ...extra].filter((id, i, a) => a.indexOf(id) === i && !huntJson.alwaysAllowed.includes(id));
  return list.slice(0, 4);
}

/** Cooldown of an ability from hunt.json (0 when unknown). */
export function abilityCooldownS(id: string): number {
  return (huntJson.abilities as Record<string, { cooldownS?: number }>)[id]?.cooldownS ?? 0;
}

/** Cooldowns as the host reports them ('ability' events carry the cooldown in seconds). */
export class AbilityClock {
  private until = new Map<string, { at: number; total: number }>();

  /** The host accepted `id` at local time `now`: ready again in `cooldownS`. */
  used(id: string, cooldownS: number, now: number): void {
    if (!(cooldownS > 0)) { this.until.delete(id); return; }
    this.until.set(id, { at: now + cooldownS, total: cooldownS });
  }

  /** Seconds left (0 = ready). */
  left(id: string, now: number): number {
    const u = this.until.get(id);
    return u ? Math.max(0, u.at - now) : 0;
  }

  /** 0 = ready, 1 = just used. */
  fraction(id: string, now: number): number {
    const u = this.until.get(id);
    return u ? Math.max(0, Math.min(1, (u.at - now) / u.total)) : 0;
  }

  ready(id: string, now: number): boolean { return this.left(id, now) <= 0; }

  clear(): void { this.until.clear(); }
}

/**
 * The host moves the monster body itself (it clamps speed and rejects walls) and sends no 'correct' for it: the
 * predicted body is pulled back when the host's position stays farther than hunter.reconcileM from EVERY recent
 * predicted position (so network lag on a straight run is not mistaken for drift) for hunter.reconcileS.
 */
export class DriftCheck {
  private hist: Array<{ t: number; p: Vec3 }> = [];
  private bad = 0;

  constructor(private readonly keepS = CLIENT.hunter.historyS, private readonly maxM = CLIENT.hunter.reconcileM, private readonly holdS = CLIENT.hunter.reconcileS) {}

  /** Record the predicted feet position at local time t (seconds). */
  record(t: number, p: Vec3): void {
    this.hist.push({ t, p: { x: p.x, y: p.y, z: p.z } });
    while (this.hist.length > 2 && this.hist[0].t < t - this.keepS) this.hist.shift();
  }

  /** Distance from the host's position to the nearest recent predicted position. */
  error(host: Vec3): number {
    let best = Infinity;
    for (const h of this.hist) best = Math.min(best, Math.hypot(h.p.x - host.x, h.p.z - host.z));
    return best;
  }

  /** Feed the host position each frame; true = snap the prediction to the host now. */
  check(host: Vec3, dt: number): boolean {
    if (!this.hist.length) return false;
    if (this.error(host) > this.maxM) this.bad += dt; else this.bad = 0;
    if (this.bad >= this.holdS) { this.reset(); return true; }
    return false;
  }

  reset(): void { this.hist.length = 0; this.bad = 0; }
}
