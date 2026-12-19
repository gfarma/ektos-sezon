// Gear the client draws (BRIEF unlocks; unlocks.json gear effects): the beam of a flashlight carried with
// strong_flashlight is brighter and reaches further. The numbers come from the same product the Sim takes over a
// roster entry's gear (sim/params.ts gearMultipliers: the first gearSlots known, distinct items), read at the tuning
// paths unlocks.json effectTargets maps flashIntensityMult / flashRangeMult to. Pure.
import { gearMultipliers } from '../sim/params';

export interface FlashGear {
  /** beam brightness multiplier (1 = plain flashlight) */
  intensityMult: number;
  /** beam reach multiplier (the Sim reads the same number for what the beam reveals) */
  rangeMult: number;
}

/**
 * The beam multipliers of a flashlight carried with `gear`. `remote`: the light of another player as this client
 * draws it (its base brightness is tuning equipment.flashlight.remoteIntensity, multiplied by that path's factor).
 */
export function flashGear(gear: readonly string[] | undefined, remote: boolean): FlashGear {
  const m = gearMultipliers(gear).mult;
  const intensityPath = remote ? 'equipment.flashlight.remoteIntensity' : 'equipment.flashlight.intensity';
  return { intensityMult: m[intensityPath] ?? 1, rangeMult: m['equipment.flashlight.distance'] ?? 1 };
}

