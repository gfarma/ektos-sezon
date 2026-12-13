// Hiding view: when the host says hiddenIn = a hide spot, the camera tweens to the spot's eye, the look is
// limited around the spot's view yaw, and a per-kind overlay (louvre slats, bed frame, linen, desk edge) sits in
// front of the camera on LAYER.VIEWMODEL. Clamp math is pure (unit-tested).
import * as THREE from 'three';
import type { HideSpotDef } from '../../level/layout';
import type { Vec3 } from '../../sim/types';
import { CLIENT, DEG, hideLimits } from '../config';
import { wrapAngle } from './controller';

export interface HideLook { yaw: number; pitch: number }

/** Clamp a look to ±limits around a base yaw (pitch around level). Handles the ±PI wrap. */
export function clampHideLook(yaw: number, pitch: number, baseYaw: number, kind: string): HideLook {
  const lim = hideLimits(kind);
  const yl = lim.yawDeg * DEG, pl = lim.pitchDeg * DEG;
  const rel = wrapAngle(yaw - baseYaw);
  const relC = Math.max(-yl, Math.min(yl, rel));
  return { yaw: wrapAngle(baseYaw + relC), pitch: Math.max(-pl, Math.min(pl, pitch)) };
}

/** Camera yaw (0 = looking toward -Z) for a hide spot. HideSpotDef.yaw is already a camera yaw: level/catalog.ts
 * hideSpotWorld() converts the prop's object yaw with cameraYaw() (checked against the real module). */
export function hideViewYaw(def: Pick<HideSpotDef, 'yaw'>): number {
  return wrapAngle(def.yaw);
}

function smooth(t: number): number { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); }

/** Tween state between the free eye and a hide eye (both ways). */
export class HideTween {
  private from: { pos: Vec3; yaw: number; pitch: number } | null = null;
  private t = 1;
  begin(pos: Vec3, yaw: number, pitch: number): void { this.from = { pos: { ...pos }, yaw, pitch }; this.t = 0; }
  get active(): boolean { return this.t < 1 && this.from !== null; }
  /** Blend from the stored start toward the target; returns the blended pose. */
  step(dt: number, to: { pos: Vec3; yaw: number; pitch: number }): { pos: Vec3; yaw: number; pitch: number } {
    if (!this.from) return to;
    this.t = Math.min(1, this.t + dt / Math.max(1e-3, CLIENT.hide.tweenS));
    const k = smooth(this.t);
    const f = this.from;
    const dy = wrapAngle(to.yaw - f.yaw);
    return {
      pos: { x: f.pos.x + (to.pos.x - f.pos.x) * k, y: f.pos.y + (to.pos.y - f.pos.y) * k, z: f.pos.z + (to.pos.z - f.pos.z) * k },
      yaw: wrapAngle(f.yaw + dy * k),
      pitch: f.pitch + (to.pitch - f.pitch) * k,
    };
  }
}

// ───────────────────────────── overlays ─────────────────────────────

type Draw = (ctx: CanvasRenderingContext2D, w: number, h: number) => void;

function woodGrad(ctx: CanvasRenderingContext2D, y0: number, y1: number, light: string, dark: string): CanvasGradient {
  const g = ctx.createLinearGradient(0, y0, 0, y1);
  g.addColorStop(0, light); g.addColorStop(0.35, dark); g.addColorStop(1, '#040302');
  return g;
}

