// What a monster brain may see of the round and what it may change. Implemented by the Sim.
// Brains never touch Sim internals directly: every effect goes through these calls, so the Sim keeps the rules.
import type { LevelLayout } from '../../level/layout';
import type { ICollisionWorld, INavGrid } from '../../level/api';
import type {
  AIMemory, EntityId, Gait, MonsterAIState, MonsterKind, MonsterPose, MonsterSnap, PingKind, PlayerId, PlayerLife, RosterEntry, RoundPhase,
  Stance, Vec3,
} from '../types';
import type { DoorRuntime, HideRuntime, LightRuntime, NoiseRec } from '../state';
import type { HearResult } from '../noise';
import type { HideFrame } from '../camview';

export interface SurvivorView {
  id: PlayerId;
  pos: Vec3; eye: Vec3; chest: Vec3; head: Vec3;
  yaw: number; pitch: number;
  life: PlayerLife; hiddenIn: EntityId | null; stance: Stance; gait: Gait; moving: boolean;
  flashlight: boolean; camcorder: boolean; lit: boolean; graceT: number; draggedBy: EntityId | null;
  /** The flashlight's reach for this player (tuning flashlight.distance x gear). */
  flashRangeM: number;
  /** How fast the view turns (rad/s, signed like yaw), measured over director.json statue.turnWindowS. */
  yawRate: number;
  /** Hidden: the furniture the eye looks out of (camview HideFrame: its collision boxes, openings, the client's
   *  overlay). The camcorder films through all of it; an observer's eye (statue rule) leaves only the own boxes out. */
  hide?: HideFrame;
}

export interface HeardNoise { noise: NoiseRec; hear: HearResult }
/** Patrol hint: node weight x (1 + weight * f), f = exp(-d/scaleM) toward, clamp(d/scaleM) away.
 *  radiusM > 0 (toward): only nodes within radiusM of pos are candidates (the director's strike). */
export interface MonsterHint { mode: 'toward' | 'away'; pos: Vec3; weight: number; scaleM: number; radiusM: number }

export interface AIWorld {
  readonly time: number;
  readonly phase: RoundPhase;
  readonly closing: boolean;
  /** Closing, or the finale's last part: the monster knows where every survivor is and never pauses. */
  readonly relentless: boolean;
  readonly solo: boolean;
  /** Hunt mode: a player drives one monster body; the brains of the other bodies only keep their senses. */
  readonly huntMode: boolean;
  /** Seconds since the play phase started (0 before). */
  readonly playTime: number;
  readonly layout: LevelLayout;
  readonly collision: ICollisionWorld;
  readonly nav: INavGrid;
  readonly memory: AIMemory;
  survivors(): readonly SurvivorView[];
  doors(): readonly DoorRuntime[];
  hideSpots(): readonly HideRuntime[];
  /** The floor's lights as they are now (a staged sighting stands in a working light's pool). */
  lights(): readonly LightRuntime[];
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
  /** The survivors of the roster (lobby look: name, outfit), in roster order. */
  roster(): readonly RosterEntry[];
  /** Every monster body of the round (the Mannequins keep apart, the mimic avoids its kin). */
  monsters(): readonly MonsterBrain[];
  /** A ping that looks like it came from survivor `from` (the mimic). Delivered like a real one. */
  fakePing(from: PlayerId, kind: PingKind, pos: Vec3): void;
  /** A wet footprint (scare 'wet_print') under the monster's foot: side -1 left, +1 right. */
  footprint(by: EntityId, pos: Vec3, yaw: number, side: number): void;
  /** A presentation cue for the clients (a GameEvent scare: 'spotted', 'hush', 'echo_step', 'sighting' ...), to everyone
   *  or to one survivor. Changes nothing in the round. */
  cue(ev: { kind: string; id?: EntityId; pos?: Vec3; params?: Record<string, number | string> }, to: 'all' | PlayerId): void;
  /** Director peaks entered so far this round (the Mannequins wake one more body per peak in solo). */
  readonly peaks: number;
  /** The survivor's flashlight flickers for that long (covers a staged sighting's vanish). */
  flickerFlashlight(pid: PlayerId, seconds: number): void;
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
  setControlled(pos: Vec3, yaw: number, pitch: number, moving: boolean, running: boolean, lunging: boolean): void;
  /** Round start (after the AIWorld exists): one-time choices such as the mimic's disguise. */
  start(w: AIWorld): void;
  /** Statue rule: observed right now (never moves while true). Always false for brains without the rule. */
  frozen(): boolean;
  /** The round is over in a way that stops the monster (finale): pose 'still', no more updates. */
  halt(): void;
  /** The director's peak calls this body to a place (it hunts nobody now): true = it goes. Optional per brain. */
  call?(w: AIWorld, pos: Vec3): boolean;
  /** The director's peak stages a sighting for this survivor (director.json peaks.sighting): true = it stands there. */
  stage?(w: AIWorld, victim: PlayerId): boolean;
  snapshot(): MonsterSnap;
  debug(): MonsterDebug;
}
