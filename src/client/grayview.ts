// LevelView contract (docs/API.md) as the client uses it, plus a graybox implementation built from the same
// level/catalog.ts geometry the collision uses. It is used ONLY when src/level/view.ts is not in the build (the level
// workstream's real view always wins): it keeps the client loop runnable and testable while view.ts is missing,
// and it is honest about what it is (flat colours, boxes, a console notice).
import * as THREE from 'three';
import type { LevelLayout } from '../level/layout';
import type { DoorStateMsg, EntityId, ItemStateMsg, LightMode, LightStateMsg, Vec3 } from '../sim/types';
import type { QualityPreset } from '../core/config';
import { KIT } from '../core/config';
import { architectureBoxes, cellAt as catalogCell, doorSlab, hideSpotWorld, interactWorld, propBoxes, type SolidBox } from '../level/catalog';

export interface FixtureInfo { id: EntityId; pos: Vec3; color: number; intensity: number; range: number; mode: LightMode; kind: string }
export interface Interactable { id: EntityId; kind: 'door' | 'item' | 'hide' | 'panel' | 'exit' | 'note' | 'elevator' | 'bell' | 'drawer'; pos: Vec3; radius: number; object: THREE.Object3D }
export interface LevelView {
  root: THREE.Group;
  update(dt: number, time: number, camera: THREE.Camera): void;
  setDoor(msg: DoorStateMsg): void;
  setLight(msg: LightStateMsg): void;
  setItem(msg: ItemStateMsg): void;
  setHideOccupied(id: EntityId, occupied: boolean): void;
  fixtures(): FixtureInfo[];
  interactables(): Interactable[];
  playScare(kind: string, id?: EntityId, params?: Record<string, number | string>): void;
  dispose(): void;
  /** real view only: compile every level program at load (all layers, shadow variants) */
  compile?(renderer: THREE.WebGLRenderer, camera: THREE.Camera, scene?: THREE.Object3D): void;
  /** real view only: the level's fixed ambient fill (LightPool.setAmbient adds it once per round) */
  ambient?(): { color: number; intensity: number };
  /** real view only (wave 4): where an entity stands (doors swing away from whoever opens them) */
  setLocator?(fn: ((id: string) => Vec3 | null) | null): void;
  /** real view only (wave 4): open door leaves become solids of the client's collision (the camera never enters one) */
  bindCollision?(c: { setDoorLeaves(id: EntityId, boxes: SolidBox[] | null): void } | null): void;
  /** real view only (wave 4): the exit objective is done: the panel lights, the fixtures on the way out come on */
  powerOn?(onFixture?: (id: EntityId, mode: LightMode) => void): void;
  /** real view only (wave 4, DECISIONS 23): the outside behind the emergency exit, or null */
  outside?(): { door: Vec3; porch: Vec3; out: Vec3; edge: Vec3; terraceY: number; lookBack: Vec3 } | null;
}
export type BuildLevelView = (layout: LevelLayout, ctx: { renderer: THREE.WebGLRenderer; quality: QualityPreset; onProgress?(f: number): void }) => Promise<LevelView>;

const COLORS = { floor: 0x3b3029, ceiling: 0x2b2826, wall: 0x6e665b, pillar: 0x5c554c, prop: 0x4a3828, door: 0x352418, item: 0xd8c27a, note: 0xe8e0c8, fixture: 0xfff0d0 };

function boxesMesh(boxes: SolidBox[], color: number, name: string): THREE.InstancedMesh {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.9, metalness: 0 });
  const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, boxes.length));
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
  boxes.forEach((b, i) => {
    q.setFromEuler(e.set(0, b.yaw, 0));
    m.compose(new THREE.Vector3(b.cx, b.cy, b.cz), q, new THREE.Vector3(b.hx * 2, b.hy * 2, b.hz * 2));
    mesh.setMatrixAt(i, m);
  });
  mesh.count = boxes.length;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = name;
  return mesh;
}

