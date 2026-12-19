// Behaviour contracts of the avatars, measured on the posed skeleton (Node, CPU). Each check also runs on a planted
// counter-case that must fail, so a green check is not a broken check.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { setAvatarAssets } from './assets';
import { parseGLBFileNoTextures } from './testglb';
import { HumanoidView, type HumanoidState } from './humanoid';
import { MonsterView } from './clerk';
import { cameraModeMask, LAYER, setLayer } from '../../render/layers';
import ANIM from './anim.json';
import RIG from './rig.json';
import type { MonsterPose, MonsterSnap } from '../../sim/types';

// characters.glb carries the heads' colour/normal/eye maps: parsed here without them (Node has no image decoder)
setAvatarAssets(await parseGLBFileNoTextures('public/assets/models/characters.glb'), null);

const DT = 1 / 30;
const BASE: HumanoidState = { gait: 'idle', stance: 'stand', life: 'alive', speed: 0, yaw: 0.3, pitch: 0, flashlight: false, camcorder: false, hidden: false };
const deg = (r: number): number => (r * 180) / Math.PI;
const lookDir = (yaw: number, pitch: number): THREE.Vector3 =>
  new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
const fwdOf = (o: THREE.Object3D): THREE.Vector3 => new THREE.Vector3(0, 0, 1).transformDirection(o.matrixWorld);

function settle(v: HumanoidView, s: Partial<HumanoidState>, frames = 45): void {
  v.setState({ ...BASE, ...s });
  for (let i = 0; i < frames; i++) v.update(DT);
}

describe('survivor: hands and head follow the look', () => {
  it('flashlight beam (+Z of hand_R anchor) points along the look direction', () => {
    const v = new HumanoidView('default', 'p1');
    const errs: string[] = [];
    let worst = 0;
    for (const pitch of [-1.0, -0.5, 0, 0.5, 1.0]) {
      settle(v, { flashlight: true, pitch });
      const e = deg(fwdOf(v.handAnchor('R')).angleTo(lookDir(BASE.yaw, pitch)));
      worst = Math.max(worst, e);
      errs.push(`${pitch}:${e.toFixed(2)}deg`);
    }
    settle(v, { flashlight: false, pitch: 0.5 });
    const planted = deg(fwdOf(v.handAnchor('R')).angleTo(lookDir(BASE.yaw, 0.5)));
    console.log(`[behaviour] flashlight aim error per pitch ${errs.join(' ')} worst=${worst.toFixed(2)}deg (n=5); PLANTED flashlight off: ${planted.toFixed(1)}deg`);
    expect(worst).toBeLessThan(3);
    expect(planted).toBeGreaterThan(15);
  });

  it('camcorder raised: hand_L anchor in front of the eyes, lens along the look', () => {
    const v = new HumanoidView('default', 'p1');
    const rows: string[] = [];
    let worstAng = 0, worstDist = 0, minFront = Infinity;
    for (const pitch of [-0.6, 0, 0.6]) {
      settle(v, { camcorder: true, flashlight: true, pitch });
      const a = v.handAnchor('L').getWorldPosition(new THREE.Vector3());
      const eye = v.eyeWorld();
      const look = lookDir(BASE.yaw, pitch);
      const ang = deg(fwdOf(v.handAnchor('L')).angleTo(look));
      const dist = a.distanceTo(eye);
      const front = a.clone().sub(eye).dot(look);
      worstAng = Math.max(worstAng, ang); worstDist = Math.max(worstDist, dist); minFront = Math.min(minFront, front);
      rows.push(`${pitch}: ang=${ang.toFixed(2)} dist=${dist.toFixed(3)} front=${front.toFixed(3)}`);
    }
    settle(v, { camcorder: false });
    const plantedDist = v.handAnchor('L').getWorldPosition(new THREE.Vector3()).distanceTo(v.eyeWorld());
    console.log(`[behaviour] camcorder ${rows.join(' | ')}; PLANTED camcorder down: dist=${plantedDist.toFixed(3)}`);
    expect(worstAng).toBeLessThan(3);
    expect(worstDist).toBeLessThan(0.25);
    expect(minFront).toBeGreaterThan(0.08);
    expect(plantedDist).toBeGreaterThan(0.5);
  });

  it('head pitch follows the look pitch (chest + neck + head)', () => {
    const v = new HumanoidView('default', 'p1');
    const rows: string[] = [];
    let worst = 0;
    for (const pitch of [-0.8, -0.3, 0, 0.3, 0.8]) {
      settle(v, { pitch });
      const f = fwdOf(v.body.rig.bones.head).clone();
      // head bone forward in model terms: use the D delta (independent of the bone's own axes)
      const d = new THREE.Vector3(0, 0, 1).applyQuaternion(v.body.rig.D.head);
      const got = Math.asin(THREE.MathUtils.clamp(d.y, -1, 1));
      worst = Math.max(worst, Math.abs(deg(got - pitch)));
      rows.push(`${pitch}->${got.toFixed(3)}`);
      void f;
    }
    console.log(`[behaviour] head pitch in->out ${rows.join(' ')} worst error ${worst.toFixed(2)}deg (lean ${ANIM.survivor.gaits.idle.lean}deg is not compensated in the chest)`);
    expect(worst).toBeLessThan(3);
  });
});

