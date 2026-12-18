// First-person arms for the client viewmodel: characters.glb CHR_fp_arm_R (a fist around the flashlight) and
// CHR_fp_arm_L (a hand on the camcorder's side), each re-rooted at its ANCHOR_fp_hand_<side>. Each side's group IS the
// held item's grip frame (+Z item forward, +Y up, origin = held.glb ANCHOR_grip_<item>), so it goes next to the item
// seated at its grip (avatar/assets cloneHeld, client/assets loadHeldModels) with an identity transform:
//   const arms = createFpArms(roster.outfit, roster.id);
//   itemGroup.add(seatedFlashlight, arms.R);  itemGroup.add(seatedCamcorder, arms.L);
// Sleeves (M_jacket, cuff M_accent) and hands (M_skin) take the outfit's colours the same way the avatar does, so
// the local player's arms match how others see them. Plain meshes (no skin, no bones).
import * as THREE from 'three';
import type { Side } from './procedural';
import { cloneFpArm, loadAvatarAssets } from './assets';
import { outfitColours, recolour, resolveOutfit, type OutfitDef } from './humanoid';
import { hashString } from '../../core/rng';

export interface FpArms {
  /** right forearm + fist, in the flashlight's grip frame */
  readonly R: THREE.Group;
  /** left forearm + hand, in the camcorder's grip frame */
  readonly L: THREE.Group;
  /** ANCHOR_fp_hand_<side> inside each group (at its origin, identity): attach an item here instead if preferred */
  readonly anchors: Record<Side, THREE.Object3D>;
  readonly outfit: OutfitDef;
  /** frees the cloned materials (geometry is shared with the GLB) */
  dispose(): void;
}

/** Browser load (idempotent): the arms live in characters.glb. */
export function loadFpArms(): Promise<void> { return loadAvatarAssets(); }

export function createFpArms(outfit: string, variant: string | number = outfit): FpArms {
  const def = resolveOutfit(outfit);
  const seed = typeof variant === 'number' ? variant >>> 0 : hashString(variant);
  const colours = outfitColours(def, seed);
  const R = cloneFpArm('R'), L = cloneFpArm('L');
  const owned = [...recolour(R, colours), ...recolour(L, colours)];
  const anchors = {} as Record<Side, THREE.Object3D>;
  for (const [side, g] of [['R', R], ['L', L]] as const) {
    g.traverse((o) => {
      if ((o.userData as { name?: string }).name === `ANCHOR_fp_hand_${side}`) anchors[side] = o;
      const m = o as THREE.Mesh;
      if (m.isMesh) { m.castShadow = false; m.receiveShadow = false; }
    });
  }
  return {
    R, L, anchors, outfit: def,
    dispose(): void {
      R.removeFromParent();
      L.removeFromParent();
      for (const m of owned) m.dispose();
      owned.length = 0;
    },
  };
}
