// World effects the client feeds from host events, on render's fixed pools (created at round start, compiled by the
// prewarm: nothing appears mid-round): hunt-mode noise rings (render NoiseRings: every 'noise' event the monster
// player hears, on LAYER.HUNTER_ONLY) and the Lady at the Pool's wet footprints (render DecalPool, look 'wet', fed by
// GameEvent scare kind 'wet_print').
import type * as THREE from 'three';
import type { Vec3 } from '../sim/types';
import { NoiseRings } from '../render/noiseRings';
import { DecalPool } from '../render/decals';
import { CLIENT } from './config';

export interface NoiseRingsLike {
  add(pos: Vec3, radius: number, kind: string): void;
  update(dt: number): void;
  /** rings showing now */
  count(): number;
  dispose(): void;
}

export interface DecalsLike {
  /** a footprint under a foot at `pos` (already offset by the Sim), facing `yaw` (0 = toward -Z), side -1 left / +1 right */
  add(pos: Vec3, yaw: number, side: number): void;
  update(dt: number): void;
  count(): number;
  /** lowest decal height drawn (floor rule checks) */
  lowestY(): number;
  dispose(): void;
}

const W = CLIENT.wetPrints;

/** The monster player's noise rings (one draw call, added to the round scene). */
export function createNoiseRings(scene: THREE.Scene): NoiseRingsLike {
  const n = new NoiseRings();
  scene.add(n.mesh);
  return {
    add: (p, r, k) => n.add(p, r, k),
    update: (dt) => n.update(dt),
    count: () => n.live,
    dispose: () => n.dispose(),
  };
}

/** Wet footprints (everyone sees them: the prints give the camcorder-only Lady away). */
export function createWetPrints(scene: THREE.Scene): DecalsLike {
  const d = new DecalPool(W.look);
  scene.add(d.mesh);
  let low = Infinity;
  return {
    add: (p, yaw, side) => {
      // nothing under the floor: a print lies on the floor of the place it is in (the pool basin is never walked)
      const y = Math.max(0, p.y);
      low = Math.min(low, y);
      d.add(W.decal, { x: p.x, y, z: p.z }, { x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) }, undefined, side < 0);
    },
    update: (dt) => d.update(dt),
    count: () => d.live,
    lowestY: () => low,
    dispose: () => d.dispose(),
  };
}
