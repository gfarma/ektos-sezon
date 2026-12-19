import { describe, expect, it } from 'vitest';
import { TUNING } from '../../core/config';
import { CLIENT, DEG } from '../config';
import { InputState, lookDelta, resolveBindings } from './input';
import { LocalPlayerController, NO_MOVE, StepClock, viewDir, type MoveInput } from './controller';
import { BoxRoomWorld } from './testworld';
import { clampHideLook, HideTween } from './hiding';
import { PingWheel, PING_ORDER } from './pings';
import { pingSegmentAt } from '../../ui/overlays';
import { catchCamPose, catchDuration, catchLightLevel, catchLightPos, faceViewDir, frameFace, lookAtAngles, snapTime } from './catchcam';
import { pickDowned, pickInteractable, promptKey, type InteractTarget } from './interact';
import { patchLift, ViewModel, VM_LIFT_KEY } from './viewmodel';
import * as THREE from 'three';
import { nextTarget } from './spectator';
import { ringKey } from './rings';
import { hasString } from '../../core/strings';
import OBJECTIVES from '../../config/objectives.json';
import { panelText } from '../../sim/objective';

const P = TUNING.player;
const DT = 1 / 60;

function run(c: LocalPlayerController, w: BoxRoomWorld, seconds: number, inp: Partial<MoveInput>, frozen = false) {
  let steps = 0;
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) steps += c.update(DT, { ...NO_MOVE, ...inp }, w, { frozen }).steps;
  return steps;
}

describe('InputState', () => {
  const b = resolveBindings();
  it('edge detection: pressed once, held, released once', () => {
    const s = new InputState(b);
    s.codeDown('KeyW');
    expect(s.pressed('forward')).toBe(true);
    expect(s.down('forward')).toBe(true);
    s.endFrame();
    expect(s.pressed('forward')).toBe(false);
    s.codeDown('KeyW'); // key repeat
    expect(s.pressed('forward')).toBe(false);
    s.codeUp('KeyW');
    expect(s.released('forward')).toBe(true);
    expect(s.down('forward')).toBe(false);
  });
  it('two codes on one action: no second edge, release only when both are up', () => {
    const s = new InputState(b);
    s.codeDown('ShiftLeft'); s.endFrame();
    s.codeDown('ShiftRight');
    expect(s.pressed('run')).toBe(false);
    s.codeUp('ShiftLeft');
    expect(s.released('run')).toBe(false);
    expect(s.down('run')).toBe(true);
    s.codeUp('ShiftRight');
    expect(s.released('run')).toBe(true);
  });
  it('press and release inside one frame still reports pressed', () => {
    const s = new InputState(b);
    s.codeDown('KeyE'); s.codeUp('KeyE');
    expect(s.pressed('use')).toBe(true);
    expect(s.released('use')).toBe(true);
    expect(s.down('use')).toBe(false);
  });
  it('mouse buttons are bindable codes; releaseAll ends every hold with a released edge', () => {
    const s = new InputState(b);
    s.codeDown('Mouse2'); s.codeDown('KeyQ'); s.endFrame();
    expect(s.down('camcorder')).toBe(true);
    s.releaseAll();
    expect(s.down('camcorder')).toBe(false);
    expect(s.released('camcorder')).toBe(true);
    expect(s.released('ping')).toBe(true);
    expect(s.heldCodes().length).toBe(0);
  });
  it('mouse delta accumulates, is clamped per event and consumed once', () => {
    const s = new InputState(b);
    s.addMouse(10, -4); s.addMouse(5, 1);
    expect(s.consumeMouse()).toEqual({ dx: 15, dy: -3 });
    expect(s.consumeMouse()).toEqual({ dx: 0, dy: 0 });
    s.addMouse(100000, 0);
    expect(s.consumeMouse().dx).toBe(CLIENT.look.maxPixelsPerFrame);
  });
  it('look: right turns right (yaw decreases), invert flips pitch', () => {
    const d = lookDelta(10, 10, 1, false);
    expect(d.dYaw).toBeLessThan(0);
    expect(d.dPitch).toBeLessThan(0);
    expect(lookDelta(10, 10, 1, true).dPitch).toBeGreaterThan(0);
  });
  it('settings override bindings per action', () => {
    const r = resolveBindings({ use: ['KeyR'] });
    expect(r.use).toEqual(['KeyR']);
    expect(r.forward).toEqual(['KeyW']);
  });
});

