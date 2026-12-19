// Typed access to floors.json and the level geometry shared by generator, collision, navgrid and view:
// side/edge frames, half-wall boxes with openings, pillars, prop poses (origin conventions), hide spots,
// and the walkability raster. Pure (Node + browser): no three.js, no DOM.
import floorsJson from '../config/floors.json';
import { KIT, propConfig, type PropDefConfig } from '../core/config';
import type { FloorId, ItemKind, Vec3 } from '../sim/types';
import type { DoorDef, EdgeKind, LevelLayout, LightDef, PropDef, Side, SignDef } from './layout';

// ───────────────────────────── floors.json types ─────────────────────────────

export type SignStyle = SignDef['style'];
export type PropAt = 'wall' | 'attach' | 'floor' | 'basin';

export interface PropRule {
  kind: string;
  name?: string;
  at: PropAt;
  tag?: string | string[];
  side?: string | string[];
  along?: [number, number] | 'door';
  gap?: number;
  clear?: number;
  turn?: number;
  to?: string;
  offsets?: number[][];
  yaw?: number;
  count?: [number, number];
  chance?: number;
  required?: boolean;
  /** with required: this many instances must be placed (relaxed retry for each, default 1) */
  min?: number;
  /** corridor: minimum distance (m) between instances of this rule */
  spread?: number;
  /** try the listed sides in order (default: random order) */
  ordered?: boolean;
  /** dressing left out of the layout when the round's monster is this kind (generateLevel opts.monster) */
  unlessMonster?: string;
}
export interface LightRule {
  fixture: string;
  at: 'center' | 'cells' | 'wall' | 'attach';
  tag?: string | string[];
  side?: string | string[];
  along?: [number, number];
  count?: [number, number];
  chance?: number;
  every?: number;
  to?: string;
  offsets?: number[][];
}
export interface SignRule {
  key: string;
  style: SignStyle;
  at: 'door_out' | 'door_above_out' | 'wall' | 'attach' | 'elevator_above' | 'elevator_side';
  y?: number;
  size: [number, number];
  side?: string | string[];
  along?: [number, number];
  to?: string;
  offset?: number[];
  chance?: number;
  flip?: boolean;
  /** try the listed sides in order (default: random order) */
  ordered?: boolean;
}
export interface TemplateDef {
  shape: 'guest' | 'box' | 'hall' | 'alcove' | 'through' | 'corridor' | 'porch';
  zone: string;
  tagZones?: Record<string, string>;
  /** locked = chance the main door is locked; lockable = locked with params.lockedServiceChance (service rooms) */
  door?: { kind: DoorDef['kind']; open?: number; locked?: number; lockable?: boolean };
  /** the main door is in the wall shared with the start hall (the frame's front faces it) */
  doorToStart?: boolean;
  /** an arch through the side wall shared with the start hall */
  archToStart?: boolean;
  /** exterior walls may get windows (default: hall and through rooms only) */
  windows?: boolean;
  /** furnishing order (lower first; default: after the service rooms, before the guest rooms) */
  rank?: number;
  /** hall: the door the players arrived through (locked behind them; the spawn faces away from it) */
  entrance?: { kind: DoorDef['kind'] };
  /** door ids (default door:<room id> and door:<room id>:entrance) */
  ids?: { main?: string; entrance?: string };
  /** the walls this room shares with the corridor are shop windows (glass on both faces) */
  shopWindows?: boolean;
  /** through rooms: an inner rectangle of cells tagged 'basin' (the rest 'deck'), inset [along, across] cells */
  basin?: { inset: [number, number] };
  props: PropRule[];
  lights: LightRule[];
  signs: SignRule[];
  anomalies?: Record<string, string>;
}
/** Fixture states at round start for a group (a zone, or every emergency box): working + flicker = the share alive (the
 *  rest dead), at least minLit alive; alive fixtures keep minGapM apart while others are left (lightStates.minGapM). */
export interface LightStateRule { working: number; flicker: number; minLit?: number; minGapM?: number; oldTubeScale?: number }
export interface ZoneDef {
  floor: string; wall: string; ceiling: string; circulation?: boolean; hideExempt?: string; lights?: LightStateRule;
  /** pool basin cells: not walkable (raster void, barrier collider), drawn with KIT_pool_basin / KIT_pool_side */
  basin?: boolean;
  /** kit piece per edge kind for openings that touch this zone (the stairwell door KIT_wall_stairs), 'leaf' = door leaf */
  pieces?: Partial<Record<EdgeKind | 'leaf', string>>;
}
export interface FixtureDef {
  prop: string | null; light: LightDef['kind']; color: string; intensity: number; range: number;
  emissiveMat?: string; always?: boolean; size?: number[];
  /** exit sign: the sign panel [w, h] drawn on the light box face (larger than the box so the lettering reads) */
  panel?: number[];
  /** exit sign with a direction arrow: its panel [w, h] (wider: the arrow has its own square beside the words) */
  panelArrow?: number[];
}
export interface SpawnRule { zones: Record<string, number> }
/** One band of the 'bands' plan: fixed blocks (template, width range) and a filler for the rest. */
export interface BandSpec {
  blocks?: Array<{ tpl: string; w: [number, number] }>;
  fill: { tpl: string[]; w: [number, number] };
}
/** The 'bands' generator: a corridor ring (north + south corridors, west + east arms) around a core, rooms in four
 *  bands outside it, the start hall in the south band, the exit at a far end of the north corridor. */
