// Cross-module contract: simulation state, client→host messages, host→client snapshots and events.
// Pure data (JSON-serialisable). No three.js, no DOM. Changing a field here is an architecture change: update SPEC.md.

export interface Vec3 { x: number; y: number; z: number }

export type PlayerId = string; // 'p1'..'p4' (lobby slot; host is p1)
export type EntityId = string; // prefixed: 'door:..', 'item:..', 'hide:..', 'light:..', 'prop:..', 'anom:..', 'panel:..', 'exit:..', 'm1'

export type GameMode = 'coop' | 'hunt';
export type FloorId = 'lobby' | 'rooms' | 'basement' | 'pool' | 'penthouse' | 'finale';
export type MonsterKind = 'clerk' | 'mannequins' | 'pool_lady' | 'guest214';
export type RoundPhase = 'lobby' | 'loading' | 'arrival' | 'play' | 'escape' | 'closing' | 'ended';
export type PlayerLife = 'alive' | 'downed' | 'spectator' | 'escaped';
export type Stance = 'stand' | 'crouch';
export type Gait = 'idle' | 'sneak' | 'walk' | 'run';
export type Role = 'survivor' | 'monster';

export type MonsterAIState = 'dormant' | 'patrol' | 'investigate' | 'stalk' | 'chase' | 'search' | 'catch' | 'drag';
export type MonsterPose = 'still' | 'walk' | 'run' | 'lunge' | 'search' | 'grab' | 'drag' | 'twitch' | 'frozen';

export type ItemKind = 'fuse' | 'keycard' | 'manager_key' | 'fuel_can' | 'battery' | 'note' | 'room_key';
export type PingKind = 'here' | 'item' | 'monster' | 'hide' | 'run' | 'help';
export type NoiseKind =
  | 'step_sneak' | 'step_walk' | 'step_run' | 'door' | 'door_slam' | 'revive_hit' | 'item_drop' | 'item_pick'
  | 'help_ping' | 'breath' | 'panel' | 'scare' | 'hide_enter' | 'hide_exit' | 'fall';

export type ExitKind = 'fuses' | 'keycards' | 'key_generator' | 'checkout';
export type ShotKind = 'monster_close' | 'monster_in_room' | 'elevator_moving' | 'anomaly' | 'zone_video' | 'bell_ringing' | 'mannequin_moved' | 'lady_seen';

export type RoundOutcome = 'all_escaped' | 'one_escaped' | 'some_escaped' | 'none_escaped' | 'escaped_no_shot' | 'finale_complete';

// ───────────────────────────── Lobby / roster ─────────────────────────────

export interface RosterEntry {
  id: PlayerId;
  name: string;
  outfit: string; // unlocks.json outfit id
  gear: string[]; // unlocks.json gear ids equipped
  role: Role;
}

export interface LobbyState {
  code: string; // display code (Greek capitals), e.g. 'KRV-482' rendered with Greek letters
  players: Array<RosterEntry & { ready: boolean; connected: boolean; inRound?: boolean }>;
  mode: GameMode;
  floor: FloorId;
  monster: MonsterKind;
  monsterPlayer: PlayerId | 'random'; // hunt mode only
  hostId: PlayerId;
  inRound?: boolean; // a round is running; late joiners wait in the lobby
}

// ───────────────────────────── Client → host ─────────────────────────────

/** Sent ~30 Hz on the unreliable channel. The client's own predicted body + held inputs. */
export interface Intent {
  seq: number;
  pos: Vec3; // feet position predicted by the client controller
  yaw: number; // radians, 0 = looking toward −Z
  pitch: number;
  stance: Stance;
  gait: Gait;
  flashlight: boolean;
  camcorder: boolean; // raised (held right mouse)
  holdBreath: boolean; // only meaningful while hidden
}

