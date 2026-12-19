// Plain data the UI draws, and the handlers it calls. The UI never reads game state on its own: everything it shows
// comes through these models (persisted settings/profile/progress are read and written through persist/store.ts).
import type {
  ClipRef, FloorId, GameMode, LobbyState, MonsterKind, PingKind, PlayerId, PlayerLife, PlayerRoundStats, Role,
  RoundOutcome, RoundPhase,
} from '../sim/types';
import type { QualityId } from '../core/config';
import type { Progress, Settings, StoredProfile } from '../persist/store';

// ───────────────────────────── menus ─────────────────────────────

export interface MainMenuModel {
  name: string; // '' before the first profile
  outfit: string;
  points: number;
}

export interface MainMenuHandlers {
  solo(): void;
  host(): void;
  join(): void;
  unlocks(): void;
  archive(): void;
  settings(): void;
  credits(): void;
  /** opens the name/outfit picker */
  profile?(): void;
}

export interface ProfileModel {
  profile: Pick<StoredProfile, 'name' | 'outfit' | 'gear'>;
  progress: Progress;
  /** first launch: no cancel, different title */
  first: boolean;
}

export interface ProfileHandlers {
  /** called after the UI saved the profile through persist/store */
  save(profile: { name: string; outfit: string; gear: string[] }): void;
  cancel?(): void;
}

export interface JoinHandlers {
  /** code as returned by normalize (or the trimmed input when normalize is absent) */
  submit(code: string): void;
  cancel(): void;
  /** net/roomcode normalizeRoomCode: Greek/Latin input -> id, or null if invalid */
  normalize?(input: string): string | null;
}

// ───────────────────────────── lobby ─────────────────────────────

export interface LobbyModel {
  lobby: LobbyState;
  localId: PlayerId;
  role: 'solo' | 'host' | 'client';
  /** host: full join link (session.joinLink()); null (clients) hides the copy button, the code stays on the label */
  joinLink: string | null;
  /** host's ownership, for floor/monster choices (clients may pass their own; it is only used by the host UI) */
  progress: Progress;
  /**
   * Optional further limit. What exists in this build comes from config (persist/unlocks isAvailable: floors.json
   * available, unlocks.json availability); anything else shows "coming soon". Absent = everything in the build.
   */
  availableFloors?: FloorId[];
  /** optional further limit on monsters (see availableFloors) */
  availableMonsters?: MonsterKind[];
}

export interface LobbyHandlers {
  setReady(ready: boolean): void;
  setup(p: Partial<Pick<LobbyState, 'mode' | 'floor' | 'monster' | 'monsterPlayer'>>): void;
  start(): void;
  leave(): void;
  editProfile(): void;
}

// ───────────────────────────── settings ─────────────────────────────

export type SettingsTab = 'controls' | 'audio' | 'video' | 'network';

export interface SettingsModel {
  settings: Settings;
  tab?: SettingsTab;
  /** what 'auto' resolved to on this machine (shown next to the 'auto' option) */
  detectedQuality?: QualityId | null;
}

export interface SettingsHandlers {
  /** called after every change, once the UI has saved it through persist/store */
  change(s: Settings): void;
  close(): void;
  /** opens the brightness calibration screen */
  calibrate?(): void;
}

export interface BrightnessHandlers {
  /** live preview while the slider moves (render: PostChain.setBrightness); also called with the starting value on cancel */
  change(gamma: number): void;
  /** confirmed; the UI already saved brightness + calibrated = true */
  done(gamma: number): void;
  /**
   * Esc / Cancel (offered only when a calibration was confirmed before): nothing saved, preview restored via change().
   * Absent: done(startValue) is called instead (the stored value did not change).
   */
  cancel?(): void;
}

// ───────────────────────────── in-round HUD ─────────────────────────────

export interface ObjectiveLine {
  text: string; // already formatted, e.g. "Fuses 1/3" (in Greek)
  done: boolean;
  /** 0..1 for a line with a measurable part (e.g. a 5 s video), else absent */
  progress?: number;
}

/** Where a monster player's ability happened and where this survivor is (floor plane; y is ignored). */
export interface AbilityHitAt {
  /** GameEvent 'ability' pos (cut_lights: the aim point; slam_door: the door; bell: the bell) */
  pos?: { x: number; z: number } | null;
  /** where this player's view is: their body, or the followed player when spectating */
  listener?: { x: number; z: number } | null;
}

