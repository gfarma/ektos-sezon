// Render sandbox (owner: render). A deterministic dark hotel corridor to tune and verify the render stack:
// flashlight + cookie, light pool with dying fluorescents, fog/dust/shafts, camcorder night vision with a CAM_ONLY
// anomaly and the Clerk's camcorder-only face, monster proximity, hunter vision, downed, flashes, quality presets.
//
// URL params (all optional):
//   q=low|medium|high|auto   cam=1 (camcorder raised)   nv=0 (plain camcorder)   bat=0..1 (camcorder battery)
//   prox=0..1   hunter=1   downed=1   flash=catch|static|scare   ft=0..1 (fraction of the flash left)
//   t=<seconds> frozen time (deterministic frame)   fl=0 (flashlight off)   ff=0..1 (flashlight flicker)
//   fb=0..1 (flashlight battery)   gamma=<g>   view=corridor|monster|catch   label=0   camonly=0 (hide CAM_ONLY objects)
//   plant=world (planted violation: CAM_ONLY objects moved to WORLD)
//   tuning: tm=agx|aces  exp=<exposure>  shadow=vsm  ao=0|1  vol=0|1
// window.__RS exposes the state and measurement hooks for Playwright.
import * as THREE from 'three';
import { KIT, QUALITY, type QualityId, type QualityPreset } from '../core/config';
import { Rng } from '../core/rng';
import type { LightMode } from '../sim/types';
import { createRenderContext, detectQualityDetailed, qualityIdOf, rendererName } from '../render/renderer';
import { PostChain, type FlashKind } from '../render/post';
import { LightPool, type FixtureLike } from '../render/lights';
import { Atmosphere } from '../render/atmosphere';
import { LAYER, setLayer, cameraModeOf } from '../render/layers';
import { fixtureFlicker, flickerSeed } from '../render/flicker';

const params = new URLSearchParams(location.search);
const num = (k: string, d: number): number => (params.has(k) ? Number(params.get(k)) : d);
const flag = (k: string, d: boolean): boolean => (params.has(k) ? params.get(k) !== '0' : d);

// ───────────────────────────── procedural sandbox textures (stand-ins; real ones come from materials.ts) ──────────

function canvasTex(size: number, seed: number, paint: (g: CanvasRenderingContext2D, r: Rng, n: number) => void, repeat: [number, number]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  paint(g, new Rng(seed), size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat[0], repeat[1]);
  t.anisotropy = 4;
  return t;
}

function stains(g: CanvasRenderingContext2D, r: Rng, n: number, count: number, rgba: string): void {
  for (let i = 0; i < count; i++) {
    const x = r.float(0, n), y = r.float(0, n), rad = r.float(n * 0.03, n * 0.18);
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, rgba);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr;
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
}

function noise(g: CanvasRenderingContext2D, r: Rng, n: number, amp: number): void {
  const img = g.getImageData(0, 0, n, n);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = (r.next() - 0.5) * amp;
    img.data[i] += v; img.data[i + 1] += v; img.data[i + 2] += v;
  }
  g.putImageData(img, 0, 0);
}