function clerkSnap(pose: MonsterPose, headYaw: number, pos = { x: 0, y: 0, z: 0 }): MonsterSnap {
  return { id: 'm1', kind: 'clerk', pos, yaw: 0.5, headYaw, headPitch: 0, pose, ai: 'patrol', targetId: null, controlledBy: null, dragging: null };
}

function boneSignature(root: THREE.Object3D): number[] {
  const out: number[] = [];
  root.updateMatrixWorld(true);
  root.traverse((o) => { if ((o as THREE.Bone).isBone) out.push(...o.matrixWorld.elements); });
  return out;
}
const maxDiff = (a: number[], b: number[]): number => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);

describe('clerk: uncanny motion', () => {
  const viewer = new THREE.Vector3(3, 1.6, 3);
  it("'still' is perfectly motionless (no breathing at all); a survivor idling is not", () => {
    const m = new MonsterView('clerk');
    for (let i = 0; i < 30; i++) { m.setState(clerkSnap('still', 0.2), DT); m.update(DT, viewer); }
    const ref = boneSignature(m.root);
    let worst = 0;
    for (let i = 0; i < 60; i++) { m.setState(clerkSnap('still', 0.2), DT); m.update(DT, viewer); worst = Math.max(worst, maxDiff(ref, boneSignature(m.root))); }
    const v = new HumanoidView('default', 'p1');
    settle(v, {}, 30);
    const sref = boneSignature(v.root);
    let breath = 0;
    for (let i = 0; i < 60; i++) { v.update(DT); breath = Math.max(breath, maxDiff(sref, boneSignature(v.root))); }
    console.log(`[behaviour] clerk still: max bone matrix change over 60 frames = ${worst}; PLANTED survivor idle (breathing) = ${breath.toFixed(5)}`);
    expect(worst).toBe(0);
    expect(breath).toBeGreaterThan(1e-4);
  });

  it('head holds, then snaps (presentation of headYaw)', () => {
    const m = new MonsterView('clerk');
    for (let i = 0; i < 20; i++) { m.setState(clerkSnap('still', 0), DT); m.update(DT, viewer); }
    const yawOf = (): number => { const d = new THREE.Vector3(0, 0, 1).applyQuaternion(m.body.rig.D.head); return Math.atan2(d.x, d.z); };
    const target = 0.6; // below snapDeg: must wait holdS first
    let tMove = -1, t90 = -1;
    for (let i = 0; i < 45; i++) {
      m.setState(clerkSnap('still', target), DT); m.update(DT, viewer);
      const y = yawOf();
      if (tMove < 0 && Math.abs(y) > 0.017) tMove = (i + 1) * DT;
      if (t90 < 0 && Math.abs(y) >= 0.9 * target) t90 = (i + 1) * DT;
    }
    const hold = ANIM.clerk.head.holdS;
    console.log(`[behaviour] clerk head step 0->${target} rad: still until ${tMove.toFixed(3)} s (holdS ${hold}), 90% at ${t90.toFixed(3)} s, snap took ${(t90 - tMove).toFixed(3)} s`);
    expect(tMove).toBeGreaterThanOrEqual(hold - DT);
    expect(t90 - tMove).toBeLessThanOrEqual(0.1);
  });

  it("'twitch' snaps the head within 2 frames", () => {
    const m = new MonsterView('clerk');
    for (let i = 0; i < 20; i++) { m.setState(clerkSnap('still', 0), DT); m.update(DT, viewer); }
    const q0 = m.body.rig.D.head.clone();
    m.setState(clerkSnap('twitch', 0), DT); m.update(DT, viewer);
    m.setState(clerkSnap('twitch', 0), DT); m.update(DT, viewer);
    const ang = deg(q0.angleTo(m.body.rig.D.head));
    console.log(`[behaviour] clerk twitch: head rotated ${ang.toFixed(1)} deg in 2 frames`);
    expect(ang).toBeGreaterThan(15);
  });

  it('faces: wrong face only on CAM_ONLY, normal face only on EYE_ONLY, body on WORLD', () => {
    const m = new MonsterView('clerk');
    const masks = (o: THREE.Object3D | null): number[] => { const r: number[] = []; o?.traverse((c) => { if ((c as THREE.Mesh).isMesh) r.push(c.layers.mask); }); return r; };
    const wrong = masks(m.faces.wrong), normal = masks(m.faces.normal);
    const body: number[] = [];
    m.root.traverse((c) => { const n = (c.userData as { name?: string }).name ?? c.name; if ((c as THREE.Mesh).isMesh && n.startsWith('CHR_clerk_body')) body.push(c.layers.mask); });
    console.log(`[behaviour] face masks wrong=${wrong.join(',')} normal=${normal.join(',')} body=${body.join(',')}`);
    expect(wrong.length).toBeGreaterThan(0);
    expect(normal.length).toBeGreaterThan(0);
    expect(wrong.every((x) => x === 1 << LAYER.CAM_ONLY)).toBe(true);
    expect(normal.every((x) => x === 1 << LAYER.EYE_ONLY)).toBe(true);
    expect(body.every((x) => x === 1 << LAYER.WORLD)).toBe(true);
  });
});

