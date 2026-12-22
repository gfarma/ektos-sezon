// Typed access to the configs the Sim reads. Numbers live in the JSON; this file only shapes them.
import { TUNING, MONSTERS, KIT, PROPS } from '../core/config';
import objectivesJson from '../config/objectives.json';
import directorJson from '../config/director.json';
import clientJson from '../config/client.json';
import huntJson from '../config/hunt.json';
import unlocksJson from '../config/unlocks.json';
import type { MonsterKind } from './types';

export { TUNING, KIT, PROPS };
export const OBJECTIVES = objectivesJson;
export const DIRECTOR = directorJson;
export const AI = directorJson.ai;
export const RULES = objectivesJson.rules;
/** The camcorder frame scored by the host. The vertical FOV is the client's own camera.fovCamcorder (one value drives
 *  what the player sees and what the Sim scores); aspect/range/LOS slack are objectives.json camcorder. */
export const CAMCORDER = { ...objectivesJson.camcorder, fovDeg: clientJson.camera.fovCamcorder };
/** A hidden player's camcorder (objectives.json hideView): the client's overlay per hide kind (overlay coordinates), the
 *  openings of the hiding furniture per prop kind (prop-local boxes [x0, y0, z0, x1, y1, z1]). */
export const HIDE_VIEW = objectivesJson.hideView as unknown as {
  openTolM: number; overlayFit: number; defaultOverlay: string;
  overlays: Record<string, { base: 'open' | 'opaque'; rects: number[][]; ellipses?: number[][] }>;
  props: Record<string, number[][]>;
};
/** Eye height of a downed survivor: the client's downed camera (client.json downed.eyeY), for filming while down. */
export const DOWNED_EYE_Y = clientJson.downed.eyeY;
/** Hunt mode: abilities, cooldowns, radii (src/config/hunt.json). */
export const HUNT = huntJson;
export const STATUE = directorJson.statue;
export const MIMIC = directorJson.mimic;

/** A hunter-brain encounter (director.json encounter, DECISIONS 17): the spotted moment, the approach, the chase, the
 *  catch rule. byMonster.<kind> overrides fields for one kind and may add sightCapM / lens. */
export interface LensConfig { headDegPerS: number; lensVanishS: number; closerM: Range; minDistM: number; everyS: number; tries: number }
export interface EncounterConfig {
  spotHoldS: Range; reSpotHoldS: number; rewarnAfterS: number; stalkS: Range; approachSpeedMult: number; approachStopM: number;
  litHoldsStill: boolean; stalkLoseS: number; hushLeadS: number; hushS: number; lungeMinChaseS: number; windupS: number;
  loseTrackS: number; chaseSpeedMult: number; catchWarnS: number; seenS: number; seenWindowS: number; ignoredWarnS: number;
  screenVFovDeg: number; screenAspect: number; catchFrontDeg: number; doorFreshS: number; doorBlockedS: Range;
  wakeMinM: number; wakeTries: number; wakeCalmS: number; wakeCalmNearM: number; breatherS: number; breatherNearM: number;
  sightCapM?: number; lens?: LensConfig;
}
const ENCOUNTER_BASE = (() => { const { _doc: _d, byMonster: _b, coop: _c, ...rest } = directorJson.encounter; void _d; void _b; void _c; return rest as unknown as EncounterConfig; })();
/** The encounter numbers of one monster kind: director.json encounter, its coop block on top with more than one survivor
 *  (a group warns each other: a shorter middle), then the kind's byMonster entry. */
export function encounterConfig(kind: MonsterKind, coop = false): EncounterConfig {
  const over = (directorJson.encounter.byMonster as unknown as Record<string, Partial<EncounterConfig>>)[kind] ?? {};
  const group = coop ? (directorJson.encounter.coop as unknown as Partial<EncounterConfig>) : {};
  return { ...ENCOUNTER_BASE, ...group, ...over };
}
export const REEL = objectivesJson.reel;
export const SCORING = objectivesJson.scoring;

export interface AbilityConfig {
  cooldownS: number; announce: 'all' | 'hunter'; aimMaxM?: number; radiusM?: number; durationS?: number; rangeM?: number;
  frontDeg?: number; lockS?: number; flickerS?: number; searchRadiusM?: number; minSurvivorDistM?: number; tries?: number;
  prints?: number; spacingM?: number; stepS?: number; kinds?: string[]; rewindS?: number;
}
export function abilityConfig(id: string): AbilityConfig | null {
  return (HUNT.abilities as Record<string, AbilityConfig>)[id] ?? null;
}
/** Ability ids a monster kind may use in hunt mode (monsters.json hunt.abilities + hunt.json alwaysAllowed/extraAbilities). */
export function huntAbilities(kind: MonsterKind): string[] {
  const extra = (HUNT.extraAbilities as Record<string, string[]>)[kind] ?? [];
  return [...new Set([...HUNT.alwaysAllowed, ...monsterConfig(kind).hunt.abilities, ...extra])].sort();
}

// ───────────────────────────── gear (unlocks.json) ─────────────────────────────

/**
 * Tuning numbers the Sim multiplies per player when gear maps an effect to them (unlocks.json effectTargets). Any
 * other target (flashlight intensity, ...) is presentation and the client's. A path listed here is read through
 * gearMult(p, path) where the Sim uses that number.
 */