export interface AbilityModel {
  /**
   * monsters.json hunt.abilities id ('cut_lights', 'bell' ...): the name comes from strings ui.ability.<id> (the
   * same name the lobby briefing uses; it wins over label)
   */
  id?: string;
  /** shown name for an id without a ui.ability.<id> string (or no id); ignored when that string exists */
  label?: string;
  /** display key, e.g. "1" (use keyLabel()) */
  key: string;
  /** 0 = ready, 1 = just used */
  cooldown01: number;
  /** seconds until ready (drawn inside the ring while cooling); absent = only the ring */
  seconds?: number;
}

/** Hunt mode, the monster player's own HUD (besides HudModel.abilities). */
export interface HunterHudModel {
  /** the monster being played (monsters.json key); its reminder lines derive from config fields (ui.json hunt.hints) */
  monster: MonsterKind;
  /** the catch: the 'hit' binding (left click). inRange = a survivor is within tuning catch.rangeM with line of sight */
  grab: { key: string; cooldown01: number; inRange: boolean };
  /** survivors still standing (alive, not escaped) out of all survivors this round */
  survivors: { left: number; total: number };
  /** the controlled body is being looked at right now (statue brains: it cannot move) */
  observed?: boolean;
}

/**
 * Why the round clock stopped for this player; the time's label says it instead of "closes in" (strings
 * ui.hud.timer.<reason>), drawn plain (never the red "the hotel is closing", which means the time ran out).
 * downed: you are down (co-op) · caught: solo, the monster caught you · escaped · spectator: you are out (bled out,
 * dragged away) · all_down: every survivor is down (the round is lost) · ended: the round is over for another reason.
 */
export type TimerReason = 'downed' | 'caught' | 'escaped' | 'spectator' | 'all_down' | 'ended';

export interface HudModel {
  phase: RoundPhase;
  life: PlayerLife;
  role: Role;
  objective: ObjectiveLine[];
  /**
   * seconds until the hotel closes (Snapshot.timeLeft). The client freezes it when the clock stops for this player
   * (timerReason); the UI draws what it is given.
   */
  timeLeft: number;
  /**
   * The clock stopped for this player and why (see TimerReason). Absent: the UI works it out only once the round is
   * over (phase 'ended' with time left: escaped / caught (solo) / all_down / ended); during the round it says
   * "closes in". A round that ended with no time left (ui.json hud.endedTimeEpsS) shows the closing face.
   */
  timerReason?: TimerReason | null;
  /**
   * true: one survivor in the round (RoundStart.solo): singular texts, no revive ring, no centre line on escape. The UI
   * also counts its own context (UI.isSolo: the lobby roster at the start; the Sim plays a host alone as solo), so
   * false or absent does not turn solo wording off.
   */
  solo?: boolean;
  /**
   * the local BODY is walking right now (walk, run, crouch-walk), never the view turning: a lost player stands and
   * looks around, and that is standing still. The objective line comes back after the player has stood still for
   * ui.json hud.fade.stillWakeS. The UI also needs a key bound to ui.json hud.moveActions to be held (hud.ts
   * walkingNow); absent: those keys alone decide.
   */
  moving?: boolean;
  stamina: number; // 0..1
  flashBattery: number; // 0..1
  flashlightOn: boolean;
  /** labels of carried items (duplicates are grouped as "label ×n") */
  carrying: string[];
  /** life === 'downed' */
  downed?: { progress: number; needed: number; bleedout: number; solo?: boolean } | null;
  /** reviving a teammate right now */
  reviving?: { name: string; progress: number } | null;
  /** life === 'spectator': whose camera we follow */
  spectating?: string | null;
  /** hunt mode monster player: abilities 1..4 with cooldown rings */
  abilities?: AbilityModel[] | null;
  /** hunt mode monster player: grab hint, survivors left, observed / visibility reminders */
  hunter?: HunterHudModel | null;
  /** settings.showFps */
  fps?: number | null;
}

export interface CamHudModel {
  /** raised and recording */
  rec: boolean;
  /** seconds of footage recorded this round (tape counter) */
  recSeconds: number;
  /** sim seconds since round start (drives the OSD clock) */
  roundSeconds: number;
  battery: number; // 0..1
  nightVision: boolean;
  /** objective lines repeated in OSD style (absent = taken from the last hud() model) */
  objective?: ObjectiveLine[];
  /** date stamp; absent = today's day/month with ui.json cam.dateYear */
  date?: { day: number; month: number; year: number };
}

export interface PingWheelModel {
  /** index into client.json ping.order, -1 = none */
  selected: number;
}

export interface ScoreboardRow {
  id: PlayerId;
  name: string;
  outfit: string;
  life: PlayerLife;
  role: Role;
  downs: number;
  shots: number;
  revives: number;
  connected: boolean;
  isLocal: boolean;
}