export interface BandPlan {
  width: [number, number];
  bandDepth: number;
  coreDepth: number;
  margin: number;
  north: BandSpec;
  west: BandSpec;
  east: BandSpec;
  /** hall = the start room; porch = template of the 1-cell room behind its entrance (none behind elevators) */
  south: BandSpec & { hall: { tpl: string; w: [number, number]; protrude: [number, number]; porch?: string } };
  core: {
    through: Array<{ tpl: string; w: [number, number] }>;
    crossChance: number;
    blocks: string[];
    fill: string[];
    minSplitWidth: number;
  };
  /** porch template outside the exit door */
  exitPorch: string;
  /** templates of the two service rooms where a wing meets the ring (default core.fill) */
  junction?: string[];
  /** filler of the wing's own bands (its far band and the arms' outer bands; default north.fill): a wing reads as
   *  more of the same kind of rooms (guest suites, treatment rooms) instead of repeating the north band's extras */
  wingFill?: BandSpec['fill'];
}
/** Where the exit's 'panel' is: a named prop of a template (fuse panel, generator, the reception bell) or a prop put
 *  on the corridor wall beside the exit door (card reader). interact = local point when props.json has none. */
export interface PanelSpec {
  kind: 'fuse_panel' | 'card_reader' | 'generator' | 'bell';
  template?: string;
  prop: string;
  at?: 'exit';
  interact?: number[];
  /** the target is the prop itself (the finale's bell): layout.panel.id is the prop's id, so there is one thing to use */
  useProp?: boolean;
}
export interface ObjectiveItemsSpec {
  /** item kinds and how many of each (default: params.fuses.count fuses) */
  kinds?: Array<{ item: ItemKind; count: number }>;
  /** only these rooms (guest room numbers or room ids) */
  rooms?: string[];
}
export interface FloorParams {
  buildingWidth: [number, number];
  bandDepth: number;
  coreDepth: number;
  margin: number;
  southBlocks: number[][];
  receptionProtrude: [number, number];
  throughRoomChance: number;
  throughRoomWidth: [number, number];
  crossCorridorChance: number;
  minSplitWidth: number;
  guestRooms: [number, number];
  lockedGuestRoomFraction: number;
  ajarDoorFraction: number;
  bathDoorOpenChance: number;
  lockedServiceChance: number;
  serviceDoorOpenChance: number;
  publicDoorOpenChance: number;
  windowChance: number;
  damagedWallChance: number;
  minLoopCells: number;
  maxDeadEnd: number;
  minHideSpotsPerZone: number;
  maxHideDistanceM: number;
  hideExitClearM: number;
  /** hide spot sight lines kept open (generator; see floors.json) */
  hideView: { clearM: number; halfDeg: number; degStep: number; stepM: number };
  minItemSpacing: number;
  minExitDistance: number;
  monsterMinSpawnDistanceM: number;
  exitSignEvery: number;
  exitSignHang: { offsetsM: number[]; ceilingGapM: number };
  patrolSpacingM: number;
  anomalyCornerM: number;
  /** coverIters = hide props the coverage repair may add; coverCells / coverRadiusM = cells it may try for each, the
   *  worst cell's own first, then the nearest by walking within the radius */
  selfCheck: { exitFactor: number; exitSlackM: number; hideSlackM: number; coverSlackM: number; coverIters?: number; coverCells?: number; coverRadiusM?: number; planTries?: number; planExitMarginM?: number; itemReachM?: number };
  fuses: SpawnRule & ObjectiveItemsSpec & { count: number; minFromSpawnM: number; minFromPanelM: number; surfaceChance: number; openRoom: boolean; spacingSlackM: number; spacingTries: number; spacingRelax: number };
  batteries: SpawnRule & { count: [number, number]; minSpacingM: number; surfaceChance: number };
  notes: SpawnRule & { count: [number, number]; minSpacingM: number; pool?: string[]; surfaceChance?: number };
  anomalies: Record<string, { count: [number, number]; camcorderOnly: boolean } | string>;
  spawn: { players: number; spacing: number; fromEntranceM: number };
  /** deterministic re-rolls when the generator's own fairness check misses */
  generatorAttempts?: number;
  /** 'bands' generator layout */
  plan?: BandPlan;
  /** the exit's target (default: the electrical room's fuse panel) */
  panel?: PanelSpec;
  /** guest room numbers that are never locked */
  neverLocked?: string[];
  /** guest room numbers whose bed is made up from the start (view) */
  madeUp?: string[];
  /** false: no windows in the building's outer walls (the basement); porches keep theirs */
  exteriorWindows?: boolean;
  /** hide props the coverage repair may add (corridor / other rooms) */
  coverKinds?: { corridor: string[]; room: string[] };
  /** extra monster spawn candidates (shotTargets kind 'monster_spawn'): far from the players, spread apart */
  monsterSpawns?: { count: number; minFromSpawnM: number; spacingM: number };
  /** sign key remap of a floor that reuses another floor's templates (the finale's directory lists its 2xx rooms) */
  signKeys?: Record<string, string>;
  /** corridor skeletons chosen by seed (both generators) */
  skeletons?: SkeletonSpec;
  /** variety check (generator test): at most this many rooms of one non-guest template on a floor */
  maxSameRoom?: number;
  /** hotel_ring: template of the core room farthest from the reception (default 'electrical'; null = a filler room) */
  ringFar?: string | null;
  /** layout used when every generator attempt misses its self-check: this seed's first attempt with this skeleton */
  fallback?: { seed: number; skeleton: SkeletonKind };
}
/** Corridor skeletons: 'ring' = two parallel corridors joined at both ends (the plain plan); 'L' = the ring with a
 *  courtyard wing at one end of the north side (the wing's outer arm continues the ring's arm); 'T' = the same wing
 *  near the middle of the north side. */
