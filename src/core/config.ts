// Typed access to the JSON configs. Types are inferred from the JSON itself (single source).
import tuningJson from '../config/tuning.json';
import kitJson from '../config/kit.json';
import propsJson from '../config/props.json';
import monstersJson from '../config/monsters.json';
import qualityJson from '../config/quality.json';
import controlsJson from '../config/controls.json';

export const TUNING = tuningJson;
export type Tuning = typeof tuningJson;
export const KIT = kitJson;
export type Kit = typeof kitJson;
export const PROPS = propsJson;
export type PropsConfig = typeof propsJson;
export type PropKind = keyof typeof propsJson.props;
export type PropDefConfig = {
  node: string; size: number[]; placement: string; mats: string[]; col?: number[][]; mount?: number;
  hide?: { kind: string; eye: number[]; yaw: number; exit: number[] }; interact?: number[]; lightAnchor?: number[];
};
export function propConfig(kind: string): PropDefConfig {
  const p = (propsJson.props as Record<string, PropDefConfig>)[kind];
  if (!p) throw new Error(`unknown prop kind: ${kind}`);
  return p;
}
export const MONSTERS = monstersJson;
export const QUALITY = qualityJson;
export type QualityId = 'low' | 'medium' | 'high';
export type QualityPreset = typeof qualityJson.low;
export const CONTROLS = controlsJson;
