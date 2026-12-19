// Internal runtime state of a round (host only). Plain data + small helpers shared by the Sim, the AI and the director.
import type { DoorDef, HideSpotDef, ItemSpawnDef, LevelLayout, LightDef } from '../level/layout';
import type { ICollisionWorld, INavGrid } from '../level/api';
import type {
  EntityId, Gait, ItemKind, LightMode, NoiseKind, PlayerId, PlayerLife, PlayerRoundStats, Role, Stance, Vec3,
} from './types';
import { KIT } from './params';
import { segmentsCross2D } from './geom';

export interface SimLevel { layout: LevelLayout; collision: ICollisionWorld; nav: INavGrid }

export interface PlayerState {
  id: PlayerId; name: string; role: Role; slot: number;
  pos: Vec3; yaw: number; pitch: number; stance: Stance; gait: Gait;
  flashlight: boolean; camcorder: boolean; holdBreath: boolean;
  life: PlayerLife; hiddenIn: EntityId | null; carrying: EntityId[];
  flashBattery: number; camBattery: number; stamina: number; sinceStaminaUse: number; exhausted: boolean;
  /** Distance since the last footstep (m). */
  stepDist: number; breathT: number;
  /** Distance accepted from intents since the last step(), and the per-tick history over RULES.speedWindowS. */
  tickMoved: number; moveHist: number[]; moveHistI: number;
  /** View yaw per tick over director.json statue.turnWindowS (ring) and the turn rate it gives (rad/s): the statue
   *  rule looks ahead along a turn. */
  yawHist: number[]; yawHistI: number; yawRate: number;
  /** Feet positions per tick over hunt.json abilities.grab.rewindS (ring; hunt mode only): the hunter's grab is lag
   *  compensated (the monster player sees survivors net.interpDelayMs late). */
  posHist: Array<{ t: number; pos: Vec3 }>; posHistI: number;
  moveBudget: number; speed: number; moving: boolean; lastIntentT: number; intentSeq: number;
  reviveProgress: number; reviveNeeded: number; bleedout: number; downs: number; sinceHit: number;
  graceT: number; lastHitAt: Record<PlayerId, number>; pingAt: number;
  draggedBy: EntityId | null; lit: boolean; connected: boolean;
  stats: PlayerRoundStats;
  aliveT: number;
  /** Gear: multiplier per tuning path (params.SIM_GEAR_PATHS), 1 when absent. */
  gear: Record<string, number>;
  /** The flashlight flickers until this time (the Clerk's bell in hunt mode), whatever the battery. */
  flickerUntil: number;
  /** The flashlight was on when it went into hiding (hiding turns it off; it comes back on leaving). */
  flashBeforeHide: boolean;
  /** The 'battery_low' warning went out for the current flicker threshold crossing (re-armed above it). */
  lowBatteryWarned: boolean;
  /** Its game has loaded the round (first intent, or Sim.markLoaded): the round clock waits for everyone. */
  loaded: boolean;
}

/** The player's value of a tuning number after gear (unlocks.json effectTargets). */
export function gearMult(p: Pick<PlayerState, 'gear'>, path: string): number {
  const m = p.gear[path];
  return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : 1;
}

/** changedAt: sim time of the last open/close (a door shut in a monster's face holds it longer, director.json encounter). */
export interface DoorRuntime { def: DoorDef; open: boolean; locked: boolean; by: string | null; a: Vec3; b: Vec3; changedAt?: number }
export interface ItemRuntime { def: ItemSpawnDef; kind: ItemKind; pos: Vec3; heldBy: PlayerId | null; used: boolean; real: boolean }
export interface LightRuntime { def: LightDef; mode: LightMode; working: boolean; restoreAt: number; restoreMode: LightMode | null }
export interface HideRuntime { def: HideSpotDef; occupant: PlayerId | null }

export interface NoiseRec { id: number; t: number; pos: Vec3; radius: number; kind: NoiseKind; src: string }

/** Doorway segment of a door in XZ (the closed leaf), derived from its owner cell side and kit widths. */
export function doorSegment(d: DoorDef): { a: Vec3; b: Vec3 } {
  const w = (d.kind === 'double' ? KIT.doubleDoorW : KIT.doorW) / 2;
  const along = d.side === 0 || d.side === 2; // N/S edge runs along X
  return along
    ? { a: { x: d.pos.x - w, y: 0, z: d.pos.z }, b: { x: d.pos.x + w, y: 0, z: d.pos.z } }
    : { a: { x: d.pos.x, y: 0, z: d.pos.z - w }, b: { x: d.pos.x, y: 0, z: d.pos.z + w } };
}

export function makeDoor(def: DoorDef): DoorRuntime {
  const s = doorSegment(def);
  return { def, open: def.openAtStart, locked: def.lockedAtStart, by: null, a: s.a, b: s.b };
}

/** Closed doors whose leaf the straight segment a→b crosses (XZ). */
export function closedDoorsCrossed(doors: readonly DoorRuntime[], a: Vec3, b: Vec3): number {
  let n = 0;
  for (const d of doors) if (!d.open && segmentsCross2D(a, b, d.a, d.b)) n++;
  return n;
}

export function closedDoorsOnPath(doors: readonly DoorRuntime[], from: Vec3, path: readonly Vec3[]): number {
  let n = 0, prev = from;
  for (const p of path) { n += closedDoorsCrossed(doors, prev, p); prev = p; }
  return n;
}

export function emptyStats(): PlayerRoundStats {
  return { shots: 0, downs: 0, revives: 0, timeAlive: 0, escaped: false, points: 0, itemsDelivered: 0 };
}
