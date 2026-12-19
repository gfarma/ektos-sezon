// Seeded, deterministic hotel floor generator: generateLevel(floor, seed) → LevelLayout (pure data, Node + browser).
// Only core/rng (one fork per subsystem); every choice iterates arrays in a fixed order. Topology (which cells form
// which room, where doors are) is code; every number and every prop/light/sign rule is floors.json.
//
// Plan of the 'hotel_ring' floor (building coordinates, +X east, +Z south):
//   rows  0..nb-1       north band: guest rooms (2 x nb), windows north
//   row   nb            north corridor, full width; both ends are spurs ending at a window / the emergency exit
//   rows  core          west band rooms | west arm | core (service rooms, optional through-room, optional cross
//                       corridor) | east arm | east band rooms
//   row   nb+cd+1       south corridor, full width
//   rows  south band    guest rooms | office | reception hall (protrudes south, chained entrance + porch) | lounge
// The 'bands' floors (rooms, basement, pool, penthouse) use the same ring of corridors, with every band and the core
// filled from floors.json params.plan block lists: the start hall (the players arrive through its locked entrance:
// elevator, service stairs or chained doors) in the south band, the exit at the far end of the north corridor.
import notesJson from '../config/notes.el.json';
import { Rng } from '../core/rng';
import { propConfig } from '../core/config';
import type { FloorId, ItemKind, MonsterKind, Vec3 } from '../sim/types';
import type {
  AnomalyDef, Cell, DoorDef, EdgeKind, HideSpotDef, ItemSpawnDef, LevelLayout, LightDef, PropDef, RoomDef, Side, SignDef,
} from './layout';
import {
  CELL, DOOR_H, ELEVATOR_W, FLOORS, NAV, OPENING_EDGES, Raster, pointBoxDistXZ, SIDE_DIR, SIDES, SOLID_EDGES, WALL_H, WALL_T, WINDOW_H, WINDOW_SILL,
  WINDOW_W, architectureBoxes, basinBarrierBoxes, boxesOverlapXZ, datan2, dcos, dhypot, dlog, doorSlab, dsin, edgeFrame, edgeKey, edgeMid, floodRaster, hideSpotWorld, interactWorld,
  isBasinZone, lightAnchorWorld, localBoxToWorld, localToWorld, opposite, openingWidth, parseColor, portraitFaceWorld, propBoxes, propLocalBounds,
  resolveFloor, rotXZ, round3, rv, sideFromDir, sideYaw, cameraYaw, stampGates, wrap,
  type BandSpec, type FixtureDef, type FloorParams, type LightRule, type LightStateRule, type PanelSpec, type PropRule, type ResolvedFloor, type SignRule, type SolidBox,
  type SkeletonKind, type TemplateDef, type ZoneDef,
} from './catalog';

const NOTES = notesJson as unknown as { notes: Array<{ id: string; floor: string }> };

type RelSide = 'front' | 'back' | 'left' | 'right';
const REL_SIDES: RelSide[] = ['front', 'back', 'left', 'right'];

interface Frame { ox: number; oz: number; du: [number, number]; dv: [number, number] }

interface Room {
  idx: number;
  id: string;
  tplId: string;
  tpl: TemplateDef;
  zone: string;
  cells: number[];
  tagOf: Map<number, string>;
  frame: Frame;
  number?: string;
  doors: DoorDef[];
  mainDoor: DoorDef | null;
  alias: Record<string, RelSide>;
  /** rooms reached through this room's main door are behind a lock */
  locked: boolean;
  named: Map<string, Placed>;
  elevators: Array<{ cx: number; cz: number; side: Side; id: string }>;
}

interface Placed {
  def: PropDef;
  bodies: SolidBox[]; // full-size boxes (visual overlap)
  cols: SolidBox[]; // collision boxes
  flat: boolean;
  rule?: PropRule;
}

/** Keep-out area. With discs, a body conflicts only if it also comes within r of a disc centre (door swing arcs). */
interface Zone2 { box: SolidBox; owner: string | null; discs?: Array<{ x: number; z: number; r: number }> }

interface Run {
  side: Side;
  /** world along-axis range */ a0: number; a1: number;
  line: number;
  segs: Array<{ a0: number; a1: number; kind: 'solid' | 'window' | 'opening' | 'elevator' }>;
  /** along fractions run in room-frame order when false, reversed when true */ flip: boolean;
  cells: number[];
}

/** The wing of an 'L' / 'T' skeleton (building cells): x0 = first column, w = width (2 bands + 2 arms + court),
 *  court = courtyard columns between the arms, len = rows of the arms (from the far corridor to the ring's north
 *  corridor, exclusive; the last bandDepth of them are the ring's north band rows). */
interface Wing { x0: number; w: number; court: number; len: number }
/** Template choice of the plan being drawn (Generator.leastUsed / noteTpl) for the free band functions. */
interface Dealer { deal(list: readonly string[], rng: Rng): string; note(tpl: string): void }
/** A band of rooms facing a corridor: dir = the side of the corridor the rooms are on; line = the world row (north /
 *  south) or column (west / east) of the rooms' front cells. */
interface BandLine { dir: 'north' | 'south' | 'west' | 'east'; line: number }

/** North band segments of a winged plan, in the order multiBand fills them: the ring's north band west and east of
 *  the wing, the wing's far band, the wing's west and east bands above the junction rooms. */
function wingSegments(W: number, nb: number, g: Wing): number[] {
  return [g.x0, W - g.x0 - g.w, g.w, g.len - nb, g.len - nb];
}

interface SpotCand { pos: Vec3; stand: Vec3; room: Room; zone: string; surface: boolean; propId?: string }

/**
 * Deterministic: the same (floor, seed) gives a byte-identical layout. The generator measures its own fairness
 * (exit distance, hide coverage, fuse count, required props) and, if a check misses, re-rolls with the next
 * deterministic attempt fork (params.generatorAttempts); the layout keeps the requested seed.
 */
export function generateLevel(floor: FloorId, seed: number, opts: GenOptions = {}): LevelLayout {
  const rf = resolveFloor(floor);
  const tries = Math.max(0, opts.maxAttempts ?? rf.def.params.generatorAttempts ?? 1);
  let out: LevelLayout | null = null;
  let skeleton: SkeletonKind = 'ring';
  const fails: string[] = [];
  const log: typeof lastGenStats.attempts = [];
  for (let attempt = 0; attempt < tries; attempt++) {
    const g = new HotelGen(rf, seed >>> 0, attempt, opts.skeleton ?? null);
    const L = g.run();
    skeleton = g.skeleton;
    log.push({ skeleton: g.skeleton, selfCheck: g.selfCheck, skipped: lastGenStats.skipped, relaxed: lastGenStats.relaxed, exit: { ...lastGenStats.exit } });
    if (!g.selfCheck.length) { out = L; break; }
    fails.push(`#${attempt} ${g.skeleton}: ${g.selfCheck.join(', ')}`);
  }
  lastGenStats.fallback = !out;
  if (!out) {
    // every attempt missed its own fairness check: never hand out a failing layout. The floor's fallback plan
    // (params.fallback: a seed and skeleton whose first attempt passes, kept so by the generator test) under the
    // requested seed: still a pure function of (floor, seed), so every peer builds the same.
    const fb = fallbackLevel(floor);
    out = { ...fb.layout, seed: seed >>> 0 };
    skeleton = fb.skeleton;
    if (fb.selfCheck.length) fails.push(`fallback: ${fb.selfCheck.join(', ')}`);
  }
  lastGenStats.attemptFailures = fails;
  lastGenStats.attempts = log;
  lastGenStats.skeleton = skeleton;
  return opts.monster ? withoutDressing(out, opts.monster) : out;
}

/** The floor's fallback layout (params.fallback seed + skeleton, first attempt) and its self-check misses (none
 *  expected: the generator test fails otherwise). */
export function fallbackLevel(floor: FloorId): { layout: LevelLayout; skeleton: SkeletonKind; selfCheck: string[] } {
  const rf = resolveFloor(floor);
  const fb = rf.def.params.fallback ?? { seed: 0, skeleton: 'ring' as SkeletonKind };
  const g = new HotelGen(rf, fb.seed >>> 0, 0, fb.skeleton);
  const layout = g.run();
  return { layout, skeleton: g.skeleton, selfCheck: g.selfCheck };
}

/** generateLevel options. monster: the round's monster; dressing that would double it (the boutique mannequins when
 *  the monster is the Mannequins) is left out. Everything else is identical for every monster, so host and clients
 *  only need to agree on the monster (it travels in RoundStart). skeleton: force a corridor skeleton (tests, the map
 *  sandbox); maxAttempts: override params.generatorAttempts (tests: 0 goes straight to the fallback). The game passes
 *  only monster. */
export interface GenOptions { monster?: MonsterKind; skeleton?: SkeletonKind; maxAttempts?: number }

/** The layout without the props of rules marked unlessMonster = monster (their ids are listed in
 *  layout.shotTargets kind 'dressing:<monster>'). Pure; the input is not changed. */
export function withoutDressing(L: LevelLayout, monster: MonsterKind): LevelLayout {
  const drop = new Set(L.shotTargets.filter((s) => s.kind === `dressing:${monster}`).map((s) => s.id));
  if (!drop.size) return L;
  return { ...L, props: L.props.filter((p) => !drop.has(p.id)), shotTargets: L.shotTargets.filter((s) => !s.kind.startsWith('dressing:')) };
}

/** Debug side-channel of the last generation (placement failures), for tests and the debug PNG tool. */
export const lastGenStats: { skipped: string[]; relaxed: string[]; reasons: Record<string, number>; attemptFailures: string[]; skeleton: SkeletonKind; fallback: boolean;
  attempts: Array<{ skeleton: SkeletonKind; selfCheck: string[]; skipped: string[]; relaxed: string[]; exit: { planM: number; rasterM: number } }>;
  /** the last attempt's exit walk: the plan's estimate and the self-check's raster measurement (m) */
  exit: { planM: number; rasterM: number } } =
  { skipped: [], relaxed: [], reasons: {}, attemptFailures: [], skeleton: 'ring', fallback: false, attempts: [], exit: { planM: 0, rasterM: 0 } };
const REASONS: Record<string, number> = {};
function why(r: string): null { REASONS[r] = (REASONS[r] ?? 0) + 1; return null; }

class HotelGen {
  private readonly P: FloorParams;
  private readonly Z: Record<string, ZoneDef>;
  private readonly T: Record<string, TemplateDef>;
  private readonly root: Rng;
  private w = 0;
  private h = 0;
  private cells: Cell[] = [];
  private cellRoom: Int32Array = new Int32Array(0);
  private rooms: Room[] = [];
  private openings = new Map<string, EdgeKind>();
  private doors: DoorDef[] = [];
  private props: PropDef[] = [];
  private placed: Placed[] = [];
  private keepouts: Zone2[] = [];
  private hide: HideSpotDef[] = [];
  /** exit points of placed hide spots: later props keep params.hideExitClearM away from them */
  private hideExits: Array<{ x: number; z: number }> = [];
  /** eyes of placed hide spots: no later prop body may hold one (the hidden player would look from inside it) */
  private hideEyes: Array<{ x: number; y: number; z: number; propId: string }> = [];
  /** sight lines of placed hide spots (points at eye height, params.hideView): no later prop body may cover one */
  private hideViews: Array<{ x: number; z: number; pts: Vec3[] }> = [];
  private items: ItemSpawnDef[] = [];
  private lights: LightDef[] = [];
  private anomalies: AnomalyDef[] = [];
  private signs: SignDef[] = [];
  private raster!: Raster;
  private archBoxes: SolidBox[] = [];
  private archByCell = new Map<number, SolidBox[]>();
  private propSeq = 0;
  private corridor!: Room;
  /** the hall the players start in (the lobby's reception) */
  private start!: Room;
  private exitInfo!: { porch: Room; cell: number; side: Side; door: DoorDef };
  /** a panel put beside the exit door (PanelSpec.at 'exit') */
  private exitPanel: Placed | null = null;
  /** props of rules with unlessMonster (dressing:<monster> shot targets) */
  private dressing: Array<{ monster: string; id: string; pos: Vec3; room: string }> = [];
  private entranceDoor!: DoorDef;
  private spawnPts: Vec3[] = [];
  private spawnYaw = 0;
  private panel: LevelLayout['panel'] | null = null;
  private stats = { skipped: [] as string[], relaxed: [] as string[] };
  /** the corridor skeleton this attempt built */
  skeleton: SkeletonKind = 'ring';

  /** fairness checks this attempt missed (empty = accepted) */
  selfCheck: string[] = [];

  constructor(private readonly rf: ResolvedFloor, private readonly seed: number, attempt = 0, private readonly forceSkeleton: SkeletonKind | null = null) {
    this.P = rf.def.params;
    this.Z = rf.def.zones;
    this.T = rf.def.templates;
    const base = new Rng((seed ^ 0x5eed1e7) >>> 0);
    this.root = attempt === 0 ? base : base.fork(`attempt:${attempt}`);
  }

  run(): LevelLayout {
    const rPlan = this.root.fork('plan');
    const rDoors = this.root.fork('doors');
    const rEdges = this.root.fork('edges');
    const rProps = this.root.fork('props');
    const rLights = this.root.fork('lights');
    const rSigns = this.root.fork('signs');
    const rItems = this.root.fork('items');
    const rAnoms = this.root.fork('anomalies');
    // the skeleton follows the seed alone (every attempt of a seed builds the same skeleton)
    const rSkel = new Rng((this.seed ^ 0x5ce1e7a) >>> 0);
    this.plan(rPlan, rSkel);
    this.connect(rDoors);
    this.buildEdges(rEdges);
    this.buildRaster();
    this.computeAnchors();
    this.computeKeepouts();
    // door / elevator signs first: they reserve their wall area, so furniture never hides them
    this.placeSigns(rSigns, 'door');
    this.furnish(rProps);
    this.ensureHideCoverage(rProps.fork('cover'));
    this.placeExitDoorSign();
    this.placeExitPanel(rProps.fork('exit-panel'));
    this.placeLights(rLights);
    this.placeExitSigns();
    this.placeSigns(rSigns, 'wall');
    this.placeSpawn();
    this.placeItems(rItems);
    this.placeAnomalies(rAnoms);
    lastGenStats.skipped = this.stats.skipped;
    lastGenStats.relaxed = this.stats.relaxed;
    lastGenStats.reasons = { ...REASONS };
    for (const k of Object.keys(REASONS)) delete REASONS[k];
    const layout = this.assemble(rAnoms.fork('monster'));
    this.runSelfCheck(layout);
    return layout;
  }

  /** The generator's own fairness measurements (raster Dijkstra, 8-connected: a little longer than the smoothed
   *  nav paths, hence the margins). */
  private runSelfCheck(L: LevelLayout): void {
    const P = this.P;
    const SC = P.selfCheck;
    const out: string[] = [];
    const dSpawn = this.distField(this.spawnPts[0]);
    const inside = { x: L.exit.pos.x + dsin(L.exit.yaw) * 0.8, y: 0, z: L.exit.pos.z + dcos(L.exit.yaw) * 0.8 };
    const de = dSpawn[this.raster.at(inside.x, inside.z)];
    if (!(de >= P.minExitDistance * SC.exitFactor + SC.exitSlackM)) out.push(`exit ${de.toFixed(1)}m`);
    lastGenStats.exit = { planM: this.planExitM, rasterM: de };
    const kinds = objectiveKinds(P);
    const nObj = L.items.filter((i) => kinds.some((k) => k.item === i.kind)).length;
    const want = kinds.reduce((a, k) => a + k.count, 0);
    if (nObj !== want) out.push(`objective items ${nObj}/${want}`);
    // every objective item can be picked up: a free raster cell reachable from the spawn without keys within
    // selfCheck.itemReachM of it (an item on a nightstand boxed in by a bed and a turned armchair was not)
    {
      const r = this.raster, reachM = SC.itemReachM ?? Infinity;
      const R0 = Math.ceil(reachM / r.res);
      for (const it of L.items.filter((i) => kinds.some((k) => k.item === i.kind))) {
        const ix0 = Math.floor(it.pos.x / r.res), iz0 = Math.floor(it.pos.z / r.res);
        let ok = false;
        for (let dz = -R0; dz <= R0 && !ok; dz++) for (let dx = -R0; dx <= R0 && !ok; dx++) {
          const ix = ix0 + dx, iz = iz0 + dz;
          if (ix < 0 || iz < 0 || ix >= r.nx || iz >= r.nz) continue;
          const i = iz * r.nx + ix, c = r.centre(i);
          if (dhypot(c.x - it.pos.x, c.z - it.pos.z) <= reachM && r.isFree(i) && Number.isFinite(dSpawn[i])) ok = true;
        }
        if (!ok) out.push(`item ${it.id} out of reach`);
        // where a searching player looks (surfaceBand): an objective item left on the floor (its last resort) re-rolls
        if (!(it.pos.y >= FLOORS.surfaceBand[0] - 1e-6 && it.pos.y <= FLOORS.surfaceBand[1] + 1e-6)) out.push(`item ${it.id} off the surfaces`);
      }
    }
    const req = this.stats.skipped.filter((x) => x.includes('REQUIRED'));
    if (req.length) out.push(`required ${req.join('/')}`);
    // every free raster cell reachable from the spawn (doors as passages, locked or not)
    {
      const r = this.raster;
      const seen = floodRaster(r, [r.at(this.spawnPts[0].x, this.spawnPts[0].z)], (i) => r.voids[i] === 0 && r.block[i] === 0);
      let lost = 0;
      for (let i = 0; i < seen.length; i++) if (!seen[i] && r.isFree(i)) lost++;
      if (lost) out.push(`unreachable ${lost}`);
    }
    for (const room of this.rooms) {
      if (this.Z[room.zone]?.hideExempt) continue;
      const n = this.hide.filter((h) => h.room === room.id).length;
      if (n < P.minHideSpotsPerZone) out.push(`hides ${room.id} ${n}`);
    }
    const hd = this.worstHide2(dSpawn).d;
    if (hd > P.maxHideDistanceM - SC.hideSlackM) out.push(`hide2 ${hd.toFixed(1)}m`);
    this.selfCheck = out;
  }

  /** Raster distance to the 2nd-nearest distinct hide spot exit (hide spots of unlocked rooms) for every cell.
   *  Dijkstra with two labels per cell (the two nearest distinct sources so far): a source is only pushed into a cell
   *  when it improves one of them, so each source floods only its own 2nd-order region. The labels are kept, so a
   *  hide spot added later floods in incrementally (addHideSource). */
  private hideField2(): Float64Array {
    const r = this.raster;
    const n = r.nx * r.nz;
    const F = {
      t1d: new Float64Array(n).fill(Infinity), t2d: new Float64Array(n).fill(Infinity),
      t1s: new Int32Array(n).fill(-1), t2s: new Int32Array(n).fill(-1), passA: new Uint8Array(n), sources: 0,
    };
    for (let i = 0; i < n; i++) F.passA[i] = r.voids[i] === 0 && r.block[i] === 0 && (r.gate[i] < 0 || !this.doors[r.gate[i]].lockedAtStart) ? 1 : 0;
    this.hf2 = F;
    const src = this.hide.filter((h) => !this.rooms.find((x) => x.id === h.room)?.locked).map((h) => h.exit);
    this.floodHide2(src);
    return F.t2d;
  }

  /** The kept 2-label field of hideField2(); null until it ran. */
  private hf2: { t1d: Float64Array; t2d: Float64Array; t1s: Int32Array; t2s: Int32Array; passA: Uint8Array; sources: number } | null = null;

