// The outside behind the emergency exit (DECISIONS 23: when you get out, you see out): porch steps down to a wet
// terrace with a low parapet, the hotel's facade around the exit, a night sky with a faint moon behind clouds over the
// sea with the lights of the far shore, and rain. Cheap on purpose: one sky/sea dome (one canvas texture), a few boxes,
// the facade cards (single-sided, facing out: invisible from inside), one line set of rain streaks animated in the
// vertex shader. Built only behind the exit (the exit porch's open back edge, see view.ts) and drawn only when the
// camera is outside the building or its cell flood reaches the exit porch (view.ts). Numbers: floors.json view.outside.
// Render side only (canvas, three); the Sim never sees any of it (collision keeps the porch's back wall).
//
// Only on empty ground: planOutside() lays the terrace on the cells around the exit that are outside the building
// (zone 'void' or off the grid), reached from the foot of the steps, within the terrace's depth and width; a parapet
// runs along every edge of it that faces open ground (none against the building's own walls), and the rain falls only
// where no building cell (nor the porch) lies within rain.clearM, the wind's slant included (outside.test.ts checks the
// plan over every floor and seed; wave-4 review: a fixed terrace rectangle cut into the guest rooms beside the exit).
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../core/rng';
import type { Vec3 } from '../sim/types';
import type { LevelLayout } from './layout';
import { CELL, FLOORS, WALL_H, WALL_T } from './catalog';

type Range2 = [number, number];
export interface OutsideCfg {
  domeR: number; domeAheadM: number; domeY: number; domeSeg: [number, number]; skyPx: [number, number];
  sky: {
    zenith: string; horizon: string; haze: string; hazeStop: number; sea: string; seaHorizon: string; seaStop: number; seaBottom: string;
    seaDeg: number; land: string; hillDeg: number; hillBase: number; hillWave: [number, number, number, number];
  };
  moon: {
    azDeg: number; elDeg: number; discDeg: number; color: string; glowDeg: number; glow: number; glowColors: [string, string, string];
    glowMidStop: number; glowMid: number; veil: number; veilColor: string; veilShape: [number, number, number, number, number];
  };
  clouds: { n: number; elDeg: Range2; sizeDeg: Range2; stretch: number; flatten: number; litDeg: number; litMix: number; color: string; lit: string; alpha: Range2 };
  glitter: { n: number; widthDeg: number; color: string; alpha: number; alphaJitter: number; bias: number; dropFrac: number; spread: Range2; fade: number; lenPx: [number, number, number] };
  shore: {
    azDeg: Range2; heightDeg: number; profile: [number, number, number, number]; color: string; lights: number; lightRise: number; lightColor: string; boats: number; villages: number; villageSpread: number;
    lightAlpha: Range2; reflAlpha: number; reflRows: number; reflGapPx: number; boatAlpha: number; boatReflAlpha: number; boatDropPx: Range2;
  };
  steps: { n: number; riseM: number; runM: number; insetM: number; material: string };
  terrace: { depthM: number; halfWidthM: number; slabM: number; material: string };
  parapet: { h: number; t: number; material: string };
  moonlight: { color: string; intensity: number };
  facade: {
    spanCells: number; storeys: number; storeyM: number; offsetM: number; px: [number, number]; plaster: string; stain: string; glass: string; glassBottom: string; slab: string;
    stains: number; stainLen: Range2; stainAlpha: Range2; stainPx: Range2; window: [number, number, number, number]; frame: string; framePx: number;
    shutter: string; shutterAt: Range2; slabY: number; railing: string; railY: number; railPx: number; barStartPx: number; barPitchPx: number; barPx: number; roughness: number;
  };
  rain: { n: number; boxM: [number, number, number]; speed: number; lenM: number; windM: number; color: string; opacity: number; tipFade: number; clearM: number; tries: number };
}
const OCFG = (FLOORS as unknown as { view: { outside: OutsideCfg } }).view.outside;

export interface OutsideInfo {
  /** exit door (floor height), the exit porch's centre, the unit way out (horizontal) */
  door: Vec3; porch: Vec3; out: Vec3;
  /** the far edge of the porch (where the steps start) and the terrace height (below the building floor: the ground) */
  edge: Vec3; terraceY: number;
  /** a point on the facade above the exit, to look back at the hotel */
  lookBack: Vec3;
}

export interface Outside {
  group: THREE.Group;
  /** cell index (cz * w + cx) of the exit porch: the view shows the outside when its cull flood reaches it */
  porchCell: number;
  /** the exit porch's back edge (the edge the view leaves open): cell + side */
  openEdge: { cx: number; cz: number; side: 0 | 1 | 2 | 3 };
  info: OutsideInfo;
  plan: OutsidePlan;
  update(time: number): void;
  /** every vertex below the building floor belongs to the ground outside (steps, terrace, parapet, sky dome) */
  partsBelowFloor(): number;
  stats(): { meshes: number; triangles: number };
  dispose(): void;
}

