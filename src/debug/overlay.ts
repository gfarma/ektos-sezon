// F3 debug overlay (?debug=1): nav grid, monster AI state + notice meters + path + sight cone + hearing radii,
// recent noise rings, light pool assignment. Data from session.debugSim()?.debug() on host/solo; the client-only
// parts (light pool, own position) work everywhere. Drawn in the round scene on LAYER.WORLD with depthTest off.
import * as THREE from 'three';
import { KIT } from '../core/config';
import type { Vec3 } from '../sim/types';
import type { SimDebug } from '../sim/sim';
import { TUNING } from '../core/config';
import type { App } from '../main';
import { CLIENT, DEG } from '../client/config';
import RCFG from '../render/render.json';

/** a noise ring's life: the hunter's rings own the number (render.json noiseRings.lifeS); the overlay draws the same */
const RING_S = RCFG.noiseRings.lifeS;

type DebugMonster = SimDebug['monsters'][number];

function isVec(v: unknown): v is Vec3 {
  return !!v && typeof v === 'object' && typeof (v as Vec3).x === 'number' && typeof (v as Vec3).z === 'number';
}

const AI_COLOR: Record<string, number> = {
  dormant: 0x666666, patrol: 0x44aa44, investigate: 0xddaa22, stalk: 0xdd7722, chase: 0xff2222, search: 0x8888ff, catch: 0xff00ff, drag: 0xaa00aa,
};

export class DebugOverlay {
  visible = false;
  private group = new THREE.Group();
  private nav: THREE.Points | null = null;
  private navFor: unknown = null;
  private dyn = new THREE.Group();
  private panel: HTMLPreElement;
  private noise: Array<{ pos: Vec3; radius: number; kind: string; age: number }> = [];
  private textT = 0;
  readonly counts = { navPoints: 0, monsters: 0, noiseRings: 0, poolSlots: 0, frames: 0 };

  constructor(private app: App) {
    this.group.name = 'debugOverlay';
    this.group.add(this.dyn);
    this.panel = document.createElement('pre');
    this.panel.id = 'es-debug';
    Object.assign(this.panel.style, {
      position: 'fixed', left: '8px', bottom: '48px', margin: '0', padding: '6px 8px', font: '11px/1.35 monospace', color: '#cfe',
      background: 'rgba(0,0,0,0.55)', zIndex: '49', pointerEvents: 'none', display: 'none', maxWidth: '46vw', whiteSpace: 'pre-wrap',
    } as Partial<CSSStyleDeclaration>);
    document.body.appendChild(this.panel);
  }

  toggle(on = !this.visible): void {
    this.visible = on;
    this.panel.style.display = on ? 'block' : 'none';
    const g = this.app.game;
    if (g) g.debugHook = on ? (dt) => this.update(dt) : null;
    if (!on) this.group.removeFromParent();
  }

  /** Called by the GameClient every frame while visible. */
  update(dt: number): void {
    const g = this.app.game;
    const r = g?.currentRound;
    if (!g || !r) return;
    this.counts.frames++;
    if (this.group.parent !== r.scene) r.scene.add(this.group);
    const sim = this.app.session?.debugSim() as unknown as { nav?: { res: number; isWalkable(p: Vec3): boolean }; debug?: () => SimDebug } | null;
    // nav grid (built once per round)
    if (sim?.nav && this.navFor !== sim.nav) this.buildNav(sim.nav, r.layout.w, r.layout.h);
    // dynamic part
    this.clearDyn();
    const dbg = sim?.debug?.() ?? null;
    const monsters: DebugMonster[] = dbg?.monsters ?? [];
    this.counts.monsters = monsters.length;
    for (const m of monsters) this.drawMonster(m);
    for (const n of dbg?.noises ?? []) {
      const age = dbg!.time - n.t;
      if (age >= 0 && age < RING_S) this.ring(n.pos, n.radius, 0x33ccff, 1 - age / RING_S);
    }
    for (let i = this.noise.length - 1; i >= 0; i--) {
      const n = this.noise[i];
      n.age += dt;
      if (n.age > RING_S) { this.noise.splice(i, 1); continue; }
      this.ring(n.pos, n.radius, 0x33ccff, 1 - n.age / RING_S);
    }
    this.counts.noiseRings = this.noise.length;
    const pool = r.lights.assignment();
    this.counts.poolSlots = pool.length;
    for (const sl of pool) {
      if (!sl.fixture) continue;
      const f = r.layout.lights.find((l) => l.id === sl.fixture);
      if (f) this.marker(f.pos, 0xffee55, 0.12 + 0.12 * sl.weight);
    }
    // text
    this.textT -= dt;
    if (this.textT <= 0) {
      this.textT = 0.2;
      const lines: string[] = [];
      const me = r.me;
      const c = r.controller;
      lines.push(`seed ${r.start.seed}  floor ${r.start.floor}  phase ${r.model.phase}  t ${(r.latest?.time ?? 0).toFixed(1)}  tension ${(r.latest?.tension ?? 0).toFixed(2)}`);
      lines.push(`me ${g.localId} ${me?.life ?? '?'} pos ${c.pos.x.toFixed(2)},${c.pos.z.toFixed(2)} gait ${c.gait} stance ${c.stance} stam ${c.stamina.toFixed(2)} hidden ${r.hiddenIn ?? '-'}`);
      for (const m of monsters) {
        const notice = Object.entries(m.notice).map(([k, v]) => `${k}:${v.toFixed(2)}`).join(' ');
        lines.push(`${m.id} ${m.ai} pose ${m.pose} motion ${m.motion} target ${m.targetId ?? '-'} notice ${notice} path ${m.path.length}`);
      }
      if (!sim) lines.push('(client: AI debug only on the host)');
      lines.push(`light pool: ${pool.map((s) => `${s.slot}:${s.fixture ?? '-'}(${s.weight.toFixed(1)})`).join(' ')}`);
      const st = this.app.session?.netStats?.();
      if (st) lines.push(`net ${st.role} rtt ${st.rttMs?.toFixed(0) ?? '-'}ms snaps ${st.snapshotsReceived} loss ${st.snapshotLoss?.toFixed(3) ?? '-'}`);
      const info = this.app.rc.renderer.info;
      lines.push(`draw calls ${info.render.calls}  tris ${info.render.triangles}  programs ${info.programs?.length ?? 0}  nav pts ${this.counts.navPoints}`);
      this.panel.textContent = lines.join('\n');
    }
  }