/** Sent on the reliable channel, one per discrete action. */
export type Action =
  | { a: 'use'; id: EntityId } // door, item, panel, exit, hide spot, drawer, note, elevator button
  | { a: 'unhide' }
  | { a: 'hit'; target: PlayerId } // slap/shake a downed teammate
  | { a: 'ping'; kind: PingKind; pos: Vec3 }
  | { a: 'drop' } // drop the last carried item
  | { a: 'ability'; id: string; aim?: Vec3 } // hunt mode monster player
  | { a: 'spectate'; target: PlayerId };

// ───────────────────────────── Host → clients ─────────────────────────────

export interface PlayerSnap {
  id: PlayerId;
  pos: Vec3;
  yaw: number;
  pitch: number;
  stance: Stance;
  gait: Gait;
  life: PlayerLife;
  role: Role;
  flashlight: boolean;
  flashFlicker: boolean; // low battery flicker
  camcorder: boolean;
  hiddenIn: EntityId | null;
  carrying: ItemKind[];
  // Own HUD values (sent to everyone; tiny).
  flashBattery: number; // 0..1
  camBattery: number; // 0..1
  stamina: number; // 0..1
  // Revive ring (life === 'downed').
  reviveProgress: number; // 0..1
  reviveNeeded: number; // hits needed this down
  bleedout: number; // 0..1, 1 = full, 0 = becomes spectator
  downs: number;
}

export interface MonsterSnap {
  id: EntityId;
  kind: MonsterKind;
  pos: Vec3;
  yaw: number;
  headYaw: number; // relative to body; lags the body for the uncanny turn
  headPitch: number;
  pose: MonsterPose;
  ai: MonsterAIState;
  targetId: PlayerId | null;
  controlledBy: PlayerId | null; // hunt mode
  dragging: PlayerId | null;
  /** Body variant (mannequin pose index, etc.). */
  variant?: number;
  /** Mimic: the monster wears a survivor's look (outfit id, and the name it pretends to have). */
  disguise?: { outfit: string; name: string; of?: PlayerId } | null;
}

/** Unreliable, ~15 Hz. Only things that move every tick. Discrete state changes travel as GameEvents. */
export interface Snapshot {
  tick: number;
  time: number; // sim seconds since round start
  phase: RoundPhase;
  timeLeft: number; // seconds until closing
  players: PlayerSnap[];
  monsters: MonsterSnap[];
  tension: number; // 0..1, director (drives music/post intensity)
}

export interface DoorStateMsg { id: EntityId; open: boolean; locked: boolean; by: PlayerId | EntityId | null }
export interface ItemStateMsg { id: EntityId; kind: ItemKind; pos: Vec3; heldBy: PlayerId | null; used: boolean }
export type LightMode = 'off' | 'on' | 'flicker' | 'dying';
export interface LightStateMsg { id: EntityId; mode: LightMode }

export interface ObjectiveState {
  exit: { kind: ExitKind; itemKind: ItemKind; required: number; inserted: number; targetId: EntityId; open: boolean };
  shot: {
    kind: ShotKind;
    params: Record<string, string | number>; // e.g. { room: '214' } or { zone: 'reception', seconds: 5 }
    progress: number; // 0..1
    done: boolean;
    by: PlayerId | null;
  };
}

/** Sent once on join and at round start; also on request. Everything a client needs to be in sync. */
export interface FullState {
  doors: DoorStateMsg[];
  items: ItemStateMsg[];
  lights: LightStateMsg[];
  hide: Array<{ id: EntityId; occupant: PlayerId | null }>;
  objective: ObjectiveState;
}

export interface RoundStart {
  seed: number;
  floor: FloorId;
  mode: GameMode;
  monster: MonsterKind;
  roster: RosterEntry[];
  solo: boolean;
  durationSeconds: number;
}

export interface PlayerRoundStats {
  shots: number; // clips recorded
  downs: number;
  revives: number;
  timeAlive: number;
  escaped: boolean;
  points: number;
  itemsDelivered: number;
}