export type SkeletonKind = 'ring' | 'L' | 'T';
export interface SkeletonSpec {
  /** relative weights per kind (a kind that no plan of the floor fits falls back to the ring) */
  weights: Record<string, number>;
  /** the wing: court = courtyard columns between its two arms; len = rows of the arms (far corridor to the ring's
   *  north corridor, exclusive); minSide = shortest north band segment beside a T's wing; tShift = cells a T's wing
   *  may sit off the centre */
  wing: { court: [number, number]; len: [number, number]; minSide: number; tShift: number };
  /** templates of the two service rooms where the wing meets the ring (hotel_ring; 'bands' use plan.junction) */
  junction: string[];
  /** template of ONE of the two junction rooms (side by seed): the wing's own stairwell, as where a real hotel's
   *  wing meets the main block; absent = both from junction */
  stair?: string;
}
export interface FloorDef {
  nameKey: string;
  unlockCost: number | null;
  available: boolean;
  generator: string | null;
  fallback?: FloorId;
  /** inherit zones, templates and params from this floor (own entries win; params merge per key, arrays replace) */
  extends?: FloorId;
  roomNumberBase?: number;
  params?: FloorParams;
  zones?: Record<string, ZoneDef>;
  templates?: Record<string, TemplateDef>;
  notes?: string;
  /** fixed ambient light of this floor (default view.ambient) */
  ambient?: { color: string; intensity: number };
}
export interface SurfaceDef { y: number | 'top'; offset: number[]; area: number[] }
/** arrows: a leading / trailing arrow character of the text is drawn large at that end (exit signs). Lettering:
 *  borderFrac = border width / the shorter panel side (default 0.06), padFrac = text inset in border widths (2.2),
 *  lineGap = line pitch / font size (1.18), arrowFrac = the arrow's square / panel height (1), tracking = letter
 *  spacing / font size (0). */
export interface SignStyleDef {
  bg: string; fg: string; border: string; font: 'serif' | 'sans' | 'mono'; weight: number; age: number; glow: boolean; arrows?: boolean;
  borderFrac?: number; padFrac?: number; lineGap?: number; arrowFrac?: number; tracking?: number;
}
export interface FlickerDef { flickerHz: number; flickerDuty: number; burstS: number[]; calmS: number[]; dyingHz: number; dyingMin: number; deadEmissive: number }
export interface FloorsFile {
  order: FloorId[];
  nav: { res: number; inflate: number; bandMin: number; bandMax: number; basinBarrierTop: number; pathClearM: number };
  kitExtra: { doorT: number; archW: number; archH: number; elevatorW: number; propGap: number };
  kitSlots: Record<string, string>;
  floorSteps: Record<string, string>;
  fixtures: Record<string, FixtureDef>;
  lightStates: { default: LightStateRule; minGapM?: number; oldTubeScale?: number; emergency: LightStateRule & { chance: number; liftM: number; sideGapM: number } };
  signDefaults: { y: number; reserveHalfDepth: number; proudM: number; clearM: number; trims: Array<{ y: [number, number]; proudM: number }>; overOpeningProudM: number; casingHeadM: number };
  view: { eyes: { heightFrac: number; faceOffsetM: number } } & Record<string, unknown>;
  flicker: FlickerDef;
  surfaces: Record<string, SurfaceDef>;
  /** [min, max] height of an item surface above the floor (where a searching player looks) */
  surfaceBand: [number, number];
  signStyles: Record<string, SignStyleDef>;
  fallbackColors: Record<string, string>;
  floors: Record<string, FloorDef>;
}

export const FLOORS = floorsJson as unknown as FloorsFile;

export interface ResolvedFloor {
  id: FloorId;
  source: FloorId;
  def: FloorDef & { params: FloorParams; zones: Record<string, ZoneDef>; templates: Record<string, TemplateDef> };
}

/** Recursive merge for floors.json 'extends': objects merge per key, everything else (arrays included) replaces. */
function mergeDeep<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (!base || typeof base !== 'object' || Array.isArray(base) || !over || typeof over !== 'object' || Array.isArray(over)) return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const k of Object.keys(over as Record<string, unknown>)) out[k] = mergeDeep(out[k], (over as Record<string, unknown>)[k]);
  return out as T;
}

const EXTENDED = new Map<string, FloorDef>();
/** A floor's definition with its 'extends' chain applied (cached). */
function floorDef(id: string, depth = 0): FloorDef | undefined {
  const d = FLOORS.floors[id];
  if (!d || !d.extends) return d;
  if (depth > 6) throw new Error(`floors.json: extends loop at ${id}`);
  let m = EXTENDED.get(id);
  if (m) return m;
  const base = floorDef(d.extends, depth + 1);
  if (!base) throw new Error(`floors.json: floor ${id} extends unknown floor ${d.extends}`);
  m = {
    ...base, ...d,
    params: mergeDeep(base.params, d.params),
    zones: { ...(base.zones ?? {}), ...(d.zones ?? {}) },
    templates: { ...(base.templates ?? {}), ...(d.templates ?? {}) },
  };
  EXTENDED.set(id, m);
  return m;
}

/** The floor definition used to build `id` (stub floors fall back to a built one, see floors.json). */
export function resolveFloor(id: FloorId): ResolvedFloor {
  let src: FloorId = id;
  for (let guard = 0; guard < 8; guard++) {
    const d = floorDef(src);
    if (!d) throw new Error(`floors.json: unknown floor ${src}`);
    if (d.generator && d.params && d.zones && d.templates) return { id, source: src, def: d as ResolvedFloor['def'] };
    if (!d.fallback) throw new Error(`floors.json: floor ${src} has no generator and no fallback`);
    src = d.fallback;
  }
  throw new Error(`floors.json: fallback loop at ${id}`);
}

export function parseColor(hex: string): number { return parseInt(hex.replace('#', ''), 16) >>> 0; }

/** Zone ids (any floor) whose cells are a pool basin: raster void, barrier collider, basin kit pieces. */
export const BASIN_ZONES: ReadonlySet<string> = new Set(
  Object.values(FLOORS.floors).flatMap((f) => Object.entries(f.zones ?? {}).filter(([k, z]) => !k.startsWith('_') && z.basin).map(([k]) => k)),
);
export function isBasinZone(zone: string): boolean { return BASIN_ZONES.has(zone); }

// ───────────────────────────── kit constants ─────────────────────────────