  /** Flood new hide exits into the kept 2-label field (new obstacles since hideField2 are not seen: the self-check
   *  recomputes from scratch). */
  private floodHide2(src: Vec3[]): void {
    const r = this.raster, F = this.hf2!;
    const { t1d, t2d, t1s, t2s, passA } = F;
    const NS = 1 << 16; // heap code = cell * NS + source
    const heap = new MinHeap();
    /** offer distance d from source k to cell j; true if it became one of the cell's two labels */
    const relax = (j: number, k: number, d: number): boolean => {
      if (k === t1s[j]) { if (d >= t1d[j]) return false; t1d[j] = d; return true; }
      if (k === t2s[j]) {
        if (d >= t2d[j]) return false;
        if (d < t1d[j]) { t2s[j] = t1s[j]; t2d[j] = t1d[j]; t1s[j] = k; t1d[j] = d; } else t2d[j] = d;
        return true;
      }
      if (d < t1d[j]) { t2s[j] = t1s[j]; t2d[j] = t1d[j]; t1s[j] = k; t1d[j] = d; return true; }
      if (d < t2d[j]) { t2s[j] = k; t2d[j] = d; return true; }
      return false;
    };
    for (const p of src) { const k = F.sources++; const i = r.at(p.x, p.z); if (i >= 0 && relax(i, k, 0)) heap.push(i * NS + k, 0); }
    const D = r.res * Math.SQRT2, O = r.res;
    while (heap.size) {
      const code = heap.pop(), d = heap.key;
      const i = Math.floor(code / NS), k = code - i * NS;
      if (!((t1s[i] === k && t1d[i] === d) || (t2s[i] === k && t2d[i] === d))) continue; // stale
      const ix = i % r.nx, iz = Math.floor(i / r.nx);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const jx = ix + dx, jz = iz + dz;
        if (jx < 0 || jz < 0 || jx >= r.nx || jz >= r.nz) continue;
        const j = jz * r.nx + jx;
        if (!passA[j]) continue;
        if (dx && dz && (!passA[iz * r.nx + jx] || !passA[jz * r.nx + ix])) continue;
        const nd = d + (dx && dz ? D : O);
        if (relax(j, k, nd)) heap.push(j * NS + k, nd);
      }
    }
  }

  /** Worst 2nd-nearest hide distance over free raster cells reachable from the spawn (dSpawn finite). fresh = false
   *  reads the kept field (after incremental floods) instead of recomputing it. */
  private worstHide2(dSpawn: Float64Array, fresh = true): { d: number; i: number } {
    const r = this.raster;
    const d2 = fresh || !this.hf2 ? this.hideField2() : this.hf2.t2d;
    let wd = 0, wi = -1;
    for (let i = 0; i < d2.length; i++) {
      if (!r.isFree(i) || !Number.isFinite(dSpawn[i]) || r.gate[i] >= 0) continue;
      if (d2[i] > wd) { wd = d2[i]; wi = i; }
    }
    return { d: wd, i: wi };
  }

  // ───────────────────────────── plan ─────────────────────────────

  private idx(cx: number, cz: number): number { return cz * this.w + cx; }

  private newRoom(id: string, tplId: string, frame: Frame, extra: Partial<Room> = {}): Room {
    const tpl = this.T[tplId];
    if (!tpl) throw new Error(`floors.json: missing template ${tplId}`);
    const r: Room = {
      idx: this.rooms.length, id, tplId, tpl, zone: tpl.zone, cells: [], tagOf: new Map(), frame,
      doors: [], mainDoor: null, alias: {}, locked: false, named: new Map(), elevators: [], ...extra,
    };
    this.rooms.push(r);
    return r;
  }

  private assign(room: Room, cx: number, cz: number, tag = 'all'): void {
    const i = this.idx(cx, cz);
    if (this.cellRoom[i] >= 0) throw new Error(`generator: cell ${cx},${cz} assigned twice (${this.rooms[this.cellRoom[i]].id} / ${room.id})`);
    this.cellRoom[i] = room.idx;
    room.cells.push(i);
    room.tagOf.set(i, tag);
  }

  /** Assign a rectangle of cells in a room frame: u in [0, nu), v in [0, nv). */
  private fillFrame(room: Room, nu: number, nv: number, tag: (u: number, v: number) => string = () => 'all'): void {
    const f = room.frame;
    for (let v = 0; v < nv; v++) {
      for (let u = 0; u < nu; u++) this.assign(room, f.ox + f.du[0] * u + f.dv[0] * v, f.oz + f.du[1] * u + f.dv[1] * v, tag(u, v));
    }
  }

  private plan(rng: Rng, rSkel: Rng): void {
    // the skeleton is the seed's; the plan is re-drawn (same rng, next draws) while the walk from the start hall to
    // the exit along the corridors is clearly too short for the self-check (selfCheck.planTries, planExitMarginM)
    const kind = this.skeletonKind(rSkel);
    const SC = this.P.selfCheck;
    const tries = Math.max(1, SC.planTries ?? 1);
    const skipped0 = this.stats.skipped.length;
    for (let t = 0; t < tries; t++) {
      this.rooms = [];
      this.tplUsed = {};
      this.stats.skipped.length = skipped0;
      if (this.rf.def.generator === 'bands') this.planBands(rng, kind);
      else this.planRing(rng, kind);
      this.planExitM = this.planExitEstimate();
      if (this.planExitM >= this.P.minExitDistance * SC.exitFactor + SC.exitSlackM + (SC.planExitMarginM ?? 0)) break;
    }
    // cells array
    this.cells = [];
    for (let cz = 0; cz < this.h; cz++) {
      for (let cx = 0; cx < this.w; cx++) {
        const ri = this.cellRoom[this.idx(cx, cz)];
        const room = ri >= 0 ? this.rooms[ri] : null;
        const zone = room ? this.zoneOfCell(room, this.idx(cx, cz)) : 'void';
        const zd = this.Z[zone];
        this.cells.push({
          cx, cz, zone, room: room ? room.id : '', edges: ['open', 'open', 'open', 'open'],
          floorMat: zd ? zd.floor : '', ceilMat: zd ? zd.ceiling : '', wallMat: zd ? zd.wall : '',
        });
      }
    }
  }

  private planRing(rng: Rng, kind: SkeletonKind): void {
    const P = this.P;
    const nb = P.bandDepth, cd = P.coreDepth, m = P.margin;
    // (width, south blocks, wing) whose guest-room count is inside params.guestRooms:
    // north band segments / 2 + west and east bands cd + south band (W - office - hall - lounge) / 2
    const build = (k: SkeletonKind): Array<{ W: number; combo: number[]; wing: Wing | null }> => {
      const out: Array<{ W: number; combo: number[]; wing: Wing | null }> = [];
      for (let hw = Math.ceil(P.buildingWidth[0] / 2); hw <= Math.floor(P.buildingWidth[1] / 2); hw++) {
        for (const combo of P.southBlocks) {
          const rest = 2 * hw - (combo[0] + combo[1] + combo[2]);
          if (rest < 0 || rest % 2) continue;
          for (const wing of this.wingOptions(k, 2 * hw, nb)) {
            const segs = wing ? wingSegments(2 * hw, nb, wing) : [2 * hw];
            if (segs.some((s) => s % 2)) continue;
            const guests = segs.reduce((a, s) => a + s / 2, 0) + cd + rest / 2;
            if (guests >= P.guestRooms[0] && guests <= P.guestRooms[1]) out.push({ W: 2 * hw, combo, wing });
          }
        }
      }
      return out;
    };
    let plans = build(kind);
    if (!plans.length) plans = build('ring');
    if (!plans.length) throw new Error(`floors.json: no buildingWidth x southBlocks gives guestRooms ${P.guestRooms.join('..')}`);
    const { W, combo, wing } = rng.pick(plans);
    this.skeleton = wing ? kind : 'ring';
    const prot = rng.int(P.receptionProtrude[0], P.receptionProtrude[1]);
    // a wing adds rows north of the ring: its far band and corridor, then its arms down to the north corridor
    const off = wing ? wing.len + 1 : 0;
    const zNC = off + nb, zC0 = zNC + 1, zSC = zNC + cd + 1, zS0 = zSC + 1, zP0 = zS0 + nb, zVest = zP0 + prot;
    const xWC = nb, xC0 = nb + 1, xEC = W - nb - 1;
    this.w = W + 2 * m;
    this.h = zVest + 1 + 2 * m;
    const X = (bx: number): number => bx + m, Zc = (bz: number): number => bz + m;
    this.cellRoom = new Int32Array(this.w * this.h).fill(-1);

    // corridor
    const corr = this.newRoom('corridor', 'corridor', { ox: X(0), oz: Zc(zNC), du: [1, 0], dv: [0, 1] });
    this.corridor = corr;
    for (let bx = 0; bx < W; bx++) { this.assign(corr, X(bx), Zc(zNC)); this.assign(corr, X(bx), Zc(zSC)); }
    for (let bz = zC0; bz < zC0 + cd; bz++) { this.assign(corr, X(xWC), Zc(bz)); this.assign(corr, X(xEC), Zc(bz)); }

    const guest: Room[] = [];
    const guestRoom = (fr: Frame): void => {
      // bath at u = 1; the frame is mirrored by the caller so neighbours share bathroom walls
      const r = this.newRoom(`room:?${guest.length}`, 'guest_room', fr);
      this.fillFrame(r, 2, nb, (u, v) => (v === 0 ? (u === 0 ? 'entry' : 'bath') : 'bed'));
      guest.push(r);
    };
    /** guest rooms in pairs along a band line from a0 (world cell), len cells */
    const guestRun = (bl: BandLine, a0: number, len: number): void => {
      for (let k = 0; k < len / 2; k++) guestRoom(this.bandFrame(bl, a0 + 2 * k, true, k % 2 === 0));
    };
    // north band: front = +Z (corridor south of the rooms), back = -Z; split around the wing
    const north: BandLine = { dir: 'north', line: Zc(zNC - 1) };
    if (!wing) guestRun(north, X(0), W);
    else { guestRun(north, X(0), wing.x0); guestRun(north, X(wing.x0 + wing.w), W - wing.x0 - wing.w); }
    // west / east bands: front faces the arm
    for (let j = 0; j < cd / 2; j++) {
      const z0 = Zc(zC0 + 2 * j);
      const even = j % 2 === 0;
      guestRoom(this.bandFrame({ dir: 'west', line: X(nb - 1) }, z0, true, even));
      guestRoom(this.bandFrame({ dir: 'east', line: X(W - nb) }, z0, true, even));
    }
    // south band
    const [ow, rw, lw] = combo;
    const rest = W - (ow + rw + lw);
    if (rest < 0 || rest % 2) throw new Error(`floors.json: southBlocks ${combo} do not fit width ${W}`);
    const left = 2 * rng.int(0, rest / 2);
    const officeWest = rng.chance(0.5);
    const xb = left;
    const xOffice = officeWest ? xb : xb + lw + rw;
    const xRec = officeWest ? xb + ow : xb + lw;
    const xLounge = officeWest ? xb + ow + rw : xb;
    const south: BandLine = { dir: 'south', line: Zc(zS0) };
    guestRun(south, X(0), left);
    guestRun(south, X(left + ow + rw + lw), W - (left + ow + rw + lw));

    // office: front faces the reception (its door is in the shared wall)
    const office = this.newRoom('office', 'office', officeWest
      ? { ox: X(xOffice + ow - 1), oz: Zc(zS0), du: [0, 1], dv: [-1, 0] }
      : { ox: X(xOffice), oz: Zc(zS0), du: [0, 1], dv: [1, 0] });
    this.fillFrame(office, nb, ow);
    // reception hall: front = corridor (north), back = entrance (south)
    const rec = this.newRoom('reception', 'reception', { ox: X(xRec), oz: Zc(zS0), du: [1, 0], dv: [0, 1] });
    this.start = rec;
    this.fillFrame(rec, rw, nb + prot);
    rec.alias = officeWest ? { desk: 'left', nondesk: 'right' } : { desk: 'right', nondesk: 'left' };
    const lounge = this.newRoom('lounge', 'lounge', { ox: X(xLounge), oz: Zc(zS0), du: [1, 0], dv: [0, 1] });
    this.fillFrame(lounge, lw, nb);

    // core
    const cw = xEC - xC0;
    let through = 0;
    let cross = false;
    if (rng.chance(P.throughRoomChance)) {
      const tw = rng.int(P.throughRoomWidth[0], P.throughRoomWidth[1]);
      if (cw - tw >= P.minSplitWidth) through = tw;
    }
    if (rng.chance(P.crossCorridorChance) && cw - through - 1 >= P.minSplitWidth) cross = true;
    const splits = splitWidths(cw - through - (cross ? 1 : 0), rng);
    type Block = { kind: 'split' | 'through' | 'cross'; w: number };
    const blocks: Block[] = splits.map((sw) => ({ kind: 'split', w: sw }));
    if (through) blocks.splice(rng.int(0, blocks.length), 0, { kind: 'through', w: through });
    if (cross) blocks.splice(rng.int(1, blocks.length - 1), 0, { kind: 'cross', w: 1 });
    const northRooms: Room[] = [], southRooms: Room[] = [];
    let bx = xC0;
    const half = cd / 2;
    for (const b of blocks) {
      if (b.kind === 'cross') {
        for (let bz = zC0; bz < zC0 + cd; bz++) this.assign(corr, X(bx), Zc(bz));
      } else if (b.kind === 'through') {
        const r = this.newRoom('tv_room', 'tv_room', { ox: X(bx), oz: Zc(zC0), du: [1, 0], dv: [0, 1] });
        this.fillFrame(r, b.w, cd);
      } else {
        const n = this.newRoom('?', 'storage', { ox: X(bx), oz: Zc(zC0), du: [1, 0], dv: [0, 1] });
        this.fillFrame(n, b.w, half);
        const s = this.newRoom('?', 'storage', { ox: X(bx + b.w - 1), oz: Zc(zC0 + cd - 1), du: [-1, 0], dv: [0, -1] });
        this.fillFrame(s, b.w, half);
        northRooms.push(n);
        southRooms.push(s);
      }
      bx += b.w;
    }
    // assign service templates to split rooms
    const recDoorX = X(xRec + Math.floor(rw / 2));
    const take = (list: Room[], pick: (r: Room) => number): Room | null => {
      const free = list.filter((r) => r.id === '?');
      if (!free.length) return null;
      let best = free[0], bestS = -Infinity;
      for (const r of free) { const s = pick(r); if (s > bestS) { bestS = s; best = r; } }
      return best;
    };
    const centreX = (r: Room): number => r.cells.reduce((a, i) => a + (i % this.w), 0) / r.cells.length;
    const setTpl = (r: Room | null, tplId: string): void => {
      if (!r) return;
      r.id = tplId;
      r.tplId = tplId;
      r.tpl = this.T[tplId];
      r.zone = r.tpl.zone;
      this.noteTpl(tplId);
    };
    const jitter = (): number => rng.next() * 3;
    const elev = take(southRooms, (r) => -Math.abs(centreX(r) - recDoorX) + jitter());
    setTpl(elev, 'elevator_lobby');
    // the core room far from the reception (the lobby's electrical room; params.ringFar, null = a filler)
    const far = P.ringFar === undefined ? 'electrical' : P.ringFar;
    const farPick = take(northRooms, (r) => Math.abs(centreX(r) - recDoorX) + jitter());
    if (far) setTpl(farPick, far);
    // the boutique (floors with that template): a shop front on the south corridor, near the reception
    if (this.T.boutique) setTpl(take(southRooms, (r) => -Math.abs(centreX(r) - recDoorX) + jitter()) ?? take(northRooms, () => rng.next()), 'boutique');
    const elevBlockNorth = elev ? northRooms[southRooms.indexOf(elev)] : null;
    setTpl(elevBlockNorth && elevBlockNorth.id === '?' ? elevBlockNorth : take([...northRooms, ...southRooms], () => rng.next()), 'stair');
    setTpl(take([...northRooms, ...southRooms], () => rng.next()), 'linen');
    const fillers = ['storage', 'staff'];
    let fi = rng.int(0, 1);
    for (const r of [...northRooms, ...southRooms]) if (r.id === '?') setTpl(r, fillers[fi++ % fillers.length]);

    // the wing: its far band of guest rooms, its arms (guest rooms outside, the courtyard between), and a service room
    // on each side where it meets the ring
    if (wing) {
      const wb = this.buildWing(wing, nb, zNC, X, Zc, rng, this.P.skeletons!.junction);
      guestRun(wb.top, X(wing.x0), wing.w);
      guestRun(wb.west, Zc(nb + 1), wing.len - nb);
      guestRun(wb.east, Zc(nb + 1), wing.len - nb);
    }
    // unique ids for repeated templates
    const seen = new Map<string, number>();
    for (const r of this.rooms) {
      if (r.tplId === 'guest_room' || r.tplId === 'corridor') continue;
      const n = (seen.get(r.id) ?? 0) + 1;
      seen.set(r.id, n);
      if (n > 1) r.id = `${r.id}:${n}`;
    }

    // exterior porches: emergency exit at the far end of the north corridor (of the wing's corridor when there is a
    // wing), entrance vestibule below the hall
    const ex = wing ? { x0: wing.x0, x1: wing.x0 + wing.w - 1, z: nb } : { x0: 0, x1: W - 1, z: zNC };
    const exitWest = this.pickExitSide(rec, X(ex.x0), X(ex.x1), Zc(ex.z), rng);
    const pcx = exitWest ? X(ex.x0 - 1) : X(ex.x1 + 1);
    const porch = this.newRoom('exit_porch', 'porch', { ox: pcx, oz: Zc(ex.z), du: [0, 1], dv: [exitWest ? -1 : 1, 0] });
    this.assign(porch, pcx, Zc(ex.z));
    const exitCell = this.idx(exitWest ? X(ex.x0) : X(ex.x1), Zc(ex.z));
    const exitSide: Side = exitWest ? 3 : 1;
    const vcx = X(xRec + Math.floor(rw / 2));
    const vest = this.newRoom('entrance_porch', 'porch', { ox: vcx, oz: Zc(zVest), du: [1, 0], dv: [0, 1] });
    this.assign(vest, vcx, Zc(zVest));

    // guest room numbers: clockwise around the building from the reception door
    this.numberGuests(guest, recDoorX, Zc(zSC));
    this.exitInfo = { porch, cell: exitCell, side: exitSide, door: null as unknown as DoorDef };
  }

  /** Walk from the players' spawn to the exit door as the plan stands (before doors and props), on the cell grid,
   *  8-connected (a diagonal step only between two open cells): from the start hall's back row through the hall,
   *  the corridors and the rooms that can be walked through (through rooms, alcoves, a room with an arch to the
   *  hall) to the exit cell. A coarse stand-in for the self-check's raster walk (that one is measured later). */
  private planExitEstimate(): number {
    const hall = this.start;
    const nu = this.extentU(hall), nv = this.extentV(hall);
    const open = new Uint8Array(this.w * this.h);
    for (const r of this.rooms) {
      if (r === this.corridor || r === hall || r.tpl.shape === 'through' || r.tpl.shape === 'alcove' || r.tpl.archToStart) for (const i of r.cells) open[i] = 1;
    }
    const to = this.exitInfo.cell;
    const dist = new Float64Array(this.w * this.h).fill(Infinity);
    const heap = new MinHeap();
    for (let u = 0; u < nu; u++) { const i = this.idx(...this.frameCell(hall, u, nv - 1)); dist[i] = 0; heap.push(i, 0); }
    while (heap.size) {
      const i = heap.pop(), d = heap.key;
      if (d > dist[i]) continue;
      if (i === to) break;
      const cx = i % this.w, cz = Math.floor(i / this.w);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const nx = cx + dx, nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= this.w || nz >= this.h) continue;
        const j = this.idx(nx, nz);
        if (!open[j]) continue;
        if (dx && dz && (!open[this.idx(cx + dx, cz)] || !open[this.idx(cx, cz + dz)])) continue;
        const nd = d + (dx && dz ? Math.SQRT2 : 1);
        if (nd < dist[j]) { dist[j] = nd; heap.push(j, nd); }
      }
    }
    return Number.isFinite(dist[to]) ? CELL * (dist[to] + 0.5) - this.P.spawn.fromEntranceM : Infinity;
  }
  /** planExitEstimate() of the plan that was kept */
  private planExitM = 0;
  /** Rooms of each template in the plan being drawn (every template decision so far: band blocks when their band is
   *  dealt, core and junction rooms when set). Fillers go to the least-used template of their list (ties by seed), so
   *  a floor with a wing does not repeat one service room while its lists have others. */
  private tplUsed: Record<string, number> = {};
  private noteTpl(t: string): void { this.tplUsed[t] = (this.tplUsed[t] ?? 0) + 1; }
  /** The least-used template of `list` so far (ties: a seeded order). Not counted: the caller notes what it sets. */
  private leastUsed(list: readonly string[], rng: Rng): string {
    let best = list[0], bc = Infinity;
    for (const t of rng.shuffle([...list])) { const c = this.tplUsed[t] ?? 0; if (c < bc) { bc = c; best = t; } }
    return best;
  }
  private readonly dealer: Dealer = { deal: (list, rng) => { const t = this.leastUsed(list, rng); this.noteTpl(t); return t; }, note: (t) => this.noteTpl(t) };

  /** The skeleton of this generation: params.skeletons weights (GenOptions.skeleton forces one). */
  private skeletonKind(rng: Rng): SkeletonKind {
    if (this.forceSkeleton) return this.forceSkeleton;
    const S = this.P.skeletons;
    return S ? pickWeighted(rng, S.weights) as SkeletonKind : 'ring';
  }

  /** Every placement of the wing of a skeleton on a building W cells wide (null alone: the plain ring). */
  private wingOptions(kind: SkeletonKind, W: number, nb: number): Array<Wing | null> {
    if (kind === 'ring' || !this.P.skeletons) return [null];
    const S = this.P.skeletons.wing;
    const out: Wing[] = [];
    for (let court = S.court[0]; court <= S.court[1]; court++) {
      const w = 2 * nb + 2 + court;
      for (let len = S.len[0]; len <= S.len[1]; len++) {
        if (len <= nb || w > W) continue;
        if (kind === 'L') {
          // at either end: the wing's outer arm continues the ring's arm
          out.push({ x0: 0, w, court, len });
          if (W > w) out.push({ x0: W - w, w, court, len });
          continue;
        }
        // 'T': near the middle, with a north band segment of at least minSide cells on each side
        const mid = (W - w) / 2;
        for (let x0 = Math.ceil(mid - S.tShift); x0 <= Math.floor(mid + S.tShift); x0++) {
          if (x0 >= S.minSide && W - w - x0 >= S.minSide) out.push({ x0, w, court, len });
        }
      }
    }
    return out;
  }

  /** The wing's corridors (far corridor + two arms down to the ring's north corridor), its courtyard (void cells) and
   *  the two junction rooms (rows of the ring's north band, beside the arms). Returns the band lines of the wing's
   *  guest/fill bands: the far band (north of the far corridor) and the arms' outer bands above the junctions. */
  private buildWing(wing: Wing, nb: number, zNC: number, X: (b: number) => number, Zc: (b: number) => number, rng: Rng,
    junction: string[]): { top: BandLine; west: BandLine; east: BandLine } {
    const corr = this.corridor;
    const armW = wing.x0 + nb, armE = wing.x0 + wing.w - nb - 1;
    for (let bx = wing.x0; bx < wing.x0 + wing.w; bx++) this.assign(corr, X(bx), Zc(nb));
    for (let bz = nb + 1; bz < zNC; bz++) { this.assign(corr, X(armW), Zc(bz)); this.assign(corr, X(armE), Zc(bz)); }
    const zJ = zNC - nb; // first row of the ring's north band
    // two different service rooms when the list allows; with skeletons.stair, one of them (side by seed) is the wing's
    // own stairwell
    const stair = this.P.skeletons?.stair;
    const stairSide = stair && this.T[stair] ? (rng.chance(0.5) ? 'W' : 'E') : null;
    const tplW0 = this.leastUsed(junction, rng);
    this.noteTpl(tplW0);
    const restJ = junction.filter((t) => t !== tplW0);
    const tplE0 = stairSide ? stair! : this.leastUsed(restJ.length ? restJ : junction, rng);
    this.noteTpl(tplE0);
    const tplW = stairSide === 'W' ? tplE0 : tplW0;
    const tplE = stairSide === 'W' ? tplW0 : tplE0;
    const jw = this.newRoom(tplW, tplW, { ox: X(armW - 1), oz: Zc(zJ), du: [0, 1], dv: [-1, 0] });
    this.fillFrame(jw, nb, nb);
    const je = this.newRoom(tplE, tplE, { ox: X(armE + 1), oz: Zc(zJ), du: [0, 1], dv: [1, 0] });
    this.fillFrame(je, nb, nb);
    return { top: { dir: 'north', line: Zc(nb - 1) }, west: { dir: 'west', line: X(armW - 1) }, east: { dir: 'east', line: X(armE + 1) } };
  }

  /** Frame of a band block starting at a0 (world cell along the band). Guest rooms are mirrored pairwise (even/odd)
   *  so neighbours share their bathroom wall. */
  private bandFrame(bl: BandLine, a0: number, guest: boolean, even: boolean): Frame {
    const a = guest && !even ? a0 + 1 : a0;
    const s = guest && !even ? -1 : 1;
    switch (bl.dir) {
      case 'north': return { ox: a, oz: bl.line, du: [s, 0], dv: [0, -1] };
      case 'south': return { ox: a, oz: bl.line, du: [s, 0], dv: [0, 1] };
      case 'west': return { ox: bl.line, oz: a, du: [0, s], dv: [-1, 0] };
      default: return { ox: bl.line, oz: a, du: [0, s], dv: [1, 0] };
    }
  }

  /** 'bands' floors: the ring of corridors of the lobby plan; every band and the core filled from params.plan. */
  private planBands(rng: Rng, kind: SkeletonKind): void {
    const PL = this.P.plan;
    if (!PL) throw new Error(`floors.json: floor ${this.rf.source} has generator 'bands' but no params.plan`);
    const nb = PL.bandDepth, cd = PL.coreDepth, m = PL.margin;
    const hallSpec = PL.south.hall;
    const southSpec: BandSpec = { blocks: [{ tpl: hallSpec.tpl, w: hallSpec.w }, ...(PL.south.blocks ?? [])], fill: PL.south.fill };
    // the wing's own bands (segments 2..4 of wingSegments) take plan.wingFill when the floor has one
    const wingFills = [undefined, undefined, PL.wingFill, PL.wingFill, PL.wingFill];
    // (width, core, wing) combinations every band can be filled with; the core needs enough split rooms for core.blocks
    const build = (k: SkeletonKind): Array<{ W: number; through: number[]; wing: Wing | null }> => {
      const out: Array<{ W: number; through: number[]; wing: Wing | null }> = [];
      for (let W = PL.width[0]; W <= PL.width[1]; W++) {
        if (W % 2) continue;
        if (!bandSequence(southSpec, W, null, this.T)) continue;
        if (!bandSequence(PL.west, cd, null, this.T) || !bandSequence(PL.east, cd, null, this.T)) continue;
        const cw = W - 2 * nb - 2;
        for (const wing of this.wingOptions(k, W, nb)) {
          const segs = wing ? wingSegments(W, nb, wing) : [W];
          if (!multiBand(PL.north, segs, null, this.T, wingFills)) continue;
          // a floor of guest rooms keeps params.guestRooms (when the plan fixes the count: 2-wide guest fillers)
          const northG = wing && PL.wingFill
            ? sumGuests(bandGuests(PL.north, segs[0] + segs[1], this.T), bandGuests({ fill: PL.wingFill }, segs[2] + segs[3] + segs[4], this.T))
            : bandGuests(PL.north, segs.reduce((a, b) => a + b, 0), this.T);
          const g = [northG, bandGuests(PL.west, cd, this.T), bandGuests(PL.east, cd, this.T), bandGuests(southSpec, W, this.T)];
          if (g.every((x) => x) && g.some((x) => x![1] > 0)) {
            const lo = g.reduce((a, x) => a + x![0], 0), hi = g.reduce((a, x) => a + x![1], 0);
            if (hi < this.P.guestRooms[0] || lo > this.P.guestRooms[1]) continue;
          }
          for (const tw of widthCombos(PL.core.through.map((t) => t.w))) {
            const rest = cw - tw.reduce((a, b) => a + b, 0);
            if (rest < PL.core.minSplitWidth || 2 * Math.ceil(rest / 3) < PL.core.blocks.length) continue;
            out.push({ W, through: tw, wing });
          }
        }
      }
      return out;
    };
    let plans = build(kind);
    if (!plans.length) plans = build('ring');
    if (!plans.length) throw new Error(`floors.json: floor ${this.rf.source}: no width in ${PL.width.join('..')} fits every band and the core`);
    const { W, through, wing } = rng.pick(plans);
    this.skeleton = wing ? kind : 'ring';
    const prot = rng.int(hallSpec.protrude[0], hallSpec.protrude[1]);
    const off = wing ? wing.len + 1 : 0;
    const zNC = off + nb, zC0 = zNC + 1, zSC = zNC + cd + 1, zS0 = zSC + 1, zP0 = zS0 + nb, zVest = zP0 + prot;
    const xWC = nb, xC0 = nb + 1, xEC = W - nb - 1;
    const hallTpl = this.T[hallSpec.tpl];
    const vestRow = (hallTpl?.entrance?.kind ?? 'double') !== 'elevator' ? 1 : 0; // a porch cell behind the entrance door
    this.w = W + 2 * m;
    this.h = zVest + vestRow + 2 * m;
    const X = (bx: number): number => bx + m, Zc = (bz: number): number => bz + m;
    this.cellRoom = new Int32Array(this.w * this.h).fill(-1);

    const corr = this.newRoom('corridor', 'corridor', { ox: X(0), oz: Zc(zNC), du: [1, 0], dv: [0, 1] });
    this.corridor = corr;
    for (let bx = 0; bx < W; bx++) { this.assign(corr, X(bx), Zc(zNC)); this.assign(corr, X(bx), Zc(zSC)); }
    for (let bz = zC0; bz < zC0 + cd; bz++) { this.assign(corr, X(xWC), Zc(bz)); this.assign(corr, X(xEC), Zc(bz)); }

    const guest: Room[] = [];
    let hall: Room | null = null;
    let hallX = 0, hallW = 0;
    /** One band block: rooms face their corridor (front); guest rooms are 2 wide and mirrored pairwise (k). */
    const block = (bl: BandLine, a0: number, w: number, tplId: string, k: number): void => {
      const tpl = this.T[tplId];
      if (tpl.shape === 'guest') {
        const r = this.newRoom(`room:?${guest.length}`, tplId, this.bandFrame(bl, a0, true, k % 2 === 0));
        this.fillFrame(r, 2, nb, (u, v) => (v === 0 ? (u === 0 ? 'entry' : 'bath') : 'bed'));
        guest.push(r);
        return;
      }
      const r = this.newRoom(tplId, tplId, this.bandFrame(bl, a0, false, true));
      const isHall = bl.dir === 'south' && tplId === hallSpec.tpl && !hall;
      this.fillFrame(r, w, isHall ? nb + prot : nb);
      if (isHall) { hall = r; hallX = a0 - X(0); hallW = w; }
    };
    const fillSeq = (bl: BandLine, seq: Array<{ tpl: string; w: number }>, a0: number): void => {
      let a = a0, k = 0, lastGuest = false;
      for (const b of seq) {
        const g = this.T[b.tpl].shape === 'guest';
        if (g && !lastGuest) k = 0;
        block(bl, a, b.w, b.tpl, k);
        if (g) k++;
        lastGuest = g;
        a += b.w;
      }
    };
    const fillBand = (bl: BandLine, spec: BandSpec, a0: number, len: number): void => {
      const seq = bandSequence(spec, len, rng, this.T, this.dealer)!;
      if (bl.dir === 'south') {
        // the start hall's door must open onto the corridor ring between the two arms (not onto a dead-end spur),
        // so the players always start on a loop
        const doorX = (): number => { let a = 0; for (const b of seq) { if (b.tpl === hallSpec.tpl) return a + Math.floor(b.w / 2); a += b.w; } return -1; };
        for (let t = 0; t < 40 && !(doorX() > nb && doorX() < W - nb - 1); t++) rng.shuffle(seq);
      }
      fillSeq(bl, seq, a0);
    };
    fillBand({ dir: 'west', line: X(nb - 1) }, PL.west, Zc(zC0), cd);
    fillBand({ dir: 'east', line: X(W - nb) }, PL.east, Zc(zC0), cd);
    fillBand({ dir: 'south', line: Zc(zS0) }, southSpec, X(0), W);
    // north band last of the four (with a wing: its two segments and the wing's own bands share the north spec), so
    // the wing's fillers see what the other bands already hold
    const north: BandLine = { dir: 'north', line: Zc(zNC - 1) };
    let wingSeqs: Array<Array<{ tpl: string; w: number }>> | null = null;
    if (!wing) fillBand(north, PL.north, X(0), W);
    else {
      wingSeqs = multiBand(PL.north, wingSegments(W, nb, wing), rng, this.T, wingFills, this.dealer)!;
      fillSeq(north, wingSeqs[0], X(0));
      fillSeq(north, wingSeqs[1], X(wing.x0 + wing.w));
    }
    if (!hall) throw new Error(`generator: no start hall ${hallSpec.tpl}`);
    const start: Room = hall;
    this.start = start;

    // core: through rooms (full depth, doors to both corridors), split rooms (north + south halves), a cross corridor
    const cw = xEC - xC0;
    const rest = cw - through.reduce((a, b) => a + b, 0);
    const cross = rest - 1 >= PL.core.minSplitWidth && rng.chance(PL.core.crossChance);
    type Block = { kind: 'split' | 'through' | 'cross'; w: number; tpl?: string };
    const blocks: Block[] = splitWidths(rest - (cross ? 1 : 0), rng).map((sw) => ({ kind: 'split', w: sw }));
    PL.core.through.forEach((t, i) => blocks.splice(rng.int(0, blocks.length), 0, { kind: 'through', w: through[i], tpl: t.tpl }));
    if (cross && blocks.length >= 2) blocks.splice(rng.int(1, blocks.length - 1), 0, { kind: 'cross', w: 1 });
    const splitRooms: Room[] = [];
    const half = cd / 2;
    let bx = xC0;
    for (const b of blocks) {
      if (b.kind === 'cross') {
        for (let bz = zC0; bz < zC0 + cd; bz++) this.assign(corr, X(bx), Zc(bz));
      } else if (b.kind === 'through') {
        const r = this.newRoom(b.tpl!, b.tpl!, { ox: X(bx), oz: Zc(zC0), du: [1, 0], dv: [0, 1] });
        const ins = r.tpl.basin?.inset;
        this.fillFrame(r, b.w, cd, ins ? (u, v) => (u >= ins[0] && u < b.w - ins[0] && v >= ins[1] && v < cd - ins[1] ? 'basin' : 'deck') : undefined);
      } else {
        splitRooms.push(this.newRoom('?', PL.core.fill[0], { ox: X(bx), oz: Zc(zC0), du: [1, 0], dv: [0, 1] }));
        this.fillFrame(splitRooms[splitRooms.length - 1], b.w, half);
        splitRooms.push(this.newRoom('?', PL.core.fill[0], { ox: X(bx + b.w - 1), oz: Zc(zC0 + cd - 1), du: [-1, 0], dv: [0, -1] }));
        this.fillFrame(splitRooms[splitRooms.length - 1], b.w, half);
      }
      bx += b.w;
    }
    const setTpl = (r: Room, tplId: string): void => { r.id = tplId; r.tplId = tplId; r.tpl = this.T[tplId]; r.zone = r.tpl.zone; this.noteTpl(tplId); };
    // an alcove (open to the corridor) never faces the start door: the loop through the start would short-cut through it
    const doorBx = hallX + Math.floor(hallW / 2);
    const facesStart = (r: Room): boolean => r.cells.some((i) => {
      const [cx, cz] = this.cellXZ(i);
      return cz === Zc(zSC - 1) && Math.abs(cx - X(doorBx)) <= 1;
    });
    for (const tplId of PL.core.blocks) {
      const free = splitRooms.filter((r) => r.id === '?');
      if (!free.length) { this.stats.skipped.push(`core:${tplId} (REQUIRED)`); continue; }
      const ok = this.T[tplId]?.shape === 'alcove' ? free.filter((r) => !facesStart(r)) : free;
      setTpl(rng.pick(ok.length ? ok : free), tplId);
    }
    for (const r of splitRooms) if (r.id === '?') setTpl(r, this.leastUsed(PL.core.fill, rng));
    // the wing (see planRing): its bands take the north spec's segments 2..4
    if (wing && wingSeqs) {
      const wb = this.buildWing(wing, nb, zNC, X, Zc, rng, PL.junction ?? PL.core.fill);
      fillSeq(wb.top, wingSeqs[2], X(wing.x0));
      fillSeq(wb.west, wingSeqs[3], Zc(nb + 1));
      fillSeq(wb.east, wingSeqs[4], Zc(nb + 1));
    }
    // unique ids for repeated templates
    const seen = new Map<string, number>();
    for (const r of this.rooms) {
      if (r.tpl.shape === 'guest' || r.tplId === 'corridor') continue;
      const n = (seen.get(r.id) ?? 0) + 1;
      seen.set(r.id, n);
      if (n > 1) r.id = `${r.id}:${n}`;
    }

    // exit porch at the far end of the north corridor (of the wing's far corridor when there is a wing); a porch behind
    // the arrival door (not behind elevators)
    const ex = wing ? { x0: wing.x0, x1: wing.x0 + wing.w - 1, z: nb } : { x0: 0, x1: W - 1, z: zNC };
    const exitWest = this.pickExitSide(start, X(ex.x0), X(ex.x1), Zc(ex.z), rng);
    const pcx = exitWest ? X(ex.x0 - 1) : X(ex.x1 + 1);
    const porch = this.newRoom('exit_porch', PL.exitPorch, { ox: pcx, oz: Zc(ex.z), du: [0, 1], dv: [exitWest ? -1 : 1, 0] });
    this.assign(porch, pcx, Zc(ex.z));
    const exitCell = this.idx(exitWest ? X(ex.x0) : X(ex.x1), Zc(ex.z));
    const exitSide: Side = exitWest ? 3 : 1;
    const doorX = X(hallX + Math.floor(hallW / 2));
    if (vestRow) {
      const vest = this.newRoom('entrance_porch', hallSpec.porch ?? PL.exitPorch, { ox: doorX, oz: Zc(zVest), du: [1, 0], dv: [0, 1] });
      this.assign(vest, doorX, Zc(zVest));
    }
    this.numberGuests(guest, doorX, Zc(zSC));
    this.exitInfo = { porch, cell: exitCell, side: exitSide, door: null as unknown as DoorDef };
  }

  private zoneOfCell(room: Room, i: number): string {
    const tag = room.tagOf.get(i) ?? 'all';
    return room.tpl.tagZones?.[tag] ?? room.zone;
  }

  private pickExitSide(rec: Room, xw: number, xe: number, z: number, rng: Rng): boolean {
    const rc = rec.cells.reduce((a, i) => a + (i % this.w), 0) / rec.cells.length;
    const dw = Math.abs(rc - xw) + Math.abs(z), de = Math.abs(rc - xe) + Math.abs(z);
    if (Math.abs(dw - de) < 1) return rng.chance(0.5);
    return dw > de;
  }

  private numberGuests(guest: Room[], refX: number, refZ: number): void {
    let cx = 0, cz = 0, n = 0;
    for (const r of guest) for (const i of r.cells) { cx += i % this.w; cz += Math.floor(i / this.w); n++; }
    cx /= n; cz /= n;
    // pseudo-angle (exact +, -, / only: every engine orders near-ties the same way, unlike Math.atan2)
    const a0 = pseudoAngle(refX - cx, refZ - cz);
    const ang = (r: Room): number => {
      const a = pseudoAngle(r.frame.ox + 0.5 - cx, r.frame.oz + 0.5 - cz) - a0;
      return a < 0 ? a + 4 : a;
    };
    const sorted = guest.map((r) => ({ r, a: ang(r) })).sort((p, q) => p.a - q.a || p.r.frame.ox - q.r.frame.ox || p.r.frame.oz - q.r.frame.oz);
    const base = this.rf.def.roomNumberBase ?? 101;
    sorted.forEach(({ r }, k) => {
      r.number = String(base + k);
      r.id = `room:${r.number}`;
    });
  }

  // ───────────────────────────── doors / openings ─────────────────────────────

  private cellXZ(i: number): [number, number] { return [i % this.w, Math.floor(i / this.w)]; }
  private roomAt(cx: number, cz: number): Room | null {
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return null;
    const ri = this.cellRoom[this.idx(cx, cz)];
    return ri >= 0 ? this.rooms[ri] : null;
  }
  private relToWorld(room: Room, rel: RelSide): Side {
    const f = room.frame;
    const d = rel === 'front' ? [-f.dv[0], -f.dv[1]] : rel === 'back' ? f.dv : rel === 'left' ? [-f.du[0], -f.du[1]] : f.du;
    return sideFromDir(d[0], d[1]);
  }
  private frameCell(room: Room, u: number, v: number): [number, number] {
    const f = room.frame;
    return [f.ox + f.du[0] * u + f.dv[0] * v, f.oz + f.du[1] * u + f.dv[1] * v];
  }

  private addDoor(owner: [number, number], side: Side, kind: DoorDef['kind'], room: Room, opts: { edge?: EdgeKind; hingeEnd?: -1 | 1; hinge?: 'left' | 'right'; rng: Rng; id?: string; label?: string }): DoorDef {
    const [cx, cz] = owner;
    const f = edgeFrame(cx, cz, side);
    const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
    const yaw = sideYaw(side);
    // hinge end along the edge tangent (-1 = start, +1 = end); label seen from inside the owner cell facing out
    const tr = Math.sign(f.tx * f.nz - f.tz * f.nx);
    const end = opts.hinge ? (opts.hinge === 'right' ? tr : -tr) : opts.hingeEnd ?? (opts.rng.chance(0.5) ? 1 : -1);
    const out = [-f.nx, -f.nz];
    const right = [-out[1], out[0]];
    const hingeRight = (f.tx * end * right[0] + f.tz * end * right[1]) > 0;
    const d: DoorDef = {
      id: opts.id ?? `door:${this.doors.length + 1}`,
      cx, cz, side, kind,
      hinge: hingeRight ? 'right' : 'left',
      lockedAtStart: false,
      openAtStart: false,
      pos: rv({ x: mid.x, y: 0, z: mid.z }),
      yaw: round4(yaw),
    };
    if (opts.label) d.label = opts.label;
    this.doors.push(d);
    room.doors.push(d);
    const key = edgeKey(cx, cz, side);
    if (opts.edge !== 'elevator') this.openings.set(key, opts.edge ?? 'doorway');
    return d;
  }

  private connect(rng: Rng): void {
    const P = this.P;
    for (const room of this.rooms) {
      const f = room.frame;
      switch (room.tpl.shape) {
        case 'guest': {
          const entry = this.frameCell(room, 0, 0);
          const front = this.relToWorld(room, 'front');
          // hinge on the u = 0 side (away from the bath): along the edge that is the end toward -du
          const ef = edgeFrame(entry[0], entry[1], front);
          const hingeEnd = (ef.tx * -f.du[0] + ef.tz * -f.du[1]) > 0 ? 1 : -1;
          const d = this.addDoor(entry, front, 'room', room, { rng, hingeEnd: hingeEnd as 1 | -1, id: `door:${room.number}`, label: room.number });
          room.mainDoor = d;
          const bath = this.frameCell(room, 1, 0);
          const bside = this.relToWorld(room, 'left');
          const bf = edgeFrame(bath[0], bath[1], bside);
          const bEnd = (bf.tx * -f.dv[0] + bf.tz * -f.dv[1]) > 0 ? 1 : -1; // hinge at the corridor end
          const bd = this.addDoor(bath, bside, 'room', room, { rng, hingeEnd: bEnd as 1 | -1, id: `door:${room.number}b` });
          bd.openAtStart = rng.chance(P.bathDoorOpenChance);
          break;
        }
        case 'box':
        case 'through': {
          if (room.tpl.doorToStart) {
            // the office: door in the wall shared with the start hall (its frame front faces the hall), middle row
            const nu = this.extentU(room);
            const c = this.frameCell(room, Math.floor(nu / 2), 0);
            room.mainDoor = this.addDoor(c, this.relToWorld(room, 'front'), room.tpl.door?.kind ?? 'service', room, { rng, id: room.tpl.ids?.main ?? `door:${room.id}` });
            break;
          }
          const nu = this.extentU(room);
          const u = rng.int(0, nu - 1);
          const c = this.frameCell(room, u, 0);
          const kind = room.tpl.door?.kind ?? 'service';
          room.mainDoor = this.addDoor(c, this.relToWorld(room, 'front'), kind, room, { rng, id: `door:${room.id}` });
          if (room.tpl.shape === 'through') {
            const nv = this.extentV(room);
            const u2 = rng.int(0, nu - 1);
            this.addDoor(this.frameCell(room, u2, nv - 1), this.relToWorld(room, 'back'), kind, room, { rng, id: `door:${room.id}:2` });
          }
          if (room.tpl.archToStart) {
            // the lounge: arch to the start hall through the shared side wall, middle row
            const sideToRec = this.sideToward(room, this.start);
            if (sideToRec !== null) {
              const cellsOnSide = room.cells.filter((i) => {
                const [cx, cz] = this.cellXZ(i);
                const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][sideToRec];
                return this.roomAt(cx + dx, cz + dz) === this.start;
              }).sort((a, b) => a - b);
              const ci = cellsOnSide[Math.floor(cellsOnSide.length / 2)];
              const [cx, cz] = this.cellXZ(ci);
              this.openings.set(edgeKey(cx, cz, sideToRec), 'arch');
            }
          }
          break;
        }
        case 'hall': {
          // the start hall: main door(s) to the corridor at the front, the entrance the players came through at the back
          const nu = this.extentU(room), nv = this.extentV(room);
          const uMid = Math.floor(nu / 2);
          const ids = room.tpl.ids ?? {};
          room.mainDoor = this.addDoor(this.frameCell(room, uMid, 0), this.relToWorld(room, 'front'), room.tpl.door?.kind ?? 'double', room, { rng, id: ids.main ?? `door:${room.id}` });
          const ek = room.tpl.entrance?.kind ?? 'double';
          if (ek === 'elevator') this.entranceDoor = this.elevatorDoors(room, rng)[0];
          else this.entranceDoor = this.addDoor(this.frameCell(room, uMid, nv - 1), this.relToWorld(room, 'back'), ek, room, { rng, id: ids.entrance ?? `door:${room.id}:entrance` });
          this.entranceDoor.lockedAtStart = true;
          break;
        }
        case 'alcove': {
          const nu = this.extentU(room);
          const front = this.relToWorld(room, 'front');
          for (let u = 0; u < nu; u++) {
            const [cx, cz] = this.frameCell(room, u, 0);
            this.openings.set(edgeKey(cx, cz, front), 'open');
          }
          if (room.tpl.door?.kind === 'elevator') this.elevatorDoors(room, rng);
          break;
        }
        default:
          break;
      }
    }
    // emergency exit: owned by the corridor cell (KIT_wall_exit carries the hinge anchors; the push bar faces in)
    const ex = this.exitInfo;
    const [ecx, ecz] = this.cellXZ(ex.cell);
    const door = this.addDoor([ecx, ecz], ex.side, 'exit', this.corridor, { rng, id: 'door:exit', hinge: 'left' });
    door.lockedAtStart = true;
    ex.door = door;
    // the porch's 'door_out' signs hang beside the exit door on the corridor side (the stairwell's sign)
    ex.porch.mainDoor = door;
    this.exitEdgeKey = edgeKey(ecx, ecz, ex.side);

    // locks / ajar doors (params.neverLocked guest rooms always open to the players)
    const never = new Set(P.neverLocked ?? []);
    const guests = this.rooms.filter((r) => r.tpl.shape === 'guest').sort((a, b) => Number(a.number) - Number(b.number));
    const nLocked = Math.round(guests.length * P.lockedGuestRoomFraction);
    const order = rng.shuffle(guests.slice());
    let nl = 0;
    for (const r of order) {
      const d = r.mainDoor!;
      if (nl < nLocked && !never.has(r.number!)) { d.lockedAtStart = true; r.locked = true; nl++; }
      else d.openAtStart = rng.chance(P.ajarDoorFraction);
    }
    for (const r of this.rooms) {
      if (r.tpl.shape === 'guest' || !r.mainDoor) continue;
      const td = r.tpl.door;
      const isService = r.mainDoor.kind === 'service';
      let locked = td?.locked !== undefined ? rng.chance(td.locked) : false;
      if (!locked && isService && td?.lockable) locked = rng.chance(P.lockedServiceChance);
      const openP = td?.open ?? (isService ? P.serviceDoorOpenChance : P.publicDoorOpenChance);
      for (const d of r.doors) {
        if (d.kind === 'elevator' || d === this.entranceDoor) continue;
        if (locked && d === r.mainDoor) { d.lockedAtStart = true; r.locked = true; }
        else d.openAtStart = rng.chance(openP);
      }
    }
  }
  private exitEdgeKey = '';

  /** Locked elevator doors on the back wall of a room (two when it is at least two cells wide). */
  private elevatorDoors(room: Room, rng: Rng): DoorDef[] {
    const nu = this.extentU(room), nv = this.extentV(room);
    const back = this.relToWorld(room, 'back');
    const count = Math.min(2, nu);
    const u0 = Math.floor((nu - count) / 2);
    const out: DoorDef[] = [];
    for (let k = 0; k < count; k++) {
      const c = this.frameCell(room, u0 + k, nv - 1);
      const id = `door:elevator${this.doors.filter((d) => d.kind === 'elevator').length + 1}`;
      room.elevators.push({ cx: c[0], cz: c[1], side: back, id });
      const d = this.addDoor(c, back, 'elevator', room, { rng, edge: 'elevator', id });
      d.lockedAtStart = true;
      out.push(d);
    }
    return out;
  }

  private extentU(room: Room): number {
    let n = 0;
    while (room.tagOf.has(this.idx(...this.frameCell(room, n, 0)))) n++;
    return n;
  }
  private extentV(room: Room): number {
    let n = 0;
    while (room.tagOf.has(this.idx(...this.frameCell(room, 0, n)))) n++;
    return n;
  }
  private sideToward(room: Room, other: Room): Side | null {
    for (const i of room.cells) {
      const [cx, cz] = this.cellXZ(i);
      for (const s of SIDES) {
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
        if (this.roomAt(cx + dx, cz + dz) === other) return s;
      }
    }
    return null;
  }

  // ───────────────────────────── edges ─────────────────────────────

  private buildEdges(rng: Rng): void {
    const P = this.P;
    for (const c of this.cells) {
      if (c.zone === 'void') continue;
      const i = this.idx(c.cx, c.cz);
      const room = this.rooms[this.cellRoom[i]];
      for (const s of SIDES) {
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
        const n = this.roomAt(c.cx + dx, c.cz + dz);
        const key = edgeKey(c.cx, c.cz, s);
        const op = this.openings.get(key);
        let k: EdgeKind;
        if (op) k = op;
        else if (!n) k = 'wall';
        else if (n === room) {
          const ta = room.tagOf.get(i)!, tb = room.tagOf.get(this.idx(c.cx + dx, c.cz + dz))!;
          k = room.tpl.shape === 'guest' && (ta === 'bath') !== (tb === 'bath') ? 'wall' : 'open';
        } else k = 'wall';
        if (key === this.exitEdgeKey) k = room === this.corridor ? 'exit' : 'doorway';
        c.edges[s] = k;
      }
    }
    // elevator doors
    for (const r of this.rooms) for (const e of r.elevators) this.cells[this.idx(e.cx, e.cz)].edges[e.side] = 'elevator';
    // windows on exterior edges
    for (const r of this.rooms) {
      const ext: Array<[Cell, Side]> = [];
      for (const i of r.cells) {
        const c = this.cells[i];
        for (const s of SIDES) {
          const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
          if (c.edges[s] === 'wall' && !this.roomAt(c.cx + dx, c.cz + dz)) ext.push([c, s]);
        }
      }
      const shape = r.tpl.shape;
      const allow = (c: Cell): boolean => {
        if (r.tpl.windows === false || (P.exteriorWindows === false && shape !== 'porch')) return false;
        if (shape === 'guest') return r.tagOf.get(this.idx(c.cx, c.cz)) === 'bed';
        if (shape === 'corridor') return true;
        if (shape === 'porch') return r.id === 'entrance_porch' || ext.length > 0;
        return r.tpl.windows ?? ['hall', 'through'].includes(shape);
      };
      let any = false;
      for (const [c, s] of ext) {
        if (!allow(c)) continue;
        if (r.id === 'exit_porch') {
          // only the far wall of the exit porch is glass
          const away = this.relToWorld(r, 'back');
          if (s === away) { c.edges[s] = 'window'; any = true; }
          continue;
        }
        if (shape === 'corridor' || shape === 'porch' || rng.chance(P.windowChance)) { c.edges[s] = 'window'; any = true; }
      }
      if (shape === 'guest' && !any) {
        const first = ext.find(([c]) => allow(c));
        if (first) first[0].edges[first[1]] = 'window';
      }
    }
    // damaged corridor walls
    for (const i of this.corridor.cells) {
      const c = this.cells[i];
      for (const s of SIDES) if (c.edges[s] === 'wall' && rng.chance(P.damagedWallChance)) c.edges[s] = 'damaged';
    }
    // shop windows: glass on both faces of the walls a shop shares with the corridor
    for (const r of this.rooms) {
      if (!r.tpl.shopWindows) continue;
      for (const i of r.cells) {
        const c = this.cells[i];
        for (const s of SIDES) {
          const [dx, dz] = SIDE_DIR[s];
          if (this.roomAt(c.cx + dx, c.cz + dz) !== this.corridor || SOLID_EDGES.has(c.edges[s]) === false) continue;
          c.edges[s] = 'window';
          this.cells[this.idx(c.cx + dx, c.cz + dz)].edges[opposite(s)] = 'window';
        }
      }
    }
    this.checkEdges();
  }

  private checkEdges(): void {
    const opening = (k: EdgeKind): boolean => !SOLID_EDGES.has(k);
    for (const c of this.cells) {
      if (c.zone === 'void') continue;
      for (const s of [1, 2] as Side[]) {
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
        const n = this.cells[this.idx(c.cx + dx, c.cz + dz)];
        if (!n || n.zone === 'void') continue;
        const a = c.edges[s], b = n.edges[opposite(s)];
        if (opening(a) !== opening(b)) throw new Error(`generator: inconsistent edge ${c.cx},${c.cz}/${s}: ${a} vs ${b}`);
      }
    }
  }

  // ───────────────────────────── raster, keep-outs ─────────────────────────────

  private layoutSoFar(): LevelLayout {
    return {
      version: 1, seed: this.seed, floor: this.rf.id, w: this.w, h: this.h, cells: this.cells, rooms: [], doors: this.doors,
      props: this.props, hideSpots: [], items: [], lights: [], anomalies: [], signs: [],
      spawn: { players: [], yaw: 0, monster: { x: 0, y: 0, z: 0 } },
      panel: { id: 'panel:main', pos: { x: 0, y: 0, z: 0 }, yaw: 0, kind: 'fuse_panel' },
      exit: { id: 'exit:main', doorId: 'door:exit', pos: { x: 0, y: 0, z: 0 }, yaw: 0, outside: { x: 0, y: 0, z: 0 } },
      shotTargets: [], patrol: [],
    };
  }

  private buildRaster(): void {
    const lay = this.layoutSoFar();
    this.raster = new Raster(this.w, this.h);
    this.raster.markVoid(lay);
    this.archBoxes = architectureBoxes(lay);
    // pool basins: void in the raster and stamped (inflated) like walls, so walks keep clear of the edge; walls
    // first, barriers after
    const barriers = basinBarrierBoxes(lay);
    for (const b of [...this.archBoxes, ...barriers]) {
      this.raster.stamp(b);
      const ci = this.idx(Math.floor(b.cx / CELL), Math.floor(b.cz / CELL));
      for (const dz of [-1, 0, 1]) for (const dx of [-1, 0, 1]) {
        const k = ci + dz * this.w + dx;
        if (k < 0 || k >= this.cells.length) continue;
        let l = this.archByCell.get(k);
        if (!l) { l = []; this.archByCell.set(k, l); }
        l.push(b);
      }
    }
    stampGates(this.raster, lay);
  }

  private computeKeepouts(): void {
    const add = (cx: number, cz: number, s: Side, width: number, depth: number, owner: string | null, discs?: Zone2['discs']): void => {
      const f = edgeFrame(cx, cz, s);
      const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
      const c = { x: mid.x + f.nx * (WALL_T + depth / 2), z: mid.z + f.nz * (WALL_T + depth / 2) };
      const alongX = f.tx !== 0;
      this.keepouts.push({ box: { cx: c.x, cy: 1, cz: c.z, hx: alongX ? width / 2 : depth / 2, hy: 1, hz: alongX ? depth / 2 : width / 2, yaw: 0, tag: 'door', ref: 'keep' }, owner, discs });
    };
    const byKey = new Map<string, DoorDef>();
    for (const d of this.doors) byKey.set(edgeKey(d.cx, d.cz, d.side), d);
    for (const c of this.cells) {
      if (c.zone === 'void') continue;
      const ri = this.cellRoom[this.idx(c.cx, c.cz)];
      for (const s of SIDES) {
        const k = c.edges[s];
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
        const n = this.roomAt(c.cx + dx, c.cz + dz);
        const key = edgeKey(c.cx, c.cz, s);
        const door = byKey.get(key);
        if (k === 'elevator') { add(c.cx, c.cz, s, ELEVATOR_W + 0.4, 1.0, null); continue; }
        if (!OPENING_EDGES.has(k) && !(k === 'open' && n && n.idx !== ri)) continue;
        const w = openingWidth(k, door);
        const own = door && door.cx === c.cx && door.cz === c.cz && door.side === s;
        if (own && door) {
          // swing: quarter discs around the hinge(s), radius = leaf width
          const f = edgeFrame(c.cx, c.cz, s);
          const mid = { x: f.ax + f.tx * CELL / 2 + f.nx * WALL_T, z: f.az + f.tz * CELL / 2 + f.nz * WALL_T };
          const leaf = door.kind === 'double' ? w / 2 : w;
          const ends = door.kind === 'double' ? [-1, 1] : [hingeEndOf(door)];
          const discs = ends.map((e) => ({ x: mid.x + f.tx * e * w / 2, z: mid.z + f.tz * e * w / 2, r: leaf + 0.05 }));
          add(c.cx, c.cz, s, w + 0.1, leaf + 0.05, null, discs);
        } else add(c.cx, c.cz, s, w, 0.6, null);
      }
    }
  }

  // ───────────────────────────── furnishing ─────────────────────────────

  private furnish(rng: Rng): void {
    const order = this.rooms.slice().sort((a, b) => furnishRank(a) - furnishRank(b) || a.idx - b.idx);
    for (const room of order) {
      const rr = rng.fork(room.id);
      for (const rule of room.tpl.props) this.applyPropRule(room, rule, rr);
    }
  }

  private nextPropId(): string { return `prop:${++this.propSeq}`; }

  /** Fairness repair: while some reachable cell has its 2nd-nearest reachable hide spot farther than
   *  maxHideDistanceM (minus a margin), add a corridor hide prop (or a wardrobe / locker in that room) near the cell. */
  private ensureHideCoverage(rng: Rng): void {
    const P = this.P;
    const target = P.maxHideDistanceM - P.selfCheck.coverSlackM;
    const r = this.raster;
    // reachability from the start hall's door (the spawn is placed later)
    const rd = this.start.mainDoor!;
    const dReach = this.distField({ x: rd.pos.x, y: 0, z: rd.pos.z });
    const cover = P.coverKinds ?? { corridor: ['linen_cart', 'locker'], room: ['wardrobe', 'locker'] };
    const SC = P.selfCheck;
    let fresh = true;
    for (let iter = 0; iter < (SC.coverIters ?? 6); iter++) {
      // the field is computed once, then each added hide spot floods in incrementally; the incremental field does not
      // see the new props as obstacles, so "covered" is confirmed on a fresh field before stopping
      let { d: wd, i: worst } = this.worstHide2(dReach, fresh);
      if ((worst < 0 || wd <= target) && !fresh) ({ d: wd, i: worst } = this.worstHide2(dReach, true));
      fresh = false;
      if (worst < 0 || wd <= target) return;
      // the worst cell's own neighbourhood first; when nothing fits there (a pool deck, a glass sunroom), the cells
      // nearest to it by walking (rooms open to the players), up to coverCells cells within coverRadiusM
      let ok = false;
      for (const ci of this.coverCandidates(worst, SC.coverCells ?? 1, SC.coverRadiusM ?? 0)) {
        const room = this.rooms[this.cellRoom[ci]];
        if (!room || room.locked || room.tpl.shape === 'porch') continue;
        const [cx, cz] = this.cellXZ(ci);
        const near = new Set<number>();
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          const j = this.idx(cx + dx, cz + dz);
          if (cx + dx >= 0 && cx + dx < this.w && this.cellRoom[j] === room.idx) near.add(j);
        }
        const kinds = room === this.corridor ? cover.corridor : cover.room;
        for (const kind of kinds) {
          const rule: PropRule = { kind, at: 'wall', side: 'any', along: [0, 1], gap: kind === 'linen_cart' ? 0.08 : undefined, clear: 1.0 };
          const nHide = this.hide.length;
          if (this.placeOne(room, rule, rng, [], near)) {
            ok = true;
            this.stats.relaxed.push(`cover:${room.id}:${kind}`);
            this.floodHide2(this.hide.slice(nHide).map((h) => h.exit));
            break;
          }
        }
        if (ok) break;
      }
      if (!ok) { this.stats.skipped.push(`cover:${this.rooms[this.cellRoom[r.cellOf[worst]]].id}@${wd.toFixed(1)}m`); return; }
    }
  }

  /** Grid cells to try a coverage hide prop in, for the raster cell `worst`: its own cell first, then the cells
   *  nearest to it by walking (raster distance to the nearest free point of the cell), at most n, within radiusM. */
  private coverCandidates(worst: number, n: number, radiusM: number): number[] {
    const r = this.raster;
    const own = r.cellOf[worst];
    if (n <= 1 || radiusM <= 0) return [own];
    const d = this.distField({ ...r.centre(worst), y: 0 }, radiusM);
    const best = new Map<number, number>();
    for (let i = 0; i < d.length; i++) {
      if (!(d[i] <= radiusM)) continue;
      const c = r.cellOf[i];
      if (c === own || this.cellRoom[c] < 0) continue;
      if (d[i] < (best.get(c) ?? Infinity)) best.set(c, d[i]);
    }
    const order = [...best.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([c]) => c);
    return [own, ...order.slice(0, n - 1)];
  }

  private applyPropRule(room: Room, rule: PropRule, rng: Rng): void {
    if (rule.chance !== undefined && !rng.chance(rule.chance)) return;
    const need = rule.required ? Math.max(1, rule.min ?? 1) : 0;
    const n = Math.max(need, rule.count ? rng.int(rule.count[0], rule.count[1]) : 1);
    const placedHere: Placed[] = [];
    for (let k = 0; k < n; k++) {
      const p = this.placeOne(room, rule, rng, placedHere);
      if (p) {
        placedHere.push(p);
        if (rule.name && k === 0) room.named.set(rule.name, p);
        if (rule.unlessMonster) this.dressing.push({ monster: rule.unlessMonster, id: p.def.id, pos: p.def.pos, room: room.id });
      } else {
        if (k < need) {
          // relaxed retry: any wall, any position, half the clearance
          const relaxed: PropRule = rule.at === 'wall' ? { ...rule, side: 'any', along: rule.along === 'door' ? 'door' : [0, 1], clear: (rule.clear ?? 0) * 0.5 } : rule;
          const p2 = relaxed === rule ? null : this.placeOne(room, relaxed, rng, placedHere);
          if (p2) {
            this.stats.relaxed.push(`${room.id}:${rule.kind}`);
            placedHere.push(p2);
            if (rule.name && k === 0) room.named.set(rule.name, p2);
            continue;
          }
        }
        this.stats.skipped.push(`${room.id}:${rule.kind}${k < need ? ' (REQUIRED)' : ''}`);
        break;
      }
    }
  }

  private placeOne(room: Room, rule: PropRule, rng: Rng, siblings: Placed[], only?: Set<number>): Placed | null {
    const cfg = propConfig(rule.kind);
    if (rule.at === 'attach') {
      const parent = rule.to ? room.named.get(rule.to) : undefined;
      if (!parent) return null;
      for (const off of rule.offsets ?? [[0, 0, 0]]) {
        const [rx, rz] = rotXZ(off[0], off[2], parent.def.yaw);
        const y = (parent.def.pos.y || 0) + (off[1] ?? 0) + (cfg.placement === 'wall' ? (cfg.mount ?? 0) : 0);
        const pose = { x: parent.def.pos.x + rx, y, z: parent.def.pos.z + rz, yaw: parent.def.yaw + (rule.yaw ?? 0) };
        const p = this.tryPlace(room, rule, pose, parent.def.id, null);
        if (p) return p;
      }
      return null;
    }
    if (rule.at === 'floor') {
      const cells = this.groupCells(room, rule.tag);
      for (let t = 0; t < 24; t++) {
        const ci = rng.pick(cells);
        const [cx, cz] = this.cellXZ(ci);
        const x = (cx + 0.5) * CELL + rng.float(-0.6, 0.6), z = (cz + 0.5) * CELL + rng.float(-0.6, 0.6);
        const yaw = datan2(room.frame.dv[0], room.frame.dv[1]) + (rule.turn ?? 0);
        const p = this.tryPlace(room, rule, { x, y: 0, z, yaw }, null, null);
        if (p) return p;
      }
      return null;
    }
    // wall (or the pool basin's edge: the run line is the edge, the prop stands on the deck side)
    const basin = rule.at === 'basin';
    const runs = basin ? this.basinRuns(room, rng) : this.runsFor(room, rule.tag, rule.side, rng, rule.ordered, only);
    const wallT = basin ? 0 : WALL_T;
    const isWallProp = cfg.placement === 'wall';
    const gap = rule.gap ?? FLOORS.kitExtra.propGap;
    const lb = propLocalBounds(rule.kind);
    const turn = rule.turn ?? 0;
    const sx = lb[3] - lb[0], sz = lb[5] - lb[2];
    const extN = Math.abs(dcos(turn)) * sz + Math.abs(dsin(turn)) * sx; // footprint depth along the wall normal
    const extT = Math.abs(dcos(turn)) * sx + Math.abs(dsin(turn)) * sz; // along the wall
    const top = cfg.size[1] + (cfg.mount ?? 0);
    const mounted = (cfg.mount ?? 0) > 0;
    for (const run of runs) {
      const len = run.a1 - run.a0;
      const lo = run.a0 + wallT + extT / 2 + 0.02, hi = run.a1 - wallT - extT / 2 - 0.02;
      if (hi < lo) continue;
      const fracs: number[] = [];
      if (rule.along === 'door') {
        const door = this.doors.find((d) => run.cells.includes(this.idx(d.cx, d.cz)) && d.side === run.side)
          ?? this.doors.find((d) => this.doorOnRun(d, run));
        if (!door) continue;
        const a = run.side === 0 || run.side === 2 ? door.pos.x : door.pos.z;
        for (const dd of [0, 0.15, -0.15, 0.3, -0.3]) fracs.push(((a + dd) - run.a0) / len);
      } else {
        const [fa, fb] = rule.along ?? [0, 1];
        for (let t = 0; t < 4; t++) fracs.push(rng.float(fa, fb));
        fracs.push(fa, (fa + fb) / 2, fb);
      }
      for (const fr0 of fracs) {
        const fr = run.flip ? 1 - fr0 : fr0;
        const a = rule.along === 'door' ? Math.max(lo, Math.min(hi, run.a0 + fr0 * len)) : lo + Math.max(0, Math.min(1, fr)) * (hi - lo);
        if (a < lo - 1e-6 || a > hi + 1e-6) continue;
        if (gap < 0.1 && !this.spanOk(run, a - extT / 2, a + extT / 2, mounted || top > WINDOW_SILL + 0.02)) { why(`${rule.kind}:span`); continue; }
        const f = edgeFrame(...this.cellXZ(run.cells[0]), run.side);
        const along = run.side === 0 || run.side === 2;
        const px = along ? a : run.line, pz = along ? run.line : a;
        const depth = wallT + gap + (isWallProp ? 0 : extN / 2);
        const x = px + f.nx * depth, z = pz + f.nz * depth;
        const y = isWallProp ? (cfg.mount ?? 0) : 0;
        const yaw = sideYaw(run.side) + turn;
        if (rule.spread && siblings.some((s) => dhypot(s.def.pos.x - x, s.def.pos.z - z) < rule.spread!)) continue;
        const p = this.tryPlace(room, rule, { x, y, z, yaw }, null, run);
        if (p) return p;
      }
    }
    return null;
  }

  private doorOnRun(d: DoorDef, run: Run): boolean {
    const along = run.side === 0 || run.side === 2;
    const line = along ? (d.side === 0 || d.side === 2 ? d.pos.z : NaN) : (d.side === 1 || d.side === 3 ? d.pos.x : NaN);
    const a = along ? d.pos.x : d.pos.z;
    return Math.abs(line - run.line) < 1e-6 && a > run.a0 && a < run.a1;
  }

  private spanOk(run: Run, a0: number, a1: number, noWindow: boolean): boolean {
    for (const s of run.segs) {
      if (s.a1 <= a0 + 1e-6 || s.a0 >= a1 - 1e-6) continue;
      if (s.kind === 'opening' || s.kind === 'elevator') return false;
      if (s.kind === 'window' && noWindow) return false;
    }
    return true;
  }

  private groupCells(room: Room, tag: string | string[] | undefined): number[] {
    const tags = tag === undefined ? null : Array.isArray(tag) ? tag : [tag];
    return room.cells.filter((i) => !tags || tags.includes(room.tagOf.get(i)!));
  }

  private isBasinCell(cx: number, cz: number): boolean {
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return false;
    return isBasinZone(this.cells[this.idx(cx, cz)].zone);
  }

  /** Runs along a pool basin's edge, seen from the deck: the line is the edge, the normal points onto the deck. */
  private basinRuns(room: Room, rng: Rng): Run[] {
    const out: Run[] = [];
    for (const side of SIDES) {
      const segs: Array<{ cell: number; a0: number; line: number }> = [];
      for (const i of room.cells) {
        const [cx, cz] = this.cellXZ(i);
        const [dx, dz] = SIDE_DIR[side];
        if (this.isBasinCell(cx, cz) || !this.isBasinCell(cx + dx, cz + dz)) continue;
        const f = edgeFrame(cx, cz, side);
        const along = side === 0 || side === 2;
        segs.push({ cell: i, a0: along ? f.ax : f.az, line: along ? f.az : f.ax });
      }
      segs.sort((p, q) => p.line - q.line || p.a0 - q.a0);
      const runs: Run[] = [];
      for (const sg of segs) {
        const last = runs[runs.length - 1];
        if (last && Math.abs(last.line - sg.line) < 1e-6 && Math.abs(last.a1 - sg.a0) < 1e-6) { last.a1 += CELL; last.cells.push(sg.cell); last.segs.push({ a0: sg.a0, a1: sg.a0 + CELL, kind: 'solid' }); }
        else runs.push({ side, a0: sg.a0, a1: sg.a0 + CELL, line: sg.line, segs: [{ a0: sg.a0, a1: sg.a0 + CELL, kind: 'solid' }], flip: false, cells: [sg.cell] });
      }
      out.push(...runs);
    }
    return rng.shuffle(out);
  }

  /** Wall runs of a cell group on the requested sides, in a random order of sides. */
  private runsFor(room: Room, tag: string | string[] | undefined, sideSpec: string | string[] | undefined, rng: Rng, ordered = false, only?: Set<number>): Run[] {
    const group = new Set(this.groupCells(room, tag).filter((i) => !only || only.has(i)));
    const specs = sideSpec === undefined ? ['any'] : Array.isArray(sideSpec) ? sideSpec.slice() : [sideSpec];
    const rels: RelSide[] = [];
    for (const s of ordered ? specs : rng.shuffle(specs)) {
      if (s === 'any') { for (const r of rng.shuffle(REL_SIDES.slice())) if (!rels.includes(r)) rels.push(r); continue; }
      if (s.startsWith('opposite:') || s.startsWith('same:')) {
        const other = room.named.get(s.slice(s.indexOf(':') + 1));
        if (!other) continue;
        const ws = sideFromYaw(other.def.yaw);
        const want = s.startsWith('opposite:') ? opposite(ws) : ws;
        const rel = REL_SIDES.find((r) => this.relToWorld(room, r) === want);
        if (rel && !rels.includes(rel)) rels.push(rel);
        continue;
      }
      const rel = (room.alias[s] ?? s) as RelSide;
      if (REL_SIDES.includes(rel) && !rels.includes(rel)) rels.push(rel);
    }
    const out: Run[] = [];
    for (const rel of rels) {
      const side = this.relToWorld(room, rel);
      const segs: Array<{ cell: number; a0: number; line: number }> = [];
      for (const i of group) {
        const [cx, cz] = this.cellXZ(i);
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][side];
        if (group.has(this.idx(cx + dx, cz + dz)) && cx + dx >= 0 && cx + dx < this.w) continue;
        if (this.isBasinCell(cx + dx, cz + dz)) continue; // the pool edge is not a wall (rules 'at: basin' use it)
        const f = edgeFrame(cx, cz, side);
        const along = side === 0 || side === 2;
        segs.push({ cell: i, a0: along ? f.ax : f.az, line: along ? f.az : f.ax });
      }
      segs.sort((p, q) => p.line - q.line || p.a0 - q.a0);
      const runs: Run[] = [];
      for (const sg of segs) {
        const last = runs[runs.length - 1];
        if (last && Math.abs(last.line - sg.line) < 1e-6 && Math.abs(last.a1 - sg.a0) < 1e-6) {
          last.a1 += CELL;
          last.cells.push(sg.cell);
          last.segs.push(...this.edgeSegs(sg.cell, side, sg.a0));
        } else {
          const frameDir = rel === 'front' || rel === 'back' ? room.frame.du : room.frame.dv;
          const tan = side === 0 || side === 2 ? [1, 0] : [0, 1];
          runs.push({ side, a0: sg.a0, a1: sg.a0 + CELL, line: sg.line, segs: this.edgeSegs(sg.cell, side, sg.a0), flip: tan[0] * frameDir[0] + tan[1] * frameDir[1] < 0, cells: [sg.cell] });
        }
      }
      out.push(...(ordered ? runs : rng.shuffle(runs)));
    }
    return out;
  }

  private edgeSegs(cell: number, side: Side, a0: number): Run['segs'] {
    const c = this.cells[cell];
    const k = c.edges[side];
    const mid = a0 + CELL / 2;
    const door = this.doors.find((d) => edgeKey(d.cx, d.cz, d.side) === edgeKey(c.cx, c.cz, side));
    if (k === 'wall' || k === 'damaged') return [{ a0, a1: a0 + CELL, kind: 'solid' }];
    if (k === 'open') return [{ a0, a1: a0 + CELL, kind: 'opening' }];
    const hw = k === 'window' ? WINDOW_W / 2 : k === 'elevator' ? ELEVATOR_W / 2 + 0.15 : openingWidth(k, door) / 2;
    const kind = k === 'window' ? 'window' : k === 'elevator' ? 'elevator' : 'opening';
    return [{ a0, a1: mid - hw, kind: 'solid' }, { a0: mid - hw, a1: mid + hw, kind }, { a0: mid + hw, a1: a0 + CELL, kind: 'solid' }];
  }

  /** Validate and commit a prop pose. */
  private tryPlace(room: Room, rule: PropRule, pose: { x: number; y: number; z: number; yaw: number }, parentId: string | null, run: Run | null): Placed | null {
    void run;
    const cfg = propConfig(rule.kind);
    const def: PropDef = {
      id: '', kind: rule.kind, pos: rv({ x: pose.x, y: pose.y, z: pose.z }), yaw: round4(wrap(pose.yaw)), room: room.id,
    };
    // must stand inside the room
    const ci = this.cellIndexAt(def.pos.x, def.pos.z);
    if (ci < 0 || this.cellRoom[ci] !== room.idx) return why(`${rule.kind}:outside`);
    const lb = propLocalBounds(rule.kind);
    const body = localBoxToWorld(def, lb, 'prop', 'new');
    const flat = cfg.size[1] < 0.05;
    const inBand = body.cy - body.hy < 1.9 && body.cy + body.hy > 0;
    // against walls (architecture) and pool basins (except props that belong on the basin's edge)
    for (const b of this.nearArch(def.pos.x, def.pos.z)) {
      if (b.tag === 'barrier' && rule.at === 'basin') continue;
      if (b.cy - b.hy >= body.cy + body.hy || b.cy + b.hy <= body.cy - body.hy) continue;
      if (boxesOverlapXZ(body, b, 0.006)) return why(`${rule.kind}:wall`);
    }
    // against other props
    for (const p of this.placed) {
      if (Math.abs(p.def.pos.x - def.pos.x) > 6 || Math.abs(p.def.pos.z - def.pos.z) > 6) continue;
      if (flat !== p.flat) continue;
      for (const b of p.bodies) {
        if (b.cy - b.hy >= body.cy + body.hy || b.cy + b.hy <= body.cy - body.hy) continue;
        if (boxesOverlapXZ(body, b, 0.004)) return why(`${rule.kind}:prop`);
      }
    }
    // earlier hide spots keep their eye out of every other body, and their sight lines open
    for (const e of this.hideEyes) if (pointInBox(e, body, HIDE_EYE_PAD)) return why(`${rule.kind}:hideeye-keep`);
    if (!flat) {
      for (const v of this.hideViews) {
        if (Math.abs(v.x - def.pos.x) > 4 || Math.abs(v.z - def.pos.z) > 4) continue;
        for (const q of v.pts) if (pointInBox(q, body, VIEW_PAD)) return why(`${rule.kind}:hideview-keep`);
      }
    }
    // earlier hide spots keep their exit point clear (a player leaving a hide spot must fit)
    if (!flat) {
      const r0 = this.P.hideExitClearM;
      for (const cb of propBoxes({ ...def, id: 'new' })) {
        if (cb.cy - cb.hy >= NAV.bandMax || cb.cy + cb.hy <= NAV.bandMin) continue;
        for (const he of this.hideExits) if (pointBoxDistXZ(he.x, he.z, cb) < r0) return why(`${rule.kind}:hideexit-keep`);
      }
    }
    // keep-outs (door swings, approaches, other props' clearance)
    if (inBand && !flat) {
      for (const k of this.keepouts) {
        if (k.owner && parentId && k.owner === parentId) continue;
        if (!boxesOverlapXZ(body, k.box, 0.004)) continue;
        if (k.discs && !k.discs.some((d) => pointBoxDistXZ(d.x, d.z, body) < d.r)) continue;
        return why(`${rule.kind}:keepout`);
      }
    }
    // own clearance zone must be free of bodies
    let clearZone: SolidBox | null = null;
    if (rule.clear && rule.clear > 0) {
      const zl = [lb[0], 0, lb[5], lb[3], 1.8, lb[5] + rule.clear];
      clearZone = localBoxToWorld(def, zl, 'door', 'clear');
      for (const p of this.placed) {
        if (p.flat || p.def.id === parentId) continue;
        if (Math.abs(p.def.pos.x - def.pos.x) > 6 || Math.abs(p.def.pos.z - def.pos.z) > 6) continue;
        for (const b of p.bodies) {
          if (b.cy - b.hy >= 1.9) continue;
          if (boxesOverlapXZ(clearZone, b, 0.004)) return why(`${rule.kind}:clear-prop`);
        }
      }
      for (const b of this.nearArch(clearZone.cx, clearZone.cz)) {
        if (boxesOverlapXZ(clearZone, b, 0.01)) return why(`${rule.kind}:clear-wall`);
      }
      const cz = this.cellIndexAt(clearZone.cx, clearZone.cz);
      if (cz < 0 || this.cells[cz].zone === 'void') return why(`${rule.kind}:clear-void`);
    }
    // wall props hang on a real wall (not over a doorway / opening)
    if (cfg.placement === 'wall' && !this.backSupported(def, lb)) return why(`${rule.kind}:noback`);
    // raster: stamp, check the room stays connected and hide exits / interact points stay walkable
    def.id = this.nextPropId();
    const boxes = propBoxes(def);
    const stamped = boxes.map((b) => this.raster.stamp(b));
    const undo = (): null => { boxes.forEach((b) => this.raster.stamp(b, -1)); void stamped; this.propSeq--; return null; };
    const hw = hideSpotWorld(def);
    if (hw && !this.eyeClear(hw.eye)) { why(`${rule.kind}:hideeye`); return undo(); }
    const viewPts = hw ? this.hideViewPoints(hw.eye, hw.yaw) : [];
    if (hw && !this.viewClear(viewPts)) { why(`${rule.kind}:hideview`); return undo(); }
    if (hw) {
      const ei = this.cellIndexAt(hw.exit.x, hw.exit.z);
      if (ei < 0 || this.cellRoom[ei] < 0 || !this.pointClear(hw.exit.x, hw.exit.z, this.P.hideExitClearM, boxes)) { why(`${rule.kind}:hideexit`); return undo(); }
    }
    const iw = interactWorld(def);
    if (iw && !hw) {
      // something must be able to stand within reach of the interact point
      const front = this.raster.at(iw.x + dsin(def.yaw) * 0.6, iw.z + dcos(def.yaw) * 0.6);
      if (!this.raster.isFree(front)) { why(`${rule.kind}:interact`); return undo(); }
    }
    if (boxes.length && !this.roomConnected(room)) { why(`${rule.kind}:disconnect`); return undo(); }
    const placed: Placed = { def, bodies: [body], cols: boxes, flat, rule };
    this.props.push(def);
    this.placed.push(placed);
    if (clearZone) this.keepouts.push({ box: clearZone, owner: def.id });
    if (hw) {
      this.hideExits.push({ x: hw.exit.x, z: hw.exit.z });
      this.hideEyes.push({ ...hw.eye, propId: def.id });
      this.hideViews.push({ x: hw.eye.x, z: hw.eye.z, pts: viewPts });
      const zc = this.cellIndexAt(def.pos.x, def.pos.z);
      this.hide.push({
        id: `hide:${this.hide.length + 1}`, kind: hw.kind as HideSpotDef['kind'], propId: def.id, eye: rv(hw.eye), yaw: round4(hw.yaw),
        exit: rv(hw.exit), room: room.id, zone: this.cells[zc].zone,
      });
    }
    return placed;
  }

  /** A hide spot's eye is in the open: not within HIDE_EYE_PAD of a wall, pillar, basin or any other prop's body. */
  private eyeClear(e: Vec3): boolean {
    for (const b of this.nearArch(e.x, e.z)) if (pointInBox(e, b, HIDE_EYE_PAD)) return false;
    for (const p of this.placed) {
      if (Math.abs(p.def.pos.x - e.x) > 4 || Math.abs(p.def.pos.z - e.z) > 4) continue;
      for (const b of p.bodies) if (pointInBox(e, b, HIDE_EYE_PAD)) return false;
    }
    return true;
  }

  /** Sample points of a hide spot's sight lines: from the eye along the camera yaw and every degStep within ±halfDeg
   *  of it (camera convention: yaw 0 looks toward −Z), stepM apart up to clearM, at eye height (params.hideView). */
  private hideViewPoints(eye: Vec3, camYaw: number): Vec3[] {
    const V = this.P.hideView;
    const out: Vec3[] = [];
    const nA = Math.round(V.halfDeg / V.degStep), nS = Math.ceil(V.clearM / V.stepM);
    for (let a = -nA; a <= nA; a++) {
      const yw = camYaw + (a * V.degStep * Math.PI) / 180;
      const dx = -dsin(yw), dz = -dcos(yw);
      for (let s = 1; s <= nS; s++) {
        const t = Math.min(V.clearM, s * V.stepM);
        out.push({ x: eye.x + dx * t, y: eye.y, z: eye.z + dz * t });
      }
    }
    return out;
  }

  /** No sight-line point inside a wall, pillar, basin barrier, closed door slab or another prop's body. */
  private viewClear(pts: Vec3[]): boolean {
    if (!pts.length) return true;
    const c = pts[0];
    const near = this.placed.filter((p) => Math.abs(p.def.pos.x - c.x) <= 4 && Math.abs(p.def.pos.z - c.z) <= 4);
    const slabs: SolidBox[] = [];
    for (const d of this.doors) {
      if (Math.abs(d.pos.x - c.x) > 3 || Math.abs(d.pos.z - c.z) > 3) continue;
      const s = doorSlab(d, this.cells[this.idx(d.cx, d.cz)].edges[d.side]);
      if (s) slabs.push(s);
    }
    for (const q of pts) {
      for (const b of this.nearArch(q.x, q.z)) if (pointInBox(q, b, VIEW_PAD)) return false;
      for (const b of slabs) if (pointInBox(q, b, VIEW_PAD)) return false;
      for (const p of near) for (const b of p.bodies) if (pointInBox(q, b, VIEW_PAD)) return false;
    }
    return true;
  }

  /** A disc of radius r at (x, z) touches no wall, pillar or prop collision box in the walking band. */
  private pointClear(x: number, z: number, r: number, extra: SolidBox[] = []): boolean {
    for (const b of this.nearArch(x, z)) if (pointBoxDistXZ(x, z, b) < r) return false;
    for (const b of extra) if (b.cy - b.hy < NAV.bandMax && b.cy + b.hy > NAV.bandMin && pointBoxDistXZ(x, z, b) < r) return false;
    for (const p of this.placed) {
      if (Math.abs(p.def.pos.x - x) > 4 || Math.abs(p.def.pos.z - z) > 4) continue;
      for (const b of p.cols) if (b.cy - b.hy < NAV.bandMax && b.cy + b.hy > NAV.bandMin && pointBoxDistXZ(x, z, b) < r) return false;
    }
    return true;
  }

  /** Points just behind the back face of a wall prop (both ends and the middle) are inside wall boxes. */
  private backSupported(def: PropDef, lb: number[]): boolean {
    const ym = (lb[1] + lb[4]) / 2;
    for (const lx of [lb[0] + 0.04, (lb[0] + lb[3]) / 2, lb[3] - 0.04]) {
      const p = localToWorld(def, [lx, ym, -0.03]);
      let ok = false;
      for (const b of this.nearArch(p.x, p.z)) {
        if (b.tag === 'barrier' || Math.abs(p.y - b.cy) > b.hy) continue;
        if (Math.abs(p.x - b.cx) <= b.hx + 1e-6 && Math.abs(p.z - b.cz) <= b.hz + 1e-6) { ok = true; break; }
      }
      if (!ok) return false;
    }
    return true;
  }

  private nearArch(x: number, z: number): SolidBox[] {
    const ci = this.cellIndexAt(x, z);
    return ci >= 0 ? this.archByCell.get(ci) ?? [] : [];
  }
  private cellIndexAt(x: number, z: number): number {
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return -1;
    return this.idx(cx, cz);
  }

  /** Entries of each room that lead toward the corridor (the hub) without passing back through the room: doors and
   *  open / arch edges to a room that reaches the corridor in the room graph with this room removed. The corridor's
   *  own entry is the reception door. Porches are dead ends and never count. */
  private anchorDoors = new Map<number, Set<number>>();
  private anchorRooms = new Map<number, Set<number>>();
  private computeAnchors(): void {
    const adj = new Map<number, Map<number, { doors: number[]; open: boolean }>>();
    const link = (a: Room | null, b: Room | null, door: number | null): void => {
      if (!a || !b || a === b || a.tpl.shape === 'porch' || b.tpl.shape === 'porch') return;
      for (const [x, y] of [[a, b], [b, a]]) {
        let m = adj.get(x.idx);
        if (!m) { m = new Map(); adj.set(x.idx, m); }
        let e = m.get(y.idx);
        if (!e) { e = { doors: [], open: false }; m.set(y.idx, e); }
        if (door === null) e.open = true; else if (!e.doors.includes(door)) e.doors.push(door);
      }
    };
    this.doors.forEach((d, di) => {
      const [dx, dz] = SIDE_DIR[d.side];
      link(this.roomAt(d.cx, d.cz), this.roomAt(d.cx + dx, d.cz + dz), di);
    });
    for (const c of this.cells) {
      if (c.zone === 'void') continue;
      for (const sd of SIDES) {
        if (c.edges[sd] !== 'open' && c.edges[sd] !== 'arch') continue;
        const [dx, dz] = SIDE_DIR[sd];
        link(this.roomAt(c.cx, c.cz), this.roomAt(c.cx + dx, c.cz + dz), null);
      }
    }
    const hub = this.corridor.idx;
    const reachesHub = (from: number, without: number): boolean => {
      if (from === hub) return true;
      const seen = new Set<number>([from, without]);
      const q = [from];
      while (q.length) {
        const x = q.shift()!;
        for (const y of [...(adj.get(x)?.keys() ?? [])].sort((a, b) => a - b)) {
          if (y === hub) return true;
          if (!seen.has(y)) { seen.add(y); q.push(y); }
        }
      }
      return false;
    };
    for (const room of this.rooms) {
      const ds = new Set<number>(), rs = new Set<number>();
      if (room === this.corridor) ds.add(this.doors.indexOf(this.start.mainDoor!));
      else for (const [other, e] of adj.get(room.idx) ?? []) {
        if (!reachesHub(other, room.idx)) continue;
        for (const di of e.doors) ds.add(di);
        if (e.open) rs.add(other);
      }
      this.anchorDoors.set(room.idx, ds);
      this.anchorRooms.set(room.idx, rs);
    }
  }

  /** Every free raster cell of the room is reachable inside the room from one of its anchors (computeAnchors):
   *  a gate cell of an anchor door, or a free cell across an open / arch edge to an anchor room. */
  private regionCache = new Map<number, number[]>();
  private roomRegion(room: Room): number[] {
    let region = this.regionCache.get(room.idx);
    if (region) return region;
    const r = this.raster;
    const per = Math.round(CELL / r.res);
    region = [];
    for (const ci of room.cells.slice().sort((a, b) => a - b)) {
      const [cx, cz] = this.cellXZ(ci);
      for (let iz = cz * per; iz < (cz + 1) * per; iz++) for (let ix = cx * per; ix < (cx + 1) * per; ix++) region.push(iz * r.nx + ix);
    }
    region.sort((a, b) => a - b);
    this.regionCache.set(room.idx, region);
    return region;
  }

  private roomConnected(room: Room): boolean {
    const r = this.raster;
    const inRoom = (i: number): boolean => this.cellRoom[r.cellOf[i]] === room.idx;
    const seeds: number[] = [];
    const region = this.roomRegion(room);
    const ad = this.anchorDoors.get(room.idx)!, ar = this.anchorRooms.get(room.idx)!;
    if (!ad.size && !ar.size) return true; // porches
    for (const i of region) {
      if (!r.isFree(i)) continue;
      if (r.gate[i] >= 0 && ad.has(r.gate[i])) { seeds.push(i); continue; }
      if (!ar.size) continue;
      const ix = i % r.nx;
      for (const j of [ix > 0 ? i - 1 : -1, ix < r.nx - 1 ? i + 1 : -1, i - r.nx, i + r.nx]) {
        if (j < 0 || j >= r.block.length || inRoom(j) || !r.isFree(j)) continue;
        if (ar.has(this.cellRoom[r.cellOf[j]])) { seeds.push(i); break; }
      }
    }
    if (!seeds.length) return false;
    const seen = floodRaster(r, seeds, (i) => inRoom(i) && r.voids[i] === 0 && r.block[i] === 0);
    for (const i of region) if (r.isFree(i) && !seen[i]) return false;
    return true;
  }

  // ───────────────────────────── lights ─────────────────────────────

  private placeLights(rng: Rng): void {
    const fx = FLOORS.fixtures;
    for (const room of this.rooms) {
      const rr = rng.fork(room.id);
      for (const rule of room.tpl.lights) this.applyLightRule(room, rule, rr, fx[rule.fixture]);
    }
    // states: per zone, a quota of the fixtures stays alive (lightStates.default or zones.<id>.lights), spread apart, the
    // rest dead (below, after the emergency boxes)
    const def = FLOORS.lightStates.default;
    const byZone = new Map<string, LightDef[]>();
    for (const l of this.lights) {
      const fd = Object.values(fx).find((f) => f.light === l.kind)!;
      if (fd.always) { l.working = true; l.flicker = false; continue; }
      const zc = this.cellIndexAt(l.pos.x, l.pos.z);
      const zone = zc >= 0 ? this.cells[zc].zone : '';
      let list = byZone.get(zone);
      if (!list) { list = []; byZone.set(zone, list); }
      list.push(l);
    }
    // emergency lights above corridor doors (beside the door when a sign holds the spot above it)
    const em = FLOORS.lightStates.emergency;
    const efx = Object.values(fx).find((f) => f.light === 'emergency')!;
    const [ew, eh, ed] = efx.size!;
    const emergency: LightDef[] = [];
    for (const d of this.doors) {
      if (d.kind === 'elevator' || !rng.chance(em.chance)) continue;
      const s = this.corridorSideOf(d);
      if (!s) continue;
      rng.next(); // was the box's state draw (states are picked below): kept so the boxes land where they did
      const f = edgeFrame(s.cx, s.cz, s.side);
      const ow = openingWidth(this.cells[this.idx(s.cx, s.cz)].edges[s.side], d);
      const y = DOOR_H + em.liftM;
      const side = ow / 2 + em.sideGapM + ew / 2;
      for (const t of [0, side, -side]) {
        if (Math.abs(t) + ew / 2 > CELL / 2 - WALL_T) continue;
        const c = { x: d.pos.x + f.tx * t + f.nx * (WALL_T + ed / 2), z: d.pos.z + f.tz * t + f.nz * (WALL_T + ed / 2) };
        const box: SolidBox = { cx: c.x, cy: y, cz: c.z, hx: ew / 2, hy: eh / 2, hz: ed / 2, yaw: sideYaw(s.side), tag: 'prop', ref: 'emergency' };
        if (!this.wallSlotFree(box)) continue;
        this.reserve(box, 'corridor');
        const l: LightDef = {
          id: `light:${this.lights.length + 1}`, kind: 'emergency', pos: rv({ x: c.x, y, z: c.z }),
          room: 'corridor', working: false, flicker: false,
          color: parseColor(efx.color), intensity: efx.intensity, range: efx.range,
        };
        this.lights.push(l);
        emergency.push(l);
        break;
      }
    }
    const rStates = rng.fork('states');
    for (const [zone, list] of [...byZone.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      this.pickAlive(list, this.Z[zone]?.lights ?? def, rStates.fork(`zone:${zone}`));
    }
    this.pickAlive(emergency, em, rStates.fork('emergency'));
  }

  /**
   * Which fixtures of a group stay alive: (working + flicker) of them (stochastic rounding, at least minLit), picked
   * in seed order but no two alive within minGapM while a farther one is left (pools of light with dark between:
   * "darkness has edges"); flicker / (working + flicker) of the alive ones flicker, the rest burn steady. Dead = off.
   * Every fixture but the steady ones is a weak old tube: its intensity x oldTubeScale (the rule's, else
   * lightStates.oldTubeScale; the range, which the Sim's 'lit' reads, is kept), so a flickering tube glows softly and a
   * dead one the power brings back is no brighter (wave-3 judge: the pool wing lit like a working hospital).
   */
  private pickAlive(list: LightDef[], st: LightStateRule, rng: Rng): void {
    for (const l of list) { l.working = false; l.flicker = false; }
    const frac = st.working + st.flicker;
    const dim = st.oldTubeScale ?? FLOORS.lightStates.oldTubeScale ?? 1;
    const weaken = (): void => { if (dim !== 1) for (const l of list) if (!l.working || l.flicker) l.intensity = Math.round(l.intensity * dim * 1e4) / 1e4; };
    if (!list.length || frac <= 0) { weaken(); return; }
    const want = list.length * frac;
    let k = Math.floor(want);
    if (rng.next() < want - k) k++;
    k = Math.min(list.length, Math.max(st.minLit ?? 0, k));
    if (!k) { weaken(); return; }
    const order = rng.shuffle(list.slice());
    const gap = st.minGapM ?? FLOORS.lightStates.minGapM ?? 0;
    const alive: LightDef[] = [];
    for (let pass = 0; pass < 2 && alive.length < k; pass++) {
      for (const l of order) {
        if (alive.length >= k) break;
        if (alive.includes(l)) continue;
        if (pass === 0 && alive.some((a) => dhypot(a.pos.x - l.pos.x, a.pos.z - l.pos.z) < gap)) continue;
        alive.push(l);
      }
    }
    const nFlicker = Math.round(k * st.flicker / frac);
    alive.forEach((l, i) => { l.working = true; l.flicker = i < nFlicker; });
    weaken();
  }

  /** A wall-mounted box (sign, fixture) touches no placed body and no sign. */
  private wallSlotFree(box: SolidBox): boolean {
    for (const p of this.placed) {
      if (Math.abs(p.def.pos.x - box.cx) > 4 || Math.abs(p.def.pos.z - box.cz) > 4) continue;
      for (const b of p.bodies) {
        if (b.cy - b.hy >= box.cy + box.hy || b.cy + b.hy <= box.cy - box.hy) continue;
        if (boxesOverlapXZ(box, b, 0)) return false;
      }
    }
    for (const sg of this.signs) {
      if (Math.abs(sg.pos.y - box.cy) >= sg.height / 2 + box.hy) continue;
      const sb: SolidBox = { cx: sg.pos.x, cy: sg.pos.y, cz: sg.pos.z, hx: sg.width / 2, hy: sg.height / 2, hz: SIGN_HZ, yaw: sg.yaw, tag: 'prop', ref: 'sign' };
      if (boxesOverlapXZ(box, sb, 0)) return false;
    }
    return true;
  }

  /** Reserve a wall area (a sign or a light box) so later props and signs keep off it. */
  private reserve(box: SolidBox, room: string): void {
    this.placed.push({ def: { id: 'sign', kind: 'poster', pos: rv({ x: box.cx, y: box.cy, z: box.cz }), yaw: box.yaw, room }, bodies: [box], cols: [], flat: false });
  }

  /** The corridor-side cell/side of a door edge, or null if the door does not open on the corridor. */
  private corridorSideOf(d: DoorDef): { cx: number; cz: number; side: Side } | null {
    const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][d.side];
    if (this.roomAt(d.cx, d.cz) === this.corridor) return { cx: d.cx, cz: d.cz, side: d.side };
    if (this.roomAt(d.cx + dx, d.cz + dz) === this.corridor) return { cx: d.cx + dx, cz: d.cz + dz, side: opposite(d.side) };
    return null;
  }

  private addFixture(room: Room, fd: FixtureDef, prop: PropDef | null, pos: Vec3): void {
    this.lights.push({
      id: `light:${this.lights.length + 1}`, kind: fd.light, pos: rv(pos), room: room.id, working: false, flicker: false,
      color: parseColor(fd.color), intensity: fd.intensity, range: fd.range,
    });
    void prop;
  }

  private ceilingFixture(room: Room, fd: FixtureDef, x: number, z: number, yaw: number): void {
    if (!fd.prop) return;
    const def: PropDef = { id: this.nextPropId(), kind: fd.prop, pos: rv({ x, y: WALL_H, z }), yaw: round4(wrap(yaw)), room: room.id };
    this.props.push(def);
    this.placed.push({ def, bodies: [localBoxToWorld(def, propLocalBounds(fd.prop), 'prop', def.id)], cols: [], flat: false });
    this.addFixture(room, fd, def, lightAnchorWorld(def)!);
  }

  private applyLightRule(room: Room, rule: LightRule, rng: Rng, fd: FixtureDef | undefined): void {
    if (!fd) throw new Error(`floors.json: unknown fixture ${rule.fixture}`);
    if (rule.chance !== undefined && !rng.chance(rule.chance)) return;
    const frameYaw = datan2(room.frame.du[0], room.frame.du[1]) - Math.PI / 2;
    if (rule.at === 'center') {
      const cells = this.groupCells(room, rule.tag);
      let sx = 0, sz = 0;
      for (const i of cells) { const [cx, cz] = this.cellXZ(i); sx += (cx + 0.5) * CELL; sz += (cz + 0.5) * CELL; }
      this.ceilingFixture(room, fd, sx / cells.length, sz / cells.length, frameYaw);
      return;
    }
    if (rule.at === 'cells') {
      const every = rule.every ?? 1;
      for (const i of this.groupCells(room, rule.tag)) {
        const [cx, cz] = this.cellXZ(i);
        if (every > 1 && (cx + cz) % every !== 0) continue;
        let yaw = frameYaw;
        if (room.tpl.shape === 'corridor') {
          const ew = this.roomAt(cx - 1, cz) === room || this.roomAt(cx + 1, cz) === room;
          const ns = this.roomAt(cx, cz - 1) === room || this.roomAt(cx, cz + 1) === room;
          yaw = ew && !ns ? 0 : ns && !ew ? Math.PI / 2 : 0;
        }
        this.ceilingFixture(room, fd, (cx + 0.5) * CELL, (cz + 0.5) * CELL, yaw);
      }
      return;
    }
    if (!fd.prop) return;
    const propRule: PropRule = { kind: fd.prop, at: rule.at === 'attach' ? 'attach' : 'wall', tag: rule.tag, side: rule.side, along: rule.along, to: rule.to, offsets: rule.offsets };
    const n = rule.count ? rng.int(rule.count[0], rule.count[1]) : rule.at === 'attach' ? (rule.offsets?.length ?? 1) : 1;
    const offsets = rule.offsets ?? [[0, 0, 0]];
    for (let k = 0; k < n; k++) {
      const r2 = rule.at === 'attach' ? { ...propRule, offsets: [offsets[k % offsets.length]] } : propRule;
      const p = this.placeOne(room, r2, rng, []);
      if (!p) break;
      this.addFixture(room, fd, p.def, lightAnchorWorld(p.def)!);
    }
  }

  // ───────────────────────────── exit signs ─────────────────────────────

  /** An exit sign prop (+ its always-on light and the sign panel, floors.json fixtures.exit_sign.panel, or panelArrow
   *  for a direction sign, centred on the light box face). Returns false if its slot (box and panel) is taken. */
  private exitSignProp(pos: Vec3, yaw: number, key: string, room: Room, arrow: boolean): boolean {
    const fd = Object.values(FLOORS.fixtures).find((f) => f.light === 'exit_sign')!;
    const cfg = propConfig(fd.prop!);
    const def: PropDef = { id: '', kind: fd.prop!, room: room.id, yaw: round4(wrap(yaw)), pos: rv(pos) };
    const [sx, sy, sz] = cfg.size;
    const [pw, ph] = exitPanelSize(cfg.size, arrow);
    const bw = Math.max(sx, pw), bh = Math.max(sy, ph);
    const body = localBoxToWorld(def, [-bw / 2, sy / 2 - bh / 2, 0, bw / 2, sy / 2 + bh / 2, sz], 'prop', 'exit_sign');
    if (!this.wallSlotFree(body)) return false;
    def.id = this.nextPropId();
    this.props.push(def);
    this.placed.push({ def, bodies: [body], cols: [], flat: false });
    this.addFixture(room, fd, def, lightAnchorWorld(def)!);
    const face = localToWorld(def, [0, sy / 2, sz + 0.004]);
    this.signs.push({ id: `sign:${this.signs.length + 1}`, textKey: key, style: 'exit', pos: rv(face), yaw: def.yaw, width: round3(pw), height: round3(ph) });
    return true;
  }

  /** The sign over the emergency exit door (before the lights, so the emergency light box keeps off it). */
  private placeExitDoorSign(): void {
    const ex = this.exitInfo;
    const [ecx, ecz] = this.cellXZ(ex.cell);
    if (!this.exitSignAt(ecx, ecz, ex.side, 'sign.exit', this.corridor, false)) this.stats.skipped.push('corridor:sign:sign.exit (REQUIRED)');
  }

  /** The exit's target when it hangs beside the exit door (params.panel.at 'exit', the card reader): on the corridor
   *  end wall, the side away from the door's hinge first, else on a side wall of the exit cell next to the door. */
  private placeExitPanel(rng: Rng): void {
    const spec = this.P.panel;
    if (!spec || spec.at !== 'exit') return;
    const ex = this.exitInfo;
    const [cx, cz] = this.cellXZ(ex.cell);
    const cfg = propConfig(spec.prop);
    const rule: PropRule = { kind: spec.prop, at: 'wall', name: 'panel', required: true };
    const ow = openingWidth(this.cells[ex.cell].edges[ex.side], ex.door);
    const he = hingeEndOf(ex.door);
    const poses: Array<{ x: number; z: number; yaw: number }> = [];
    {
      const f = edgeFrame(cx, cz, ex.side);
      const mid = edgeMid(cx, cz, ex.side);
      for (const sgn of [-1, 1]) {
        const t = sgn * he * (ow / 2 + 0.15 + cfg.size[0] / 2);
        poses.push({ x: mid.x + f.tx * t + f.nx * WALL_T, z: mid.z + f.tz * t + f.nz * WALL_T, yaw: sideYaw(ex.side) });
      }
    }
    for (const s of rng.shuffle(SIDES.filter((sd) => sd !== ex.side && sd !== opposite(ex.side)))) {
      if (!SOLID_EDGES.has(this.cells[ex.cell].edges[s])) continue;
      const f = edgeFrame(cx, cz, s);
      // the end of this side wall nearest the exit edge
      const [ox, oz] = SIDE_DIR[ex.side];
      const t0 = (ox * f.tx + oz * f.tz) > 0 ? CELL - WALL_T - 0.25 : WALL_T + 0.25;
      poses.push({ x: f.ax + f.tx * t0 + f.nx * WALL_T, z: f.az + f.tz * t0 + f.nz * WALL_T, yaw: sideYaw(s) });
    }
    for (const p of poses) {
      const placed = this.tryPlace(this.corridor, rule, { x: p.x, y: cfg.mount ?? 0, z: p.z, yaw: p.yaw }, null, null);
      if (placed) { this.exitPanel = placed; this.corridor.named.set('panel', placed); return; }
    }
    this.stats.skipped.push(`corridor:${spec.prop} (REQUIRED)`);
  }

  private panelSpec(): PanelSpec { return this.P.panel ?? { kind: 'fuse_panel', template: 'electrical', prop: 'panel' }; }
  /** The room that holds the exit's target (the corridor for a panel beside the exit door). */
  private panelRoom(): Room | undefined {
    const spec = this.panelSpec();
    return spec.at === 'exit' ? this.corridor : this.rooms.find((r) => r.tplId === spec.template);
  }

  /** Exit sign on the wall of side `side` of cell (cx, cz), facing into the cell. */
  private exitSignAt(cx: number, cz: number, side: Side, key: string, room: Room, arrow: boolean): boolean {
    const cfg = propConfig(Object.values(FLOORS.fixtures).find((f) => f.light === 'exit_sign')!.prop!);
    const f = edgeFrame(cx, cz, side);
    const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
    return this.exitSignProp({ x: mid.x + f.nx * WALL_T, y: cfg.mount ?? 0, z: mid.z + f.nz * WALL_T }, sideYaw(side), key, room, arrow);
  }

  /** Wayfinding along the corridor paths reception -> exit and electrical room -> exit: a sign at the start, at every
   *  turn and junction, and at most params.exitSignEvery cells apart. On the wall the walker faces when there is one,
   *  else hung from the ceiling across the corridor, facing the walker; the arrow is relative to the walker. */
  private placeExitSigns(): void {
    const P = this.P;
    const ex = this.exitInfo;
    const starts: Array<{ cell: number; din: [number, number] }> = [];
    const fromDoor = (d: DoorDef | null | undefined): void => {
      const cs = d ? this.corridorSideOf(d) : null;
      if (!cs) return;
      const [sdx, sdz] = SIDE_DIR[cs.side];
      starts.push({ cell: this.idx(cs.cx, cs.cz), din: [-sdx, -sdz] });
    };
    fromDoor(this.start.mainDoor);
    fromDoor(this.panelRoom()?.mainDoor);
    const signed = new Set<number>();
    const dirOf = (a: number, b: number): [number, number] => { const [ax, az] = this.cellXZ(a), [bx, bz] = this.cellXZ(b); return [bx - ax, bz - az]; };
    for (const st of starts) {
      const path = this.corridorPath(st.cell, ex.cell);
      if (!path) continue;
      let last = -Infinity;
      for (let k = 0; k < path.length - 1; k++) {
        const ci = path[k];
        if (signed.has(ci)) { last = k; continue; }
        const din = k === 0 ? st.din : dirOf(path[k - 1], ci);
        const dout = dirOf(ci, path[k + 1]);
        const turn = dout[0] !== din[0] || dout[1] !== din[1];
        const junction = SIDES.filter((sd) => !SOLID_EDGES.has(this.cells[ci].edges[sd]) && this.cells[ci].edges[sd] !== 'doorway').length >= 3;
        if (!(k === 0 || turn || junction || k - last >= P.exitSignEvery)) continue;
        if (this.directionSign(ci, din, dout)) { signed.add(ci); last = k; }
      }
    }
  }

  private directionSign(ci: number, din: [number, number], dout: [number, number]): boolean {
    const [cx, cz] = this.cellXZ(ci);
    const right = [-din[1], din[0]];
    const dot = dout[0] * right[0] + dout[1] * right[1];
    const key = dot > 0 ? 'sign.exit_right' : dot < 0 ? 'sign.exit_left' : 'sign.exit_ahead';
    const face = sideFromDir(din[0], din[1]);
    const kind = this.cells[ci].edges[face];
    if ((kind === 'wall' || kind === 'damaged') && this.exitSignAt(cx, cz, face, key, this.corridor, true)) return true;
    // hung from the ceiling across the corridor, facing the walker
    const H = this.P.exitSignHang;
    const cfg = propConfig(Object.values(FLOORS.fixtures).find((f) => f.light === 'exit_sign')!.prop!);
    // the box hangs so that the taller of box and panel touches the ceiling (less the gap)
    const top = Math.max(cfg.size[1], exitPanelSize(cfg.size, true)[1]);
    for (const off of H.offsetsM) {
      const pos = { x: (cx + 0.5) * CELL + din[0] * off, y: WALL_H - H.ceilingGapM - cfg.size[1] / 2 - top / 2, z: (cz + 0.5) * CELL + din[1] * off };
      if (this.exitSignProp(pos, sideYaw(face), key, this.corridor, true)) return true;
    }
    return false;
  }

  private corridorPath(from: number, to: number): number[] | null {
    const prev = new Map<number, number>([[from, -1]]);
    const q = [from];
    while (q.length) {
      const i = q.shift()!;
      if (i === to) break;
      const [cx, cz] = this.cellXZ(i);
      for (const s of SIDES) {
        if (this.cells[i].edges[s] !== 'open') continue;
        const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
        const j = this.idx(cx + dx, cz + dz);
        if (this.cellRoom[j] !== this.corridor.idx || prev.has(j)) continue;
        prev.set(j, i);
        q.push(j);
      }
    }
    if (!prev.has(to)) return null;
    const out: number[] = [];
    for (let i = to; i !== -1; i = prev.get(i)!) out.unshift(i);
    return out;
  }

  // ───────────────────────────── signs ─────────────────────────────

  /** phase 'door': door / elevator signs (before furniture, reserving their wall area); 'wall': the rest. */
  private placeSigns(rng: Rng, phase: 'door' | 'wall'): void {
    for (const room of this.rooms) {
      const rr = rng.fork(`${room.id}:${phase}`);
      for (const rule of room.tpl.signs) {
        if (DOOR_SIGNS.has(rule.at) !== (phase === 'door')) continue;
        if (rule.chance !== undefined && !rr.chance(rule.chance)) continue;
        if (!this.placeSign(room, rule, rr)) this.stats.skipped.push(`${room.id}:sign:${rule.key}`);
      }
    }
  }

  /** Push the sign if its wall area is free (props, signs) and reserve it. */
  private trySign(rule: SignRule, room: Room, pos: Vec3, yaw: number): boolean {
    const box: SolidBox = { cx: pos.x, cy: pos.y, cz: pos.z, hx: rule.size[0] / 2, hy: rule.size[1] / 2, hz: SIGN_HZ, yaw, tag: 'prop', ref: 'sign' };
    if (!this.wallSlotFree(box)) return false;
    this.pushSign(rule, room, pos, yaw);
    this.reserve(box, room.id);
    return true;
  }

  /** Move a sign facing yaw (its front normal) off the wall behind it until it stands proud in front of the wall face
   *  (in place). No wall behind it (an open edge): unchanged. */
  private offWall(p: Vec3, yaw: number, proud: number): void {
    const cx = Math.floor(p.x / CELL), cz = Math.floor(p.z / CELL);
    const c = this.cells[this.idx(cx, cz)];
    if (!c) return;
    const back = sideFromYaw(yaw);
    // the wall behind (above an opening too: the hotel name hangs over the office door); an open edge has none
    if (c.edges[back] === 'open') return;
    const f = edgeFrame(cx, cz, back);
    // distance of p from the wall's room face along its normal (the face is WALL_T into the cell from the edge line)
    const d = (p.x - f.ax) * f.nx + (p.z - f.az) * f.nz - WALL_T;
    if (d < proud) { p.x = round4(p.x + f.nx * (proud - d)); p.z = round4(p.z + f.nz * (proud - d)); }
  }

  private pushSign(rule: SignRule, room: Room, pos: Vec3, yaw: number): void {
    const key = rule.key === 'number' ? `raw:${room.number ?? ''}` : (this.P.signKeys?.[rule.key] ?? rule.key);
    this.signs.push({ id: `sign:${this.signs.length + 1}`, textKey: key, style: rule.style, pos: rv(pos), yaw: round4(wrap(yaw)), width: rule.size[0], height: rule.size[1] });
  }

  private placeSign(room: Room, rule: SignRule, rng: Rng): boolean {
    const [sw, sh] = rule.size;
    const y = rule.y ?? FLOORS.signDefaults.y;
    if (rule.at === 'door_out' || rule.at === 'door_above_out') {
      const d = room.mainDoor;
      if (!d) return false;
      const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][d.side];
      // outside = the cell across the door edge that is not this room
      const ownerIsRoom = this.roomAt(d.cx, d.cz) === room;
      const oc = ownerIsRoom ? [d.cx + dx, d.cz + dz] : [d.cx, d.cz];
      const os: Side = ownerIsRoom ? opposite(d.side) : d.side;
      const f = edgeFrame(oc[0], oc[1], os);
      const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
      const k = this.cells[this.idx(oc[0], oc[1])].edges[os];
      const ow = openingWidth(k, d);
      const yaw = sideYaw(os);
      const pr = signProud(rule.at, y, sh);
      const base = { x: mid.x + f.nx * (WALL_T + pr), z: mid.z + f.nz * (WALL_T + pr) };
      if (rule.at === 'door_above_out') {
        if (y - sh / 2 < DOOR_H + 0.02 || y + sh / 2 > WALL_H - 0.02) return false;
        return this.trySign(rule, room, { x: base.x, y, z: base.z }, yaw);
      }
      // beside the door, on the side away from the hinge (flip = the hinge side), else the other side. Hinge end
      // along the edge tangent: DoorDef.hinge is seen from inside the owner cell looking out.
      const hingeEnd = hingeEndOf(d);
      const off = ow / 2 + 0.1 + sw / 2;
      if (off + sw / 2 > CELL / 2 - WALL_T) return false;
      for (const sgn of [rule.flip ? 1 : -1, rule.flip ? -1 : 1]) {
        const t = sgn * hingeEnd * off;
        if (this.trySign(rule, room, { x: base.x + f.tx * t, y, z: base.z + f.tz * t }, yaw)) return true;
      }
      return false;
    }
    if (rule.at === 'attach') {
      const parent = rule.to ? room.named.get(rule.to) : undefined;
      if (!parent) return false;
      const o = rule.offset ?? [0, y, 0];
      const p = localToWorld({ pos: { ...parent.def.pos, y: 0 }, yaw: parent.def.yaw }, o);
      this.offWall(p, parent.def.yaw, signProud(rule.at, p.y, sh));
      this.pushSign(rule, room, p, parent.def.yaw);
      return true;
    }
    if (rule.at === 'elevator_above' || rule.at === 'elevator_side') {
      const e = room.elevators[0];
      if (!e) return false;
      const f = edgeFrame(e.cx, e.cz, e.side);
      const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
      const pr = signProud(rule.at, y, sh);
      const base = { x: mid.x + f.nx * (WALL_T + pr), z: mid.z + f.nz * (WALL_T + pr) };
      if (rule.at === 'elevator_above') {
        const two = room.elevators[1];
        if (two) { const f2 = edgeFrame(two.cx, two.cz, two.side); base.x = (base.x + f2.ax + f2.tx * CELL / 2 + f2.nx * (WALL_T + pr)) / 2; base.z = (base.z + f2.az + f2.tz * CELL / 2 + f2.nz * (WALL_T + pr)) / 2; }
        return this.trySign(rule, room, { x: base.x, y, z: base.z }, sideYaw(e.side));
      }
      const first = rng.chance(0.5) ? 1 : -1;
      for (const sgn of [first, -first]) {
        const t = sgn * (ELEVATOR_W / 2 + 0.12 + sw / 2);
        if (this.trySign(rule, room, { x: base.x + f.tx * t, y, z: base.z + f.tz * t }, sideYaw(e.side))) return true;
      }
      return false;
    }
    // wall: a flat mounted 'prop' for overlap purposes (no raster footprint)
    const runs = this.runsFor(room, undefined, rule.side, rng, rule.ordered);
    for (const run of runs) {
      const lo = run.a0 + WALL_T + sw / 2 + 0.05, hi = run.a1 - WALL_T - sw / 2 - 0.05;
      if (hi < lo) continue;
      const [fa, fb] = rule.along ?? [0, 1];
      for (let t = 0; t < 6; t++) {
        const fr0 = t < 4 ? rng.float(fa, fb) : t === 4 ? fa : fb;
        const fr = run.flip ? 1 - fr0 : fr0;
        const a = lo + Math.max(0, Math.min(1, fr)) * (hi - lo);
        if (!this.spanOk(run, a - sw / 2, a + sw / 2, true)) continue;
        const f = edgeFrame(...this.cellXZ(run.cells[0]), run.side);
        const along = run.side === 0 || run.side === 2;
        const px = along ? a : run.line, pz = along ? run.line : a;
        const pr = signProud(rule.at, y, sh);
        const pos = { x: px + f.nx * (WALL_T + pr), y, z: pz + f.nz * (WALL_T + pr) };
        if (this.trySign(rule, room, pos, sideYaw(run.side))) return true;
      }
    }
    return false;
  }

  // ───────────────────────────── spawn, items ─────────────────────────────

  private placeSpawn(): void {
    const P = this.P;
    const d = this.entranceDoor;
    const f = edgeFrame(d.cx, d.cz, d.side);
    const cx = d.pos.x + f.nx * P.spawn.fromEntranceM, cz = d.pos.z + f.nz * P.spawn.fromEntranceM;
    const pts: Vec3[] = [];
    const n = P.spawn.players, sp = P.spawn.spacing;
    for (let k = 0; k < n; k++) {
      const col = k % 2 === 0 ? -0.5 : 0.5, row = Math.floor(k / 2);
      const x = cx + f.tx * col * sp + f.nx * row * sp, z = cz + f.tz * col * sp + f.nz * row * sp;
      pts.push(this.nearestFree(x, z));
    }
    this.spawnPts = pts.map(rv);
    // look into the hall, toward the corridor doors
    this.spawnYaw = round4(cameraYaw(datan2(f.nx, f.nz)));
  }

  /** Nearest free raster cell centre (optionally inside one room); the point itself if it is free. */
  private nearestFree(x: number, z: number, maxR = 3, room?: Room): Vec3 {
    const r = this.raster;
    const i0 = r.at(x, z);
    const inRoom = (i: number): boolean => !room || this.cellRoom[r.cellOf[i]] === room.idx;
    if (r.isFree(i0) && inRoom(i0)) return { x, y: 0, z };
    let best = -1, bd = Infinity;
    const R = Math.ceil(maxR / r.res);
    const ix0 = Math.floor(x / r.res), iz0 = Math.floor(z / r.res);
    for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
      const ix = ix0 + dx, iz = iz0 + dz;
      if (ix < 0 || iz < 0 || ix >= r.nx || iz >= r.nz) continue;
      const i = iz * r.nx + ix;
      if (!r.isFree(i) || !inRoom(i)) continue;
      const c = r.centre(i);
      const dd = (c.x - x) * (c.x - x) + (c.z - z) * (c.z - z);
      if (dd < bd) { bd = dd; best = i; }
    }
    if (best < 0) return { x, y: 0, z };
    const c = r.centre(best);
    return { x: c.x, y: 0, z: c.z };
  }

  /** Dijkstra over the raster (8-connected, no corner cutting, gates passable unless locked), bounded by maxDist. */
  private distField(src: Vec3 | Vec3[], maxDist = Infinity): Float64Array {
    const r = this.raster;
    const n = r.nx * r.nz;
    const dist = new Float64Array(n).fill(Infinity);
    const pass = (i: number): boolean => r.voids[i] === 0 && r.block[i] === 0 && (r.gate[i] < 0 || !this.doors[r.gate[i]].lockedAtStart);
    const heap = new MinHeap();
    for (const p of Array.isArray(src) ? src : [src]) {
      const s = r.at(p.x, p.z);
      if (s < 0 || dist[s] === 0) continue;
      dist[s] = 0;
      heap.push(s, 0);
    }
    const D = r.res * Math.SQRT2, O = r.res;
    while (heap.size) {
      const i = heap.pop(), d = heap.key;
      if (d > dist[i]) continue;
      if (d > maxDist) break;
      const ix = i % r.nx, iz = Math.floor(i / r.nx);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const jx = ix + dx, jz = iz + dz;
        if (jx < 0 || jz < 0 || jx >= r.nx || jz >= r.nz) continue;
        const j = jz * r.nx + jx;
        if (!pass(j)) continue;
        if (dx && dz && (!pass(iz * r.nx + jx) || !pass(jz * r.nx + ix))) continue;
        const nd = d + (dx && dz ? D : O);
        if (nd < dist[j]) { dist[j] = nd; heap.push(j, nd); }
      }
    }
    return dist;
  }

  private spotCandidates(zones: Record<string, number>, rng: Rng, surfaceChance: number): Array<SpotCand & { w: number }> {
    const out: Array<SpotCand & { w: number }> = [];
    const S = FLOORS.surfaces;
    for (const p of this.placed) {
      const s = S[p.def.kind];
      if (!s || p.def.id === 'sign') continue;
      const room = this.rooms.find((r) => r.id === p.def.room)!;
      if (room.locked) continue;
      const zc = this.cellIndexAt(p.def.pos.x, p.def.pos.z);
      const zone = this.cells[zc].zone;
      const w = zones[zone];
      if (!w) continue;
      const y = s.y === 'top' ? propConfig(p.def.kind).size[1] : s.y;
      // only where a searching player looks (floors.json surfaceBand; the level-floors rule checks the table too)
      if (y < FLOORS.surfaceBand[0] || y > FLOORS.surfaceBand[1]) continue;
      const lx = s.offset[0] + rng.float(-s.area[0], s.area[0]), lz = s.offset[1] + rng.float(-s.area[1], s.area[1]);
      const pos = localToWorld(p.def, [lx, y, lz]);
      const stand = this.nearestFree(pos.x, pos.z, 1.6, room);
      if (!this.raster.isFree(this.raster.at(stand.x, stand.z))) continue;
      // within pick-up reach (the self-check's rule; nearestFree searches a square, its corners are farther)
      if (dhypot(stand.x - pos.x, stand.z - pos.z) > (this.P.selfCheck.itemReachM ?? Infinity)) continue;
      out.push({ pos, stand, room, zone, surface: true, propId: p.def.id, w: w * surfaceChance });
    }
    for (const room of this.rooms) {
      if (room.locked) continue;
      for (const i of room.cells) {
        const zone = this.cells[i].zone;
        const w = zones[zone];
        if (!w) continue;
        const [cx, cz] = this.cellXZ(i);
        const p = this.nearestFree((cx + 0.2 + rng.next() * 0.6) * CELL, (cz + 0.2 + rng.next() * 0.6) * CELL, 1.0);
        const ri = this.raster.at(p.x, p.z);
        if (!this.raster.isFree(ri) || this.raster.cellOf[ri] !== i) continue;
        out.push({ pos: p, stand: p, room, zone, surface: false, w: w * (1 - surfaceChance) / Math.max(1, room.cells.length / 2) });
      }
    }
    return out;
  }

  private placeItems(rng: Rng): void {
    const P = this.P;
    const distSpawn = this.distField(this.spawnPts[0]);
    const at = (d: Float64Array, p: Vec3): number => d[this.raster.at(p.x, p.z)] ?? Infinity;
    // the exit's target: a named prop (fuse panel, generator, bell) or the panel beside the exit door
    const spec = this.panelSpec();
    const panelProp = spec.at === 'exit' ? this.exitPanel : this.panelRoom()?.named.get(spec.prop);
    let ip: Vec3, pyaw = 0;
    if (panelProp) {
      const c = propConfig(panelProp.def.kind);
      ip = interactWorld(panelProp.def) ?? localToWorld(panelProp.def, spec.interact ?? [0, c.size[1], c.size[2] / 2]);
      pyaw = panelProp.def.yaw;
    } else {
      // no target: the layout stays usable and the self-check (REQUIRED) re-rolls the attempt
      this.stats.skipped.push(`panel:${spec.prop} (REQUIRED)`);
      ip = { ...this.spawnPts[0] };
    }
    this.panel = { id: spec.useProp && panelProp ? panelProp.def.id : 'panel:main', pos: rv(ip), yaw: pyaw, kind: spec.kind as LevelLayout['panel']['kind'] };
    const panelStand = this.nearestFree(ip.x + dsin(pyaw) * 0.6, ip.z + dcos(pyaw) * 0.6);
    const distPanel = this.distField(panelStand, P.fuses.minFromPanelM + 1);

    const weightedOrder = <T extends { w: number }>(list: T[]): T[] =>
      list.map((c) => ({ c, k: -dlog(1 - rng.next()) / Math.max(1e-9, c.w) })).sort((a, b) => a.k - b.k).map((e) => e.c);

    // objective items (fuses, keycards, the manager's key + fuel, the key of 214): spread apart, one per room
    const kinds = objectiveKinds(P);
    const total = kinds.reduce((a, k) => a + k.count, 0);
    const onlyRooms = P.fuses.rooms ? new Set(P.fuses.rooms) : null;
    const fc = weightedOrder(this.spotCandidates(P.fuses.zones, rng, P.fuses.surfaceChance)
      .filter((c) => at(distSpawn, c.stand) >= P.fuses.minFromSpawnM && at(distSpawn, c.stand) < Infinity && !(at(distPanel, c.stand) < P.fuses.minFromPanelM))
      .filter((c) => !onlyRooms || onlyRooms.has(c.room.id) || (c.room.number !== undefined && onlyRooms.has(c.room.number))));
    let spacing = P.minItemSpacing;
    let chosen: SpotCand[] = [];
    const slack = P.fuses.spacingSlackM;
    for (let attempt = 0; attempt < P.fuses.spacingTries && chosen.length < total; attempt++) {
      chosen = [];
      const fields: Float64Array[] = [];
      for (const c of fc) {
        if (chosen.length >= total) break;
        if (chosen.some((o) => o.room === c.room)) continue;
        if (fields.some((f) => at(f, c.stand) < spacing + slack)) continue;
        chosen.push(c);
        fields.push(this.distField(c.stand, spacing + 2 * slack));
      }
      if (chosen.length < total) { spacing *= P.fuses.spacingRelax; this.stats.relaxed.push(`fuse spacing → ${spacing.toFixed(1)}`); }
    }
    const kindOf: ItemKind[] = kinds.flatMap((k) => Array.from({ length: k.count }, () => k.item));
    chosen.forEach((c, k) => {
      this.addItem(kindOf[k], c);
      if (P.fuses.openRoom && c.room.mainDoor && c.room.tpl.shape === 'guest') c.room.mainDoor.openAtStart = true;
    });
    // batteries
    const nb = rng.int(P.batteries.count[0], P.batteries.count[1]);
    // batteries and notes lie only where a searching player looks (surfaceChance 1: never on the floor; a floor with too
    // few surfaces gets fewer); objective items keep the floor spots as a last resort (their count is a fairness rule)
    const onSurface = (c: SpotCand, chance: number): boolean => c.surface || chance < 1;
    const bc = weightedOrder(this.spotCandidates(P.batteries.zones, rng, P.batteries.surfaceChance).filter((c) => at(distSpawn, c.stand) < Infinity && onSurface(c, P.batteries.surfaceChance)));
    const taken: Vec3[] = this.items.map((i) => i.pos);
    let placedB = 0;
    for (const c of bc) {
      if (placedB >= nb) break;
      if (taken.some((p) => dhypot(p.x - c.pos.x, p.z - c.pos.z) < P.batteries.minSpacingM)) continue;
      this.addItem('battery', c);
      taken.push(c.pos);
      placedB++;
    }
    // notes
    const nn = rng.int(P.notes.count[0], P.notes.count[1]);
    const notesOf = (f: string): string[] => NOTES.notes.filter((n) => n.floor === f).map((n) => n.id).sort();
    const own = notesOf(this.rf.id);
    const pool = rng.shuffle((P.notes.pool ?? (own.length ? own : notesOf(this.rf.source))).slice());
    const ncands = weightedOrder(this.spotCandidates(P.notes.zones, rng, P.notes.surfaceChance ?? 1).filter((c) => at(distSpawn, c.stand) < Infinity && onSurface(c, P.notes.surfaceChance ?? 1)));
    let placedN = 0;
    for (const c of ncands) {
      if (placedN >= nn || placedN >= pool.length) break;
      if (taken.some((p) => dhypot(p.x - c.pos.x, p.z - c.pos.z) < P.notes.minSpacingM)) continue;
      this.addItem('note', c, pool[placedN]);
      taken.push(c.pos);
      placedN++;
    }
  }

  private addItem(kind: ItemKind, c: SpotCand, noteId?: string): void {
    const it: ItemSpawnDef = { id: `item:${this.items.length + 1}`, kind, pos: rv(c.pos), room: c.room.id };
    if (noteId) it.noteId = noteId;
    this.items.push(it);
  }

  // ───────────────────────────── anomalies ─────────────────────────────

  private placeAnomalies(rng: Rng): void {
    const A = this.P.anomalies;
    const cands: Record<string, AnomalyDef[]> = { standing_figure: [], handprints: [], made_bed: [], portrait_eyes: [] };
    const push = (kind: string, pos: Vec3, yaw: number, room: string): void => {
      const spec = A[kind];
      if (!spec || typeof spec === 'string') return;
      (cands[kind] ??= []).push({ id: '', kind, pos: rv(pos), yaw: round4(wrap(yaw)), room, camcorderOnly: spec.camcorderOnly });
    };
    for (const room of this.rooms) {
      if (room.locked) continue;
      const bed = room.named.get('bed');
      if (bed) push('made_bed', bed.def.pos, bed.def.yaw, room.id);
      if (room.tpl.shape === 'guest' || room.tpl.shape === 'through') {
        // a corner of the bedroom / room, facing its centre
        const cells = room.tpl.shape === 'guest' ? this.groupCells(room, 'bed') : room.cells;
        let sx = 0, sz = 0;
        for (const i of cells) { const [cx, cz] = this.cellXZ(i); sx += (cx + 0.5) * CELL; sz += (cz + 0.5) * CELL; }
        sx /= cells.length; sz /= cells.length;
        const ci = cells[rng.int(0, cells.length - 1)];
        const [cx, cz] = this.cellXZ(ci);
        const co = this.P.anomalyCornerM;
        const px = (cx + 0.5) * CELL + Math.sign((cx + 0.5) * CELL - sx || 1) * co, pz = (cz + 0.5) * CELL + Math.sign((cz + 0.5) * CELL - sz || 1) * co;
        const p = this.nearestFree(px, pz, 1.2);
        if (this.raster.isFree(this.raster.at(p.x, p.z))) push('standing_figure', p, datan2(sx - p.x, sz - p.z), room.id);
      }
      // windows
      for (const i of room.cells) {
        const c = this.cells[i];
        for (const s of SIDES) {
          if (c.edges[s] !== 'window' || room.tpl.shape === 'porch') continue;
          const f = edgeFrame(c.cx, c.cz, s);
          const mid = { x: f.ax + f.tx * CELL / 2, z: f.az + f.tz * CELL / 2 };
          push('handprints', { x: mid.x + f.nx * (WALL_T + 0.004), y: WINDOW_SILL + WINDOW_H * 0.55, z: mid.z + f.nz * (WALL_T + 0.004) }, sideYaw(s), room.id);
        }
      }
    }
    // corridor spur ends (not the exit spur)
    for (const i of this.corridor.cells) {
      const c = this.cells[i];
      const open = SIDES.filter((s) => c.edges[s] === 'open');
      if (open.length !== 1 || i === this.exitInfo.cell) continue;
      const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][open[0]];
      const p = this.nearestFree((c.cx + 0.5) * CELL - dx * 0.6, (c.cz + 0.5) * CELL - dz * 0.6, 1);
      push('standing_figure', p, datan2(dx, dz), 'corridor');
    }
    for (const p of this.placed) {
      if (p.def.kind !== 'portrait' || p.def.id === 'sign') continue;
      const room = this.rooms.find((r) => r.id === p.def.room)!;
      if (room.locked) continue;
      const face = portraitFaceWorld(p.def);
      const w = room === this.start ? 0 : 1;
      push('portrait_eyes', face, p.def.yaw, p.def.room);
      if (w === 0) { const list = cands.portrait_eyes; list.unshift(list.pop()!); }
    }
    for (const kind of Object.keys(cands).sort()) {
      const spec = A[kind];
      if (!spec || typeof spec === 'string') continue;
      const n = rng.int(spec.count[0], spec.count[1]);
      const list = kind === 'portrait_eyes' ? [cands[kind][0], ...rng.shuffle(cands[kind].slice(1))].filter(Boolean) : rng.shuffle(cands[kind].slice());
      for (const a of list.slice(0, n)) this.anomalies.push({ ...a, id: `anom:${this.anomalies.length + 1}` });
    }
  }

  // ───────────────────────────── assemble ─────────────────────────────

  private assemble(rng: Rng): LevelLayout {
    const P = this.P;
    const rooms: RoomDef[] = this.rooms.map((r) => {
      const rd: RoomDef = { id: r.id, kind: r.tplId, zone: r.zone, cells: r.cells.map((i) => this.cellXZ(i)) };
      if (r.number) rd.number = r.number;
      return rd;
    });
    // exit
    const ex = this.exitInfo;
    const porchCell = ex.porch.cells[0];
    const [pcx, pcz] = this.cellXZ(porchCell);
    const exit = {
      id: 'exit:main', doorId: ex.door.id, pos: ex.door.pos, yaw: round4(sideYaw(ex.side)),
      outside: rv({ x: (pcx + 0.5) * CELL, y: 0, z: (pcz + 0.5) * CELL }),
    };
    // monster spawn: far corridor cell, not the exit spur
    const distSpawn = this.distField(this.spawnPts[0]);
    const exitSpur = new Set<number>();
    {
      let i = ex.cell;
      for (let k = 0; k < P.maxDeadEnd + 1; k++) {
        exitSpur.add(i);
        const c = this.cells[i];
        const open = SIDES.filter((s) => c.edges[s] === 'open');
        if (open.length !== (k === 0 ? 1 : 2)) break;
        const nxt = open.map((s) => { const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][s]; return this.idx(c.cx + dx, c.cz + dz); }).find((j) => !exitSpur.has(j));
        if (nxt === undefined) break;
        i = nxt;
      }
    }
    const mc: Array<{ p: Vec3; d: number }> = [];
    for (const i of this.corridor.cells) {
      if (exitSpur.has(i)) continue;
      const [cx, cz] = this.cellXZ(i);
      const p = this.nearestFree((cx + 0.5) * CELL, (cz + 0.5) * CELL, 1);
      const d = distSpawn[this.raster.at(p.x, p.z)];
      if (d < Infinity && d >= P.monsterMinSpawnDistanceM) mc.push({ p, d });
    }
    mc.sort((a, b) => b.d - a.d);
    const top = mc.slice(0, Math.max(1, Math.ceil(mc.length / 4)));
    const monster = top.length ? rng.pick(top).p : this.nearestFree((ex.cell % this.w + 0.5) * CELL, (Math.floor(ex.cell / this.w) + 0.5) * CELL);

    // patrol nodes: corridor junctions / corners / ends + room centres
    const patrol: Vec3[] = [];
    const addPatrol = (x: number, z: number): void => {
      const p = this.nearestFree(x, z, 1.5);
      if (!this.raster.isFree(this.raster.at(p.x, p.z))) return;
      if (patrol.some((q) => dhypot(q.x - p.x, q.z - p.z) < P.patrolSpacingM)) return;
      patrol.push(rv(p));
    };
    for (const i of this.corridor.cells) {
      const c = this.cells[i];
      const open = SIDES.filter((s) => c.edges[s] === 'open' || c.edges[s] === 'arch');
      const straight = open.length === 2 && open[0] % 2 === open[1] % 2;
      if (!straight) addPatrol((c.cx + 0.5) * CELL, (c.cz + 0.5) * CELL);
    }
    for (const r of this.rooms) {
      if (r.locked || r === this.corridor || r.tpl.shape === 'porch') continue;
      const cells = r.tpl.shape === 'guest' ? this.groupCells(r, 'bed') : r.cells;
      let sx = 0, sz = 0;
      for (const i of cells) { const [cx, cz] = this.cellXZ(i); sx += (cx + 0.5) * CELL; sz += (cz + 0.5) * CELL; }
      addPatrol(sx / cells.length, sz / cells.length);
    }

    // shot targets
    const shotTargets: LevelLayout['shotTargets'] = [];
    for (const r of this.rooms) {
      if (r.tpl.shape !== 'guest' || r.locked) continue;
      const cells = this.groupCells(r, 'bed');
      let sx = 0, sz = 0;
      for (const i of cells) { const [cx, cz] = this.cellXZ(i); sx += (cx + 0.5) * CELL; sz += (cz + 0.5) * CELL; }
      shotTargets.push({ kind: 'room', id: r.number!, pos: rv({ x: sx / cells.length, y: 1.2, z: sz / cells.length }), room: r.id });
    }
    const elev = this.rooms.find((r) => r.tplId === 'elevator_lobby' && r.elevators.length) ?? this.rooms.find((r) => r.elevators.length);
    if (elev && elev.elevators[0]) {
      const e = elev.elevators[0];
      const f = edgeFrame(e.cx, e.cz, e.side);
      shotTargets.push({ kind: 'elevator', id: e.id, pos: rv({ x: f.ax + f.tx * CELL / 2 + f.nx * 0.2, y: 1.2, z: f.az + f.tz * CELL / 2 + f.nz * 0.2 }), room: elev.id });
    }
    const bellRoom = this.rooms.find((r) => r.named.has('bell'));
    const bell = bellRoom?.named.get('bell');
    if (bell && bellRoom) shotTargets.push({ kind: 'bell', id: bell.def.id, pos: bell.def.pos, room: bellRoom.id });
    const zoneSeen = new Set<string>();
    for (const r of this.rooms) {
      if (r.locked || r.tpl.shape === 'porch' || r.tpl.shape === 'guest' || zoneSeen.has(r.zone)) continue;
      zoneSeen.add(r.zone);
      let sx = 0, sz = 0;
      for (const i of r.cells) { const [cx, cz] = this.cellXZ(i); sx += (cx + 0.5) * CELL; sz += (cz + 0.5) * CELL; }
      const p = this.nearestFree(sx / r.cells.length, sz / r.cells.length, 2);
      shotTargets.push({ kind: 'zone', id: r.zone, pos: rv({ x: p.x, y: 1.2, z: p.z }), room: r.id });
    }
    for (const a of this.anomalies) shotTargets.push({ kind: 'anomaly', id: a.id, pos: a.pos, room: a.room });
    // extra monster spawn points (several bodies): far from the players, spread apart, deterministic (no rng)
    const MS = P.monsterSpawns;
    if (MS) {
      const cands: Array<{ p: Vec3; d: number; room: string }> = [];
      for (const r of this.rooms) {
        if (r.locked || r.tpl.shape === 'porch' || r === this.start) continue;
        const cells = r.tpl.shape === 'guest' ? this.groupCells(r, 'bed') : r.cells.filter((i) => !exitSpur.has(i));
        for (const i of cells.slice().sort((a, b) => a - b)) {
          const [cx, cz] = this.cellXZ(i);
          const p = this.nearestFree((cx + 0.5) * CELL, (cz + 0.5) * CELL, 1, r);
          const ri = this.raster.at(p.x, p.z);
          if (!this.raster.isFree(ri) || this.raster.gate[ri] >= 0) continue;
          const d = distSpawn[ri];
          if (Number.isFinite(d) && d >= MS.minFromSpawnM) cands.push({ p, d, room: r.id });
        }
      }
      // farthest-point sampling: the first is the farthest walk from the players, every next one the candidate
      // farthest from all picked so far (spread over the floor, not bunched at its far end), at least spacingM apart
      cands.sort((a, b) => b.d - a.d || a.p.x - b.p.x || a.p.z - b.p.z);
      const picked: typeof cands = [];
      const gap = cands.map(() => Infinity);
      while (picked.length < MS.count && cands.length) {
        let best = -1;
        for (let k = 0; k < cands.length; k++) if (gap[k] >= MS.spacingM && (best < 0 || gap[k] > gap[best])) best = k;
        if (best < 0) break;
        const c = cands[best];
        picked.push(c);
        for (let k = 0; k < cands.length; k++) gap[k] = Math.min(gap[k], dhypot(cands[k].p.x - c.p.x, cands[k].p.z - c.p.z));
      }
      picked.forEach((c, k) => shotTargets.push({ kind: 'monster_spawn', id: `spawn:${k + 1}`, pos: rv(c.p), room: c.room }));
    }
    for (const d of this.dressing) shotTargets.push({ kind: `dressing:${d.monster}`, id: d.id, pos: d.pos, room: d.room });

    return {
      version: 1,
      seed: this.seed,
      floor: this.rf.id,
      w: this.w,
      h: this.h,
      cells: this.cells,
      rooms,
      doors: this.doors,
      props: this.props,
      hideSpots: this.hide,
      items: this.items,
      lights: this.lights,
      anomalies: this.anomalies,
      signs: this.signs,
      spawn: { players: this.spawnPts, yaw: this.spawnYaw, monster: rv(monster) },
      panel: this.panel!,
      exit,
      shotTargets,
      patrol,
    };
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function round4(v: number): number { return Math.round(v * 10000) / 10000; }

