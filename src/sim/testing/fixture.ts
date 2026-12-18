// Hand-made test hotel (13 x 8 cells, CELL = 2.5 m) for Sim tests while/without the real generator.
// Reception (with elevator + desk + bell), a corridor ring around a block of guest rooms, guest rooms with doors,
// an electrical room with the fuse panel, an exit hall with the locked exit door, 4 fuse candidates.
//
//      x: 0 1 2 3 4 5 6 7 8 9 10 11 12
//  z0:    R R R R D D E E K K F  F  .
//  z1:    R R R R D D E E K K F  F  .
//  z2:    R R R R C C C C C C C  C  C
//  z3:    R R R R C A A B B M M  M  C
//  z4:    R R R R C A A B B M M  M  C
//  z5:    . . . . C C C C C C C  C  C
//  z6:    . . . . G G H H I I X  X  X
//  z7:    . . . . G G H H I I X  X  X
import type {
  AnomalyDef, Cell, DoorDef, EdgeKind, HideSpotDef, ItemSpawnDef, LevelLayout, LightDef, PropDef, RoomDef, Side,
} from '../../level/layout';
import type { ExitKind, FloorId, ItemKind, Vec3 } from '../types';
import { KIT, propConfig } from '../../core/config';

const C = KIT.cell;

export const FIXTURE_MAP = [
  'RRRRDDEEKKFF.',
  'RRRRDDEEKKFF.',
  'RRRRCCCCCCCCC',
  'RRRRCAABBMMMC',
  'RRRRCAABBMMMC',
  '....CCCCCCCCC',
  '....GGHHIIXXX',
  '....GGHHIIXXX',
];

const ROOMS: Record<string, { id: string; zone: string; kind: string; number?: string }> = {
  R: { id: 'reception', zone: 'reception', kind: 'reception' },
  C: { id: 'corridor', zone: 'corridor', kind: 'corridor' },
  D: { id: 'room:101', zone: 'guest_room', kind: 'guest_room', number: '101' },
  E: { id: 'room:102', zone: 'guest_room', kind: 'guest_room', number: '102' },
  K: { id: 'electrical', zone: 'electrical', kind: 'electrical' },
  F: { id: 'room:103', zone: 'guest_room', kind: 'guest_room', number: '103' },
  A: { id: 'room:104', zone: 'guest_room', kind: 'guest_room', number: '104' },
  B: { id: 'room:105', zone: 'guest_room', kind: 'guest_room', number: '105' },
  M: { id: 'room:106', zone: 'guest_room', kind: 'guest_room', number: '106' },
  G: { id: 'room:107', zone: 'guest_room', kind: 'guest_room', number: '107' },
  H: { id: 'room:108', zone: 'guest_room', kind: 'guest_room', number: '108' },
  I: { id: 'room:109', zone: 'guest_room', kind: 'guest_room', number: '109' },
  X: { id: 'exit_hall', zone: 'exit', kind: 'exit_hall' },
};

const DX = [0, 1, 0, -1];
const DZ = [-1, 0, 1, 0];

interface DoorSpec { cx: number; cz: number; side: Side; kind: DoorDef['kind']; label?: string; locked?: boolean; open?: boolean }
const DOORS: DoorSpec[] = [
  { cx: 4, cz: 1, side: 2, kind: 'room', label: '101' },
  { cx: 6, cz: 1, side: 2, kind: 'room', label: '102' },
  { cx: 8, cz: 1, side: 2, kind: 'service' },
  { cx: 10, cz: 1, side: 2, kind: 'room', label: '103' },
  { cx: 5, cz: 3, side: 0, kind: 'room', label: '104' },
  { cx: 8, cz: 4, side: 2, kind: 'room', label: '105' },
  { cx: 11, cz: 3, side: 1, kind: 'room', label: '106' },
  { cx: 4, cz: 6, side: 0, kind: 'room', label: '107' },
  { cx: 7, cz: 6, side: 0, kind: 'room', label: '108' },
  { cx: 8, cz: 6, side: 0, kind: 'room', label: '109' },
  { cx: 11, cz: 6, side: 0, kind: 'double', open: true },
  { cx: 12, cz: 7, side: 1, kind: 'exit', locked: true },
];
const ARCHES: Array<[number, number, Side]> = [[3, 2, 1], [3, 4, 1]];
const ELEVATOR: [number, number, Side] = [0, 2, 3];