export interface ClipRef {
  player: PlayerId;
  t0: number;
  t1: number;
  score: number;
  /** Points this clip earned (sim/clips.ts clipPoints); the debrief shows it, never recomputes it. */
  points?: number;
  tags: string[]; // 'monster_close', 'anomaly:<id>', 'objective', 'catch' ...
}

/** One entity in one replay frame (M4 highlight reel). Players and monsters share the shape. */
export interface ReelEntityFrame {
  id: string;
  kind: 'player' | 'monster';
  pos: Vec3;
  yaw: number;
  pitch: number;
  gait?: Gait;
  stance?: Stance;
  life?: PlayerLife;
  flashlight?: boolean;
  camcorder?: boolean;
  monsterKind?: MonsterKind;
  pose?: MonsterPose;
  headYaw?: number;
  headPitch?: number;
  variant?: number;
  disguise?: { outfit: string; name: string } | null;
}

export interface ReelFrame { t: number; entities: ReelEntityFrame[] }

/** Everything a client needs to re-render the top clips: frames covering each clip (t0-1 .. t1+1) and the discrete events in them. */
export interface ReelData {
  seed: number;
  floor: FloorId;
  hz: number;
  frames: ReelFrame[];
  events: Array<{ t: number; ev: GameEvent }>;
  roster: RosterEntry[];
}

export interface RoundResult {
  outcome: RoundOutcome;
  shotDone: boolean;
  stats: Record<PlayerId, PlayerRoundStats>;
  clips: ClipRef[]; // top clips, best first
  monsterWon: boolean; // hunt mode
  reel?: ReelData; // M4: replay frames for the top clips
  /** Host clock (session.serverTime seconds) at which every client starts the highlight reel, so the group watches together. */
  reelStartAt?: number;
  finale?: boolean; // M6: the true-ending round was completed
}

/** Reliable, ordered. Every discrete change. Clients derive presentation (sounds, animation, HUD text) from these. */
export type GameEvent =
  | { e: 'roundStart'; start: RoundStart }
  | { e: 'full'; state: FullState }
  | { e: 'phase'; phase: RoundPhase }
  | { e: 'door'; door: DoorStateMsg }
  | { e: 'item'; item: ItemStateMsg }
  | { e: 'light'; light: LightStateMsg }
  | { e: 'hide'; id: EntityId; occupant: PlayerId | null }
  | { e: 'objective'; objective: ObjectiveState }
  | { e: 'noise'; pos: Vec3; radius: number; kind: NoiseKind; src: PlayerId | EntityId | 'world' } // to hunter only, and debug
  | { e: 'downed'; id: PlayerId; by: EntityId; downs: number; needed: number }
  | { e: 'reviveHit'; target: PlayerId; by: PlayerId; progress: number }
  | { e: 'revived'; id: PlayerId; by: PlayerId }
  | { e: 'dragged'; id: PlayerId; by: EntityId }
  | { e: 'spectator'; id: PlayerId }
  | { e: 'caught'; id: PlayerId; by: EntityId } // the catch moment (jump scare on the victim's client)
  | { e: 'escaped'; id: PlayerId }
  | { e: 'ping'; from: PlayerId; kind: PingKind; pos: Vec3 }
  | { e: 'scare'; kind: string; id?: EntityId; pos?: Vec3; params?: Record<string, number | string> }
  | { e: 'correct'; id: PlayerId; pos: Vec3 }
  | { e: 'ability'; by: EntityId; id: string; pos?: Vec3; cooldown: number }
  | { e: 'note'; id: string; by: PlayerId } // story note picked up
  | { e: 'roundEnd'; result: RoundResult }
  | { e: 'hostLeft' };

// ───────────────────────────── Host services injected into the Sim ─────────────────────────────

export interface AIMemory {
  /** hide spot kind → times used by players across rounds (host's machine). */
  hideKindUse: Record<string, number>;
  /** zone id → times players were found there. */
  zoneUse: Record<string, number>;
  rounds: number;
}

export interface SimHost {
  loadAIMemory(): AIMemory;
  saveAIMemory(m: AIMemory): void;
}
