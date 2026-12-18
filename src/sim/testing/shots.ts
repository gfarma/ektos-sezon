// Test helper: force the round's shot to a given kind (and target), as chooseObjective would have set it.
import type { ShotKind } from '../types';
import type { SimCore } from '../simcore';
import { SHOT_CFG, findShotTargets, type ShotTarget } from '../objective';

export function forceShot(sim: SimCore, kind: ShotKind, target?: ShotTarget): ShotTarget {
  const c = SHOT_CFG[kind];
  if (!c) throw new Error(`unknown shot ${kind}`);
  let targets = findShotTargets(c.target, sim);
  if (c.zones) targets = targets.filter((t) => t.zone !== null && c.zones!.includes(t.zone));
  const t = target ?? targets[0];
  if (!t) throw new Error(`no ${c.target} target for ${kind} in this layout`);
  const seconds = c.params.seconds?.[0] ?? 2;
  const dist = c.params.dist ? c.params.dist[1] : null;
  const params: Record<string, string | number> = { seconds };
  if (dist !== null) params.dist = dist;
  if (t.label) params.room = t.label;
  if (t.id) params.target = t.id;
  if (t.zone) params.zone = t.zone;
  const o = sim.objective;
  o.state.shot = { kind, params, progress: 0, done: false, by: null };
  o.target = t;
  o.holdS = seconds;
  o.distM = dist;
  o.hold = {};
  o.activeUntil = -Infinity;
  return t;
}
