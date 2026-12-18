// Wave-2 behaviour contracts (Node, CPU), each with a planted counter-case that must fail:
// the Guest in 214 (disguise outfit, faces per layer), survivor faces for players, the Lady (camcorder-only body,
// drips while standing, too-long pause when she stops), the Mannequins (8 distinct frozen poses, bit-identical while
// frozen, the arm aims at the viewer it latched, stop-motion glide), and the first-person arms against held.glb.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { NodeIO } from '@gltf-transform/core';
import { cloneHeld, parseGLB, setAvatarAssets } from './assets';
import { HumanoidView, outfitTable, resolveOutfit } from './humanoid';
import { MonsterView } from './clerk';
import { MannequinPresenter } from './mannequin';
import { GuestPresenter } from './guest';
import { createFpArms } from './fparms';
import { LAYER } from '../../render/layers';
import ANIM from './anim.json';
import type { MonsterKind, MonsterPose, MonsterSnap } from '../../sim/types';

const fs = (await import(/* @vite-ignore */ `node:${'fs'}`)) as { readFileSync(p: string): Uint8Array };
const toAB = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
// held.glb (kit-props) with its textures stripped (GLTFLoader cannot decode the JPEG AO in Node)
const io = new NodeIO();
const heldDoc = await io.read('public/assets/models/held.glb');
for (const t of heldDoc.getRoot().listTextures()) t.dispose();
setAvatarAssets(await parseGLB(toAB(fs.readFileSync('public/assets/models/characters.glb'))), await parseGLB(toAB(await io.writeBinary(heldDoc))));

const DT = 1 / 30;
const deg = (r: number): number => (r * 180) / Math.PI;
function snap(kind: MonsterKind, pose: MonsterPose, extra: Partial<MonsterSnap> = {}): MonsterSnap {
  return { id: 'm1', kind, pos: { x: 0, y: 0, z: 0 }, yaw: 0.3, headYaw: 0, headPitch: 0, pose, ai: 'patrol', targetId: null, controlledBy: null, dragging: null, ...extra };
}
function bones(root: THREE.Object3D): number[] {
  const out: number[] = [];
  root.updateMatrixWorld(true);
  root.traverse((o) => { if ((o as THREE.Bone).isBone) out.push(...o.matrixWorld.elements); });
  return out;
}
const maxDiff = (a: number[], b: number[]): number => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);
const masks = (o: THREE.Object3D | null): number[] => { const r: number[] = []; o?.traverse((c) => { if ((c as THREE.Mesh).isMesh) r.push(c.layers.mask); }); return r; };
function colourOf(root: THREE.Object3D, slot: string): string | null {
  let hex: string | null = null;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || hex) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      if (mat.name.replace(/\.\d+$/, '') === slot) hex = `#${(mat as THREE.MeshStandardMaterial).color.getHexString(THREE.SRGBColorSpace)}`;
    }
  });
  return hex;
}