/** Clearance of a hide spot's eye from other solids (m): the near plane and the overlay sit in front of it. */
const HIDE_EYE_PAD = 0.06;
/** a hide sight-line point counts as covered within this distance of a box (pointInBox needs a positive pad) */
const VIEW_PAD = 0.01;
/** Point within pad of an oriented box (rotation about Y), height included. */
function pointInBox(p: Vec3, b: SolidBox, pad: number): boolean {
  if (p.y < b.cy - b.hy - pad || p.y > b.cy + b.hy + pad) return false;
  return pointBoxDistXZ(p.x, p.z, b) < pad;
}

/** Sign rules placed in the 'door' phase (before furniture). */
const DOOR_SIGNS: ReadonlySet<string> = new Set(['door_out', 'door_above_out', 'elevator_above', 'elevator_side']);
/** Half depth of a sign's reserved wall box (from the wall face into the room). */
const SIGN_HZ = FLOORS.signDefaults.reserveHalfDepth;

/** How far a sign stands in front of the wall face (floors.json signDefaults): clear of every kit trim band its
 *  height crosses, and of the casing head / elevator surround when it hangs over an opening. */
export function signProud(at: string, y: number, h: number): number {
  const D = FLOORS.signDefaults;
  let p = D.proudM;
  for (const t of D.trims) if (y - h / 2 < t.y[1] && y + h / 2 > t.y[0]) p = Math.max(p, t.proudM + D.clearM);
  if ((at === 'door_above_out' || at === 'elevator_above') && y - h / 2 < DOOR_H + D.casingHeadM) p = Math.max(p, D.overOpeningProudM + D.clearM);
  return p;
}