const TEX = {
  wallpaper: canvasTex(512, 11, (g, r, n) => {
    g.fillStyle = '#8c8068'; g.fillRect(0, 0, n, n);
    for (let x = 0; x < n; x += 32) { g.fillStyle = 'rgba(255,240,210,0.06)'; g.fillRect(x, 0, 12, n); g.fillStyle = 'rgba(60,40,20,0.08)'; g.fillRect(x + 14, 0, 2, n); }
    stains(g, r, n, 14, 'rgba(70,50,25,0.25)');
    noise(g, r, n, 18);
  }, [2, 1]),
  wainscot: canvasTex(256, 12, (g, r, n) => {
    g.fillStyle = '#3b2a1e'; g.fillRect(0, 0, n, n);
    for (let y = 0; y < n; y += 3) { g.fillStyle = `rgba(0,0,0,${r.float(0, 0.12)})`; g.fillRect(0, y, n, 2); }
    noise(g, r, n, 10);
  }, [4, 1]),
  carpet: canvasTex(512, 13, (g, r, n) => {
    g.fillStyle = '#4a201b'; g.fillRect(0, 0, n, n);
    g.strokeStyle = 'rgba(160,110,50,0.25)'; g.lineWidth = 3;
    for (let i = -n; i < n * 2; i += 64) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i + n, n); g.stroke(); g.beginPath(); g.moveTo(i + n, 0); g.lineTo(i, n); g.stroke(); }
    stains(g, r, n, 10, 'rgba(20,10,5,0.35)');
    noise(g, r, n, 26);
  }, [1, 6]),
  ceiling: canvasTex(256, 14, (g, r, n) => {
    g.fillStyle = '#979288'; g.fillRect(0, 0, n, n);
    stains(g, r, n, 8, 'rgba(90,70,40,0.3)');
    noise(g, r, n, 12);
  }, [1, 6]),
};

// ───────────────────────────── scene ─────────────────────────────

const CELL = KIT.cell;
const WALL_H = KIT.wallH;
const HALF = CELL / 2;
const LEN = 28;

function std(o: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0, ...o });
}

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
scene.add(new THREE.HemisphereLight(0x1c2230, 0x080604, 0.035));

const corridor = new THREE.Group();
scene.add(corridor);
function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, ry = 0, rx = 0): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, 0);
  m.castShadow = true;
  m.receiveShadow = true;
  corridor.add(m);
  return m;
}
const zMid = 2 - LEN / 2;
const floorTex = TEX.carpet.clone(); floorTex.repeat.set(1, LEN / CELL);
mesh(new THREE.PlaneGeometry(CELL, LEN), std({ map: floorTex, roughness: 0.95 }), 0, 0, zMid, 0, -Math.PI / 2).castShadow = false;
const ceilTex = TEX.ceiling.clone(); ceilTex.repeat.set(1, LEN / CELL);
mesh(new THREE.PlaneGeometry(CELL, LEN), std({ map: ceilTex }), 0, WALL_H, zMid, 0, Math.PI / 2).castShadow = false;
const wainH = 0.9;
for (const side of [-1, 1]) {
  const wp = TEX.wallpaper.clone(); wp.repeat.set(LEN / 1.6, 1);
  mesh(new THREE.PlaneGeometry(LEN, WALL_H - wainH), std({ map: wp }), side * HALF, wainH + (WALL_H - wainH) / 2, zMid, -side * Math.PI / 2);
  const ws = TEX.wainscot.clone(); ws.repeat.set(LEN / 1.2, 1);
  mesh(new THREE.PlaneGeometry(LEN, wainH), std({ map: ws, roughness: 0.6 }), side * HALF, wainH / 2, zMid, -side * Math.PI / 2);
  mesh(new THREE.BoxGeometry(0.04, 0.06, LEN), std({ color: 0x2a1d14, roughness: 0.5 }), side * (HALF - 0.02), wainH, zMid);
}
// end walls
mesh(new THREE.PlaneGeometry(CELL, WALL_H), std({ map: TEX.wallpaper }), 0, WALL_H / 2, 2 - LEN);
mesh(new THREE.PlaneGeometry(CELL, WALL_H), std({ map: TEX.wallpaper }), 0, WALL_H / 2, 2, Math.PI);
// doors: dark slabs + frames, alternating sides
const doorMat = std({ color: 0x2b1e16, roughness: 0.55 });
const frameMat = std({ color: 0x1d140e, roughness: 0.5 });
const plateMat = std({ color: 0x8a7444, roughness: 0.35, metalness: 0.8 });
for (let i = 0; i < 5; i++) {
  const side = i % 2 === 0 ? 1 : -1;
  const z = -2.5 - i * 5;
  const x = side * (HALF - 0.025);
  mesh(new THREE.BoxGeometry(0.05, KIT.doorH, KIT.doorW), doorMat, x, KIT.doorH / 2, z);
  mesh(new THREE.BoxGeometry(0.07, 0.08, KIT.doorW + 0.16), frameMat, side * (HALF - 0.035), KIT.doorH + 0.04, z);
  for (const dz of [-1, 1]) mesh(new THREE.BoxGeometry(0.07, KIT.doorH, 0.08), frameMat, side * (HALF - 0.035), KIT.doorH / 2, z + dz * (KIT.doorW / 2 + 0.04));
  mesh(new THREE.BoxGeometry(0.02, 0.1, 0.16), plateMat, side * (HALF - 0.06), 1.6, z);
}
// props
const propMat = std({ color: 0x5d5a52, roughness: 0.7, metalness: 0.2 });
const linen = std({ color: 0xb9b2a2, roughness: 0.95 });
mesh(new THREE.BoxGeometry(0.55, 0.85, 1.0), propMat, -0.78, 0.425, -4.2);
mesh(new THREE.BoxGeometry(0.5, 0.25, 0.9), linen, -0.78, 0.97, -4.2);
mesh(new THREE.BoxGeometry(0.45, 0.45, 0.45), std({ color: 0x3a2b20 }), 0.85, 0.225, -14.5, 0.4);
mesh(new THREE.BoxGeometry(0.45, 0.06, 0.45), std({ color: 0x3a2b20 }), 0.6, 0.03, -16.0, 1.1);
mesh(new THREE.BoxGeometry(0.03, 0.6, 0.45), std({ color: 0x6b5a3a, roughness: 0.4 }), -HALF + 0.03, 1.55, -8.6);