describe('faces: players vs the Guest in 214', () => {
  it('a player shows the normal face to everyone (WORLD), the wrong face hidden; the guest: normal EYE_ONLY, wrong CAM_ONLY', () => {
    const p = new HumanoidView('winter', 'p2');
    const g = new MonsterView('guest214');
    const pn = masks(p.faces.normal), gn = masks(g.faces.normal), gw = masks(g.faces.wrong);
    const pWrongVisible = p.faces.wrong?.visible, gWrongVisible = g.faces.wrong?.visible;
    // PLANTED: the same player view switched to impostor mode must show the wrong face to the lens
    p.setFaceMode('impostor');
    const planted = p.faces.wrong?.visible === true && masks(p.faces.wrong).every((m) => m === 1 << LAYER.CAM_ONLY);
    console.log(`[w2] player normal face masks ${pn.join(',')} wrong visible ${pWrongVisible}; guest normal ${gn.join(',')} wrong ${gw.join(',')} visible ${gWrongVisible}; PLANTED impostor mode on a player view: ${planted}`);
    expect(pn.length).toBeGreaterThan(0);
    expect(pn.every((m) => m === 1 << LAYER.WORLD)).toBe(true);
    expect(pWrongVisible).toBe(false);
    expect(gn.every((m) => m === 1 << LAYER.EYE_ONLY)).toBe(true);
    expect(gw.length).toBeGreaterThan(0);
    expect(gw.every((m) => m === 1 << LAYER.CAM_ONLY)).toBe(true);
    expect(gWrongVisible).toBe(true);
    expect(planted).toBe(true);
  });

  it('the guest wears the disguise outfit (and swaps it in place); a player in that outfit has the same jacket', () => {
    const g = new MonsterView('guest214');
    const root0 = g.root;
    g.setState(snap('guest214', 'still', { disguise: { outfit: 'winter', name: 'p2' } }), DT); g.update(DT, new THREE.Vector3());
    const jWinter = colourOf(g.root, 'M_jacket');
    const ref = colourOf(new HumanoidView('winter', 'winter').root, 'M_jacket');
    g.setState(snap('guest214', 'walk', { disguise: { outfit: 'red_jacket', name: 'p3' } }), DT); g.update(DT, new THREE.Vector3());
    const jRed = colourOf(g.root, 'M_jacket');
    const pres = g.presenter as GuestPresenter;
    const beanieShown = (() => { let v = false; g.root.traverse((o) => { if ((o.userData as { name?: string }).name === 'CHR_survivor_part_beanie') v = o.visible; }); return v; })();
    console.log(`[w2] guest jacket as winter ${jWinter} (player winter ${ref}), as red_jacket ${jRed}; wearing ${pres.wearing}; beanie shown ${beanieShown}; same root ${g.root === root0}`);
    expect(jWinter).toBe(ref);
    expect(jRed).not.toBe(jWinter);
    expect(pres.wearing).toBe('red_jacket');
    expect(beanieShown).toBe(true);
    expect(g.root).toBe(root0);
  });

  it('with the roster, the guest has the copied player\'s skin and hair (as the client builds that player: HumanoidView(outfit, id))', () => {
    const outfits = [...outfitTable().keys()].slice(0, 6);
    const ids = ['p1', 'p2', 'p3', 'p4', 'h7Kx2q', 'Zq9-04'];
    /** mismatches over outfits x ids of skin / hair against the player it copies, with or without the roster */
    const trial = (withRoster: boolean): { skin: number; hair: number; jacket: number; n: number } => {
      let skin = 0, hair = 0, jacket = 0, n = 0;
      for (const [oi, outfit] of outfits.entries()) for (const [ii, id] of ids.entries()) {
        // a roster of four: the copied player plus three others (other outfits, other names)
        const roster = [0, 1, 2, 3].map((k) => ({ id: k === 0 ? id : `x${k}`, name: k === 0 ? `Name${ii}` : `Other${k}`, outfit: k === 0 ? outfit : outfits[(oi + k) % outfits.length] }));
        MonsterView.setRoster(withRoster ? roster : null);
        const g = new MonsterView('guest214');
        g.setState(snap('guest214', 'walk', { disguise: { outfit, name: `Name${ii}` } }), DT); g.update(DT, new THREE.Vector3());
        const p = new HumanoidView(outfit, id);
        if (colourOf(g.root, 'M_skin') !== colourOf(p.root, 'M_skin')) skin++;
        if (colourOf(g.root, 'M_hair') !== colourOf(p.root, 'M_hair')) hair++;
        if (colourOf(g.root, 'M_jacket') !== colourOf(p.root, 'M_jacket')) jacket++;
        n++;
        g.dispose(); p.dispose();
      }
      MonsterView.setRoster(null);
      return { skin, hair, jacket, n };
    };
    const r = trial(true);
    // PLANTED: no roster (the client never called setRoster) -> seeded by the outfit id, a different face
    const planted = trial(false);
    console.log(`[w2] guest vs the copied player (${r.n} = ${outfits.length} outfits x ${ids.length} ids): skin differs ${r.skin}, hair ${r.hair}, jacket ${r.jacket}; ` +
      `PLANTED no roster: skin ${planted.skin}, hair ${planted.hair}, jacket ${planted.jacket}`);
    expect(r.skin + r.hair + r.jacket).toBe(0);
    expect(planted.skin + planted.hair).toBeGreaterThan(0);
    expect(planted.jacket).toBe(0);
  });
});

