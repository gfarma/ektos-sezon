// Level viewer sandbox: sandbox/level.html?seed=N[&floor=lobby|rooms|basement|pool|penthouse|finale][&monster=<kind>]
//   [&q=low|medium|high][&cam=spawn|x,y,z,yaw,pitch][&fly=1][&pool=4][&shadows=0|1][&precompile=0|1][&fog=game|<density>]
//   [&skeleton=ring|L|T] (force the corridor skeleton; default: the seed's own)
//   [&map=1]  (a top-down 2D map of the layout instead of the 3D view: rooms, walls, doors, props, hide spots, items)
// Builds generateLevel + CollisionWorld + buildLevelView, a temporary flashlight with shadow, and a tiny fixed light
// pool on the nearest working fixtures (stand-in for render/lights.ts). Walk mode collides like the player.
// Playwright hooks on window.__LV (ready flag, setCamera, info, scare, scares, minY, walkBench, hideView, hideOpen,
// renderCulledFrom, remoteLight, cullShadowLights, door(id, open, byCamera), power).
// The level's ambient fill (view.ambient(), eye adaptation by the camera's room) is one AmbientLight set after every
// update, as render/lights LightPool.setAmbient does in the game.
import * as THREE from 'three';
import { PROPS, QUALITY, TUNING, type QualityId } from '../core/config';
import { HideOverlay } from '../client/player/hiding';
import { CollisionWorld } from '../level/collision';
import { generateLevel, lastGenStats } from '../level/generator';
import type { SkeletonKind } from '../level/catalog';
import { NavGrid } from '../level/navgrid';
import type { FloorId, MonsterKind, Vec3 } from '../sim/types';
import { buildLevelView, type FixtureInfo, type LevelView } from '../level/view';
import type { LevelLayout } from '../level/layout';
import FLOORS from '../config/floors.json';

const params = new URLSearchParams(location.search);
const seed = Number(params.get('seed') ?? 1) >>> 0;
const qid = (params.get('q') ?? 'medium') as QualityId;
const quality = QUALITY[qid] ?? QUALITY.medium;
const poolN = Number(params.get('pool') ?? 4);
const floor = (params.get('floor') ?? 'lobby') as FloorId;
const monster = (params.get('monster') ?? undefined) as MonsterKind | undefined;
const mapMode = params.get('map') === '1';
const skeleton = (params.get('skeleton') ?? undefined) as SkeletonKind | undefined;

const app = document.getElementById('app')!;
const hud = document.getElementById('hud')!;
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = params.get('shadows') !== '0';
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = Number(params.get('exposure') ?? 1.0);
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
// fog=game: the density the game uses (render/atmosphere.ts: quality.fogDensity); default: lighter, to look around
const fogParam = params.get('fog');
scene.fog = new THREE.FogExp2(0x020203, fogParam === 'game' ? quality.fogDensity : fogParam ? Number(fogParam) : quality.fogDensity * 0.6);
const camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.05, 80);
camera.rotation.order = 'YXZ';
scene.add(camera);

// temporary flashlight (render/flashlight.ts owns the real one)
const F = TUNING.equipment.flashlight;
const flash = new THREE.SpotLight(0xfff1d6, F.intensity, F.distance, THREE.MathUtils.degToRad(F.angleDeg), F.penumbra, F.decay);
flash.castShadow = true;
flash.shadow.mapSize.set(quality.shadowMap, quality.shadowMap);
flash.shadow.camera.near = 0.1;
flash.position.set(0.15, -0.18, 0.1);
camera.add(flash, flash.target);
flash.target.position.set(0, -0.1, -1);

// a teammate's flashlight (High: quality.remoteShadows): a shadow-casting spot light anywhere in the scene, off until
// LV.remoteLight() (the view's cull must keep the casters between it and what the camera sees)
const remote = new THREE.SpotLight(0xfff1d6, 0, F.distance, THREE.MathUtils.degToRad(F.angleDeg), F.penumbra, F.decay);
remote.castShadow = true;
remote.shadow.mapSize.set(quality.shadowMap, quality.shadowMap);
remote.shadow.camera.near = 0.1;
scene.add(remote, remote.target);