// Fixtures: ceiling fluorescent tubes. The emissive tube and the pool light read the SAME fixtureFlicker().
const fixtureModes: LightMode[] = ['dying', 'flicker', 'off', 'on', 'flicker', 'on'];
const fixtures: FixtureLike[] = [];
const tubes: Array<{ mat: THREE.MeshStandardMaterial; f: FixtureLike; seed: number }> = [];
const tubeGeo = new THREE.BoxGeometry(0.12, 0.05, 1.2);
const housingMat = std({ color: 0x77736a, roughness: 0.6, metalness: 0.3 });
fixtureModes.forEach((mode, i) => {
  const z = -1.5 - i * 4.8;
  const f: FixtureLike = { id: `light:${i}`, pos: { x: 0, y: WALL_H - 0.12, z }, color: 0xdfe8ff, intensity: 9, range: 7, mode, kind: 'fluo' };
  fixtures.push(f);
  const mat = std({ color: 0xcfd6dd, emissive: new THREE.Color(0xdfe8ff), emissiveIntensity: 0, roughness: 0.3 });
  const tube = mesh(tubeGeo, mat, 0, WALL_H - 0.05, z);
  tube.castShadow = false;
  mesh(new THREE.BoxGeometry(0.22, 0.03, 1.3), housingMat, 0, WALL_H - 0.015, z).castShadow = false;
  tubes.push({ mat, f, seed: flickerSeed(f.id) });
});
// exit sign at the far end (green emissive: bloom test)
const exitMat = std({ color: 0x0b2a12, emissive: new THREE.Color(0x22ff66), emissiveIntensity: 4.5 });
mesh(new THREE.BoxGeometry(0.5, 0.18, 0.04), exitMat, 0, 2.45, 2 - LEN + 0.04).castShadow = false;

