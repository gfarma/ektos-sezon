// Debrief highlight reel (BRIEF 8, SPEC M4): replays the round's best clips inside the round's own level (kept
// built after roundEnd), with avatars and monsters placed from the 10 Hz replay frames (interpolated), seen through
// the clip owner's camcorder: the owner's eye and look, the camcorder FOV, the camcorder post chain. Each client
// plays it locally when the round ends. The frame is rendered by the game's renderer and copied into a canvas
// inside the debrief's reel element (letterboxed to the camcorder aspect the Sim scores with).
import type { ClipRef, MonsterSnap, ReelData, ReelEntityFrame, RosterEntry } from '../sim/types';
import { TUNING } from '../core/config';
import { HumanoidView } from '../client/avatar/humanoid';
import { MonsterView } from '../client/avatar/clerk';
import { CLIENT } from '../client/config';
import type { RoundStage } from '../client/game';
import { sampleFrames, speedAt } from './frames';

const R = CLIENT.reel;

export interface ReelCallbacks {
  /** clip i (index into the debrief's clip list) is playing, progress 0..1; -1 = between clips */
  onClip(index: number, progress01: number): void;
  /** the sequence finished (not called while looping) */
  onDone?(): void;
}

export interface ReelStats {
  clip: number;
  clips: number;
  time: number;
  framesDrawn: number;
  loops: number;
  entities: number;
  /** the owner's camera found in the frames for the current clip */
  hasOwner: boolean;
  /** frames available in the data / used source */
  dataFrames: number;
  source: string;
}

/** Eye height of a replayed player from its frame (stance / life), the same numbers the live game uses. */
export function reelEyeY(e: Pick<ReelEntityFrame, 'stance' | 'life'>): number {
  if (e.life === 'downed') return CLIENT.downed.eyeY;
  return e.stance === 'crouch' ? TUNING.player.eyeCrouch : TUNING.player.eyeStand;
}

/** The clips to play: best first (as the debrief lists them), at most reel.maxClips, only those the frames cover. */
export function reelClips(clips: readonly ClipRef[], data: ReelData): Array<{ clip: ClipRef; index: number }> {
  const out: Array<{ clip: ClipRef; index: number }> = [];
  clips.forEach((clip, index) => {
    if (out.length >= R.maxClips) return;
    const covered = data.frames.some((f) => f.t >= clip.t0 && f.t <= clip.t1 && f.entities.some((e) => e.id === clip.player));
    if (covered) out.push({ clip, index });
  });
  return out;
}