/** A rectangle in the exit frame: a = metres along the way out from the porch's far edge, l = metres to its right. */
export interface OutsideRect { a0: number; a1: number; l0: number; l1: number }

/** Where the outside goes (pure: no three, no canvas; outside.test.ts checks it on every floor and seed). */
export interface OutsidePlan {
  side: 0 | 1 | 2 | 3;
  porch: { cx: number; cz: number };
  /** the porch's far edge (a = 0, l = 0), the way out o and its right t (unit, along the grid) */
  edge: { x: number; z: number }; o: { x: number; z: number }; t: { x: number; z: number };
  /** the steps: a in [0, runM], |l| <= halfIn; the terrace height */
  stepsRunM: number; halfIn: number; terraceY: number;
  /** exit-frame cells (j across, k out: k 0 = the porch's row, the porch itself is (0, 0)) the terrace covers */
  cells: Array<[number, number]>;
  slabs: OutsideRect[];
  parapets: OutsideRect[];
  /** may a rain streak stand at frame point (a, l)? (no building cell nor the porch within rain.clearM, wind included) */
  rainOk(a: number, l: number): boolean;
  /** frame point -> world XZ */
  toWorld(a: number, l: number): { x: number; z: number };
  /** frame rectangle -> world XZ box */
  rectWorld(r: OutsideRect): { x0: number; x1: number; z0: number; z1: number };
}

