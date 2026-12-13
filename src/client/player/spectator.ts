// Spectator / escaped: follow-cam behind a living teammate (LMB cycles), camcorder view forced by the caller.
import type { ICollisionWorld } from '../../level/api';
import type { PlayerId, PlayerSnap, Vec3 } from '../../sim/types';
import { TUNING } from '../../core/config';
import { CLIENT } from '../config';

/** Next followable teammate after `current` (sorted by id, alive only); null when nobody is left. */
export function nextTarget(players: Array<Pick<PlayerSnap, 'id' | 'life'>>, current: PlayerId | null, self: PlayerId): PlayerId | null {
  const ids = players.filter((p) => p.id !== self && p.life === 'alive').map((p) => p.id).sort();
  if (ids.length === 0) return null;
  if (current === null) return ids[0];
  const i = ids.indexOf(current);
  return ids[(i + 1) % ids.length];
}

export class SpectatorCam {
  target: PlayerId | null = null;
  pos: Vec3 | null = null;

  /** Keep a valid target (cycles when the followed player stops being alive). */
  ensure(players: Array<Pick<PlayerSnap, 'id' | 'life'>>, self: PlayerId): PlayerId | null {
    const cur = this.target ? players.find((p) => p.id === this.target) : undefined;
    if (!cur || cur.life !== 'alive') this.target = nextTarget(players, null, self);
    return this.target;
  }

  cycle(players: Array<Pick<PlayerSnap, 'id' | 'life'>>, self: PlayerId): PlayerId | null {
    this.target = nextTarget(players, this.target, self);
    return this.target;
  }

  /** Camera pose behind the target's head, pulled in front of walls. */
  pose(dt: number, t: { pos: Vec3; yaw: number; pitch: number; stance: 'stand' | 'crouch' }, world: ICollisionWorld | null): { pos: Vec3; yaw: number; pitch: number } {
    const c = CLIENT.spectator;
    const eyeY = t.stance === 'crouch' ? TUNING.player.eyeCrouch : TUNING.player.eyeStand;
    const head: Vec3 = { x: t.pos.x, y: t.pos.y + eyeY + c.heightM, z: t.pos.z };
    // behind = opposite of the view direction (yaw 0 looks toward -Z, so behind is +Z)
    const back: Vec3 = { x: Math.sin(t.yaw), y: 0, z: Math.cos(t.yaw) };
    let dist = c.distM;
    if (world) {
      const hit = world.raycast(head, back, c.distM + c.wallPadM);
      if (hit) dist = Math.max(0.05, hit.dist - c.wallPadM);
    }
    const want: Vec3 = { x: head.x + back.x * dist, y: head.y, z: head.z + back.z * dist };
    if (!this.pos) this.pos = want;
    else {
      const k = Math.min(1, c.lerp * dt);
      this.pos = { x: this.pos.x + (want.x - this.pos.x) * k, y: this.pos.y + (want.y - this.pos.y) * k, z: this.pos.z + (want.z - this.pos.z) * k };
    }
    return { pos: this.pos, yaw: t.yaw, pitch: t.pitch * 0.5 };
  }

  reset(): void { this.target = null; this.pos = null; }
}