describe('the Lady at the Pool', () => {
  it('whole body CAM_ONLY (invisible to the eye), height 1.70', () => {
    const m = new MonsterView('pool_lady');
    const ms = new Set<number>();
    m.root.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.visible) ms.add(o.layers.mask); });
    m.setState(snap('pool_lady', 'still'), DT); m.update(DT, new THREE.Vector3());
    console.log(`[w2] lady visible mesh masks {${[...ms].join(',')}}, rig height ${m.body.rig.height.toFixed(3)}`);
    expect([...ms]).toEqual([1 << LAYER.CAM_ONLY]);
    expect(Math.abs(m.body.rig.height - 1.7)).toBeLessThan(0.005);
  });

  it("standing she drips (the head drops at intervals); the clerk's still is perfectly motionless", () => {
    const run = (kind: MonsterKind): { moves: number; max: number } => {
      const m = new MonsterView(kind);
      for (let i = 0; i < 10; i++) { m.setState(snap(kind, 'still'), DT); m.update(DT, new THREE.Vector3()); }
      let prev = bones(m.root), moves = 0, max = 0;
      for (let i = 0; i < 300; i++) {
        m.setState(snap(kind, 'still'), DT); m.update(DT, new THREE.Vector3());
        const b = bones(m.root), d = maxDiff(prev, b);
        if (d > 1e-5) moves++;
        max = Math.max(max, d);
        prev = b;
      }
      return { moves, max };
    };
    const lady = run('pool_lady'), clerk = run('clerk');
    console.log(`[w2] 10 s standing: lady frames with bone motion ${lady.moves}/300 (max per-frame change ${lady.max.toFixed(4)}); clerk ${clerk.moves}/300 (${clerk.max})`);
    expect(lady.moves).toBeGreaterThan(10);
    expect(clerk.moves).toBe(0);
  });

  it('after walking she stops mid-stride for strideHold.holdS (the cycle does not advance), then settles', () => {
    const H = { ...ANIM.lady.strideHold };
    const measure = (holdS: number): number => {
      const m = new MonsterView('pool_lady');
      (ANIM.lady.strideHold as { holdS: number }).holdS = holdS;
      const pos = { x: 0, y: 0, z: 0 };
      for (let i = 0; i < 45; i++) { pos.z -= 1.5 * DT; m.setState(snap('pool_lady', 'walk', { pos: { ...pos }, yaw: 0 }), DT); m.update(DT, new THREE.Vector3()); }
      // stop: how long until the gait phase moves again
      let frozen = 0, last = m.body.gait.phase;
      for (let i = 0; i < 120; i++) {
        m.setState(snap('pool_lady', 'still', { pos: { ...pos }, yaw: 0 }), DT); m.update(DT, new THREE.Vector3());
        const ph = m.body.gait.phase;
        if (Math.abs(ph - last) < 1e-9) frozen++; else if (frozen > 0 || i > 20) break;
        last = ph;
      }
      (ANIM.lady.strideHold as { holdS: number }).holdS = H.holdS;
      return frozen * DT;
    };
    const held = measure(H.holdS);
    const planted = measure(0);
    console.log(`[w2] lady stops after walking 1.5 m/s: gait frozen ${held.toFixed(2)} s (holdS ${H.holdS}, the speed first has to fall under ${H.stopSpeed} m/s); PLANTED holdS 0: ${planted.toFixed(2)} s`);
    expect(held).toBeGreaterThan(H.holdS * 0.8);
    expect(held).toBeLessThan(H.holdS + 0.5);
    expect(planted).toBeLessThan(0.1);
  });
});