export function edgeMid(cx: number, cz: number, side: Side): Vec3 {
  const x0 = cx * C, z0 = cz * C;
  return [
    { x: x0 + C / 2, y: 0, z: z0 },
    { x: x0 + C, y: 0, z: z0 + C / 2 },
    { x: x0 + C / 2, y: 0, z: z0 + C },
    { x: x0, y: 0, z: z0 + C / 2 },
  ][side];
}

/** three.js rotation.y applied to a local offset (object convention: local +Z front). */
function rotY(l: number[], yaw: number): Vec3 {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return { x: l[0] * c + l[2] * s, y: l[1], z: -l[0] * s + l[2] * c };
}

export interface FixtureOptions {
  seed?: number; patrol?: Vec3[];
  /** Objective variants: the panel kind and the exit items the layout offers (default: fuses + fuse panel). */
  exit?: ExitKind;
  floor?: FloorId;
  /** Re-zone one room (e.g. room:106 as the 'pool' for zone_video). */
  zone?: { room: string; zone: string };
}

export function makeFixtureLayout(opts: FixtureOptions = {}): LevelLayout {
  const h = FIXTURE_MAP.length, w = FIXTURE_MAP[0].length;
  const at = (cx: number, cz: number) => (cx < 0 || cz < 0 || cx >= w || cz >= h ? '.' : FIXTURE_MAP[cz][cx]);
  const cells: Cell[] = [];
  for (let cz = 0; cz < h; cz++) for (let cx = 0; cx < w; cx++) {
    const ch = at(cx, cz);
    const r = ROOMS[ch];
    const edges = [0, 1, 2, 3].map((s) => {
      if (!r) return 'wall';
      const n = at(cx + DX[s], cz + DZ[s]);
      return n === ch ? 'open' : 'wall';
    }) as [EdgeKind, EdgeKind, EdgeKind, EdgeKind];
    cells.push({ cx, cz, zone: r?.zone ?? 'void', room: r?.id ?? 'void', edges, floorMat: 'carpet', ceilMat: 'ceiling', wallMat: 'wallpaper' });
  }
  const cell = (cx: number, cz: number) => cells[cz * w + cx];
  const setEdge = (cx: number, cz: number, side: Side, kind: EdgeKind) => {
    cell(cx, cz).edges[side] = kind;
    const nx = cx + DX[side], nz = cz + DZ[side];
    if (nx >= 0 && nz >= 0 && nx < w && nz < h && at(nx, nz) !== '.') cell(nx, nz).edges[((side + 2) % 4) as Side] = kind === 'exit' ? 'doorway' : kind;
  };
  for (const [cx, cz, s] of ARCHES) setEdge(cx, cz, s, 'arch');
  setEdge(ELEVATOR[0], ELEVATOR[1], ELEVATOR[2], 'elevator');
  const doors: DoorDef[] = DOORS.map((d, i) => {
    setEdge(d.cx, d.cz, d.side, d.kind === 'exit' ? 'exit' : 'doorway');
    const pos = edgeMid(d.cx, d.cz, d.side);
    return {
      id: `door:${i + 1}`, cx: d.cx, cz: d.cz, side: d.side, kind: d.kind, hinge: 'left', lockedAtStart: !!d.locked, openAtStart: !!d.open,
      label: d.label, pos, yaw: [Math.PI, Math.PI / 2, 0, -Math.PI / 2][d.side],
    };
  });

  const rooms: RoomDef[] = [];
  for (const ch of Object.keys(ROOMS)) {
    const r = ROOMS[ch];
    const rc: Array<[number, number]> = [];
    for (let cz = 0; cz < h; cz++) for (let cx = 0; cx < w; cx++) if (at(cx, cz) === ch) rc.push([cx, cz]);
    rooms.push({ id: r.id, kind: r.kind, zone: r.zone, cells: rc, number: r.number });
  }

  const props: PropDef[] = [];
  const hideSpots: HideSpotDef[] = [];
  const roomOf = (p: Vec3) => {
    const r = ROOMS[at(Math.floor(p.x / C), Math.floor(p.z / C))];
    return r ?? ROOMS.C;
  };
  const place = (kind: string, x: number, z: number, yaw: number, y = 0): PropDef => {
    const r = roomOf({ x, y: 0, z });
    const p: PropDef = { id: `prop:${props.length + 1}`, kind, pos: { x, y, z }, yaw, room: r.id };
    props.push(p);
    const cfg = propConfig(kind);
    if (cfg.hide) {
      const e = rotY(cfg.hide.eye, yaw), x2 = rotY(cfg.hide.exit, yaw);
      hideSpots.push({
        id: `hide:${hideSpots.length + 1}`, kind: cfg.hide.kind as HideSpotDef['kind'], propId: p.id,
        eye: { x: x + e.x, y: y + e.y, z: z + e.z }, yaw: yaw + cfg.hide.yaw, exit: { x: x + x2.x, y: 0, z: z + x2.z }, room: r.id, zone: r.zone,
      });
    }
    return p;
  };
  const T = KIT.wallT;
  // Reception
  place('reception_desk', 5, 4, 0);
  const bell = place('bell', 5, 4.1, 0, 1.12);
  place('sofa', 2, 10.5, Math.PI);
  place('portrait', T, 7, Math.PI / 2);
  place('plant_dead', 9, 1, 0);
  // Guest rooms: bed + wardrobe (+ portrait in some)
  const guest = (x0: number, z0: number, wardrobeOnNorth: boolean, single = false) => {
    place(single ? 'bed_single' : 'bed_double', x0 + 3.2, z0 + 2.4, 0);
    if (wardrobeOnNorth) place('wardrobe', x0 + 1.1, z0 + T, 0);
    else place('wardrobe', x0 + 1.1, z0 + 2 * C - T, Math.PI);
  };
  guest(10, 0, true);          // D 101
  guest(15, 0, true, true);    // E 102
  guest(25, 0, true);          // F 103
  guest(12.5, 7.5, false);     // A 104 (door on its north side, wardrobe on the south wall)
  guest(17.5, 7.5, true);      // B 105
  guest(10, 15, false);        // G 107
  guest(15, 15, false, true);  // H 108
  guest(20, 15, false);        // I 109
  place('bed_double', 25.5, 10, 0); // M 106
  place('wardrobe', 23.6, 7.5 + T, 0);
  place('portrait', 30 - T, 10, -Math.PI / 2);
  place('portrait', 15 - T, 2.5, -Math.PI / 2);
  // Electrical room: fuse panel + locker
  const panelProp = place('fuse_panel', 22.5, T, 0, 0);
  place('locker', 25 - T, 3.0, -Math.PI / 2);
  // Corridor linen cart, pushed against the corridor's north wall
  place('linen_cart', 16.25, 12.95, 0);

  let n = 0;
  const item = (kind: ItemKind, x: number, z: number, noteId?: string): ItemSpawnDef => ({
    id: `item:${++n}`, kind, pos: { x, y: 0, z }, room: roomOf({ x, y: 0, z }).id, noteId,
  });
  const items: ItemSpawnDef[] = [
    item('fuse', 13.8, 3.9), item('fuse', 28.5, 3.6), item('fuse', 18.0, 18.6), item('fuse', 27.5, 11.6),
    item('battery', 8, 11), item('battery', 11.2, 18.2), item('note', 17, 3.2, 'note_01'),
  ];

  let ln = 0;
  const light = (kind: LightDef['kind'], x: number, y: number, z: number, working: boolean, range: number, flicker = false): LightDef => {
    const r = roomOf({ x, y, z });
    return { id: `light:${++ln}`, kind, pos: { x, y, z }, room: r.id, working, flicker, color: 0xffe0b0, intensity: 6, range };
  };
  const lights: LightDef[] = [
    light('chandelier', 5, 2.2, 7, true, 8),
    light('fluo', 11.25, 2.7, 6.25, true, 7),
    light('fluo', 21.25, 2.7, 6.25, true, 7, true),
    light('fluo', 31.25, 2.7, 10, false, 7),
    light('fluo', 16.25, 2.7, 13.75, true, 7),
    light('fluo', 26.25, 2.7, 13.75, false, 7),
    light('bulb', 12.5, 2.5, 2.5, true, 5),
    light('bulb', 15, 2.5, 10, false, 5),
    light('bulb', 26.25, 2.5, 10, true, 5),
    light('emergency', 22.5, 2.5, 2.5, true, 4),
    light('exit_sign', 32.2, 2.35, 18.75, true, 3),
  ];

  const anomalies: AnomalyDef[] = [
    { id: 'anom:1', kind: 'handprints', pos: { x: 19.5, y: 1.0, z: 12.3 }, yaw: 0, room: 'room:105', camcorderOnly: true },
    { id: 'anom:2', kind: 'standing_figure', pos: { x: 21.5, y: 0, z: 18.5 }, yaw: 0, room: 'room:109', camcorderOnly: true },
  ];

  const exitDoor = doors[doors.length - 1];
  const patrol: Vec3[] = opts.patrol ?? [
    { x: 11.25, y: 0, z: 6.25 }, { x: 16.25, y: 0, z: 6.25 }, { x: 21.25, y: 0, z: 6.25 }, { x: 31.25, y: 0, z: 6.25 },
    { x: 31.25, y: 0, z: 13.75 }, { x: 21.25, y: 0, z: 13.75 }, { x: 11.25, y: 0, z: 13.75 }, { x: 6.5, y: 0, z: 8.5 },
    { x: 12.5, y: 0, z: 3.0 }, { x: 27.5, y: 0, z: 9.0 }, { x: 17.5, y: 0, z: 17.0 },
  ];
  let panelKind: LevelLayout['panel']['kind'] = 'fuse_panel';
  let panelPos: Vec3 = { x: panelProp.pos.x, y: 0, z: 0.75 };
  if (opts.exit === 'keycards') {
    // 3 keycards where the fuses were; the card reader on the wall beside the exit door
    for (const it of items) if (it.kind === 'fuse') it.kind = 'keycard';
    items.splice(items.findIndex((i) => i.kind === 'keycard' && i.id === 'item:4'), 1);
    panelKind = 'card_reader';
    panelPos = { x: 32.3, y: 0, z: 17.2 };
  } else if (opts.exit === 'key_generator') {
    items[0].kind = 'manager_key'; items[1].kind = 'fuel_can'; items[2].kind = 'fuel_can';
    panelKind = 'generator';
  } else if (opts.exit === 'checkout') {
    const r = rooms.find((q) => q.id === 'room:105')!;
    r.number = '214';
    const d = doors.find((q) => q.label === '105');
    if (d) d.label = '214';
    items.push({ id: `item:${++n}`, kind: 'room_key', pos: { x: 18.6, y: 0, z: 11.6 }, room: 'room:105' });
  }
  if (opts.zone) {
    const z = opts.zone;
    for (const c of cells) if (c.room === z.room) c.zone = z.zone;
    for (const r of rooms) if (r.id === z.room) r.zone = z.zone;
  }
  return {
    version: 1, seed: opts.seed ?? 1, floor: opts.floor ?? 'lobby', w, h, cells, rooms, doors, props, hideSpots, items, lights, anomalies, signs: [],
    spawn: { players: [{ x: 2, y: 0, z: 2 }, { x: 3.2, y: 0, z: 2 }, { x: 2, y: 0, z: 3.2 }, { x: 3.2, y: 0, z: 3.2 }], yaw: -Math.PI / 2, monster: { x: 30, y: 0, z: 6.25 } },
    panel: { id: 'panel:1', pos: panelPos, yaw: Math.PI, kind: panelKind },
    exit: { id: 'exit:1', doorId: exitDoor.id, pos: { x: 31.6, y: 0, z: 18.75 }, yaw: -Math.PI / 2, outside: { x: 33.6, y: 0, z: 18.75 } },
    shotTargets: [
      { kind: 'elevator', id: 'elevator:1', pos: { x: KIT.wallT + 0.05, y: 1.2, z: 6.25 }, room: 'reception' },
      { kind: 'bell', id: bell.id, pos: { x: 5, y: 1.15, z: 4.1 }, room: 'reception' },
    ],
    patrol,
  };
}