// The Clerk stand-in: tall, thin, dark uniform; long neck and arms; pale head.
const clerk = new THREE.Group();
const MON = { x: -0.3, z: -6.0 };
clerk.position.set(MON.x, 0, MON.z);
scene.add(clerk);
const uniform = std({ color: 0x14161c, roughness: 0.8 });
const skin = std({ color: 0xb9ab98, roughness: 0.6 });
function part(geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = true;
  clerk.add(m);
  return m;
}
for (const s of [-1, 1]) part(new THREE.BoxGeometry(0.13, 0.98, 0.16), uniform, s * 0.1, 0.49, 0);
part(new THREE.BoxGeometry(0.4, 0.66, 0.22), uniform, 0, 1.31, 0);
part(new THREE.CylinderGeometry(0.045, 0.055, 0.24, 10), skin, 0, 1.75, 0.01);
const head = part(new THREE.SphereGeometry(0.11, 20, 14), skin, 0, 1.93, 0.02);
head.scale.set(0.95, 1.18, 1.0);
for (const s of [-1, 1]) part(new THREE.BoxGeometry(0.08, 0.9, 0.09), uniform, s * 0.25, 1.15, 0.0).rotation.z = s * 0.04;
for (const s of [-1, 1]) part(new THREE.BoxGeometry(0.07, 0.14, 0.05), skin, s * 0.27, 0.65, 0.0);
// Normal face (EYE_ONLY): small dark eyes and a too-wide, fixed smile.
const faceEye = new THREE.Group();
const dark = new THREE.MeshBasicMaterial({ color: 0x050505 });
for (const s of [-1, 1]) { const e = new THREE.Mesh(new THREE.SphereGeometry(0.014, 8, 6), dark); e.position.set(s * 0.037, 1.955, 0.122); faceEye.add(e); }
const smile = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.009, 0.012), dark); smile.position.set(0, 1.885, 0.128); faceEye.add(smile);
clerk.add(faceEye);
setLayer(faceEye, LAYER.EYE_ONLY);
// Wrong face (CAM_ONLY): pale, stretched, black sockets, open mouth.
const camOnly: THREE.Object3D[] = [];
const faceCam = new THREE.Group();
const pale = std({ color: 0xe6e1d6, roughness: 0.5 });
const wf = new THREE.Mesh(new THREE.SphereGeometry(0.115, 20, 14), pale); wf.scale.set(0.9, 1.35, 0.55); wf.position.set(0, 1.92, 0.07); faceCam.add(wf);
for (const s of [-1, 1]) { const e = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), dark); e.scale.set(1, 1.5, 0.5); e.position.set(s * 0.04, 1.97, 0.125); faceCam.add(e); }
const mouth = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), dark); mouth.scale.set(1.3, 1.9, 0.4); mouth.position.set(0, 1.84, 0.127); faceCam.add(mouth);
clerk.add(faceCam);
camOnly.push(faceCam);
// Standing figure anomaly (CAM_ONLY) further down the corridor.
const figure = new THREE.Group();
figure.position.set(0.72, 0, -10.6);
const figMat = std({ color: 0xd9d4c8, roughness: 0.7 });
const fb = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 1.1, 6, 12), figMat); fb.position.y = 0.17 + 0.55 + 0.02; figure.add(fb);
const fh = new THREE.Mesh(new THREE.SphereGeometry(0.12, 14, 10), figMat); fh.position.y = 1.62; figure.add(fh);
figure.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
scene.add(figure);
camOnly.push(figure);
const planted = params.get('plant') === 'world';
for (const o of camOnly) setLayer(o, planted ? LAYER.WORLD : LAYER.CAM_ONLY);
const showCamOnly = flag('camonly', true);
for (const o of camOnly) o.visible = showCamOnly;

// ───────────────────────────── render stack ─────────────────────────────

