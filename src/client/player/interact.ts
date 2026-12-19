// What the player is aiming at: a ray from the eye against LevelView.interactables() (spheres) within
// TUNING.player.interactRange, blocked by walls; plus downed teammates within reviveRange. Pure (unit-tested).
import type { ICollisionWorld } from '../../level/api';
import type { DoorStateMsg, EntityId, ItemKind, ItemStateMsg, PlayerId, Vec3 } from '../../sim/types';


export type InteractKind = 'door' | 'item' | 'hide' | 'panel' | 'exit' | 'note' | 'elevator' | 'bell' | 'drawer';

/** losPos: the point that must be in clear sight to use it (hide spots: the standing point in front of the furniture,
 *  because the target itself sits inside the furniture whose own collider would block the ray). */
export interface InteractTarget { id: EntityId; kind: InteractKind; pos: Vec3; radius: number; losPos?: Vec3 }

/** Lower = preferred when two targets overlap on the ray. */
const PRIORITY: Record<InteractKind, number> = { item: 0, note: 0, panel: 1, exit: 1, bell: 2, elevator: 2, drawer: 2, hide: 3, door: 4 };

export interface Aim { id: EntityId; kind: InteractKind; dist: number }

/** Closest ray–sphere hit along dir (unit) within range; ties broken by kind priority. */
export function pickInteractable(eye: Vec3, dir: Vec3, list: readonly InteractTarget[], range: number, world: ICollisionWorld | null): Aim | null {
  let best: Aim | null = null;
  let bestScore = Infinity;
  for (const it of list) {
    const ox = it.pos.x - eye.x, oy = it.pos.y - eye.y, oz = it.pos.z - eye.z;
    const along = ox * dir.x + oy * dir.y + oz * dir.z;
    if (along < 0) continue;
    const d2 = ox * ox + oy * oy + oz * oz - along * along;
    const r = it.radius;
    if (d2 > r * r) continue;
    const enter = along - Math.sqrt(Math.max(0, r * r - d2));
    const dist = Math.max(0, enter);
    if (dist > range) continue;
    // walls between the eye and the target block it (the door itself is allowed: tolerance = radius)
    if (world) {
      if (it.losPos) {
        if (!world.lineOfSight(eye, it.losPos)) continue;
      } else {
        const centre = Math.hypot(ox, oy, oz);
        const hit = world.raycast(eye, dir, centre);
        if (hit && hit.dist < centre - r - 0.05) continue;
      }
    }
    const score = dist + PRIORITY[it.kind] * 0.15;
    if (score < bestScore) { bestScore = score; best = { id: it.id, kind: it.kind, dist }; }
  }
  return best;
}

/** Downed teammate closest to the view ray within range (angle-weighted), for the slap. */
export function pickDowned(eye: Vec3, dir: Vec3, feetPos: Vec3, downed: ReadonlyArray<{ id: PlayerId; pos: Vec3 }>, range: number, coneCos = 0.5): PlayerId | null {
  let best: PlayerId | null = null;
  let bestScore = -Infinity;
  for (const d of downed) {
    const dx = d.pos.x - feetPos.x, dz = d.pos.z - feetPos.z;
    const flat = Math.hypot(dx, dz);
    if (flat > range) continue;
    // aim at the body on the floor
    const bx = d.pos.x - eye.x, by = d.pos.y + 0.25 - eye.y, bz = d.pos.z - eye.z;
    const bl = Math.hypot(bx, by, bz) || 1;
    const cos = (bx * dir.x + by * dir.y + bz * dir.z) / bl;
    if (cos < coneCos && flat > 0.6) continue;
    const score = cos - flat * 0.1;
    if (score > bestScore) { bestScore = score; best = d.id; }
  }
  return best;
}

export interface PromptContext {
  doors: ReadonlyMap<EntityId, DoorStateMsg>;
  items: ReadonlyMap<EntityId, ItemStateMsg>;
  carrying: readonly ItemKind[];
  exitItemKind: ItemKind | null;
  exitOpen: boolean;
  hidden: boolean;
  /** layout.panel.kind: what the exit's target is (fuse panel, card reader, generator) */
  panelKind?: string;
  /** every item kind the exit takes (objectives.json exits.<kind>.items): one E puts in all of them that are carried */
  exitItemKinds?: readonly ItemKind[];
  /** the target's own label from the Sim (sim/objective.ts panelText: what it still takes; 'running' once open) */
  panelLabel?: { key: string; params: Record<string, string | number> } | null;
  /** a locked door gives way to this player's E (the monster player while the hotel closes: director.json
   *  ai.monsterOpensLockedInClosing, simcore hunterUse) */
  forceLocked?: boolean;
}

/** String key (client.prompt.*) + params for the aimed thing. */
export function promptKey(aim: Aim | null, ctx: PromptContext): { key: string; params?: Record<string, string | number> } | null {
  if (ctx.hidden) return { key: 'client.prompt.unhide' };
  if (!aim) return null;
  switch (aim.kind) {
    case 'door': {
      const d = ctx.doors.get(aim.id);
      if (d?.locked && !d.open) return { key: ctx.forceLocked ? 'client.prompt.door_force' : 'client.prompt.door_locked' };
      return { key: d?.open ? 'client.prompt.door_close' : 'client.prompt.door_open' };
    }
    case 'item': {
      const it = ctx.items.get(aim.id);
      if (it && (it.heldBy || it.used)) return null;
      return { key: 'client.prompt.item', params: { item: it ? it.kind : 'item' } };
    }
    case 'note': return { key: 'client.prompt.note' };
    case 'hide': return { key: 'client.prompt.hide' };
    case 'panel': {
      // the insert prompt names every carried item the exit takes (one E puts them all in: the generator's key AND its
      // fuel); the waiting text is the target's own label from the Sim (what it still takes; 'running' once open)
      const kinds = ctx.exitItemKinds?.length ? ctx.exitItemKinds : ctx.exitItemKind ? [ctx.exitItemKind] : [];
      const carried = kinds.filter((k, i) => kinds.indexOf(k) === i && ctx.carrying.includes(k));
      if (carried.length && !ctx.exitOpen) return { key: 'client.prompt.panel_insert', params: { item: carried[0], items: carried.join(',') } };
      if (ctx.panelLabel) return { key: ctx.panelLabel.key, params: ctx.panelLabel.params };
      return { key: 'client.prompt.panel' };
    }
    case 'exit': return { key: ctx.exitOpen ? 'client.prompt.exit_open' : 'client.prompt.exit_locked' };
    case 'elevator': return { key: 'client.prompt.elevator' };
    case 'bell': return { key: 'client.prompt.bell' };
    case 'drawer': return { key: 'client.prompt.drawer' };
  }
  return null;
}