// the level's ambient fill (render/lights LightPool.setAmbient in the game): view.ambient() after every update (it
// eases toward the factor of the camera's room)
const ambient = new THREE.AmbientLight(0xffffff, 0);
scene.add(ambient);
function applyAmbient(): void {
  if (!view) return;
  const amb = view.ambient();
  ambient.color.setHex(amb.color);
  ambient.intensity = amb.intensity;
}
// the hide-spot overlay the game draws in front of a hidden player's eyes (client/player/hiding.ts)
const overlay = new HideOverlay(0);
camera.add(overlay.mesh);

// fixed pool of point lights reassigned to the nearest working fixtures
const pool: THREE.PointLight[] = [];
for (let i = 0; i < poolN; i++) {
  const l = new THREE.PointLight(0xffffff, 0, 6, 2);
  scene.add(l);
  pool.push(l);
}

let layout: LevelLayout;
let collision: CollisionWorld;
let nav: NavGrid;
let view: LevelView;
let fixtures: FixtureInfo[] = [];
const keys = new Set<string>();
let yaw = 0, pitch = 0;
let fly = params.get('fly') === '1';
let camMode: 'eye' | 'camcorder' = 'eye';
const feet = new THREE.Vector3();

async function load(s: number): Promise<void> {
  const t0 = performance.now();
  layout = generateLevel(floor, s, { monster, skeleton });
  LV.skeleton = lastGenStats.skeleton;
  const t1 = performance.now();
  if (mapMode) { drawLayoutMap(layout, app); LV.genMs = t1 - t0; LV.ready = true; return; }
  collision = CollisionWorld.fromLayout(layout);
  nav = NavGrid.fromLayout(layout, collision);
  if (view) { view.dispose(); }
  view = await buildLevelView(layout, { renderer, quality, onProgress: (f) => { hud.textContent = `loading ${(f * 100).toFixed(0)}%`; } });
  // as the game client does: doors swing away from their opener (here: the camera, id 'cam'), open leaves are solid
  view.setLocator((id) => (id === 'cam' ? { x: camera.position.x, y: 0, z: camera.position.z } : null));
  view.bindCollision(collision);
  scene.add(view.root);
  applyAmbient();
  fixtures = view.fixtures();
  if (params.get('precompile') !== '0') view.compile(renderer, camera, scene);
  const t2 = performance.now();
  const cam = params.get('cam') ?? 'spawn';
  if (cam === 'spawn') {
    const p = layout.spawn.players[0];
    feet.set(p.x, 0, p.z);
    yaw = layout.spawn.yaw;
    pitch = 0;
  } else {
    const [x, y, z, yw, pt] = cam.split(',').map(Number);
    feet.set(x, 0, z);
    camera.position.y = y;
    yaw = yw ?? 0;
    pitch = pt ?? 0;
    if (y !== undefined && Math.abs(y - TUNING.player.eyeStand) > 0.01) fly = true;
    if (fly) camera.position.set(x, y, z);
  }
  LV.genMs = t1 - t0;
  LV.buildMs = t2 - t1;
  LV.ready = true;
}

function assignPool(): void {
  const here = camera.position;
  const lit = fixtures.filter((f) => f.mode !== 'off').map((f) => ({ f, d: Math.hypot(f.pos.x - here.x, f.pos.y - here.y, f.pos.z - here.z) })).sort((a, b) => a.d - b.d);
  pool.forEach((l, i) => {
    const e = lit[i];
    if (!e) { l.intensity = 0; return; }
    l.position.set(e.f.pos.x, e.f.pos.y, e.f.pos.z);
    l.color.setHex(e.f.color);
    l.distance = e.f.range;
    l.intensity = e.f.intensity;
  });
}

addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });
renderer.domElement.addEventListener('click', () => renderer.domElement.requestPointerLock());
addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement) return;
  yaw -= e.movementX * 0.0022;
  pitch = Math.max(-1.45, Math.min(1.45, pitch - e.movementY * 0.0022));
});
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyG') { fly = !fly; if (!fly) camera.position.y = TUNING.player.eyeStand; }
  if (e.code === 'KeyL') flash.visible = !flash.visible;
  if (e.code === 'KeyV') { camMode = camMode === 'eye' ? 'camcorder' : 'eye'; applyLayers(); }
  if (e.code === 'KeyN') location.search = `?seed=${seed + 1}&q=${qid}&floor=${floor}`;
});
addEventListener('keyup', (e) => keys.delete(e.code));

function applyLayers(): void {
  camera.layers.set(0);
  camera.layers.enable(camMode === 'camcorder' ? 1 : 2);
}
applyLayers();

let last = performance.now();
let frames = 0, fpsT = 0, fps = 0, poolT = 0;
function frame(now: number): void {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!LV.ready || mapMode) return;
  const speed = (keys.has('ShiftLeft') ? TUNING.player.speedRun * 2 : TUNING.player.speedWalk) * dt;
  const fx = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
  const fz = (keys.has('KeyS') ? 1 : 0) - (keys.has('KeyW') ? 1 : 0);
  const s = Math.sin(yaw), c = Math.cos(yaw);
  const dx = (fx * c + fz * s) * speed, dz = (-fx * s + fz * c) * speed;
  if (fly) {
    camera.position.x += dx;
    camera.position.z += dz;
    camera.position.y += ((keys.has('Space') ? 1 : 0) - (keys.has('KeyC') ? 1 : 0)) * speed;
  } else {
    const r = collision.moveCapsule({ x: feet.x, y: 0, z: feet.z }, { x: dx, y: 0, z: dz }, TUNING.player.radius, TUNING.player.height);
    feet.set(r.pos.x, 0, r.pos.z);
    camera.position.set(feet.x, TUNING.player.eyeStand, feet.z);
  }
  camera.rotation.set(pitch, yaw, 0);
  poolT -= dt;
  if (poolT <= 0) { assignPool(); poolT = 0.25; }
  const time = now / 1000;
  if (bench) benchStep(dt);
  view.update(dt, time, camera);
  applyAmbient();
  renderer.render(scene, camera);
  frames++;
  fpsT += dt;
  if (fpsT >= 0.5) { fps = frames / fpsT; frames = 0; fpsT = 0; }
  const info = renderer.info;
  if (bench && bench.t > bench.warm) { bench.ms.push(dt * 1000); bench.calls.push(info.render.calls); bench.tris.push(info.render.triangles); }
  const st = view.stats();
  hud.textContent = `seed ${seed}  q ${qid}  ${camMode}  ${fly ? 'fly' : 'walk'}  fps ${fps.toFixed(0)}\n` +
    `calls ${info.render.calls}  tris ${info.render.triangles}  programs ${info.programs?.length ?? 0}  textures ${info.memory.textures}\n` +
    `view: ${st.batchedMeshes} batched + ${st.instancedMeshes} instanced + ${st.meshes} meshes, ${st.materials} materials, ${st.instances} instances, ${st.triangles} tris, cull ${st.cullDistance.toFixed(1)} m\n` +
    `pos ${camera.position.x.toFixed(2)},${camera.position.y.toFixed(2)},${camera.position.z.toFixed(2)} yaw ${yaw.toFixed(2)} pitch ${pitch.toFixed(2)}` +
    (st.fallbackNodes.length ? `\nbox stand-ins: ${st.fallbackNodes.join(' ')}` : '');
}

