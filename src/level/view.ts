// Level view (render side, the only three-render file of src/level): turns a LevelLayout into batched meshes.
// - kit.glb / props.glb / items.glb nodes (KIT_* / PROP_* / ITEM_*), material slots 'M_<id>' resolved through
//   render/materials.ts (baked AO atlas on uv1 kept as aoMap). One THREE.BatchedMesh per (material, casts shadow,
//   layer) holds every placement of every part with that material: one multi-draw call. Once per frame every
//   instance is culled on its own (grid cells seen through open portals, frustum, fog distance) for the camera AND
//   each shadow-casting light that is on; every pass of the frame draws that one set. Per-instance emissive fixtures
//   and the CAM_ONLY anomalies stay InstancedMeshes. A missing GLB or node is built from boxes of the right size, so
//   the level is always playable.
// - doors are hinged leaves on the kit's ANCHOR_hinge_* (animated per instance), elevator leaves slide, the bell
//   shakes, fixture emissives follow LightMode through render/flicker.ts (the same function as the pool lights),
//   signs are one canvas atlas (Greek text from t()), anomalies live on the CAM_ONLY layer.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { initAssets, loadGLB, assetUrl, sharedKTX2, type GLTF } from '../core/assets';
import { PROPS, propConfig, type QualityPreset } from '../core/config';
import { Rng, hashString } from '../core/rng';
import { t } from '../core/strings';
import type { DoorStateMsg, EntityId, ItemKind, ItemStateMsg, LightMode, LightStateMsg, Vec3 } from '../sim/types';
import type { DoorDef, LevelLayout, LightDef, SignDef } from './layout';
import { buildOutside, type OutsideInfo } from './outside';
import { CONTACT, contactParts } from '../render/contactshadow';
import {
  CELL, DOOR_H, DOOR_W, DOUBLE_W, ELEVATOR_W, FLOORS, PILLAR, POOL_DEPTH, POOL_WATER_Y, WALL_H, WALL_T, WINDOW_H, WINDOW_SILL, WINDOW_W,
  SIDE_DIR, edgeKey, halfWallBoxes, opposite, interactWorld, isBasinZone, lightAnchorWorld, parseColor, pillarVertices, portraitFaceWorld, propLocalBounds, propLocalColBoxes, resolveFloor, sideYaw,
  type SolidBox,
} from './catalog';

// ───────────────────────────── API types (docs/API.md) ─────────────────────────────

export interface FixtureInfo { id: EntityId; pos: Vec3; color: number; intensity: number; range: number; mode: LightMode; kind: string }
export interface Interactable {
  id: EntityId;
  kind: 'door' | 'item' | 'hide' | 'panel' | 'exit' | 'note' | 'elevator' | 'bell' | 'drawer';
  pos: Vec3;
  radius: number;
  object: THREE.Object3D;
}
export interface LevelView {
  root: THREE.Group;
  update(dt: number, time: number, camera: THREE.Camera): void;
  setDoor(msg: DoorStateMsg): void;
  setLight(msg: LightStateMsg): void;
  setItem(msg: ItemStateMsg): void;
  setHideOccupied(id: EntityId, occupied: boolean): void;
  fixtures(): FixtureInfo[];
  interactables(): Interactable[];
  playScare(kind: string, id?: EntityId, params?: Record<string, number | string>): void;
  dispose(): void;
  /** draw-object counts for budgets / debug overlay */
  stats(): ViewStats;
  /** every sign and door plaque drawn into the atlas: its text and where its measured ink landed (SignFit) */
  debugSigns(): Array<SignFit & { id: string; text: string; style: string; w: number; h: number }>;
  /** true: draw every instance the game shows (no instance culling) until false (tests compare the two frames) */
  debugCullBypass(on: boolean): void;
  /** world matrix of a door's first leaf part (debug / tests) */
  debugDoorLeaf(id: EntityId): number[] | null;
  /** which scare objects are showing: portrait eyes (prop ids, wide open) and made beds (bed prop ids) (debug / tests) */
  debugScares(): { eyes: string[]; beds: string[] };
  /** lowest world-space vertex over every visible instance of every level mesh (floor rule; debug / tests). The pool
   *  basin pieces (KIT_pool_basin, KIT_pool_side) are below the floor on purpose: counted in `basin`, not in minY; so is
   *  the ground outside the emergency exit (steps, terrace, parapet, the sky dome): vertices below y = 0 in `outside`. */
  debugMinY(): { minY: number; mesh: string; checked: number; basin: number; outside: number };
  /** Compile every material of the scene (the level's and everything else in it: avatars, monsters, held items) with
   *  all render layers visible, into an offscreen render target: the game renders into the post chain's targets,
   *  whose program variant (linear output) differs from the screen's, so compiling for the screen leaves every
   *  object that was off-screen at prewarm to compile the first time it comes into view. With `scene`, also one
   *  offscreen 1x1 frame with nothing culled and every shadow map refreshed (shadow-depth variants). Runs by itself
   *  at the first update() if nobody called it; calling it after the scene (lights included) is assembled is
   *  better (the cost lands in the loading screen). */
  compile(renderer: THREE.WebGLRenderer, camera: THREE.Camera, scene?: THREE.Object3D): void;
  /** The level's ambient fill where the camera is (render/lights LightPool.setAmbient). The floor's own (floors.json
   *  floors.<id>.ambient, else view.ambient) times the factor of the room the camera is in (ambient.rooms, by room
   *  kind), eased over view.ambient.adaptUpS / adaptDownS as the camera moves (eye adaptation: an unlit
   *  dark-panelled office and an unlit tiled corridor both show only the faintest silhouettes). update() moves it:
   *  call it after update() every frame; before the first update() it is the floor's base (factor 1). */
  ambient(): { color: number; intensity: number };
  /** What a hidden player sees from a hide spot's eye: the fraction of rays in a cone (half angles in degrees) around
   *  the hide yaw that leave the hiding prop's own geometry within maxM (debug / tests; null for an unknown id). */
  debugHideView(id: EntityId, opts?: { yawDeg?: number; pitchDeg?: number; maxM?: number; n?: number }): { open: number; rays: number; prop: string; fallback: boolean } | null;
  /** Where the opener of a door stands (DoorStateMsg.by: a player or monster id): doors swing AWAY from them. The client
   *  passes its entity lookup once per round; without one (or for an unknown id) the last camera position is used. */
  setLocator(fn: ((id: string) => Vec3 | null) | null): void;
  /** The client's collision world: the view puts every door's open leaves into it (CollisionWorld.setDoorLeaves), so
   *  the local body is stopped by a standing leaf and the camera never enters one. The host never binds one. */
  bindCollision(c: DoorLeafSink | null): void;
  /** The exit objective is complete (call on the Sim's objective event, exit.open turning true): the panel's indicator
   *  lamp lights, a generator shakes, and the dead fixtures along the walk from the panel to the exit come on in a wave
   *  (flicker, then steady). onFixture(id, mode) is called from update() for every fixture whose mode the view changes:
   *  hand it to LightPool.setFixtureMode (and Atmosphere.setFixtures(view.fixtures())). Calling it again does nothing. */
  powerOn(onFixture?: (id: EntityId, mode: LightMode) => void): void;
  /** The outside behind the emergency exit (door, porch, the way out, terrace height, a point to look back at the
   *  hotel), or null when the floor has no exit porch. The escape camera can fly here: it is built and drawn there. */
  outside(): OutsideInfo | null;
  /** debug / tests: the way a door's leaves swing (1 or -1, the sign of the door normal's side they rest on), the leaf
   *  boxes given to the bound collision, the glints, the power-on state */
  debugDoor(id: EntityId): { dir: number; restSide: number; angle: number; target: number; boxes: SolidBox[] } | null;
  debugGlint(): { items: number; shown: number; uniforms: Record<string, number> };
  debugPower(): { on: boolean; routeCells: number; changed: string[]; indicator: number };
}
/** Where the view puts the open leaves of doors (level/collision.ts CollisionWorld.setDoorLeaves). */
export interface DoorLeafSink { setDoorLeaves(id: EntityId, boxes: SolidBox[] | null): void }
export interface ViewStats {
  batchedMeshes: number; instancedMeshes: number; meshes: number; drawObjects: number; materials: number; instances: number; triangles: number;
  /** current fog cull distance (m, Infinity = no fog) */
  cullDistance: number;
  /** instance culling (once per frame: the camera + every shadow-casting light that is on): instances culled now,
   *  instances tested per update, culling updates run, and the updates that changed any instance (each change = one
   *  draw-list upload of its batch); cellsSeen = cells of the camera's flood (-1: outside the building) */
  cull: {
    culled: number; tested: number; updates: number; changedUpdates: number; changedInstances: number; cellsSeen: number;
    /** viewers of the last update: 1 (the camera) + the shadow-casting lights that were on and in reach; cells their
     *  floods reached; lights left out because more than 15 were on (their shadows may miss culled casters) */
    viewers: number; lightCells: number; viewerOverflow: number;
  };
  fallbackNodes: string[];
}

// ───────────────────────────── optional render modules (parallel workstreams) ─────────────────────────────

interface MaterialsMod {
  getMaterial(id: string, q: QualityPreset): THREE.MeshStandardMaterial;
  getMaterialWithAO(id: string, q: QualityPreset, ao: THREE.Texture, strength: number): THREE.MeshStandardMaterial;
  initMaterials(r: THREE.WebGLRenderer, shared?: unknown): void;
  preloadMaterials(ids: string[], q: QualityPreset, onProgress?: (f: number) => void): Promise<void>;
  materialDef(id: string): unknown;
}
interface FlickerMod { fixtureFlicker(seed: number, mode: LightMode, t: number): number; flickerSeed(id: string): number }
interface LayersMod { LAYER: { CAM_ONLY: number } }
interface WaterRectLike { x0: number; z0: number; x1: number; z1: number }
interface WaterMod {
  WaterSurface: new (rect: WaterRectLike, y: number) => { mesh: THREE.Mesh; dispose(): void };
  setWaterTime(t: number): void;
}
const RENDER_MODS = import.meta.glob(['../render/materials.ts', '../render/flicker.ts', '../render/layers.ts', '../render/water.ts'], { eager: true }) as Record<string, unknown>;
const MATS = RENDER_MODS['../render/materials.ts'] as MaterialsMod | undefined;
const FLICK = RENDER_MODS['../render/flicker.ts'] as FlickerMod | undefined;
const CAM_ONLY = (RENDER_MODS['../render/layers.ts'] as LayersMod | undefined)?.LAYER.CAM_ONLY ?? 1;
/** render/water.ts: the pool's water surface (world-metre ripples, fresnel); the view's own ripple material otherwise */
const WATER = RENDER_MODS['../render/water.ts'] as WaterMod | undefined;
let materialsInited = false;

/** A floor's ambient fill: colour, intensity, and the factor per room kind (template id, 'corridor') it is scaled by
 *  while the camera is in a room of that kind (absent = 1). */
interface AmbientDef { color: string; intensity: number; rooms?: Record<string, number> }
interface ViewCfg {
  doorSwingS: number; ajarRad: number; hideAjarRad: number; hideAjarRadPerS: number; doubleDoorAngle: number;
  elevator: { openS: number; holdS: number; closeS: number; needleRad: number; needleRate: number };
  bell: { seconds: number; amp: number; hz: number; tiltRatio: number };
  ambient: AmbientDef & { adaptUpS: number; adaptDownS: number; factorRange: [number, number] };
  moonGlass: { color: string; intensity: number };
  fuseGlow: { color: string; intensity: number };
  emissiveGain: number;
  signGlowGain: number;
  signs: { pxPerM: number; dpr: number; atlas: number };
  plaque: { w: number; h: number; y: number; offsetM: number };
  cull: { fogTransmittance: number; marginM: number; frustumMarginM: number; hysteresisM: number; portals: boolean; maxCellsPerInstance: number; shadowLights: boolean; lightScanUpdates: number };
  figure: { height: number; color: string; unit: number; limbs: number[][]; head: { r: number; scaleY: number; y: number; z: number } };
  eyes: { color: string; size: number; sep: number; idle: number; seconds: number; heightFrac: number; lookShiftM: number; faceOffsetM: number };
  madeBed: { color: string; overhangM: number; sheetM: number; sinkM: number; pillow: number[]; pillowGapM: number; pillowFromHeadM: number };
  handprint: { color: string; size: number[] };
  chain: { material: string; links: number; linkR: number; wireR: number; spanM: number; sagM: number; yM: number; offsetM: number; padlock: number[]; padlockMaterial: string };
  interact: { door: { y: number; radius: number }; double: { y: number; radius: number }; exit: { y: number; radius: number }; panel: number; hide: number; item: number; elevator: number; bell: number };
  doorLeafPadM: number;
  glint: {
    sizeM: number; refM: number; minScale: number; liftM: number; pushM: number; maxPushFrac: number; gain: number; knee: number; floor: number; ambientMargin: number;
    pulseHz: number; pulseDepth: number; phase: [number, number]; falloff: { core: number; corePow: number; halo: number; haloPow: number }; color: string;
  };
  power: {
    delayS: number; cellS: number; flickerS: number; steadyShare: number; routeShare: number; maxCells: number; localCells: number; shakeS: number;
    indicator: { size: number; color: string; dead: number; at: Record<string, number[]> };
    shake: Record<string, { ampM: number; hz: number }>;
  };
}
const VIEW = (FLOORS as unknown as { view: ViewCfg }).view;
/** the generator's corridor room id (one room: every corridor cell of the floor) */
const CORRIDOR_ROOM = 'corridor';

// ───────────────────────────── piece library ─────────────────────────────

interface Part { geo: THREE.BufferGeometry; slot: string; child: string | null }
interface Piece {
  name: string;
  parts: Part[];
  /** animated child origin relative to the piece root */
  childLocal: Map<string, THREE.Matrix4>;
  anchors: Map<string, THREE.Matrix4>;
  ao: THREE.Texture | null;
  fallback: boolean;
  box: THREE.Box3;
}

/** Child nodes the view moves: elevator leaves and needle, and the door of every hide prop (PROP_<kind>_door ajar while
 *  occupied: wardrobe, locker, suite wardrobe). */
const ANIMATED_CHILDREN = new Set(['KIT_elevator_leaf_L', 'KIT_elevator_leaf_R', 'KIT_elevator_needle',
  ...Object.values(PROPS.props as Record<string, { node: string; hide?: unknown }>).filter((p) => p.hide).map((p) => `${p.node}_door`)]);

/** Plain Float32 copy of an attribute (de-quantised, de-interleaved): every BatchedMesh part must share layouts. */
function floatAttr(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): THREE.BufferAttribute {
  const n = a.count, k = a.itemSize;
  const out = new Float32Array(n * k);
  for (let i = 0; i < n; i++) {
    out[i * k] = a.getX(i);
    if (k > 1) out[i * k + 1] = a.getY(i);
    if (k > 2) out[i * k + 2] = a.getZ(i);
    if (k > 3) out[i * k + 3] = a.getW(i);
  }
  return new THREE.BufferAttribute(out, k);
}

/** Non-indexed geometry with exactly position, normal, uv, uv1 as Float32 (the BatchedMesh attribute layout). */
function normaliseGeo(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const src = g.index ? g.toNonIndexed() : g;
  const geo = new THREE.BufferGeometry();
  for (const k of ['position', 'normal', 'uv', 'uv1']) {
    const a = src.getAttribute(k) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
    if (a) geo.setAttribute(k, floatAttr(a));
  }
  const n = geo.attributes.position.count;
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.attributes.uv) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  if (!geo.attributes.uv1) geo.setAttribute('uv1', (geo.attributes.uv as THREE.BufferAttribute).clone());
  if (src !== g) src.dispose();
  return geo;
}

function pieceFromNode(root: THREE.Object3D): Piece {
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const buckets = new Map<string, { slot: string; child: string | null; geos: THREE.BufferGeometry[] }>();
  const childLocal = new Map<string, THREE.Matrix4>();
  const anchors = new Map<string, THREE.Matrix4>();
  let ao: THREE.Texture | null = null;
  root.traverse((o) => {
    if (o !== root && o.name.startsWith('ANCHOR_')) anchors.set(o.name, new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    // animated child ancestor?
    let child: THREE.Object3D | null = null;
    for (let p: THREE.Object3D | null = mesh; p && p !== root; p = p.parent) if (ANIMATED_CHILDREN.has(p.name)) { child = p; break; }
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const mat = mats[0] as THREE.MeshStandardMaterial;
    if (!ao && mat.aoMap) ao = mat.aoMap;
    let m: THREE.Matrix4;
    if (child) {
      if (!childLocal.has(child.name)) childLocal.set(child.name, new THREE.Matrix4().multiplyMatrices(inv, child.matrixWorld));
      m = new THREE.Matrix4().copy(child.matrixWorld).invert().multiply(mesh.matrixWorld);
    } else m = new THREE.Matrix4().multiplyMatrices(inv, mesh.matrixWorld);
    const geo = normaliseGeo(mesh.geometry);
    geo.applyMatrix4(m);
    const key = `${child?.name ?? ''}|${mat.name}`;
    let b = buckets.get(key);
    if (!b) { b = { slot: mat.name, child: child?.name ?? null, geos: [] }; buckets.set(key, b); }
    b.geos.push(geo);
  });
  const parts: Part[] = [];
  const box = new THREE.Box3();
  for (const b of [...buckets.values()].sort((p, q) => (p.child ?? '').localeCompare(q.child ?? '') || p.slot.localeCompare(q.slot))) {
    const geo = b.geos.length === 1 ? b.geos[0] : mergeGeometries(b.geos, false);
    if (!geo) continue;
    geo.computeBoundingBox();
    if (!b.child) box.union(geo.boundingBox!);
    parts.push({ geo, slot: b.slot, child: b.child });
  }
  return { name: root.name, parts, childLocal, anchors, ao, fallback: false, box };
}

function boxGeo(min: number[], max: number[]): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(max[0] - min[0], max[1] - min[1], max[2] - min[2]).toNonIndexed();
  g.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  g.setAttribute('uv1', (g.attributes.uv as THREE.BufferAttribute).clone());
  return g;
}
function fallbackPiece(name: string, parts: Array<{ slot: string; boxes: number[][]; child?: string }>, anchors: Array<[string, THREE.Matrix4]> = []): Piece {
  const out: Part[] = [];
  const box = new THREE.Box3();
  for (const p of parts) {
    const geos = p.boxes.map((b) => boxGeo(b.slice(0, 3), b.slice(3, 6)));
    const geo = geos.length === 1 ? geos[0] : mergeGeometries(geos, false)!;
    geo.computeBoundingBox();
    box.union(geo.boundingBox!);
    out.push({ geo, slot: p.slot, child: p.child ?? null });
  }
  return { name, parts: out, childLocal: new Map(), anchors: new Map(anchors), ao: null, fallback: true, box };
}