const qParam = params.get('q') ?? 'medium';
const app = document.getElementById('app')!;
let startQ: QualityPreset = qParam === 'low' || qParam === 'high' ? QUALITY[qParam] : QUALITY.medium;
// Measurement overrides (tuning only): vol=0|1 forces volumetric cones/shafts; ao=0|1 forces SSAO (see below).
if (params.has('vol')) startQ = { ...startQ, lightShafts: flag('vol', false) };
const rc = createRenderContext(app, startQ);
if (params.get('shadow') === 'vsm') rc.renderer.shadowMap.type = THREE.VSMShadowMap;
const camera = new THREE.PerspectiveCamera(72, 1, 0.05, 60);
const view = params.get('view') ?? 'corridor';
const hunter = flag('hunter', false);
function placeCamera(): void {
  if (view === 'catch') {
    camera.position.set(MON.x + 0.03, 1.84, MON.z + 0.68); // lifted to the face: the catch close-up
    camera.lookAt(MON.x, 1.92, MON.z);
  } else if (view === 'monster' || hunter) {
    camera.position.set(MON.x + 0.05, 1.95, MON.z + 0.3); // the monster's own eyes, looking back up the corridor
    camera.lookAt(0.2, 1.3, 1.5);
  } else {
    camera.position.set(0.05, 1.62, 0.8);
    camera.lookAt(0.15, 1.3, -8.0);
  }
}
placeCamera();
scene.add(camera);
const pool = new LightPool(scene, rc.quality);
pool.attachToCamera(camera);
if (view === 'catch') {
  // Catch close-up: the victim's flashlight swings up onto the face (aim in camera space toward the head).
  const o = { x: 0.2, y: -0.22, z: -0.1 };
  camera.updateMatrixWorld();
  const head = camera.worldToLocal(new THREE.Vector3(MON.x, 1.8, MON.z)); // beam under the face: classic under-lighting
  pool.local.attachTo(camera, o, { x: head.x - o.x, y: head.y - o.y, z: head.z - o.z });
}
pool.setFixtures(fixtures);
const atmo = new Atmosphere(scene, rc.quality);
atmo.setSpotlights(pool.local.light, pool.ir);
atmo.setFixtures(fixtures);
const post = new PostChain(rc, scene, camera);
if (params.has('ao')) post.setAOOverride(flag('ao', false));
if (params.get('tm') === 'agx' || params.get('tm') === 'aces') post.setToneMapping(params.get('tm') as 'agx' | 'aces');
if (params.has('exp')) rc.renderer.toneMappingExposure = num('exp', 1);
rc.onChange((what) => { if (what === 'quality') { pool.setQuality(rc.quality); atmo.setQuality(rc.quality); } });