/** Hinge end of a door along its edge tangent (-1 = edge start, +1 = edge end). DoorDef.hinge is seen from inside
 *  the owner cell looking out through the doorway; right(out) = (n_z, -n_x) in the owner's edge frame. */
export function hingeEndOf(d: Pick<DoorDef, 'cx' | 'cz' | 'side' | 'hinge'>): 1 | -1 {
  const f = edgeFrame(d.cx, d.cz, d.side);
  return ((d.hinge === 'right' ? 1 : -1) * Math.sign(f.tx * f.nz - f.tz * f.nx)) as 1 | -1;
}

/** Monotonic in the angle of (dx, dz) from +X toward +Z, in [0, 4); exact IEEE arithmetic only. */
function pseudoAngle(dx: number, dz: number): number {
  const s = Math.abs(dx) + Math.abs(dz);
  if (s === 0) return 0;
  const p = dz / s;
  return dx < 0 ? 2 - p : dz < 0 ? 4 + p : p;
}

function sideFromYaw(yaw: number): Side {
  // the wall a piece with this object yaw has its back against: the piece faces (sin, cos), the wall is behind it
  const fx = Math.round(dsin(yaw)), fz = Math.round(dcos(yaw));
  return sideFromDir(-fx, -fz);
}

function furnishRank(r: Room): number {
  const order = ['reception', 'lounge', 'office', 'electrical', 'elevator_lobby', 'linen', 'storage', 'staff', 'stair', 'tv_room', 'guest_room', 'porch', 'corridor'];
  const k = order.indexOf(r.tplId);
  if (k >= 0) return k;
  if (r.tpl.rank !== undefined) return r.tpl.rank;
  // other templates: the start hall first, then rooms, guest rooms, porches, the corridor last
  return ({ hall: 0, guest: 10, porch: 11, corridor: 12 } as Record<string, number>)[r.tpl.shape] ?? 9.5;
}

