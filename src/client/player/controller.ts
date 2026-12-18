// Local player movement prediction: capsule through the shared CollisionWorld, gait speeds, accel/decel,
// stamina gating mirrored from the host snapshot, crouch eye lerp, head bob and footstep timing.
// No three.js here (unit-tested against a stub ICollisionWorld).
import type { ICollisionWorld } from '../../level/api';
import type { Gait, Stance, Vec3 } from '../../sim/types';
import { TUNING } from '../../core/config';
import { CLIENT, DEG } from '../config';

type PlayerTuning = typeof TUNING.player;

export interface MoveInput {
  /** -1..1, forward is +1 */
  forward: number;
  /** -1..1, right is +1 */
  strafe: number;
  run: boolean;
  /** crouch key edge (toggle mode) or held state (hold mode) */
  crouchPressed: boolean;
  crouchHeld: boolean;
}

export const NO_MOVE: MoveInput = { forward: 0, strafe: 0, run: false, crouchPressed: false, crouchHeld: false };

/** Step interval for a gait from tuning (seconds per footstep); 0 = no steps. */
export function stepInterval(gait: Gait, tp: PlayerTuning = TUNING.player): number {
  switch (gait) {
    case 'sneak': return tp.stepIntervalSneak;
    case 'walk': return tp.stepIntervalWalk;
    case 'run': return tp.stepIntervalRun;
    default: return 0;
  }
}

export function gaitSpeed(gait: Gait, tp: PlayerTuning = TUNING.player): number {
  switch (gait) {
    case 'sneak': return tp.speedSneak;
    case 'walk': return tp.speedWalk;
    case 'run': return tp.speedRun;
    default: return 0;
  }
}

/**
 * Footstep clock shared by the local controller and remote avatars: the phase advances by PI per step interval,
 * a step fires on every multiple of PI. Head bob reads the same phase, so bob and steps cannot drift apart.
 */
export class StepClock {
  phase = 0;
  /** advance; returns how many footsteps fired (0, or 1; 2 only on a huge dt) */
  advance(dt: number, gait: Gait, tp: PlayerTuning = TUNING.player): number {
    const iv = stepInterval(gait, tp);
    if (iv <= 0) return 0;
    const before = Math.floor(this.phase / Math.PI);
    this.phase += (Math.PI * dt) / iv;
    const after = Math.floor(this.phase / Math.PI);
    if (this.phase > 1e6) this.phase -= Math.PI * 2 * Math.floor(1e6 / (Math.PI * 2));
    return Math.max(0, after - before);
  }
}

export interface ControllerAuth {
  /** cannot move at all (downed, hidden, spectator, escaped, catch freeze, round not in play) */
  frozen: boolean;
}

export interface ControllerFrame {
  steps: number;
  gait: Gait;
  blocked: boolean;
}

function wrapAngle(a: number): number {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}

export class LocalPlayerController {
  pos: Vec3;
  vx = 0;
  vz = 0;
  vy = 0;
  yaw: number;
  pitch = 0;
  stance: Stance = 'stand';
  gait: Gait = 'idle';
  eyeY: number;
  /** predicted stamina (host-authoritative; resynced from every snapshot) */
  stamina = 1;
  private regenWait = 0;
  private running = false;
  readonly clock = new StepClock();
  private bobAmp = 0;
  /** pending correction blend (from a host 'correct' event) */
  private corr: { dx: number; dy: number; dz: number; left: number; total: number } | null = null;
  /** forced burst along the facing (hunt-mode lunge), set by lunge() */
  private burst: { speed: number; left: number } | null = null;
  headBobScale = 1;

  constructor(spawn: Vec3, yaw: number, private tp: PlayerTuning = TUNING.player) {
    this.pos = { ...spawn };
    this.yaw = yaw;
    this.eyeY = tp.eyeStand;
  }

  get height(): number { return this.stance === 'crouch' ? this.tp.crouchHeight : this.tp.height; }
  get speed(): number { return Math.hypot(this.vx, this.vz); }

  look(dYaw: number, dPitch: number): void {
    this.yaw = wrapAngle(this.yaw + dYaw);
    const lim = this.tp.pitchLimitDeg * DEG;
    this.pitch = Math.max(-lim, Math.min(lim, this.pitch + dPitch));
  }

  /** Mirror of the authoritative stamina from the newest snapshot. */
  syncStamina(s: number): void { this.stamina = s; }

  /** Host correction: snap when far, blend when near. */
  correct(target: Vec3): void {
    const dx = target.x - this.pos.x, dy = target.y - this.pos.y, dz = target.z - this.pos.z;
    const d = Math.hypot(dx, dy, dz);
    if (d < CLIENT.correction.ignoreBelowM) return;
    if (d >= CLIENT.correction.snapM) { this.teleport(target); return; }
    this.corr = { dx, dy, dz, left: CLIENT.correction.blendS, total: CLIENT.correction.blendS };
  }

  teleport(p: Vec3): void {
    this.pos = { ...p };
    this.vx = 0; this.vz = 0; this.vy = 0;
    this.corr = null;
    this.burst = null;
  }

  /** A short burst at `speed` along the facing for `seconds`, whatever the keys say (the host's lunge, predicted). */
  lunge(speed: number, seconds: number): void { this.burst = seconds > 0 && speed > 0 ? { speed, left: seconds } : null; }

  get lunging(): boolean { return !!this.burst; }