  /** Noise events (host sends them to the hunter; the overlay also takes them when they arrive). */
  addNoise(pos: Vec3, radius: number, kind: string): void { this.noise.push({ pos, radius, kind, age: 0 }); }

  private buildNav(nav: { res: number; isWalkable(p: Vec3): boolean }, w: number, h: number): void {
    this.nav?.geometry.dispose();
    if (this.nav) this.group.remove(this.nav);
    const res = Math.max(0.1, nav.res || 0.5);
    const W = w * KIT.cell, H = h * KIT.cell;
    const total = (W / res) * (H / res);
    const stride = Math.max(1, Math.ceil(Math.sqrt(total / CLIENT.debug.navMaxCells)));
    const pts: number[] = [];
    for (let z = res / 2; z < H; z += res * stride) {
      for (let x = res / 2; x < W; x += res * stride) {
        if (nav.isWalkable({ x, y: 0, z })) pts.push(x, 0.03, z);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const mat = new THREE.PointsMaterial({ color: 0x22ff66, size: 3, sizeAttenuation: false, depthTest: false, transparent: true, opacity: 0.5 });
    this.nav = new THREE.Points(geo, mat);
    this.nav.renderOrder = 900;
    this.nav.frustumCulled = false;
    this.group.add(this.nav);
    this.navFor = nav;
    this.counts.navPoints = pts.length / 3;
  }

  private drawMonster(m: DebugMonster): void {
    if (!isVec(m.pos)) return;
    const color = AI_COLOR[m.ai] ?? 0xffffff;
    const sn = m.senses;
    const yaw = m.yaw + (m.headYaw ?? 0);
    // sight cone (fan in XZ, the head's direction): yaw 0 looks toward -Z
    this.fan(m.pos, yaw, sn.fovDeg * DEG, sn.range, color);
    this.fan(m.pos, yaw, sn.peripheralFovDeg * DEG, sn.peripheralRange, 0x777777);
    // hearing radii: how far a walking / running step carries to THIS monster (before walls)
    this.ring(m.pos, TUNING.noise.step_walk * sn.hearing, 0xaa66ff, 0.6);
    this.ring(m.pos, TUNING.noise.step_run * sn.hearing, 0x6644aa, 0.35);
    if (m.path && m.path.length) {
      const pts = [m.pos, ...m.path].filter(isVec).map((p) => new THREE.Vector3(p.x, 0.08, p.z));
      this.line(pts, 0xff8844);
    }
    this.marker(m.pos, color, 0.25);
  }

  private fan(pos: Vec3, yaw: number, fov: number, range: number, color: number): void {
    const pts = [new THREE.Vector3(pos.x, 0.05, pos.z)];
    const n = 16;
    for (let i = 0; i <= n; i++) {
      const a = yaw - fov / 2 + (fov * i) / n;
      pts.push(new THREE.Vector3(pos.x - Math.sin(a) * range, 0.05, pos.z - Math.cos(a) * range));
    }
    pts.push(pts[0].clone());
    this.line(pts, color);
  }

  private ring(pos: Vec3, radius: number, color: number, opacity: number): void {
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      pts.push(new THREE.Vector3(pos.x + Math.cos(a) * radius, 0.06, pos.z + Math.sin(a) * radius));
    }
    this.line(pts, color, opacity);
  }

  private line(pts: THREE.Vector3[], color: number, opacity = 0.9): void {
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity });
    const l = new THREE.Line(geo, mat);
    l.renderOrder = 901;
    l.frustumCulled = false;
    this.dyn.add(l);
  }

  private marker(p: Vec3, color: number, size: number): void {
    const m = new THREE.Mesh(new THREE.OctahedronGeometry(size), new THREE.MeshBasicMaterial({ color, depthTest: false, wireframe: true }));
    m.position.set(p.x, (p.y ?? 0) + 0.1 + size, p.z);
    m.renderOrder = 902;
    this.dyn.add(m);
  }

  private clearDyn(): void {
    for (const o of [...this.dyn.children]) {
      this.dyn.remove(o);
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose();
    }
  }
}
