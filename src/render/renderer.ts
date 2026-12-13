// WebGLRenderer creation, quality application (render scale, shadows), and quality auto-detection.
//
// Decisions (measured, see the render workstream report):
// - Tone mapping is done in post (PostChain, ToneMappingEffect). The composer renders the scene into HalfFloat
//   targets, where three.js never applies renderer.toneMapping, so renderer.toneMapping stays NoToneMapping and the
//   ONLY tone curve is the one in post. Exposure = renderer.toneMappingExposure (read by the post tone mapper).
// - Antialiasing: rendering goes to composer targets, so the canvas' own MSAA would only smooth the final
//   full-screen triangle. quality.antialias therefore turns on composer multisampling (render.json msaaSamples);
//   the canvas is created with antialias: false.
// - renderScale: drawing buffer = CSS size × min(devicePixelRatio, maxPixelRatio) × renderScale; the canvas keeps its
//   CSS size and the browser upscales (bilinear).
import * as THREE from 'three';
import { QUALITY, type QualityId, type QualityPreset } from '../core/config';
import RCFG from './render.json';

export interface RenderContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;
  /** Current preset (QUALITY.low / .medium / .high object). */
  readonly quality: QualityPreset;
  /** CSS pixel size of the canvas. */
  readonly width: number;
  readonly height: number;
  setQuality(q: QualityPreset): void;
  resize(): void;
  /** Called after setQuality() or a size change. Returns an unsubscribe function. */
  onChange(fn: (what: 'quality' | 'resize') => void): () => void;
  dispose(): void;
}

export function qualityIdOf(q: QualityPreset): QualityId | null {
  for (const id of ['low', 'medium', 'high'] as const) if (QUALITY[id] === q) return id;
  return null;
}

export function shadowTypeFromConfig(): THREE.ShadowMapType {
  return RCFG.renderer.shadowType === 'vsm' ? THREE.VSMShadowMap : THREE.PCFShadowMap;
}

