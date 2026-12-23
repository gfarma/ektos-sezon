// Contact shadows: the soft darkening where something stands on a floor. The room lamps cast no shadow (render/lights.ts),
// so without it furniture and bodies looked pasted on the picture, floating. A flat black quad with a radial alpha, one
// shared texture per shape: rounded-rectangle for furniture (level/view.ts, one InstancedMesh), round under a body.
// Numbers: render.json contact.
import * as THREE from 'three';
import RCFG from './render.json';

export const CONTACT = RCFG.contact;

/** Alpha of the shadow at (u, v) in [-1, 1] across its quad: full in the middle, gone at the edge; p = 2 round, 4 boxy. */
export function contactAlpha(u: number, v: number, p: number, core: number = CONTACT.core): number {
  const r = (Math.abs(u) ** p + Math.abs(v) ** p) ** (1 / p);
  const t = Math.min(1, Math.max(0, (r - core) / (1 - core)));
  return 1 - t * t * (3 - 2 * t);
}

export type ContactShape = 'round' | 'box';
const cache = new Map<ContactShape, { geo: THREE.PlaneGeometry; mat: THREE.MeshBasicMaterial }>();

/** The shared 1 x 1 m quad (lying on XZ) and material of a shape. Never disposed: a handful of bytes, used all game. */
export function contactParts(shape: ContactShape): { geo: THREE.PlaneGeometry; mat: THREE.MeshBasicMaterial } {
  let e = cache.get(shape);
  if (e) return e;
  const n = CONTACT.texturePx, data = new Uint8Array(n * n * 4);
  const p = shape === 'round' ? 2 : 4;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const a = Math.round(255 * contactAlpha((x + 0.5) / n * 2 - 1, (y + 0.5) / n * 2 - 1, p));
      data.set([a, a, a, 255], (y * n + x) * 4);
    }
  }
  const tex = new THREE.DataTexture(data, n, n);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    color: 0x000000, alphaMap: tex, transparent: true, opacity: CONTACT.opacity, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  mat.name = `contact:${shape}`;
  cache.set(shape, (e = { geo, mat }));
  return e;
}

/** The round shadow under a body whose root stands on the floor. Add it to that root; `layer` = the body's own. */
export function bodyContact(layer: number, radiusM: number = CONTACT.bodyRadiusM): THREE.Mesh {
  const { geo, mat } = contactParts('round');
  const m = new THREE.Mesh(geo, mat);
  m.name = 'contact';
  m.position.y = CONTACT.liftM;
  m.scale.set(radiusM * 2, 1, radiusM * 2);
  m.renderOrder = CONTACT.renderOrder;
  m.layers.set(layer);
  return m;
}