describe('LocalPlayerController', () => {
  it('walks forward (yaw 0 = -Z) at speedWalk, with footsteps every stepIntervalWalk', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 5, y: 0, z: 9 }, 0);
    const steps = run(c, w, 3, { forward: 1 });
    expect(c.speed).toBeCloseTo(P.speedWalk, 3);
    const expected = 3 * P.speedWalk - (P.speedWalk * P.speedWalk) / (2 * P.accel);
    expect(9 - c.pos.z).toBeGreaterThan(expected - 0.05);
    expect(9 - c.pos.z).toBeLessThan(expected + 0.05);
    expect(Math.abs(c.pos.x - 5)).toBeLessThan(1e-9);
    expect(c.gait).toBe('walk');
    // steps fire at multiples of the interval while the gait is walk (first frame is idle until speed > idleSpeed)
    expect(steps).toBeGreaterThanOrEqual(Math.floor(3 / P.stepIntervalWalk) - 1);
    expect(steps).toBeLessThanOrEqual(Math.floor(3 / P.stepIntervalWalk));
  });
  it('strafe right at yaw 0 moves +X; after turning right 90 deg forward moves +X', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 2, y: 0, z: 5 }, 0);
    run(c, w, 1, { strafe: 1 });
    expect(c.pos.x).toBeGreaterThan(3.5);
    const c2 = new LocalPlayerController({ x: 2, y: 0, z: 5 }, 0);
    c2.look(-Math.PI / 2, 0);
    const d = viewDir(c2.yaw, 0);
    expect(d.x).toBeCloseTo(1, 6);
    run(c2, w, 1, { forward: 1 });
    expect(c2.pos.x).toBeGreaterThan(3.5);
    expect(Math.abs(c2.pos.z - 5)).toBeLessThan(1e-6);
  });
  it('runs at speedRun and drains stamina; cannot START a run below staminaMinToRun', () => {
    const w = new BoxRoomWorld(0, 100, 0, 100);
    const c = new LocalPlayerController({ x: 50, y: 0, z: 90 }, 0);
    run(c, w, 2, { forward: 1, run: true });
    expect(c.gait).toBe('run');
    expect(c.speed).toBeCloseTo(P.speedRun, 3);
    expect(c.stamina).toBeCloseTo(1 - P.staminaRunDrain * 2, 1);
    // planted: low stamina → walk, never run
    const c2 = new LocalPlayerController({ x: 50, y: 0, z: 90 }, 0);
    c2.syncStamina(P.staminaMinToRun * 0.5);
    // regen while walking would reach the threshold after (min/2)/regen seconds; stay well inside that
    const t = (P.staminaMinToRun * 0.5) / P.staminaRegen * 0.6;
    run(c2, w, t, { forward: 1, run: true });
    expect(c2.gait).toBe('walk');
    expect(c2.speed).toBeLessThanOrEqual(P.speedWalk + 1e-9);
    // ...and once regen crosses staminaMinToRun the run starts
    run(c2, w, t, { forward: 1, run: true });
    expect(c2.gait).toBe('run');
  });
  it('stops running when stamina hits 0 mid-run', () => {
    const w = new BoxRoomWorld(0, 200, 0, 200);
    const c = new LocalPlayerController({ x: 100, y: 0, z: 190 }, 0);
    c.syncStamina(0.05);
    // 0.05 >= minToRun? no (0.2): so seed a running state first with enough stamina
    c.syncStamina(P.staminaMinToRun);
    run(c, w, P.staminaMinToRun / P.staminaRunDrain + 0.5, { forward: 1, run: true });
    expect(c.stamina).toBe(0);
    expect(c.gait).toBe('walk');
  });
  it('frozen: no motion, no steps', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 5, y: 0, z: 5 }, 0);
    const steps = run(c, w, 2, { forward: 1, run: true }, true);
    expect(c.pos.x).toBe(5); expect(c.pos.z).toBe(5);
    expect(steps).toBe(0);
    expect(c.gait).toBe('idle');
  });
  it('walking into a wall: blocked, gait idle, no footsteps, position at wall minus radius', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 5, y: 0, z: 1 }, 0);
    run(c, w, 1, { forward: 1 });
    const steps = run(c, w, 2, { forward: 1 });
    expect(c.pos.z).toBeCloseTo(P.radius, 6);
    expect(c.gait).toBe('idle');
    expect(steps).toBe(0);
  });
  it('crouch toggles: sneak speed, eye lerps to eyeCrouch; run stands up', () => {
    const w = new BoxRoomWorld(0, 100, 0, 100);
    const c = new LocalPlayerController({ x: 50, y: 0, z: 90 }, 0);
    c.update(DT, { ...NO_MOVE, crouchPressed: true }, w, { frozen: false });
    run(c, w, 2, { forward: 1 });
    expect(c.stance).toBe('crouch');
    expect(c.gait).toBe('sneak');
    expect(c.speed).toBeCloseTo(P.speedSneak, 3);
    expect(c.eyeY).toBeCloseTo(P.eyeCrouch, 2);
    run(c, w, 0.5, { forward: 1, run: true });
    expect(c.stance).toBe('stand');
    expect(c.gait).toBe('run');
  });
  it('gravity lands on the floor, never below it', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 5, y: 1, z: 5 }, 0);
    run(c, w, 1, {});
    expect(c.pos.y).toBe(0);
  });
  it('host correction: small → blended over blendS, large → snapped', () => {
    const w = new BoxRoomWorld();
    const c = new LocalPlayerController({ x: 5, y: 0, z: 5 }, 0);
    c.correct({ x: 5.5, y: 0, z: 5 });
    expect(c.pos.x).toBe(5);
    run(c, w, CLIENT.correction.blendS + 0.05, {});
    expect(c.pos.x).toBeCloseTo(5.5, 3);
    c.correct({ x: 8, y: 0, z: 8 });
    expect(c.pos).toEqual({ x: 8, y: 0, z: 8 });
  });
  it('pitch is limited to pitchLimitDeg', () => {
    const c = new LocalPlayerController({ x: 0, y: 0, z: 0 }, 0);
    c.look(0, 10);
    expect(c.pitch).toBeCloseTo(P.pitchLimitDeg * DEG, 9);
  });
  it('head bob: zero when idle, bounded by headBobRun when running', () => {
    const w = new BoxRoomWorld(0, 100, 0, 100);
    const c = new LocalPlayerController({ x: 50, y: 0, z: 90 }, 0);
    let maxY = 0, minY = 0;
    for (let i = 0; i < 120; i++) { c.update(DT, { ...NO_MOVE, forward: 1, run: true }, w, { frozen: false }); const b = c.bob(); maxY = Math.max(maxY, b.y); minY = Math.min(minY, b.y); }
    expect(maxY - minY).toBeGreaterThan(P.headBobRun * 0.5);
    expect(maxY - minY).toBeLessThanOrEqual(P.headBobRun + 1e-9);
    run(c, w, 2, {});
    expect(Math.abs(c.bob().y)).toBeLessThan(0.002);
  });
});

