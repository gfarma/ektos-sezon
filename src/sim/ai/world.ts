// What a monster brain may see of the round and what it may change. Implemented by the Sim.
// Brains never touch Sim internals directly: every effect goes through these calls, so the Sim keeps the rules.
import type { LevelLayout } from '../../level/layout';
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type {
  AIMemory, EntityId, Gait, MonsterAIState, MonsterKind, MonsterPose, MonsterSnap, PlayerId, PlayerLife, RoundPhase, Stance, Vec3,
} from '../types';
import type { DoorRuntime, HideRuntime, NoiseRec } from '../state';
import type { HearResult } from '../noise';

export interface SurvivorView {
  id: PlayerId;
  pos: Vec3; eye: Vec3; chest: Vec3; head: Vec3;
  yaw: number; pitch: number;
  life: PlayerLife; hiddenIn: EntityId | null; stance: Stance; gait: Gait; moving: boolean;
  flashlight: boolean; camcorder: boolean; lit: boolean; graceT: number; draggedBy: EntityId | null;
}

export interface HeardNoise { noise: NoiseRec; hear: HearResult }
/** Patrol hint: node weight x (1 + weight * f), f = exp(-d/scaleM) toward, clamp(d/scaleM) away.
 *  radiusM > 0 (toward): only nodes within radiusM of pos are candidates (the director's strike). */
export interface MonsterHint { mode: 'toward' | 'away'; pos: Vec3; weight: number; scaleM: number; radiusM: number }

export interface AIWorld {
  readonly time: number;
  readonly phase: RoundPhase;
  readonly closing: boolean;
  readonly solo: boolean;
  readonly layout: LevelLayout;
  readonly collision: ICollisionWorld;
  readonly nav: INavGrid;
  readonly memory: AIMemory;
  survivors(): readonly SurvivorView[];
  doors(): readonly DoorRuntime[];
  hideSpots(): readonly HideRuntime[];
  /** Director pacing hint for patrol choices (never affects senses). */
  hint(): MonsterHint | null;
  /** Shot "monster_in_room" not done yet: the room the monster should visit. due = the director calls a visit now
   *  (timed, or a survivor waits near the room): the patrol goes there next. */
  roomBias(): { room: string; pos: Vec3; due: boolean } | null;
  /** The monster reached the shot room (any visit, called or not): the director schedules the next call. */
  roomVisited(): void;

  openDoor(id: EntityId, by: EntityId): void;
  /** Catch a survivor (also a hidden one: the Sim pulls them out). Returns false if the rules refuse it. */
  catchPlayer(pid: PlayerId, by: EntityId): boolean;
  startDrag(pid: PlayerId, by: EntityId): void;
  moveDragged(pid: PlayerId, pos: Vec3): void;
  endDrag(pid: PlayerId, by: EntityId): void;
  /** The monster opens a hide spot (presentation event). Returns the occupant, if any. */
  openHideSpot(hideId: EntityId, by: EntityId): PlayerId | null;
}

export interface MonsterDebug {
  id: EntityId; kind: MonsterKind; brain: string;
  ai: MonsterAIState; pose: MonsterPose; pos: Vec3; yaw: number; headYaw: number;
  targetId: PlayerId | null; goal: Vec3 | null; path: Vec3[];
  notice: Record<PlayerId, number>;
  sight: Record<PlayerId, { visible: boolean; dist: number; effRange: number; peripheral: boolean }>;
  senses: { fovDeg: number; range: number; peripheralFovDeg: number; peripheralRange: number; hearing: number };
  lastKnown: Record<PlayerId, { pos: Vec3; t: number }>;
  heard: Array<{ t: number; kind: string; src: string; loudness: number; route: string }>;
  motion: string; stateT: number;
  detail: Record<string, unknown>;
}

export interface MonsterBrain {
  readonly id: EntityId;
  readonly kind: MonsterKind;
  readonly brainName: string;
  pos: Vec3;
  yaw: number;
  controlledBy: PlayerId | null;
  readonly ai: MonsterAIState;
  readonly dragging: PlayerId | null;
  hearingMult(w: AIWorld): number;
  update(w: AIWorld, dt: number, heard: readonly HeardNoise[]): void;
  onHideEnter(w: AIWorld, pid: PlayerId, hideId: EntityId): void;
  onHideExit(pid: PlayerId, hideId: EntityId): void;
  /** A survivor left the round or escaped: forget them. */
  forget(pid: PlayerId): void;
  /** Hunt mode: the monster player's intent drives the body. */
  setControlled(pos: Vec3, yaw: number, pitch: number, moving: boolean, running: boolean): void;
  snapshot(): MonsterSnap;
  debug(): MonsterDebug;
}
