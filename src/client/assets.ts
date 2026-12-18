// The first-person flashlight/camcorder models: the same held.glb nodes the avatars carry (loaded once by
// client/avatar/assets.ts; node names from props.json handheld), with the local player's own forearms
// (characters.glb CHR_fp_arm_R/L, outfit-coloured like the avatar others see) holding them. Missing file or node →
// null, and the viewmodel keeps its own procedural stand-ins (which have the emissive lens and REC LED); missing arms
// → the items alone.
import * as THREE from 'three';
import { PROPS } from '../core/config';
import { cloneHeld, heldSource, loadAvatarAssets, type HeldNode } from './avatar/assets';
import { createFpArms, type FpArms } from './avatar/fparms';

export interface HeldModels { flashlight: THREE.Object3D | null; camcorder: THREE.Object3D | null; arms: FpArms | null; source: string }

export async function loadHeldModels(outfit: string, variant: string): Promise<HeldModels> {
  await loadAvatarAssets();
  const src = heldSource();
  if (src !== 'glb') {
    console.info(`[client] viewmodel: held.glb ${src}, using the stand-ins`);
    return { flashlight: null, camcorder: null, arms: null, source: src };
  }
  let arms: FpArms | null = null;
  try {
    arms = createFpArms(outfit, variant);
    for (const g of [arms.R, arms.L]) g.traverse((o) => { o.userData.fpArm = true; });
  } catch (e) {
    console.info(`[client] viewmodel: no first-person arms (${(e as Error).message}), items only`);
  }
  const pick = (node: string, arm: THREE.Object3D | null): THREE.Object3D => {
    const { obj } = cloneHeld(node as HeldNode); // seated at its grip anchor
    // held convention: +Z = forward (beam / lens); the viewmodel's forward is the camera's -Z
    const g = new THREE.Group();
    g.rotation.y = Math.PI;
    g.add(obj);
    if (arm) g.add(arm); // the arm's group IS the grip frame: identity next to the seated item
    const w = new THREE.Group();
    w.add(g);
    return w;
  };
  return {
    flashlight: pick(PROPS.handheld.flashlight.node, arms?.R ?? null),
    camcorder: pick(PROPS.handheld.camcorder.node, arms?.L ?? null),
    arms, source: src,
  };
}
