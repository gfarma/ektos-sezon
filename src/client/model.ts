// The client's mirror of discrete round state, fed ONLY by host events (full/door/item/light/hide/objective/phase).
// Pure (unit-tested). Presentation (view, sounds, toasts) is derived in game.ts from the diffs this returns.
import type {
  DoorStateMsg, EntityId, FullState, GameEvent, ItemStateMsg, LightMode, LightStateMsg, ObjectiveState, PlayerId, RoundPhase,
} from '../sim/types';

export type ModelChange =
  | { k: 'door'; door: DoorStateMsg; prev: DoorStateMsg | null }
  | { k: 'item'; item: ItemStateMsg; prev: ItemStateMsg | null }
  | { k: 'light'; light: LightStateMsg; prev: LightMode | null }
  | { k: 'hide'; id: EntityId; occupant: PlayerId | null; prev: PlayerId | null }
  | { k: 'objective'; objective: ObjectiveState; prev: ObjectiveState | null }
  | { k: 'phase'; phase: RoundPhase; prev: RoundPhase };

export class RoundModel {
  readonly doors = new Map<EntityId, DoorStateMsg>();
  readonly items = new Map<EntityId, ItemStateMsg>();
  readonly lights = new Map<EntityId, LightMode>();
  readonly hide = new Map<EntityId, PlayerId | null>();
  objective: ObjectiveState | null = null;
  phase: RoundPhase = 'loading';
  /** note ids picked up this round by the local player */
  readonly notes: string[] = [];

  /** Apply a host event; returns what changed (empty for events this model does not track). */
  apply(ev: GameEvent): ModelChange[] {
    switch (ev.e) {
      case 'full': return this.applyFull(ev.state);
      case 'door': return [this.setDoor(ev.door)];
      case 'item': return [this.setItem(ev.item)];
      case 'light': return [this.setLight(ev.light)];
      case 'hide': {
        const prev = this.hide.get(ev.id) ?? null;
        this.hide.set(ev.id, ev.occupant);
        return [{ k: 'hide', id: ev.id, occupant: ev.occupant, prev }];
      }
      case 'objective': {
        const prev = this.objective;
        this.objective = ev.objective;
        return [{ k: 'objective', objective: ev.objective, prev }];
      }
      case 'phase': {
        const prev = this.phase;
        this.phase = ev.phase;
        return [{ k: 'phase', phase: ev.phase, prev }];
      }
      default: return [];
    }
  }

  private applyFull(s: FullState): ModelChange[] {
    const out: ModelChange[] = [];
    for (const d of s.doors) out.push(this.setDoor(d));
    for (const i of s.items) out.push(this.setItem(i));
    for (const l of s.lights) out.push(this.setLight(l));
    for (const h of s.hide) {
      const prev = this.hide.get(h.id) ?? null;
      this.hide.set(h.id, h.occupant);
      out.push({ k: 'hide', id: h.id, occupant: h.occupant, prev });
    }
    const prevObj = this.objective;
    this.objective = s.objective;
    out.push({ k: 'objective', objective: s.objective, prev: prevObj });
    return out;
  }

  private setDoor(d: DoorStateMsg): ModelChange {
    const prev = this.doors.get(d.id) ?? null;
    this.doors.set(d.id, { ...d });
    return { k: 'door', door: d, prev };
  }

  private setItem(i: ItemStateMsg): ModelChange {
    const prev = this.items.get(i.id) ?? null;
    this.items.set(i.id, { ...i, pos: { ...i.pos } });
    return { k: 'item', item: i, prev };
  }

  private setLight(l: LightStateMsg): ModelChange {
    const prev = this.lights.get(l.id) ?? null;
    this.lights.set(l.id, l.mode);
    return { k: 'light', light: l, prev };
  }
}

/** Which sound a door change makes (ids from client.json sfx), or null. Pure. */
export function doorSound(c: { door: DoorStateMsg; prev: DoorStateMsg | null }, isFull: boolean, sfx: { doorOpen: string; doorClose: string; doorSlam: string; doorLocked: string }): string | null {
  if (isFull || !c.prev) return null;
  const { door, prev } = c;
  if (door.open !== prev.open) {
    if (door.open) return sfx.doorOpen;
    // closed by a monster / the director (not a player id 'pN') = slam
    return door.by && !/^p\d+$/.test(door.by) ? sfx.doorSlam : sfx.doorClose;
  }
  // same open state re-sent with a player as the cause = someone tried a locked door
  if (door.locked && !door.open && door.by) return sfx.doorLocked;
  return null;
}

/** Item change → sound id, or null. */
export function itemSound(c: { item: ItemStateMsg; prev: ItemStateMsg | null }, isFull: boolean, sfx: { pickup: string; drop: string; insert: string }): string | null {
  if (isFull || !c.prev) return null;
  const { item, prev } = c;
  if (item.used && !prev.used) return sfx.insert;
  if (item.heldBy && !prev.heldBy) return sfx.pickup;
  if (!item.heldBy && prev.heldBy) return sfx.drop;
  return null;
}