const LV = {
  ready: false,
  seed,
  genMs: 0,
  skeleton: "ring" as string,
  buildMs: 0,
  get layout(): LevelLayout { return layout; },
  get view(): LevelView { return view; },
  setCamera(x: number, y: number, z: number, yw: number, pt: number): void {
    fly = true;
    camera.position.set(x, y, z);
    feet.set(x, 0, z);
    yaw = yw;
    pitch = pt;
  },
  setMode(m: 'eye' | 'camcorder'): void { camMode = m; applyLayers(); },
  flashlight(on: boolean): void { flash.visible = on; },
  /** The teammate's flashlight: on at `from` aimed at `to` (remote intensity of tuning), or off (intensity 0). */
  remoteLight(on: boolean, from?: Vec3, to?: Vec3): void {
    remote.intensity = on ? F.remoteIntensity ?? F.intensity : 0;
    if (from) remote.position.set(from.x, from.y, from.z);
    if (to) remote.target.position.set(to.x, to.y, to.z);
    remote.updateMatrixWorld();
    remote.target.updateMatrixWorld();
  },
  /** floors.json view.cull.shadowLights (tests plant the camera-only cull with false) */
  cullShadowLights(on: boolean): void { (FLOORS.view.cull as { shadowLights: boolean }).shadowLights = on; },
  scare(kind: string, id?: string): void { view.playScare(kind, id); },
  /** open / close a door as the camera (it swings away from the camera), or as nobody (by null: its last way) */
  door(id: string, open: boolean, byCamera = false): void { view.setDoor({ id, open, locked: false, by: byCamera ? 'cam' : null }); collision.setDoorOpen(id, open); },
  /** the exit objective done: the panel lamp, the wave of fixtures toward the exit (LevelView.powerOn) */
  power(): void { view.powerOn((id, mode) => { const f = fixtures.find((x) => x.id === id); if (f) f.mode = mode; }); },
  info(): Record<string, unknown> {
    const i = renderer.info;
    const gl = renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      calls: i.render.calls, triangles: i.render.triangles, programs: i.programs?.length ?? 0, geometries: i.memory.geometries, textures: i.memory.textures,
      stats: view.stats(), genMs: LV.genMs, buildMs: LV.buildMs, gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'n/a',
    };
  },
  /** lowest world-space vertex over every visible instance of every level mesh (floor rule: must be >= 0) */
  minY(): { minY: number; mesh: string; checked: number } { return view.debugMinY(); },
  scares(): { eyes: string[]; beds: string[] } { return view.debugScares(); },
  /** compiled shader programs (name | first characters of the cache key) */
  programs(full = false): string[] { return (renderer.info.programs ?? []).map((p) => `${p.name}|${(p as unknown as { cacheKey: string }).cacheKey.slice(0, full ? 100000 : 160)}`); },
  /** Scripted walk: spawn → fuse panel → exit along the nav path at `speed` m/s, looking along the path, for
   *  `seconds` (after `warm` s); resolves with per-frame samples of frame time, draw calls and triangles. */
  walkBench(seconds: number, speed: number, warm = 1): Promise<BenchResult> {
    const panelStand = nav.nearestWalkable({ x: layout.panel.pos.x + Math.sin(layout.panel.yaw) * 0.6, y: 0, z: layout.panel.pos.z + Math.cos(layout.panel.yaw) * 0.6 });
    const exitIn = { x: layout.exit.pos.x + Math.sin(layout.exit.yaw) * 0.8, y: 0, z: layout.exit.pos.z + Math.cos(layout.exit.yaw) * 0.8 };
    const route = [...(nav.findPath(layout.spawn.players[0], panelStand, { allowLocked: true }) ?? []), ...(nav.findPath(panelStand, exitIn, { allowLocked: true }) ?? [])];
    for (const d of layout.doors) view.setDoor({ id: d.id, open: d.kind !== 'elevator' && d.id !== 'door:entrance', locked: false, by: null });
    fly = true;
    return new Promise((resolve) => { bench = { route, seg: 0, along: 0, speed, t: 0, warm, until: warm + seconds, ms: [], calls: [], tris: [], yaw, resolve }; });
  },
  renderOnce(): void { assignPool(); camera.rotation.set(pitch, yaw, 0); view.update(0, performance.now() / 1000, camera); renderer.render(scene, camera); },
  /** Render one frame with the view's instance culling computed for the camera turned by cullYawOffset (0 = the
   *  real view; tests plant a stale cull this way) at time t (fixed: no flicker between frames). */
  renderCulledFrom(cullYawOffset: number, t = 1): void {
    assignPool();
    camera.rotation.set(pitch, yaw + cullYawOffset, 0);
    camera.updateMatrixWorld();
    view.update(0, t, camera);
    camera.rotation.set(pitch, yaw, 0);
    camera.updateMatrixWorld();
    renderer.render(scene, camera);
  },
  /** Put the camera at a hide spot's eye looking along its view yaw (+ the game's overlay for its kind, or none). */
  hideView(id: string, withOverlay = true, dYaw = 0, dPitch = 0): { kind: string; eye: Vec3; yaw: number; prop: string } | null {
    const h = layout.hideSpots.find((x) => x.id === id);
    if (!h) return null;
    fly = true;
    camera.position.set(h.eye.x, h.eye.y, h.eye.z);
    yaw = h.yaw + dYaw;
    pitch = dPitch;
    overlay.show(withOverlay ? h.kind : null);
    overlay.fit(camera);
    const p = layout.props.find((x) => x.id === h.propId);
    return { kind: h.kind, eye: h.eye, yaw: h.yaw, prop: p?.kind ?? '' };
  },
  hideOpen(id: string, opts?: { yawDeg?: number; pitchDeg?: number; maxM?: number; n?: number }) { return view.debugHideView(id, opts); },
  overlayOff(): void { overlay.show(null); },
};
(window as unknown as { __LV: typeof LV }).__LV = LV;