describe('StepClock', () => {
  it('fires one step per interval per gait; none when idle', () => {
    const k = new StepClock();
    let n = 0;
    for (let i = 0; i < 600; i++) n += k.advance(1 / 60, 'run');
    expect(n).toBe(Math.floor(10 / P.stepIntervalRun));
    const k2 = new StepClock();
    let m = 0;
    for (let i = 0; i < 600; i++) m += k2.advance(1 / 60, 'idle');
    expect(m).toBe(0);
  });
});

describe('hide view', () => {
  it('clamps yaw around the base yaw across the ±PI wrap', () => {
    // planted wrap case: base 3.0, yaw -3.0 is only 0.283 rad away (inside the limit) and must stay unchanged
    const r = clampHideLook(-3.0, 0, 3.0, 'wardrobe');
    expect(r.yaw).toBeCloseTo(-3.0, 9);
    const lim = CLIENT.hide.limits.wardrobe.yawDeg * DEG;
    const r2 = clampHideLook(3.0 - 1.5, 0, 3.0, 'wardrobe');
    expect(r2.yaw).toBeCloseTo(3.0 - lim, 9);
    const r3 = clampHideLook(0, 1.2, 0, 'under_bed');
    expect(r3.pitch).toBeCloseTo(CLIENT.hide.limits.under_bed.pitchDeg * DEG, 9);
    expect(clampHideLook(0, 0, 0, 'unknown_kind').yaw).toBe(0);
  });
  it('tween reaches the target in tweenS', () => {
    const tw = new HideTween();
    tw.begin({ x: 0, y: 1.6, z: 0 }, 0, 0);
    const to = { pos: { x: 1, y: 1.55, z: 0.3 }, yaw: Math.PI - 0.1, pitch: 0 };
    let p = tw.step(0, to);
    expect(p.pos.x).toBe(0);
    for (let t = 0; t < CLIENT.hide.tweenS + 0.02; t += 1 / 60) p = tw.step(1 / 60, to);
    expect(p.pos.x).toBeCloseTo(1, 9);
    expect(p.yaw).toBeCloseTo(Math.PI - 0.1, 9);
    expect(tw.active).toBe(false);
  });
});