/** Objective item kinds and counts of a floor (default: params.fuses.count fuses). */
function objectiveKinds(P: FloorParams): Array<{ item: ItemKind; count: number }> {
  return P.fuses.kinds ?? [{ item: 'fuse', count: P.fuses.count }];
}

/** Size [w, h] of the exit sign panel: floors.json fixtures.exit_sign.panel (panelArrow for a direction sign), else
 *  the light box face. */
function exitPanelSize(box: number[], arrow: boolean): [number, number] {
  const fx = Object.values(FLOORS.fixtures).find((f) => f.light === 'exit_sign');
  const p = (arrow ? fx?.panelArrow : undefined) ?? fx?.panel;
  return p ? [p[0], p[1]] : [box[0] * 0.92, box[1] * 0.8];
}

/** Every combination of widths, one from each [min, max] range (deterministic order). */
function widthCombos(ranges: Array<[number, number]>): number[][] {
  let out: number[][] = [[]];
  for (const [a, b] of ranges) {
    const next: number[][] = [];
    for (const c of out) for (let w = a; w <= b; w++) next.push([...c, w]);
    out = next;
  }
  return out;
}

/** Can `len` be split into parts of width in [a, b]? */
function partitionable(len: number, a: number, b: number): boolean {
  if (len === 0) return true;
  const ok = new Uint8Array(len + 1);
  ok[0] = 1;
  for (let x = 1; x <= len; x++) for (let w = a; w <= Math.min(b, x); w++) if (ok[x - w]) { ok[x] = 1; break; }
  return ok[len] === 1;
}

