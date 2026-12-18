// Cross-module contract: the pure level services the Sim and the client both use.
// Implemented by level/collision.ts (CollisionWorld) and level/navgrid.ts (NavGrid). No three.js rendering here.

import type { Rng } from '../core/rng';
import type { EntityId, Vec3 } from '../sim/types';

export interface RayHit {
  dist: number;
  point: Vec3;
  normal: Vec3;
}

export interface CapsuleMoveResult {
  pos: Vec3; // new feet position
  grounded: boolean;
  blocked: boolean; // the requested move was (partly) cancelled by geometry
}

export interface ICollisionWorld {
  /** Move a vertical capsule (feet at pos, given radius/height) by delta, sliding along walls, props and closed doors. */
  moveCapsule(pos: Vec3, delta: Vec3, radius: number, height: number): CapsuleMoveResult;
  /** true if a capsule at pos overlaps solid geometry (the host validates client positions with this). */
  overlapsCapsule(pos: Vec3, radius: number, height: number): boolean;
  /** Clear straight line between two points (walls, closed doors, solid props block). */
  lineOfSight(a: Vec3, b: Vec3): boolean;
  raycast(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null;
  /** Number of solid surfaces (walls/closed doors) crossed between a and b, capped at max (default 4). Audio + noise. */
  occluders(a: Vec3, b: Vec3, max?: number): number;
  /** Doors are dynamic colliders: open doors do not block. */
  setDoorOpen(id: EntityId, open: boolean): void;
}

export interface INavGrid {
  /** grid resolution in metres */
  readonly res: number;
  /** Smoothed world-space path (feet height), or null if unreachable. Locked doors block unless allowLocked. */
  findPath(from: Vec3, to: Vec3, opts?: { allowLocked?: boolean; maxExpand?: number }): Vec3[] | null;
  /** Walking distance in metres along the grid, Infinity if unreachable. */
  pathDistance(from: Vec3, to: Vec3): number;
  nearestWalkable(p: Vec3): Vec3;
  isWalkable(p: Vec3): boolean;
  randomPoint(rng: Rng, filter?: (p: Vec3, zone: string, room: string) => boolean, opts?: { includeLocked?: boolean }): Vec3;
  zoneAt(p: Vec3): { zone: string; room: string } | null;
  setDoorState(id: EntityId, open: boolean, locked: boolean): void;
}