// A survivor's flashlight for the hunter view (remote slot 0), standing at the corridor start.
const survivor = new THREE.Object3D();
survivor.position.set(0.3, 1.35, 0.5);
survivor.lookAt(-1.25, 1.1, 1.9); // lights the far end wall, ~7.7 m from the hunter: beyond the depth fade
scene.add(survivor);
pool.remote(0).attachTo(survivor, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
pool.remote(0).setOn(hunter);

const state = {
  cam: flag('cam', false), nv: flag('nv', true), bat: num('bat', 1),
  prox: num('prox', 0), hunter, downed: flag('downed', false),
  fl: flag('fl', !hunter), ff: num('ff', 0), fb: num('fb', 1), gamma: num('gamma', 1),
};
const frozen = params.has('t');
let time = frozen ? num('t', 0) : 0;

function applyState(): void {
  post.setCamcorder({ on: state.cam, battery: state.bat, nightVision: state.nv });
  // Camcorder NV: the IR illuminator. Hunt mode: the same IR spot is the monster player's dark sight (the
  // depth fade in HunterVisionEffect limits it to the short sharp range).
  pool.setIR((state.cam && state.nv) || state.hunter);
  post.setProximity(state.prox);
  post.setHunterVision(state.hunter);
  post.setDowned(state.downed);
  post.setBrightness(state.gamma);
  pool.local.setOn(state.fl);
  pool.local.setFlicker(state.ff);
  pool.local.setBattery(state.fb);
}
applyState();
post.settle();
const flashKind = params.get('flash') as FlashKind | null;
function fireFlash(): void {
  if (!flashKind) return;
  const dur = 1.0;
  post.flash(flashKind, dur, dur * (1 - num('ft', 1))); // ft = fraction of the flash still to come
}
fireFlash();

const gpu = rendererName(rc.renderer);
const qid = (): string => qualityIdOf(rc.quality) ?? `${qParam}*`;
const label = document.getElementById('label')!;
if (!flag('label', true)) label.style.display = 'none';
function updateLabel(): void {
  label.textContent = `shadow=${rc.renderer.shadowMap.type === THREE.VSMShadowMap ? 'vsm' : 'pcf'} ao=${params.get('ao') ?? 'cfg'} tm=${params.get('tm') ?? 'cfg'} exp=${rc.renderer.toneMappingExposure} q=${qid()} mode=${cameraModeOf(camera)}${state.cam ? (state.nv ? ' NV' : ' plain') : ''} prox=${state.prox} hunter=${state.hunter ? 1 : 0} downed=${state.downed ? 1 : 0} flash=${flashKind ?? '-'} t=${time.toFixed(2)}${frozen ? ' (frozen)' : ''} camonly=${showCamOnly ? 1 : 0}${planted ? ' PLANTED' : ''}\n${gpu}`;
}

// ───────────────────────────── frame loop + measurement ─────────────────────────────

interface Sampler { until: number; intervals: number[]; work: number[]; calls: number[]; tris: number[]; programs: number[]; sync: boolean; resolve: (r: unknown) => void }
let sampler: Sampler | null = null;
let toggle: { periodS: number; next: number; flips: number } | null = null;
let last = performance.now();
let frames = 0;

function stats(a: number[]): { mean: number; p50: number; p95: number; p99: number; max: number; n: number } {
  if (a.length === 0) return { mean: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, n: 0 };
  const s = [...a].sort((x, y) => x - y);
  const q = (f: number): number => s[Math.min(s.length - 1, Math.floor(s.length * f))];
  return { mean: a.reduce((x, y) => x + y, 0) / a.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1], n: a.length };
}
const px = new Uint8Array(4);

function frame(): void {
  const now = performance.now();
  const rawDt = (now - last) / 1000;
  last = now;
  const dt = frozen ? 0 : Math.min(rawDt, 0.1);
  if (!frozen) time += dt;
  if (toggle && time >= toggle.next) {
    toggle.next = time + toggle.periodS;
    toggle.flips++;
    state.cam = !state.cam;
    applyState();
  }
  const w0 = performance.now();
  for (const t of tubes) t.mat.emissiveIntensity = 5.5 * fixtureFlicker(t.seed, t.f.mode, time);
  pool.update(dt, camera.position, time);
  atmo.update(dt, camera, state.fl, time);
  if (frozen) post.setTime(time);
  post.render(dt);
  if (sampler?.sync) {
    const gl = rc.renderer.getContext();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  }
  const w1 = performance.now();
  frames++;
  if (sampler) {
    sampler.intervals.push(rawDt * 1000);
    sampler.work.push(w1 - w0);
    sampler.calls.push(rc.renderer.info.render.calls);
    sampler.tris.push(rc.renderer.info.render.triangles);
    sampler.programs.push(rc.renderer.info.programs?.length ?? 0);
    if (now >= sampler.until) {
      const s = sampler;
      sampler = null;
      // The first frames of a window absorb the GPU backlog queued before it (measured: 0.4–1 s when sync starts).
      const skip = 3;
      s.resolve({
        frameMs: stats(s.intervals.slice(skip)), workMs: stats(s.work.slice(skip)), calls: stats(s.calls), triangles: stats(s.tris),
        programs: { first: s.programs[0], last: s.programs[s.programs.length - 1], min: Math.min(...s.programs), max: Math.max(...s.programs) },
        toggles: toggle?.flips ?? 0,
        spikes: s.work.map((w, i) => [i, Math.round(w)]).filter(([i, w]) => i >= skip && w > 30).slice(0, 10),
      });
    }
  }
  updateLabel();
}

