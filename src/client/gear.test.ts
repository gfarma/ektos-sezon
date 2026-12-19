// The beam the client draws for a gear set is the Sim's own product of the gear effects (one source: unlocks.json).
import { describe, expect, it } from 'vitest';
import unlocks from '../config/unlocks.json';
import { flashGear } from './gear';

interface Gear { id: string; effects: Record<string, number> }
const GEAR = (unlocks as unknown as { gear: Gear[]; gearSlots: number }).gear;
const strong = GEAR.find((g) => g.id === 'strong_flashlight')!;

describe('flashlight gear (client beam)', () => {
  it('no gear, or gear that does not touch the beam: the plain flashlight', () => {
    expect(flashGear([], false)).toEqual({ intensityMult: 1, rangeMult: 1 });
    expect(flashGear(undefined, true)).toEqual({ intensityMult: 1, rangeMult: 1 });
    const other = GEAR.find((g) => !('flashIntensityMult' in g.effects) && !('flashRangeMult' in g.effects))!;
    expect(flashGear([other.id], false)).toEqual({ intensityMult: 1, rangeMult: 1 });
  });

  it('strong_flashlight: brighter and longer, local and remote alike, by unlocks.json numbers', () => {
    expect(strong.effects.flashIntensityMult).toBeGreaterThan(1);
    expect(strong.effects.flashRangeMult).toBeGreaterThan(1);
    const want = { intensityMult: strong.effects.flashIntensityMult, rangeMult: strong.effects.flashRangeMult };
    expect(flashGear(['strong_flashlight'], false)).toEqual(want);
    expect(flashGear(['strong_flashlight'], true)).toEqual(want);
  });

  it('the Sim\'s gear rules hold: unknown ids ignored, a duplicate counts once, beyond gearSlots is cut', () => {
    const want = flashGear(['strong_flashlight'], false);
    expect(flashGear(['nope', 'strong_flashlight'], false)).toEqual(want);
    expect(flashGear(['strong_flashlight', 'strong_flashlight'], false)).toEqual(want);
    const slots = (unlocks as unknown as { gearSlots: number }).gearSlots;
    const fill = GEAR.filter((g) => g.id !== 'strong_flashlight').slice(0, slots).map((g) => g.id);
    expect(fill.length).toBe(slots);
    // planted: the strong flashlight past the last slot does nothing
    expect(flashGear([...fill, 'strong_flashlight'], false)).toEqual({ intensityMult: 1, rangeMult: 1 });
  });
});