/** Box stand-ins in the kit/prop node frames (see blender/kit.py and blender/props.py headers). */
function kitFallback(name: string): Piece {
  const hx = CELL / 2;
  const wall = (kind: 'wall' | 'window' | 'doorway' | 'double' | 'exit' | 'arch' | 'elevator' | 'damaged'): number[][] => {
    // half-wall boxes of a north edge of cell (0, 0) shifted so the edge midpoint is the origin (x in [-hx, hx], z in [0, T])
    const ek = kind === 'double' ? 'doorway' : kind === 'damaged' ? 'wall' : kind;
    const door = kind === 'double' ? ({ kind: 'double' } as DoorDef) : null;
    return halfWallBoxes(0, 0, 0, ek, door).map((b: SolidBox) => [b.cx - b.hx - hx, b.cy - b.hy, b.cz - b.hz, b.cx + b.hx - hx, b.cy + b.hy, b.cz + b.hz]);
  };
  const hingeAnchors = (w: number, tag: string): Array<[string, THREE.Matrix4]> => [
    [`ANCHOR_hinge_L_${tag}`, new THREE.Matrix4().makeTranslation(-w / 2 + 0.02, 0, 0)],
    [`ANCHOR_hinge_R_${tag}`, new THREE.Matrix4().makeRotationY(Math.PI).setPosition(w / 2 - 0.02, 0, 0)],
  ];
  switch (name) {
    case 'KIT_floor': return fallbackPiece(name, [{ slot: 'M_floor', boxes: [[-hx, 0, -hx, hx, 0.001, hx]] }]);
    case 'KIT_ceiling': return fallbackPiece(name, [{ slot: 'M_ceiling', boxes: [[-hx, WALL_H, -hx, hx, WALL_H + 0.02, hx]] }]);
    case 'KIT_wall': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('wall') }]);
    case 'KIT_wall_damaged': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('damaged') }]);
    case 'KIT_wall_window': {
      const a = -WINDOW_W / 2, b = WINDOW_W / 2, y0 = WINDOW_SILL, y1 = WINDOW_SILL + WINDOW_H;
      return fallbackPiece(name, [
        { slot: 'M_wall', boxes: [[-hx, 0, 0, a, WALL_H, WALL_T], [b, 0, 0, hx, WALL_H, WALL_T], [a, 0, 0, b, y0, WALL_T], [a, y1, 0, b, WALL_H, WALL_T]] },
        { slot: 'M_glass', boxes: [[a, y0, WALL_T / 2 - 0.005, b, y1, WALL_T / 2 + 0.005]] },
      ]);
    }
    case 'KIT_wall_doorway': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('doorway') }], hingeAnchors(DOOR_W, 'doorway'));
    case 'KIT_wall_double': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('double') }], hingeAnchors(DOUBLE_W, 'double'));
    case 'KIT_wall_exit': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('exit') }], hingeAnchors(DOOR_W, 'exit'));
    case 'KIT_wall_stairs': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('doorway') }], hingeAnchors(DOOR_W, 'stairs'));
    case 'KIT_pool_basin': return fallbackPiece(name, [
      { slot: 'M_pool_tile', boxes: [[-hx, -POOL_DEPTH - 0.02, -hx, hx, -POOL_DEPTH, hx]] },
      { slot: 'M_pool_water', boxes: [[-hx, POOL_WATER_Y - 0.001, -hx, hx, POOL_WATER_Y, hx]] },
    ]);
    case 'KIT_pool_side': return fallbackPiece(name, [
      { slot: 'M_pool_tile', boxes: [[-hx, -POOL_DEPTH, 0, hx, 0, 0.04]] },
      { slot: 'M_marble_top', boxes: [[-hx, -0.05, -0.15, hx, 0.02, 0.15]] },
    ]);
    case 'KIT_wall_arch': return fallbackPiece(name, [{ slot: 'M_wall', boxes: wall('arch') }]);
    case 'KIT_wall_elevator': {
      const p = fallbackPiece(name, [
        { slot: 'M_wall', boxes: wall('wall') },
        { slot: 'M_metal_chrome', child: 'KIT_elevator_leaf_L', boxes: [[-ELEVATOR_W / 4, 0, 0, ELEVATOR_W / 4, DOOR_H, 0.03]] },
        { slot: 'M_metal_chrome', child: 'KIT_elevator_leaf_R', boxes: [[-ELEVATOR_W / 4, 0, 0, ELEVATOR_W / 4, DOOR_H, 0.03]] },
      ]);
      p.childLocal.set('KIT_elevator_leaf_L', new THREE.Matrix4().makeTranslation(-ELEVATOR_W / 4, 0, WALL_T + 0.01));
      p.childLocal.set('KIT_elevator_leaf_R', new THREE.Matrix4().makeTranslation(ELEVATOR_W / 4, 0, WALL_T + 0.01));
      return p;
    }
    case 'KIT_pillar': return fallbackPiece(name, [{ slot: 'M_wall', boxes: [[-PILLAR / 2, 0, -PILLAR / 2, PILLAR / 2, WALL_H, PILLAR / 2]] }]);
    case 'KIT_door_leaf': case 'KIT_door_exit_leaf': case 'KIT_door_fire_leaf': {
      const w = DOOR_W - 0.04;
      return fallbackPiece(name, [{ slot: name === 'KIT_door_leaf' ? 'M_wood_dark' : 'M_metal_painted', boxes: [[0, 0.01, -0.0225, w, 0.01 + DOOR_H - 0.02, 0.0225]] }]);
    }
    case 'KIT_door_double_leaf': {
      const w = (DOUBLE_W - 0.04) / 2 - 0.005;
      return fallbackPiece(name, [{ slot: 'M_wood_dark', boxes: [[0, 0.01, -0.0225, w, 0.01 + DOOR_H - 0.02, 0.0225]] }]);
    }
    default: return fallbackPiece(name, [{ slot: 'M_wall', boxes: [[-0.2, 0, 0, 0.2, 0.4, 0.4]] }]);
  }
}

function propFallback(kind: string): Piece {
  const cfg = propConfig(kind);
  const lb = propLocalBounds(kind);
  return fallbackPiece(cfg.node, [{ slot: `M_${cfg.mats[0]}`, boxes: [lb] }]);
}
function itemFallback(size: number[], mats: string[], node: string): Piece {
  return fallbackPiece(node, [{ slot: `M_${mats[0]}`, boxes: [[-size[0] / 2, 0, -size[2] / 2, size[0] / 2, size[1], size[2] / 2]] }]);
}

// ───────────────────────────── batching ─────────────────────────────

interface Inst { part: string; m: THREE.Matrix4; visible: boolean }
/** Draw group: a BatchedMesh (many part geometries, one material) or an InstancedMesh (one geometry). */
interface Group {
  key: string;
  batched: boolean;
  mat: THREE.Material;
  layer: number;
  cast: boolean;
  dynamic: boolean;
  parts: Map<string, THREE.BufferGeometry>;
  insts: Inst[];
  emit?: number[];
  bm?: THREE.BatchedMesh;
  im?: THREE.InstancedMesh;
  /** BatchedMesh instance id of each inst */
  ids?: number[];
  /** static batches: world bounding sphere of each inst (x, y, z, r) and whether it passed the last cull (1) */
  sph?: Float32Array;
  inView?: Uint8Array;
  /** static batches: grid cells of each inst (cellList[cellStart[k] .. cellStart[k+1]]); none = frustum test only */
  cellStart?: Int32Array;
  cellList?: Int32Array;
  /** batches of moving parts: each inst's bounding sphere in its own frame (world one = it.m applied at each cull) */
  lsph?: Float32Array;
}
interface Ref { g: Group; i: number }
interface ElevatorRt { refs: Map<string, Ref[]>; world: THREE.Matrix4; pc: Piece; t: number; slide: Map<string, number> }

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _sphere = new THREE.Sphere();
const _frustum = new THREE.Frustum();
const _pv = new THREE.Matrix4();
const _cp = new THREE.Vector3();
const _fw = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
/** Level parts that go below y = 0 on purpose (the pool basin: nothing walks in it). */
const BELOW_FLOOR = /^kit:KIT_pool_(basin|side):/;

/** A private copy of a shared render/materials material that compiles to the SAME program: clone() keeps the maps
 *  but MeshStandardMaterial.copy() resets `defines` to { STANDARD } (dropping the shader patch's ES_MACRO / ES_ORM_AO)
 *  and does not carry onBeforeCompile / customProgramCacheKey. Call after the source's maps are bound. */
function ownedClone(src: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
  const c = src.clone();
  c.defines = { ...(src.defines ?? {}) };
  c.onBeforeCompile = src.onBeforeCompile;
  c.customProgramCacheKey = src.customProgramCacheKey;
  return c;
}

function poseMatrix(pos: Vec3, yaw: number, out = new THREE.Matrix4()): THREE.Matrix4 {
  return out.makeRotationY(yaw).setPosition(pos.x, pos.y, pos.z);
}

/** A floor's ambient fill: its own (floors.<id>.ambient), else the floor it extends's, else view.ambient. */
function ambientOf(floor: string): AmbientDef {
  const defs = FLOORS.floors as Record<string, { ambient?: AmbientDef; extends?: string } | undefined>;
  let f: string | undefined = floor;
  for (let guard = 0; f !== undefined && guard < 8; guard++) {
    const d: { ambient?: AmbientDef; extends?: string } | undefined = defs[f];
    if (d?.ambient) return d.ambient;
    f = d?.extends;
  }
  return VIEW.ambient;
}

/** Instance visibility of a batched placement: shown by the game (it.visible) and not culled (static batches).
 *  BatchedMesh rebuilds and uploads its draw list only when an instance's visibility changes. */
function applyVis(g: Group, k: number): void {
  const v = g.insts[k].visible && (!g.inView || g.inView[k] === 1);
  const id = g.ids![k];
  if (g.bm!.getVisibleAt(id) !== v) g.bm!.setVisibleAt(id, v);
}

// ───────────────────────────── signs atlas ─────────────────────────────

const FONTS: Record<string, string> = {
  serif: "Georgia, 'Times New Roman', 'DejaVu Serif', serif",
  sans: "'Arial Narrow', Arial, Helvetica, 'DejaVu Sans', sans-serif",
  mono: "'Courier New', Courier, 'DejaVu Sans Mono', monospace",
};

export interface AtlasRect { x: number; y: number; w: number; h: number }

function signText(s: SignDef, params: Record<string, string | number>): string {
  if (s.textKey.startsWith('raw:')) return s.textKey.slice(4);
  return t(s.textKey, params);
}

/** Where the lettering of one drawn sign landed (atlas px): the measured ink box of every line (accents and
 *  diacritics included) against the panel's inner text box. fits = the ink stays inside it. */
export interface SignFit { inkTop: number; inkBottom: number; inkLeft: number; inkRight: number; boxTop: number; boxBottom: number; boxLeft: number; boxRight: number; size: number; fits: boolean }

