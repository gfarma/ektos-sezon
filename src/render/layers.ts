// Render layers (SPEC "Names"): which objects each view can see.
//   eye       = WORLD + EYE_ONLY + VIEWMODEL   (naked eye, own hands/flashlight model)
//   camcorder = WORLD + CAM_ONLY               (through the lens: no viewmodel, camcorder-only anomalies/faces)
//   hunter    = WORLD + HUNTER_ONLY + EYE_ONLY (Hunt-mode monster player: noise rings, normal faces)
// Lights MUST stay on LAYER.WORLD: WebGLRenderer only collects lights whose layers test true against the camera,
// so a light on another layer would change the light count when the mode switches and recompile every material.
import type * as THREE from 'three';

export const LAYER = { WORLD: 0, CAM_ONLY: 1, EYE_ONLY: 2, HUNTER_ONLY: 3, VIEWMODEL: 4 } as const;
export type LayerId = (typeof LAYER)[keyof typeof LAYER];
export type CameraMode = 'eye' | 'camcorder' | 'hunter';

export const MODE_LAYERS: Readonly<Record<CameraMode, readonly LayerId[]>> = {
  eye: [LAYER.WORLD, LAYER.EYE_ONLY, LAYER.VIEWMODEL],
  camcorder: [LAYER.WORLD, LAYER.CAM_ONLY],
  hunter: [LAYER.WORLD, LAYER.HUNTER_ONLY, LAYER.EYE_ONLY],
};

/** Bit mask of the layers a camera mode sees (same encoding as THREE.Layers.mask). */
export function cameraModeMask(mode: CameraMode): number {
  let m = 0;
  for (const l of MODE_LAYERS[mode]) m |= 1 << l;
  return m;
}

export function setCameraMode(camera: THREE.Camera, mode: CameraMode): void {
  camera.layers.mask = cameraModeMask(mode);
}

/** Which mode a camera is currently in, or null if its mask matches none. */
export function cameraModeOf(camera: THREE.Camera): CameraMode | null {
  for (const m of Object.keys(MODE_LAYERS) as CameraMode[]) if (camera.layers.mask === cameraModeMask(m)) return m;
  return null;
}

/**
 * Put an object (and, by default, its whole subtree) on exactly one layer. Lights inside the subtree are skipped
 * and kept on WORLD (see the header). Returns the number of lights skipped so callers can log it.
 */
export function setLayer(obj: THREE.Object3D, layer: LayerId, recursive = true): number {
  let skipped = 0;
  const apply = (o: THREE.Object3D): void => {
    if ((o as THREE.Light).isLight) { o.layers.set(LAYER.WORLD); skipped++; return; }
    o.layers.set(layer);
  };
  if (recursive) obj.traverse(apply);
  else apply(obj);
  return skipped;
}