const SIDE_DIR: ReadonlyArray<readonly [number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const LAT_DIR: ReadonlyArray<readonly [number, number]> = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // +t per side

/**
 * The outside's footprint. `ignoreCells` (the planted case of the test) lays the old fixed rectangle whatever stands
 * there. Null when the floor has no exit porch.
 */
export function planOutside(layout: LevelLayout, opts: { ignoreCells?: boolean } = {}): OutsidePlan | null {
  const porchRoom = layout.rooms.find((r) => r.id === 'exit_porch');
  if (!porchRoom || !porchRoom.cells.length) return null;
  const [pcx, pcz] = porchRoom.cells[0];
  const D = layout.exit.pos, P = layout.exit.outside;
  let ox = P.x - D.x, oz = P.z - D.z;
  const ol = Math.hypot(ox, oz);
  if (ol < 1e-3) return null;
  ox /= ol; oz /= ol;
  const side = (Math.abs(ox) > Math.abs(oz) ? (ox > 0 ? 1 : 3) : (oz > 0 ? 2 : 0)) as 0 | 1 | 2 | 3;
  const [sdx, sdz] = SIDE_DIR[side], [lx, lz] = LAT_DIR[side];
  // snap the frame to the grid (the exit faces a grid side)
  ox = sdx; oz = sdz;
  const tx = -oz, tz = ox;
  const C = OCFG, S = C.steps, T = C.terrace, Pp = C.parapet, R = C.rain;
  const edge = { x: P.x + ox * CELL / 2, z: P.z + oz * CELL / 2 };
  const toWorld = (a: number, l: number) => ({ x: edge.x + ox * a + tx * l, z: edge.z + oz * a + tz * l });
  const rectWorld = (r: OutsideRect) => {
    const p = toWorld(r.a0, r.l0), q = toWorld(r.a1, r.l1);
    return { x0: Math.min(p.x, q.x), x1: Math.max(p.x, q.x), z0: Math.min(p.z, q.z), z1: Math.max(p.z, q.z) };
  };
  const cellAt = (cx: number, cz: number) => (cx >= 0 && cz >= 0 && cx < layout.w && cz < layout.h ? layout.cells[cz * layout.w + cx] : null);
  const gridOf = (j: number, k: number): [number, number] => [pcx + lx * j + sdx * k, pcz + lz * j + sdz * k];
  const isPorch = (j: number, k: number) => j === 0 && k === 0;
  /** a building cell (not the outside): walls of its own bound the terrace there */
  const building = (j: number, k: number): boolean => {
    if (isPorch(j, k)) return true;
    if (opts.ignoreCells) return k < 0;
    const c = cellAt(...gridOf(j, k));
    return !!c && c.zone !== 'void';
  };
  const stepsRunM = S.n * S.runM, depth = stepsRunM + T.depthM, hw = T.halfWidthM;
  const halfIn = CELL / 2 - WALL_T - S.insetM;
  const terraceY = -S.n * S.riseM;
  const K = Math.ceil(depth / CELL - 1e-6), J = Math.max(0, Math.ceil(hw / CELL - 0.5 - 1e-6));
  const inRange = (j: number, k: number) => j >= -J && j <= J && k >= 0 && k <= K;
  // the terrace: the outside cells reached from the foot of the steps (0, 1), inside the depth and the width
  const foot = new Set<number>();
  const key = (j: number, k: number) => (j + J) * (K + 2) + k;
  const cells: Array<[number, number]> = [];
  if (inRange(0, 1) && !building(0, 1)) {
    const stack: Array<[number, number]> = [[0, 1]];
    foot.add(key(0, 1));
    while (stack.length) {
      const [j, k] = stack.pop()!;
      cells.push([j, k]);
      for (const [dj, dk] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nj = j + dj, nk = k + dk;
        if (!inRange(nj, nk) || building(nj, nk) || foot.has(key(nj, nk))) continue;
        foot.add(key(nj, nk));
        stack.push([nj, nk]);
      }
    }
  }
  cells.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const slabs: OutsideRect[] = [], parapets: OutsideRect[] = [];
  const t = Pp.t;
  for (const [j, k] of cells) {
    const ca0 = (k - 1) * CELL, ca1 = k * CELL, cl0 = (j - 0.5) * CELL, cl1 = (j + 0.5) * CELL;
    const r: OutsideRect = { a0: Math.max(ca0, -CELL), a1: Math.min(ca1, depth), l0: Math.max(cl0, -hw), l1: Math.min(cl1, hw) };
    if (r.a1 - r.a0 < 1e-3 || r.l1 - r.l0 < 1e-3) continue;
    if (j === 0 && k === 1) {
      // the steps come down in the middle of the first row
      slabs.push({ a0: stepsRunM, a1: r.a1, l0: r.l0, l1: r.l1 });
      slabs.push({ a0: r.a0, a1: stepsRunM, l0: r.l0, l1: -halfIn });
      slabs.push({ a0: r.a0, a1: stepsRunM, l0: halfIn, l1: r.l1 });
    } else slabs.push(r);
    // a parapet on each side that faces open ground: the depth / width limit inside the cell, or a neighbour that is
    // neither terrace nor building
    const open = (cut: boolean, nj: number, nk: number): boolean => cut || !(foot.has(key(nj, nk)) && inRange(nj, nk)) && !building(nj, nk);
    if (open(r.a1 < ca1 - 1e-6, j, k + 1)) parapets.push({ a0: r.a1 - t, a1: r.a1, l0: r.l0, l1: r.l1 });
    if (open(r.a0 > ca0 + 1e-6, j, k - 1)) parapets.push({ a0: r.a0, a1: r.a0 + t, l0: r.l0, l1: r.l1 });
    if (open(r.l1 < cl1 - 1e-6, j + 1, k)) parapets.push({ a0: r.a0, a1: r.a1, l0: r.l1 - t, l1: r.l1 });
    if (open(r.l0 > cl0 + 1e-6, j - 1, k)) parapets.push({ a0: r.a0, a1: r.a1, l0: r.l0, l1: r.l0 + t });
  }
  // rain: nowhere near a building cell or the porch (the streak's top drifts windM out with the wind)
  const rainOk = (a: number, l: number): boolean => {
    if (opts.ignoreCells) return true;
    const m = R.clearM;
    const w = rectWorld({ a0: a - m, a1: a + R.windM + m, l0: l - m, l1: l + m });
    for (let cz = Math.floor(w.z0 / CELL); cz <= Math.floor(w.z1 / CELL); cz++) {
      for (let cx = Math.floor(w.x0 / CELL); cx <= Math.floor(w.x1 / CELL); cx++) {
        if (cx === pcx && cz === pcz) return false;
        const c = cellAt(cx, cz);
        if (c && c.zone !== 'void') return false;
      }
    }
    return true;
  };
  return {
    side, porch: { cx: pcx, cz: pcz }, edge, o: { x: ox, z: oz }, t: { x: tx, z: tz }, stepsRunM, halfIn, terraceY,
    cells, slabs, parapets, rainOk, toWorld, rectWorld,
  };
}

/** The rain streaks' feet (world XZ), seeded: up to rain.n in the rain box, only where plan.rainOk. */
export function rainFeet(plan: OutsidePlan, seed: number): Array<{ x: number; z: number }> {
  const R = OCFG.rain;
  const rng = new Rng(seed);
  const [bA, , bL] = R.boxM;
  const out: Array<{ x: number; z: number }> = [];
  for (let i = 0; i < R.n * R.tries && out.length < R.n; i++) {
    const a = rng.next() * bA, l = (rng.next() - 0.5) * bL;
    if (plan.rainOk(a, l)) out.push(plan.toWorld(a, l));
  }
  return out;
}

/** a '#rrggbb' colour with alpha, as a canvas style (sRGB as written) */
const rgba = (hex: string, a: number): string => {
  const v = parseInt(hex.slice(1), 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a.toFixed(3)})`;
};
/** a three colour's working (linear) components as a canvas style: the clouds were tuned this way (darker than the hex) */
const linRgba = (c: THREE.Color, a: number): string => `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${a.toFixed(3)})`;

/** Equirect-ish canvas for the dome: u = azimuth around the way out (u 0.5 = straight out), v = 0 zenith .. 1 nadir. */
function paintSky(w: number, h: number, seed: number): HTMLCanvasElement {
  const C = OCFG;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d')!;
  const rng = new Rng(seed);
  const yOfEl = (elDeg: number): number => h / 2 - (elDeg / 90) * (h / 2);
  const xOfAz = (azDeg: number): number => (0.5 + azDeg / 360) * w;
  // sky: zenith to horizon, a lighter haze band on the horizon
  let gr = g.createLinearGradient(0, 0, 0, h / 2);
  gr.addColorStop(0, C.sky.zenith);
  gr.addColorStop(C.sky.hazeStop, C.sky.horizon);
  gr.addColorStop(1, C.sky.haze);
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h / 2 + 1);
  // sea: darkest near the viewer, lighter toward the horizon
  gr = g.createLinearGradient(0, h / 2, 0, h);
  gr.addColorStop(0, C.sky.seaHorizon);
  gr.addColorStop(C.sky.seaStop, C.sky.sea);
  gr.addColorStop(1, C.sky.seaBottom);
  g.fillStyle = gr;
  g.fillRect(0, h / 2, w, h / 2);
  // land behind the hotel (beyond seaDeg either side of straight out): dark ground below the horizon, low hills above
  const seaHalf = (C.sky.seaDeg / 360) * w;
  g.fillStyle = C.sky.land;
  g.fillRect(0, h / 2 - 1, w / 2 - seaHalf, h / 2 + 1);
  g.fillRect(w / 2 + seaHalf, h / 2 - 1, w / 2 - seaHalf, h / 2 + 1);
  g.beginPath();
  g.moveTo(0, h / 2);
  const [f1, p1, f2, p2] = C.sky.hillWave;
  for (let x = 0; x <= w; x += 8) {
    const inSea = Math.abs(x - w / 2) < seaHalf;
    const hill = inSea ? 0 : (C.sky.hillDeg / 180) * h * (C.sky.hillBase + (1 - C.sky.hillBase) * Math.abs(Math.sin(x * f1 + p1) * Math.sin(x * f2 + p2)));
    g.lineTo(x, h / 2 - hill);
  }
  g.lineTo(w, h / 2);
  g.closePath();
  g.fill();
  // moon glow (veiled), under the clouds
  const M = C.moon;
  const mx = xOfAz(M.azDeg), my = yOfEl(M.elDeg);
  const glowR = (M.glowDeg / 180) * h;
  gr = g.createRadialGradient(mx, my, 0, mx, my, glowR);
  gr.addColorStop(0, rgba(M.glowColors[0], M.glow));
  gr.addColorStop(M.glowMidStop, rgba(M.glowColors[1], M.glow * M.glowMid));
  gr.addColorStop(1, rgba(M.glowColors[2], 0));
  g.fillStyle = gr;
  g.fillRect(mx - glowR, my - glowR, glowR * 2, glowR * 2);
  // moon disc, then a thin veil of cloud over it
  const dr = Math.max(1.5, (M.discDeg / 180) * h / 2);
  g.fillStyle = M.color;
  g.beginPath(); g.arc(mx, my, dr, 0, Math.PI * 2); g.fill();
  const [vdx, vdy, vrx, vry, vrot] = M.veilShape;
  g.fillStyle = rgba(M.veilColor, M.veil);
  g.beginPath(); g.ellipse(mx + dr * vdx, my + dr * vdy, dr * vrx, dr * vry, vrot, 0, Math.PI * 2); g.fill();
  // clouds: soft dark blobs, lit at the moon side
  const cl = C.clouds, lit = new THREE.Color(cl.lit), dark = new THREE.Color(cl.color);
  for (let i = 0; i < cl.n; i++) {
    const az = rng.float(-180, 180), el = rng.float(cl.elDeg[0], cl.elDeg[1]);
    const sz = rng.float(cl.sizeDeg[0], cl.sizeDeg[1]);
    const x = xOfAz(az), y = yOfEl(el), rx = (sz / 360) * w * cl.stretch, ry = (sz / 180) * h * cl.flatten;
    const near = Math.max(0, 1 - Math.hypot(az - M.azDeg, (el - M.elDeg) * 2) / cl.litDeg);
    const c = dark.clone().lerp(lit, near * cl.litMix);
    const a = rng.float(cl.alpha[0], cl.alpha[1]);
    const rr = Math.max(rx, ry);
    gr = g.createRadialGradient(x, y, 0, x, y, rr);
    gr.addColorStop(0, linRgba(c, a));
    gr.addColorStop(1, linRgba(c, 0));
    g.save();
    g.translate(x, y);
    g.scale(rx / rr, ry / rr);
    g.fillStyle = gr;
    g.beginPath(); g.arc(0, 0, rr, 0, Math.PI * 2); g.fill();
    g.restore();
    // wrap around u = 0 / 1
    if (x - rx < 0 || x + rx > w) {
      g.save(); g.translate(x < w / 2 ? x + w : x - w, y); g.scale(rx / rr, ry / rr); g.fillStyle = gr; g.beginPath(); g.arc(0, 0, rr, 0, Math.PI * 2); g.fill(); g.restore();
    }
  }
  // the far shore: a thin dark strip on the horizon with village lights
  const sh = C.shore;
  const sy = h / 2, shH = Math.max(2, (sh.heightDeg / 180) * h);
  g.fillStyle = sh.color;
  const x0 = xOfAz(sh.azDeg[0]), x1 = xOfAz(sh.azDeg[1]);
  g.beginPath();
  g.moveTo(x0, sy);
  const [sb, sw, sf, sp] = sh.profile;
  for (let x = x0; x <= x1; x += 6) g.lineTo(x, sy - shH * (sb + sw * Math.abs(Math.sin((x - x0) / (x1 - x0) * sf + sp)) * rng.float(0.8, 1)));
  g.lineTo(x1, sy);
  g.closePath();
  g.fill();
  for (let v = 0; v < sh.villages; v++) {
    const cx = rng.float(x0 + 20, x1 - 20);
    const n = Math.max(1, Math.round(sh.lights / sh.villages * rng.float(0.5, 1.5)));
    for (let k = 0; k < n; k++) {
      const x = cx + rng.float(-1, 1) * w * sh.villageSpread, y = sy - rng.float(0, shH * sh.lightRise);
      g.fillStyle = sh.lightColor;
      g.globalAlpha = rng.float(sh.lightAlpha[0], sh.lightAlpha[1]);
      g.fillRect(Math.round(x), Math.round(y), 1, 1);
      // its reflection on the water: a faint broken streak below the shore
      g.globalAlpha *= sh.reflAlpha;
      for (let r = 0; r < sh.reflRows; r++) g.fillRect(Math.round(x), sy + sh.reflGapPx * (r + 1) + rng.float(0, 2), 1, 1);
    }
  }
  for (let b = 0; b < sh.boats; b++) {
    const x = xOfAz(rng.float(sh.azDeg[0], sh.azDeg[1])), y = sy + rng.float(sh.boatDropPx[0], sh.boatDropPx[1]);
    g.globalAlpha = sh.boatAlpha;
    g.fillStyle = sh.lightColor;
    g.fillRect(Math.round(x), Math.round(y), 1, 1);
    g.globalAlpha = sh.boatReflAlpha;
    for (let r = 0; r < sh.reflRows; r++) g.fillRect(Math.round(x), Math.round(y) + sh.reflGapPx * (r + 1), 1, 1);
  }
  g.globalAlpha = 1;
  // moon glitter on the sea below the moon: short horizontal dashes, sparser and wider toward the viewer
  const gl = C.glitter;
  for (let i = 0; i < gl.n; i++) {
    const t = Math.pow(rng.next(), gl.bias);
    const y = sy + 2 + t * h * gl.dropFrac;
    const spread = (gl.widthDeg / 360) * w * (gl.spread[0] + t * gl.spread[1]);
    const x = mx + rng.float(-1, 1) * spread * rng.next();
    g.globalAlpha = gl.alpha * (1 - t * gl.fade) * rng.float(gl.alphaJitter, 1);
    g.fillStyle = gl.color;
    g.fillRect(x, y, rng.float(gl.lenPx[0], gl.lenPx[1] + t * gl.lenPx[2]), 1);
  }
  g.globalAlpha = 1;
  return cv;
}

/** Facade module texture: left half an upper storey (window, balcony slab), right half the ground storey (plain). */
function paintFacade(w: number, h: number, seed: number): HTMLCanvasElement {
  const F = OCFG.facade;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d')!;
  const rng = new Rng(seed);
  g.fillStyle = F.plaster;
  g.fillRect(0, 0, w, h);
  // rain stains running down from the slabs, both halves
  for (let i = 0; i < F.stains; i++) {
    const x = rng.next() * w, len = rng.float(F.stainLen[0], F.stainLen[1]) * h;
    const gr = g.createLinearGradient(0, 0, 0, len);
    gr.addColorStop(0, F.stain);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.globalAlpha = rng.float(F.stainAlpha[0], F.stainAlpha[1]);
    g.fillStyle = gr;
    g.fillRect(x, 0, rng.float(F.stainPx[0], F.stainPx[1]), len);
  }
  g.globalAlpha = 1;
  const half = w / 2;
  // upper storey: a balcony door/window, dark glass with a faint sky sheen, frame, the slab at the bottom
  const [fx, fw, fy, fh] = F.window;
  const wx = half * fx, ww = half * fw, wy = h * fy, wh = h * fh, fp = F.framePx;
  g.fillStyle = F.frame;
  g.fillRect(wx - fp, wy - fp, ww + fp * 2, wh + fp * 2);
  const gl = g.createLinearGradient(0, wy, 0, wy + wh);
  gl.addColorStop(0, F.glass);
  gl.addColorStop(1, F.glassBottom);
  g.fillStyle = gl;
  g.fillRect(wx, wy, ww, wh);
  g.fillStyle = F.frame;
  g.fillRect(wx + ww / 2 - fp / 2, wy, fp, wh);
  // a shutter folded open beside the window (left)
  g.fillStyle = F.shutter;
  g.fillRect(wx + half * F.shutterAt[0], wy, half * F.shutterAt[1], wh);
  // balcony slab + railing silhouette
  g.fillStyle = F.slab;
  g.fillRect(0, h * F.slabY, half, h * (1 - F.slabY));
  g.fillStyle = F.railing;
  g.fillRect(0, h * F.railY, half, F.railPx);
  for (let x = F.barStartPx; x < half; x += F.barPitchPx) g.fillRect(x, h * F.railY, F.barPx, h * (F.slabY - F.railY));
  return cv;
}

export function buildOutside(layout: LevelLayout, material: (id: string) => THREE.Material, owned: Set<THREE.Material | THREE.Texture>): Outside | null {
  const plan = planOutside(layout);
  if (!plan) return null;
  const { side, edge, terraceY } = plan;
  const { cx: pcx, cz: pcz } = plan.porch;
  const ox = plan.o.x, oz = plan.o.z, tx = plan.t.x, tz = plan.t.z;
  const D = layout.exit.pos, P = layout.exit.outside;
  const C = OCFG;
  const group = new THREE.Group();
  group.name = 'level:outside';
  const geos: THREE.BufferGeometry[] = [];
  const meshes: THREE.Mesh[] = [];
  /** a box in the exit frame: a = along the way out (from the porch's back edge), l = lateral, y up */
  const frameBox = (a0: number, a1: number, l0: number, l1: number, y0: number, y1: number): THREE.BufferGeometry => {
    const g = new THREE.BoxGeometry(a1 - a0, y1 - y0, l1 - l0).toNonIndexed();
    // local x = along, z = lateral; uv in metres on every face (materials tile per metre)
    const pos = g.attributes.position as THREE.BufferAttribute, nor = g.attributes.normal as THREE.BufferAttribute, uv = g.attributes.uv as THREE.BufferAttribute;
    const ca = (a0 + a1) / 2, cl = (l0 + l1) / 2, cy = (y0 + y1) / 2;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i) + ca, ly = pos.getY(i) + cy, lz = pos.getZ(i) + cl;
      const nx = Math.abs(nor.getX(i)), ny = Math.abs(nor.getY(i));
      uv.setXY(i, ny > 0.5 ? lx : nx > 0.5 ? lz : lx, ny > 0.5 ? lz : ly);
      // to world: along → o, lateral → t
      pos.setXYZ(i, edge.x + ox * lx + tx * lz, ly, edge.z + oz * lx + tz * lz);
      const n0 = nor.getX(i), n2 = nor.getZ(i);
      nor.setXYZ(i, ox * n0 + tx * n2, nor.getY(i), oz * n0 + tz * n2);
    }
    g.setAttribute('uv1', uv.clone());
    return g;
  };
  /** a standard material made moonlit: an owned copy whose emissive is its own colour map, faintly (the view creates
   *  no light; every outdoor surface still answers the flashlight like the rest of the level) */
  const moonlit = (id: string): THREE.MeshStandardMaterial => {
    const src = material(id) as THREE.MeshStandardMaterial;
    const m = src.clone();
    m.defines = { ...(src.defines ?? {}) };
    m.onBeforeCompile = src.onBeforeCompile;
    m.customProgramCacheKey = src.customProgramCacheKey;
    m.emissive = new THREE.Color(C.moonlight.color);
    m.emissiveIntensity = C.moonlight.intensity;
    if (src.map) m.emissiveMap = src.map;
    owned.add(m);
    return m;
  };
  const addMesh = (geo: THREE.BufferGeometry, mat: THREE.Material, name: string, cast = false): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.name = `outside:${name}`;
    m.castShadow = cast;
    m.receiveShadow = true;
    group.add(m);
    meshes.push(m);
    geos.push(geo);
    return m;
  };
  // ── steps, terrace, parapet (the ground outside is below the building's floor: designed, like the pool basin) ──
  const S = C.steps, T = C.terrace, Pp = C.parapet;
  const halfIn = plan.halfIn;
  const parts: THREE.BufferGeometry[] = [];
  for (let k = 0; k < S.n; k++) {
    const top = -(k + 1) * S.riseM;
    parts.push(frameBox(k * S.runM, (k + 1) * S.runM, -halfIn, halfIn, top - T.slabM, top));
  }
  for (const r of plan.slabs) parts.push(frameBox(r.a0, r.a1, r.l0, r.l1, terraceY - T.slabM, terraceY));
  const ground = mergeGeometries(parts, false)!;
  for (const g of parts) g.dispose();
  addMesh(ground, moonlit(T.material), 'ground');
  if (plan.parapets.length) {
    const pparts = plan.parapets.map((r) => frameBox(r.a0, r.a1, r.l0, r.l1, terraceY, terraceY + Pp.h));
    const parapet = mergeGeometries(pparts, false)!;
    for (const g of pparts) g.dispose();
    addMesh(parapet, moonlit(Pp.material), 'parapet', true);
  }

  // ── facade cards on the exit wall's line: per cell column where the building stands behind the line (and nothing
  //    stands in front of it but the porch), from the ground up; above the porch from its roof up ──
  const F = C.facade;
  const fcv = paintFacade(F.px[0], F.px[1], layout.seed ^ 0x0fac);
  const ftex = new THREE.CanvasTexture(fcv);
  ftex.colorSpace = THREE.SRGBColorSpace;
  owned.add(ftex);
  const fmat = new THREE.MeshStandardMaterial({ map: ftex, emissiveMap: ftex, emissive: new THREE.Color(C.moonlight.color), emissiveIntensity: C.moonlight.intensity, roughness: F.roughness, metalness: 0 });
  owned.add(fmat);
  const cellAt = (cx: number, cz: number) => (cx >= 0 && cz >= 0 && cx < layout.w && cz < layout.h ? layout.cells[cz * layout.w + cx] : null);
  const [sdx, sdz] = SIDE_DIR[side];
  const lat = LAT_DIR[side]; // lateral cell step (+t)
  const inX = pcx - sdx, inZ = pcz - sdz; // the corridor cell inside the exit door
  const quads: number[] = [], uvs: number[] = [];
  const wallLine = { x: D.x + ox * F.offsetM, z: D.z + oz * F.offsetM };
  const quad = (l0: number, l1: number, y0: number, y1: number, u0: number, u1: number, v0: number, v1: number): void => {
    // facing out (+o): counter-clockwise seen from outside
    const p = (l: number, y: number): number[] => [wallLine.x + tx * l, y, wallLine.z + tz * l];
    const A = p(l0, y0), B = p(l1, y0), Cc = p(l1, y1), Dd = p(l0, y1);
    const ccw = (ox * (tz) - oz * (tx)) > 0; // orientation of (t, up) seen from +o
    const tri = ccw ? [A, Dd, Cc, A, Cc, B] : [A, B, Cc, A, Cc, Dd];
    const tuv = ccw ? [[u0, v0], [u0, v1], [u1, v1], [u0, v0], [u1, v1], [u1, v0]] : [[u0, v0], [u1, v0], [u1, v1], [u0, v0], [u1, v1], [u0, v1]];
    for (const v of tri) quads.push(...v);
    for (const v of tuv) uvs.push(...v);
  };
  const storeyTop = (k: number): number => WALL_H + k * F.storeyM;
  const onTerrace = new Set(plan.cells.filter(([, k]) => k === 0).map(([j]) => j));
  for (let j = -F.spanCells; j <= F.spanCells; j++) {
    const inside = cellAt(inX + lat[0] * j, inZ + lat[1] * j);
    if (!inside || inside.zone === 'void') continue;
    const front = cellAt(pcx + lat[0] * j, pcz + lat[1] * j);
    const l0 = (j - 0.5) * CELL, l1 = (j + 0.5) * CELL;
    // ground storey: only where nothing stands in front of the wall line (the porch does at j = 0); down to the
    // terrace where the terrace runs along the wall (no dark gap under the building's floor line)
    if (j !== 0 && (!front || front.zone === 'void')) {
      const y0 = onTerrace.has(j) ? terraceY : 0;
      quad(l0, l1, y0, WALL_H, 0.5, 1, y0 / WALL_H, 1);
    }
    for (let k = 0; k < F.storeys; k++) quad(l0, l1, storeyTop(k), storeyTop(k + 1), 0, 0.5, 0, 1);
  }
  if (quads.length) {
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute(quads, 3));
    fg.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    fg.setAttribute('uv1', new THREE.Float32BufferAttribute(uvs, 2));
    fg.computeVertexNormals();
    addMesh(fg, fmat, 'facade');
  }

  // ── sky + sea dome (fog-free, unlit), centred out beyond the terrace at eye height ──
  const scv = paintSky(C.skyPx[0], C.skyPx[1], layout.seed ^ 0x5ca1);
  const stex = new THREE.CanvasTexture(scv);
  stex.colorSpace = THREE.SRGBColorSpace;
  stex.wrapS = THREE.RepeatWrapping;
  owned.add(stex);
  const smat = new THREE.MeshBasicMaterial({ map: stex, side: THREE.BackSide, fog: false, depthWrite: false });
  owned.add(smat);
  const dome = addMesh(new THREE.SphereGeometry(C.domeR, C.domeSeg[0], C.domeSeg[1]), smat, 'sky');
  dome.position.set(edge.x + ox * C.domeAheadM, C.domeY, edge.z + oz * C.domeAheadM);
  dome.rotation.y = Math.atan2(-oz, ox);
  dome.renderOrder = -1;
  dome.receiveShadow = false;

  // ── rain: streaks beyond the porch where no building stands, falling in the vertex shader (one draw, no CPU work) ──
  const R = C.rain;
  const feet = rainFeet(plan, layout.seed ^ 0x4a1);
  const rng = new Rng(layout.seed ^ 0x4a2);
  const n = feet.length;
  const rp = new Float32Array(n * 2 * 3), rs = new Float32Array(n * 2);
  const [bA, bH, bL] = R.boxM;
  for (let i = 0; i < n; i++) {
    const { x, z } = feet[i];
    const s = rng.next();
    rp.set([x, 0, z, x, 0, z], i * 6);
    rs.set([s, s], i * 2);
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.BufferAttribute(rp, 3));
  rg.setAttribute('aSeed', new THREE.BufferAttribute(rs, 1));
  const tip = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) tip[i * 2 + 1] = 1;
  rg.setAttribute('aTip', new THREE.BufferAttribute(tip, 1));
  rg.boundingSphere = new THREE.Sphere(new THREE.Vector3(edge.x + ox * bA / 2, bH / 2, edge.z + oz * bA / 2), Math.hypot(bA, bH, bL) / 2);
  const rainUniforms = {
    uTime: { value: 0 }, uSpeed: { value: R.speed }, uLen: { value: R.lenM }, uTop: { value: bH }, uBottom: { value: terraceY },
    uWind: { value: new THREE.Vector3(ox * R.windM, 0, oz * R.windM) }, uColor: { value: new THREE.Color(R.color) }, uOpacity: { value: R.opacity },
    uTipFade: { value: R.tipFade },
  };
  const rmat = new THREE.ShaderMaterial({
    uniforms: rainUniforms,
    vertexShader: /* glsl */ `
      attribute float aSeed; attribute float aTip;
      uniform float uTime, uSpeed, uLen, uTop, uBottom; uniform vec3 uWind;
      varying float vTip;
      void main() {
        float span = uTop - uBottom;
        float y = uTop - mod(aSeed * span * 7.31 + uTime * uSpeed, span);
        vec3 p = vec3(position.x, y, position.z) + uWind * (y - uBottom) / span;
        p += aTip * (vec3(0.0, uLen, 0.0) + uWind * uLen / max(0.1, uSpeed));
        vTip = aTip;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uOpacity, uTipFade; varying float vTip;
      void main() { gl_FragColor = vec4(uColor, uOpacity * (1.0 - vTip * uTipFade)); }`,
    transparent: true, depthWrite: false, fog: false,
  });
  owned.add(rmat);
  const rain = new THREE.LineSegments(rg, rmat);
  rain.name = 'outside:rain';
  rain.frustumCulled = true;
  group.add(rain);
  geos.push(rg);

  const info: OutsideInfo = {
    door: { ...D }, porch: { ...P }, out: { x: ox, y: 0, z: oz }, edge: { x: edge.x, y: 0, z: edge.z }, terraceY,
    lookBack: { x: D.x, y: WALL_H + F.storeyM * 0.5, z: D.z },
  };
  // the edge the view leaves open: the porch cell's side facing out
  const openEdge = { cx: pcx, cz: pcz, side };
  return {
    group, porchCell: pcz * layout.w + pcx, openEdge, info, plan,
    update(time) { rainUniforms.uTime.value = time; },
    partsBelowFloor() {
      let cnt = 0;
      for (const m of meshes) {
        const pos = m.geometry.attributes.position;
        m.updateMatrixWorld(true);
        const v = new THREE.Vector3();
        for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld); if (v.y < -1e-4) cnt++; }
      }
      return cnt;
    },
    stats() {
      let triangles = 0;
      for (const m of meshes) triangles += (m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3;
      return { meshes: meshes.length + 1, triangles: Math.round(triangles) };
    },
    dispose() {
      for (const g of geos) g.dispose();
      group.removeFromParent();
    },
  };
}
