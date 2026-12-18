// The Guest in 214: drawn as a survivor (HumanoidView) wearing MonsterSnap.disguise.outfit, so it can walk with the
// group as one person too many. Its normal face is on EYE_ONLY and its wrong face (black hollows, the too-wide
// smile) on CAM_ONLY: through the camcorder it is not a friend. The monster pose maps onto a survivor gait
// (anim.json guest.poseGait); it carries a flashlight that never lights.
// Skin and hair: a survivor's are seeded by the variant the client builds that player with (the player id). The
// disguise carries the copied player's outfit and name, not the id, so the client hands over its roster once
// (setDisguiseRoster / MonsterView.setRoster) and the Guest finds the player it copies there; without a roster it
// falls back to the outfit id as the seed (the same jacket, a different face).
import * as THREE from 'three';
import type { Gait, MonsterKind, MonsterSnap } from '../../sim/types';
import ANIM from './anim.json';
import type { AvatarBody } from './body';
import { HumanoidView, type HumanoidState } from './humanoid';
import { applyMonsterLayers, monsterDef, monsterMaxSpeed, type MonsterFaces, type MonsterPresenter } from './monster';

const G = ANIM.guest as { fallbackOutfit: string; holdsFlashlight: boolean; holdsCamcorder: boolean; poseGait: Record<string, Gait> };

/** what the Guest needs of a roster entry (sim/types RosterEntry fits) */
export interface DisguiseRosterEntry { readonly id: string; readonly name: string; readonly outfit: string }
let roster: readonly DisguiseRosterEntry[] = [];

/** The round's roster (null clears it). Call before or after the monsters exist: the Guest re-reads it every snapshot. */
export function setDisguiseRoster(r: readonly DisguiseRosterEntry[] | null): void { roster = r ? r.slice() : []; }

/**
 * The skin/hair seed of the survivor a disguise copies: that player's id (the variant the client builds remote
 * survivors with), matched by name and outfit, then by name alone, then by a unique outfit; else the outfit id.
 */
export function disguiseSeed(d: { outfit: string; name: string }): string {
  const byBoth = roster.find((r) => r.name === d.name && r.outfit === d.outfit);
  if (byBoth) return byBoth.id;
  const byName = roster.filter((r) => r.name === d.name);
  if (byName.length === 1) return byName[0].id;
  const byOutfit = roster.filter((r) => r.outfit === d.outfit);
  if (byOutfit.length === 1) return byOutfit[0].id;
  return d.outfit;
}

export class GuestPresenter implements MonsterPresenter {
  readonly view: HumanoidView;
  private readonly state: HumanoidState = {
    gait: 'idle', stance: 'stand', life: 'alive', speed: 0, yaw: 0, pitch: 0, flashlight: G.holdsFlashlight,
    camcorder: G.holdsCamcorder, hidden: false,
  };
  private outfitId: string;
  private seed: string;

  constructor(kind: MonsterKind) {
    this.outfitId = G.fallbackOutfit;
    this.seed = this.outfitId;
    this.view = new HumanoidView(this.outfitId, this.seed, { maxLegalSpeed: monsterMaxSpeed(kind) });
    this.view.setFaceMode('impostor');
    // then monsters.json visibleTo / camcorderLayer decide (face_wrong: wrong face CAM_ONLY, normal face EYE_ONLY)
    applyMonsterLayers(this.view.body.model, this.view.faces, monsterDef(kind));
  }

  get root(): THREE.Group { return this.view.root; }
  get body(): AvatarBody { return this.view.body; }
  get faces(): MonsterFaces { return this.view.faces; }
  get style(): { walkAbove: number; runAbove: number } { return this.view.style; }
  /** the outfit id it currently wears */
  get wearing(): string { return this.outfitId; }
  /** the skin/hair seed it uses (the copied player's id when the roster names one) */
  get seededAs(): string { return this.seed; }

  setState(s: MonsterSnap, dt: number): void {
    const d = s.disguise;
    const want = d?.outfit ?? G.fallbackOutfit;
    const seed = d ? disguiseSeed(d) : want;
    // in place (same root and bones): the client added the root to the scene once
    if (want !== this.outfitId || seed !== this.seed) { this.outfitId = want; this.seed = seed; this.view.setOutfit(want, seed); }
    this.root.position.set(s.pos.x, s.pos.y, s.pos.z);
    const st = this.state;
    st.gait = G.poseGait[s.pose] ?? 'walk';
    st.yaw = s.yaw + s.headYaw;
    st.pitch = s.headPitch;
    this.view.setState(st);
    void dt;
  }

  update(dt: number, _viewer: THREE.Vector3): void { this.view.update(dt); }

  lowestPointY(): number { return this.view.lowestPointY(); }

  dispose(): void { this.view.dispose(); }
}