describe('body yaw: the look turns the head, the body follows (or not)', () => {
  const headYawWorld = (v: HumanoidView): number => {
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(v.body.rig.D.head).applyQuaternion(v.root.quaternion);
    return Math.atan2(-f.x, -f.z);
  };
  const wrapD = (a: number): number => deg(Math.atan2(Math.sin(a), Math.cos(a)));
  it('standing: a look inside the dead band turns only the upper body; beyond it the body turns', () => {
    const v = new HumanoidView('default', 'p1');
    settle(v, { yaw: 0 });
    const y0 = v.facingYaw;
    settle(v, { yaw: 0.35 }, 30); // 20 deg < idleDeadbandDeg
    const bodyMoved = Math.abs(wrapD(v.facingYaw - y0));
    const headErr = Math.abs(wrapD(headYawWorld(v) - 0.35));
    settle(v, { yaw: 1.2 }, 60); // 69 deg > dead band
    const twistAfter = Math.abs(wrapD(1.2 - v.facingYaw));
    console.log(`[behaviour] look +20deg: body turned ${bodyMoved.toFixed(2)}deg, head vs look ${headErr.toFixed(2)}deg; look +69deg: twist after 2 s ${twistAfter.toFixed(2)}deg (dead band ${ANIM.survivor.turn.idleDeadbandDeg})`);
    expect(bodyMoved).toBeLessThan(0.01);
    expect(headErr).toBeLessThan(3);
    expect(twistAfter).toBeLessThan(ANIM.survivor.turn.idleDoneDeg + 0.5);
  });
  it('downed: looking around does not spin the body; the head turns within its limit; dragged = head first', () => {
    const v = new HumanoidView('default', 'p1');
    const st: HumanoidState = { ...BASE, life: 'downed', yaw: 0 };
    for (let i = 0; i < 30; i++) { v.setState(st); v.update(DT); }
    const r0 = v.root.rotation.y;
    // farthest vertex from the root (feet) and its speed while the downed player turns the view at 2 rad/s
    const meshes: THREE.SkinnedMesh[] = [];
    v.root.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh && o.visible) meshes.push(o as THREE.SkinnedMesh); });
    const p = new THREE.Vector3(); let far = 0, fm = meshes[0], fi = 0;
    for (const m of meshes) for (let i = 0; i < m.geometry.getAttribute('position').count; i++) {
      m.getVertexPosition(i, p).applyMatrix4(m.matrixWorld); const d = Math.hypot(p.x, p.z); if (d > far) { far = d; fm = m; fi = i; }
    }
    const prev = fm.getVertexPosition(fi, new THREE.Vector3()).applyMatrix4(fm.matrixWorld);
    let maxSp = 0;
    for (let f = 0; f < 30; f++) {
      st.yaw += 2 * DT; v.setState(st); v.update(DT);
      fm.getVertexPosition(fi, p).applyMatrix4(fm.matrixWorld);
      maxSp = Math.max(maxSp, p.distanceTo(prev) / DT); prev.copy(p);
    }
    const bodyTurn = Math.abs(wrapD(v.root.rotation.y - r0));
    const headOff = Math.abs(wrapD(headYawWorld(v) - (r0 - Math.PI)));
    // dragged at tuning catch.dragSpeed along +X: the body turns to lead head first
    const pos = new THREE.Vector3();
    for (let f = 0; f < 120; f++) { pos.x += 1.1 * DT; v.root.position.copy(pos); v.setState(st); v.update(DT); }
    const want = Math.atan2(-1, 0);
    const dragErr = Math.abs(wrapD(v.facingYaw - want));
    console.log(`[behaviour] downed: look turned 2 rad/s for 1 s -> body turned ${bodyTurn.toFixed(2)}deg, farthest vertex (${far.toFixed(2)} m out) max speed ${maxSp.toFixed(3)} m/s, head yaw ${headOff.toFixed(1)}deg (limit ${ANIM.survivor.downed.headYawMaxDeg}); dragged 4 s at 1.1 m/s: body vs motion ${dragErr.toFixed(1)}deg`);
    expect(bodyTurn).toBeLessThan(0.01);
    expect(maxSp).toBeLessThan(0.05);
    expect(headOff).toBeGreaterThan(20);
    expect(headOff).toBeLessThanOrEqual(ANIM.survivor.downed.headYawMaxDeg + 0.5);
    expect(dragErr).toBeLessThan(10);
  });
  it('PLANTED: an alive survivor turning the same way does rotate the body (the instrument sees rotation)', () => {
    const v = new HumanoidView('default', 'p1');
    const st: HumanoidState = { ...BASE, yaw: 0 };
    for (let i = 0; i < 30; i++) { v.setState(st); v.update(DT); }
    const r0 = v.root.rotation.y;
    for (let f = 0; f < 30; f++) { st.yaw += 2 * DT; v.setState(st); v.update(DT); }
    const turned = Math.abs(wrapD(v.root.rotation.y - r0));
    console.log(`[behaviour] PLANTED alive turning 2 rad/s for 1 s: body turned ${turned.toFixed(1)}deg`);
    expect(turned).toBeGreaterThan(20);
  });
});