interface BenchResult { frames: number; seconds: number; routeM: number; walkedM: number; ms: number[]; calls: number[]; tris: number[] }
interface Bench { route: Vec3[]; seg: number; along: number; speed: number; t: number; warm: number; until: number; ms: number[]; calls: number[]; tris: number[]; yaw: number; resolve: (r: BenchResult) => void }
let bench: Bench | null = null;
let walked = 0;
function benchStep(dt: number): void {
  const b = bench!;
  b.t += dt;
  let step = b.speed * dt;
  while (step > 0 && b.seg < b.route.length - 1) {
    const a = b.route[b.seg], c = b.route[b.seg + 1];
    const len = Math.hypot(c.x - a.x, c.z - a.z);
    const left = len - b.along;
    if (step < left) { b.along += step; walked += step; step = 0; } else { step -= left; walked += left; b.seg++; b.along = 0; }
  }
  const a = b.route[Math.min(b.seg, b.route.length - 1)], c = b.route[Math.min(b.seg + 1, b.route.length - 1)];
  const len = Math.max(1e-6, Math.hypot(c.x - a.x, c.z - a.z));
  const f = Math.min(1, b.along / len);
  camera.position.set(a.x + (c.x - a.x) * f, TUNING.player.eyeStand, a.z + (c.z - a.z) * f);
  // look along the path (camera yaw: 0 = -Z), turning smoothly
  const want = Math.atan2(-(c.x - a.x), -(c.z - a.z));
  let d = want - b.yaw;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  b.yaw += d * Math.min(1, dt * 4);
  yaw = b.yaw;
  pitch = 0;
  if (b.t >= b.until || b.seg >= b.route.length - 1) {
    const routeM = b.route.reduce((acc, p, i) => (i ? acc + Math.hypot(p.x - b.route[i - 1].x, p.z - b.route[i - 1].z) : 0), 0);
    b.resolve({ frames: b.ms.length, seconds: b.t - b.warm, routeM, walkedM: walked, ms: b.ms, calls: b.calls, tris: b.tris });
    bench = null;
    walked = 0;
  }
}
void load(seed);
requestAnimationFrame(frame);

// ───────────────────────────── top-down map (map=1) ─────────────────────────────

