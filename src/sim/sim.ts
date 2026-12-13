// class Sim (docs/API.md): the host-authoritative round. Builds the real level from the round seed
// (generateLevel -> CollisionWorld -> NavGrid) and runs SimCore on it. Tests inject a level through opts.level.
import { generateLevel } from '../level/generator';
import { CollisionWorld } from '../level/collision';
import { NavGrid } from '../level/navgrid';
import type { RoundStart } from './types';
import { SimCore, type SimFlags, type SimOptions } from './simcore';
import type { SimLevel } from './state';

export type { SimDebug, SimFlags, SimOptions, OutEvent, EventTarget, NoiseDebug } from './simcore';
export type { SimLevel } from './state';

/** Build the real level for a round start (deterministic from floor + seed). */
export function buildLevel(start: Pick<RoundStart, 'floor' | 'seed'>): SimLevel {
  const layout = generateLevel(start.floor, start.seed);
  const collision = CollisionWorld.fromLayout(layout);
  const nav = NavGrid.fromLayout(layout, collision);
  return { layout, collision, nav };
}

export class Sim extends SimCore {
  constructor(opts: SimOptions & { flags?: SimFlags }) {
    super({ ...opts, level: opts.level ?? buildLevel(opts.start) });
  }
}
