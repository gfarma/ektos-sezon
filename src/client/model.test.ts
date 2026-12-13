import { describe, expect, it } from 'vitest';
import { RoundModel, doorSound, itemSound } from './model';
import { CLIENT } from './config';
import type { FullState, ObjectiveState } from '../sim/types';

const OBJ: ObjectiveState = {
  exit: { kind: 'fuses', itemKind: 'fuse', required: 3, inserted: 0, targetId: 'panel:1', open: false },
  shot: { kind: 'anomaly', params: {}, progress: 0, done: false, by: null },
};
const FULL: FullState = {
  doors: [{ id: 'door:1', open: false, locked: false, by: null }, { id: 'door:2', open: true, locked: false, by: null }],
  items: [{ id: 'item:1', kind: 'fuse', pos: { x: 1, y: 0, z: 1 }, heldBy: null, used: false }],
  lights: [{ id: 'light:1', mode: 'on' }],
  hide: [{ id: 'hide:1', occupant: null }],
  objective: OBJ,
};

describe('RoundModel', () => {
  it('full state fills every table, changes carry the previous value', () => {
    const m = new RoundModel();
    const ch = m.apply({ e: 'full', state: FULL });
    expect(ch.length).toBe(2 + 1 + 1 + 1 + 1);
    expect(m.doors.get('door:2')?.open).toBe(true);
    const d = m.apply({ e: 'door', door: { id: 'door:1', open: true, locked: false, by: 'p2' } });
    expect(d[0]).toMatchObject({ k: 'door', prev: { open: false } });
    expect(m.apply({ e: 'phase', phase: 'play' })[0]).toMatchObject({ k: 'phase', phase: 'play', prev: 'loading' });
    expect(m.apply({ e: 'ping', from: 'p1', kind: 'here', pos: { x: 0, y: 0, z: 0 } })).toEqual([]);
  });
  it('door sounds: open, close, slam by a monster, locked rattle; nothing for the full state', () => {
    const S = CLIENT.sfx;
    const closed = { id: 'd', open: false, locked: false, by: null };
    expect(doorSound({ door: { ...closed, open: true, by: 'p1' }, prev: closed }, false, S)).toBe(S.doorOpen);
    expect(doorSound({ door: { ...closed, by: 'p3' }, prev: { ...closed, open: true } }, false, S)).toBe(S.doorClose);
    expect(doorSound({ door: { ...closed, by: 'm1' }, prev: { ...closed, open: true } }, false, S)).toBe(S.doorSlam);
    expect(doorSound({ door: { ...closed, locked: true, by: 'p2' }, prev: { ...closed, locked: true } }, false, S)).toBe(S.doorLocked);
    expect(doorSound({ door: { ...closed, open: true }, prev: closed }, true, S)).toBeNull();
    expect(doorSound({ door: { ...closed, open: true }, prev: null }, false, S)).toBeNull();
  });
  it('item sounds: pickup, drop, insert', () => {
    const S = CLIENT.sfx;
    const it0 = { id: 'i', kind: 'fuse' as const, pos: { x: 0, y: 0, z: 0 }, heldBy: null, used: false };
    expect(itemSound({ item: { ...it0, heldBy: 'p1' }, prev: it0 }, false, S)).toBe(S.pickup);
    expect(itemSound({ item: it0, prev: { ...it0, heldBy: 'p1' } }, false, S)).toBe(S.drop);
    expect(itemSound({ item: { ...it0, used: true }, prev: { ...it0, heldBy: 'p1' } }, false, S)).toBe(S.insert);
    expect(itemSound({ item: it0, prev: it0 }, false, S)).toBeNull();
  });
});