export const buildGrayLevelView: BuildLevelView = async (layout, ctx) => {
  console.info('[client] src/level/view.ts is not in this build: using the client graybox view');
  const root = new THREE.Group();
  root.name = 'grayLevel';
  const C = KIT.cell;
  // floor + ceiling tiles of walkable cells
  const walk = layout.cells.filter((c) => c.zone !== 'void');
  const tile = (y: number, color: number, name: string, flip: boolean) => {
    const geo = new THREE.PlaneGeometry(C, C);
    geo.rotateX(flip ? Math.PI / 2 : -Math.PI / 2);
    const mesh = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.95 }), Math.max(1, walk.length));
    const m = new THREE.Matrix4();
    walk.forEach((c, i) => { m.makeTranslation((c.cx + 0.5) * C, y, (c.cz + 0.5) * C); mesh.setMatrixAt(i, m); });
    mesh.count = walk.length;
    mesh.receiveShadow = true;
    mesh.name = name;
    root.add(mesh);
  };
  tile(0, COLORS.floor, 'floor', false);
  tile(KIT.wallH, COLORS.ceiling, 'ceiling', true);
  ctx.onProgress?.(0.3);
  const arch = architectureBoxes(layout);
  root.add(boxesMesh(arch.filter((b) => b.tag === 'wall'), COLORS.wall, 'walls'));
  root.add(boxesMesh(arch.filter((b) => b.tag === 'pillar'), COLORS.pillar, 'pillars'));
  root.add(boxesMesh(layout.props.flatMap((p) => propBoxes(p)).filter((b) => b.hy > 0.005), COLORS.prop, 'props'));
  ctx.onProgress?.(0.6);
  // doors: one mesh each (hidden while open)
  const doorMat = new THREE.MeshStandardMaterial({ color: COLORS.door, roughness: 0.8 });
  const doors = new Map<EntityId, THREE.Mesh>();
  for (const d of layout.doors) {
    const cell = catalogCell(layout, d.cx, d.cz);
    const slab = cell ? doorSlab(d, cell.edges[d.side]) : null;
    if (!slab) continue;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(slab.hx * 2, slab.hy * 2, slab.hz * 2), doorMat);
    mesh.position.set(slab.cx, slab.cy, slab.cz);
    mesh.visible = !d.openAtStart;
    mesh.castShadow = true;
    mesh.name = d.id;
    root.add(mesh);
    doors.set(d.id, mesh);
  }
  // items
  const items = new Map<EntityId, THREE.Mesh>();
  const itemGeo = new THREE.BoxGeometry(0.08, 0.14, 0.08);
  const noteGeo = new THREE.BoxGeometry(0.15, 0.01, 0.21);
  for (const it of layout.items) {
    const mesh = new THREE.Mesh(it.kind === 'note' ? noteGeo : itemGeo, new THREE.MeshStandardMaterial({ color: it.kind === 'note' ? COLORS.note : COLORS.item, emissive: 0x221a08, roughness: 0.5 }));
    mesh.position.set(it.pos.x, it.pos.y + 0.07, it.pos.z);
    mesh.name = it.id;
    root.add(mesh);
    items.set(it.id, mesh);
  }
  // fixtures: emissive markers + the list the LightPool needs
  const fx: FixtureInfo[] = layout.lights.map((l) => ({
    id: l.id, pos: { ...l.pos }, color: l.color, intensity: l.intensity, range: l.range, kind: l.kind,
    mode: !l.working ? 'off' : l.flicker ? 'flicker' : 'on',
  }));
  const fxMeshes = new Map<EntityId, THREE.Mesh>();
  for (const f of fx) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x222222, emissive: f.color, emissiveIntensity: f.mode === 'off' ? 0 : 2 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.05, 0.3), mat);
    mesh.position.set(f.pos.x, f.pos.y + 0.03, f.pos.z);
    root.add(mesh);
    fxMeshes.set(f.id, mesh);
  }
  // interactables
  const anchor = (id: string, p: Vec3): THREE.Object3D => { const o = new THREE.Object3D(); o.name = `ia:${id}`; o.position.set(p.x, p.y, p.z); root.add(o); return o; };
  const ia: Interactable[] = [];
  for (const d of layout.doors) {
    const p = { x: d.pos.x, y: 1.0, z: d.pos.z };
    ia.push({ id: d.id, kind: d.id === layout.exit.doorId ? 'exit' : d.kind === 'elevator' ? 'elevator' : 'door', pos: p, radius: 0.6, object: anchor(d.id, p) });
  }
  for (const it of layout.items) {
    const m = items.get(it.id)!;
    ia.push({ id: it.id, kind: it.kind === 'note' ? 'note' : 'item', pos: { x: m.position.x, y: m.position.y, z: m.position.z }, radius: 0.3, object: m });
  }
  for (const h of layout.hideSpots) {
    const prop = layout.props.find((p) => p.id === h.propId);
    const p = (prop && interactWorld(prop)) ?? (prop && hideSpotWorld(prop)?.eye) ?? h.eye;
    ia.push({ id: h.id, kind: 'hide', pos: p, radius: 0.6, object: anchor(h.id, p) });
  }
  ia.push({ id: layout.panel.id, kind: 'panel', pos: { ...layout.panel.pos, y: Math.max(1.0, layout.panel.pos.y) }, radius: 0.5, object: anchor(layout.panel.id, layout.panel.pos) });
  if (!ia.some((i) => i.id === layout.exit.id)) ia.push({ id: layout.exit.id, kind: 'exit', pos: { ...layout.exit.pos, y: 1.0 }, radius: 0.8, object: anchor(layout.exit.id, layout.exit.pos) });
  for (const p of layout.props) {
    if (p.kind === 'bell') { const q = { ...p.pos, y: p.pos.y + 0.05 }; ia.push({ id: p.id, kind: 'bell', pos: q, radius: 0.25, object: anchor(p.id, q) }); }
  }
  ctx.onProgress?.(1);
  void ctx.renderer;
  void ctx.quality;

  return {
    root,
    update: () => { /* nothing animates in the graybox */ },
    setDoor: (msg) => { const m = doors.get(msg.id); if (m) m.visible = !msg.open; },
    setLight: (msg) => {
      const f = fx.find((x) => x.id === msg.id);
      if (f) f.mode = msg.mode;
      const m = fxMeshes.get(msg.id);
      if (m) (m.material as THREE.MeshStandardMaterial).emissiveIntensity = msg.mode === 'off' ? 0 : 2;
    },
    setItem: (msg) => {
      const m = items.get(msg.id);
      if (!m) return;
      m.visible = !msg.heldBy && !msg.used;
      m.position.set(msg.pos.x, msg.pos.y + 0.07, msg.pos.z);
    },
    setHideOccupied: () => { /* no doors on graybox furniture */ },
    fixtures: () => fx,
    interactables: () => ia,
    playScare: () => { /* scares are presentation of the real view */ },
    dispose: () => {
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) { m.geometry.dispose(); (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose()); }
      });
      root.removeFromParent();
    },
  };
};
