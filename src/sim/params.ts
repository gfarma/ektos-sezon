// Typed access to the configs the Sim reads. Numbers live in the JSON; this file only shapes them.
import { TUNING, MONSTERS, KIT, PROPS } from '../core/config';
import objectivesJson from '../config/objectives.json';
import directorJson from '../config/director.json';
import clientJson from '../config/client.json';
import type { MonsterKind } from './types';

export { TUNING, KIT, PROPS };
export const OBJECTIVES = objectivesJson;
export const DIRECTOR = directorJson;
export const AI = directorJson.ai;
export const RULES = objectivesJson.rules;
/** The camcorder frame scored by the host. The vertical FOV is the client's own camera.fovCamcorder (one value drives
 *  what the player sees and what the Sim scores); aspect/range/LOS slack are objectives.json camcorder. */
export const CAMCORDER = { ...objectivesJson.camcorder, fovDeg: clientJson.camera.fovCamcorder };
/** Eye height of a downed survivor: the client's downed camera (client.json downed.eyeY), for filming while down. */
export const DOWNED_EYE_Y = clientJson.downed.eyeY;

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
  brain: string; count: number; height: number; radius: number; visibleTo: string;
  speed: MonsterSpeed; senses: MonsterSenses;
  behaviour: Partial<HunterBehaviour> & { soloAggression: number; closingSpeedMult: number };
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
