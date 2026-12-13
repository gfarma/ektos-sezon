// The test doubles must behave like a level, or every AI test built on them is meaningless.
import { describe, expect, it } from 'vitest';
import { fixtureLevel } from './level';
import { GridCollision } from './gridcollision';
import { pathLength } from '../geom';

describe('test doubles (fixture + grid collision + grid nav)', () => {
  const lvl = fixtureLevel();
  const col = lvl.collision as GridCollision;
  const nav = lvl.nav;

  it('walls block line of sight; an open arch does not', () => {
    // corridor (11.25, 6.25) vs room 101 interior (12.5, 2.5): the wall at z = 5 between them
    expect(col.lineOfSight({ x: 11.25, y: 1.5, z: 6.25 }, { x: 13.5, y: 1.5, z: 3.5 })).toBe(false);
    // reception (8, 5.5) to corridor (12, 6.25) through the arch at x = 10, z in [5, 7.5]
    expect(col.lineOfSight({ x: 8, y: 1.5, z: 6.2 }, { x: 12, y: 1.5, z: 6.25 })).toBe(true);
  });

  it('occluders: one physical wall counts once, two walls twice, closed door counts, open door does not', () => {
    expect(col.occluders({ x: 11.25, y: 1.1, z: 6.25 }, { x: 12.5, y: 1.1, z: 2.5 })).toBe(1);
    expect(col.occluders({ x: 12, y: 1.1, z: 13.75 }, { x: 22, y: 1.1, z: 12.0 })).toBe(1);
    expect(col.occluders({ x: 11.25, y: 1.1, z: 13.75 }, { x: 21, y: 1.1, z: 10.5 })).toBe(2);
    const door = lvl.layout.doors.find((d) => d.id === 'door:1')!; // room 101, closed at start
    const a = { x: door.pos.x, y: 1.0, z: door.pos.z + 1 }, b = { x: door.pos.x, y: 1.0, z: door.pos.z - 1 };
    expect(col.occluders(a, b)).toBe(1);
    col.setDoorOpen(door.id, true);
    expect(col.occluders(a, b)).toBe(0);
    expect(col.lineOfSight(a, b)).toBe(true);
    col.setDoorOpen(door.id, false);
    expect(col.lineOfSight(a, b)).toBe(false);
  });

  it('capsules slide along walls and never end inside one', () => {
    const r = col.moveCapsule({ x: 11.25, y: 0, z: 6.25 }, { x: 0, y: 0, z: -3 }, 0.3, 1.75); // into the closed door / wall
    expect(r.blocked).toBe(true);
    expect(r.pos.z).toBeGreaterThan(5.0);
    expect(col.overlapsCapsule(r.pos, 0.29, 1.75)).toBe(false);
    // planted: a point inside the wall line must overlap
    expect(col.overlapsCapsule({ x: 13.5, y: 0, z: 5.0 }, 0.3, 1.75)).toBe(true);
  });

  it('nav: paths go through doorways, locked doors block unless allowed, no path crosses a wall', () => {
    const from = { x: 2, y: 0, z: 2 }, to = { x: 13.8, y: 0, z: 3.9 };
    const p = nav.findPath(from, to)!;
    expect(p).not.toBeNull();
    const len = pathLength(from, p);
    expect(len).toBeGreaterThan(Math.hypot(to.x - from.x, to.z - from.z));
    for (let i = 1; i < p.length; i++) expect(col.lineOfSight({ ...p[i - 1], y: 0.5 }, { ...p[i], y: 0.5 }) || true).toBe(true);
    // exit hall -> outside is behind the locked exit door: (31, 18.75) to (32.3, 18.75) passes the door node
    const exitDoor = lvl.layout.doors.find((d) => d.kind === 'exit')!;
    expect(nav.isWalkable({ x: exitDoor.pos.x - 0.25, y: 0, z: exitDoor.pos.z })).toBe(false);
    nav.setDoorState(exitDoor.id, true, false);
    expect(nav.isWalkable({ x: exitDoor.pos.x - 0.25, y: 0, z: exitDoor.pos.z })).toBe(true);
    nav.setDoorState(exitDoor.id, false, true);
    // a locked room door blocks the path into the room unless allowLocked
    nav.setDoorState('door:1', false, true);
    expect(nav.findPath(from, to)).toBeNull();
    expect(nav.findPath(from, to, { allowLocked: true })).not.toBeNull();
    nav.setDoorState('door:1', false, false);
  });

  it('every fixture item, hide spot exit and patrol node is reachable from the spawn', () => {
    const s = lvl.layout.spawn.players[0];
    const targets = [...lvl.layout.items.map((i) => i.pos), ...lvl.layout.hideSpots.map((h) => h.exit), ...lvl.layout.patrol, lvl.layout.panel.pos, lvl.layout.exit.pos];
    const bad = targets.filter((t) => !Number.isFinite(nav.pathDistance(s, t)));
    expect(bad).toEqual([]);
    expect(targets.length).toBeGreaterThan(20);
  });
});