export interface ScoreboardModel {
  rows: ScoreboardRow[];
  objective: ObjectiveLine[];
  timeLeft: number;
  floor: FloorId;
  monster: MonsterKind;
  mode: GameMode;
}

export type ToastKind = 'info' | 'ping' | 'good' | 'warn' | 'bad';

export interface PauseHandlers {
  resume(): void;
  settings(): void;
  leave(): void;
}

/**
 * The round is up but the mouse is not captured yet (the browser refused a pointer lock that was not asked for from a
 * click): a quiet "click to play" over the round, never the pause menu. play() runs inside the click (a user gesture),
 * where Input.requestLock() is allowed; the overlay closes itself on that click.
 */
export interface ClickToPlayHandlers {
  play(): void;
  /**
   * Esc on the veil (the pointer is not captured, so the browser sends Esc to the page): the veil closes and this
   * runs (the client opens its pause menu, and puts the veil back if the round resumes without the lock). Absent:
   * the veil does not mention Esc, and Esc does nothing there.
   */
  menu?(): void;
}

/** Contextual hints (ui.json help.hints.list keys): shown when the client says the moment came (it keeps what a profile has seen). */
export type HintId = 'flashlight' | 'camcorder' | 'battery_low' | 'hide' | 'objective';

export interface PauseModel {
  /** solo: the game is paused (the client calls session.setPaused); otherwise the round goes on */
  solo: boolean;
  /** host leaving ends the round for everyone */
  host: boolean;
}

// ───────────────────────────── after the round ─────────────────────────────

export interface DebriefPlayer {
  id: PlayerId;
  name: string;
  outfit: string;
  role: Role;
  isLocal: boolean;
  stats: PlayerRoundStats;
}

export interface DebriefModel {
  outcome: RoundOutcome;
  mode: GameMode;
  monsterWon: boolean;
  shotDone: boolean;
  /**
   * the round asked for a shot (absent = true). false for the finale floor (DECISIONS 16: checkout only), so a lost
   * finale does not say "the shot was not taken"; outcome 'finale_complete' never shows the shot line either
   */
  shotAsked?: boolean;
  /**
   * one survivor played (solo): singular outcome (strings outcome.<outcome>.solo), no revives column. Absent: derived
   * from players (co-op with a single survivor, the Sim's own rule)
   */
  solo?: boolean;
  players: DebriefPlayer[];
  clips: ClipRef[];
  /** persist/store addRoundResult() for the local player */
  points: { before: number; earned: number; after: number };
  /** note ids found this round (shown as Archive notices) */
  newNotes?: string[];
  /** ownership after the round (to list newly affordable unlocks) */
  progress: Progress;
}

export interface DebriefHandlers {
  /**
   * skip the clip that is playing: the reel moves on (after the last clip a looping reel starts over, a
   * non-looping one ends and the client calls UI.debriefReelDone). Absent = no skip button.
   */
  skip?(): void;
  /** host/solo only; absent = button hidden */
  again?(): void;
  /** host/solo only; absent = button hidden */
  lobby?(): void;
  menu(): void;
}

export interface UnlocksModel {
  progress: Progress;
  profile: Pick<StoredProfile, 'name' | 'outfit' | 'gear'>;
  tab?: 'floors' | 'monsters' | 'outfits' | 'gear';
}

export interface UnlocksHandlers {
  back(): void;
  /** after a purchase/equip that the UI saved through persist/store */
  changed?(state: { progress: Progress; profile: StoredProfile }): void;
}

/** A story note picked up in the round, shown over the game (the round keeps running). */
export interface NoteReaderHandlers {
  /** the reader closed (use key, Esc, click, pause, a non-alive HUD, readNote(null), or another readNote() replaced it) */
  closed?(): void;
}

/** The true ending: finale.ending lines one by one, then the credits. */
export interface EndingHandlers {
  /** after the credits (their back button / Esc) */
  done(): void;
}

export interface ArchiveModel {
  /** found note ids (progress.notes) */
  found: string[];
  /** open this note straight away */
  open?: string | null;
}

export interface BackHandler { back(): void }

export interface ErrorHandlers {
  back(): void;
  retry?(): void;
  /** offered for ice_failed (TURN lives in Settings, Network tab) */
  settings?(): void;
}

export type ScreenId =
  | 'menu' | 'profile' | 'join' | 'lobby' | 'settings' | 'brightness' | 'loading' | 'pause' | 'debrief'
  | 'unlocks' | 'archive' | 'credits' | 'error' | 'ending';

export type { PingKind };