/** Top-down drawing of a layout (debug / review): rooms tinted per zone with their ids, walls black, windows blue,
 *  doors (green open, amber closed, red locked), arches, prop collision boxes, hide spots (green, eye direction),
 *  items, the spawn (white), the monster spawn (red) and its extra candidates (orange), the panel (magenta), the exit
 *  (bright green), patrol nodes (grey), pool basins (water blue). */
function drawLayoutMap(L: LevelLayout, host: HTMLElement): void {
  const px = Number(params.get('px') ?? 22); // pixels per metre
  const C = 2.5;
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(L.w * C * px);
  cv.height = Math.ceil(L.h * C * px) + 28;
  host.innerHTML = '';
  host.appendChild(cv);
  const g = cv.getContext('2d')!;
  g.fillStyle = '#101010';
  g.fillRect(0, 0, cv.width, cv.height);
  const X = (x: number): number => x * px, Z = (z: number): number => z * px + 28;
  const hue = (s: string): number => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; };
  for (const c of L.cells) {
    if (c.zone === 'void') continue;
    const basin = c.zone === 'pool_basin';
    g.fillStyle = basin ? '#1d5f8a' : c.zone === 'corridor' ? '#4a4a44' : `hsl(${hue(c.zone)}, 32%, 30%)`;
    g.fillRect(X(c.cx * C), Z(c.cz * C), C * px + 0.5, C * px + 0.5);
  }
  const doorAt = new Map(L.doors.map((d) => [`${d.cx},${d.cz},${d.side}`, d]));
  for (const c of L.cells) {
    if (c.zone === 'void') continue;
    for (let s = 0; s < 4; s++) {
      const k = c.edges[s];
      if (k === 'open') continue;
      const x0 = c.cx * C, z0 = c.cz * C;
      const seg = [[x0, z0, x0 + C, z0], [x0 + C, z0, x0 + C, z0 + C], [x0, z0 + C, x0 + C, z0 + C], [x0, z0, x0, z0 + C]][s];
      g.lineWidth = Math.max(2, px * 0.12);
      g.strokeStyle = k === 'window' ? '#5aa0ff' : k === 'elevator' ? '#c0c0c0' : k === 'arch' ? '#8a7a55' : k === 'damaged' ? '#6a3a2a' : '#000';
      if (k === 'doorway' || k === 'exit' || k === 'arch') {
        const d = doorAt.get(`${c.cx},${c.cz},${s}`);
        const w = k === 'arch' ? 2.0 : d && d.kind === 'double' ? 1.8 : 1.0;
        const mx = (seg[0] + seg[2]) / 2, mz = (seg[1] + seg[3]) / 2, tx = Math.sign(seg[2] - seg[0]), tz = Math.sign(seg[3] - seg[1]);
        g.beginPath();
        g.moveTo(X(seg[0]), Z(seg[1])); g.lineTo(X(mx - tx * w / 2), Z(mz - tz * w / 2));
        g.moveTo(X(mx + tx * w / 2), Z(mz + tz * w / 2)); g.lineTo(X(seg[2]), Z(seg[3]));
        g.stroke();
        if (d) {
          g.strokeStyle = k === 'exit' ? '#22ff66' : d.lockedAtStart ? '#ff3030' : d.openAtStart ? '#3fbf5f' : '#e0a030';
          g.lineWidth = Math.max(2, px * 0.18);
          g.beginPath(); g.moveTo(X(mx - tx * w / 2), Z(mz - tz * w / 2)); g.lineTo(X(mx + tx * w / 2), Z(mz + tz * w / 2)); g.stroke();
        }
        continue;
      }
      g.beginPath(); g.moveTo(X(seg[0]), Z(seg[1])); g.lineTo(X(seg[2]), Z(seg[3])); g.stroke();
    }
  }
  // props: collision boxes (or the body outline when they have none)
  for (const p of L.props) {
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw);
    const cfgBoxes = propBoxesLocal(p.kind);
    g.strokeStyle = p.kind === 'mannequin' ? '#ff80ff' : '#c8b48a';
    g.fillStyle = 'rgba(200,180,138,0.25)';
    g.lineWidth = 1;
    for (const b of cfgBoxes) {
      const pts = [[b[0], b[2]], [b[3], b[2]], [b[3], b[5]], [b[0], b[5]]].map(([lx, lz]) => [p.pos.x + lx * c + lz * s, p.pos.z - lx * s + lz * c]);
      g.beginPath(); pts.forEach(([x, z], i) => (i ? g.lineTo(X(x), Z(z)) : g.moveTo(X(x), Z(z)))); g.closePath(); g.fill(); g.stroke();
    }
  }
  const dot = (x: number, z: number, r: number, col: string): void => { g.fillStyle = col; g.beginPath(); g.arc(X(x), Z(z), r, 0, Math.PI * 2); g.fill(); };
  for (const q of L.patrol) dot(q.x, q.z, 2.5, '#909090');
  for (const h of L.hideSpots) {
    dot(h.exit.x, h.exit.z, 3, '#2fdc6a');
    g.strokeStyle = '#2fdc6a'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(X(h.eye.x), Z(h.eye.z)); g.lineTo(X(h.eye.x - Math.sin(h.yaw) * 0.7), Z(h.eye.z - Math.cos(h.yaw) * 0.7)); g.stroke();
    dot(h.eye.x, h.eye.z, 2, '#a0ffb0');
  }
  const ITEM_COL: Record<string, string> = { fuse: '#ffd400', keycard: '#30e0ff', manager_key: '#ffa040', fuel_can: '#ff6020', battery: '#b0b0ff', note: '#ffffff', room_key: '#ff40ff' };
  for (const it of L.items) dot(it.pos.x, it.pos.z, 4.5, ITEM_COL[it.kind] ?? '#fff');
  for (const t of L.shotTargets) if (t.kind === 'monster_spawn') dot(t.pos.x, t.pos.z, 4, '#ff9020');
  for (const sp of L.spawn.players) dot(sp.x, sp.z, 4, '#ffffff');
  dot(L.spawn.monster.x, L.spawn.monster.z, 6, '#ff2020');
  dot(L.panel.pos.x, L.panel.pos.z, 6, '#ff30ff');
  dot(L.exit.outside.x, L.exit.outside.z, 6, '#22ff66');
  // room labels
  g.font = `${Math.max(9, px * 0.45)}px monospace`;
  g.fillStyle = '#f0f0e0';
  g.textAlign = 'center';
  for (const r of L.rooms) {
    if (r.id === 'corridor') continue;
    const cx = r.cells.reduce((a, c) => a + c[0] + 0.5, 0) / r.cells.length * C, cz = r.cells.reduce((a, c) => a + c[1] + 0.5, 0) / r.cells.length * C;
    g.fillText(r.number ?? r.id, X(cx), Z(cz));
  }
  g.textAlign = 'left';
  g.font = '14px monospace';
  g.fillStyle = '#ffffff';
  g.fillText(`${L.floor} seed ${L.seed}  ${L.w}x${L.h} cells  rooms ${L.rooms.length}  props ${L.props.length}  hides ${L.hideSpots.length}  items ${L.items.map((i) => i.kind).filter((k) => k !== 'battery' && k !== 'note').join(',')}  panel ${L.panel.kind}`, 6, 18);
}

function propBoxesLocal(kind: string): number[][] {
  const c = (PROPS.props as Record<string, { size: number[]; placement: string; col?: number[][] }>)[kind];
  if (!c) return [];
  if (c.col) return c.col.length ? c.col : [];
  const [sx, sy, sz] = c.size;
  return c.placement === 'wall' ? [[-sx / 2, 0, 0, sx / 2, sy, sz]] : c.placement === 'ceiling' ? [] : [[-sx / 2, 0, -sz / 2, sx / 2, sy, sz / 2]];
}