/** Draw one sign into its atlas rect (exported for the sign probe in the browser). */
export function drawSign(ctx: CanvasRenderingContext2D, r: AtlasRect, s: { style: string; text: string; seed: number }): SignFit {
  const st = FLOORS.signStyles[s.style] ?? FLOORS.signStyles.plaque;
  const rng = new Rng(s.seed);
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  ctx.fillStyle = st.bg;
  ctx.fillRect(r.x, r.y, r.w, r.h);
  // ageing: blotches, speckle, fade
  for (let i = 0; i < 6 + Math.floor(st.age * 14); i++) {
    const cx = r.x + rng.next() * r.w, cy = r.y + rng.next() * r.h, rad = (0.1 + rng.next() * 0.5) * Math.min(r.w, r.h);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
    const a = 0.08 + st.age * 0.22 * rng.next();
    g.addColorStop(0, `rgba(60,45,25,${a.toFixed(3)})`);
    g.addColorStop(1, 'rgba(60,45,25,0)');
    ctx.fillStyle = g;
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  const bw = Math.max(2, Math.round(Math.min(r.w, r.h) * (st.borderFrac ?? 0.06)));
  ctx.strokeStyle = st.border;
  ctx.lineWidth = bw;
  ctx.strokeRect(r.x + bw / 2, r.y + bw / 2, r.w - bw, r.h - bw);
  // exit signs: a leading or trailing arrow is drawn large in its own square at that end (the walker reads the
  // direction first), the words beside it
  let text = s.text;
  let arrow = '', arrowLeft = true;
  if (st.arrows) {
    const m0 = /^([\u2190-\u2193])\s+/.exec(text), m1 = /\s+([\u2190-\u2193])$/.exec(text);
    if (m0) { arrow = m0[1]; text = text.slice(m0[0].length); } else if (m1) { arrow = m1[1]; arrowLeft = false; text = text.slice(0, text.length - m1[0].length); }
  }
  const pad = bw * (st.padFrac ?? 2.2);
  const box = { x: r.x, w: r.w };
  if (arrow) {
    const aw = (r.h - pad) * (st.arrowFrac ?? 1);
    ctx.font = `${st.weight} ${aw * 0.92}px ${FONTS[st.font]}`;
    ctx.fillStyle = st.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(arrow, arrowLeft ? r.x + pad / 2 + aw / 2 : r.x + r.w - pad / 2 - aw / 2, r.y + r.h / 2);
    box.w -= aw;
    if (arrowLeft) box.x += aw;
  }
  // text: the style's size (lines x lineGap fill the inner height), made smaller until every line's MEASURED ink
  // (glyph bounds, so capitals with accents and diacritics too) fits the inner box; the ink box is centred. (A
  // 'middle' baseline centres the em box, not the letters: a font whose Greek capitals sit high clipped their tops.)
  const lines = text.split('\n');
  const availW = box.w - pad * 2, availH = r.h - pad * 2;
  const lineGap = st.lineGap ?? 1.18;
  const track = (px: number): void => { (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${((st.tracking ?? 0) * px).toFixed(2)}px`; };
  const setFont = (px: number): void => { ctx.font = `${st.weight} ${px}px ${FONTS[st.font]}`; track(px); };
  const left = st.font === 'mono' || lines.length > 3;
  ctx.textAlign = left ? 'left' : 'center';
  ctx.textBaseline = 'alphabetic';
  const REF = 100;
  setFont(REF);
  const ms = lines.map((l) => ctx.measureText(l));
  const ink = ms.filter((_, i) => lines[i].trim().length > 0);
  const asc = Math.max(0, ...ink.map((m) => m.actualBoundingBoxAscent));
  const desc = Math.max(0, ...ink.map((m) => m.actualBoundingBoxDescent));
  // horizontal ink of a line relative to its anchor (left- or centre-aligned), at REF
  const inkL = Math.max(0, ...ink.map((m) => m.actualBoundingBoxLeft)), inkR = Math.max(1, ...ink.map((m) => m.actualBoundingBoxRight));
  const inkW = left ? inkL + inkR : 2 * Math.max(inkL, inkR);
  const inkH = (lines.length - 1) * REF * lineGap + asc + desc;
  const size = Math.min(availH / (lines.length * lineGap), REF * availH / Math.max(1, inkH), REF * availW / Math.max(1, inkW));
  const k = size / REF;
  setFont(size);
  ctx.fillStyle = st.fg;
  const total = inkH * k;
  const top = r.y + r.h / 2 - total / 2;
  const ax = left ? box.x + pad + inkL * k : box.x + box.w / 2;
  lines.forEach((l, i) => ctx.fillText(l, ax, top + asc * k + i * size * lineGap));
  const fit: SignFit = {
    inkTop: top, inkBottom: top + total, inkLeft: ax - inkL * k, inkRight: ax + inkR * k,
    boxTop: r.y + pad, boxBottom: r.y + r.h - pad, boxLeft: box.x + pad, boxRight: box.x + box.w - pad, size, fits: false,
  };
  const eps = 0.5;
  fit.fits = fit.inkTop >= fit.boxTop - eps && fit.inkBottom <= fit.boxBottom + eps && fit.inkLeft >= fit.boxLeft - eps && fit.inkRight <= fit.boxRight + eps;
  // fade + scratches over everything
  ctx.fillStyle = `rgba(235,225,200,${(st.age * 0.28).toFixed(3)})`;
  ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.strokeStyle = `rgba(30,25,20,${(0.15 + st.age * 0.25).toFixed(3)})`;
  ctx.lineWidth = 1;
  for (let i = 0; i < Math.floor(st.age * 18); i++) {
    const x = r.x + rng.next() * r.w, y = r.y + rng.next() * r.h, l = rng.float(0.05, 0.3) * r.w;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + l * rng.float(-1, 1), y + l * rng.float(-0.2, 0.2));
    ctx.stroke();
  }
  ctx.restore();
  return fit;
}

interface SignJob { key: string; style: string; text: string; wPx: number; hPx: number; seed: number }

function packAtlas(jobs: SignJob[], size: number): Map<string, AtlasRect> | null {
  const out = new Map<string, AtlasRect>();
  const sorted = jobs.slice().sort((a, b) => b.hPx - a.hPx || b.wPx - a.wPx || (a.key < b.key ? -1 : 1));
  let x = 0, y = 0, rowH = 0;
  const gap = 4;
  for (const j of sorted) {
    if (out.has(j.key)) continue;
    if (j.wPx > size) return null;
    if (x + j.wPx > size) { x = 0; y += rowH + gap; rowH = 0; }
    if (y + j.hPx > size) return null;
    out.set(j.key, { x, y, w: j.wPx, h: j.hPx });
    x += j.wPx + gap;
    rowH = Math.max(rowH, j.hPx);
  }
  return out;
}

// ───────────────────────────── build ─────────────────────────────

/**
 * The view adds no light: the ambient fill is LevelView.ambient() (render/lights.ts LightPool.setAmbient), which
 * follows the camera's room after every update(). ctx.ambient is accepted for old callers and ignored.
 */
export async function buildLevelView(layout: LevelLayout, ctx: { renderer: THREE.WebGLRenderer; quality: QualityPreset; onProgress?(f: number): void; ambient?: boolean }): Promise<LevelView> {
  const q = ctx.quality;
  const progress = (f: number): void => ctx.onProgress?.(Math.max(0, Math.min(1, f)));
  initAssets(ctx.renderer);
  if (MATS && !materialsInited) { MATS.initMaterials(ctx.renderer, sharedKTX2() ?? undefined); materialsInited = true; }
  progress(0.02);

  // GLBs (missing = boxes)
  const glbs: Record<string, GLTF | null> = {};
  let done = 0;
  await Promise.all(['kit', 'props', 'items'].map(async (k) => {
    try { glbs[k] = await loadGLB(assetUrl(`assets/models/${k}.glb`)); } catch (e) { glbs[k] = null; console.warn(`[level] ${k}.glb missing, using box stand-ins`, e); }
    progress(0.02 + 0.3 * (++done / 3));
  }));
  const fallbackNodes: string[] = [];
  const pieceCache = new Map<string, Piece>();
  const piece = (glb: 'kit' | 'props' | 'items', name: string, make: () => Piece): Piece => {
    const key = `${glb}:${name}`;
    let p = pieceCache.get(key);
    if (p) return p;
    const node = glbs[glb]?.scene.getObjectByName(name);
    if (node) p = pieceFromNode(node);
    else { p = make(); fallbackNodes.push(name); }
    pieceCache.set(key, p);
    return p;
  };
  const kitPiece = (name: string): Piece => piece('kit', name, () => kitFallback(name));
  const propPiece = (kind: string): Piece => piece('props', propConfig(kind).node, () => propFallback(kind));

  // ── materials ──
  const slotId = (slot: string, cellMats?: { wall: string; floor: string; ceil: string }, pillar = false): string => {
    if (slot === 'M_wall') return pillar ? FLOORS.kitSlots.M_pillar ?? 'paint_service' : cellMats?.wall ?? 'plaster_damp';
    if (slot === 'M_floor') return cellMats?.floor ?? 'concrete';
    if (slot === 'M_ceiling') return cellMats?.ceil ?? 'plaster_ceiling';
    return FLOORS.kitSlots[slot] ?? slot.replace(/^M_/, '');
  };
  const matCache = new Map<string, THREE.Material>();
  const ownedMats = new Set<THREE.Material>();
  const usedIds = new Set<string>();
  const stdMat = (id: string, ao: THREE.Texture | null): THREE.Material => {
    usedIds.add(id);
    const key = `std|${id}|${ao?.uuid ?? '-'}`;
    let m = matCache.get(key);
    if (m) return m;
    // render/materials when it knows the id; else the floors.json fallback colour (ids still being added in parallel)
    if (MATS && MATS.materialDef(id)) m = ao ? MATS.getMaterialWithAO(id, q, ao, q.aoStrength) : MATS.getMaterial(id, q);
    else {
      const sm = new THREE.MeshStandardMaterial({ color: FLOORS.fallbackColors[id] ?? FLOORS.fallbackColors.default, roughness: 0.85, metalness: 0 });
      if (ao) { sm.aoMap = ao; sm.aoMap.channel = 1; sm.aoMapIntensity = q.aoStrength; }
      ownedMats.add(sm);
      m = sm;
    }
    if (id === FLOORS.kitSlots.M_glass) {
      // moonlit glass: an owned copy, so the shared render/materials material is never changed
      const sm = ownedClone(m as THREE.MeshStandardMaterial);
      sm.emissive = new THREE.Color(VIEW.moonGlass.color);
      sm.emissiveIntensity = VIEW.moonGlass.intensity;
      ownedMats.add(sm);
      m = sm;
    }
    matCache.set(key, m);
    return m;
  };
  // fixture emissive: per-instance emission factor in attribute aEmit
  const emitMats = new Map<string, THREE.MeshStandardMaterial>();
  const emitMat = (fixtureKind: string, color: number): THREE.MeshStandardMaterial => {
    let m = emitMats.get(fixtureKind);
    if (m) return m;
    m = new THREE.MeshStandardMaterial({ color: new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.6).multiplyScalar(0.7), roughness: 0.45, emissive: new THREE.Color(color), emissiveIntensity: VIEW.emissiveGain });
    m.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aEmit;\nvarying float vEmit;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvEmit = aEmit;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vEmit;').replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= vEmit;');
    };
    m.customProgramCacheKey = () => 'es-fixture-emit';
    emitMats.set(fixtureKind, m);
    ownedMats.add(m);
    return m;
  };

  // material ids to preload (no shader/texture changes mid-round)
  const needIds = new Set<string>();
  for (const c of layout.cells) if (c.zone !== 'void') { needIds.add(c.wallMat); needIds.add(c.floorMat); needIds.add(c.ceilMat); }
  for (const [slot, id] of Object.entries(FLOORS.kitSlots)) if (!slot.startsWith('_')) needIds.add(id);
  for (const p of layout.props) for (const m of propConfig(p.kind).mats) needIds.add(m);
  // items (the fuse glow is an owned clone: its source's maps must be bound before it is cloned) and the chain
  const ITEM_CFG = PROPS.items as Record<string, { mats: string[] }>;
  for (const it of layout.items) for (const m of ITEM_CFG[it.kind]?.mats ?? []) needIds.add(m);
  if (layout.doors.some((d) => d.id === 'door:entrance')) { needIds.add(VIEW.chain.material); needIds.add(VIEW.chain.padlockMaterial); }
  const OUT = (FLOORS as unknown as { view: { outside: { steps: { material: string }; terrace: { material: string }; parapet: { material: string } } } }).view.outside;
  if (layout.rooms.some((r) => r.id === 'exit_porch')) for (const id of [OUT.steps.material, OUT.terrace.material, OUT.parapet.material]) needIds.add(id);
  if (MATS) await MATS.preloadMaterials([...needIds].filter((id) => id && MATS.materialDef(id)), q, (f) => progress(0.35 + 0.45 * f));
  progress(0.82);

  // ── draw groups ──
  const groups = new Map<string, Group>();
  /**
   * Add one placement of a part. Default: the BatchedMesh of (material, casts shadow, layer). instanced = an
   * InstancedMesh of this part alone (per-instance emissive attribute, CAM_ONLY anomalies).
   */
  const add = (part: string, geo: THREE.BufferGeometry, mat: THREE.Material, m: THREE.Matrix4, o: { layer?: number; cast?: boolean; dynamic?: boolean; emit?: number; instanced?: boolean; visible?: boolean } = {}): Ref => {
    const layer = o.layer ?? 0, cast = o.cast ?? true;
    const instanced = !!o.instanced || o.emit !== undefined;
    const key = instanced ? `i|${part}|${mat.uuid}|${layer}` : `b|${mat.uuid}|${cast ? 1 : 0}|${layer}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, batched: !instanced, mat, layer, cast, dynamic: false, parts: new Map(), insts: [] };
      groups.set(key, g);
    }
    if (o.dynamic) g.dynamic = true;
    if (!g.parts.has(part)) g.parts.set(part, geo);
    g.insts.push({ part, m: m.clone(), visible: o.visible ?? true });
    if (o.emit !== undefined) (g.emit ??= []).push(o.emit);
    return { g, i: g.insts.length - 1 };
  };
  /** Move one placement (before or after the meshes exist). */
  const setRef = (r: Ref, m: THREE.Matrix4): void => {
    const it = r.g.insts[r.i];
    it.m.copy(m);
    if (r.g.bm) r.g.bm.setMatrixAt(r.g.ids![r.i], m);
    else if (r.g.im && it.visible) { r.g.im.setMatrixAt(r.i, m); r.g.im.instanceMatrix.needsUpdate = true; }
  };
  const showRef = (r: Ref, v: boolean): void => {
    const it = r.g.insts[r.i];
    if (it.visible === v) return;
    it.visible = v;
    if (r.g.bm) applyVis(r.g, r.i);
    else if (r.g.im) { r.g.im.setMatrixAt(r.i, v ? it.m : ZERO); r.g.im.instanceMatrix.needsUpdate = true; }
  };
  /** Place every part of a piece; animated children get their own refs. */
  const placePiece = (glb: string, pc: Piece, world: THREE.Matrix4, matOf: (slot: string) => THREE.Material, o: { cast?: boolean; dynamic?: boolean; layer?: number; skipSlot?: string } = {}): Map<string, Ref[]> => {
    const refs = new Map<string, Ref[]>();
    for (let k = 0; k < pc.parts.length; k++) {
      const part = pc.parts[k];
      if (o.skipSlot && part.slot === o.skipSlot) continue;
      const mat = matOf(part.slot);
      const m = part.child ? new THREE.Matrix4().multiplyMatrices(world, pc.childLocal.get(part.child) ?? new THREE.Matrix4()) : world;
      const r = add(`${glb}:${pc.name}:${k}`, part.geo, mat, m, { ...o, dynamic: o.dynamic || !!part.child });
      const list = refs.get(part.child ?? '') ?? [];
      list.push(r);
      refs.set(part.child ?? '', list);
    }
    return refs;
  };

  // ── pool water: ONE implementation, render/water.ts (surfaces over the basin rectangles, below). Without that
  //    module the kit piece's own water plane is drawn with materials.json pool_water like any other slot ──
  const zones = resolveFloor(layout.floor).def.zones;
  const zonePiece = (zone: string | undefined, key: string): string | undefined => (zone ? (zones[zone]?.pieces as Record<string, string> | undefined)?.[key] : undefined);
  const cellAtXZ = (cx: number, cz: number) => (cx >= 0 && cz >= 0 && cx < layout.w && cz < layout.h ? layout.cells[cz * layout.w + cx] : null);

  // ── the outside behind the emergency exit (built before the kit: the exit porch's back edge stays open) ──
  const outsideOwned = new Set<THREE.Material | THREE.Texture>();
  const outside = buildOutside(layout, (id) => stdMat(id, null), outsideOwned);
  const openEdge = outside?.openEdge ?? null;

  // ── kit: floors (pool basins), ceilings, half-walls (pool edges), pillars ──
  const elevatorRefs = new Map<EntityId, ElevatorRt>();
  const doorByEdge = new Map(layout.doors.map((d) => [edgeKey(d.cx, d.cz, d.side), d]));
  const pieceWorld = new Map<string, { world: THREE.Matrix4; pc: Piece }>(); // edgeKey|cx,cz → placed wall piece
  for (const c of layout.cells) {
    if (c.zone === 'void') continue;
    const mats = { wall: c.wallMat, floor: c.floorMat, ceil: c.ceilMat };
    const centre = new THREE.Matrix4().makeTranslation((c.cx + 0.5) * CELL, 0, (c.cz + 0.5) * CELL);
    const basin = isBasinZone(c.zone);
    const fl = kitPiece(basin ? 'KIT_pool_basin' : 'KIT_floor');
    placePiece('kit', fl, centre, (s) => stdMat(slotId(s, mats), fl.ao), { cast: false, skipSlot: basin && WATER ? 'M_pool_water' : undefined });
    const ce = kitPiece('KIT_ceiling');
    placePiece('kit', ce, centre, (s) => stdMat(slotId(s, mats), ce.ao), { cast: false });
    for (let s = 0; s < 4; s++) {
      const k = c.edges[s];
      const f = [[0, -1], [1, 0], [0, 1], [-1, 0]][s];
      const nbCell = cellAtXZ(c.cx + f[0], c.cz + f[1]);
      if (k === 'open') {
        if (basin && !(nbCell && isBasinZone(nbCell.zone))) {
          // the basin's side wall going down from the deck, owned by the basin cell (+Z into the pool)
          const ps = kitPiece('KIT_pool_side');
          const pw = poseMatrix({ x: (c.cx + 0.5) * CELL + f[0] * CELL / 2, y: 0, z: (c.cz + 0.5) * CELL + f[1] * CELL / 2 }, sideYaw(s as 0 | 1 | 2 | 3));
          placePiece('kit', ps, pw, (sl) => stdMat(slotId(sl, mats), ps.ao), { cast: false });
        }
        continue;
      }
      // the exit porch opens onto the outside (view only: the collision keeps this wall)
      if (openEdge && c.cx === openEdge.cx && c.cz === openEdge.cz && s === openEdge.side) continue;
      const door = doorByEdge.get(edgeKey(c.cx, c.cz, s as 0 | 1 | 2 | 3));
      let name = k === 'wall' ? 'KIT_wall' : k === 'window' ? 'KIT_wall_window' : k === 'damaged' ? 'KIT_wall_damaged'
        : k === 'elevator' ? 'KIT_wall_elevator' : k === 'arch' ? 'KIT_wall_arch' : k === 'exit' ? 'KIT_wall_exit'
          : door && door.kind === 'double' ? 'KIT_wall_double' : 'KIT_wall_doorway';
      // an opening that touches a zone with its own piece (the stairwell door) uses it, from both sides
      if (k === 'doorway' || k === 'exit') name = zonePiece(c.zone, k) ?? zonePiece(nbCell?.zone, k) ?? name;
      const pc = kitPiece(name);
      const mx = (c.cx + 0.5) * CELL + f[0] * CELL / 2, mz = (c.cz + 0.5) * CELL + f[1] * CELL / 2;
      const world = poseMatrix({ x: mx, y: 0, z: mz }, sideYaw(s as 0 | 1 | 2 | 3));
      const refs = placePiece('kit', pc, world, (sl) => stdMat(slotId(sl, mats), pc.ao), { dynamic: false });
      pieceWorld.set(`${edgeKey(c.cx, c.cz, s as 0 | 1 | 2 | 3)}|${c.cx},${c.cz}`, { world, pc });
      if (k === 'elevator' && door) {
        // each leaf slides its own width (measured on the piece) into the wall pocket
        const slide = new Map<string, number>();
        for (const part of pc.parts) {
          if (!part.child?.startsWith('KIT_elevator_leaf')) continue;
          part.geo.computeBoundingBox();
          const bb = part.geo.boundingBox!;
          slide.set(part.child, Math.max(slide.get(part.child) ?? 0, bb.max.x - bb.min.x));
        }
        elevatorRefs.set(door.id, { refs, world, pc, t: -1, slide });
      }
    }
  }
  for (const [vx, vz] of pillarVertices(layout)) {
    const pc = kitPiece('KIT_pillar');
    placePiece('kit', pc, new THREE.Matrix4().makeTranslation(vx * CELL, 0, vz * CELL), (sl) => stdMat(slotId(sl, undefined, true), pc.ao));
  }
  progress(0.86);

  // ── doors ──
  /** dir: which way the leaves swing (+1: the hinge anchor's own way, -1: the other), chosen at each opening */
  interface DoorRt { def: DoorDef; leaves: Array<{ refs: Ref[]; base: THREE.Matrix4; sign: number; box: THREE.Box3 }>; angle: number; target: number; locked: boolean; proxy: THREE.Object3D; glazed: boolean; dir: number }
  const doors = new Map<EntityId, DoorRt>();
  const plaqueJobs: Array<{ door: DoorDef; base: THREE.Matrix4; leafW: number; leafT: number }> = [];
  for (const d of layout.doors) {
    if (d.kind === 'elevator') continue;
    const cell = layout.cells[d.cz * layout.w + d.cx];
    const placed = pieceWorld.get(`${edgeKey(d.cx, d.cz, d.side)}|${d.cx},${d.cz}`);
    if (!placed || !['doorway', 'exit'].includes(cell.edges[d.side])) continue;
    const tag = placed.pc.name === 'KIT_wall_double' ? 'double' : placed.pc.name === 'KIT_wall_exit' ? 'exit' : 'doorway';
    const [ldx, ldz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][d.side];
    const leafName = zonePiece(cell.zone, 'leaf') ?? zonePiece(cellAtXZ(d.cx + ldx, d.cz + ldz)?.zone, 'leaf')
      ?? (d.kind === 'double' ? 'KIT_door_double_leaf' : d.kind === 'exit' ? 'KIT_door_exit_leaf' : 'KIT_door_leaf');
    const leafPc = kitPiece(leafName);
    const findAnchor = (side: 'L' | 'R'): THREE.Matrix4 | null => {
      for (const [n, m] of placed.pc.anchors) if (n.startsWith(`ANCHOR_hinge_${side}`)) return m;
      return null;
    };
    const sides: Array<'L' | 'R'> = d.kind === 'double' ? ['L', 'R'] : [d.hinge === 'right' ? 'R' : 'L'];
    // a leaf with glass (a fire door's vision panel) does not hide what is behind it: the cell flood passes it shut
    const glazed = leafPc.parts.some((p) => p.slot === 'M_glass');
    const rt: DoorRt = { def: d, leaves: [], angle: d.openAtStart ? 1 : 0, target: d.openAtStart ? 1 : 0, locked: d.lockedAtStart, proxy: new THREE.Object3D(), glazed, dir: 1 };
    for (const sd of sides) {
      const w = tag === 'double' ? DOUBLE_W : DOOR_W;
      const anchor = findAnchor(sd) ?? (sd === 'L' ? new THREE.Matrix4().makeTranslation(-w / 2 + 0.02, 0, 0) : new THREE.Matrix4().makeRotationY(Math.PI).setPosition(w / 2 - 0.02, 0, 0));
      const base = new THREE.Matrix4().multiplyMatrices(placed.world, anchor);
      const sign = sd === 'L' ? -1 : 1;
      const refs = [...placePiece('kit', leafPc, base, (sl) => stdMat(slotId(sl), leafPc.ao), { dynamic: true }).values()].flat();
      rt.leaves.push({ refs, base, sign, box: leafPc.box.clone() });
      if (d.label && leafName === 'KIT_door_leaf') {
        plaqueJobs.push({ door: d, base, leafW: leafPc.box.max.x - leafPc.box.min.x, leafT: leafPc.box.max.z - leafPc.box.min.z });
      }
    }
    rt.proxy.name = d.id;
    rt.proxy.position.set(d.pos.x, 1.0, d.pos.z);
    doors.set(d.id, rt);
  }
  const leafAngleAt = (rt: DoorRt, sign: number, angle: number, dir: number): number => dir * sign * angle * Math.PI / 2 * (rt.def.kind === 'double' ? VIEW.doubleDoorAngle : 1);
  const leafAngle = (rt: DoorRt, sign: number): number => leafAngleAt(rt, sign, rt.angle, rt.dir);
  const setLeafMatrices = (rt: DoorRt): void => {
    for (const lf of rt.leaves) {
      _m.multiplyMatrices(lf.base, _m2.makeRotationY(leafAngle(rt, lf.sign)));
      for (const r of lf.refs) setRef(r, _m);
    }
  };
  /** which side of the door (the sign along its normal, + = into the owner cell) a point is on */
  const doorSide = (d: DoorDef, x: number, z: number): number => (x - d.pos.x) * Math.sin(d.yaw) + (z - d.pos.z) * Math.cos(d.yaw);
  /** the side the first leaf rests on when fully open with this dir */
  const restSide = (rt: DoorRt, dir: number): number => {
    const lf = rt.leaves[0];
    if (!lf) return 0;
    _m.multiplyMatrices(lf.base, _m2.makeRotationY(leafAngleAt(rt, lf.sign, 1, dir)));
    lf.box.getCenter(_v).applyMatrix4(_m);
    return Math.sign(doorSide(rt.def, _v.x, _v.z));
  };
  /** the dir whose open leaves rest on the side `want` (sign) */
  const dirFor = (rt: DoorRt, want: number): number => (restSide(rt, 1) === want ? 1 : -1);
  /** the open leaves as solid boxes (padded on both faces), where they rest with the current dir */
  const leafBoxes = (rt: DoorRt): SolidBox[] => rt.leaves.map((lf) => {
    _m.multiplyMatrices(lf.base, _m2.makeRotationY(leafAngleAt(rt, lf.sign, 1, rt.dir)));
    lf.box.getCenter(_v).applyMatrix4(_m);
    const e = _m.elements;
    return {
      cx: _v.x, cy: _v.y, cz: _v.z,
      hx: (lf.box.max.x - lf.box.min.x) / 2, hy: (lf.box.max.y - lf.box.min.y) / 2, hz: (lf.box.max.z - lf.box.min.z) / 2 + VIEW.doorLeafPadM,
      yaw: Math.atan2(-e[2], e[0]), tag: 'door', ref: rt.def.id,
    };
  });
  // the emergency exit opens outward (away from the building: the side opposite its owner cell, the corridor)
  for (const rt of doors.values()) if (rt.def.id === layout.exit.doorId) rt.dir = dirFor(rt, -1);
  for (const rt of doors.values()) setLeafMatrices(rt);

  // ── chained main entrance (dressing on the inside face of the closed double door) ──
  {
    const ent = layout.doors.find((d) => d.id === 'door:entrance');
    if (ent) {
      const C = VIEW.chain;
      const links: THREE.BufferGeometry[] = [];
      const yAt = (x: number): number => C.yM - C.sagM * (1 - (2 * x / C.spanM) ** 2);
      for (let k = 0; k < C.links; k++) {
        const x = -C.spanM / 2 + (k + 0.5) * C.spanM / C.links;
        const slope = (yAt(x + 0.01) - yAt(x - 0.01)) / 0.02;
        const g = new THREE.TorusGeometry(C.linkR, C.wireR, 5, 10).toNonIndexed();
        g.scale(1.55, 1, 1);
        if (k % 2) g.rotateX(Math.PI / 2);
        g.rotateZ(Math.atan(slope));
        g.translate(x, yAt(x), C.offsetM);
        links.push(normaliseGeo(g));
        g.dispose();
      }
      const chainGeo = mergeGeometries(links, false)!;
      for (const g of links) g.dispose();
      const [pw, ph, pd] = C.padlock;
      const lockGeo = boxGeo([-pw / 2, C.yM - C.sagM - C.linkR - ph, C.offsetM - pd / 2], [pw / 2, C.yM - C.sagM - C.linkR, C.offsetM + pd / 2]);
      const world = poseMatrix(ent.pos, ent.yaw);
      add('chain:links', chainGeo, stdMat(C.material, null), world, { cast: true });
      add('chain:padlock', lockGeo, stdMat(C.padlockMaterial, null), world, { cast: true });
    }
  }

  // ── props ──
  const fixtureByProp = new Map<string, LightDef>();
  const fixtureProps = new Map<string, string>(); // prop kind → fixture key
  for (const [fk, fd] of Object.entries(FLOORS.fixtures)) if (fd.prop) fixtureProps.set(fd.prop, fk);
  {
    const lightsByKind = new Map<string, LightDef[]>();
    for (const l of layout.lights) { const a = lightsByKind.get(l.kind) ?? []; a.push(l); lightsByKind.set(l.kind, a); }
    for (const p of layout.props) {
      const fk = fixtureProps.get(p.kind);
      if (!fk) continue;
      const a = lightAnchorWorld(p);
      if (!a) continue;
      const l = (lightsByKind.get(FLOORS.fixtures[fk].light) ?? []).find((x) => Math.abs(x.pos.x - a.x) < 0.01 && Math.abs(x.pos.y - a.y) < 0.01 && Math.abs(x.pos.z - a.z) < 0.01);
      if (l) fixtureByProp.set(p.id, l);
    }
  }
  /** glow: the tube's emissive x its intensity over its kind's (a weak old tube, lightStates.oldTubeScale, glows softly) */
  interface FixRt { def: LightDef; mode: LightMode; seed: number; refs: Ref[]; always: boolean; glow: number }
  const fixRt = new Map<EntityId, FixRt>();
  for (const l of layout.lights) {
    const fd = Object.values(FLOORS.fixtures).find((f) => f.light === l.kind);
    const glow = fd && fd.intensity > 0 ? Math.min(1, Math.max(0, l.intensity / fd.intensity)) : 1;
    fixRt.set(l.id, { def: l, mode: l.working ? (l.flicker ? 'flicker' : 'on') : 'off', seed: FLICK ? FLICK.flickerSeed(l.id) : hashString(l.id), refs: [], always: !!fd?.always, glow });
  }
  const propRefs = new Map<EntityId, Map<string, Ref[]>>();
  for (const p of layout.props) {
    const pc = propPiece(p.kind);
    const world = poseMatrix(p.pos, p.yaw);
    const light = fixtureByProp.get(p.id);
    const fk = fixtureProps.get(p.kind);
    const emissiveSlot = fk ? `M_${FLOORS.fixtures[fk].emissiveMat}` : null;
    const flat = propConfig(p.kind).size[1] < 0.05;
    const dynamic = p.kind === 'bell';
    const refs = new Map<string, Ref[]>();
    for (let k = 0; k < pc.parts.length; k++) {
      const part = pc.parts[k];
      const isEmit = !!light && part.slot === emissiveSlot;
      const mat = isEmit ? emitMat(fk!, light!.color) : stdMat(slotId(part.slot), pc.ao);
      const m = part.child ? new THREE.Matrix4().multiplyMatrices(world, pc.childLocal.get(part.child) ?? new THREE.Matrix4()) : world;
      const r = add(`props:${pc.name}:${k}`, part.geo, mat, m, { cast: !flat && propConfig(p.kind).placement !== 'ceiling', dynamic: dynamic || !!part.child, emit: isEmit ? 1 : undefined });
      if (isEmit) fixRt.get(light!.id)!.refs.push(r);
      const list = refs.get(part.child ?? '') ?? [];
      list.push(r);
      refs.set(part.child ?? '', list);
    }
    propRefs.set(p.id, refs);
  }
  // emergency lights (no prop): small boxes flat on the wall, emissive per instance
  {
    const efd = Object.values(FLOORS.fixtures).find((f) => f.light === 'emergency');
    const size = efd?.size ?? [0.3, 0.08, 0.06];
    const geo = boxGeo([-size[0] / 2, -size[1] / 2, -size[2] / 2], [size[0] / 2, size[1] / 2, size[2] / 2]);
    for (const l of layout.lights) {
      if (l.kind !== 'emergency') continue;
      // the wall it sits on is the grid line nearest to it: along X when z is near a multiple of CELL
      const dz = Math.abs(l.pos.z / CELL - Math.round(l.pos.z / CELL)), dx = Math.abs(l.pos.x / CELL - Math.round(l.pos.x / CELL));
      const yaw = dz < dx ? 0 : Math.PI / 2;
      const r = add('emergency', geo, emitMat('emergency', l.color), poseMatrix(l.pos, yaw), { cast: false, emit: 1 });
      fixRt.get(l.id)!.refs.push(r);
    }
  }
  // ── power (floors.json view.power): the exit target's indicator lamp, its shake, and the fixtures along the walk from
  //    it to the exit, in the order they come on ──
  const PW = VIEW.power;
  const panelProp = layout.props.filter((p) => p.kind === layout.panel.kind).sort((a, b) => Math.hypot(a.pos.x - layout.panel.pos.x, a.pos.z - layout.panel.pos.z) - Math.hypot(b.pos.x - layout.panel.pos.x, b.pos.z - layout.panel.pos.z))[0] ?? null;
  let indicator: Ref | null = null;
  {
    const at = PW.indicator.at[layout.panel.kind];
    if (panelProp && at) {
      const h = PW.indicator.size / 2;
      const geo = boxGeo([-h, -h, -h * 0.6], [h, h, h * 0.6]);
      indicator = add('indicator', geo, emitMat('indicator', parseColor(PW.indicator.color)), poseMatrix(panelProp.pos, panelProp.yaw).multiply(new THREE.Matrix4().makeTranslation(at[0], at[1], at[2])), { cast: false, emit: PW.indicator.dead });
    }
  }
  /** cells from the panel to the exit door's cell (breadth-first over open edges, arches and doorways), the panel's
   *  room first; a fixture comes on at its cell's step along it */
  const powerStep = new Map<EntityId, number>();
  let powerRouteCells = 0;
  {
    const W = layout.w, H = layout.h;
    const cellOf = (x: number, z: number): number => { const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL); return cx >= 0 && cz >= 0 && cx < W && cz < H ? cz * W + cx : -1; };
    const exitDoor = layout.doors.find((d) => d.id === layout.exit.doorId);
    const from = cellOf(layout.panel.pos.x, layout.panel.pos.z), to = exitDoor ? exitDoor.cz * W + exitDoor.cx : -1;
    if (from >= 0 && to >= 0) {
      const prev = new Int32Array(W * H).fill(-2);
      prev[from] = -1;
      const q = [from];
      for (let k = 0; k < q.length && prev[to] === -2; k++) {
        const i = q[k], c = layout.cells[i];
        for (let sd = 0; sd < 4; sd++) {
          const e = c.edges[sd];
          if (e !== 'open' && e !== 'arch' && e !== 'doorway') continue;
          const nx = c.cx + SIDE_DIR[sd][0], nz = c.cz + SIDE_DIR[sd][1];
          if (nx < 0 || nz < 0 || nx >= W || nz >= H) continue;
          const j = nz * W + nx;
          if (prev[j] !== -2 || layout.cells[j].zone === 'void') continue;
          prev[j] = i;
          q.push(j);
        }
      }
      const route: number[] = [];
      if (prev[to] !== -2) for (let i = to; i >= 0 && route.length <= W * H; i = prev[i]) route.unshift(i);
      const stepOf = new Map<number, number>();
      route.slice(0, PW.maxCells).forEach((ci, k) => stepOf.set(ci, k));
      const panelRoom = layout.cells[from].room;
      if (panelRoom !== CORRIDOR_ROOM) layout.cells.forEach((c, i) => { if (c.room === panelRoom && !stepOf.has(i)) stepOf.set(i, 0); });
      else {
        // a target in the corridor (the card reader beside the exit): not the whole corridor at once, the corridor
        // around the target, localCells steps out from it
        const depth = new Map<number, number>([[from, 0]]);
        const q = [from];
        for (let k = 0; k < q.length; k++) {
          const i = q[k], c = layout.cells[i], dd = depth.get(i)!;
          if (dd >= PW.localCells) continue;
          for (let sd = 0; sd < 4; sd++) {
            const e = c.edges[sd];
            if (e !== 'open' && e !== 'arch' && e !== 'doorway') continue;
            const nx = c.cx + SIDE_DIR[sd][0], nz = c.cz + SIDE_DIR[sd][1];
            if (nx < 0 || nz < 0 || nx >= W || nz >= H) continue;
            const j = nz * W + nx;
            if (depth.has(j) || layout.cells[j].room !== CORRIDOR_ROOM) continue;
            depth.set(j, dd + 1);
            q.push(j);
          }
        }
        for (const [i, dd] of depth) if (!stepOf.has(i)) stepOf.set(i, dd);
      }
      powerRouteCells = stepOf.size;
      for (const l of layout.lights) {
        const st = stepOf.get(cellOf(l.pos.x, l.pos.z));
        if (st === undefined || fixRt.get(l.id)?.always) continue;
        // the panel's room comes on whole; along the way only routeShare of the fixtures (pools of light, dark between)
        if (st > 0 && (hashString(`${l.id}:route`) % 1000) / 1000 >= PW.routeShare) continue;
        powerStep.set(l.id, st);
      }
    }
  }
  progress(0.9);

  // ── items ──
  interface ItemRt { id: EntityId; kind: ItemKind; refs: Ref[]; yaw: number; pos: Vec3; visible: boolean; proxy: THREE.Object3D; glint: Ref | null; glintY: number; glintOut: number }
  /** a glint's instance matrix: at the item's centre, scaled by how far it comes out toward the camera (the shader) */
  const glintMatrix = (p: Vec3, y: number, out: number, m = new THREE.Matrix4()): THREE.Matrix4 => m.makeScale(out, out, out).setPosition(p.x, p.y + y, p.z);
  const items = new Map<EntityId, ItemRt>();
  // the pickup glint (floors.json view.glint): a camera-facing soft spot lit by the scene's lights like a shiny object,
  // added to the frame; nothing in the dark (the faint ambient fill is subtracted), a slow breathing per item
  const G = VIEW.glint;
  const glintU = {
    esTime: { value: 0 }, esSize: { value: new THREE.Vector3(G.sizeM, G.refM, G.minScale) }, esPush: { value: G.pushM }, esGain: { value: G.gain },
    esKnee: { value: G.knee }, esFloor: { value: G.floor }, esPulseV: { value: new THREE.Vector2(G.pulseHz * Math.PI * 2, G.pulseDepth) },
    esPhase: { value: new THREE.Vector2(G.phase[0], G.phase[1]) }, esMaxPush: { value: G.maxPushFrac },
    esFall: { value: new THREE.Vector4(G.falloff.core, G.falloff.corePow, G.falloff.halo, G.falloff.haloPow) },
  };
  // the ambient fill's own share of a lit glint (subtracted with the floor: in the dark it shows nothing, whatever the
  // eye adaptation does to the fill); set in update()
  const glintAlbedo = new THREE.Color(G.color).getHSL({ h: 0, s: 0, l: 0 }).l;
  const glintAmb = (lum: number): number => G.floor + lum * glintAlbedo / Math.PI * G.ambientMargin;
  const glintMat = new THREE.MeshStandardMaterial({ color: G.color, roughness: 1, metalness: 0, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  glintMat.defines = { USE_UV: '' };
  glintMat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, glintU);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec3 esSize;\nuniform float esPush;\nuniform vec2 esPhase;\nuniform float esMaxPush;\nvarying float vEsPhase;')
      .replace('#include <defaultnormal_vertex>', '#include <defaultnormal_vertex>\ntransformedNormal = vec3(0.0, 0.0, 1.0);')
      .replace('#include <project_vertex>', [
        // the instance matrix: translation = the item's centre, uniform scale = how far toward the camera the spot
        // comes out of the item (its half diagonal + pushM: it is never inside the item, the surface or the wall)
        'vec4 esC = vec4(0.0, 0.0, 0.0, 1.0);',
        'float esOut = esPush;',
        '#ifdef USE_INSTANCING',
        'esC = instanceMatrix * esC;',
        'esOut = length(instanceMatrix[0].xyz);',
        '#endif',
        'vec4 mvPosition = modelViewMatrix * esC;',
        'float esDist = length(mvPosition.xyz);',
        'mvPosition.xyz += normalize(-mvPosition.xyz) * min(esOut, esDist * esMaxPush);',
        // nearly constant on screen: full size from refM away, smaller up close (the item itself shows there)
        'mvPosition.xy += position.xy * esSize.x * clamp(esDist / esSize.y, esSize.z, 1.0);',
        'gl_Position = projectionMatrix * mvPosition;',
        'vEsPhase = esC.x * esPhase.x + esC.z * esPhase.y;',
      ].join('\n'))
      .replace('#include <worldpos_vertex>', 'vec4 worldPosition = vec4((inverse(viewMatrix) * mvPosition).xyz, 1.0);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float esTime;\nuniform float esGain;\nuniform float esKnee;\nuniform float esFloor;\nuniform vec2 esPulseV;\nuniform vec4 esFall;\nvarying float vEsPhase;')
      .replace('#include <opaque_fragment>', [
        'float esR = length(vUv * 2.0 - 1.0);',
        'float esQ = clamp(1.0 - esR, 0.0, 1.0);',
        // a tight catch-light with a faint halo
        'float esF = esFall.x * pow(esQ, esFall.y) + esFall.z * pow(esQ, esFall.w);',
        'float esBreath = 1.0 - esPulseV.y * (0.5 + 0.5 * sin(esTime * esPulseV.x + vEsPhase));',
        // the light it gets above the ambient share, compressed (bright in a beam at 4 m, not a blinding orb at 1 m)
        'vec3 esL = max(outgoingLight - vec3(esFloor), vec3(0.0));',
        'gl_FragColor = vec4(esGain * (vec3(1.0) - exp(-esKnee * esL)) * esF * esBreath, 1.0);',
      ].join('\n'));
  };
  glintMat.customProgramCacheKey = () => 'es-pickup-glint';
  ownedMats.add(glintMat);
  const glintGeo = new THREE.PlaneGeometry(2, 2).toNonIndexed();
  glintGeo.setAttribute('uv1', (glintGeo.attributes.uv as THREE.BufferAttribute).clone());
  {
    const ITEMS = PROPS.items as Record<string, { node: string; size: number[]; mats: string[] }>;
    const glow = new Map<string, THREE.Material>();
    for (const it of layout.items) {
      const ic = ITEMS[it.kind];
      if (!ic) continue;
      const pc = piece('items', ic.node, () => itemFallback(ic.size, ic.mats, ic.node));
      const yaw = (hashString(it.id) % 628) / 100;
      const world = poseMatrix(it.pos, yaw);
      const refs: Ref[] = [];
      pc.parts.forEach((part, k) => {
        let mat = stdMat(slotId(part.slot), pc.ao);
        if (it.kind === 'fuse') {
          let gm = glow.get(mat.uuid);
          if (!gm) {
            const c = ownedClone(mat as THREE.MeshStandardMaterial);
            c.emissive = new THREE.Color(VIEW.fuseGlow.color);
            c.emissiveIntensity = VIEW.fuseGlow.intensity;
            ownedMats.add(c);
            gm = c;
            glow.set(mat.uuid, gm);
          }
          mat = gm;
        }
        refs.push(add(`items:${pc.name}:${k}`, part.geo, mat, world, { dynamic: true, cast: false }));
      });
      const proxy = new THREE.Object3D();
      proxy.name = it.id;
      proxy.position.set(it.pos.x, it.pos.y + 0.05, it.pos.z);
      const glintY = ic.size[1] / 2 + G.liftM;
      const glintOut = Math.hypot(ic.size[0], ic.size[1], ic.size[2]) / 2 + G.pushM;
      const glint = add('glint', glintGeo, glintMat, glintMatrix(it.pos, glintY, glintOut), { instanced: true, cast: false, dynamic: true });
      items.set(it.id, { id: it.id, kind: it.kind, refs, yaw, pos: { ...it.pos }, visible: true, proxy, glint, glintY, glintOut });
    }
  }

  // ── anomalies (CAM_ONLY) + scripted scare objects ──
  // Portrait eyes exist on EVERY portrait and a made-bed overlay on EVERY bed, so a scare id may be the anomaly id or
  // the prop id (the director picks props); an unknown id shows nothing.
  interface EyesRt { propId: EntityId; anomId: EntityId | null; refs: Ref[]; pos: Vec3; yaw: number; until: number; state: number }
  const eyes: EyesRt[] = [];
  interface BedRt { propId: EntityId; anomId: EntityId | null; refs: Ref[]; shown: boolean }
  const madeBeds: BedRt[] = [];
  let hpTex: THREE.CanvasTexture | null = null;
  {
    const F = VIEW.figure;
    const s = F.height / F.unit;
    const parts: THREE.BufferGeometry[] = [];
    for (const [r0, r1, h, x, y, z, rz] of F.limbs) {
      const g = new THREE.CylinderGeometry(r1 * s, r0 * s, h * s, 8).toNonIndexed();
      g.rotateZ(rz);
      g.translate(x * s, y * s, z * s);
      parts.push(normaliseGeo(g));
      g.dispose();
    }
    const head = new THREE.SphereGeometry(F.head.r * s, 10, 8).toNonIndexed();
    head.scale(0.9, F.head.scaleY, 1);
    head.translate(0, F.head.y * s, F.head.z * s);
    parts.push(normaliseGeo(head));
    head.dispose();
    const figGeo = mergeGeometries(parts, false)!;
    for (const g of parts) g.dispose();
    const figMat = new THREE.MeshBasicMaterial({ color: F.color });
    ownedMats.add(figMat);
    // handprints texture
    const hp = document.createElement('canvas');
    hp.width = 256; hp.height = 256;
    const hctx = hp.getContext('2d')!;
    const hr = new Rng(layout.seed ^ 0x4a4d);
    for (let k = 0; k < 6; k++) {
      const cx = 40 + hr.next() * 176, cy = 50 + hr.next() * 150, rot = hr.float(-0.6, 0.6), sc = hr.float(0.7, 1.1);
      hctx.save();
      hctx.translate(cx, cy);
      hctx.rotate(rot);
      hctx.scale(sc, sc);
      hctx.fillStyle = `rgba(255,255,255,${hr.float(0.35, 0.75).toFixed(2)})`;
      hctx.beginPath(); hctx.ellipse(0, 10, 16, 20, 0, 0, Math.PI * 2); hctx.fill();
      for (let f = 0; f < 5; f++) {
        const a = -0.9 + f * 0.42, len = f === 0 ? 18 : 26;
        hctx.save(); hctx.rotate(a); hctx.beginPath(); hctx.ellipse(0, -16 - len / 2, 4.5, len / 2, 0, 0, Math.PI * 2); hctx.fill(); hctx.restore();
      }
      hctx.restore();
    }
    hpTex = new THREE.CanvasTexture(hp);
    hpTex.colorSpace = THREE.SRGBColorSpace;
    const hpMat = new THREE.MeshBasicMaterial({ map: hpTex, color: VIEW.handprint.color, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
    ownedMats.add(hpMat);
    const [hw, hh] = VIEW.handprint.size;
    const hpGeo = new THREE.PlaneGeometry(hw, hh).toNonIndexed();
    hpGeo.setAttribute('uv1', (hpGeo.attributes.uv as THREE.BufferAttribute).clone());
    const eyeGeo = new THREE.SphereGeometry(VIEW.eyes.size, 8, 6).toNonIndexed();
    const eyeMat = new THREE.MeshBasicMaterial({ color: VIEW.eyes.color });
    ownedMats.add(eyeMat);
    const bedMat = new THREE.MeshStandardMaterial({ color: VIEW.madeBed.color, roughness: 0.9 });
    ownedMats.add(bedMat);
    // made-bed overlay per bed kind: a sheet over the mattress collision box (largest footprint), pillows at the head
    const bedGeos = new Map<string, THREE.BufferGeometry>();
    const bedGeo = (kind: string): THREE.BufferGeometry => {
      let g = bedGeos.get(kind);
      if (g) return g;
      const B = VIEW.madeBed;
      const cols = propLocalColBoxes(kind);
      const mat = cols.reduce((a, b) => ((b[3] - b[0]) * (b[5] - b[2]) > (a[3] - a[0]) * (a[5] - a[2]) ? b : a));
      const top = mat[4];
      // the head end: a taller collision box at the -Z end (headboard), else the mattress end
      let head = mat[2];
      for (const c of cols) if (c !== mat && c[4] > top && c[2] <= mat[2] + 1e-6) head = Math.max(head, c[5]);
      const [pw, ph, pd] = B.pillow;
      const wdt = mat[3] - mat[0];
      const nP = Math.max(1, Math.min(2, Math.floor((wdt + B.pillowGapM) / (pw + B.pillowGapM))));
      const boxes = [boxGeo([mat[0] - B.overhangM, top - B.sinkM, head], [mat[3] + B.overhangM, top + B.sheetM, mat[5] + B.overhangM])];
      for (let k = 0; k < nP; k++) {
        const x0 = -((nP * pw + (nP - 1) * B.pillowGapM) / 2) + k * (pw + B.pillowGapM) + (mat[0] + mat[3]) / 2;
        const z0 = head + B.pillowFromHeadM;
        boxes.push(boxGeo([x0, top + B.sheetM - B.sinkM, z0], [x0 + pw, top + B.sheetM - B.sinkM + ph, z0 + pd]));
      }
      g = mergeGeometries(boxes, false)!;
      for (const b of boxes) b.dispose();
      bedGeos.set(kind, g);
      return g;
    };
    const madeUpRooms = new Set((resolveFloor(layout.floor).def.params.madeUp ?? []).map((n) => `room:${n}`));
    const anomAt = (kind: string, p: Vec3, r: number): EntityId | null => layout.anomalies.find((a) => a.kind === kind && Math.hypot(a.pos.x - p.x, a.pos.z - p.z) < r && Math.abs(a.pos.y - p.y) < r)?.id ?? null;
    for (const p of layout.props) {
      if (p.kind === 'portrait') {
        const face = portraitFaceWorld(p);
        const refs: Ref[] = [];
        const anomId = anomAt('portrait_eyes', face, 0.05);
        for (const sx of [-1, 1]) {
          const m = new THREE.Matrix4().makeRotationY(p.yaw).setPosition(face.x, face.y, face.z).multiply(_m2.makeTranslation(sx * VIEW.eyes.sep / 2, 0, 0));
          refs.push(add('anom:eyes', eyeGeo, eyeMat, m, { layer: CAM_ONLY, cast: false, dynamic: true, instanced: true, visible: false }));
        }
        eyes.push({ propId: p.id, anomId, refs, pos: face, yaw: p.yaw, until: -1, state: -1 });
      } else if (p.kind.startsWith('bed')) {
        // made up from the start in the floor's madeUp rooms (the finale's 214)
        const shown = madeUpRooms.has(p.room);
        const r = add(`anom:bed:${p.kind}`, bedGeo(p.kind), bedMat, poseMatrix(p.pos, p.yaw), { cast: false, visible: shown });
        madeBeds.push({ propId: p.id, anomId: anomAt('made_bed', p.pos, 0.05), refs: [r], shown });
      }
    }
    for (const a of layout.anomalies) {
      const world = poseMatrix(a.pos, a.yaw);
      if (a.kind === 'standing_figure') add('anom:figure', figGeo, figMat, world, { layer: CAM_ONLY, cast: false, instanced: true });
      else if (a.kind === 'handprints') add('anom:hand', hpGeo, hpMat, world, { layer: CAM_ONLY, cast: false, instanced: true });
    }
  }

  // ── signs atlas (+ door plaques) ──
  const guestNums = layout.rooms.filter((r) => r.number).map((r) => Number(r.number)).sort((a, b) => a - b);
  const signParams = { roomsFrom: guestNums[0] ?? '', roomsTo: guestNums[guestNums.length - 1] ?? '' };
  const ppm = VIEW.signs.pxPerM * VIEW.signs.dpr;
  const jobs: SignJob[] = [];
  for (const s of layout.signs) {
    jobs.push({ key: s.id, style: s.style, text: signText(s, signParams), wPx: Math.max(8, Math.round(s.width * ppm)), hPx: Math.max(8, Math.round(s.height * ppm)), seed: hashString(s.id) });
  }
  const PL = VIEW.plaque;
  for (const pj of plaqueJobs) jobs.push({ key: `plaque:${pj.door.id}`, style: 'room_number', text: pj.door.label!, wPx: Math.round(PL.w * ppm), hPx: Math.round(PL.h * ppm), seed: hashString(pj.door.id) });
  let atlasSize = VIEW.signs.atlas;
  let scale = 1;
  let rects = packAtlas(jobs, atlasSize);
  while (!rects && scale > 0.2) {
    scale *= 0.85;
    for (const j of jobs) { j.wPx = Math.max(8, Math.round(j.wPx * 0.85)); j.hPx = Math.max(8, Math.round(j.hPx * 0.85)); }
    rects = packAtlas(jobs, atlasSize);
  }
  if (!rects) { atlasSize *= 2; rects = packAtlas(jobs, atlasSize)!; }
  const canvas = document.createElement('canvas');
  canvas.width = atlasSize; canvas.height = atlasSize;
  const c2d = canvas.getContext('2d')!;
  const signFits = new Map<string, SignFit & { text: string; style: string; w: number; h: number }>();
  for (const j of jobs) { const rr = rects.get(j.key)!; signFits.set(j.key, { ...drawSign(c2d, rr, j), text: j.text, style: j.style, w: rr.w, h: rr.h }); }
  const atlas = new THREE.CanvasTexture(canvas);
  atlas.colorSpace = THREE.SRGBColorSpace;
  atlas.anisotropy = Math.min(ctx.renderer.capabilities.getMaxAnisotropy(), Math.max(1, q.anisotropy));
  atlas.generateMipmaps = true;
  const signMat = new THREE.MeshStandardMaterial({ map: atlas, roughness: 0.8, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1 });
  const glowMat = new THREE.MeshBasicMaterial({ map: atlas, polygonOffset: true, polygonOffsetFactor: -1 });
  glowMat.color.setScalar(VIEW.signGlowGain);
  ownedMats.add(signMat); ownedMats.add(glowMat);
  const quad = (w: number, h: number, r: AtlasRect, m: THREE.Matrix4): THREE.BufferGeometry => {
    const g = new THREE.PlaneGeometry(w, h).toNonIndexed();
    const uv = g.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      uv.setXY(i, (r.x + u * r.w) / atlasSize, 1 - (r.y + (1 - v) * r.h) / atlasSize);
    }
    g.setAttribute('uv1', uv.clone());
    g.applyMatrix4(m);
    return g;
  };
  const normalSigns: THREE.BufferGeometry[] = [], glowSigns: THREE.BufferGeometry[] = [];
  for (const s of layout.signs) {
    const g = quad(s.width, s.height, rects.get(s.id)!, poseMatrix(s.pos, s.yaw));
    (FLOORS.signStyles[s.style]?.glow ? glowSigns : normalSigns).push(g);
  }
  const signMeshes: THREE.Mesh[] = [];
  for (const [list, mat] of [[normalSigns, signMat], [glowSigns, glowMat]] as const) {
    if (!list.length) continue;
    const geo = mergeGeometries(list, false)!;
    for (const g of list) g.dispose();
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = mat === glowMat ? 'signs:glow' : 'signs';
    mesh.receiveShadow = true;
    signMeshes.push(mesh);
  }
  // door plaques: instanced quads with per-instance atlas rects (attribute aRect)
  let plaqueMesh: THREE.InstancedMesh | null = null;
  if (plaqueJobs.length) {
    const pg = new THREE.PlaneGeometry(PL.w, PL.h);
    const rectAttr = new Float32Array(plaqueJobs.length * 4);
    plaqueJobs.forEach((pj, i) => {
      const r = rects.get(`plaque:${pj.door.id}`)!;
      rectAttr.set([r.x / atlasSize, 1 - (r.y + r.h) / atlasSize, r.w / atlasSize, r.h / atlasSize], i * 4);
    });
    pg.setAttribute('aRect', new THREE.InstancedBufferAttribute(rectAttr, 4));
    const pm = new THREE.MeshStandardMaterial({ map: atlas, roughness: 0.6, metalness: 0.3 });
    pm.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec4 aRect;').replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\nvMapUv = aRect.xy + uv * aRect.zw;\n#endif');
    };
    pm.customProgramCacheKey = () => 'es-plaque';
    ownedMats.add(pm);
    plaqueMesh = new THREE.InstancedMesh(pg, pm, plaqueJobs.length);
    plaqueMesh.name = 'door:plaques';
    plaqueMesh.frustumCulled = false;
  }
  /** Plaque on the leaf face that looks OUT of the owner cell (the corridor side), whichever anchor holds the leaf. */
  const plaqueLocal = plaqueJobs.map((pj) => {
    const e = pj.base.elements;
    const inward = { x: Math.sin(pj.door.yaw), z: Math.cos(pj.door.yaw) };
    const plusZInside = e[8] * inward.x + e[10] * inward.z > 0;
    const z = (pj.leafT / 2 + PL.offsetM) * (plusZInside ? -1 : 1);
    return new THREE.Matrix4().makeRotationY(plusZInside ? Math.PI : 0).setPosition(pj.leafW / 2, PL.y, z);
  });
  const plaqueIdx = new Map<EntityId, number>(plaqueJobs.map((pj, i) => [pj.door.id, i]));
  const updatePlaque = (i: number): void => {
    if (!plaqueMesh) return;
    const rt = doors.get(plaqueJobs[i].door.id)!;
    const lf = rt.leaves[0];
    _m.multiplyMatrices(lf.base, _m2.makeRotationY(leafAngle(rt, lf.sign))).multiply(plaqueLocal[i]);
    plaqueMesh.setMatrixAt(i, _m);
    plaqueMesh.instanceMatrix.needsUpdate = true;
  };

  // every material actually used has its maps bound before anything compiles (no late program variants)
  const late = [...usedIds].filter((id) => !needIds.has(id) && MATS?.materialDef(id)).sort();
  if (MATS && late.length) await MATS.preloadMaterials(late, q);

  // ── assemble scene graph ──
  const root = new THREE.Group();
  root.name = `level:${layout.floor}:${layout.seed}`;
  const ambientDef = ambientOf(layout.floor);
  const ambientColor = parseColor(ambientDef.color);
  const ambLum = new THREE.Color(ambientColor).getHSL({ h: 0, s: 0, l: 0 }).l;
  // the factor of every room (by its kind), looked up by the camera's cell
  const [fLo, fHi] = VIEW.ambient.factorRange;
  const roomAmb = new Float32Array(layout.rooms.length + 1).fill(1);
  const roomIdx = new Map<string, number>();
  layout.rooms.forEach((rm, i) => {
    roomIdx.set(rm.id, i);
    const f = ambientDef.rooms?.[rm.kind];
    roomAmb[i] = typeof f === 'number' && f > 0 ? Math.min(fHi, Math.max(fLo, f)) : 1;
  });
  const cellRoomIdx = new Int32Array(layout.w * layout.h).fill(-1);
  layout.cells.forEach((c, i) => { if (c.room) cellRoomIdx[i] = roomIdx.get(c.room) ?? -1; });
  const ambFactorAt = (x: number, z: number): number => {
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    if (cx < 0 || cz < 0 || cx >= layout.w || cz >= layout.h) return -1;
    const ri = cellRoomIdx[cz * layout.w + cx];
    return ri >= 0 ? roomAmb[ri] : -1;
  };
  // the floor's own fill until update() moves it (a caller that reads ambient() once per round gets the base, as
  // before eye adaptation)
  let ambNow = 1;
  const cull = { dist: Infinity };
  // Own shadow-depth material per caster mesh: three copies each caster's map onto the depth material it uses, and
  // a SHARED one is re-programmed whenever casters of different kinds alternate, so its program variant would depend
  // on draw order (a mid-round compile). One per mesh sees one material only: a fixed variant, compiled at load.
  const depthMats: THREE.MeshDepthMaterial[] = [];
  const depthMatFor = (): THREE.MeshDepthMaterial => { const m = new THREE.MeshDepthMaterial(); depthMats.push(m); return m; };
  const bms: THREE.BatchedMesh[] = [];
  const ims: THREE.InstancedMesh[] = [];
  const cullGroups: Group[] = [];
  for (const g of [...groups.values()].sort((p, q2) => (p.key < q2.key ? -1 : 1))) {
    if (g.batched) {
      let verts = 0;
      for (const geo of g.parts.values()) verts += geo.attributes.position.count;
      const bm = new THREE.BatchedMesh(g.insts.length, verts, 0, g.mat);
      bm.name = `${(g.mat as THREE.MeshStandardMaterial).name || g.mat.type}|${g.cast ? 'cast' : 'nocast'}|L${g.layer}`;
      const gid = new Map<string, number>();
      for (const [k, geo] of [...g.parts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) gid.set(k, bm.addGeometry(geo));
      // static batches are culled per instance once per frame (updateInstanceCull); three's own per-object culling
      // and sorting rebuild and re-upload the draw list for every pass (camera + each shadow map), every frame
      // (moving parts too: their bounding spheres are re-placed from their current matrices at each cull)
      const sph = new Float32Array(g.insts.length * 4);
      const lsph = g.dynamic ? new Float32Array(g.insts.length * 4) : undefined;
      g.ids = g.insts.map((it, k) => {
        const geoId = gid.get(it.part)!;
        const id = bm.addInstance(geoId);
        bm.setMatrixAt(id, it.m);
        if (!it.visible) bm.setVisibleAt(id, false);
        const gs = bm.getBoundingSphereAt(geoId, _sphere)!;
        if (lsph) lsph.set([gs.center.x, gs.center.y, gs.center.z, gs.radius], k * 4);
        gs.applyMatrix4(it.m);
        sph.set([gs.center.x, gs.center.y, gs.center.z, gs.radius], k * 4);
        return id;
      });
      g.lsph = lsph;
      if (sph) {
        g.sph = sph;
        g.inView = new Uint8Array(g.insts.length).fill(1);
        // grid cells each instance's bounding sphere overlaps (its box in x/z), for the cell visibility test
        const lists: number[][] = [];
        for (let k = 0; k < g.insts.length; k++) {
          const x = sph[k * 4], z = sph[k * 4 + 2], r = sph[k * 4 + 3];
          const c0 = Math.max(0, Math.floor((x - r) / CELL)), c1 = Math.min(layout.w - 1, Math.floor((x + r) / CELL));
          const r0 = Math.max(0, Math.floor((z - r) / CELL)), r1 = Math.min(layout.h - 1, Math.floor((z + r) / CELL));
          const l: number[] = [];
          if ((c1 - c0 + 1) * (r1 - r0 + 1) <= VIEW.cull.maxCellsPerInstance) for (let cz = r0; cz <= r1; cz++) for (let cx = c0; cx <= c1; cx++) l.push(cz * layout.w + cx);
          lists.push(l);
        }
        g.cellStart = new Int32Array(g.insts.length + 1);
        lists.forEach((l, k) => { g.cellStart![k + 1] = g.cellStart![k] + l.length; });
        g.cellList = Int32Array.from(lists.flat());
        cullGroups.push(g);
      }
      bm.perObjectFrustumCulled = false;
      bm.sortObjects = false;
      bm.castShadow = g.cast;
      if (g.cast) bm.customDepthMaterial = depthMatFor();
      bm.receiveShadow = true;
      bm.layers.set(g.layer);
      if (g.dynamic) bm.frustumCulled = false;
      else bm.computeBoundingSphere();
      g.bm = bm;
      bms.push(bm);
      root.add(bm);
    } else {
      const geo0 = [...g.parts.values()][0];
      const im = new THREE.InstancedMesh(g.emit ? geo0.clone() : geo0, g.mat, g.insts.length);
      im.name = g.key;
      g.insts.forEach((it, i) => im.setMatrixAt(i, it.visible ? it.m : ZERO));
      if (g.emit) im.geometry.setAttribute('aEmit', new THREE.InstancedBufferAttribute(new Float32Array(g.emit), 1));
      im.castShadow = g.cast;
      if (g.cast) im.customDepthMaterial = depthMatFor();
      im.receiveShadow = true;
      im.layers.set(g.layer);
      if (g.dynamic) { im.instanceMatrix.setUsage(THREE.DynamicDrawUsage); im.frustumCulled = false; }
      else im.computeBoundingSphere();
      g.im = im;
      ims.push(im);
      root.add(im);
    }
  }
  for (const m of signMeshes) root.add(m);
  // contact shadows under everything that stands on the floor (render/contactshadow.ts): one instanced quad per prop
  const feet: THREE.Matrix4[] = [];
  for (const p of layout.props) {
    const box = propPiece(p.kind).box, h = box.max.y - box.min.y;
    if (h < CONTACT.minHeightM || box.min.y > CONTACT.maxBaseM || box.min.y < -CONTACT.slackM) continue;
    const place = propConfig(p.kind).placement;
    if (place === 'wall' || place === 'ceiling') continue;
    feet.push(poseMatrix(p.pos, p.yaw)
      .multiply(new THREE.Matrix4().makeTranslation((box.min.x + box.max.x) / 2, box.min.y + CONTACT.liftM, (box.min.z + box.max.z) / 2))
      .multiply(new THREE.Matrix4().makeScale((box.max.x - box.min.x) * CONTACT.grow, 1, (box.max.z - box.min.z) * CONTACT.grow)));
  }
  let contactMesh: THREE.InstancedMesh | null = null;
  if (feet.length) {
    const { geo, mat } = contactParts('box');
    contactMesh = new THREE.InstancedMesh(geo, mat, feet.length);
    contactMesh.name = 'contact:props';
    feet.forEach((m, i) => contactMesh!.setMatrixAt(i, m));
    contactMesh.renderOrder = CONTACT.renderOrder;
    contactMesh.computeBoundingSphere();
    root.add(contactMesh);
  }
  // pool water: one render/water.ts surface per run of basin cells along X, runs of equal span merged along Z (a
  // rectangular basin is one surface; its ripples are in world metres, so they cross cell edges without a seam)
  const waters: Array<{ mesh: THREE.Mesh; dispose(): void }> = [];
  if (WATER) {
    const runs: Array<{ x0: number; x1: number; z0: number; z1: number }> = [];
    for (let cz = 0; cz < layout.h; cz++) {
      for (let cx = 0; cx < layout.w; cx++) {
        if (!isBasinZone(layout.cells[cz * layout.w + cx].zone)) continue;
        let ex = cx;
        while (ex + 1 < layout.w && isBasinZone(layout.cells[cz * layout.w + ex + 1].zone)) ex++;
        const up = runs.find((r) => r.x0 === cx && r.x1 === ex + 1 && r.z1 === cz);
        if (up) up.z1 = cz + 1; else runs.push({ x0: cx, x1: ex + 1, z0: cz, z1: cz + 1 });
        cx = ex;
      }
    }
    for (const r of runs) {
      const ws = new WATER.WaterSurface({ x0: r.x0 * CELL, z0: r.z0 * CELL, x1: r.x1 * CELL, z1: r.z1 * CELL }, POOL_WATER_Y);
      ws.mesh.name = `water:${r.x0},${r.z0}`;
      waters.push(ws);
      root.add(ws.mesh);
    }
  }
  if (plaqueMesh) { plaqueJobs.forEach((_, i) => updatePlaque(i)); root.add(plaqueMesh); }
  if (outside) root.add(outside.group);
  const proxies = new THREE.Group();
  proxies.name = 'level:proxies';
  root.add(proxies);
  for (const rt of doors.values()) proxies.add(rt.proxy);
  for (const it of items.values()) proxies.add(it.proxy);
  progress(0.97);

  // ── interactables ──
  const inter: Interactable[] = [];
  const IA = VIEW.interact;
  const mkProxy = (id: string, p: Vec3): THREE.Object3D => { const o = new THREE.Object3D(); o.name = id; o.position.set(p.x, p.y, p.z); proxies.add(o); return o; };
  for (const rt of doors.values()) {
    if (rt.def.kind === 'exit') continue;
    const ia = rt.def.kind === 'double' ? IA.double : IA.door;
    inter.push({ id: rt.def.id, kind: 'door', pos: { x: rt.def.pos.x, y: ia.y, z: rt.def.pos.z }, radius: ia.radius, object: rt.proxy });
  }
  inter.push({ id: layout.exit.id, kind: 'exit', pos: { ...layout.exit.pos, y: IA.exit.y }, radius: IA.exit.radius, object: doors.get(layout.exit.doorId)?.proxy ?? mkProxy(layout.exit.id, layout.exit.pos) });
  // a panel that IS a prop (the finale's bell: floors.json panel.useProp) is used through that prop's own interactable
  if (!layout.props.some((p) => p.id === layout.panel.id)) inter.push({ id: layout.panel.id, kind: 'panel', pos: layout.panel.pos, radius: IA.panel, object: mkProxy(layout.panel.id, layout.panel.pos) });
  const propById = new Map(layout.props.map((p) => [p.id, p]));
  for (const h of layout.hideSpots) {
    const prop = propById.get(h.propId);
    const ip = (prop && interactWorld(prop)) ?? { x: (h.eye.x + h.exit.x) / 2, y: Math.max(0.5, h.eye.y), z: (h.eye.z + h.exit.z) / 2 };
    inter.push({ id: h.id, kind: 'hide', pos: ip, radius: IA.hide, object: mkProxy(h.id, ip) });
  }
  for (const it of items.values()) inter.push({ id: it.id, kind: it.kind === 'note' ? 'note' : 'item', pos: { ...it.pos, y: it.pos.y + 0.05 }, radius: IA.item, object: it.proxy });
  for (const [id, e] of elevatorRefs) {
    const f = e.world.elements;
    const n = { x: f[8], z: f[10] };
    const p = { x: f[12] + n.x * 0.35 + f[0] * (ELEVATOR_W / 2 + 0.2), y: 1.2, z: f[14] + n.z * 0.35 + f[2] * (ELEVATOR_W / 2 + 0.2) };
    inter.push({ id, kind: 'elevator', pos: p, radius: IA.elevator, object: mkProxy(`${id}:call`, p) });
  }
  const bellProp = layout.props.find((p) => p.kind === 'bell');
  if (bellProp) inter.push({ id: bellProp.id, kind: 'bell', pos: { ...bellProp.pos, y: bellProp.pos.y + 0.05 }, radius: IA.bell, object: mkProxy(bellProp.id, bellProp.pos) });

  // ── runtime state ──
  let locator: ((id: string) => Vec3 | null) | null = null;
  let leafSink: DoorLeafSink | null = null;
  const lastCam = { x: 0, z: 0, ok: false };
  /** power-on: when it started (-1: not yet), the fixtures it changed (0 = waiting, 1 = flickering, 2 = steady) */
  let powerT0 = -1;
  let powerCb: ((id: EntityId, mode: LightMode) => void) | null = null;
  const powerState = new Map<EntityId, number>();
  const powerChanged: string[] = [];
  const shake = PW.shake[layout.panel.kind] ?? null;
  const shakeRefs = panelProp ? [...(propRefs.get(panelProp.id)?.values() ?? [])].flat() : [];
  const shakeBase = panelProp ? poseMatrix(panelProp.pos, panelProp.yaw) : null;
  const setEmit = (r: Ref, b: number): void => {
    const attr = r.g.im?.geometry.getAttribute('aEmit') as THREE.InstancedBufferAttribute | undefined;
    if (attr && attr.getX(r.i) !== b) { attr.setX(r.i, b); attr.needsUpdate = true; }
  };
  /** where the opener of a door stands: the locator's answer, else the last camera position */
  const openerPos = (by: string | null): { x: number; z: number } | null => {
    if (!by || by === 'world') return null;
    const p = locator?.(by) ?? null;
    if (p) return p;
    return lastCam.ok ? lastCam : null;
  };
  const pushLeaves = (rt: DoorRt): void => { leafSink?.setDoorLeaves(rt.def.id, rt.leaves.length ? leafBoxes(rt) : null); };
  let bellUntil = -1, bellStart = 0;
  let lastTime = 0;
  const bellWorld = bellProp ? poseMatrix(bellProp.pos, bellProp.yaw) : null;
  interface HideRt { world: THREE.Matrix4; children: Array<{ local: THREE.Matrix4; refs: Ref[] }>; occ: boolean; angle: number }
  const hides = new Map<EntityId, HideRt>();
  for (const h of layout.hideSpots) {
    const prop = propById.get(h.propId);
    const refs = prop && propRefs.get(prop.id);
    if (!prop || !refs) continue;
    const pc = propPiece(prop.kind);
    const children = [...refs.entries()].filter(([c]) => !!c).map(([c, list]) => ({ local: pc.childLocal.get(c) ?? new THREE.Matrix4(), refs: list }));
    if (children.length) hides.set(h.id, { world: poseMatrix(prop.pos, prop.yaw), children, occ: false, angle: 0 });
  }
  const movingHides = new Set<HideRt>();
  const swingRate = 1 / Math.max(0.05, VIEW.doorSwingS);
  const eyesByProp = new Map(eyes.map((e) => [e.propId, e]));
  const eyesByAnom = new Map(eyes.filter((e) => e.anomId).map((e) => [e.anomId!, e]));
  const bedByProp = new Map(madeBeds.map((b) => [b.propId, b]));
  const bedByAnom = new Map(madeBeds.filter((b) => b.anomId).map((b) => [b.anomId!, b]));
  let fogRef: THREE.Fog | THREE.FogExp2 | null | undefined;
  let fogParam = NaN;
  /** Cull distance from the fog of the scene the view is in: beyond it less than view.cull.fogTransmittance remains. */
  const updateCull = (): void => {
    let o: THREE.Object3D | null = root;
    while (o && !(o as THREE.Scene).isScene) o = o.parent;
    const fog = o ? (o as THREE.Scene).fog : null;
    const param = !fog ? -1 : (fog as THREE.FogExp2).isFogExp2 ? (fog as THREE.FogExp2).density : (fog as THREE.Fog).far;
    if (fog === fogRef && param === fogParam) return;
    fogRef = fog;
    fogParam = param;
    if (!fog) cull.dist = Infinity;
    else if ((fog as THREE.FogExp2).isFogExp2) cull.dist = param > 0 ? Math.sqrt(-Math.log(VIEW.cull.fogTransmittance)) / param + VIEW.cull.marginM : Infinity;
    else cull.dist = (fog as THREE.Fog).far + VIEW.cull.marginM;
  };

  // ── the viewers of a frame: the camera, and every shadow-casting light that is on. Every pass of the frame draws ONE
  //    culled set (see updateInstanceCull), so a light's shadow map has only what that set holds: a teammate's
  //    flashlight (High: quality.remoteShadows) needs the walls and props between it and what the camera sees, or its
  //    beam shines through them. Each viewer floods its own cells (one bit each) through see-through edges (open,
  //    arch, window, a doorway whose door is not shut or has glass) whose opening is inside its frustum and its reach,
  //    and an instance is kept when some viewer has one of its cells and its sphere inside that viewer's frustum.
  //    Outside cells (void: the courtyard, around the building) pass the flood on, so a window across a courtyard
  //    still shows the rooms behind it.
  const doorAtEdge = new Map<string, DoorRt>();
  for (const rt of doors.values()) {
    const d = rt.def;
    const [dx, dz] = SIDE_DIR[d.side];
    doorAtEdge.set(edgeKey(d.cx, d.cz, d.side), rt);
    doorAtEdge.set(edgeKey(d.cx + dx, d.cz + dz, opposite(d.side)), rt);
  }
  const LW = layout.w, LH = layout.h;
  /** one viewer: frustum (null: every direction, a point light), position, unit direction (depth = distance along
   *  it; radial for a point light), reach (m) and whether it flooded cells (false: no cell test for it) */
  interface Viewer { bit: number; frustum: THREE.Frustum; hasFrustum: boolean; radial: boolean; px: number; py: number; pz: number; dx: number; dy: number; dz: number; lim: number; cells: boolean; seen: number }
  const MAX_VIEWERS = 16;
  const viewers: Viewer[] = Array.from({ length: MAX_VIEWERS }, (_, i) => ({
    bit: 1 << i, frustum: new THREE.Frustum(), hasFrustum: true, radial: false, px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: -1, lim: Infinity, cells: false, seen: 0,
  }));
  let nViewers = 0;
  const cellBits = new Uint16Array(LW * LH);
  const flood: number[] = [];
  const passable = (cx: number, cz: number, side: 0 | 1 | 2 | 3): boolean => {
    const c = layout.cells[cz * LW + cx];
    if (c.zone === 'void') return true;
    const k = c.edges[side];
    if (k === 'open' || k === 'arch' || k === 'window') return true;
    if (k === 'doorway' || k === 'exit') { const rt = doorAtEdge.get(edgeKey(cx, cz, side)); return !rt || rt.glazed || rt.angle > 1e-3 || rt.target > 0; }
    return false;
  };
  /** the box of an edge's opening (full cell width, floor to ceiling) intersects the viewer's frustum grown by m and
   *  lies within its reach */
  const portalInView = (v: Viewer, cx: number, cz: number, side: 0 | 1 | 2 | 3, m: number, lim: number): boolean => {
    const x0 = (cx + (side === 1 ? 1 : 0)) * CELL, x1 = (cx + (side === 3 ? 0 : 1)) * CELL;
    const z0 = (cz + (side === 2 ? 1 : 0)) * CELL, z1 = (cz + (side === 0 ? 0 : 1)) * CELL;
    if (v.hasFrustum) {
      for (const p of v.frustum.planes) {
        const n = p.normal;
        const px = n.x >= 0 ? x1 : x0, py = n.y >= 0 ? WALL_H : 0, pz = n.z >= 0 ? z1 : z0;
        if (n.x * px + n.y * py + n.z * pz + p.constant < -m) return false;
      }
    }
    if (v.radial) {
      // nearest point of the box
      const ex = Math.max(x0 - v.px, 0, v.px - x1), ey = Math.max(-v.py, 0, v.py - WALL_H), ez = Math.max(z0 - v.pz, 0, v.pz - z1);
      return ex * ex + ey * ey + ez * ez <= lim * lim;
    }
    // nearest corner along the view direction
    const fx = v.dx >= 0 ? x0 : x1, fz = v.dz >= 0 ? z0 : z1, fy = v.dy >= 0 ? 0 : WALL_H;
    return (fx - v.px) * v.dx + (fy - v.py) * v.dy + (fz - v.pz) * v.dz <= lim;
  };
  /** Flood the cells a viewer sees this frame (its bit in cellBits); false when it is not in a building cell. */
  const floodCells = (v: Viewer, m: number, lim: number): boolean => {
    const cx = Math.floor(v.px / CELL), cz = Math.floor(v.pz / CELL);
    if (cx < 0 || cz < 0 || cx >= LW || cz >= LH || layout.cells[cz * LW + cx].zone === 'void') return false;
    const bit = v.bit;
    flood.length = 0;
    const i0 = cz * LW + cx;
    cellBits[i0] |= bit;
    flood.push(i0);
    for (let q = 0; q < flood.length; q++) {
      const i = flood[q];
      const x = i % LW, z = (i - x) / LW;
      for (let s4 = 0; s4 < 4; s4++) {
        const side = s4 as 0 | 1 | 2 | 3;
        const nx = x + SIDE_DIR[side][0], nz = z + SIDE_DIR[side][1];
        if (nx < 0 || nz < 0 || nx >= LW || nz >= LH) continue;
        const j = nz * LW + nx;
        if (cellBits[j] & bit) continue;
        if (!passable(x, z, side) || !passable(nx, nz, opposite(side))) continue;
        if (!portalInView(v, x, z, side, m, lim)) continue;
        cellBits[j] |= bit;
        flood.push(j);
      }
    }
    v.seen = flood.length;
    return true;
  };

  // shadow-casting lights of the scene the view is in (found by a scan: the LightPool is built after the view; lights
  // are never added mid-round, see render/lights.ts, but the scan repeats every cull.lightScanUpdates updates)
  type ShadowLight = THREE.SpotLight | THREE.PointLight | THREE.DirectionalLight;
  const sceneLights: ShadowLight[] = [];
  let lightScene: THREE.Object3D | null = null, lightSceneN = -1, lightScanAge = Infinity;
  const scanLights = (scene: THREE.Object3D): void => {
    lightScanAge++;
    if (scene === lightScene && scene.children.length === lightSceneN && lightScanAge < VIEW.cull.lightScanUpdates) return;
    lightScene = scene;
    lightSceneN = scene.children.length;
    lightScanAge = 0;
    sceneLights.length = 0;
    scene.traverse((o) => {
      const l = o as ShadowLight;
      if (((l as THREE.SpotLight).isSpotLight || (l as THREE.PointLight).isPointLight || (l as THREE.DirectionalLight).isDirectionalLight) && l.shadow) sceneLights.push(l);
    });
  };
  /** The frame's viewers: [0] the camera (cull.dist reach), then each light that casts a shadow this frame (on, in
   *  the scene, castShadow) and can reach what the camera may see. */
  const setViewers = (scene: THREE.Object3D | null): void => {
    const c = viewers[0];
    c.frustum.copy(_frustum);
    c.hasFrustum = true;
    c.radial = false;
    c.px = _cp.x; c.py = _cp.y; c.pz = _cp.z;
    c.dx = _fw.x; c.dy = _fw.y; c.dz = _fw.z;
    c.lim = cull.dist;
    nViewers = 1;
    if (!scene || !VIEW.cull.shadowLights) return;
    scanLights(scene);
    for (const l of sceneLights) {
      if (!l.castShadow || !l.visible || !(l.intensity > 0) || !l.shadow || l.parent === null) continue;
      if (nViewers >= MAX_VIEWERS) { cullStats.viewerOverflow++; continue; }
      const v = viewers[nViewers];
      l.updateWorldMatrix(true, false);
      _v.setFromMatrixPosition(l.matrixWorld);
      const reach = (l as THREE.SpotLight | THREE.PointLight).distance > 0 ? (l as THREE.SpotLight).distance : Infinity;
      // a light farther from the camera than its reach + the camera's cannot light anything the camera sees
      if (Number.isFinite(reach) && Number.isFinite(cull.dist) && _v.distanceTo(_cp) > reach + cull.dist + VIEW.cull.marginM) continue;
      v.px = _v.x; v.py = _v.y; v.pz = _v.z;
      if ((l as THREE.PointLight).isPointLight) {
        v.hasFrustum = false;
        v.radial = true;
      } else {
        const tl = l as THREE.SpotLight | THREE.DirectionalLight;
        tl.target.updateWorldMatrix(true, false);
        // the same frustum the shadow pass will use (three calls updateMatrices again when it renders the map)
        tl.shadow.updateMatrices(tl as THREE.SpotLight);
        v.frustum.copy(tl.shadow.getFrustum());
        v.hasFrustum = true;
        v.radial = false;
        const cam = tl.shadow.camera;
        cam.getWorldDirection(_v);
        v.dx = _v.x; v.dy = _v.y; v.dz = _v.z;
      }
      v.lim = reach;
      nViewers++;
    }
  };

  /** Static instances are hidden when no viewer of the frame (the camera, each shadow-casting light that is on) has
   *  one of their grid cells (VIEW.cull.portals) and their bounding sphere inside its frustum grown by
   *  VIEW.cull.frustumMarginM and within its reach (the camera's: the fog cull distance); an instance hidden comes
   *  back inside the plain margin and goes only past margin + hysteresisM. Every pass of the frame (camera, shadow
   *  maps) draws this one list, re-sent to the GPU only when it changes: three's per-object culling + sorting rebuilt
   *  and uploaded it for every pass, every frame. */
  const cullStats = { culled: 0, tested: 0, updates: 0, changedUpdates: 0, changedInstances: 0, cellsSeen: 0, viewers: 0, lightCells: 0, viewerOverflow: 0 };
  let cullBypass = false;
  const updateInstanceCull = (camera: THREE.Camera, scene: THREE.Object3D | null): void => {
    if (cullBypass) return;
    camera.updateWorldMatrix(true, false);
    _frustum.setFromProjectionMatrix(_pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    camera.getWorldPosition(_cp);
    camera.getWorldDirection(_fw);
    const mIn = VIEW.cull.frustumMarginM, hy = VIEW.cull.hysteresisM;
    setViewers(scene);
    cellBits.fill(0);
    let lightCells = 0;
    for (let vi = 0; vi < nViewers; vi++) {
      const v = viewers[vi];
      v.cells = VIEW.cull.portals && floodCells(v, mIn, v.lim + hy);
      if (vi > 0 && v.cells) lightCells += v.seen;
    }
    cullStats.cellsSeen = viewers[0].cells ? viewers[0].seen : -1;
    cullStats.viewers = nViewers;
    cullStats.lightCells = lightCells;
    // viewers that flooded no cells pass every instance's cell test
    let anyCells = 0;
    for (let vi = 0; vi < nViewers; vi++) if (!viewers[vi].cells) anyCells |= viewers[vi].bit;
    let changed = 0, culled = 0, tested = 0;
    for (const g of cullGroups) {
      const s = g.sph!, iv = g.inView!, cs = g.cellStart!, cl = g.cellList!, ls = g.lsph;
      for (let k = 0; k < iv.length; k++) {
        if (ls) {
          // a moving part: its sphere where its matrix puts it now
          const e = g.insts[k].m.elements;
          const lx = ls[k * 4], ly = ls[k * 4 + 1], lz = ls[k * 4 + 2];
          s[k * 4] = e[0] * lx + e[4] * ly + e[8] * lz + e[12];
          s[k * 4 + 1] = e[1] * lx + e[5] * ly + e[9] * lz + e[13];
          s[k * 4 + 2] = e[2] * lx + e[6] * ly + e[10] * lz + e[14];
          s[k * 4 + 3] = ls[k * 4 + 3] * Math.sqrt(Math.max(e[0] * e[0] + e[1] * e[1] + e[2] * e[2], e[4] * e[4] + e[5] * e[5] + e[6] * e[6], e[8] * e[8] + e[9] * e[9] + e[10] * e[10]));
        }
        const x = s[k * 4], y = s[k * 4 + 1], z = s[k * 4 + 2], r = s[k * 4 + 3];
        const was = iv[k] === 1;
        // which viewers have one of its cells (every viewer: no cell list, e.g. too many cells)
        let bits = 0xffff;
        if (ls) {
          const c0 = Math.max(0, Math.floor((x - r) / CELL)), c1 = Math.min(LW - 1, Math.floor((x + r) / CELL));
          const r0 = Math.max(0, Math.floor((z - r) / CELL)), r1 = Math.min(LH - 1, Math.floor((z + r) / CELL));
          if ((c1 - c0 + 1) * (r1 - r0 + 1) <= VIEW.cull.maxCellsPerInstance && c1 >= c0 && r1 >= r0) {
            bits = anyCells;
            for (let cz = r0; cz <= r1; cz++) for (let cx = c0; cx <= c1; cx++) bits |= cellBits[cz * LW + cx];
          }
        } else if (cs[k + 1] > cs[k]) {
          bits = anyCells;
          for (let c = cs[k]; c < cs[k + 1]; c++) bits |= cellBits[cl[c]];
        }
        const m = r + (was ? mIn + hy : mIn);
        let inside = false;
        for (let vi = 0; vi < nViewers && !inside; vi++) {
          const v = viewers[vi];
          if (!(bits & v.bit)) continue;
          const reach = v.lim + (was ? hy : 0);
          if (v.radial) {
            const ddx = x - v.px, ddy = y - v.py, ddz = z - v.pz, rr = reach + r;
            if (ddx * ddx + ddy * ddy + ddz * ddz > rr * rr) continue;
          } else if ((x - v.px) * v.dx + (y - v.py) * v.dy + (z - v.pz) * v.dz - r > reach) continue;
          inside = true;
          if (v.hasFrustum) {
            const P = v.frustum.planes;
            for (let p = 0; p < 6; p++) {
              const n = P[p].normal;
              if (n.x * x + n.y * y + n.z * z + P[p].constant < -m) { inside = false; break; }
            }
          }
        }
        tested++;
        if (!inside) culled++;
        if (inside !== was) { iv[k] = inside ? 1 : 0; applyVis(g, k); changed++; }
      }
    }
    cullStats.updates++;
    cullStats.tested = tested;
    cullStats.culled = culled;
    if (changed) { cullStats.changedUpdates++; cullStats.changedInstances += changed; }
  };
  /** Draw every instance the game shows (compile frame), or go back to the culled set. */
  const setCullBypass = (on: boolean): void => {
    cullBypass = on;
    for (const g of cullGroups) { if (on) g.inView!.fill(1); for (let k = 0; k < g.insts.length; k++) applyVis(g, k); }
  };

  let compiled = false;
  const view: LevelView = {
    root,
    update(dt, time, camera) {
      lastTime = time;
      if (waters.length) WATER!.setWaterTime(time);
      updateCull();
      // the scene (graph) the view is in: its shadow-casting lights are viewers of the cull
      let top: THREE.Object3D = root;
      while (top.parent) top = top.parent;
      updateInstanceCull(camera, top === root ? null : top);
      camera.getWorldPosition(_v);
      lastCam.x = _v.x; lastCam.z = _v.z; lastCam.ok = true;
      glintU.esTime.value = time;
      glintU.esFloor.value = glintAmb(ambientDef.intensity * ambNow * ambLum);
      // the outside: drawn when the camera is out of the building, or its cell flood reaches the exit porch
      if (outside) {
        const vis = cullBypass || !VIEW.cull.portals || !viewers[0].cells || (cellBits[outside.porchCell] & 1) !== 0;
        outside.group.visible = vis;
        if (vis) outside.update(time);
      }
      // power-on: the wave of fixtures, the indicator, the shake
      if (powerT0 >= 0) {
        const t = time - powerT0;
        for (const [id, step] of powerStep) {
          const st = powerState.get(id) ?? 0;
          if (st >= 2) continue;
          const f = fixRt.get(id);
          if (!f) continue;
          const tOn = PW.delayS + step * PW.cellS;
          if (st === 0 && t >= tOn) {
            powerState.set(id, 1);
            if (f.mode === 'off' || f.mode === 'dying') { f.mode = 'flicker'; powerChanged.push(id); powerCb?.(id, 'flicker'); } else powerState.set(id, 2);
          } else if (st === 1 && t >= tOn + PW.flickerS) {
            powerState.set(id, 2);
            // steadyShare of them settle; the rest keep flickering (old wiring: the escape stays dark at its edges)
            if (f.mode === 'flicker' && (hashString(id) % 1000) / 1000 < PW.steadyShare) { f.mode = 'on'; powerCb?.(id, 'on'); }
          }
        }
        if (shake && shakeBase && shakeRefs.length && t <= PW.shakeS + dt) {
          const a = t < PW.shakeS ? shake.ampM * (1 - t / PW.shakeS) : 0;
          _m.copy(shakeBase).multiply(_m2.makeTranslation(Math.sin(t * shake.hz * Math.PI * 2) * a, Math.abs(Math.sin(t * shake.hz * 1.7 * Math.PI * 2)) * a * 0.5, Math.cos(t * shake.hz * 1.3 * Math.PI * 2) * a));
          for (const r of shakeRefs) setRef(r, _m);
        }
      }
      // eye adaptation: the ambient factor eases toward the camera's room's (log space; outside every room it stays)
      camera.getWorldPosition(_v);
      const fT = ambFactorAt(_v.x, _v.z);
      if (fT > 0 && dt > 0) {
        // rising (into a room that needs more fill) slowly, like eyes getting used to the dark; falling fast, so
        // stepping out of a dark room does not flash the corridor
        const a = Math.exp(-dt / Math.max(1e-3, fT > ambNow ? VIEW.ambient.adaptUpS : VIEW.ambient.adaptDownS));
        ambNow = Math.exp(Math.log(ambNow) * a + Math.log(fT) * (1 - a));
      }
      if (!compiled) {
        // nobody compiled the round's programs yet: do it now, once, in the scene the view is in
        if ((top as THREE.Scene).isScene) view.compile(ctx.renderer, camera, top);
        else compiled = true;
      }
      // doors
      for (const rt of doors.values()) {
        if (rt.angle === rt.target) continue;
        const d = rt.target - rt.angle;
        rt.angle += Math.sign(d) * Math.min(Math.abs(d), dt * swingRate);
        setLeafMatrices(rt);
        const pi = plaqueIdx.get(rt.def.id);
        if (pi !== undefined) updatePlaque(pi);
      }
      // hide spot doors (wardrobe / locker ajar while occupied)
      for (const h of movingHides) {
        const tgt = h.occ ? VIEW.hideAjarRad : 0;
        h.angle += Math.sign(tgt - h.angle) * Math.min(Math.abs(tgt - h.angle), dt * VIEW.hideAjarRadPerS);
        for (const c of h.children) {
          _m.multiplyMatrices(h.world, c.local).multiply(_m2.makeRotationY(h.angle));
          for (const r of c.refs) setRef(r, _m);
        }
        if (Math.abs(h.angle - tgt) < 1e-6) movingHides.delete(h);
      }
      // elevator
      for (const e of elevatorRefs.values()) {
        if (e.t < 0) continue;
        e.t += dt;
        const E = VIEW.elevator;
        const open = e.t < E.openS ? e.t / E.openS : e.t < E.openS + E.holdS ? 1 : Math.max(0, 1 - (e.t - E.openS - E.holdS) / E.closeS);
        const ease = open * open * (3 - 2 * open);
        for (const [child, list] of e.refs) {
          if (!child) continue;
          const local = e.pc.childLocal.get(child);
          if (!local) continue;
          if (child === 'KIT_elevator_needle') _m.multiplyMatrices(e.world, local).multiply(_m2.makeRotationZ(Math.sin(e.t * E.needleRate) * E.needleRad));
          else if (child.startsWith('KIT_elevator_leaf')) _m.multiplyMatrices(e.world, local).multiply(_m2.makeTranslation((child.endsWith('_L') ? -1 : 1) * ease * (e.slide.get(child) ?? ELEVATOR_W / 2), 0, 0));
          else continue;
          for (const r of list) setRef(r, _m);
        }
        if (e.t > E.openS + E.holdS + E.closeS) e.t = -1;
      }
      // bell
      if (bellProp && bellWorld && bellUntil > 0) {
        const k = time < bellUntil ? (bellUntil - time) / VIEW.bell.seconds : 0;
        const a = Math.sin((time - bellStart) * VIEW.bell.hz * Math.PI * 2) * VIEW.bell.amp * k;
        _m.copy(bellWorld).multiply(_m2.makeRotationZ(a)).multiply(_m3.makeRotationX(a * VIEW.bell.tiltRatio));
        for (const list of propRefs.get(bellProp.id)!.values()) for (const r of list) setRef(r, _m);
        if (k <= 0) bellUntil = -1;
      }
      // portrait eyes: hidden, idle dim pinpoints (anomaly portraits), or wide open and turned to the camera
      if (eyes.length) {
        let camDone = false;
        for (const e of eyes) {
          const state = time < e.until ? 2 : e.anomId ? 1 : 0;
          if (state === e.state && state !== 2) continue;
          if (state === 0) { for (const r of e.refs) showRef(r, false); e.state = 0; continue; }
          if (!camDone) { camera.getWorldPosition(_v); camDone = true; }
          const sc = state === 2 ? 1 : VIEW.eyes.idle;
          const look = state === 2 ? Math.atan2(_v.x - e.pos.x, _v.z - e.pos.z) - e.yaw : 0;
          e.refs.forEach((r, k) => {
            const sx = k === 0 ? -1 : 1;
            _m.makeRotationY(e.yaw).setPosition(e.pos.x, e.pos.y, e.pos.z);
            _m.multiply(_m2.makeTranslation(sx * VIEW.eyes.sep / 2 + Math.sin(look) * VIEW.eyes.lookShiftM, 0, 0)).multiply(_m3.makeScale(sc, sc, sc));
            setRef(r, _m);
            showRef(r, true);
          });
          e.state = state;
        }
      }
      // fixture emissives
      for (const f of fixRt.values()) {
        if (!f.refs.length) continue;
        const b = f.always ? 1 : f.mode === 'off' ? FLOORS.flicker.deadEmissive : f.glow * (FLICK ? FLICK.fixtureFlicker(f.seed, f.mode, time) : f.mode === 'on' ? 1 : (Math.sin(time * 37 + f.seed) > 0 ? 1 : 0.1));
        for (const r of f.refs) {
          const attr = r.g.im?.geometry.getAttribute('aEmit') as THREE.InstancedBufferAttribute | undefined;
          if (!attr) continue;
          if (attr.getX(r.i) !== b) { attr.setX(r.i, b); attr.needsUpdate = true; }
        }
      }
    },
    setDoor(msg) {
      const rt = doors.get(msg.id);
      if (!rt) return;
      if (msg.open && rt.target === 0 && rt.angle < 1e-3) {
        // opening a shut door: the leaves swing away from whoever opens it (the exit always outward); one standing in
        // the doorway's plane, or the director's 'world', leaves the way it last swung
        if (rt.def.id === layout.exit.doorId) rt.dir = dirFor(rt, -1);
        else {
          const p = openerPos(msg.by);
          const side = p ? doorSide(rt.def, p.x, p.z) : 0;
          if (Math.abs(side) > 0.05) rt.dir = dirFor(rt, -Math.sign(side));
        }
        pushLeaves(rt);
      }
      rt.target = msg.open ? 1 : 0;
      rt.locked = msg.locked;
    },
    setLight(msg) {
      const f = fixRt.get(msg.id);
      if (f) f.mode = msg.mode;
      // the Sim's word on a fixture ends the power wave's say over it
      if (powerT0 >= 0 && powerStep.has(msg.id)) powerState.set(msg.id, 2);
    },
    setItem(msg) {
      const it = items.get(msg.id);
      if (!it) return;
      it.visible = !msg.used && msg.heldBy === null;
      it.pos = { ...msg.pos };
      poseMatrix(it.pos, it.yaw, _m);
      for (const r of it.refs) { setRef(r, _m); showRef(r, it.visible); }
      if (it.glint) { setRef(it.glint, glintMatrix(it.pos, it.glintY, it.glintOut, _m)); showRef(it.glint, it.visible); }
      it.proxy.position.set(it.pos.x, it.pos.y + 0.05, it.pos.z);
      it.proxy.visible = it.visible;
    },
    setHideOccupied(id, occupied) {
      const hr = hides.get(id);
      if (!hr || hr.occ === occupied) return;
      hr.occ = occupied;
      movingHides.add(hr);
    },
    fixtures() {
      return layout.lights.map((l) => {
        const f = fixRt.get(l.id)!;
        return { id: l.id, pos: { ...l.pos }, color: l.color, intensity: l.intensity, range: l.range, mode: f.always ? 'on' : f.mode, kind: l.kind };
      });
    },
    interactables() { return inter; },
    playScare(kind, id, params) {
      if (kind === 'elevator' || kind === 'elevator_move') {
        const e = (id && elevatorRefs.get(id)) || elevatorRefs.values().next().value;
        if (e) e.t = 0;
      } else if (kind === 'bell' || kind === 'bell_ring') {
        bellStart = lastTime;
        bellUntil = lastTime + VIEW.bell.seconds;
      } else if (kind === 'portrait_eyes') {
        const secs = typeof params?.seconds === 'number' ? params.seconds : VIEW.eyes.seconds;
        const targets = id ? [eyesByAnom.get(id) ?? eyesByProp.get(id)].filter((e): e is EyesRt => !!e) : eyes.filter((e) => e.anomId);
        for (const e of targets) e.until = lastTime + secs;
      } else if (kind === 'exit_powered') {
        view.powerOn();
      } else if (kind === 'made_bed') {
        const bed = id ? bedByAnom.get(id) ?? bedByProp.get(id) : madeBeds.find((b) => b.anomId);
        if (bed && !bed.shown) { bed.shown = true; for (const r of bed.refs) showRef(r, true); }
      }
    },
    dispose() {
      for (const bm of bms) bm.dispose();
      for (const im of ims) { im.geometry.dispose(); im.dispose(); }
      for (const g of groups.values()) for (const geo of g.parts.values()) geo.dispose();
      for (const m of signMeshes) m.geometry.dispose();
      plaqueMesh?.geometry.dispose();
      plaqueMesh?.dispose();
      contactMesh?.dispose(); // the quad and material are shared (contactshadow.ts)
      for (const w of waters) w.dispose();
      outside?.dispose();
      for (const m of outsideOwned) m.dispose();
      glintGeo.dispose();
      for (const m of ownedMats) m.dispose();
      for (const m of depthMats) m.dispose();
      atlas.dispose();
      hpTex?.dispose();
      root.removeFromParent();
    },
    compile(renderer, camera, scene) {
      compiled = true;
      const mask = camera.layers.mask;
      camera.layers.enableAll();
      // the outside compiles with everything else (it is shown only when the exit porch can be seen)
      if (outside) outside.group.visible = true;
      // A render target, not the screen: the post chain renders the scene into targets, and three picks the program
      // variant by target (outputColorSpace linear there, sRGB on the screen). Compiling for the screen left every
      // object off-screen at prewarm (the entrance chain, the monster) to compile when it first came into view.
      const rt = new THREE.WebGLRenderTarget(1, 1);
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(rt);
      try {
        renderer.compile(scene ?? root, camera);
        if (!scene) return;
        // Shadow-depth programs compile on a caster's first shadow render, and culling delays that until the caster
        // enters a shadow frustum: one offscreen frame with every mesh of the scene and every instance drawn (no
        // culling, all layers) and every shadow map refreshed.
        const dist = cull.dist;
        cull.dist = Infinity;
        const keep: Array<[THREE.Object3D, boolean]> = [];
        scene.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite) { keep.push([o, o.frustumCulled]); o.frustumCulled = false; }
        });
        const bypassWas = cullBypass;
        setCullBypass(true);
        const refresh = (): void => scene.traverse((o) => {
          const l = o as THREE.Light & { shadow?: THREE.LightShadow };
          if (l.isLight && l.castShadow && l.shadow) l.shadow.needsUpdate = true;
        });
        refresh();
        renderer.render(scene, camera);
        for (const [o, f] of keep) o.frustumCulled = f;
        setCullBypass(bypassWas); // a test's debugCullBypass(true) stays on
        cull.dist = dist;
        refresh();
      } finally {
        renderer.setRenderTarget(prev);
        rt.dispose();
        camera.layers.mask = mask;
      }
    },
    ambient() { return { color: ambientColor, intensity: ambientDef.intensity * ambNow }; },
    setLocator(fn) { locator = fn; },
    bindCollision(c) {
      leafSink = c;
      if (c) for (const rt of doors.values()) pushLeaves(rt);
    },
    powerOn(onFixture) {
      if (onFixture) powerCb = onFixture;
      if (powerT0 >= 0) return;
      powerT0 = lastTime;
      if (indicator) setEmit(indicator, 1);
    },
    outside() { return outside ? { ...outside.info } : null; },
    debugDoor(id) {
      const rt = doors.get(id);
      if (!rt) return null;
      return { dir: rt.dir, restSide: restSide(rt, rt.dir), angle: rt.angle, target: rt.target, boxes: leafBoxes(rt) };
    },
    debugGlint() {
      let shown = 0;
      for (const it of items.values()) if (it.glint && it.visible) shown++;
      return { items: items.size, shown, uniforms: { size: glintU.esSize.value.x, gain: glintU.esGain.value, knee: glintU.esKnee.value, floor: glintU.esFloor.value, time: glintU.esTime.value } };
    },
    debugPower() {
      const attr = indicator?.g.im?.geometry.getAttribute('aEmit') as THREE.InstancedBufferAttribute | undefined;
      return { on: powerT0 >= 0, routeCells: powerRouteCells, changed: powerChanged.slice(), indicator: indicator && attr ? attr.getX(indicator.i) : -1 };
    },
    debugSigns() { return [...signFits.entries()].map(([id, f]) => ({ id, ...f })); },
    debugCullBypass(on) { setCullBypass(on); },
    debugHideView(id, o = {}) {
      const h = layout.hideSpots.find((x) => x.id === id);
      const prop = h && propById.get(h.propId);
      if (!h || !prop) return null;
      const pc = propPiece(prop.kind);
      const world = poseMatrix(prop.pos, prop.yaw);
      const meshes = pc.parts.map((p) => { const m = new THREE.Mesh(p.geo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })); m.matrixAutoUpdate = false; m.matrix.copy(p.child ? new THREE.Matrix4().multiplyMatrices(world, pc.childLocal.get(p.child) ?? new THREE.Matrix4()) : world); m.updateMatrixWorld(true); return m; });
      const yawDeg = o.yawDeg ?? 20, pitchDeg = o.pitchDeg ?? 10, maxM = o.maxM ?? 1.5, n = o.n ?? 9;
      const ray = new THREE.Raycaster();
      ray.far = maxM;
      const eye = new THREE.Vector3(h.eye.x, h.eye.y, h.eye.z);
      let open = 0, rays = 0;
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const yw = h.yaw + THREE.MathUtils.degToRad(yawDeg * (2 * i / (n - 1) - 1));
        const pt = THREE.MathUtils.degToRad(pitchDeg * (2 * j / (n - 1) - 1));
        // camera yaw convention: 0 looks toward -Z
        const dir = new THREE.Vector3(-Math.sin(yw) * Math.cos(pt), Math.sin(pt), -Math.cos(yw) * Math.cos(pt));
        ray.set(eye, dir);
        rays++;
        if (!ray.intersectObjects(meshes, false).length) open++;
      }
      for (const m of meshes) (m.material as THREE.Material).dispose();
      return { open: open / rays, rays, prop: prop.kind, fallback: pc.fallback };
    },
    debugDoorLeaf(id: EntityId): number[] | null {
      const rt = doors.get(id);
      if (!rt) return null;
      const r = rt.leaves[0].refs[0];
      return r.g.insts[r.i].m.elements.slice();
    },
    debugScares() {
      return {
        eyes: eyes.filter((e) => e.state === 2).map((e) => e.propId).sort(),
        beds: madeBeds.filter((b) => b.shown).map((b) => b.propId).sort(),
      };
    },
    debugMinY() {
      let minY = Infinity, mesh = '', checked = 0, basin = 0;
      for (const g of groups.values()) {
        for (const it of g.insts) {
          if (!it.visible) continue;
          const pos = g.parts.get(it.part)!.attributes.position;
          if (BELOW_FLOOR.test(it.part)) { basin += pos.count; continue; }
          if (it.part === 'glint') continue; // a camera-facing spot drawn above its item, not standing geometry
          for (let i = 0; i < pos.count; i++) {
            _v.fromBufferAttribute(pos, i).applyMatrix4(it.m);
            checked++;
            if (_v.y < minY) { minY = _v.y; mesh = it.part; }
          }
        }
      }
      for (const m of signMeshes) {
        const pos = m.geometry.attributes.position;
        for (let i = 0; i < pos.count; i++) { checked++; if (pos.getY(i) < minY) { minY = pos.getY(i); mesh = m.name; } }
      }
      for (const w of waters) basin += w.mesh.geometry.attributes.position.count;
      return { minY, mesh, checked, basin, outside: outside ? outside.partsBelowFloor() : 0 };
    },
    stats() {
      let instances = 0, triangles = 0;
      const mats = new Set<string>();
      for (const g of groups.values()) {
        mats.add(g.mat.uuid);
        for (const it of g.insts) { instances++; triangles += g.parts.get(it.part)!.attributes.position.count / 3; }
      }
      for (const m of signMeshes) { triangles += m.geometry.attributes.position.count / 3; mats.add((m.material as THREE.Material).uuid); }
      for (const w of waters) { triangles += (w.mesh.geometry.index?.count ?? w.mesh.geometry.attributes.position.count) / 3; mats.add((w.mesh.material as THREE.Material).uuid); }
      if (plaqueMesh) { instances += plaqueMesh.count; triangles += 2 * plaqueMesh.count; mats.add((plaqueMesh.material as THREE.Material).uuid); }
      if (outside) { const os = outside.stats(); triangles += os.triangles; }
      const instanced = ims.length + (plaqueMesh ? 1 : 0);
      return {
        batchedMeshes: bms.length, instancedMeshes: instanced, meshes: signMeshes.length + waters.length + (outside?.stats().meshes ?? 0), drawObjects: bms.length + instanced + signMeshes.length + waters.length + (outside?.stats().meshes ?? 0),
        materials: mats.size, instances, triangles: Math.round(triangles), cullDistance: cull.dist, fallbackNodes: [...new Set(fallbackNodes)].sort(),
        cull: { ...cullStats },
      };
    },
  };
  progress(1);
  return view;
}