export const CELL = KIT.cell;
export const WALL_H = KIT.wallH;
export const WALL_T = KIT.wallT;
export const DOOR_W = KIT.doorW;
export const DOOR_H = KIT.doorH;
export const DOUBLE_W = KIT.doubleDoorW;
export const PILLAR = KIT.pillar;
export const WINDOW_SILL = KIT.windowSill;
export const WINDOW_W = KIT.windowW;
export const WINDOW_H = KIT.windowH;
const KX = FLOORS.kitExtra as FloorsFile['kitExtra'] & Record<string, number>;
const KITX = KIT as unknown as Record<string, unknown>;
/** Kit numbers missing from kit.json: kit.json wins as soon as it defines them. */
function kitNum(name: string): number { return typeof KITX[name] === 'number' ? (KITX[name] as number) : KX[name]; }
export const DOOR_T = kitNum('doorT');
export const ARCH_W = kitNum('archW');
export const ARCH_H = kitNum('archH');
export const ELEVATOR_W = kitNum('elevatorW');
/** pool basin depth and water surface (kit.json poolDepth / poolWaterY: the basin is below y = 0 on purpose) */
export const POOL_DEPTH = kitNum('poolDepth');
export const POOL_WATER_Y = kitNum('poolWaterY');
export const NAV = FLOORS.nav;

// ───────────────────────────── sides, edges ─────────────────────────────

/** Outward direction (dx, dz) of side s seen from its owner cell. */
export const SIDE_DIR: ReadonlyArray<readonly [number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];
export const SIDES: readonly Side[] = [0, 1, 2, 3];
export function opposite(s: Side): Side { return ((s + 2) % 4) as Side; }
export function sideFromDir(dx: number, dz: number): Side {
  if (dz < 0) return 0;
  if (dx > 0) return 1;
  if (dz > 0) return 2;
  return 3;
}
// ───────────────────────────── engine-independent math ─────────────────────────────
// Math.sin / cos / atan2 / log are implementation-approximated in ECMAScript and DO differ between engines (measured:
// Node 24 vs the Playwright Chromium give different bits for sin, cos, atan2, exp, log). Every client builds the level
// from the seed, so the layout may only use exactly rounded operations (+ - * /, sqrt, floor/round) and these
// fdlibm-style kernels, which are built from nothing else and give the same bits on every IEEE-754 engine.

const PIO2_HI = 1.57079632673412561417e+00, PIO2_LO = 6.07710050650619224932e-11, INV_PIO2 = 6.36619772367581382433e-01;
function kSin(x: number): number {
  const z = x * x, v = z * x;
  const r = 8.33333333332248946124e-03 + z * (-1.98412698298579493134e-04 + z * (2.75573137070700676789e-06 + z * (-2.50507602534068634195e-08 + z * 1.58969099521155010221e-10)));
  return x + v * (-1.66666666666666324348e-01 + z * r);
}
function kCos(x: number): number {
  const z = x * x;
  const r = z * (4.16666666666666019037e-02 + z * (-1.38888888888741095749e-03 + z * (2.48015872894767294178e-05 + z * (-2.75573143513906633035e-07 + z * (2.08757232129817482790e-09 + z * -1.13596475577881948265e-11)))));
  return 1 - (0.5 * z - z * r);
}
/** [sin, cos] of x: Cody-Waite reduction by pi/2 (exact for |x| < ~1e5) and the fdlibm kernels. */
export function dSinCos(x: number): [number, number] {
  const n = Math.round(x * INV_PIO2);
  const r = (x - n * PIO2_HI) - n * PIO2_LO;
  const s = kSin(r), c = kCos(r);
  switch (((n % 4) + 4) % 4) {
    case 0: return [s, c];
    case 1: return [c, -s];
    case 2: return [-s, -c];
    default: return [-c, s];
  }
}
export function dsin(x: number): number { return dSinCos(x)[0]; }
export function dcos(x: number): number { return dSinCos(x)[1]; }
const ATAN_HI = [4.63647609000806093515e-01, 7.85398163397448278999e-01, 9.82793723247329054082e-01, 1.57079632679489655800e+00];
const ATAN_LO = [2.26987774529616870924e-17, 3.06161699786838301793e-17, 1.39033110312309984516e-17, 6.12323399573676603587e-17];
const AT = [3.33333333333329318027e-01, -1.99999999998764832476e-01, 1.42857142725034663711e-01, -1.11111104054623557880e-01,
  9.09088713343650656196e-02, -7.69187620504482999495e-02, 6.66107313738753120669e-02, -5.83357013379057348645e-02,
  4.97687799461593236017e-02, -3.65315727442169155270e-02, 1.62858201153657823623e-02];