describe('the Mannequins', () => {
  it('8 variants are 8 different poses; MonsterSnap.variant picks one (mod 8)', () => {
    const sigs: number[][] = [];
    for (let v = 0; v < 8; v++) {
      const m = new MonsterView('mannequins');
      m.setState(snap('mannequins', 'frozen', { variant: v }), DT); m.update(DT, new THREE.Vector3(0, 1.6, -3));
      sigs.push(bones(m.root));
    }
    let minPair = Infinity;
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) minPair = Math.min(minPair, maxDiff(sigs[i], sigs[j]));
    const m9 = new MonsterView('mannequins');
    m9.setState(snap('mannequins', 'frozen', { variant: 9 }), DT); m9.update(DT, new THREE.Vector3(0, 1.6, -3));
    const wrap = maxDiff(bones(m9.root), sigs[1]);
    console.log(`[w2] mannequin variant poses: smallest bone-matrix difference between two variants ${minPair.toFixed(3)} (n=28 pairs); variant 9 vs 1: ${wrap}`);
    expect(minPair).toBeGreaterThan(0.05);
    expect(wrap).toBe(0);
  });

  it('frozen = bit-identical while the viewer walks around; the reaching arm points near the viewer it latched (off-axis by reach.aim)', () => {
    const m = new MonsterView('mannequins');
    const viewer = new THREE.Vector3(1.2, 1.62, -3.0); // in front of a mannequin facing -Z (yaw 0) and to its left
    const s = snap('mannequins', 'frozen', { variant: 1, yaw: 0 });
    m.setState(s, DT); m.update(DT, viewer);
    const ref = bones(m.root);
    let worst = 0;
    for (let i = 0; i < 60; i++) {
      const v2 = viewer.clone().add(new THREE.Vector3(Math.sin(i * 0.2) * 2, 0, Math.cos(i * 0.2)));
      m.setState(s, DT); m.update(DT, v2);
      worst = Math.max(worst, maxDiff(ref, bones(m.root)));
    }
    const rig = m.body.rig;
    const sh = rig.bones.upperarm_R.getWorldPosition(new THREE.Vector3());
    const wr = rig.bones.hand_R.getWorldPosition(new THREE.Vector3());
    const ang = deg(wr.clone().sub(sh).angleTo(viewer.clone().sub(sh)));
    // PLANTED: a mannequin that latched a viewer behind it (outside the reach cone) does not point at it
    const b = new MonsterView('mannequins');
    const behind = new THREE.Vector3(0, 1.62, 3.0);
    b.setState(s, DT); b.update(DT, behind);
    const bsh = b.body.rig.bones.upperarm_R.getWorldPosition(new THREE.Vector3());
    const bwr = b.body.rig.bones.hand_R.getWorldPosition(new THREE.Vector3());
    const angB = deg(bwr.clone().sub(bsh).angleTo(behind.clone().sub(bsh)));
    // the aim is off-axis on purpose: an arm pointing dead at the camera is foreshortened to a dot from that camera.
    // Seen from the viewer, the arm's projected length is sin(angle) of its real length.
    const R = ANIM.mannequin.reach as { aimYawDeg: number; aimPitchDeg: number };
    const want = deg(Math.acos(Math.cos(R.aimYawDeg * Math.PI / 180) * Math.cos(R.aimPitchDeg * Math.PI / 180)));
    const seen = Math.sin(ang * Math.PI / 180);
    console.log(`[w2] mannequin frozen: max bone change while the viewer moved (60 frames) ${worst}; reaching arm vs viewer ${ang.toFixed(1)} deg ` +
      `(reach.aim ${R.aimYawDeg}/${R.aimPitchDeg} = ${want.toFixed(1)} deg; seen from the viewer the arm shows ${(seen * 100).toFixed(0)}% of its length); PLANTED viewer behind it: ${angB.toFixed(1)} deg (clamped)`);
    expect(worst).toBe(0);
    expect(Math.abs(ang - want)).toBeLessThan(8);
    expect(seen).toBeGreaterThan(0.3);
    expect(angB).toBeGreaterThan(60);
  });

  it('moving it glides in stop-motion: the drawn position changes glide.hz times a second, never more than maxLagM behind', () => {
    const G = ANIM.mannequin.glide as { hz: number; maxLagM?: number };
    const run = (speed: number, fps: number): { perS: number; lag: number } => {
      const m = new MonsterView('mannequins');
      const pos = { x: 0, y: 0, z: 0 };
      let last = m.root.position.clone(), changes = 0, lag = 0;
      const dt = 1 / fps;
      for (let i = 0; i < 3 * fps; i++) {
        pos.z -= speed * dt;
        m.setState(snap('mannequins', speed > 3 ? 'run' : 'walk', { pos: { ...pos }, yaw: 0, variant: 3 }), dt); m.update(dt, new THREE.Vector3(0, 1.6, -4));
        if (i >= fps) { if (m.root.position.distanceTo(last) > 1e-9) changes++; lag = Math.max(lag, Math.abs(m.root.position.z - pos.z)); }
        last = m.root.position.clone();
      }
      return { perS: changes / 2, lag }; // over the last 2 s
    };
    const stalk = run(2.6, 60), chase = run(7.56, 60), chase30 = run(7.56, 30);
    // PLANTED: no lag cap -> the drawn body trails a fast one by a full glide step (v / hz)
    const keep = G.maxLagM;
    G.maxLagM = 99;
    const planted = run(7.56, 60);
    G.maxLagM = keep;
    const cap = (v: number, fps: number): number => (G.maxLagM ?? Infinity) + v / fps + 1e-6;
    console.log(`[w2] mannequin glide: 2.6 m/s 60 fps ${stalk.perS.toFixed(1)} changes/s (glide.hz ${G.hz}), max lag ${stalk.lag.toFixed(3)} m; ` +
      `7.56 m/s 60 fps ${chase.perS.toFixed(1)}/s lag ${chase.lag.toFixed(3)} m; 30 fps ${chase30.perS.toFixed(1)}/s lag ${chase30.lag.toFixed(3)} m (maxLagM ${G.maxLagM}); ` +
      `PLANTED no cap: lag ${planted.lag.toFixed(3)} m`);
    expect(Math.abs(stalk.perS - G.hz)).toBeLessThanOrEqual(1);
    expect(stalk.lag).toBeLessThanOrEqual(cap(2.6, 60));
    expect(chase.lag).toBeLessThanOrEqual(cap(7.56, 60));
    expect(chase30.lag).toBeLessThanOrEqual(cap(7.56, 30));
    expect(planted.lag).toBeGreaterThan(cap(7.56, 60));
  });

  it('looked at, it does not move again: after moving, nothing drawn changes once the pose is frozen (12 phases x 4 speeds x 2 fps)', () => {
    const G = ANIM.mannequin.glide as { holdPoses?: string[] };
    /** the worst change of the drawn body (position m, rotation deg, bone matrices) after the freeze, over many stop phases */
    const trial = (speed: number, fps: number): { pos: number; rot: number; bones: number; moved: number; n: number; lie: number } => {
      const dt = 1 / fps;
      let pos = 0, rot = 0, bn = 0, moved = 0, n = 0, lie = 0;
      for (let k = 0; k < 12; k++) {
        const m = new MonsterView('mannequins');
        const p = { x: 0, y: 0, z: 0 };
        const viewer = new THREE.Vector3(1.5, 1.6, -12);
        const frames = Math.round(1.5 * fps) + k; // a different glide phase at the moment of the freeze
        for (let i = 0; i < frames; i++) {
          p.z -= speed * dt;
          viewer.x = 1.5 + Math.sin(i * 0.05); // the local camera wanders while it is unobserved
          m.setState(snap('mannequins', 'run', { id: 'm2', pos: { ...p }, yaw: 0, variant: 1 }), dt); m.update(dt, viewer);
        }
        m.root.updateMatrixWorld(true);
        const p0 = m.root.position.clone(), q0 = m.root.quaternion.clone(), b0 = bones(m.root);
        lie = Math.max(lie, Math.hypot(p0.x - p.x, p0.z - p.z));
        let worstHere = 0;
        for (let i = 0; i < fps; i++) {
          viewer.set(-2 + i * 0.05, 1.6, -10); // the one who looked keeps walking
          m.setState(snap('mannequins', 'frozen', { id: 'm2', pos: { ...p }, yaw: 0, variant: 1 }), dt); m.update(dt, viewer);
          const d = m.root.position.distanceTo(p0);
          pos = Math.max(pos, d); worstHere = Math.max(worstHere, d);
          rot = Math.max(rot, m.root.quaternion.equals(q0) ? 0 : deg(m.root.quaternion.angleTo(q0))); // angleTo(q, q) is ~1e-6, not 0
          bn = Math.max(bn, maxDiff(b0, bones(m.root)));
        }
        if (worstHere > 1e-6) moved++;
        n++;
      }
      return { pos, rot, bones: bn, moved, n, lie };
    };
    const rows: string[] = [];
    let worst = { pos: 0, rot: 0, bones: 0, moved: 0 };
    let lie = 0;
    for (const fps of [60, 30]) for (const v of [2.6, 5.4, 6.48, 7.56]) {
      const r = trial(v, fps);
      rows.push(`${v} m/s ${fps} fps: jump ${r.pos.toFixed(3)} m, turn ${r.rot.toFixed(2)} deg, bones ${r.bones.toFixed(4)}, moved in ${r.moved}/${r.n}, drawn-vs-true at the freeze ${r.lie.toFixed(3)} m`);
      worst = { pos: Math.max(worst.pos, r.pos), rot: Math.max(worst.rot, r.rot), bones: Math.max(worst.bones, r.bones), moved: worst.moved + r.moved };
      lie = Math.max(lie, r.lie);
    }
    // PLANTED: no hold pose (the old behaviour: keep gliding until the smoothed speed decays, re-aim the arm at rest)
    const keep = G.holdPoses;
    G.holdPoses = [];
    const planted = trial(7.56, 60);
    G.holdPoses = keep;
    console.log(`[w2] mannequin freeze after moving:\n  ${rows.join('\n  ')}\n  worst: jump ${worst.pos} m, turn ${worst.rot} deg, bones ${worst.bones}, trials that moved ${worst.moved}/96; largest drawn-vs-true offset at a freeze ${lie.toFixed(3)} m\n` +
      `  PLANTED no hold pose, 7.56 m/s 60 fps: jump ${planted.pos.toFixed(3)} m, turn ${planted.rot.toFixed(2)} deg, bones ${planted.bones.toFixed(4)}, moved in ${planted.moved}/${planted.n}`);
    expect(worst.pos).toBe(0);
    expect(worst.rot).toBe(0);
    expect(worst.bones).toBe(0);
    expect(planted.moved).toBeGreaterThan(6);
  });

  it('unobserved at rest (still) it catches up with where it really is at once', () => {
    const m = new MonsterView('mannequins');
    const p = { x: 0, y: 0, z: 0 };
    const dt = 1 / 60;
    // move until the drawn body trails by more than 5 cm (between two glide samples)
    for (let i = 0; i < 200 && (i < 60 || Math.abs(m.root.position.z - p.z) < 0.05); i++) { p.z -= 5.4 * dt; m.setState(snap('mannequins', 'run', { pos: { ...p }, yaw: 0, variant: 3 }), dt); m.update(dt, new THREE.Vector3(0, 1.6, -9)); }
    const lagMoving = Math.abs(m.root.position.z - p.z);
    m.setState(snap('mannequins', 'still', { pos: { ...p }, yaw: 0, variant: 3 }), dt); m.update(dt, new THREE.Vector3(0, 1.6, -9));
    const after = Math.abs(m.root.position.z - p.z);
    // counter-case: the same stop with pose 'frozen' keeps the drawn position where it was
    const f = new MonsterView('mannequins');
    const q = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < 200 && (i < 60 || Math.abs(f.root.position.z - q.z) < 0.05); i++) { q.z -= 5.4 * dt; f.setState(snap('mannequins', 'run', { pos: { ...q }, yaw: 0, variant: 3 }), dt); f.update(dt, new THREE.Vector3(0, 1.6, -9)); }
    f.setState(snap('mannequins', 'frozen', { pos: { ...q }, yaw: 0, variant: 3 }), dt); f.update(dt, new THREE.Vector3(0, 1.6, -9));
    const frozenLag = Math.abs(f.root.position.z - q.z);
    const pres = m.presenter as MannequinPresenter;
    console.log(`[w2] mannequin stops unobserved: lag while moving ${lagMoving.toFixed(3)} m -> ${after.toFixed(3)} m one frame after 'still'; the same stop as 'frozen' keeps ${frozenLag.toFixed(3)} m; state ${JSON.stringify(pres.state)}`);
    expect(lagMoving).toBeGreaterThan(0.01);
    expect(after).toBe(0);
    expect(frozenLag).toBeGreaterThan(0.01);
  });
});

