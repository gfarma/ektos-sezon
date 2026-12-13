// The first-person flashlight/camcorder models: the same held.glb nodes the avatars carry (loaded once by
// client/avatar/assets.ts; node names from props.json handheld). Missing file or node → null, and the viewmodel
// keeps its own procedural stand-ins (which have the emissive lens and REC LED).
import * as THREE from 'three';
import { PROPS } from '../core/config';
import { cloneHeld, heldSource, loadAvatarAssets, type HeldNode } from './avatar/assets';

export interface HeldModels { flashlight: THREE.Object3D | null; camcorder: THREE.Object3D | null; source: string }

export async function loadHeldModels(): Promise<HeldModels> {
  await loadAvatarAssets();
  const src = heldSource();
  if (src !== 'glb') {
    console.info(`[client] viewmodel: held.glb ${src}, using the stand-ins`);
    return { flashlight: null, camcorder: null, source: src };
  }
  const pick = (node: string): THREE.Object3D => {
    const { obj } = cloneHeld(node as HeldNode); // seated at its grip anchor
    // held convention: +Z = forward (beam / lens); the viewmodel's forward is the camera's -Z
    const g = new THREE.Group();
    g.rotation.y = Math.PI;
    g.add(obj);
    const w = new THREE.Group();
    w.add(g);
    return w;
  };
  return { flashlight: pick(PROPS.handheld.flashlight.node), camcorder: pick(PROPS.handheld.camcorder.node), source: src };
}