/** A band's blocks in order: the fixed blocks (widths from their ranges) and filler blocks for the rest, shuffled.
 *  With rng null only says whether the band can be filled at all. */
function bandSequence(spec: BandSpec, len: number, rng: Rng | null, T: Record<string, TemplateDef>, dealer?: Dealer): Array<{ tpl: string; w: number }> | null {
  const fixed = spec.blocks ?? [];
  for (const b of fixed) if (!T[b.tpl]) throw new Error(`floors.json: missing template ${b.tpl}`);
  for (const t of spec.fill.tpl) if (!T[t]) throw new Error(`floors.json: missing template ${t}`);
  const [fa, fb] = spec.fill.w;
  const combos = widthCombos(fixed.map((b) => b.w)).filter((ws) => {
    const rest = len - ws.reduce((a, b) => a + b, 0);
    return rest >= 0 && partitionable(rest, fa, fb);
  });
  if (!combos.length) return null;
  if (!rng) return [];
  const ws = rng.pick(combos);
  let rest = len - ws.reduce((a, b) => a + b, 0);
  const fill: number[] = [];
  while (rest > 0) {
    const opts: number[] = [];
    for (let w = fa; w <= Math.min(fb, rest); w++) if (partitionable(rest - w, fa, fb)) opts.push(w);
    const w = rng.pick(opts);
    fill.push(w);
    rest -= w;
  }
  // filler templates: with a dealer, the least-used kind of the list on the floor so far (fixed blocks counted too);
  // without one, dealt from a shuffled deck of the list (reshuffled when it runs out). Either way every listed kind
  // comes up before any repeats, so a band does not fill with one kind by chance
  let deck: string[] = [];
  const deal = (): string => {
    if (dealer) return dealer.deal(spec.fill.tpl, rng);
    if (!deck.length) deck = rng.shuffle([...spec.fill.tpl]);
    return deck.pop()!;
  };
  if (dealer) for (const b of fixed) dealer.note(b.tpl);
  const seq = [...fixed.map((b, i) => ({ tpl: b.tpl, w: ws[i] })), ...fill.map((w) => ({ tpl: deal(), w }))];
  return rng.shuffle(seq);
}

