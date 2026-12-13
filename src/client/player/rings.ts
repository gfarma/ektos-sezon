// Revive rings: a camera-facing sprite above every downed player, visible through walls but faint when occluded.
// Inner arc = revive progress with one tick per needed hit; outer thin arc = bleedout left.
import * as THREE from 'three';
import type { PlayerId, Vec3 } from '../../sim/types';
import { CLIENT } from '../config';

export interface RingState { progress: number; needed: number; bleedout: number }

/** Canvas drawing quantised so a texture upload happens only when something visibly changes. */
export function ringKey(s: RingState): string {
  return `${Math.round(s.progress * 64)}|${s.needed}|${Math.round(s.bleedout * 64)}`;
}

function drawRing(ctx: CanvasRenderingContext2D, px: number, s: RingState): void {
  const c = px / 2, r = px * 0.36;
  ctx.clearRect(0, 0, px, px);
  const start = -Math.PI / 2;
  // backdrop
  ctx.lineCap = 'butt';
  ctx.lineWidth = px * 0.1;
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.beginPath(); ctx.arc(c, c, r, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = px * 0.075;
  ctx.beginPath(); ctx.arc(c, c, r, 0, Math.PI * 2); ctx.stroke();
  // progress
  ctx.strokeStyle = '#f5e7b0';
  ctx.beginPath(); ctx.arc(c, c, r, start, start + Math.PI * 2 * Math.max(0, Math.min(1, s.progress))); ctx.stroke();
  // hit ticks
  const n = Math.max(1, s.needed);
  ctx.strokeStyle = 'rgba(0,0,0,0.85)';
  ctx.lineWidth = px * 0.02;
  for (let i = 0; i < n; i++) {
    const a = start + (i / n) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * (r - px * 0.05), c + Math.sin(a) * (r - px * 0.05));
    ctx.lineTo(c + Math.cos(a) * (r + px * 0.05), c + Math.sin(a) * (r + px * 0.05));
    ctx.stroke();
  }
  // bleedout (outer, thin, drains counter-clockwise)
  ctx.strokeStyle = '#d33b3b';
  ctx.lineWidth = px * 0.03;
  ctx.beginPath(); ctx.arc(c, c, r + px * 0.085, start, start + Math.PI * 2 * Math.max(0, Math.min(1, s.bleedout))); ctx.stroke();
  // a hand glyph in the middle: "hit me"
  ctx.fillStyle = 'rgba(245,231,176,0.9)';
  ctx.font = `bold ${Math.round(px * 0.26)}px system-ui, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(String(Math.max(0, Math.ceil((1 - s.progress) * n - 1e-6))), c, c);
}

interface Ring { sprite: THREE.Sprite; mat: THREE.SpriteMaterial; tex: THREE.CanvasTexture; canvas: HTMLCanvasElement; key: string; visible: boolean; losT: number }

export class ReviveRings {
  readonly group = new THREE.Group();
  private rings = new Map<PlayerId, Ring>();

  constructor() { this.group.name = 'reviveRings'; }

  /** Show/update a ring for each downed player; remove the others. `los` is called at CLIENT.rings.losHz per ring. */
  update(dt: number, downed: Array<{ id: PlayerId; pos: Vec3 } & RingState>, camPos: THREE.Vector3, los: (p: Vec3) => boolean): void {
    const seen = new Set<PlayerId>();
    for (const d of downed) {
      seen.add(d.id);
      let r = this.rings.get(d.id);
      if (!r) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = CLIENT.rings.canvasPx;
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true, fog: false, toneMapped: false });
        const sprite = new THREE.Sprite(mat);
        sprite.renderOrder = 980;
        sprite.name = `ring:${d.id}`;
        this.group.add(sprite);
        r = { sprite, mat, tex, canvas, key: '', visible: true, losT: 0 };
        this.rings.set(d.id, r);
      }
      const k = ringKey(d);
      if (k !== r.key) { drawRing(r.canvas.getContext('2d')!, r.canvas.width, d); r.tex.needsUpdate = true; r.key = k; }
      const top = { x: d.pos.x, y: d.pos.y + CLIENT.rings.heightM, z: d.pos.z };
      r.sprite.position.set(top.x, top.y, top.z);
      const dist = camPos.distanceTo(r.sprite.position);
      r.sprite.scale.setScalar(Math.max(CLIENT.rings.sizeM, dist * CLIENT.rings.minScreen));
      r.losT -= dt;
      if (r.losT <= 0) { r.losT = 1 / CLIENT.rings.losHz; r.visible = los(top); }
      r.mat.opacity = r.visible ? CLIENT.rings.opacityVisible : CLIENT.rings.opacityOccluded;
    }
    for (const [id, r] of this.rings) if (!seen.has(id)) this.remove(id, r);
  }

  states(): Array<{ id: PlayerId; key: string; opacity: number }> {
    return [...this.rings].map(([id, r]) => ({ id, key: r.key, opacity: r.mat.opacity }));
  }

  private remove(id: PlayerId, r: Ring): void {
    this.group.remove(r.sprite);
    r.mat.dispose(); r.tex.dispose();
    this.rings.delete(id);
  }

  dispose(): void { for (const [id, r] of [...this.rings]) this.remove(id, r); }
}
