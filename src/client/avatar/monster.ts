// Shared pieces of the monster presenters (clerk.ts, mannequin.ts, guest.ts): the presenter contract, the layer
// rules every monster body follows (data: monsters.json visibleTo / camcorderLayer), the fastest legal speed of a
// kind, and which presenter draws which model (anim.json monsterViews).
import * as THREE from 'three';
import type { MonsterKind, MonsterSnap } from '../../sim/types';
import { MONSTERS } from '../../core/config';
import { LAYER, setLayer } from '../../render/layers';
import ANIM from './anim.json';
import { CHARACTER_NODES, type CharacterNode } from './assets';
import type { AvatarBody } from './body';

export interface MonsterDefLite {
  model?: string; height?: number; visibleTo?: string; camcorderLayer?: string;
  speed?: Record<string, number>; behaviour?: { closingSpeedMult?: number }; hunt?: { speedMult?: number };
}

export function monsterDef(kind: MonsterKind): MonsterDefLite {
  const all = MONSTERS as Record<string, MonsterDefLite>;
  return all[kind] ?? all.clerk;
}

/** fastest legal ground speed of a monster kind (any AI speed x closing multiplier x hunt multiplier) */
export function monsterMaxSpeed(kind: MonsterKind): number {
  const d = monsterDef(kind);
  let v = 0;
  for (const [k, x] of Object.entries(d.speed ?? {})) if (k !== 'turnRateDeg' && typeof x === 'number') v = Math.max(v, x);
  return Math.max(1, v) * (d.behaviour?.closingSpeedMult ?? 1) * (d.hunt?.speedMult ?? 1);
}

export interface MonsterFaces { normal: THREE.Object3D | null; wrong: THREE.Object3D | null }

/** What MonsterView delegates to. root is stable for the presenter's life (the client adds it to the scene once). */
export interface MonsterPresenter {
  readonly root: THREE.Group;
  readonly body: AvatarBody;
  readonly faces: MonsterFaces;
  /** gait style upgrade thresholds (anim.json styleBySpeed), per instance */
  readonly style: { walkAbove: number; runAbove: number };
  setState(s: MonsterSnap, dt: number): void;
  update(dt: number, viewer: THREE.Vector3): void;
  lowestPointY(): number;
  dispose(): void;
}

export type PresenterName = 'clerk' | 'lady' | 'mannequin' | 'guest';

/** the character node a kind's model resolves to (anim.json modelAlias), or null when characters.glb has none */
export function modelNode(kind: MonsterKind): CharacterNode | null {
  const model = monsterDef(kind).model ?? '';
  const alias = (ANIM.monsterViews.modelAlias as Record<string, string>)[model] ?? model;
  return (CHARACTER_NODES as readonly string[]).includes(alias) ? (alias as CharacterNode) : null;
}

/** which presenter draws a kind: anim.json monsterViews.byModel; unknown models borrow the clerk */
export function presenterOf(kind: MonsterKind): PresenterName {
  const node = modelNode(kind);
  const by = ANIM.monsterViews.byModel as Record<string, PresenterName>;
  return (node && by[node]) || 'clerk';
}

/**
 * Layers, from monsters.json:
 *   visibleTo 'camcorder'      the whole body only through the lens (CAM_ONLY); the naked-eye face hidden.
 *   camcorderLayer 'none'      one face for every view (normal face on WORLD, wrong face hidden).
 *   otherwise                  body on WORLD, wrong face CAM_ONLY, normal face EYE_ONLY.
 * A face mesh is the whole head (characters.glb: skull, face, ears, neck, eyes), so both cast shadows: only the one on
 * the camera's layers is drawn into a shadow map (three tests the camera's layers for casters too).
 */
export function applyMonsterLayers(model: THREE.Object3D, faces: MonsterFaces, def: MonsterDefLite): void {
  const { normal, wrong } = faces;
  if (def.visibleTo === 'camcorder') setLayer(model, LAYER.CAM_ONLY);
  for (const f of [normal, wrong]) f?.traverse((o) => { o.castShadow = true; });
  if (def.visibleTo === 'camcorder') {
    if (wrong) setLayer(wrong, LAYER.CAM_ONLY);
    if (normal) normal.visible = false;
  } else if (def.camcorderLayer === 'none') {
    if (normal) setLayer(normal, LAYER.WORLD);
    if (wrong) wrong.visible = false;
  } else {
    if (normal) setLayer(normal, LAYER.EYE_ONLY);
    if (wrong) setLayer(wrong, LAYER.CAM_ONLY);
  }
}

export function wrapAngle(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}