describe('ping wheel', () => {
  const n = PING_ORDER.length;
  const dz = CLIENT.ping.deadzonePx;
  it('segment math (ui pingSegmentAt, the one source): up is segment 0, clockwise after it, dead zone is -1', () => {
    const seg = (deg: number) => pingSegmentAt(Math.cos(deg * DEG) * 100, Math.sin(deg * DEG) * 100);
    const start = CLIENT.ping.startAngleDeg, step = 360 / n;
    expect(seg(start)).toBe(0);
    expect(seg(start + step)).toBe(1);
    expect(seg(start + 3 * step)).toBe(3 % n);
    expect(seg(start + step / 2 - 1)).toBe(0);
    expect(seg(start - step / 2 + 1)).toBe(0);
    expect(seg(start - step)).toBe(n - 1);
    expect(pingSegmentAt(dz * 0.5, 0)).toBe(-1);
  });
  it('downed default is help; moving out of the dead zone overrides it', () => {
    const w = new PingWheel();
    w.begin(true);
    expect(PING_ORDER[w.selected]).toBe('help');
    w.move(0, -200);
    expect(w.end()).toBe(PING_ORDER[0]);
    w.begin(false);
    w.move(3, 3);
    expect(w.end()).toBeNull();
  });
});

describe('catch cam', () => {
  const c = CLIENT.catchCam, f = c.framing;
  const open = () => true;
  const start = { pos: { x: 0, y: 1.62, z: 0 }, yaw: 0, pitch: 0, roll: 0, fov: 75 };
  const feet = { x: 0, y: 0, z: 0 };
  // a monster 0.4 m in front (-Z), its face at 1.9 m, looking back at the victim (+Z)
  const face = { x: 0, y: 1.9, z: -0.4 };
  const len = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z);

  it('frames the face along the head\'s own forward, its tilt held, upright', () => {
    const level = faceViewDir({ x: 0, y: 0, z: 1 }, Math.PI);
    expect(level.z).toBeCloseTo(1, 9);
    // bent over the victim (looking 60 degrees down): seen from under it, at most elevDownDeg
    const bent = faceViewDir({ x: 0, y: -Math.sin(60 * DEG), z: Math.cos(60 * DEG) }, Math.PI);
    expect(Math.asin(bent.y) / DEG).toBeCloseTo(-f.elevDownDeg, 6);
    expect(bent.z).toBeGreaterThan(0);
    // thrown back (looking 70 degrees up): never from the ceiling
    expect(Math.asin(faceViewDir({ x: 0, y: Math.sin(70 * DEG), z: Math.cos(70 * DEG) }, 0).y) / DEG).toBeCloseTo(f.elevUpDeg, 6);
    // a head hanging straight down: the body's facing (yaw PI faces +Z), from under it
    const hung = faceViewDir({ x: 0, y: -1, z: 0.01 }, Math.PI);
    expect(hung.z).toBeGreaterThan(0.7);
    expect(hung.y).toBeLessThan(0);
    expect(len(hung)).toBeCloseTo(1, 9);
  });

  it('stands faceDistM out, looks back at the face; turns around it, then comes closer, where walls are', () => {
    const shot = frameFace(face, { x: 0, y: 0, z: 1 }, open);
    expect(shot.dist).toBe(c.faceDistM);
    expect(shot.pos.z).toBeCloseTo(face.z + c.faceDistM, 9);
    expect(shot.pos.y).toBeCloseTo(face.y, 9);
    expect(shot.yaw).toBeCloseTo(0, 9); // looking toward -Z, at the face
    expect(shot.pitch).toBeCloseTo(0, 9);
    // a wall right in front of the face (z > -0.3): the way straight out is blocked, a turned one is free
    const wall = (a: { z: number; x: number }, b: { z: number; x: number }) => Math.abs(b.x - a.x) > 0.05 || Math.max(a.z, b.z) < -0.3;
    const turned = frameFace(face, { x: 0, y: 0, z: 1 }, wall);
    expect(turned.dist).toBe(c.faceDistM);
    expect(Math.abs(turned.pos.x - face.x)).toBeGreaterThan(0.1);
    const back = lookAtAngles(turned.pos, face);
    expect(turned.yaw).toBeCloseTo(back.yaw, 9);
    // boxed in on every side but a little: closer, never closer than minDistM
    const box = (a: typeof face, b: typeof face) => len({ x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }) < f.minDistM + f.padM * 0.6;
    const close = frameFace(face, { x: 0, y: 0, z: 1 }, box);
    expect(close.dist).toBeLessThan(c.faceDistM);
    expect(close.dist).toBeGreaterThanOrEqual(f.minDistM - 1e-9);
    // never under the floor margin
    expect(frameFace({ x: 0, y: 0.2, z: 0 }, { x: 0, y: -0.6, z: 0.8 }, open).pos.y).toBeGreaterThanOrEqual(f.minY);
  });

  it('cuts when the camera starts inside or behind the head, travels when it starts in front', () => {
    const shot = frameFace(face, { x: 0, y: 0, z: 1 }, open);
    expect(snapTime(start.pos, shot, open)).toBe(c.snapS); // the victim's eye 0.4 m in front of the face
    expect(snapTime({ x: 0, y: 1.62, z: -0.45 }, shot, open)).toBe(0); // inside / behind the head
    expect(snapTime(start.pos, shot, () => false)).toBe(0); // something in the way
  });

  it('snaps (or cuts) to the face, holds still for the clean look, then shakes, ends in the downed pose', () => {
    const shot = frameFace(face, { x: 0, y: 0, z: 1 }, open);
    const p0 = catchCamPose(0, start, shot, feet, 75, c.snapS);
    expect(p0.pos).toEqual(start.pos);
    const cut = catchCamPose(0, start, shot, feet, 75, 0);
    expect(cut.pos).toEqual(shot.pos);
    expect(cut.roll).toBe(0);
    expect(cut.fov).toBe(c.fov);
    const clean = catchCamPose(c.snapS + c.cleanS * 0.5, start, shot, feet, 75, c.snapS);
    expect(clean.pos).toEqual(shot.pos);
    expect(clean.roll).toBe(0);
    const ph = catchCamPose(c.snapS + c.holdS * 0.5, start, shot, feet, 75, c.snapS);
    expect(ph.phase).toBe('hold');
    expect(len({ x: face.x - ph.pos.x, y: face.y - ph.pos.y, z: face.z - ph.pos.z }) - c.faceDistM).toBeLessThan(c.shake * 2);
    expect(Math.abs(ph.roll)).toBeLessThanOrEqual(c.shake);
    const pd = catchCamPose(catchDuration() + 0.01, start, shot, feet, 75, c.snapS);
    expect(pd.phase).toBe('done');
    expect(pd.pos.y).toBeCloseTo(CLIENT.downed.eyeY, 9);
    expect(pd.roll).toBeCloseTo(CLIENT.downed.rollDeg * DEG, 9);
    expect(pd.fov).toBe(75);
  });

  it('lights the face from below and to the side, from light.distM; closer (and dimmed to match) behind walls', () => {
    const shot = frameFace(face, { x: 0, y: 0, z: 1 }, open);
    const L = f.light;
    const lp = catchLightPos(shot, open);
    expect(lp.dist).toBeCloseTo(L.distM, 9);
    expect(len({ x: lp.pos.x - face.x, y: lp.pos.y - face.y, z: lp.pos.z - face.z })).toBeCloseTo(L.distM, 6);
    expect(lp.pos.x).toBeGreaterThan(face.x + 0.3); // right of a camera looking toward -Z is +X
    expect(face.y - lp.pos.y).toBeCloseTo(L.distM * Math.sin(L.downDeg * DEG), 6); // under the face
    expect(lp.pos.z).toBeGreaterThan(face.z); // on the camera's side
    expect(catchLightLevel(lp.dist)).toBe(L.level);
    // a wall 0.9 m out: it comes closer, and is dimmed so the face gets the same light
    const wall = (a: typeof face, b: typeof face) => Math.max(a.z, b.z) < face.z + 0.9;
    const near = catchLightPos(shot, wall);
    expect(near.dist).toBeLessThan(L.distM);
    expect(wall(near.pos, face)).toBe(true);
    expect(catchLightLevel(near.dist)).toBeCloseTo(L.level * (near.dist / L.distM) ** 2, 9);
  });
});

