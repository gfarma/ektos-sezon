// Avatar assets: characters.glb (this workstream) and held.glb (kit-props: HELD_flashlight, HELD_camcorder).
// Loaded once, cloned per avatar with SkeletonUtils so each instance owns its bones.
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { originalName } from './procedural';

export type CharacterNode = 'CHR_survivor' | 'CHR_clerk' | 'CHR_pool_lady' | 'CHR_mannequin';
export const CHARACTER_NODES: readonly CharacterNode[] = ['CHR_survivor', 'CHR_clerk', 'CHR_pool_lady', 'CHR_mannequin'];
export type HeldNode = 'HELD_flashlight' | 'HELD_camcorder';

const CHARACTERS_URL = 'assets/models/characters.glb';
const HELD_URL = 'assets/models/held.glb';

let characters: GLTF | null = null;
let held: GLTF | null = null;
let heldTried = false;
let pending: Promise<void> | null = null;

function url(path: string): string {
  return `${import.meta.env.BASE_URL ?? '/'}${path}`;
}

/** Browser load (idempotent). held.glb is optional: missing → fallback boxes, reported by heldSource(). */
export function loadAvatarAssets(): Promise<void> {
  if (characters) return Promise.resolve();
  if (pending) return pending;
  const loader = new GLTFLoader();
  pending = (async () => {
    const [c, h] = await Promise.all([
      loader.loadAsync(url(CHARACTERS_URL)),
      loader.loadAsync(url(HELD_URL)).catch((e: unknown) => {
        console.warn(`[avatar] ${HELD_URL} not loaded, using placeholder boxes: ${String(e)}`);
        return null;
      }),
    ]);
    characters = c;
    held = h;
    heldTried = true;
  })();
  return pending;
}

/** Inject already-parsed GLTFs (Node tests, or a shared loader in the client). */
export function setAvatarAssets(chars: GLTF, heldGltf: GLTF | null): void {
  characters = chars;
  held = heldGltf;
  heldTried = true;
  pending = Promise.resolve();
}

/** Parse a GLB buffer without the network (Node tests). */
export function parseGLB(buffer: ArrayBuffer): Promise<GLTF> {
  return new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
}

export function avatarAssetsReady(): boolean { return characters !== null; }

function findByOriginalName(root: THREE.Object3D, name: string): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  root.traverse((o) => { if (!found && originalName(o) === name) found = o; });
  return found;
}

/** A fresh, independent copy of one character (its own bones and skinned meshes; geometry shared). */
export function cloneCharacter(node: CharacterNode): THREE.Object3D {
  if (!characters) throw new Error('avatar assets not loaded (call HumanoidView.load / MonsterView.load first)');
  const src = findByOriginalName(characters.scene, node);
  if (!src) throw new Error(`characters.glb has no node ${node}`);
  const copy = SkeletonUtils.clone(src);
  copy.position.set(0, 0, 0);
  copy.quaternion.identity();
  copy.scale.set(1, 1, 1);
  return copy;
}

/**
 * One first-person arm (characters.glb CHR_fp_arm_<side>, a plain mesh) re-rooted at its ANCHOR_fp_hand_<side>: the
 * returned group's origin and axes are the held item's grip frame (+Z item forward, +Y up), so it sits on an item
 * seated at its grip (cloneHeld) with an identity transform; its ANCHOR_fp_hand_<side> stays inside, at that origin. Geometry
 * is shared; materials are the GLB's (callers clone).
 */
export function cloneFpArm(side: 'L' | 'R'): THREE.Group {
  if (!characters) throw new Error('avatar assets not loaded (call HumanoidView.load first)');
  const src = findByOriginalName(characters.scene, `CHR_fp_arm_${side}`);
  if (!src) throw new Error(`characters.glb has no node CHR_fp_arm_${side}`);
  const arm = src.clone(true);
  const anchor = findByOriginalName(arm, `ANCHOR_fp_hand_${side}`);
  if (!anchor) throw new Error(`characters.glb CHR_fp_arm_${side} has no ANCHOR_fp_hand_${side}`);
  anchor.updateMatrix();
  const inv = anchor.matrix.clone().invert();
  arm.matrixAutoUpdate = true;
  inv.decompose(arm.position, arm.quaternion, arm.scale);
  const g = new THREE.Group();
  g.name = `fp_arm_${side}`;
  g.add(arm);
  return g;
}

export function heldSource(): 'glb' | 'placeholder' | 'not-loaded' {
  if (!heldTried) return 'not-loaded';
  return held ? 'glb' : 'placeholder';
}

/**
 * A held item seated so that its ANCHOR_grip_<kind> (kit-props: where the hand holds it) is at the origin; +Z = its
 * forward (beam / lens), +Y = up (GLB node frame is three-space, front +Z). `tip` = ANCHOR_light_flashlight /
 * ANCHOR_lens in the same (grip-origin) frame. Missing file or node → a placeholder with the same convention.
 */
export function cloneHeld(node: HeldNode): { obj: THREE.Object3D; tip: THREE.Vector3 } {
  const src = held ? findByOriginalName(held.scene, node) : null;
  if (src) {
    const copy = src.clone(true);
    copy.quaternion.identity();
    copy.position.set(0, 0, 0);
    copy.updateMatrixWorld(true);
    const kind = node.replace('HELD_', '');
    const grip = findByOriginalName(copy, `ANCHOR_grip_${kind}`);
    const tipNode = findByOriginalName(copy, kind === 'flashlight' ? 'ANCHOR_light_flashlight' : 'ANCHOR_lens');
    const g = grip ? grip.position.clone() : new THREE.Vector3();
    copy.position.copy(g).negate();
    const tip = tipNode ? tipNode.position.clone().sub(g) : new THREE.Vector3(0, 0, 0.12);
    return { obj: copy, tip };
  }
  return { obj: placeholder(node), tip: new THREE.Vector3(0, node === 'HELD_flashlight' ? 0 : 0.07, node === 'HELD_flashlight' ? 0.175 : 0.15) };
}

function placeholder(node: HeldNode): THREE.Object3D {
  const g = new THREE.Group();
  g.name = `${node}_placeholder`;
  const mat = new THREE.MeshStandardMaterial({ color: node === 'HELD_flashlight' ? 0x2a2a2c : 0x1c1c1f, roughness: 0.6, metalness: 0.2 });
  if (node === 'HELD_flashlight') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.015, 0.20, 10), mat);
    body.rotation.x = Math.PI / 2;
    body.position.z = 0.03;
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.027, 0.019, 0.05, 12), mat);
    head.rotation.x = Math.PI / 2;
    head.position.z = 0.15;
    g.add(body, head);
  } else {
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.095, 0.17), mat);
    body.position.set(0, 0.06, 0.02);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.05, 12), mat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(0, 0.07, 0.125);
    g.add(body, lens);
  }
  // per-instance geometry/material: AvatarBody.dispose() frees meshes flagged 'owned' (GLB geometry is shared)
  g.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o.userData as { owned?: boolean }).owned = true; });
  return g;
}
