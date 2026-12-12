// Cross-module contract: the level layout produced by generateLevel(floor, seed).
// Pure data. Read by: sim (positions, ids), collision, navgrid, level view builder, audio occlusion, debug.
// Grid conventions (SPEC.md): cell (cx, cz) spans X ∈ [cx·CELL,(cx+1)·CELL], Z ∈ [cz·CELL,(cz+1)·CELL].
// Sides: 0 = N (−Z), 1 = E (+X), 2 = S (+Z), 3 = W (−X).

import type { EntityId, FloorId, ItemKind, Vec3 } from '../sim/types';

export type Side = 0 | 1 | 2 | 3;

/** What the half-wall on one side of a cell is. 'open' = no wall (same room/zone continues, or an arch). */
export type EdgeKind = 'open' | 'wall' | 'window' | 'doorway' | 'exit' | 'elevator' | 'damaged' | 'arch';

export interface Cell {
  cx: number;
  cz: number;
  /** Zone id from floors.json (e.g. 'corridor', 'reception', 'guest_room', 'bath', 'electrical'). 'void' = outside. */
  zone: string;
  /** Room instance id this cell belongs to, e.g. 'room:214', 'reception', 'corridor'. */
  room: string;
  /** Edge kinds for N, E, S, W (index = Side). */
  edges: [EdgeKind, EdgeKind, EdgeKind, EdgeKind];
  /** Material set ids (materials.json) for this cell's floor, ceiling and the room-side face of its walls. */
  floorMat: string;
  ceilMat: string;
  wallMat: string;
}

export interface DoorDef {
  id: EntityId; // 'door:<n>'
  cx: number;
  cz: number;
  side: Side; // the doorway edge, owned by this cell
  kind: 'room' | 'service' | 'double' | 'exit' | 'elevator';
  hinge: 'left' | 'right';
  lockedAtStart: boolean;
  openAtStart: boolean;
  label?: string; // room number shown on the door plaque, e.g. '214'
  /** World centre of the doorway at floor height, and the yaw of the closed door's normal (pointing into the owner cell). */
  pos: Vec3;
  yaw: number;
}

export interface PropDef {
  id: EntityId; // 'prop:<n>'
  kind: string; // props.json key
  pos: Vec3; // floor contact point (y = floor)
  yaw: number;
  room: string;
  variant?: number;
}

export interface HideSpotDef {
  id: EntityId; // 'hide:<n>'
  kind: 'wardrobe' | 'under_bed' | 'desk' | 'linen_cart' | 'locker';
  propId: EntityId; // the prop that provides it
  eye: Vec3; // camera position while hidden
  yaw: number; // view direction while hidden
  exit: Vec3; // where the player stands after leaving
  room: string;
  zone: string;
}

export interface ItemSpawnDef {
  id: EntityId; // 'item:<n>'
  kind: ItemKind;
  pos: Vec3;
  room: string;
  noteId?: string; // kind === 'note'
}

export interface LightDef {
  id: EntityId; // 'light:<n>'
  kind: 'fluo' | 'bulb' | 'sconce' | 'exit_sign' | 'emergency' | 'chandelier';
  pos: Vec3; // emitter position
  room: string;
  working: boolean; // false = dead fixture (still visible)
  flicker: boolean;
  color: number; // 0xRRGGBB
  intensity: number; // candela-ish, physically based units
  range: number; // metres
}

export interface AnomalyDef {
  id: EntityId; // 'anom:<n>'
  kind: string; // director.json anomaly kinds (e.g. 'standing_figure', 'handprints', 'made_bed', 'portrait_eyes')
  pos: Vec3;
  yaw: number;
  room: string;
  camcorderOnly: boolean;
}

export interface SignDef {
  id: EntityId; // 'sign:<n>'
  textKey: string; // strings.el.json key, or 'raw:<text>' for room numbers
  style: 'plaque' | 'exit' | 'room_number' | 'poster' | 'price_list' | 'warning' | 'directory';
  pos: Vec3;
  yaw: number;
  width: number;
  height: number;
}

export interface RoomDef {
  id: string; // 'room:214', 'reception', 'electrical', 'corridor'
  kind: string; // floors.json room template id
  zone: string;
  cells: Array<[number, number]>;
  number?: string; // guest rooms
}

export interface LevelLayout {
  version: 1;
  seed: number;
  floor: FloorId;
  w: number; // cells along X
  h: number; // cells along Z
  cells: Cell[]; // row-major: index = cz * w + cx; zone 'void' for empty cells
  rooms: RoomDef[];
  doors: DoorDef[];
  props: PropDef[];
  hideSpots: HideSpotDef[];
  items: ItemSpawnDef[];
  lights: LightDef[];
  anomalies: AnomalyDef[];
  signs: SignDef[];
  spawn: { players: Vec3[]; yaw: number; monster: Vec3 };
  /** Objective anchors. */
  panel: { id: EntityId; pos: Vec3; yaw: number; kind: 'fuse_panel' | 'card_reader' | 'generator' };
  exit: { id: EntityId; doorId: EntityId; pos: Vec3; yaw: number; outside: Vec3 };
  /** Shot targets for the objective pool (room numbers, elevator, zones). */
  shotTargets: Array<{ kind: string; id: string; pos: Vec3; room: string }>;
  /** Monster patrol graph nodes (corridor junctions, room doorways). */
  patrol: Vec3[];
}

export function cellIndex(layout: Pick<LevelLayout, 'w'>, cx: number, cz: number): number {
  return cz * layout.w + cx;
}