  update(dt: number, inp: MoveInput, world: ICollisionWorld, auth: ControllerAuth): ControllerFrame {
    const tp = this.tp;
    // stance
    if (!auth.frozen) {
      if (CLIENT.controller.crouchToggle) {
        if (inp.crouchPressed) this.stance = this.stance === 'crouch' ? 'stand' : 'crouch';
      } else this.stance = inp.crouchHeld ? 'crouch' : 'stand';
    }
    const fwd = auth.frozen ? 0 : inp.forward;
    const str = auth.frozen ? 0 : inp.strafe;
    const len = Math.hypot(fwd, str);
    const moving = len > 0.01;
    // run gating: needs stamina >= staminaMinToRun to start, > 0 to continue
    const wantRun = !auth.frozen && inp.run && moving;
    if (wantRun && this.stance === 'crouch' && CLIENT.controller.runStandsUp) this.stance = 'stand';
    const canRun = this.stamina > 0 && (this.running || this.stamina >= tp.staminaMinToRun);
    this.running = wantRun && canRun && this.stance === 'stand';

    const target: Gait = !moving ? 'idle' : this.stance === 'crouch' ? 'sneak' : this.running ? 'run' : 'walk';
    const targetSpeed = gaitSpeed(target, tp);
    // desired velocity in world space; yaw 0 looks toward -Z
    let dirX = 0, dirZ = 0;
    if (moving) {
      const nf = fwd / Math.max(1, Math.hypot(fwd, str));
      const ns = str / Math.max(1, Math.hypot(fwd, str));
      const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
      dirX = -sy * nf + cy * ns;
      dirZ = -cy * nf - sy * ns;
    }
    const tvx = dirX * targetSpeed, tvz = dirZ * targetSpeed;
    const dvx = tvx - this.vx, dvz = tvz - this.vz;
    const dv = Math.hypot(dvx, dvz);
    const speeding = Math.hypot(tvx, tvz) > this.speed;
    const rate = (speeding ? tp.accel : tp.decel) * dt;
    if (dv <= rate || dv < 1e-6) { this.vx = tvx; this.vz = tvz; } else { this.vx += (dvx / dv) * rate; this.vz += (dvz / dv) * rate; }
    if (this.burst) {
      if (auth.frozen) this.burst = null;
      else {
        this.vx = -Math.sin(this.yaw) * this.burst.speed;
        this.vz = -Math.cos(this.yaw) * this.burst.speed;
        this.burst.left -= dt;
        if (this.burst.left <= 0) this.burst = null;
      }
    }

    // gravity
    this.vy -= tp.gravity * dt;
    const delta = { x: this.vx * dt, y: this.vy * dt, z: this.vz * dt };
    const before = { ...this.pos };
    const res = world.moveCapsule(this.pos, delta, tp.radius, this.height);
    this.pos = { ...res.pos };
    if (this.pos.y < 0) { this.pos.y = 0; } // nothing goes under the floor (GAME.md §6)
    if (res.grounded || this.pos.y <= 0) this.vy = 0;
    // velocity after collision (wall slide kills the blocked component)
    if (dt > 0) {
      const ax = (this.pos.x - before.x) / dt, az = (this.pos.z - before.z) / dt;
      if (res.blocked) { this.vx = ax; this.vz = az; }
    }
    // correction blend
    if (this.corr) {
      const c = this.corr;
      const step = Math.min(dt, c.left) / c.total;
      const moved = world.moveCapsule(this.pos, { x: c.dx * step, y: c.dy * step, z: c.dz * step }, tp.radius, this.height);
      this.pos = { ...moved.pos };
      c.left -= dt;
      if (c.left <= 0) this.corr = null;
    }

    // stamina prediction (the snapshot overwrites it 15x/s; this only fills the gaps)
    if (CLIENT.controller.staminaPredict) {
      if (this.running) { this.stamina = Math.max(0, this.stamina - tp.staminaRunDrain * dt); this.regenWait = tp.staminaRegenDelayS; }
      else if (this.regenWait > 0) this.regenWait -= dt;
      else this.stamina = Math.min(1, this.stamina + tp.staminaRegen * dt);
    }

    // gait reported to the host: from actual horizontal speed so walking into a wall is not "running"
    const actual = this.speed;
    this.gait = actual < CLIENT.controller.idleSpeed ? 'idle' : this.burst ? 'run' : target === 'idle' ? 'walk' : target;

    // eye height
    const eyeTarget = this.stance === 'crouch' ? tp.eyeCrouch : tp.eyeStand;
    this.eyeY += (eyeTarget - this.eyeY) * Math.min(1, tp.eyeLerp * dt);

    // footsteps + bob share one clock
    const steps = this.clock.advance(dt, this.gait, tp);
    const ampTarget = this.gait === 'run' ? tp.headBobRun : this.gait === 'walk' ? tp.headBobWalk
      : this.gait === 'sneak' ? tp.headBobWalk * CLIENT.headBob.sneakFactor : 0;
    this.bobAmp += (ampTarget - this.bobAmp) * Math.min(1, CLIENT.headBob.ampLerp * dt);
    return { steps, gait: this.gait, blocked: res.blocked };
  }

  /** Head bob offsets in camera space (metres, radians). */
  bob(): { x: number; y: number; roll: number } {
    const a = this.bobAmp * this.headBobScale;
    const p = this.clock.phase;
    return {
      x: a * CLIENT.headBob.swayFactor * Math.sin(p),
      y: a * (Math.abs(Math.sin(p)) - 0.5),
      roll: a > 0 ? CLIENT.headBob.rollDeg * DEG * Math.sin(p) * (a / Math.max(1e-6, TUNING.player.headBobRun)) : 0,
    };
  }

  /** World eye position without bob. */
  eye(): Vec3 { return { x: this.pos.x, y: this.pos.y + this.eyeY, z: this.pos.z }; }
}

/** View direction for a yaw/pitch (yaw 0 = -Z). */
export function viewDir(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
}

export { wrapAngle };