describe('first-person arms around the held items (held.glb geometry)', () => {
  /** distance of every arm vertex from the item's barrel axis (R) / side face (L), in the grip frame */
  function vertsOf(o: THREE.Object3D): THREE.Vector3[] {
    o.updateMatrixWorld(true);
    const inv = new THREE.Matrix4().copy(o.matrixWorld).invert();
    const out: THREE.Vector3[] = [];
    o.traverse((c) => {
      const m = c as THREE.Mesh;
      if (!m.isMesh) return;
      const p = m.geometry.getAttribute('position');
      const toLocal = new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld);
      for (let i = 0; i < p.count; i++) out.push(new THREE.Vector3().fromBufferAttribute(p, i).applyMatrix4(toLocal));
    });
    return out;
  }
  it('the fist wraps the flashlight barrel (touching, not inside); the left hand meets the camcorder; anchors are the grip frame', () => {
    const arms = createFpArms('tracksuit', 'p1');
    const fl = cloneHeld('HELD_flashlight');
    const flv = vertsOf(fl.obj).map((v) => v.clone().add(fl.obj.position)); // item verts in the grip frame
    // the handle radius: the outer surface of the plain handle tube behind the switch ring (grip frame z < -0.01)
    const handleR = Math.max(...flv.filter((v) => v.z > -0.08 && v.z < -0.01).map((v) => Math.hypot(v.x, v.y)));
    const arm = vertsOf(arms.R).filter((v) => Math.abs(v.z) < 0.03);
    const radial = arm.map((v) => Math.hypot(v.x, v.y));
    const inside = Math.min(...radial), contact = radial.filter((r) => r < handleR + 0.004).length;
    // camcorder: the left hand's lowest finger contact against the item's left side (x max of the item in the grip frame)
    const cam = cloneHeld('HELD_camcorder');
    const cv = vertsOf(cam.obj).map((v) => v.clone().add(cam.obj.position));
    const side = Math.max(...cv.filter((v) => Math.abs(v.z) < 0.04).map((v) => v.x));
    const bottom = Math.min(...cv.map((v) => v.y));
    const left = vertsOf(arms.L);
    const nearSide = left.filter((v) => Math.abs(v.x - side) < 0.004 && v.y > bottom && Math.abs(v.z) < 0.05).length;
    const anchorErr = arms.anchors.R.getWorldPosition(new THREE.Vector3()).distanceTo(arms.R.getWorldPosition(new THREE.Vector3()));
    // PLANTED: the same fist pushed 1 cm toward the barrel axis is caught as penetration
    const pushed = arm.map((v) => Math.hypot(v.x + 0.01, v.y));
    const insidePlanted = Math.min(...pushed);
    const jacket = colourOf(arms.R, 'M_jacket');
    console.log(`[w2] fp arms: handle radius ${handleR.toFixed(4)}; fist vertices in the handle zone n=${arm.length}, closest to the axis ${inside.toFixed(4)} m (${((inside - handleR) * 1000).toFixed(1)} mm from the surface), within 4 mm of it: ${contact}; ` +
      `camcorder side x=${side.toFixed(4)}: left-hand vertices within 4 mm of it ${nearSide}; anchor offset ${anchorErr.toExponential(1)}; jacket ${jacket}; PLANTED 1 cm in: closest ${insidePlanted.toFixed(4)}`);
    expect(inside).toBeGreaterThan(handleR - 0.0015);
    expect(contact).toBeGreaterThan(20);
    expect(nearSide).toBeGreaterThan(5);
    expect(anchorErr).toBeLessThan(1e-6);
    expect(jacket).toBe(resolveOutfit('tracksuit').colours.jacket?.toLowerCase());
    expect(insidePlanted).toBeLessThan(handleR - 0.0015);
    arms.dispose();
  });
});

