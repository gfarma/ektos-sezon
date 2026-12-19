// Test level factory: the hand-made fixture with the grid doubles, or (when present and compiling) the real level.
import type { SimLevel } from '../state';
import type { FloorId, MonsterKind } from '../types';
import { makeFixtureLayout, type FixtureOptions } from './fixture';
import { GridCollision } from './gridcollision';
import { GridNav } from './gridnav';

export function fixtureLevel(opts: FixtureOptions = {}): SimLevel {
  const layout = makeFixtureLayout(opts);
  const collision = new GridCollision(layout);
  const nav = new GridNav(layout, collision);
  return { layout, collision, nav };
}

/**
 * The real level (src/level/generator|collision|navgrid), loaded dynamically so tests still run before the level
 * workstream lands. Returns null (and the reason) when the modules are missing or throw. monster: the round's monster
 * (generateLevel GenOptions.monster: its dressing props are left out, as on the host and every client).
 */
export async function realLevel(floor: FloorId, seed: number, monster?: MonsterKind): Promise<{ level: SimLevel | null; reason: string }> {
  const base = '../../level/';
  try {
    const gen = await import(/* @vite-ignore */ `${base}generator`);
    const col = await import(/* @vite-ignore */ `${base}collision`);
    const nav = await import(/* @vite-ignore */ `${base}navgrid`);
    const layout = gen.generateLevel(floor, seed, { monster });
    const collision = col.CollisionWorld.fromLayout(layout);
    const navGrid = nav.NavGrid.fromLayout(layout, collision);
    return { level: { layout, collision, nav: navGrid }, reason: 'ok' };
  } catch (e) {
    return { level: null, reason: (e as Error).message.split('\n')[0] };
  }
}