describe('interact', () => {
  const list: InteractTarget[] = [
    { id: 'door:1', kind: 'door', pos: { x: 0, y: 1, z: -1.5 }, radius: 0.6 },
    { id: 'item:1', kind: 'item', pos: { x: 0, y: 1, z: -1.4 }, radius: 0.25 },
    { id: 'hide:1', kind: 'hide', pos: { x: 2, y: 1, z: -1.5 }, radius: 0.5 },
    { id: 'item:far', kind: 'item', pos: { x: 0, y: 1, z: -6 }, radius: 0.3 },
  ];
  const eye = { x: 0, y: 1, z: 0 };
  it('prefers the item over the door it overlaps; respects range and aim', () => {
    expect(pickInteractable(eye, { x: 0, y: 0, z: -1 }, list, P.interactRange, null)?.id).toBe('item:1');
    const d = Math.hypot(2, 1.5);
    expect(pickInteractable(eye, { x: 2 / d, y: 0, z: -1.5 / d }, list, P.interactRange, null)?.id).toBe('hide:1');
    expect(pickInteractable(eye, { x: 0, y: 0, z: 1 }, list, P.interactRange, null)).toBeNull();
  });
  it('a wall between eye and target blocks it; a hide spot is judged by its standing point (losPos)', () => {
    const w = new BoxRoomWorld(-10, 10, -10, 10, [1]);
    const d = Math.hypot(2, 1.5);
    const dir = { x: 2 / d, y: 0, z: -1.5 / d };
    expect(pickInteractable(eye, dir, list, P.interactRange, w)).toBeNull();
    // furniture on the far side of the wall: its standing point is behind the wall too → blocked
    const behind = [{ ...list[2], losPos: { x: 1.6, y: 1, z: -1.2 } }];
    expect(pickInteractable(eye, dir, behind, P.interactRange, w)).toBeNull();
    // standing point on this side (the wall is the furniture's back): usable
    const near = [{ ...list[2], losPos: { x: 0.6, y: 1, z: -0.45 } }];
    expect(pickInteractable(eye, dir, near, P.interactRange, w)?.id).toBe('hide:1');
  });
  it('prompt keys follow door state and the hidden state', () => {
    const doors = new Map([['door:1', { id: 'door:1', open: false, locked: true, by: null }]]);
    const ctx = { doors, items: new Map(), carrying: [], exitItemKind: 'fuse' as const, exitOpen: false, hidden: false };
    expect(promptKey({ id: 'door:1', kind: 'door', dist: 1 }, ctx)?.key).toBe('client.prompt.door_locked');
    // the monster player while the hotel closes: the same locked door gives way to E (simcore hunterUse)
    expect(promptKey({ id: 'door:1', kind: 'door', dist: 1 }, { ...ctx, forceLocked: true })?.key).toBe('client.prompt.door_force');
    expect(hasString('client.prompt.door_force')).toBe(true);
    // an open door is closed as usual, forced or not
    const open = new Map([['door:1', { id: 'door:1', open: true, locked: false, by: null }]]);
    expect(promptKey({ id: 'door:1', kind: 'door', dist: 1 }, { ...ctx, doors: open, forceLocked: true })?.key).toBe('client.prompt.door_close');
    expect(promptKey(null, { ...ctx, hidden: true })?.key).toBe('client.prompt.unhide');
    expect(promptKey({ id: 'panel:1', kind: 'panel', dist: 1 }, { ...ctx, carrying: ['fuse'] })?.key).toBe('client.prompt.panel_insert');
  });
  it('the exit target prompt: the Sim\'s own label for each target (what it takes, running once open); the insert names every carried item', () => {
    const ctx = { doors: new Map(), items: new Map(), carrying: [], exitItemKind: 'keycard' as const, exitOpen: false, hidden: false };
    const kinds = [...new Set(Object.values(OBJECTIVES.exits as Record<string, { panelKind?: string }>).map((e) => e.panelKind).filter((k): k is string => !!k && k !== 'bell'))];
    expect(kinds.length).toBeGreaterThan(1);
    for (const exitKind of Object.keys(OBJECTIVES.exits as Record<string, unknown>)) {
      for (const open of [false, true]) {
        const s = { exit: { kind: exitKind, itemKind: 'fuse', required: 3, inserted: open ? 3 : 1, targetId: 'panel:1', open }, shot: { kind: 'anomaly', params: {}, progress: 0, done: false, by: null } } as unknown as Parameters<typeof panelText>[0];
        const label = panelText(s);
        if (!label) continue;
        const key = promptKey({ id: 'panel:1', kind: 'panel', dist: 1 }, { ...ctx, exitOpen: open, panelLabel: label })!.key;
        expect(key).toBe(label.key);
        expect(hasString(key), `missing string ${key}`).toBe(true);
        if (open) expect(key.endsWith('.done')).toBe(true);
      }
    }
    // planted: an unknown panel kind has no string (the check above can fail)
    expect(hasString('obj.panel.toaster')).toBe(false);
    const ins = promptKey({ id: 'panel:1', kind: 'panel', dist: 1 }, { ...ctx, carrying: ['keycard'], panelKind: 'card_reader' })!;
    expect(ins).toEqual({ key: 'client.prompt.panel_insert', params: { item: 'keycard', items: 'keycard' } });
    // the generator: one E puts in the key AND the fuel, the prompt says both
    const gen = promptKey({ id: 'panel:1', kind: 'panel', dist: 1 }, { ...ctx, exitItemKind: 'manager_key', exitItemKinds: ['manager_key', 'fuel_can'], carrying: ['fuel_can', 'manager_key'] })!;
    expect(gen).toEqual({ key: 'client.prompt.panel_insert', params: { item: 'manager_key', items: 'manager_key,fuel_can' } });
  });
  it('picks the downed teammate in front within reviveRange', () => {
    const feet = { x: 0, y: 0, z: 0 };
    const downed = [{ id: 'p2', pos: { x: 0, y: 0, z: -1.2 } }, { id: 'p3', pos: { x: 0, y: 0, z: 1.2 } }, { id: 'p4', pos: { x: 0, y: 0, z: -5 } }];
    const dir = viewDir(0, -0.6);
    expect(pickDowned({ x: 0, y: 1.62, z: 0 }, dir, feet, downed, P.reviveRange)).toBe('p2');
    expect(pickDowned({ x: 0, y: 1.62, z: 0 }, dir, feet, [downed[2]], P.reviveRange)).toBeNull();
  });
});