export const SIM_GEAR_PATHS = [
  'equipment.flashBatterySeconds', 'equipment.camBatterySeconds', 'equipment.flashlight.distance',
  'noise.step_sneak', 'noise.step_walk', 'noise.step_run', 'player.staminaRunDrain',
  'revive.bleedoutSeconds', 'revive.hitsPerDown',
] as const;
export type GearPath = typeof SIM_GEAR_PATHS[number];
interface GearDef { id: string; effects: Record<string, number> }
const GEAR = (unlocksJson as unknown as { gear: GearDef[]; effectTargets: Record<string, string[]>; gearSlots: number });

/** Per-path multipliers for a roster's gear ids: product over the first gearSlots known, distinct gear items. */
export function gearMultipliers(gearIds: readonly string[] | undefined): { mult: Record<string, number>; used: string[]; ignored: string[] } {
  const mult: Record<string, number> = {};
  const used: string[] = [], ignored: string[] = [];
  const seen = new Set<string>();
  for (const id of gearIds ?? []) {
    const g = GEAR.gear.find((q) => q.id === id);
    if (!g || seen.has(id) || used.length >= GEAR.gearSlots) { ignored.push(String(id)); continue; }
    seen.add(id);
    used.push(id);
    for (const eff of Object.keys(g.effects).sort()) {
      const v = g.effects[eff];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
      for (const path of GEAR.effectTargets[eff] ?? []) mult[path] = (mult[path] ?? 1) * v;
    }
  }
  return { mult, used, ignored };
}
/** Effects (unlocks.json gear effect names) whose every target the Sim applies. */
export function simGearEffects(): string[] {
  return Object.keys(GEAR.effectTargets).sort().filter((e) => GEAR.effectTargets[e].every((p) => (SIM_GEAR_PATHS as readonly string[]).includes(p)));
}

export type Range = [number, number];

export interface MonsterSpeed { patrol: number; investigate: number; stalk: number; chase: number; search: number; lunge: number; turnRateDeg: number }
export interface MonsterSenses {
  hearing: number; sightFovDeg: number; sightRange: number; peripheralFovDeg: number; peripheralRange: number;
  noticeGainPerS: number; noticeDecayPerS: number; chaseThreshold: number; stalkThreshold: number;
}
/** Hunter behaviour. Every field is required by the hunter brain (validated at construction). */
export interface HunterBehaviour {
  stillChance: number; stillS: Range; burstS: Range; headLag: number; twitchChance: number;
  investigateWaitS: Range; stalkDistM: Range; stalkS: Range; chaseLoseS: number; lungeRangeM: number; lungeCooldownS: number;
  searchS: number; searchSpots: number; doorOpenS: number; soloAggression: number; closingSpeedMult: number; memoryWeight: number;
}
export interface MonsterConfig {
  brain: string; count: number; height: number; radius: number; visibleTo: string; camcorderLayer?: string;
  speed: MonsterSpeed; senses: MonsterSenses;
  behaviour: Partial<HunterBehaviour> & {
    soloAggression: number; closingSpeedMult: number; wetFootprints?: boolean;
    observedFreeze?: boolean; observerRangeM?: number; repositionWhenUnseenS?: Range; catchOnlyUnseen?: boolean;
    fakePings?: boolean; fakePingEveryS?: Range; joinGroupChance?: number; mimicSteps?: boolean;
  };
  hunt: { speedMult: number; sightRange: number; abilities: string[] };
}

export function monsterConfig(kind: MonsterKind): MonsterConfig {
  const m = (MONSTERS as unknown as Record<string, MonsterConfig>)[kind];
  if (!m) throw new Error(`unknown monster kind: ${kind}`);
  return m;
}

export function monsterKinds(): MonsterKind[] {
  return Object.keys(MONSTERS).filter((k) => !k.startsWith('_')).sort() as MonsterKind[];
}

export const HUNTER_FIELDS: Array<keyof HunterBehaviour> = [
  'stillChance', 'stillS', 'burstS', 'headLag', 'twitchChance', 'investigateWaitS', 'stalkDistM', 'stalkS', 'chaseLoseS',
  'lungeRangeM', 'lungeCooldownS', 'searchS', 'searchSpots', 'doorOpenS', 'soloAggression', 'closingSpeedMult', 'memoryWeight',
];

export function hunterBehaviour(kind: MonsterKind): HunterBehaviour {
  const b = monsterConfig(kind).behaviour as Record<string, unknown>;
  const missing = HUNTER_FIELDS.filter((f) => b[f] === undefined);
  if (missing.length) throw new Error(`monsters.json ${kind}.behaviour misses hunter fields: ${missing.join(', ')}`);
  return b as unknown as HunterBehaviour;
}

export type NoiseRadii = typeof TUNING.noise;
export function noiseRadius(kind: string): number {
  const r = (TUNING.noise as Record<string, number>)[kind];
  return typeof r === 'number' ? r : 0;
}

export type ScareKindConfig = {
  weight: number; cooldownS: number; minDistM: number; maxDistM: number; jump: boolean; fake: boolean;
  to: 'all' | 'player'; phases: string[]; target: string; effect: string; needLOS?: boolean;
  durationS?: number[]; params?: Record<string, number[]>;
};
const SCARE_KINDS: ReadonlyArray<[string, ScareKindConfig]> = (() => {
  const k = DIRECTOR.scares.kinds as unknown as Record<string, ScareKindConfig>;
  return Object.keys(k).sort().map((name): [string, ScareKindConfig] => [name, k[name]]);
})();
/** Scare kinds sorted by name (computed once: config is static). */
export function scareKinds(): ReadonlyArray<[string, ScareKindConfig]> { return SCARE_KINDS; }