export function createRenderContext(container: HTMLElement, quality: QualityPreset): RenderContext {
  const renderer = new THREE.WebGLRenderer({
    powerPreference: 'high-performance',
    antialias: false,
    alpha: false,
    stencil: false,
    depth: true,
    preserveDrawingBuffer: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = RCFG.renderer.exposure;
  renderer.setClearColor(new THREE.Color(RCFG.renderer.clearColor), 1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = shadowTypeFromConfig();
  // renderer.info.autoReset stays true (other renders - the quality benchmark, menus - reset per call as usual);
  // PostChain.render() suspends it while the composer runs so info reports the whole game frame.

  const canvas = renderer.domElement;
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  container.appendChild(canvas);

  const listeners = new Set<(what: 'quality' | 'resize') => void>();
  const emit = (what: 'quality' | 'resize'): void => { for (const fn of [...listeners]) fn(what); };

  const ctx = {
    renderer,
    canvas,
    quality,
    width: 1,
    height: 1,
    setQuality(q: QualityPreset): void {
      ctx.quality = q;
      applySize();
      emit('quality');
    },
    resize(): void {
      applySize();
      emit('resize');
    },
    onChange(fn: (what: 'quality' | 'resize') => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose(): void {
      ro?.disconnect();
      listeners.clear();
      renderer.dispose();
      canvas.remove();
    },
  };

  function applySize(): void {
    const w = Math.max(1, container.clientWidth || window.innerWidth);
    const h = Math.max(1, container.clientHeight || window.innerHeight);
    const pr = Math.min(window.devicePixelRatio || 1, ctx.quality.maxPixelRatio) * ctx.quality.renderScale;
    ctx.width = w;
    ctx.height = h;
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false); // CSS size stays 100% of the container: the browser upscales the buffer
  }

  applySize();
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => ctx.resize()) : null;
  ro?.observe(container);
  return ctx as RenderContext;
}

/** The unmasked GPU string (WEBGL_debug_renderer_info), or the masked one if the extension is blocked. */
export function rendererName(renderer: THREE.WebGLRenderer): string {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
}

export interface QualityDetection {
  id: QualityId;
  gpu: string;
  /** Median synchronised frame time of the micro-benchmark (ms), NaN if it did not run. */
  benchMs: number;
  /** Frames measured. */
  frames: number;
  reason: string;
}

/** Returns the preset id only (API contract). Use detectQualityDetailed() for the evidence. */
export async function detectQuality(renderer: THREE.WebGLRenderer): Promise<QualityId> {
  return (await detectQualityDetailed(renderer)).id;
}

/** `forceBench` runs (and reports) the micro-benchmark even when the GPU string already decides (evidence only). */
export async function detectQualityDetailed(renderer: THREE.WebGLRenderer, opts: { forceBench?: boolean } = {}): Promise<QualityDetection> {
  const a = QUALITY.autodetect;
  const gpu = rendererName(renderer);
  const matches = (list: string[]): boolean => list.some((re) => new RegExp(re, 'i').test(gpu));
  if (matches(a.lowIfRendererMatches)) {
    const b = opts.forceBench ? await microBenchmark(renderer, a.benchmarkMs) : { ms: NaN, frames: 0 };
    return { id: 'low', gpu, benchMs: b.ms, frames: b.frames, reason: 'renderer matches low list' };
  }
  const { ms, frames } = await microBenchmark(renderer, a.benchmarkMs);
  let id: QualityId;
  let reason: string;
  if (ms > a.lowIfFrameMsAbove) { id = 'low'; reason = `bench ${ms.toFixed(2)} ms > ${a.lowIfFrameMsAbove}`; }
  else if (matches(a.highIfRendererMatches)) { id = 'high'; reason = 'renderer matches high list and bench is not slow'; }
  else if (ms < a.highIfFrameMsBelow) { id = 'high'; reason = `bench ${ms.toFixed(2)} ms < ${a.highIfFrameMsBelow}`; }
  else { id = 'medium'; reason = `bench ${ms.toFixed(2)} ms`; }
  return { id, gpu, benchMs: ms, frames, reason };
}

/**
 * Renders a small game-like scene (lit boxes, a shadowed spotlight, point lights, fog) offscreen at bench size
 * for `budgetMs`, synchronising every frame with a 1-pixel readback so the time includes the GPU work.
 * Leaves the renderer's target and state as it found them and frees everything it created.
 */
async function microBenchmark(renderer: THREE.WebGLRenderer, budgetMs: number): Promise<{ ms: number; frames: number }> {
  const b = RCFG.bench;
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x020203, QUALITY.medium.fogDensity);
  const mat = new THREE.MeshStandardMaterial({ color: 0x8a7f70, roughness: 0.85, metalness: 0 });
  const geo = new THREE.BoxGeometry(1, 1, 1, 4, 4, 4);
  const mesh = new THREE.InstancedMesh(geo, mat, b.boxes);
  const m = new THREE.Matrix4();
  let seed = 12345;
  const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < b.boxes; i++) {
    m.compose(
      new THREE.Vector3((rnd() - 0.5) * 10, rnd() * 2.5, -rnd() * 20),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rnd(), rnd(), 0)),
      new THREE.Vector3(0.4 + rnd(), 0.4 + rnd(), 0.4 + rnd()),
    );
    mesh.setMatrixAt(i, m);
  }
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  // An enclosing room so every pixel is lit, fogged and shadow-tested (a game frame has no empty background).
  const roomMat = new THREE.MeshStandardMaterial({ color: 0x8c8068, roughness: 0.8, metalness: 0, side: THREE.BackSide });
  const roomGeo = new THREE.BoxGeometry(6, 2.8, 26, 8, 4, 32);
  const room = new THREE.Mesh(roomGeo, roomMat);
  room.position.set(0, 1.4, -9);
  room.receiveShadow = true;
  scene.add(room);
  const spot = new THREE.SpotLight(0xffffff, 30, 20, 0.45, 0.5, 2);
  spot.castShadow = true;
  spot.shadow.mapSize.set(QUALITY.medium.shadowMap, QUALITY.medium.shadowMap);
  spot.position.set(0, 1.6, 2);
  spot.target.position.set(0, 1, -5);
  scene.add(spot, spot.target);
  for (let i = 0; i < b.pointLights; i++) {
    const p = new THREE.PointLight(0xfff0e0, 8, 6, 2);
    p.position.set((i % 2) * 2 - 1, 2.5, -i * 3);
    scene.add(p);
  }
  // The game's light set: 4 flashlights (1 shadowed) + the camcorder IR spot.
  const spots: THREE.SpotLight[] = [];
  for (let i = 0; i < b.extraSpots; i++) {
    const sp = new THREE.SpotLight(0xffffff, 10, 14, 0.6, 0.5, 2);
    sp.position.set(i - 1.5, 1.5, 1);
    sp.target.position.set(i - 1.5, 1, -8);
    scene.add(sp, sp.target);
    spots.push(sp);
  }
  const cam = new THREE.PerspectiveCamera(70, b.width / b.height, 0.05, 60);
  cam.position.set(0, 1.6, 3);
  const rt = new THREE.WebGLRenderTarget(b.width, b.height, { type: THREE.HalfFloatType });
  const prevTarget = renderer.getRenderTarget();
  const px = new Uint16Array(4);
  const times: number[] = [];
  const t0 = performance.now();
  let frame = 0;
  try {
    while (frame < b.maxFrames && performance.now() - t0 < budgetMs) {
      cam.position.x = Math.sin(frame * 0.05) * 0.5;
      cam.lookAt(0, 1.2, -6);
      const f0 = performance.now();
      renderer.setRenderTarget(rt);
      for (let k = 0; k < b.passes; k++) renderer.render(scene, cam); // scene + the weight of shadows/post
      renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, px);
      const f1 = performance.now();
      if (frame >= b.warmupFrames) times.push(f1 - f0);
      frame++;
      if (frame % 10 === 0) await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
  } finally {
    renderer.setRenderTarget(prevTarget);
    rt.dispose();
    geo.dispose();
    mat.dispose();
    roomGeo.dispose();
    roomMat.dispose();
    spot.shadow.map?.dispose();
    spot.dispose();
    for (const sp of spots) sp.dispose();
    mesh.dispose();
  }
  if (times.length === 0) return { ms: NaN, frames: 0 };
  times.sort((x, y) => x - y);
  return { ms: times[Math.floor(times.length / 2)], frames: times.length };
}