/** Bands of one spec spread over several segments (the north band split by a wing, the wing's own bands): every fixed
 *  block goes to one segment, each segment is filled like a band (with fills[s] when given, else spec.fill). With rng
 *  null only says whether it can be done. */
function multiBand(spec: BandSpec, lens: number[], rng: Rng | null, T: Record<string, TemplateDef>, fills?: Array<BandSpec['fill'] | undefined>, dealer?: Dealer): Array<Array<{ tpl: string; w: number }>> | null {
  const fixed = spec.blocks ?? [];
  const n = lens.length;
  const sub = (a: number[], s: number): BandSpec => ({ blocks: fixed.filter((_, i) => a[i] === s), fill: fills?.[s] ?? spec.fill });
  const ok: number[][] = [];
  let combos = 1;
  for (let i = 0; i < fixed.length; i++) combos *= n;
  for (let code = 0; code < combos; code++) {
    const a: number[] = [];
    for (let i = 0, c = code; i < fixed.length; i++, c = Math.floor(c / n)) a.push(c % n);
    let good = true;
    for (let s = 0; s < n && good; s++) if (!bandSequence(sub(a, s), lens[s], null, T)) good = false;
    if (!good) continue;
    if (!rng) return [];
    ok.push(a);
  }
  if (!ok.length) return null;
  if (!rng) return [];
  const a = rng.pick(ok);
  return lens.map((len, s) => bandSequence(sub(a, s), len, rng, T, dealer)!);
}