describe('spectator', () => {
  it('cycles alive teammates in id order and skips self and the downed', () => {
    const ps = [{ id: 'p1', life: 'spectator' as const }, { id: 'p3', life: 'alive' as const }, { id: 'p2', life: 'alive' as const }, { id: 'p4', life: 'downed' as const }];
    expect(nextTarget(ps, null, 'p1')).toBe('p2');
    expect(nextTarget(ps, 'p2', 'p1')).toBe('p3');
    expect(nextTarget(ps, 'p3', 'p1')).toBe('p2');
    expect(nextTarget([{ id: 'p1', life: 'spectator' }], null, 'p1')).toBeNull();
  });
});

describe('revive ring', () => {
  it('redraw key changes with visible progress only', () => {
    const a = ringKey({ progress: 0.5, needed: 3, bleedout: 0.9 });
    expect(ringKey({ progress: 0.5001, needed: 3, bleedout: 0.9 })).toBe(a);
    expect(ringKey({ progress: 0.6, needed: 3, bleedout: 0.9 })).not.toBe(a);
    expect(ringKey({ progress: 0.5, needed: 6, bleedout: 0.9 })).not.toBe(a);
  });
});

describe('first-person viewmodel', () => {
  const step = (vm: ViewModel, raised: boolean, dt: number, bounce = 0, bounceAt: number | null = null) => vm.update(dt, { visible: true, raised, flashOn: true, recording: raised, lookDYaw: 0, lookDPitch: 0, bobX: 0, bobY: 0, bounce, bounceAt });
  it('the camcorder comes up on an ease-out curve and the view may switch only near the eye', () => {
    const vm = new ViewModel();
    const dt = CLIENT.viewmodel.raiseS / 10;
    const poses: number[] = [];
    for (let i = 0; i < 10; i++) { step(vm, true, dt); poses.push(vm.raisedPose); }
    expect(vm.raisedFraction).toBeCloseTo(1, 6);
    expect(vm.raisedPose).toBeCloseTo(1, 6);
    // ease-out: monotonic, ahead of the linear time all the way (fast off the hip, settling at the eye)
    for (let i = 1; i < poses.length; i++) expect(poses[i]).toBeGreaterThan(poses[i - 1]);
    poses.slice(0, -1).forEach((k, i) => expect(k).toBeGreaterThan((i + 1) / 10));
    // the switch point is reached after more than a third of the raise (the camcorder is seen coming up first)
    const at = poses.findIndex((k) => k >= CLIENT.viewmodel.camcorderViewAt);
    expect(at).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < 10; i++) step(vm, false, dt);
    expect(vm.raisedPose).toBeCloseTo(0, 6);
    vm.dispose();
  });
  it('the beam\'s bounce lights the hands through their own textured albedo and normals, never a flat colour', () => {
    const vm = new ViewModel();
    const B = CLIENT.viewmodel.bounce;
    const u = vm.liftUniforms;
    step(vm, false, 0.016, 0);
    expect(vm.lift).toBeCloseTo(CLIENT.viewmodel.ambient, 6);
    expect(u.vmAmbient.value).toBeCloseTo(CLIENT.viewmodel.ambient, 6);
    expect(u.vmBounce.value).toBe(0);
    const mats = vm.liftedMaterials;
    expect(mats.length).toBeGreaterThan(0);
    const emissive = mats.map((m) => m.emissive.getHex());
    // every hand/tool material carries the patch and shares its program key
    for (const m of mats) expect(m.customProgramCacheKey()).toBe(VM_LIFT_KEY);
    step(vm, false, 0.016, B.max, 0.3);
    expect(vm.lift).toBeCloseTo(CLIENT.viewmodel.ambient + B.max, 6);
    expect(u.vmBounce.value).toBeCloseTo(B.max, 6);
    // the bounce shines from the lit spot ahead, never nearer than srcMinM (apparent metres, drawn scaled)
    expect(u.vmSrc.value.z).toBeCloseTo(-B.srcMinM * CLIENT.viewmodel.scale, 6);
    step(vm, false, 0.016, B.max, 3);
    expect(u.vmSrc.value.z).toBeCloseTo(-3 * CLIENT.viewmodel.scale, 6);
    // planted against the old flat term: the material colours are never touched (a flat emissive = colour x level
    // washes a textured tool to its near-white colour factor)
    expect(mats.map((m) => m.emissive.getHex())).toEqual(emissive);
    // the shader term: after the emissive map, on diffuseColor (colour x map, so the texture survives) and the
    // mapped normal (faces away from the spot stay in shade)
    const sh = { uniforms: {} as Record<string, unknown>, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    patchLift(sh, u);
    const frag = sh.fragmentShader;
    const at = frag.indexOf('totalEmissiveRadiance += diffuseColor.rgb');
    expect(at).toBeGreaterThan(frag.indexOf('#include <map_fragment>'));
    expect(at).toBeGreaterThan(frag.indexOf('#include <normal_fragment_maps>'));
    expect(at).toBeGreaterThan(frag.indexOf('#include <emissivemap_fragment>'));
    expect(at).toBeLessThan(frag.indexOf('#include <lights_physical_fragment>'));
    expect(frag).toContain('dot( normal, vmL )');
    expect(sh.uniforms.vmBounce).toBe(u.vmBounce);
    // wave 4: the scene's lights reach the hands at viewmodel.light (after the lights are summed, before the emissive
    // adds the bounce), and the floor is shaded by the face's facing (not a flat pale term)
    const end = frag.indexOf('#include <lights_fragment_end>');
    const scaled = frag.indexOf('reflectedLight.indirectDiffuse *= vmLight');
    expect(scaled).toBeGreaterThan(end);
    expect(frag.indexOf('reflectedLight.directDiffuse *= vmLight')).toBeGreaterThan(end);
    expect(sh.uniforms.vmLight).toBe(u.vmLight);
    expect(u.vmLight.value).toBeCloseTo(CLIENT.viewmodel.light, 9);
    // wave 4 review: 0.4 left the arm a black cut-out over a lit floor; the dark-room fix is the floor term (ambient)
    expect(CLIENT.viewmodel.light).toBeGreaterThanOrEqual(0.8);
    expect(CLIENT.viewmodel.ambient).toBeLessThanOrEqual(0.005);
    expect(frag).toContain('mix( vmUnder, 1.0, vmUp )');
    expect(() => patchLift({ uniforms: {}, fragmentShader: 'void main() {}' }, u)).toThrow();
    expect(() => patchLift({ uniforms: {}, fragmentShader: '#include <common>\n#include <emissivemap_fragment>\nvoid main() {}' }, u)).toThrow();
    // no bounce brings it back to the ambient floor
    step(vm, false, 0.016, 0);
    expect(u.vmBounce.value).toBe(0);
    expect(vm.lift).toBeCloseTo(CLIENT.viewmodel.ambient, 6);
    vm.dispose();
  });
});