const DRAW: Record<string, Draw> = {
  wardrobe: (ctx, w, h) => {
    const n = 9, period = h / n, slat = period * 0.64;
    for (let i = 0; i < n; i++) {
      const y = i * period + (period - slat) / 2;
      ctx.fillStyle = woodGrad(ctx, y, y + slat, '#4a3424', '#1b120b');
      ctx.fillRect(0, y, w, slat);
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, y + slat - 3, w, 3);
    }
    ctx.fillStyle = '#0d0906'; ctx.fillRect(w / 2 - 7, 0, 14, h); // door seam stile
    ctx.fillStyle = '#140d08'; ctx.fillRect(0, 0, w * 0.07, h); ctx.fillRect(w * 0.93, 0, w * 0.07, h); // frame
  },
  locker: (ctx, w, h) => {
    ctx.fillStyle = '#20251f'; ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 6; i++) {
      const y = h * 0.3 + i * h * 0.075, x0 = w * 0.32, x1 = w * 0.68, sh = h * 0.035;
      ctx.clearRect(x0, y, x1 - x0, sh);
      ctx.fillStyle = 'rgba(160,170,150,0.35)'; ctx.fillRect(x0, y + sh, x1 - x0, 2);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(0, 0, w, h * 0.06); ctx.fillRect(0, h * 0.94, w, h * 0.06);
  },
  under_bed: (ctx, w, h) => {
    // underside of the bed: slats across the top, a fabric skirt edge, and the side rail on the left
    ctx.fillStyle = '#0c0907'; ctx.fillRect(0, 0, w, h * 0.42);
    for (let i = 0; i < 7; i++) { ctx.fillStyle = '#2a1d13'; ctx.fillRect(i * w / 7 + 6, 0, w / 7 - 18, h * 0.3); }
    ctx.fillStyle = '#3a2c28';
    ctx.beginPath(); ctx.moveTo(0, h * 0.38);
    for (let x = 0; x <= w; x += w / 24) ctx.lineTo(x, h * (0.42 + 0.025 * Math.sin(x * 0.07)));
    ctx.lineTo(w, 0); ctx.lineTo(0, 0); ctx.closePath(); ctx.globalAlpha = 0.55; ctx.fill(); ctx.globalAlpha = 1;
    ctx.fillStyle = '#120c08'; ctx.fillRect(0, 0, w * 0.08, h);
    ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(0, h * 0.9, w, h * 0.1); // floor lip in front of the eyes
  },
  desk: (ctx, w, h) => {
    // knee hole of a desk: the desktop's underside above, the side panel on the left, worn edges catching light
    ctx.fillStyle = woodGrad(ctx, 0, h * 0.3, '#4a3422', '#170f09'); ctx.fillRect(0, 0, w, h * 0.3);
    ctx.fillStyle = '#120b07'; ctx.fillRect(0, 0, w * 0.26, h);
    ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.lineWidth = 2;
    for (let i = 0; i < 9; i++) { const y = h * (0.03 + i * 0.03); ctx.beginPath(); ctx.moveTo(w * 0.26, y); ctx.bezierCurveTo(w * 0.5, y + 3, w * 0.7, y - 3, w, y + 2); ctx.stroke(); }
    ctx.fillStyle = '#7a5838'; ctx.fillRect(w * 0.26, h * 0.3 - 6, w * 0.74, 6); // front edge of the desktop
    ctx.fillStyle = '#5e4229'; ctx.fillRect(w * 0.26 - 6, h * 0.3, 6, h * 0.7); // edge of the side panel
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(w * 0.26, h * 0.3, w * 0.74, 10);
  },
  linen_cart: (ctx, w, h) => {
    // heaped sheets and towels around the face, a ragged gap to look through; dim, unlit cloth
    ctx.fillStyle = '#34322d'; ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    const cx = w * 0.55, cy = h * 0.52;
    for (let i = 0; i <= 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const r = 1 + 0.1 * Math.sin(a * 5 + 0.7) + 0.06 * Math.sin(a * 13 + 1) + 0.04 * Math.sin(a * 23);
      const x = cx + Math.cos(a) * w * 0.27 * r, y = cy + Math.sin(a) * h * 0.26 * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath(); ctx.fill();
    ctx.globalCompositeOperation = 'source-atop';
    // folds: irregular soft highlights and shadows radiating from the gap
    for (let i = 0; i < 22; i++) {
      const a = (i / 22) * Math.PI * 2 + 0.31 * Math.sin(i * 7.1);
      const r0 = 0.3 + 0.05 * Math.sin(i * 3.3), r1 = 0.95;
      const x0 = cx + Math.cos(a) * w * r0, y0 = cy + Math.sin(a) * h * r0;
      const x1 = cx + Math.cos(a + 0.25) * w * r1, y1 = cy + Math.sin(a + 0.25) * h * r1;
      ctx.lineCap = 'round';
      ctx.strokeStyle = i % 3 === 0 ? 'rgba(120,116,104,0.35)' : 'rgba(8,8,7,0.5)';
      ctx.lineWidth = 6 + (i % 4) * 5;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.quadraticCurveTo((x0 + x1) / 2 + 40 * Math.sin(i), (y0 + y1) / 2 + 30 * Math.cos(i * 1.7), x1, y1); ctx.stroke();
    }
    const g = ctx.createRadialGradient(cx, cy, w * 0.2, cx, cy, w * 0.7);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,0.6)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
  },
};

const texCache = new Map<string, THREE.CanvasTexture>();

function overlayTexture(kind: string): THREE.CanvasTexture {
  const key = DRAW[kind] ? kind : 'wardrobe';
  let tex = texCache.get(key);
  if (tex) return tex;
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, c.width, c.height);
  DRAW[key](ctx, c.width, c.height);
  tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  texCache.set(key, tex);
  return tex;
}

/** Full-screen overlay plane in front of the camera. Sized every frame to cover the view (aspect up to 2:1). */
export class HideOverlay {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  kind: string | null = null;

  constructor(layer: number) {
    const mat = new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false, toneMapped: false });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    this.mesh.renderOrder = 1000;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.layers.set(layer);
    this.mesh.name = 'hideOverlay';
  }

  show(kind: string | null): void {
    this.kind = kind;
    if (!kind) { this.mesh.visible = false; return; }
    this.mesh.material.map = overlayTexture(kind);
    this.mesh.material.needsUpdate = true;
    this.mesh.visible = true;
  }

  /** Keep the plane exactly filling the camera frustum at overlayDistM. */
  fit(camera: THREE.PerspectiveCamera): void {
    const d = CLIENT.hide.overlayDistM;
    const hh = d * Math.tan((camera.fov * DEG) / 2);
    const hw = hh * camera.aspect;
    this.mesh.position.set(0, 0, -d);
    this.mesh.scale.set(hw * 1.02, hh * 1.02, 1);
  }

  dispose(): void { this.mesh.geometry.dispose(); this.mesh.material.dispose(); }
}
