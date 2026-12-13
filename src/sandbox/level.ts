// Level viewer sandbox: sandbox/level.html?seed=N[&q=low|medium|high][&cam=spawn|x,y,z,yaw,pitch][&fly=1][&pool=4]
//   [&shadows=0|1][&precompile=0|1][&fog=game|<density>]
// Builds generateLevel + CollisionWorld + buildLevelView, a temporary flashlight with shadow, and a tiny fixed light
// pool on the nearest working fixtures (stand-in for render/lights.ts). Walk mode collides like the player.
// Playwright hooks on window.__LV (ready flag, setCamera, info, scare, scares, minY, walkBench).
import * as THREE from 'three';
import { QUALITY, TUNING, type QualityId } from '../core/config';
import { CollisionWorld } from '../level/collision';
import { generateLevel } from '../level/generator';
import { NavGrid } from '../level/navgrid';
import type { Vec3 } from '../sim/types';
import { buildLevelView, type FixtureInfo, type LevelView } from '../level/view';
import type { LevelLayout } from '../level/layout';

const params = new URLSearchParams(location.search);
const seed = Number(params.get('seed') ?? 1) >>> 0;
const qid = (params.get('q') ?? 'medium') as QualityId;
const quality = QUALITY[qid] ?? QUALITY.medium;
const poolN = Number(params.get('pool') ?? 4);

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
  layout = generateLevel('lobby', s);
  const t1 = performance.now();
  collision = CollisionWorld.fromLayout(layout);
  nav = NavGrid.fromLayout(layout, collision);
  if (view) { view.dispose(); }
  view = await buildLevelView(layout, { renderer, quality, onProgress: (f) => { hud.textContent = `loading ${(f * 100).toFixed(0)}%`; } });
  scene.add(view.root);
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
  if (e.code === 'KeyN') location.search = `?seed=${seed + 1}&q=${qid}`;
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
  if (!LV.ready) return;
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
  scare(kind: string, id?: string): void { view.playScare(kind, id); },
  door(id: string, open: boolean): void { view.setDoor({ id, open, locked: false, by: null }); },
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
  renderOnce(): void { assignPool(); view.update(0, performance.now() / 1000, camera); camera.rotation.set(pitch, yaw, 0); renderer.render(scene, camera); },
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