/** fdlibm atan (argument reduction to |x| < 7/16 and a degree-11 odd polynomial). */
export function datan(x: number): number {
  const neg = x < 0;
  let a = neg ? -x : x;
  let id = -1;
  if (a >= 2.4375) { id = 3; a = -1 / a; } else if (a >= 1.1875) { id = 2; a = (a - 1.5) / (1 + 1.5 * a); } else if (a >= 0.6875) { id = 1; a = (a - 1) / (a + 1); } else if (a >= 0.4375) { id = 0; a = (2 * a - 1) / (2 + a); }
  const z = a * a, w = z * z;
  const s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
  const s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
  const r = id < 0 ? a - a * (s1 + s2) : ATAN_HI[id] - ((a * (s1 + s2) - ATAN_LO[id]) - a);
  return neg ? -r : r;
}
/** atan2(y, x) from datan (quadrants by sign; atan2(0, 0) = 0). */
export function datan2(y: number, x: number): number {
  if (x === 0) return y > 0 ? Math.PI / 2 : y < 0 ? -Math.PI / 2 : 0;
  const a = datan(Math.abs(y / x));
  if (x > 0) return y < 0 ? -a : a;
  return y < 0 ? -(Math.PI - a) : Math.PI - a;
}
/** fdlibm log for x > 0: x = 2^k (1 + f), sqrt(2)/2 < 1 + f < sqrt(2), the exponent read from the bits (exact). */
const LOG_DV = new DataView(new ArrayBuffer(8));
export function dlog(x: number): number {
  if (!(x > 0)) return x === 0 ? -Infinity : NaN;
  if (x === Infinity) return x;
  LOG_DV.setFloat64(0, x);
  let hi = LOG_DV.getUint32(0);
  let k = (hi >>> 20) - 1023;
  if (k === -1023) { LOG_DV.setFloat64(0, x * 18014398509481984); hi = LOG_DV.getUint32(0); k = (hi >>> 20) - 1023 - 54; } // subnormal
  LOG_DV.setUint32(0, (hi & 0x000fffff) | 0x3ff00000);
  let m = LOG_DV.getFloat64(0);
  if (m > Math.SQRT2) { m /= 2; k++; }
  const f = m - 1, s = f / (2 + f), z = s * s, w = z * z;
  const t1 = w * (3.999999999940941908e-01 + w * (2.222219843214978396e-01 + w * 1.531383769920937332e-01));
  const t2 = z * (6.666666666666735130e-01 + w * (2.857142874366239149e-01 + w * (1.818357216161805012e-01 + w * 1.479819860511658591e-01)));
  const R = t2 + t1, hfsq = 0.5 * f * f;
  return k * 6.93147180369123816490e-01 - ((hfsq - (s * (hfsq + R) + k * 1.90821492927058770002e-10)) - f);
}
/** sqrt(x² + y²) with the exactly rounded sqrt (Math.hypot is implementation-approximated). */
export function dhypot(x: number, y: number): number { return Math.sqrt(x * x + y * y); }

/** Object yaw (+Z local = (sin yaw, cos yaw)) of a piece standing on side s and facing into its owner cell. */
export function sideYaw(s: Side): number { return [0, -Math.PI / 2, Math.PI, Math.PI / 2][s]; }
export function yawDir(yaw: number): [number, number] { return dSinCos(yaw); }
/** Camera yaw (0 = looking toward -Z) that looks along the object-convention yaw. */
export function cameraYaw(objectYaw: number): number { return wrap(objectYaw + Math.PI); }
export function wrap(a: number): number {
  let x = a;
  while (x > Math.PI) x -= 2 * Math.PI;
  while (x <= -Math.PI) x += 2 * Math.PI;
  return x;
}