const prewarmPrograms = post.prewarm();
rc.renderer.setAnimationLoop(frame);
let detected: unknown = null;
if (qParam === 'auto') {
  void detectQualityDetailed(rc.renderer).then((d) => { detected = d; rc.setQuality(QUALITY[d.id]); });
}

declare global { interface Window { __RS: unknown } }
window.__RS = {
  ready: true,
  gpu,
  quality: qid,
  prewarmPrograms,
  frames: () => frames,
  programs: () => rc.renderer.info.programs?.length ?? 0,
  info: () => ({ ...rc.renderer.info.render, programs: rc.renderer.info.programs?.length ?? 0, geometries: rc.renderer.info.memory.geometries, textures: rc.renderer.info.memory.textures }),
  drawingBuffer: () => { const v = new THREE.Vector2(); rc.renderer.getDrawingBufferSize(v); return { w: v.x, h: v.y, css: { w: rc.width, h: rc.height } }; },
  lights: () => pool.lights().length,
  cookieStats: () => {
    const img = pool.local.light.map?.image as HTMLCanvasElement | undefined;
    if (!img || !(img instanceof HTMLCanvasElement)) return null;
    const d = img.getContext('2d')!.getImageData(0, 0, img.width, img.height).data;
    let sum = 0; for (let i = 0; i < d.length; i += 4) sum += d[i + 1];
    const c = (img.height / 2) * img.width * 4 + (img.width / 2) * 4;
    return { w: img.width, mean: sum / (d.length / 4), centre: d[c + 1], url: img.toDataURL('image/png') };
  },
  debugLight: () => {
    const l = pool.local.light;
    const wp = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld);
    const tp = new THREE.Vector3().setFromMatrixPosition(l.target.matrixWorld);
    return { intensity: l.intensity, pos: wp.toArray(), target: tp.toArray(), angle: l.angle, map: !!l.map, castShadow: l.castShadow, shadowMap: l.shadow.map ? l.shadow.map.width : null, autoUpdate: l.shadow.autoUpdate, level: pool.local.level, ir: pool.ir.intensity };
  },
  sceneLights: () => { let n = 0; scene.traverse((o) => { if ((o as THREE.Light).isLight) n++; }); return n; },
  assignment: () => pool.assignment(),
  cameraMode: () => cameraModeOf(camera),
  set: (p: Partial<typeof state>) => { Object.assign(state, p); applyState(); },
  setQuality: (id: QualityId) => { rc.setQuality(QUALITY[id]); },
  flash: (k: FlashKind, s: number) => post.flash(k, s),
  /** Sample `seconds` of frames: rAF interval, CPU work, draw calls, triangles, program counts. sync=true adds a 1-px readback per frame. */
  sample: (seconds: number, sync = false) => new Promise((resolve) => { sampler = { until: performance.now() + seconds * 1000, intervals: [], work: [], calls: [], tris: [], programs: [], sync, resolve }; }),
  /** Toggle the camcorder every periodS seconds (program-stability test). */
  autoToggle: (periodS: number) => { toggle = { periodS, next: time + periodS, flips: 0 }; },
  stopToggle: () => { toggle = null; },
  /** PLANTED VIOLATION for the program-stability check: adds a light mid-round (must raise the program count). */
  plantLight: () => { const p = new THREE.PointLight(0xffffff, 1, 3); p.position.set(0, 2, -3); scene.add(p); },
  detect: (forceBench = false) => detectQualityDetailed(rc.renderer, { forceBench }),
  detected: () => detected,
  flickerTrace: (id: number, seconds: number, hz: number) => {
    const t = tubes[id];
    const out: number[] = [];
    for (let i = 0; i < seconds * hz; i++) out.push(fixtureFlicker(t.seed, t.f.mode, i / hz));
    return { mode: t.f.mode, values: out };
  },
};
