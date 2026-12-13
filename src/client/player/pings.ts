// Ping wheel (hold Q: mouse delta since opening picks a segment; release sends) and world markers.
// The selection math is pure (unit-tested); markers are camera-facing sprites visible through walls.
import * as THREE from 'three';
import type { PingKind, Vec3 } from '../../sim/types';
import { CLIENT } from '../config';
// The wheel geometry has one owner: the UI draws it with pingSegmentAt, so selection uses the same function.
import { pingSegmentAt } from '../../ui/overlays';

export const PING_ORDER = CLIENT.ping.order as PingKind[];

export class PingWheel {
  open = false;
  private dx = 0;
  private dy = 0;
  selected = -1;
  private fallback = -1;

  begin(downed: boolean): void {
    this.open = true;
    this.dx = 0; this.dy = 0;
    this.fallback = downed ? PING_ORDER.indexOf(CLIENT.ping.downedDefault as PingKind) : -1;
    this.selected = this.fallback;
  }

  move(dxPx: number, dyPx: number): void {
    if (!this.open) return;
    this.dx += dxPx; this.dy += dyPx;
    const s = pingSegmentAt(this.dx, this.dy);
    this.selected = s >= 0 ? s : this.fallback;
  }

  /** Close; the chosen kind or null (released inside the dead zone with no default). */
  end(): PingKind | null {
    this.open = false;
    const s = this.selected;
    this.selected = -1;
    return s >= 0 ? PING_ORDER[s] : null;
  }

  cancel(): void { this.open = false; this.selected = -1; }
}

// ───────────────────────────── markers ─────────────────────────────

interface Marker { sprite: THREE.Sprite; mat: THREE.SpriteMaterial; tex: THREE.CanvasTexture; age: number }

function drawIcon(ctx: CanvasRenderingContext2D, kind: PingKind, cx: number, cy: number, r: number, color: string): void {
  ctx.lineWidth = r * 0.16;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.globalAlpha = 0.25; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
  ctx.beginPath();
  const s = r * 0.55;
  switch (kind) {
    case 'here': // down arrow
      ctx.moveTo(cx, cy + s); ctx.lineTo(cx - s, cy - s * 0.4); ctx.lineTo(cx + s, cy - s * 0.4); ctx.closePath(); ctx.fill(); break;
    case 'item': // diamond
      ctx.moveTo(cx, cy - s); ctx.lineTo(cx + s, cy); ctx.lineTo(cx, cy + s); ctx.lineTo(cx - s, cy); ctx.closePath(); ctx.fill(); break;
    case 'monster': // exclamation
      ctx.fillRect(cx - s * 0.18, cy - s, s * 0.36, s * 1.2); ctx.arc(cx, cy + s * 0.75, s * 0.2, 0, Math.PI * 2); ctx.fill(); break;
    case 'hide': // eye with a lid line
      ctx.ellipse(cx, cy, s, s * 0.5, 0, 0, Math.PI * 2); ctx.stroke(); ctx.beginPath(); ctx.arc(cx, cy, s * 0.22, 0, Math.PI * 2); ctx.fill(); break;
    case 'run': // double chevron
      for (const o of [-0.35, 0.35]) { ctx.moveTo(cx + o * s - s * 0.3, cy - s * 0.6); ctx.lineTo(cx + o * s + s * 0.3, cy); ctx.lineTo(cx + o * s - s * 0.3, cy + s * 0.6); }
      ctx.stroke(); break;
    case 'help': // cross
      ctx.fillRect(cx - s * 0.2, cy - s * 0.8, s * 0.4, s * 1.6); ctx.fillRect(cx - s * 0.8, cy - s * 0.2, s * 1.6, s * 0.4); break;
  }
}

export class PingMarkers {
  readonly group = new THREE.Group();
  private markers: Marker[] = [];

  constructor(private label: (kind: PingKind) => string) { this.group.name = 'pingMarkers'; }

  add(kind: PingKind, pos: Vec3, from: string): void {
    const canvas = document.createElement('canvas');
    canvas.width = 256; canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    const color = (CLIENT.ping.colors as Record<string, string>)[kind] ?? '#ffffff';
    drawIcon(ctx, kind, 128, 92, 60, color);
    ctx.font = 'bold 30px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(0,0,0,0.85)'; ctx.fillStyle = color;
    const text = this.label(kind);
    ctx.strokeText(text, 128, 190); ctx.fillText(text, 128, 190);
    ctx.font = '24px system-ui, sans-serif'; ctx.fillStyle = '#dddddd';
    ctx.strokeText(from, 128, 226); ctx.fillText(from, 128, 226);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true, fog: false, toneMapped: false });
    const sprite = new THREE.Sprite(mat);
    sprite.renderOrder = 990;
    sprite.position.set(pos.x, pos.y + CLIENT.ping.markerSizeM * 0.6, pos.z);
    sprite.scale.setScalar(CLIENT.ping.markerSizeM);
    sprite.userData.pingKind = kind;
    this.group.add(sprite);
    this.markers.push({ sprite, mat, tex, age: 0 });
  }

  update(dt: number, camera: THREE.Camera): void {
    const life = CLIENT.ping.markerLifetimeS, fade = CLIENT.ping.markerFadeS;
    const camPos = camera.getWorldPosition(new THREE.Vector3());
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const m = this.markers[i];
      m.age += dt;
      if (m.age >= life) { this.remove(i); continue; }
      m.mat.opacity = m.age > life - fade ? (life - m.age) / fade : 1;
      // keep a minimum on-screen size so far markers stay readable
      const d = camPos.distanceTo(m.sprite.position);
      m.sprite.scale.setScalar(Math.max(CLIENT.ping.markerSizeM, d * CLIENT.ping.markerMinScreen));
    }
  }

  count(): number { return this.markers.length; }

  private remove(i: number): void {
    const m = this.markers[i];
    this.group.remove(m.sprite);
    m.mat.dispose(); m.tex.dispose();
    this.markers.splice(i, 1);
  }

  dispose(): void { while (this.markers.length) this.remove(this.markers.length - 1); }
}