export interface EdgeFrame {
  /** start point of the edge line (world) */ ax: number; az: number;
  /** unit tangent (along +X or +Z) */ tx: number; tz: number;
  /** unit normal pointing INTO the owner cell */ nx: number; nz: number;
}
export function edgeFrame(cx: number, cz: number, s: Side): EdgeFrame {
  const x0 = cx * CELL, z0 = cz * CELL;
  switch (s) {
    case 0: return { ax: x0, az: z0, tx: 1, tz: 0, nx: 0, nz: 1 };
    case 2: return { ax: x0, az: z0 + CELL, tx: 1, tz: 0, nx: 0, nz: -1 };
    case 3: return { ax: x0, az: z0, tx: 0, tz: 1, nx: 1, nz: 0 };
    default: return { ax: x0 + CELL, az: z0, tx: 0, tz: 1, nx: -1, nz: 0 };
  }
}
export function edgeMid(cx: number, cz: number, s: Side): { x: number; z: number } {
  const f = edgeFrame(cx, cz, s);
  return { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
}
/** Canonical key of the edge line shared by (cx, cz, s) and its neighbour. */
export function edgeKey(cx: number, cz: number, s: Side): string {
  switch (s) {
    case 0: return `h:${cx}:${cz}`;
    case 2: return `h:${cx}:${cz + 1}`;
    case 3: return `v:${cx}:${cz}`;
    default: return `v:${cx + 1}:${cz}`;
  }
}

export const SOLID_EDGES: ReadonlySet<EdgeKind> = new Set<EdgeKind>(['wall', 'window', 'damaged', 'elevator']);
export const OPENING_EDGES: ReadonlySet<EdgeKind> = new Set<EdgeKind>(['doorway', 'exit', 'arch']);

/** Clear width of an opening edge (0 for solid edges, CELL for 'open'). */
export function openingWidth(kind: EdgeKind, door?: Pick<DoorDef, 'kind'> | null): number {
  if (kind === 'open') return CELL;
  if (kind === 'arch') return ARCH_W;
  if (kind === 'doorway' || kind === 'exit') return door && door.kind === 'double' ? DOUBLE_W : DOOR_W;
  return 0;
}
export function openingHeight(kind: EdgeKind): number { return kind === 'arch' ? ARCH_H : DOOR_H; }

// ───────────────────────────── solid boxes ─────────────────────────────

/** Oriented box (rotation about +Y only). */
export interface SolidBox {
  cx: number; cy: number; cz: number;
  hx: number; hy: number; hz: number;
  yaw: number;
  tag: 'wall' | 'pillar' | 'prop' | 'door' | 'barrier';
  ref: string;
}

function edgeBox(f: EdgeFrame, a0: number, a1: number, y0: number, y1: number, ref: string): SolidBox {
  const am = (a0 + a1) / 2, ha = (a1 - a0) / 2;
  const cxw = f.ax + f.tx * am + f.nx * WALL_T / 2;
  const czw = f.az + f.tz * am + f.nz * WALL_T / 2;
  const alongX = f.tx !== 0;
  return {
    cx: cxw, cy: (y0 + y1) / 2, cz: czw,
    hx: alongX ? ha : WALL_T / 2, hy: (y1 - y0) / 2, hz: alongX ? WALL_T / 2 : ha,
    yaw: 0, tag: 'wall', ref,
  };
}

/** Collision boxes of the half-wall owned by cell (cx, cz) on side s. */
export function halfWallBoxes(cx: number, cz: number, s: Side, kind: EdgeKind, door?: DoorDef | null): SolidBox[] {
  if (kind === 'open') return [];
  const f = edgeFrame(cx, cz, s);
  const ref = `wall:${cx}:${cz}:${s}`;
  if (SOLID_EDGES.has(kind)) return [edgeBox(f, 0, CELL, 0, WALL_H, ref)];
  const w = openingWidth(kind, door);
  const h = openingHeight(kind);
  const a0 = CELL / 2 - w / 2, a1 = CELL / 2 + w / 2;
  const out: SolidBox[] = [];
  if (a0 > 1e-4) out.push(edgeBox(f, 0, a0, 0, WALL_H, ref));
  if (a1 < CELL - 1e-4) out.push(edgeBox(f, a1, CELL, 0, WALL_H, ref));
  if (h < WALL_H - 1e-4) out.push(edgeBox(f, a0, a1, h, WALL_H, ref));
  return out;
}

export function cellAt(layout: Pick<LevelLayout, 'w' | 'h' | 'cells'>, cx: number, cz: number) {
  if (cx < 0 || cz < 0 || cx >= layout.w || cz >= layout.h) return null;
  return layout.cells[cz * layout.w + cx];
}

/** Map edgeKey → door for every door of the layout. */
export function doorsByEdge(layout: Pick<LevelLayout, 'doors'>): Map<string, DoorDef> {
  const m = new Map<string, DoorDef>();
  for (const d of layout.doors) m.set(edgeKey(d.cx, d.cz, d.side), d);
  return m;
}

/** Grid vertices that get a KIT_pillar: where non-open edges meet at an angle, cross, or end. */
export function pillarVertices(layout: Pick<LevelLayout, 'w' | 'h' | 'cells'>): Array<[number, number]> {
  const touch = (cx: number, cz: number, s: Side): boolean => {
    const c = cellAt(layout, cx, cz);
    return !!c && c.zone !== 'void' && c.edges[s] !== 'open';
  };
  const out: Array<[number, number]> = [];
  for (let vz = 0; vz <= layout.h; vz++) {
    for (let vx = 0; vx <= layout.w; vx++) {
      const n = touch(vx - 1, vz - 1, 1) || touch(vx, vz - 1, 3);
      const s = touch(vx - 1, vz, 1) || touch(vx, vz, 3);
      const wv = touch(vx - 1, vz - 1, 2) || touch(vx - 1, vz, 0);
      const e = touch(vx, vz - 1, 2) || touch(vx, vz, 0);
      const cnt = +n + +s + +wv + +e;
      if (cnt === 0) continue;
      if (cnt === 2 && ((n && s) || (e && wv))) continue;
      out.push([vx, vz]);
    }
  }
  return out;
}

export function pillarBox(vx: number, vz: number): SolidBox {
  return { cx: vx * CELL, cy: WALL_H / 2, cz: vz * CELL, hx: PILLAR / 2, hy: WALL_H / 2, hz: PILLAR / 2, yaw: 0, tag: 'pillar', ref: `pillar:${vx}:${vz}` };
}

/** Every static wall/pillar box of the layout (props separate). */
export function architectureBoxes(layout: LevelLayout): SolidBox[] {
  const byEdge = doorsByEdge(layout);
  const out: SolidBox[] = [];
  for (const c of layout.cells) {
    if (c.zone === 'void') continue;
    for (const s of SIDES) {
      const k = c.edges[s];
      if (k === 'open') continue;
      out.push(...halfWallBoxes(c.cx, c.cz, s, k, byEdge.get(edgeKey(c.cx, c.cz, s)) ?? null));
    }
  }
  for (const [vx, vz] of pillarVertices(layout)) out.push(pillarBox(vx, vz));
  return out;
}

/** Pool basins: one box over every basin cell, from the basin floor up to nav.basinBarrierTop. They stop bodies
 *  (capsules, prop placement) but not sight: collision keeps them out of its ray BVH; the walk raster marks basin
 *  cells void. */
export function basinBarrierBoxes(layout: Pick<LevelLayout, 'cells'>): SolidBox[] {
  const out: SolidBox[] = [];
  const bottom = -POOL_DEPTH;
  const top = NAV.basinBarrierTop;
  for (const c of layout.cells) {
    if (!BASIN_ZONES.has(c.zone)) continue;
    out.push({ cx: (c.cx + 0.5) * CELL, cy: (bottom + top) / 2, cz: (c.cz + 0.5) * CELL, hx: CELL / 2, hy: (top - bottom) / 2, hz: CELL / 2, yaw: 0, tag: 'barrier', ref: `basin:${c.cx}:${c.cz}` });
  }
  return out;
}

/** Closed door slab: centred on the edge line, the opening's width, doorH tall. Null for doors on solid edges (elevator). */
export function doorSlab(d: DoorDef, edge: EdgeKind): SolidBox | null {
  if (!OPENING_EDGES.has(edge)) return null;
  const w = openingWidth(edge, d);
  const f = edgeFrame(d.cx, d.cz, d.side);
  const alongX = f.tx !== 0;
  return {
    cx: d.pos.x, cy: DOOR_H / 2, cz: d.pos.z,
    hx: alongX ? w / 2 : DOOR_T / 2, hy: DOOR_H / 2, hz: alongX ? DOOR_T / 2 : w / 2,
    yaw: 0, tag: 'door', ref: d.id,
  };
}

// ───────────────────────────── props ─────────────────────────────

export function propCfg(kind: string): PropDefConfig { return propConfig(kind); }

/** Full-size box of a prop kind in its local frame [minX,minY,minZ,maxX,maxY,maxZ] (origin convention by placement). */
export function propLocalBounds(kind: string): number[] {
  const c = propConfig(kind);
  const [sx, sy, sz] = c.size;
  if (c.placement === 'wall') return [-sx / 2, 0, 0, sx / 2, sy, sz];
  if (c.placement === 'ceiling') return [-sx / 2, -sy, -sz / 2, sx / 2, 0, sz / 2];
  return [-sx / 2, 0, -sz / 2, sx / 2, sy, sz / 2];
}

/** Collision boxes of a prop kind in its local frame ([] = no collision). */
export function propLocalColBoxes(kind: string): number[][] {
  const c = propConfig(kind);
  if (c.col) return c.col;
  return [propLocalBounds(kind)];
}

/** Rotate local (x, z) by an object yaw (three.js rotation.y). */
export function rotXZ(x: number, z: number, yaw: number): [number, number] {
  const [s, c] = dSinCos(yaw);
  return [x * c + z * s, -x * s + z * c];
}
export function localToWorld(p: { pos: Vec3; yaw: number }, v: readonly number[]): Vec3 {
  const [rx, rz] = rotXZ(v[0], v[2], p.yaw);
  return { x: p.pos.x + rx, y: p.pos.y + v[1], z: p.pos.z + rz };
}
export function localBoxToWorld(p: { pos: Vec3; yaw: number }, b: readonly number[], tag: SolidBox['tag'], ref: string): SolidBox {
  const c = localToWorld(p, [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]);
  return { cx: c.x, cy: c.y, cz: c.z, hx: (b[3] - b[0]) / 2, hy: (b[4] - b[1]) / 2, hz: (b[5] - b[2]) / 2, yaw: p.yaw, tag, ref };
}
/** World collision boxes of a placed prop (PropDef.pos is the node origin, see generator). */
export function propBoxes(p: Pick<PropDef, 'id' | 'kind' | 'pos' | 'yaw'>): SolidBox[] {
  return propLocalColBoxes(p.kind).map((b) => localBoxToWorld(p, b, 'prop', p.id));
}

export interface HideWorld { kind: string; eye: Vec3; yaw: number; exit: Vec3 }
/** Hide spot of a placed prop in world space. yaw is a CAMERA yaw (0 = looking toward -Z), like Intent.yaw. */
export function hideSpotWorld(p: Pick<PropDef, 'kind' | 'pos' | 'yaw'>): HideWorld | null {
  const h = propConfig(p.kind).hide;
  if (!h) return null;
  const eye = localToWorld(p, h.eye);
  const exit = localToWorld(p, h.exit);
  exit.y = 0;
  return { kind: h.kind, eye, yaw: cameraYaw(p.yaw + h.yaw), exit };
}
export function interactWorld(p: Pick<PropDef, 'kind' | 'pos' | 'yaw'>): Vec3 | null {
  const i = propConfig(p.kind).interact;
  return i ? localToWorld(p, i) : null;
}
/** Where a portrait's eyes sit: on its canvas face (floors.json view.eyes), shared by the generator (portrait_eyes
 *  anomaly position) and the view (eyes of every portrait). */
export function portraitFaceWorld(p: Pick<PropDef, 'kind' | 'pos' | 'yaw'>): Vec3 {
  const c = propConfig(p.kind);
  const e = FLOORS.view.eyes;
  return localToWorld(p, [0, c.size[1] * e.heightFrac, c.size[2] + e.faceOffsetM]);
}
export function lightAnchorWorld(p: Pick<PropDef, 'kind' | 'pos' | 'yaw'>): Vec3 | null {
  const a = propConfig(p.kind).lightAnchor;
  return a ? localToWorld(p, a) : null;
}

// ───────────────────────────── 2D geometry helpers ─────────────────────────────

/** Distance in XZ from a point to an oriented box footprint (0 inside). */
export function pointBoxDistXZ(px: number, pz: number, b: Pick<SolidBox, 'cx' | 'cz' | 'hx' | 'hz' | 'yaw'>): number {
  const dx = px - b.cx, dz = pz - b.cz;
  const [s, c] = dSinCos(b.yaw);
  const lx = dx * c - dz * s;
  const lz = dx * s + dz * c;
  const ex = Math.max(Math.abs(lx) - b.hx, 0), ez = Math.max(Math.abs(lz) - b.hz, 0);
  return dhypot(ex, ez);
}
/** World XZ half extents of a rotated box's AABB. */
export function boxAabbXZ(b: Pick<SolidBox, 'hx' | 'hz' | 'yaw'>): [number, number] {
  const sc = dSinCos(b.yaw);
  const c = Math.abs(sc[1]), s = Math.abs(sc[0]);
  return [c * b.hx + s * b.hz, s * b.hx + c * b.hz];
}
/** Separating-axis overlap test of two oriented rectangles in XZ (shrink = tolerance subtracted from both). */
export function boxesOverlapXZ(a: Pick<SolidBox, 'cx' | 'cz' | 'hx' | 'hz' | 'yaw'>, b: Pick<SolidBox, 'cx' | 'cz' | 'hx' | 'hz' | 'yaw'>, shrink = 0): boolean {
  const axes: Array<[number, number]> = [];
  for (const o of [a, b]) {
    const [s, c] = dSinCos(o.yaw);
    axes.push([c, -s], [s, c]); // local X and local Z in world
  }
  const dx = b.cx - a.cx, dz = b.cz - a.cz;
  for (const [axX, axZ] of axes) {
    const proj = (o: typeof a): number => {
      const [s, c] = dSinCos(o.yaw);
      return Math.abs((c * axX - s * axZ) * (o.hx - shrink)) + Math.abs((s * axX + c * axZ) * (o.hz - shrink));
    };
    if (Math.abs(dx * axX + dz * axZ) >= proj(a) + proj(b)) return false;
  }
  return true;
}

// ───────────────────────────── walkability raster ─────────────────────────────

/**
 * Walkability raster at NAV.res over the whole grid: a raster cell is BLOCKED when its centre is within `inflate`
 * (XZ) of a solid box whose height range meets [bandMin, bandMax], or lies in a void cell. Door openings are GATES
 * (index into layout.doors). Block counts (not flags) so a stamp can be undone.
 */
export class Raster {
  readonly res: number;
  readonly nx: number;
  readonly nz: number;
  readonly inflate: number;
  readonly block: Uint16Array;
  readonly voids: Uint8Array;
  readonly gate: Int32Array;
  readonly cellOf: Int32Array; // layout cell index of each raster cell

  constructor(readonly w: number, readonly h: number, opts: { res?: number; inflate?: number } = {}) {
    this.res = opts.res ?? NAV.res;
    this.inflate = opts.inflate ?? NAV.inflate;
    this.nx = Math.round((w * CELL) / this.res);
    this.nz = Math.round((h * CELL) / this.res);
    const n = this.nx * this.nz;
    this.block = new Uint16Array(n);
    this.voids = new Uint8Array(n);
    this.gate = new Int32Array(n).fill(-1);
    this.cellOf = new Int32Array(n);
    const per = CELL / this.res;
    for (let iz = 0; iz < this.nz; iz++) {
      for (let ix = 0; ix < this.nx; ix++) this.cellOf[iz * this.nx + ix] = Math.floor(iz / per) * w + Math.floor(ix / per);
    }
  }

  cx(ix: number): number { return (ix + 0.5) * this.res; }
  cz(iz: number): number { return (iz + 0.5) * this.res; }
  /** raster index at a world point, -1 outside */
  at(x: number, z: number): number {
    const ix = Math.floor(x / this.res), iz = Math.floor(z / this.res);
    if (ix < 0 || iz < 0 || ix >= this.nx || iz >= this.nz) return -1;
    return iz * this.nx + ix;
  }
  centre(i: number): { x: number; z: number } { return { x: this.cx(i % this.nx), z: this.cz(Math.floor(i / this.nx)) }; }

  /** void cells and pool basins are never walkable */
  markVoid(layout: Pick<LevelLayout, 'cells'>): void {
    for (let i = 0; i < this.voids.length; i++) {
      const z = layout.cells[this.cellOf[i]].zone;
      this.voids[i] = z === 'void' || BASIN_ZONES.has(z) ? 1 : 0;
    }
  }

  inBand(b: SolidBox): boolean { return b.cy + b.hy > NAV.bandMin && b.cy - b.hy < NAV.bandMax; }

  /** Raster cells within `inflate` of the box footprint (whatever the height band). */
  cellsNear(b: SolidBox, inflate = this.inflate): number[] {
    const [ex, ez] = boxAabbXZ(b);
    const x0 = Math.max(0, Math.floor((b.cx - ex - inflate) / this.res));
    const x1 = Math.min(this.nx - 1, Math.floor((b.cx + ex + inflate) / this.res));
    const z0 = Math.max(0, Math.floor((b.cz - ez - inflate) / this.res));
    const z1 = Math.min(this.nz - 1, Math.floor((b.cz + ez + inflate) / this.res));
    const out: number[] = [];
    for (let iz = z0; iz <= z1; iz++) {
      const pz = this.cz(iz);
      for (let ix = x0; ix <= x1; ix++) if (pointBoxDistXZ(this.cx(ix), pz, b) < inflate) out.push(iz * this.nx + ix);
    }
    return out;
  }

  /** Add (+1) or remove (-1) a box. Boxes outside the height band are ignored. Returns the cells touched. */
  stamp(b: SolidBox, sign: 1 | -1 = 1): number[] {
    if (!this.inBand(b)) return [];
    const cells = this.cellsNear(b);
    for (const i of cells) this.block[i] += sign;
    return cells;
  }

  isFree(i: number): boolean { return i >= 0 && this.voids[i] === 0 && this.block[i] === 0; }
}

/** 4-connected flood over raster cells where pass(i) is true. */
export function floodRaster(r: Raster, seeds: number[], pass: (i: number) => boolean): Uint8Array {
  const seen = new Uint8Array(r.nx * r.nz);
  const stack: number[] = [];
  for (const s of seeds) if (s >= 0 && !seen[s] && pass(s)) { seen[s] = 1; stack.push(s); }
  while (stack.length) {
    const i = stack.pop()!;
    const ix = i % r.nx;
    const nb = [ix > 0 ? i - 1 : -1, ix < r.nx - 1 ? i + 1 : -1, i - r.nx, i + r.nx];
    for (const j of nb) {
      if (j < 0 || j >= seen.length || seen[j] || !pass(j)) continue;
      seen[j] = 1;
      stack.push(j);
    }
  }
  return seen;
}

/** Build the static raster of a finished layout (walls, pillars, props, void) with door gates. */
export function layoutRaster(layout: LevelLayout, opts: { res?: number; inflate?: number } = {}): Raster {
  const r = new Raster(layout.w, layout.h, opts);
  r.markVoid(layout);
  for (const b of architectureBoxes(layout)) r.stamp(b);
  for (const b of basinBarrierBoxes(layout)) r.stamp(b);
  for (const p of layout.props) for (const b of propBoxes(p)) r.stamp(b);
  stampGates(r, layout);
  return r;
}

export function stampGates(r: Raster, layout: LevelLayout): void {
  layout.doors.forEach((d, di) => {
    const c = cellAt(layout, d.cx, d.cz);
    if (!c) return;
    const slab = doorSlab(d, c.edges[d.side]);
    if (!slab) return;
    for (const i of r.cellsNear(slab)) if (r.voids[i] === 0 && r.block[i] === 0) r.gate[i] = di;
  });
}

export function vec(x: number, y: number, z: number): Vec3 { return { x, y, z }; }
export function round3(v: number): number { return Math.round(v * 1000) / 1000; }
export function rv(v: Vec3): Vec3 { return { x: round3(v.x), y: round3(v.y), z: round3(v.z) }; }