/** Guest rooms a band of `len` cells filled from spec holds, [min, max] over its feasible fixed-block widths, when the
 *  plan alone fixes it (fillers all 2-wide guest rooms, or no guest filler); null otherwise. */
function bandGuests(spec: BandSpec, len: number, T: Record<string, TemplateDef>): [number, number] | null {
  const fixed = spec.blocks ?? [];
  const fixedGuests = fixed.filter((b) => T[b.tpl]?.shape === 'guest').length;
  const guestFill = spec.fill.tpl.map((t) => T[t]?.shape === 'guest');
  if (guestFill.every((g) => !g)) return [fixedGuests, fixedGuests];
  if (!guestFill.every((g) => g) || spec.fill.w[0] !== 2 || spec.fill.w[1] !== 2) return null;
  let lo = Infinity, hi = -Infinity;
  for (const ws of widthCombos(fixed.map((b) => b.w))) {
    const rest = len - ws.reduce((a, b) => a + b, 0);
    if (rest < 0 || rest % 2) continue;
    lo = Math.min(lo, fixedGuests + rest / 2);
    hi = Math.max(hi, fixedGuests + rest / 2);
  }
  return Number.isFinite(lo) ? [lo, hi] : null;
}

/** Sum of two bandGuests ranges (null when either is not fixed by the plan). */
function sumGuests(a: [number, number] | null, b: [number, number] | null): [number, number] | null {
  return a && b ? [a[0] + b[0], a[1] + b[1]] : null;
}

/** Weighted pick over the keys of a weight table (keys in sorted order: deterministic). */
function pickWeighted(rng: Rng, weights: Record<string, number>): string {
  const keys = Object.keys(weights).filter((k) => !k.startsWith('_') && weights[k] > 0).sort();
  const total = keys.reduce((a, k) => a + weights[k], 0);
  let x = rng.next() * total;
  for (const k of keys) { x -= weights[k]; if (x < 0) return k; }
  return keys[keys.length - 1];
}

/** Partition a width into parts of 2 or 3. */
function splitWidths(total: number, rng: Rng): number[] {
  const out: number[] = [];
  let left = total;
  while (left > 0) {
    if (left === 2 || left === 3) { out.push(left); break; }
    if (left === 4) { out.push(2, 2); break; }
    if (left === 5) { out.push(...rng.shuffle([2, 3])); break; }
    const p = rng.pick([2, 3]);
    out.push(p);
    left -= p;
  }
  return out;
}

class MinHeap {
  private ids: number[] = [];
  private ks: number[] = [];
  /** key of the entry the last pop() returned (no tuple per pop: the floods pop hundreds of thousands) */
  key = 0;
  get size(): number { return this.ids.length; }
  push(id: number, k: number): void {
    const ids = this.ids, ks = this.ks;
    let i = ids.length;
    ids.push(id); ks.push(k);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (ks[p] <= k) break;
      ids[i] = ids[p]; ks[i] = ks[p];
      i = p;
    }
    ids[i] = id; ks[i] = k;
  }
  pop(): number {
    const ids = this.ids, ks = this.ks;
    const top = ids[0];
    this.key = ks[0];
    const lid = ids.pop()!, lk = ks.pop()!;
    const n = ids.length;
    if (n > 0) {
      let i = 0;
      while (true) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = lk;
        if (l < n && ks[l] < mk) { m = l; mk = ks[l]; }
        if (r < n && ks[r] < mk) { m = r; }
        if (m === i) break;
        ids[i] = ids[m]; ks[i] = ks[m];
        i = m;
      }
      ids[i] = lid; ks[i] = lk;
    }
    return top;
  }
}
export { MinHeap };