export class ReelPlayer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private avatars = new Map<string, { view: HumanoidView; flash: number }>();
  private monsters = new Map<string, MonsterView>();
  private list: Array<{ clip: ClipRef; index: number }>;
  private i = 0;
  private t = 0;
  private gap = 0;
  private lastTime = -Infinity;
  private done = false;
  private disposed = false;
  private roster: Map<string, RosterEntry>;
  private readonly stats_: ReelStats;

  constructor(private stage: RoundStage, private data: ReelData, clips: readonly ClipRef[], host: HTMLElement, private cb: ReelCallbacks, source = 'result') {
    this.list = reelClips(clips, data);
    this.roster = new Map(data.roster.map((r) => [r.id, r]));
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'es-reel-canvas';
    Object.assign(this.canvas.style, { width: '100%', height: '100%', display: 'block', objectFit: 'contain', background: '#000' } as Partial<CSSStyleDeclaration>);
    const w = Math.min(R.canvasMaxW, Math.max(R.canvasMinW, host.clientWidth || R.canvasMaxW));
    this.canvas.width = Math.round(w * Math.min(R.maxDpr, window.devicePixelRatio || 1));
    this.canvas.height = Math.round(this.canvas.width / R.aspect);
    host.querySelector('.es-reel-empty')?.remove();
    host.append(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.stats_ = { clip: -1, clips: this.list.length, time: 0, framesDrawn: 0, loops: 0, entities: 0, hasOwner: false, dataFrames: data.frames.length, source };
    // the live round's flashlight follows the replayed owner's camera
    stage.lights.attachToCamera(stage.camera);
    stage.post.setProximity(0);
    stage.post.setDowned(false);
    stage.post.setHunterVision(false);
    // the camcorder look as a tape played back (render: softer, washed, head-switching noise; tracking at each cue)
    stage.post.setCamcorder({ on: true, battery: 1, nightVision: true });
    stage.post.setPlayback(true);
    this.begin(0);
  }

  get stats(): ReelStats { return { ...this.stats_ }; }
  get playing(): boolean { return !this.done && this.list.length > 0; }

  /** Next clip now (the debrief's skip button). */
  skip(): void {
    if (this.done || !this.list.length) return;
    this.next();
  }

  private begin(i: number): void {
    this.i = i;
    this.t = 0;
    this.lastTime = -Infinity;
    const c = this.list[i];
    this.stats_.clip = c ? c.index : -1;
    if (c) this.cb.onClip(c.index, 0);
    this.stage.post.playbackCue(); // tracking lines roll in at every clip start
  }

  private next(): void {
    if (this.i + 1 < this.list.length) { this.gap = R.gapS; this.begin(this.i + 1); return; }
    if (R.loop) { this.stats_.loops++; this.gap = R.gapS; this.begin(0); return; }
    this.done = true;
    this.cb.onClip(-1, 1);
    this.cb.onDone?.();
  }

  update(dt: number): void {
    if (this.disposed || !this.list.length || !this.ctx) return;
    if (this.done) return;
    if (this.gap > 0) {
      this.gap -= dt;
      this.ctx.fillStyle = '#000';
      this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    const { clip, index } = this.list[this.i];
    const start = clip.t0 - R.leadS, end = clip.t1 + R.tailS;
    const time = Math.min(end, start + this.t);
    this.t += dt;
    this.stats_.time = time;
    this.cb.onClip(index, Math.max(0, Math.min(1, (time - start) / Math.max(0.01, end - start))));
    this.applyEvents(time);
    const sample = sampleFrames(this.data.frames, time, R.maxGapS);
    const owner = sample.get(clip.player) ?? null;
    this.stats_.hasOwner = !!owner;
    this.stats_.entities = sample.size;
    this.place(sample, clip.player, time, dt);
    this.render(owner, time, dt);
    if (start + this.t >= end) this.next();
  }

  /** Doors, lights, items and scares inside the clip window happen as they did (once per pass). */
  private applyEvents(time: number): void {
    const s = this.stage;
    for (const { t, ev } of this.data.events) {
      if (t <= this.lastTime || t > time) continue;
      switch (ev.e) {
        case 'door': s.view.setDoor(ev.door); s.collision.setDoorOpen(ev.door.id, ev.door.open); break;
        case 'light': s.view.setLight(ev.light); s.lights.setFixtureMode(ev.light.id, ev.light.mode); break;
        case 'item': s.view.setItem(ev.item); break;
        case 'scare': if (ev.kind !== CLIENT.wetPrints.kind) s.view.playScare(ev.kind, ev.id, ev.params); break;
        default: break;
      }
    }
    this.lastTime = time;
  }

  private place(sample: Map<string, ReelEntityFrame>, ownerId: string, time: number, dt: number): void {
    const seen = new Set<string>();
    let flashIdx = 0;
    for (const e of sample.values()) {
      seen.add(e.id);
      if (e.kind === 'player') {
        let a = this.avatars.get(e.id);
        if (!a) {
          const r = this.roster.get(e.id);
          const view = new HumanoidView(r?.outfit ?? 'default', e.id);
          view.root.name = `reel:${e.id}`;
          this.stage.scene.add(view.root);
          a = { view, flash: -1 };
          this.avatars.set(e.id, a);
        }
        const v = a.view;
        // the owner holds the camera: their own body is not in their footage
        v.root.visible = e.id !== ownerId && e.life !== 'spectator' && e.life !== 'escaped';
        v.root.position.set(e.pos.x, e.pos.y, e.pos.z);
        v.setState({
          gait: e.gait ?? 'idle', stance: e.stance ?? 'stand', life: e.life ?? 'alive', speed: speedAt(this.data.frames, e.id, time, R.maxGapS),
          yaw: e.yaw, pitch: e.pitch, flashlight: !!e.flashlight, camcorder: !!e.camcorder, hidden: false,
        });
        v.update(dt);
        // other players' flashlights light the replay (the pool's 3 remote lights)
        if (e.id !== ownerId && flashIdx < 3) {
          const fl = this.stage.lights.remote(flashIdx as 0 | 1 | 2);
          if (a.flash !== flashIdx) {
            v.root.updateMatrixWorld(true);
            const m = v.flashlightMount();
            fl.attachTo(m.obj, m.offset, m.aim);
            a.flash = flashIdx;
          }
          fl.setOn(!!e.flashlight && v.root.visible);
          flashIdx++;
        }
      } else {
        let m = this.monsters.get(e.id);
        const kind = e.monsterKind ?? 'clerk';
        if (!m || m.kind !== kind) {
          if (m) { m.dispose(); m.root.removeFromParent(); }
          m = new MonsterView(kind);
          m.root.name = `reel:${e.id}`;
          this.stage.scene.add(m.root);
          this.monsters.set(e.id, m);
        }
        m.root.position.set(e.pos.x, e.pos.y, e.pos.z);
        const snap: MonsterSnap = {
          id: e.id, kind, pos: { ...e.pos }, yaw: e.yaw, headYaw: e.headYaw ?? 0, headPitch: e.headPitch ?? 0, pose: e.pose ?? 'still',
          ai: 'patrol', targetId: null, controlledBy: null, dragging: null, variant: e.variant, disguise: e.disguise ?? null,
        };
        m.root.visible = true;
        m.setState(snap, dt);
        m.update(dt, this.stage.camera.position);
      }
    }
    for (; flashIdx < 3; flashIdx++) this.stage.lights.remote(flashIdx as 0 | 1 | 2).setOn(false);
    for (const [id, a] of this.avatars) if (!seen.has(id)) a.view.root.visible = false;
    for (const [id, m] of this.monsters) if (!seen.has(id)) m.root.visible = false;
  }

  private render(owner: ReelEntityFrame | null, time: number, dt: number): void {
    const s = this.stage;
    const cam = s.camera;
    if (owner) {
      cam.position.set(owner.pos.x, owner.pos.y + reelEyeY(owner), owner.pos.z);
      cam.rotation.set(owner.pitch, owner.yaw, 0, 'YXZ');
    }
    cam.fov = CLIENT.camera.fovCamcorder;
    cam.aspect = s.rc.width / Math.max(1, s.rc.height);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    const lit = !!owner?.flashlight && (owner.life === 'alive' || owner.life === 'downed');
    s.lights.local.setOn(lit);
    s.lights.local.setFlicker(0);
    s.lights.setIR(true);
    s.lights.update(dt, cam.position, time);
    s.atmosphere.update(dt, cam, lit, time);
    s.view.update(dt, time, cam);
    s.post.setCamcorder({ on: true, battery: 1, nightVision: true });
    s.post.render(dt);
    // copy the centre (camcorder aspect) of the game canvas into the reel canvas, in the same task as the render
    const src = s.rc.renderer.domElement;
    const sw = src.width, sh = src.height;
    let cw = sw, ch = Math.round(sw / R.aspect);
    if (ch > sh) { ch = sh; cw = Math.round(sh * R.aspect); }
    this.ctx!.drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, this.canvas.width, this.canvas.height);
    this.stats_.framesDrawn++;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const a of this.avatars.values()) { a.view.dispose(); a.view.root.removeFromParent(); }
    for (const m of this.monsters.values()) { m.dispose(); m.root.removeFromParent(); }
    this.avatars.clear();
    this.monsters.clear();
    this.canvas.remove();
    this.stage.post.setPlayback(false);
    this.stage.dispose();
  }
}