describe('falling down and getting up (wave-1 open issue: the pose used to snap)', () => {
  const BASEH = { gait: 'idle' as const, stance: 'stand' as const, life: 'alive' as const, speed: 0, yaw: 0.3, pitch: 0, flashlight: true, camcorder: false, hidden: false };
  /** largest per-frame rotation of the pelvis (deg) and the lowest/highest lowest-vertex over a fall then a rise */
  function run(fallS: number, riseS: number): { fall: number; rise: number; minY: number; maxY: number; frames: number } {
    const D = ANIM.survivor.downed as { fallS: number; riseS: number };
    const keep = { f: D.fallS, r: D.riseS };
    D.fallS = fallS; D.riseS = riseS;
    const v = new HumanoidView('winter', 'p2');
    const step = (life: 'alive' | 'downed', n: number): number => {
      let worst = 0;
      let prev = v.body.rig.D.pelvis.clone();
      for (let i = 0; i < n; i++) {
        v.setState({ ...BASEH, life }); v.update(DT);
        worst = Math.max(worst, deg(prev.angleTo(v.body.rig.D.pelvis)));
        prev = v.body.rig.D.pelvis.clone();
        const y = v.lowestPointY();
        minY = Math.min(minY, y); maxY = Math.max(maxY, y); frames++;
      }
      return worst;
    };
    let minY = Infinity, maxY = -Infinity, frames = 0;
    step('alive', 20);
    const fall = step('downed', 40);
    const rise = step('alive', 40);
    D.fallS = keep.f; D.riseS = keep.r;
    return { fall, rise, minY, maxY, frames };
  }
  it(`the fall takes downed.fallS, the rise downed.riseS; the lowest point stays in [-0.005, 0.03] every frame`, () => {
    const D = ANIM.survivor.downed as { fallS: number; riseS: number };
    const r = run(D.fallS, D.riseS);
    const planted = run(0, 0);
    console.log(`[w2] fall/rise: largest pelvis rotation per frame ${r.fall.toFixed(1)} / ${r.rise.toFixed(1)} deg (fallS ${D.fallS}, riseS ${D.riseS}, 30 fps), lowest vertex in [${r.minY.toFixed(4)}, ${r.maxY.toFixed(4)}] over ${r.frames} frames; ` +
      `PLANTED no blend: ${planted.fall.toFixed(1)} / ${planted.rise.toFixed(1)} deg per frame, lowest in [${planted.minY.toFixed(4)}, ${planted.maxY.toFixed(4)}]`);
    expect(r.fall).toBeLessThan(20);
    expect(r.rise).toBeLessThan(20);
    expect(r.minY).toBeGreaterThanOrEqual(-0.005);
    expect(r.maxY).toBeLessThanOrEqual(0.03);
    expect(planted.fall).toBeGreaterThan(60);
  });
});
