// Monster presence → the amount of the tape distortion (PostChain.setThreat). Pure (no three.js): unit-tested in
// threat.test.ts.
//
// Fairness (wave-3 playtest: the static worked as radar through walls and buried the monster when it was finally in
// view): the distortion is a warning about what you can SEE, not a wall-hack.
//   - with a clear line (visible 1) it builds from startM to its full value at fullM, quickly (risePerS);
//   - with no line of sight (visible 0) it never goes over noLosMax, starts only inside noLosStartM and builds
//     slowly (noLosRisePerS): a faint unease, never a direction finder;
//   - it falls at fallPerS.
// The amount is the same 0..1 as PostChain.setProximity (the post chain curves it with post.proximity.curve), and the
// post chain keeps the centre of the screen clean whatever the amount (post.proximity.centre).
import RCFG from './render.json';

export interface ThreatCfg {
  startM: number;
  fullM: number;
  noLosStartM: number;
  noLosMax: number;
  risePerS: number;
  noLosRisePerS: number;
  fallPerS: number;
}

export const THREAT: Readonly<ThreatCfg> = RCFG.post.proximity.threat;

function closeness(distM: number, startM: number, fullM: number): number {
  if (!Number.isFinite(distM)) return 0;
  const x = (startM - distM) / Math.max(1e-6, startM - fullM);
  const u = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return u * u * (3 - 2 * u);
}

/** The amount the distortion heads for: distance to the monster's head (m, Infinity = none) and visibility 0..1. */
export function threatTarget(distM: number, visible01: number, c: ThreatCfg = THREAT): number {
  const v = visible01 <= 0 ? 0 : visible01 >= 1 ? 1 : visible01;
  const seen = closeness(distM, c.startM, c.fullM);
  const hidden = c.noLosMax * closeness(distM, c.noLosStartM, c.fullM);
  return v * Math.max(seen, hidden) + (1 - v) * hidden;
}

/** One step of the eased amount toward threatTarget(): rises at risePerS when seen (noLosRisePerS when not), falls at
 *  fallPerS; never above noLosMax while unseen. */
export function stepThreat(cur: number, distM: number, visible01: number, dt: number, c: ThreatCfg = THREAT): number {
  const target = threatTarget(distM, visible01, c);
  const v = visible01 <= 0 ? 0 : visible01 >= 1 ? 1 : visible01;
  if (target >= cur) {
    const rate = c.noLosRisePerS + (c.risePerS - c.noLosRisePerS) * v;
    return Math.min(target, cur + rate * Math.max(0, dt));
  }
  return Math.max(target, cur - c.fallPerS * Math.max(0, dt));
}