describe('render-facing properties', () => {
  const insideSpheres = (root: THREE.Object3D): number => {
    let worst = -Infinity;
    const p = new THREE.Vector3(), s = new THREE.Sphere();
    root.updateMatrixWorld(true);
    root.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (!m.isSkinnedMesh) return;
      s.copy(m.boundingSphere!).applyMatrix4(m.matrixWorld);
      const n = m.geometry.getAttribute('position').count;
      for (let i = 0; i < n; i++) worst = Math.max(worst, m.getVertexPosition(i, p).applyMatrix4(m.matrixWorld).distanceTo(s.center) - s.radius);
    });
    return worst;
  };
  it('fixed bounding spheres contain every skinned vertex in every pose (no culling while in view)', async () => {
    const { sweepSurvivor, sweepClerk } = await import('./floor');
    let worst = -Infinity, frames = 0;
    const v = new HumanoidView('winter', 'p2');
    sweepSurvivor(v, { onFrame: (_r, f) => { if (f % 6 === 0) { worst = Math.max(worst, insideSpheres(v.root)); frames++; } } });
    const m = new MonsterView('clerk');
    sweepClerk(m, { onFrame: (_r, f) => { if (f % 6 === 0) { worst = Math.max(worst, insideSpheres(m.root)); frames++; } } });
    // the reviewer's scenario: camera at revive distance looking at a downed head
    const d = new HumanoidView('winter', 'p3');
    const st: HumanoidState = { ...BASE, life: 'downed' };
    for (let i = 0; i < 30; i++) { d.setState(st); d.update(DT); }
    const cullCount = (root: THREE.Object3D): { culled: number; meshes: number } => {
      const head = new THREE.Vector3(); d.body.rig.bones.head.getWorldPosition(head);
      const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 100);
      cam.position.copy(head).add(new THREE.Vector3(-Math.sin(0.3), 0, -Math.cos(0.3))); cam.position.y = 1.62;
      cam.lookAt(head); cam.updateMatrixWorld(true);
      const fr = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
      let culled = 0, meshes = 0;
      const p = new THREE.Vector3();
      root.traverse((o) => {
        const mm = o as THREE.SkinnedMesh;
        if (!mm.isSkinnedMesh) return;
        for (let c: THREE.Object3D | null = mm; c; c = c.parent) if (!c.visible) return;
        let inView = 0;
        for (let i = 0; i < mm.geometry.getAttribute('position').count; i++) if (fr.containsPoint(mm.getVertexPosition(i, p).applyMatrix4(mm.matrixWorld))) inView++;
        if (inView === 0) return;
        meshes++;
        if (!fr.intersectsObject(mm)) culled++;
      });
      return { culled, meshes };
    };
    const ok = cullCount(d.root);
    // PLANTED: three's own sphere, computed once in the standing pose (what the reviewer found), then lying down
    const stale = new HumanoidView('winter', 'p3');
    stale.update(DT);
    stale.root.traverse((o) => { const mm = o as THREE.SkinnedMesh; if (mm.isSkinnedMesh) mm.computeBoundingSphere(); });
    for (let i = 0; i < 30; i++) { stale.setState(st); stale.update(DT); }
    d.root.visible = false;
    const bad = cullCount(stale.root);
    console.log(`[behaviour] bounding spheres: worst vertex outside = ${worst.toFixed(3)} m over ${frames} posed frames (negative = inside); revive-distance camera: ${ok.culled}/${ok.meshes} meshes in view culled; PLANTED stale standing spheres: ${bad.culled}/${bad.meshes} culled`);
    expect(worst).toBeLessThan(0);
    expect(ok.culled).toBe(0);
    expect(bad.culled).toBeGreaterThan(0);
  });
  it('one Skeleton per instance (disposed); every mesh casts, and each camera mode sees exactly one head', () => {
    const count = (root: THREE.Object3D): { sk: number; meshes: number; cast: number } => {
      const sks = new Set<THREE.Skeleton>(); let meshes = 0, cast = 0;
      root.traverse((o) => { const m = o as THREE.SkinnedMesh; if (m.isSkinnedMesh) { sks.add(m.skeleton); meshes++; if (m.castShadow) cast++; } });
      return { sk: sks.size, meshes, cast };
    };
    // the face meshes are whole heads (wave 4): a head shadow is cast by the head the camera sees. three draws a
    // shadow caster only when the camera's layers include it, so "one head per camera mode" = one head shadow.
    const modes = ['eye', 'camcorder', 'hunter'] as const;
    const headsSeen = (faces: { normal: THREE.Object3D | null; wrong: THREE.Object3D | null }): number[] => modes.map((mode) => {
      const cam = new THREE.PerspectiveCamera();
      cam.layers.mask = cameraModeMask(mode);
      let n = 0;
      for (const f of [faces.normal, faces.wrong]) {
        if (!f || !f.visible) continue;
        let seen = false;
        f.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.visible && o.castShadow && o.layers.test(cam.layers)) seen = true; });
        if (seen) n++;
      }
      return n;
    });
    const v = new HumanoidView('winter', 'p1');
    const m = new MonsterView('clerk');
    const a = count(v.root), b = count(m.root);
    const survHeads = headsSeen(v.faces);
    v.setFaceMode('impostor');
    const guestHeads = headsSeen(v.faces);
    v.setFaceMode('player');
    const clerkHeads = headsSeen(m.faces);
    // PLANTED: both clerk heads on WORLD (two heads, two head shadows in every mode)
    const p = new MonsterView('clerk');
    for (const f of [p.faces.normal, p.faces.wrong]) if (f) { setLayer(f, LAYER.WORLD); f.visible = true; }
    const plantedHeads = headsSeen(p.faces);
    const sk = v.body.skeleton!;
    sk.computeBoneTexture();
    const hadTex = sk.boneTexture !== null;
    v.dispose();
    console.log(`[behaviour] survivor: ${a.meshes} skinned meshes, ${a.sk} skeleton(s), castShadow ${a.cast}/${a.meshes}; clerk: ${b.meshes} meshes, ${b.sk} skeleton(s), castShadow ${b.cast}/${b.meshes}; heads seen per mode (eye, camcorder, hunter): survivor ${survHeads}, guest face mode ${guestHeads}, clerk ${clerkHeads}, PLANTED both on WORLD ${plantedHeads}; bone texture before dispose ${hadTex}, after ${sk.boneTexture !== null}`);
    expect(a.sk).toBe(1);
    expect(b.sk).toBe(1);
    expect(a.cast).toBe(a.meshes);
    expect(b.cast).toBe(b.meshes);
    expect(survHeads).toEqual([1, 1, 1]);
    expect(guestHeads).toEqual([1, 1, 1]);
    expect(clerkHeads).toEqual([1, 1, 1]);
    expect(plantedHeads).toEqual([2, 2, 2]);
    expect(hadTex && sk.boneTexture === null).toBe(true);
  });
  it('wave-2 bodies: camcorder-only kind is invisible to the eye, heights follow monsters.json', () => {
    const lady = new MonsterView('pool_lady');
    const masks = new Set<number>();
    lady.root.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.visible) masks.add(o.layers.mask); });
    const normalHidden = lady.faces.normal ? !lady.faces.normal.visible : true;
    const man = new MonsterView('mannequins');
    man.setState(clerkSnap('still', 0), DT); man.update(DT, new THREE.Vector3());
    const top = man.body.rig.bones.head.localToWorld(new THREE.Vector3(0, RIG.mannequin.headLength, 0)).y;
    const low = man.lowestPointY();
    console.log(`[behaviour] pool_lady visible mesh layer masks {${[...masks].join(',')}} (CAM_ONLY=${1 << LAYER.CAM_ONLY}), normal face hidden ${normalHidden}; mannequins skeleton top ${top.toFixed(3)} m (monsters.json 1.85), lowest vertex ${low.toFixed(4)}`);
    expect([...masks]).toEqual([1 << LAYER.CAM_ONLY]);
    expect(normalHidden).toBe(true);
    expect(Math.abs(top - 1.85)).toBeLessThan(0.01);
    expect(low).toBeGreaterThanOrEqual(-0.005);
  });
  it('the client owns root.visible; the view hides its model while hidden', () => {
    const v = new HumanoidView('default', 'p1');
    v.root.visible = false;
    v.setState({ ...BASE }); v.update(DT);
    const kept = v.root.visible === false && v.lowestPointY() === Infinity;
    v.root.visible = true;
    v.setState({ ...BASE, hidden: true }); v.update(DT);
    const hid = v.body.model.visible === false && v.lowestPointY() === Infinity;
    console.log(`[behaviour] client root.visible=false kept after update: ${kept}; hidden state hides the model: ${hid}`);
    expect(kept && hid).toBe(true);
  });
  it('downed calibration is computed once per set of parts', () => {
    const first = (id: string, seed: string): number => {
      const v = new HumanoidView(id, seed);
      v.setState({ ...BASE }); v.update(DT);
      v.setState({ ...BASE, life: 'downed' });
      const t0 = performance.now(); v.update(DT); return performance.now() - t0;
    };
    const cold = first('fisherman', 'a');
    const warm: number[] = [];
    for (let i = 0; i < 10; i++) warm.push(first('fisherman', `b${i}`));
    warm.sort((x, y) => x - y);
    console.log(`[behaviour] first downed frame: cold ${cold.toFixed(2)} ms, same parts again median ${warm[5].toFixed(3)} ms max ${warm[9].toFixed(3)} ms (n=10)`);
    expect(warm[5]).toBeLessThan(cold / 5);
  });
});
