// GLB kit/props/items/held vs src/config/kit.json + props.json, read with @gltf-transform/core (not Blender's report).
// Per root node (KIT_/PROP_/ITEM_/HELD_): present; bbox incl. children in the node's own frame within TOL of the
// config (origin convention: every face of the box; and, for props/items/held, the size as an extent per axis); floor-standing pieces have no vertex below -FLOOR_TOL; kit + big props carry
// TEXCOORD_1; every material has an occlusionTexture on texCoord 1; material names are known ids (and a prop uses
// only its own props.json "mats"); config anchors (lightAnchor, lensAnchor) exist where the config puts them;
// triangle budgets (half-wall pieces: 600, the window 700, children included); root transforms are identity; the four GLBs together stay under the size budget.
// Also: wall props standing on the floor (no mount) have no vertex under the floor either; every KIT_wall* slab
// (its M_wall faces) is exactly [-cell/2, cell/2] x [0, wallH] x [0, wallT] and its trims stand proud by at most
// TRIM_PROUD_MAX; the KIT_pillar body is 2..5 mm wider per side than wallT (a body flush with the walls' room face
// z-fights at every T-junction, wall end and convex corner); decal materials (0..1 image fit) are upright and not
// mirrored when seen from their front (u grows to the right, glTF v grows downward).
//
// Origin conventions checked here (written by blender/props.py, documented there):
//   floor / surface props and items: origin at the floor contact centre, bottom at y = 0, front +Z.
//   wall props: origin at the centre of the BACK face, at the BOTTOM: x centred, y in [0, h], z in [0, d].
//   ceiling props: origin at the TOP centre (on the ceiling), hanging down: y in [-h, 0].
//   handheld: centred on all axes, front +Z.
//   kit: as kit.json "pieces"; door leaves (incl. wave 2 KIT_door_fire_leaf): hinge axis at the origin on the leaf's -X
//        edge, leaf x in [0, w], bottom 1 cm above the floor (y in [gapH/2, gapH/2 + h]); z is the leaf thickness plus
//        handles (not checked). Doorway-type pieces (doorway, double, exit, stairs) carry ANCHOR_hinge_L*/R* at
//        -/+(opening/2 - gapW/2) on the edge line; exit and stairs carry ANCHOR_sign* at (0, exit_sign.mount, wallT + d),
//        d = 0.01 on the exit (its sign plate) and 0.003 on the stairs (its transom panel). Sign zones: no geometry of a
//        doorway-type piece stands in front of the level's plaques (floors.json door_out / door_above_out rules, see SIGN_*).
//   pool (wave 2, the only kit allowed below y = 0): KIT_pool_basin is x, z in [-cell/2, cell/2], y in
//        [-poolDepth, poolWaterY] with a flat M_pool_water plane at poolWaterY and a flat M_pool_tile floor at
//        -poolDepth; KIT_pool_side (half-wall frame) is x in [-cell/2, cell/2], y in [-poolDepth, 0], z in [0, coping]
//        with its M_marble_top coping topping out at exactly y = 0 (the walkable floor) and nothing above it.
//
// AO atlases (wave 2): every texture is a KTX2 (KHR_texture_basisu, required) Basis UASTC image, power-of-two sides
// with a full mip chain. tools/blender.mjs encodes them; three's KTX2Loader transcodes to BC7 on this iGPU. A
// non-power-of-two BC7 chain has 6- and 3-texel levels that WebGL rejects (a black, incomplete AO texture).
import { NodeIO, Document } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'glb-props (GLB nodes vs kit.json/props.json: bbox 2 cm, floor, UV1, AO, mats, anchors, tris, wall slab, pillar z-fight, decal UV, pool heights, KTX2 AO)';

const MODELS = 'public/assets/models';
const GLBS = ['kit', 'props', 'items', 'held'];
const TOL = 0.02; // m, bbox tolerance (SPEC ACCEPTANCE: prop sizes within 2 cm)
const FLOOR_TOL = 0.005; // m, lowest allowed vertex under the floor (GAME.md 6)
const ANCHOR_TOL = 0.01; // m
const TRI_BUDGET = 3000; // per prop/item/held node
const TRI_BUDGET_BIG = 6000; // per kit piece and big prop
// Wave 2: half-wall pieces are placed on every solid cell edge (a level holds ~60 windows and ~300 plain walls), so
// they carry their own budget, children included (the elevator leaves). Part of the level's 600k triangle budget.
const TRI_BUDGET_WALL = 600;
const TRI_BUDGET_WALL_PIECE = { KIT_wall_window: 700 };
const BIG_VOLUME = 0.5; // m^3 of the props.json size box: "big" prop
const EYE_CLEARANCE = 0.06; // m, free space around props.json hide.eye (camera near plane + head)
const SIZE_BUDGET_BYTES = 25 * 1024 * 1024;
const SLAB_TOL = 0.002; // m, KIT_wall* M_wall faces vs [-cell/2, cell/2] x [0, wallH] x [0, wallT]
const TRIM_PROUD_MAX = 0.0185; // m, trims beyond the wall face (kit.py: <= 1.8 cm; wall props are placed past them)
const PILLAR_PROUD = [0.002, 0.005]; // m, KIT_pillar body half-extent minus wallT (never coplanar with a wall face)
// Decal materials: the face the image is seen on, and the image "up" seen from there (three-space, node frame).
const DECALS = {
  M_paper_poster: { front: [0, 0, 1], up: [0, 1, 0] },
  M_portrait_canvas: { front: [0, 0, 1], up: [0, 1, 0] },
  M_crt_screen: { front: [0, 0, 1], up: [0, 1, 0] },
  M_exit_sign_emissive: { front: [0, 0, 1], up: [0, 1, 0] },
  M_paper_note: { front: [0, 1, 0], up: [0, 0, -1] }, // lying flat, read from its +Z side
};
const DECAL_CORR = 0.95; // |corr| of u with "right" and of v with "up" over the front faces
const DECAL_SPAN = 0.9; // the image fit covers at least this much of 0..1 in u and v on the front
// Door leaf geometry not in kit.json yet (contract request): prefer kit.json keys when they appear.
const LEAF = (kit) => ({ gapW: kit.doorLeafGapW ?? 0.04, gapH: kit.doorLeafGapH ?? 0.02, t: kit.doorLeafT ?? 0.045 });
// Pool coping width: kit.json says "0.3 m" in the KIT_pool_side text only (contract request: a poolCoping number).
const POOL_COPING = (kit) => kit.poolCoping ?? 0.3;
const POOL_TOL = 0.002; // m, water plane / basin floor / coping top heights
// Doorway pieces and their opening width (hinge anchors at -/+(opening/2 - gapW/2) on the edge line).
const HINGED = (kit) => ({ KIT_wall_doorway: kit.doorW, KIT_wall_exit: kit.doorW, KIT_wall_double: kit.doubleDoorW, KIT_wall_stairs: kit.doorW });
// pieces carrying ANCHOR_sign* = the exit_sign's final pose, and its z beyond the wall face: the exit's sign plate
// face (1 cm), the stairs' transom panel face (kit.py TRANSOM_P, 3 mm)
const SIGNED = new Map([['KIT_wall_exit', 0.01], ['KIT_wall_stairs', 0.003]]);
// Where the level hangs its plaques (level/generator.ts placeSign): SIGN_PROUD in front of the wall face, door_out signs
// beside the opening from opening/2 + SIGN_GAP, door_above_out signs centred over the door. Nothing of a doorway-type
// piece may stand in front of them (wave-2 review: a blank plate on KIT_wall_stairs hid the stair signs above the door
// and its 11 cm fire frame covered the inner centimetre of the plaques beside it). door_above_out zones apply to the
// pieces a floors.json zone maps its doorway to (KIT_wall_stairs: a transom panel under them); the wave-1 doorway,
// double and exit pieces run the picture rail (12 mm proud, y 2.3875..2.4125) across that band by contract (kit.py
// header: whatever sits on a trim band stands >= 1.9 cm proud), which is the level's to honour.
const SIGN_PROUD = 0.006;
const SIGN_GAP = 0.1;
const SIGN_STEP = 0.01; // m, sample spacing over a sign rectangle
const SIGN_EPS = 0.0002; // m, geometry this far in front of the sign plane counts as covering it

// ------------------------------------------------------------------------------------------- math

function mat4Mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function xform(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

// ------------------------------------------------------------------------------------------- inspection

/** Inspect a gltf-transform Document: every scene root and named node with bbox (own frame, incl. children),
 * tris, UV1 coverage, materials, children names and positions in the root frame. */
export function inspectDoc(doc) {
  const root = doc.getRoot();
  const nodes = new Map();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const roots = scene ? scene.listChildren() : root.listNodes().filter((n) => !n.getParentNode?.());
  for (const r of roots) {
    const info = {
      name: r.getName(), matrix: r.getMatrix(), min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity],
      tris: 0, prims: 0, primsUV1: 0, mats: new Set(), children: new Map(), verts: 0, triPos: [],
      matBox: new Map(), decals: new Map(),
    };
    const walk = (n, m) => {
      const mesh = n.getMesh();
      if (mesh) {
        for (const prim of mesh.listPrimitives()) {
          info.prims++;
          if (prim.getAttribute('TEXCOORD_1')) info.primsUV1++;
          const mat = prim.getMaterial();
          const mname = mat ? mat.getName() : '';
          if (mat) info.mats.add(mname);
          const pos = prim.getAttribute('POSITION');
          const el = [0, 0, 0];
          const mb = info.matBox.get(mname) ?? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
          info.matBox.set(mname, mb);
          for (let i = 0; i < pos.getCount(); i++) {
            pos.getElement(i, el);
            const w = xform(m, el);
            for (let k = 0; k < 3; k++) { if (w[k] < info.min[k]) info.min[k] = w[k]; if (w[k] > info.max[k]) info.max[k] = w[k]; }
            for (let k = 0; k < 3; k++) { if (w[k] < mb.min[k]) mb.min[k] = w[k]; if (w[k] > mb.max[k]) mb.max[k] = w[k]; }
          }
          const uv0 = prim.getAttribute('TEXCOORD_0');
          if (DECALS[mname] && uv0) {
            const list = info.decals.get(mname) ?? [];
            info.decals.set(mname, list);
            const idx0 = prim.getIndices();
            const n0 = idx0 ? idx0.getCount() : pos.getCount();
            const uvEl = [0, 0];
            for (let i = 0; i + 2 < n0; i += 3) {
              const t = { p: [], uv: [] };
              for (let j = 0; j < 3; j++) {
                const vi = idx0 ? idx0.getScalar(i + j) : i + j;
                pos.getElement(vi, el);
                t.p.push(xform(m, el));
                uv0.getElement(vi, uvEl);
                t.uv.push([uvEl[0], uvEl[1]]);
              }
              list.push(t);
            }
          }
          info.verts += pos.getCount();
          const idx = prim.getIndices();
          info.tris += Math.floor((idx ? idx.getCount() : pos.getCount()) / 3);
          const nIdx = idx ? idx.getCount() : pos.getCount();
          for (let i = 0; i < nIdx; i++) {
            pos.getElement(idx ? idx.getScalar(i) : i, el);
            info.triPos.push(...xform(m, el));
          }
        }
      }
      for (const c of n.listChildren()) {
        const cm = mat4Mul(m, c.getMatrix());
        info.children.set(c.getName(), { pos: xform(cm, [0, 0, 0]), matrix: cm });
        walk(c, cm);
      }
    };
    walk(r, IDENT);
    nodes.set(info.name, info);
  }
  const materials = root.listMaterials().map((m) => {
    const occ = m.getOcclusionTexture();
    const occInfo = m.getOcclusionTextureInfo();
    return { name: m.getName(), occlusion: !!occ, occTexCoord: occInfo ? occInfo.getTexCoord() : null };
  });
  const extensions = root.listExtensionsUsed().map((e) => e.extensionName);
  const textures = root.listTextures().map((t) => {
    const img = t.getImage();
    return { name: t.getName(), mime: t.getMimeType(), bytes: img ? img.byteLength : 0, ktx2: t.getMimeType() === 'image/ktx2' && img ? ktx2Info(img) : null };
  });
  const required = root.listExtensionsRequired().map((e) => e.extensionName);
  return { nodes, materials, extensions, textures, required };
}

/** KTX2 header: size, mip levels, vkFormat (0 = Basis), supercompression (1 = BasisLZ/ETC1S, 2 = zstd), and the bytes
 * the chain takes once transcoded to BC7 (16 bytes per 4x4 block, every level). */
export function ktx2Info(buf) {
  const b = Buffer.from(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.byteLength);
  const id = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 48 || id.some((v, i) => b[i] !== v)) return { valid: false };
  const w = b.readUInt32LE(20), h = b.readUInt32LE(24), levels = b.readUInt32LE(40);
  let bc7Bytes = 0;
  for (let l = 0; l < levels; l++) bc7Bytes += Math.ceil(Math.max(1, w >> l) / 4) * Math.ceil(Math.max(1, h >> l) / 4) * 16;
  return { valid: true, vkFormat: b.readUInt32LE(12), width: w, height: h, levels, supercompression: b.readUInt32LE(44), bc7Bytes };
}

const isPow2 = (n) => n > 0 && (n & (n - 1)) === 0;

/** GLBs whose AO atlas is KTX2: the ones loaded through src/core/assets.ts loadGLB (GLTFLoader + KTX2Loader). held.glb
 * keeps a JPEG AO: src/client/avatar/assets.ts loads it with a bare GLTFLoader and avatar/floor.test.ts reads it with
 * a NodeIO without KHR_texture_basisu, so a REQUIRED basisu extension would fail both (fallback boxes in the hands). */
export const KTX2_GLBS = ['kit', 'props', 'items'];

/** AO image format checks for one inspected GLB (see the header): returns violation strings. */
export function checkAOTextures(g, doc) {
  const out = [];
  if (!doc.textures.length) out.push(`${g}.glb: no AO texture`);
  if (!KTX2_GLBS.includes(g)) {
    for (const t of doc.textures) if (t.mime === 'image/ktx2') out.push(`${g}.glb AO texture ${t.name || '(unnamed)'}: KTX2, but ${g}.glb is read by loaders without KTX2 support: keep it JPEG/PNG`);
    if (doc.required.includes('KHR_texture_basisu')) out.push(`${g}.glb: KHR_texture_basisu required, its loaders cannot decode it`);
    return out;
  }
  for (const t of doc.textures) {
    const tag = `${g}.glb AO texture ${t.name || '(unnamed)'}`;
    if (t.mime !== 'image/ktx2' || !t.ktx2?.valid) { out.push(`${tag}: ${t.mime}, want KTX2 (KHR_texture_basisu; tools/blender.mjs encodes it)`); continue; }
    const k = t.ktx2;
    if (k.vkFormat !== 0) out.push(`${tag}: vkFormat ${k.vkFormat}, want 0 (Basis Universal)`);
    if (!isPow2(k.width) || !isPow2(k.height)) out.push(`${tag}: ${k.width}x${k.height}, want power-of-two sides (BC7 mip levels must stay multiples of 4)`);
    const full = Math.floor(Math.log2(Math.max(k.width, k.height))) + 1;
    if (k.levels !== full) out.push(`${tag}: ${k.levels} mip levels, want the full chain of ${full}`);
  }
  if (doc.textures.some((t) => t.mime === 'image/ktx2') && !doc.required.includes('KHR_texture_basisu')) out.push(`${g}.glb: KHR_texture_basisu not in extensionsRequired`);
  return out;
}

/** The JSON chunk of a GLB, as written (no extension filtering). */
export function glbJson(path) {
  const b = readFileSync(path);
  const len = b.readUInt32LE(12);
  return JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
}

export async function inspectGlb(path) {
  const io = new NodeIO().registerExtensions([KHRTextureBasisu]);
  const doc = await io.read(path);
  const out = inspectDoc(doc);
  out.bytes = statSync(path).size;
  out.extensionsUsed = glbJson(path).extensionsUsed ?? []; // raw file: gltf-transform drops extensions it does not know
  return out;
}

// ------------------------------------------------------------------------------------------- expectations

function loadJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }

/** Distance from point p to triangle (a, b, c) (Ericson, Real-Time Collision Detection 5.1.5). */
export function pointTriDist(p, a, b, c) {
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  let q;
  if (d1 <= 0 && d2 <= 0) q = a;
  else {
    const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
    const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) q = b;
    else if (d6 >= 0 && d5 <= d6) q = c;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); q = [a[0] + ab[0] * v, a[1] + ab[1] * v, a[2] + ab[2] * v]; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); q = [a[0] + ac[0] * w, a[1] + ac[1] * w, a[2] + ac[2] * w]; }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      q = [b[0] + (c[0] - b[0]) * w, b[1] + (c[1] - b[1]) * w, b[2] + (c[2] - b[2]) * w];
    } else {
      const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
      q = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
    }
  }
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/** Orientation of a decal seen from its front: area-weighted correlations of u with "right" and of v (glTF, grows
 * downward in the image) with "up" over the triangles that face the front, and the u / v spans there. */
export function decalStats(tris, front, up) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const right = cross(up, front);
  const rows = [];
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const t of tris) {
    const n = cross(sub(t.p[1], t.p[0]), sub(t.p[2], t.p[0]));
    const a2 = Math.hypot(...n);
    if (a2 < 1e-12 || dot(n, front) / a2 < 0.5) continue;
    const c = [0, 1, 2].map((k) => (t.p[0][k] + t.p[1][k] + t.p[2][k]) / 3);
    const u = (t.uv[0][0] + t.uv[1][0] + t.uv[2][0]) / 3, v = (t.uv[0][1] + t.uv[1][1] + t.uv[2][1]) / 3;
    rows.push([a2, dot(c, right), dot(c, up), u, v]);
    for (const q of t.uv) { uMin = Math.min(uMin, q[0]); uMax = Math.max(uMax, q[0]); vMin = Math.min(vMin, q[1]); vMax = Math.max(vMax, q[1]); }
  }
  const corr = (i, j) => {
    const W = rows.reduce((a, r) => a + r[0], 0);
    const mi = rows.reduce((a, r) => a + r[0] * r[i], 0) / W, mj = rows.reduce((a, r) => a + r[0] * r[j], 0) / W;
    let cij = 0, cii = 0, cjj = 0;
    for (const r of rows) { cij += r[0] * (r[i] - mi) * (r[j] - mj); cii += r[0] * (r[i] - mi) ** 2; cjj += r[0] * (r[j] - mj) ** 2; }
    return cii > 0 && cjj > 0 ? cij / Math.sqrt(cii * cjj) : 0;
  };
  if (!rows.length) return { front: 0, corrU: 0, corrV: 0, spanU: 0, spanV: 0 };
  return { front: rows.length, corrU: corr(1, 3), corrV: corr(2, 4), spanU: uMax - uMin, spanV: vMax - vMin };
}

function minDist(triPos, p) {
  let best = Infinity;
  for (let i = 0; i < triPos.length; i += 9) {
    const d = pointTriDist(p, triPos.slice(i, i + 3), triPos.slice(i + 3, i + 6), triPos.slice(i + 6, i + 9));
    if (d < best) best = d;
  }
  return best;
}

/** Sign rectangles (piece frame: x along the wall, y up) per doorway-type piece, from floors.json template signs:
 * Map piece -> [{ x0, x1, y0, y1, key, at }]. door_out rules go on every doorway-type piece (any can be a room's main
 * door) where the generator can fit them; door_above_out rules on the piece the template's zone maps its doorway to. */
export function signZones(kit, floors) {
  const out = new Map();
  if (!floors?.floors) return out;
  const T = kit.wallT;
  const add = (piece, z) => {
    const l = out.get(piece) ?? [];
    if (!l.some((q) => q.x0 === z.x0 && q.x1 === z.x1 && q.y0 === z.y0 && q.y1 === z.y1)) l.push(z);
    out.set(piece, l);
  };
  const zonePiece = {};
  for (const f of Object.values(floors.floors)) for (const [zid, z] of Object.entries(f.zones ?? {})) if (z?.pieces?.doorway) zonePiece[zid] = z.pieces.doorway;
  const opening = HINGED(kit);
  for (const f of Object.values(floors.floors)) {
    for (const tpl of Object.values(f.templates ?? {})) {
      for (const s of tpl?.signs ?? []) {
        const [w, h] = s.size;
        const y = s.y ?? floors.signDefaults?.y ?? 1.5;
        const r = (x0, x1) => ({ x0, x1, y0: y - h / 2, y1: y + h / 2, key: s.key, at: s.at });
        if (s.at === 'door_out') {
          for (const [piece, ow] of Object.entries(opening)) {
            const a = ow / 2 + SIGN_GAP;
            if (a + w > kit.cell / 2 - T) continue; // the generator does not place it there
            add(piece, r(a, a + w));
            add(piece, r(-a - w, -a));
          }
        } else if (s.at === 'door_above_out' && zonePiece[tpl.zone]) {
          if (y - h / 2 < kit.doorH + 0.02 || y + h / 2 > kit.wallH - 0.02) continue;
          add(zonePiece[tpl.zone], r(-w / 2, w / 2));
        }
      }
    }
  }
  return out;
}

/** Sample a sign rectangle every SIGN_STEP; a point is covered when a triangle of the piece stands in front of the sign
 * plane zSign there. Returns { samples, hits, maxZ }. */
export function signCover(triPos, z, zSign) {
  const tris = [];
  for (let i = 0; i < triPos.length; i += 9) {
    const t = triPos.slice(i, i + 9);
    if (Math.max(t[2], t[5], t[8]) <= zSign + SIGN_EPS) continue;
    if (Math.max(t[0], t[3], t[6]) < z.x0 || Math.min(t[0], t[3], t[6]) > z.x1 || Math.max(t[1], t[4], t[7]) < z.y0 || Math.min(t[1], t[4], t[7]) > z.y1) continue;
    tris.push(t);
  }
  let samples = 0, hits = 0, maxZ = -Infinity;
  const nx = Math.max(1, Math.round((z.x1 - z.x0) / SIGN_STEP)), ny = Math.max(1, Math.round((z.y1 - z.y0) / SIGN_STEP));
  for (let i = 0; i <= nx; i++) {
    for (let j = 0; j <= ny; j++) {
      // inset 1 mm: a face that only touches the sign's edge does not cover it
      const x = z.x0 + 0.001 + (z.x1 - z.x0 - 0.002) * i / nx, y = z.y0 + 0.001 + (z.y1 - z.y0 - 0.002) * j / ny;
      samples++;
      let top = -Infinity;
      for (const t of tris) {
        const d = (t[4] - t[7]) * (t[0] - t[6]) + (t[6] - t[3]) * (t[1] - t[7]);
        if (Math.abs(d) < 1e-12) continue; // edge-on to the wall: covers nothing
        const a = ((t[4] - t[7]) * (x - t[6]) + (t[6] - t[3]) * (y - t[7])) / d;
        const b = ((t[7] - t[1]) * (x - t[6]) + (t[0] - t[6]) * (y - t[7])) / d;
        const c = 1 - a - b;
        if (a < 0 || b < 0 || c < 0) continue;
        top = Math.max(top, a * t[2] + b * t[5] + c * t[8]);
      }
      if (top > zSign + SIGN_EPS) { hits++; maxZ = Math.max(maxZ, top); }
    }
  }
  return { samples, hits, maxZ };
}

/** Expected root nodes per GLB, derived from the configs (single source). floors (floors.json) adds the sign zones. */
export function expectations(kit, props, floors = null) {
  const zones = signZones(kit, floors);
  const out = [];
  const c = kit.cell, H = kit.wallH, T = kit.wallT, P = kit.pillar;
  // kit material slots, plus the material names the piece descriptions spell out (M_pool_water, M_pool_tile...)
  const kitMats = new Set([...(kit.materialSlots.match(/M_[a-z_]+/g) ?? []), ...(Object.values(kit.pieces).join(' ').match(/M_[a-z_]+/g) ?? [])]);
  const allPropMats = new Set();
  for (const group of ['props', 'items', 'handheld']) for (const d of Object.values(props[group])) for (const m of d.mats) allPropMats.add('M_' + m);
  const kitAllowed = new Set([...kitMats, ...allPropMats]);
  const L = LEAF(kit);
  const hinged = HINGED(kit);
  const signMount = props.props.exit_sign?.mount ?? 2.35;
  for (const piece of Object.keys(kit.pieces)) {
    if (piece === 'KIT_baseboard') continue; // "included inside every wall piece, not separate"
    let min, max, pool = null, floor = true;
    if (piece === 'KIT_floor') { min = [-c / 2, 0, -c / 2]; max = [c / 2, 0, c / 2]; }
    else if (piece === 'KIT_ceiling') { min = [-c / 2, H, -c / 2]; max = [c / 2, H, c / 2]; }
    else if (piece === 'KIT_pillar') { min = [-P / 2, 0, -P / 2]; max = [P / 2, H, P / 2]; }
    else if (piece === 'KIT_pool_basin') {
      // the basin is level geometry below y = 0 on purpose (nothing walks in it): no floor check, its own heights
      min = [-c / 2, -kit.poolDepth, -c / 2]; max = [c / 2, kit.poolWaterY, c / 2]; floor = false;
      pool = { water: kit.poolWaterY, depth: kit.poolDepth };
    } else if (piece === 'KIT_pool_side') {
      min = [-c / 2, -kit.poolDepth, 0]; max = [c / 2, 0, POOL_COPING(kit)]; floor = false;
      pool = { coping: POOL_COPING(kit), depth: kit.poolDepth };
    } else { min = [-c / 2, 0, 0]; max = [c / 2, H, T]; }
    const children = piece === 'KIT_wall_elevator' ? ['KIT_elevator_leaf_L', 'KIT_elevator_leaf_R'] : [];
    const anchors = [];
    if (hinged[piece] !== undefined) {
      anchors.push(['ANCHOR_hinge_L', [-hinged[piece] / 2 + L.gapW / 2, 0, 0]], ['ANCHOR_hinge_R', [hinged[piece] / 2 - L.gapW / 2, 0, 0]]);
    }
    if (SIGNED.has(piece)) anchors.push(['ANCHOR_sign', [0, signMount, T + SIGNED.get(piece)]]);
    const slab = piece.startsWith('KIT_wall') ? { min: [-c / 2, 0, 0], max: [c / 2, H, T] } : null;
    const pillarBody = piece === 'KIT_pillar' ? T : null;
    const triBudget = piece.startsWith('KIT_wall') ? TRI_BUDGET_WALL_PIECE[piece] ?? TRI_BUDGET_WALL : null;
    const signs = zones.get(piece) ?? [];
    out.push({ glb: 'kit', node: piece, min, max, cls: 'kit', big: true, floor, mats: kitAllowed, children, anchors, slab, pillarBody, pool, triBudget, signs });
  }
  for (const [node, w] of [['KIT_door_leaf', kit.doorW - L.gapW], ['KIT_door_double_leaf', (kit.doubleDoorW - L.gapW) / 2 - 0.005], ['KIT_door_exit_leaf', kit.doorW - L.gapW],
    ['KIT_door_fire_leaf', kit.doorW - L.gapW]]) {
    out.push({
      glb: 'kit', node, min: [0, L.gapH / 2, -L.t / 2], max: [w, L.gapH / 2 + kit.doorH - L.gapH, L.t / 2], axes: [true, true, false],
      cls: 'kit', big: true, floor: true, mats: kitAllowed, children: node === 'KIT_door_leaf' ? ['ANCHOR_plaque'] : [], anchors: [],
    });
  }
  const groups = [['props', 'props'], ['items', 'items'], ['held', 'handheld']];
  for (const [glb, key] of groups) {
    for (const [kind, d] of Object.entries(props[key])) {
      const [w, h, dep] = d.size;
      const placement = key === 'items' ? 'item' : key === 'handheld' ? 'held' : d.placement;
      let min, max;
      if (placement === 'wall') { min = [-w / 2, 0, 0]; max = [w / 2, h, dep]; }
      else if (placement === 'ceiling') { min = [-w / 2, -h, -dep / 2]; max = [w / 2, 0, dep / 2]; }
      else if (placement === 'held') { min = [-w / 2, -h / 2, -dep / 2]; max = [w / 2, h / 2, dep / 2]; }
      else { min = [-w / 2, 0, -dep / 2]; max = [w / 2, h, dep / 2]; }
      const anchors = [];
      if (d.lightAnchor) anchors.push(['ANCHOR_light', d.lightAnchor]);
      if (d.lensAnchor) anchors.push(['ANCHOR_lens', d.lensAnchor]);
      const children = [];
      if (kind === 'fuse_panel') children.push('ANCHOR_fuse_0', 'ANCHOR_fuse_1', 'ANCHOR_fuse_2');
      if (kind === 'wardrobe') children.push('PROP_wardrobe_door');
      if (kind === 'suite_wardrobe') children.push('PROP_suite_wardrobe_door');
      out.push({
        glb, node: d.node, kind, min, max, cls: placement, big: key === 'props' && w * h * dep >= BIG_VOLUME,
        // wall props without a mount stand on the floor against the wall (wardrobe, toilet, locker...)
        floor: placement === 'floor' || placement === 'surface' || placement === 'item' || (placement === 'wall' && !(d.mount > 0)),
        mats: new Set(d.mats.map((m) => 'M_' + m)), children, anchors, eye: d.hide ? d.hide.eye : null,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------- checks

const f3 = (v) => `(${v.map((x) => x.toFixed(3)).join(', ')})`;
const isIdentity = (m) => m.every((x, i) => Math.abs(x - IDENT[i]) < 1e-5);

/** inspected: { kit|props|items|held: inspectDoc result | null }. Returns { checked, violations, stats }. */
export function check(expect, inspected, opts = {}) {
  const violations = [];
  const stats = [];
  let checked = 0;
  for (const e of expect) {
    const doc = inspected[e.glb];
    if (!doc) continue; // missing GLB reported once below
    const n = doc.nodes.get(e.node);
    checked++;
    if (!n) { violations.push(`${e.glb}.glb: node ${e.node} missing`); continue; }
    if (!isIdentity(n.matrix)) violations.push(`${e.glb}.glb ${e.node}: root transform is not identity`);
    if (!Number.isFinite(n.min[0])) { violations.push(`${e.glb}.glb ${e.node}: no geometry`); continue; }
    let err = 0, sizeErr = 0;
    const axes = e.axes ?? [true, true, true];
    for (let k = 0; k < 3; k++) {
      if (!axes[k]) continue;
      err = Math.max(err, Math.abs(n.min[k] - e.min[k]), Math.abs(n.max[k] - e.max[k]));
      sizeErr = Math.max(sizeErr, Math.abs((n.max[k] - n.min[k]) - (e.max[k] - e.min[k])));
    }
    if (err > TOL) violations.push(`${e.glb}.glb ${e.node}: bbox ${f3(n.min)}..${f3(n.max)} vs config ${f3(e.min)}..${f3(e.max)} (err ${(err * 100).toFixed(1)} cm > ${TOL * 100} cm)`);
    // the corner test above halves a centred error (a prop 3.9 cm too wide is 1.95 cm off per side): the props.json
    // SIZE is also checked as an extent. Not for kit pieces, whose bbox includes trims on both faces by design (the
    // pillar's mitred trims are 3.6 cm over its 0.2 m; the wall slab itself is checked exactly, below).
    if (e.cls !== 'kit' && sizeErr > TOL) {
      const ext = (a, b) => `(${a.map((x, k) => (b[k] - x).toFixed(3)).join(', ')})`;
      violations.push(`${e.glb}.glb ${e.node}: size ${ext(n.min, n.max)} vs config ${ext(e.min, e.max)} (err ${(sizeErr * 100).toFixed(1)} cm > ${TOL * 100} cm)`);
    }
    if (e.floor && n.min[1] < -FLOOR_TOL) violations.push(`${e.glb}.glb ${e.node}: lowest vertex y=${n.min[1].toFixed(4)} below the floor`);
    if ((e.cls === 'kit' || e.big) && n.primsUV1 < n.prims) violations.push(`${e.glb}.glb ${e.node}: ${n.prims - n.primsUV1} of ${n.prims} primitives lack TEXCOORD_1`);
    const budget = e.triBudget ?? (e.cls === 'kit' || e.big ? TRI_BUDGET_BIG : TRI_BUDGET);
    if (n.tris > budget) violations.push(`${e.glb}.glb ${e.node}: ${n.tris} triangles > budget ${budget}`);
    for (const m of n.mats) if (!e.mats.has(m)) violations.push(`${e.glb}.glb ${e.node}: material ${m} not in its config mats`);
    for (const c of e.children) if (!n.children.has(c)) violations.push(`${e.glb}.glb ${e.node}: child ${c} missing`);
    for (const [an, pos] of e.anchors) {
      const key = [...n.children.keys()].find((k) => k === an || k.startsWith(an + '_'));
      const a = key ? n.children.get(key) : null;
      if (!a) { violations.push(`${e.glb}.glb ${e.node}: ${an} missing`); continue; }
      const d = Math.hypot(a.pos[0] - pos[0], a.pos[1] - pos[1], a.pos[2] - pos[2]);
      if (d > ANCHOR_TOL) violations.push(`${e.glb}.glb ${e.node}: ${an} at ${f3(a.pos)} vs config ${f3(pos)} (${(d * 100).toFixed(1)} cm)`);
    }
    if (e.slab) {
      const b = n.matBox.get('M_wall');
      if (!b) violations.push(`${e.glb}.glb ${e.node}: no M_wall slab`);
      else {
        let se = 0;
        for (let k = 0; k < 3; k++) se = Math.max(se, Math.abs(b.min[k] - e.slab.min[k]), Math.abs(b.max[k] - e.slab.max[k]));
        if (se > SLAB_TOL) violations.push(`${e.glb}.glb ${e.node}: wall slab (M_wall) ${f3(b.min)}..${f3(b.max)} vs ${f3(e.slab.min)}..${f3(e.slab.max)} (err ${(se * 1000).toFixed(1)} mm > ${SLAB_TOL * 1000} mm)`);
      }
      const proud = n.max[2] - e.slab.max[2];
      if (proud > TRIM_PROUD_MAX) violations.push(`${e.glb}.glb ${e.node}: trims stand ${(proud * 100).toFixed(2)} cm proud of the wall face (> ${(TRIM_PROUD_MAX * 100).toFixed(2)} cm)`);
    }
    let signStat = null;
    if (e.signs?.length) {
      const zSign = e.slab.max[2] + SIGN_PROUD;
      signStat = { zones: e.signs.length, samples: 0, hits: 0 };
      for (const z of e.signs) {
        const r = signCover(n.triPos, z, zSign);
        signStat.samples += r.samples;
        signStat.hits += r.hits;
        if (r.hits) {
          violations.push(`${e.glb}.glb ${e.node}: ${r.hits} of ${r.samples} points of the level's ${z.at} sign ${z.key} (x ${z.x0.toFixed(3)}..${z.x1.toFixed(3)}, ` +
            `y ${z.y0.toFixed(3)}..${z.y1.toFixed(3)}, ${SIGN_PROUD * 1000} mm proud) are covered by geometry up to ${((r.maxZ - e.slab.max[2]) * 1000).toFixed(1)} mm proud`);
        }
      }
    }
    if (e.pillarBody !== null && e.pillarBody !== undefined) {
      const b = n.matBox.get('M_wall');
      if (!b) violations.push(`${e.glb}.glb ${e.node}: no M_wall body`);
      else {
        const half = Math.min(-b.min[0], b.max[0], -b.min[2], b.max[2]);
        const halfMax = Math.max(-b.min[0], b.max[0], -b.min[2], b.max[2]);
        const d0 = half - e.pillarBody, d1 = halfMax - e.pillarBody;
        if (d0 < PILLAR_PROUD[0] || d1 > PILLAR_PROUD[1]) violations.push(`${e.glb}.glb ${e.node}: pillar body half-extent ${half.toFixed(4)}..${halfMax.toFixed(4)} is ${(d0 * 1000).toFixed(1)}..${(d1 * 1000).toFixed(1)} mm beyond wallT ${e.pillarBody} (want ${PILLAR_PROUD[0] * 1000}..${PILLAR_PROUD[1] * 1000} mm: coplanar faces z-fight)`);
      }
    }
    if (e.pool) {
      const box = (m) => n.matBox.get(m);
      const near = (a, b) => Math.abs(a - b) <= POOL_TOL;
      const tile = box('M_pool_tile');
      if (!tile) violations.push(`${e.glb}.glb ${e.node}: no M_pool_tile`);
      else if (!near(tile.min[1], -e.pool.depth)) violations.push(`${e.glb}.glb ${e.node}: M_pool_tile reaches y=${tile.min[1].toFixed(4)}, want the basin floor at ${(-e.pool.depth).toFixed(3)}`);
      if (e.pool.water !== undefined) {
        const wat = box('M_pool_water');
        if (!wat) violations.push(`${e.glb}.glb ${e.node}: no M_pool_water`);
        else if (!near(wat.min[1], e.pool.water) || !near(wat.max[1], e.pool.water)) violations.push(`${e.glb}.glb ${e.node}: water plane y ${wat.min[1].toFixed(4)}..${wat.max[1].toFixed(4)}, want flat at ${e.pool.water}`);
        if (tile && !near(tile.max[1], -e.pool.depth)) violations.push(`${e.glb}.glb ${e.node}: basin floor not flat (y up to ${tile.max[1].toFixed(4)})`);
      }
      if (e.pool.coping !== undefined) {
        const cop = box('M_marble_top');
        if (!cop) violations.push(`${e.glb}.glb ${e.node}: no M_marble_top coping`);
        else {
          if (!near(cop.max[1], 0)) violations.push(`${e.glb}.glb ${e.node}: coping top at y=${cop.max[1].toFixed(4)}, want the walkable floor level 0`);
          if (!near(cop.min[2], 0) || !near(cop.max[2], e.pool.coping)) violations.push(`${e.glb}.glb ${e.node}: coping spans z ${cop.min[2].toFixed(3)}..${cop.max[2].toFixed(3)}, want 0..${e.pool.coping}`);
        }
        if (n.max[1] > POOL_TOL) violations.push(`${e.glb}.glb ${e.node}: geometry ${n.max[1].toFixed(4)} m above the floor beside the pool`);
      }
    }
    const decalStat = {};
    for (const [mname, tris] of n.decals ?? []) {
      const d = DECALS[mname];
      const st = decalStats(tris, d.front, d.up);
      decalStat[mname] = st;
      if (!st.front) violations.push(`${e.glb}.glb ${e.node}: decal ${mname} has no face toward its front ${f3(d.front)}`);
      else if (st.corrU < DECAL_CORR || st.corrV > -DECAL_CORR || st.spanU < DECAL_SPAN || st.spanV < DECAL_SPAN) {
        violations.push(`${e.glb}.glb ${e.node}: decal ${mname} not an upright unmirrored 0..1 fit seen from ${f3(d.front)}: corr(u,right) ${st.corrU.toFixed(2)} (want >= ${DECAL_CORR}), corr(v,up) ${st.corrV.toFixed(2)} (want <= -${DECAL_CORR}), span u ${st.spanU.toFixed(2)} v ${st.spanV.toFixed(2)} (want >= ${DECAL_SPAN})`);
      }
    }
    let eyeClear = null;
    if (e.eye) {
      eyeClear = minDist(n.triPos, e.eye);
      if (eyeClear < EYE_CLEARANCE) violations.push(`${e.glb}.glb ${e.node}: hide eye ${f3(e.eye)} only ${(eyeClear * 100).toFixed(1)} cm from geometry (< ${EYE_CLEARANCE * 100} cm)`);
    }
    stats.push({ glb: e.glb, node: e.node, err, sizeErr: e.cls !== 'kit' ? sizeErr : null, minY: n.min[1], tris: n.tris, uv1: `${n.primsUV1}/${n.prims}`, eyeClear, decals: decalStat,
      slab: e.slab ? n.matBox.get('M_wall') ?? null : null, proud: e.slab ? n.max[2] - e.slab.max[2] : null, signs: signStat,
      pillar: e.pillarBody != null && n.matBox.get('M_wall') ? n.matBox.get('M_wall').max[0] - e.pillarBody : null });
  }
  let bytes = 0;
  for (const g of GLBS) {
    const doc = inspected[g];
    if (!doc) { if (!opts.only) violations.push(`${g}.glb missing (${MODELS}/${g}.glb)`); continue; }
    bytes += doc.bytes ?? 0;
    for (const m of doc.materials) {
      checked++;
      if (!m.occlusion) violations.push(`${g}.glb material ${m.name}: no occlusionTexture`);
      else if (m.occTexCoord !== 1) violations.push(`${g}.glb material ${m.name}: occlusion on TEXCOORD_${m.occTexCoord}, want 1`);
    }
    if (doc.textures) { checked++; violations.push(...checkAOTextures(g, doc)); }
  }
  if (bytes > SIZE_BUDGET_BYTES) violations.push(`GLBs total ${(bytes / 1048576).toFixed(2)} MB > ${SIZE_BUDGET_BYTES / 1048576} MB`);
  return { checked, violations, stats, bytes };
}

export async function inspectAll(dir = MODELS) {
  const out = {};
  for (const g of GLBS) {
    const p = join(dir, `${g}.glb`);
    out[g] = existsSync(p) ? await inspectGlb(p) : null;
  }
  return out;
}

export async function run() {
  const kit = loadJson('src/config/kit.json');
  const props = loadJson('src/config/props.json');
  const floors = loadJson('src/config/floors.json');
  const { checked, violations } = check(expectations(kit, props, floors), await inspectAll());
  return { checked, violations };
}

/** In-memory GLB with one root node per entry: { name, prims: [{ mat, boxes?: [[min, max]], quad?: { z, x0, x1, y0, y1, mirror } }] }. */
function plantDoc(nodes) {
  const doc = new Document();
  const buf = doc.createBuffer();
  const scene = doc.createScene('s');
  const mats = new Map();
  for (const nd of nodes) {
    const mesh = doc.createMesh(nd.name);
    for (const pr of nd.prims) {
      const v = [], ix = [], uv = [];
      for (const [mn, mx] of pr.boxes ?? []) {
        const b = v.length / 3;
        for (const x of [mn[0], mx[0]]) for (const y of [mn[1], mx[1]]) for (const z of [mn[2], mx[2]]) v.push(x, y, z);
        ix.push(...[0, 1, 2, 1, 3, 2, 4, 6, 5, 5, 6, 7, 0, 4, 1, 1, 4, 5, 2, 3, 6, 3, 7, 6, 0, 2, 4, 2, 6, 4, 1, 5, 3, 3, 5, 7].map((i) => b + i));
      }
      if (pr.quad) {
        const q = pr.quad, b = v.length / 3;
        const corners = [[q.x0, q.y0], [q.x1, q.y0], [q.x1, q.y1], [q.x0, q.y1]];
        for (const [x, y] of corners) {
          v.push(x, y, q.z);
          const u = (x - q.x0) / (q.x1 - q.x0);
          uv.push(q.mirror ? 1 - u : u, 1 - (y - q.y0) / (q.y1 - q.y0));
        }
        ix.push(b, b + 1, b + 2, b, b + 2, b + 3); // faces +Z
      }
      if (!mats.has(pr.mat)) mats.set(pr.mat, doc.createMaterial(pr.mat));
      const prim = doc.createPrimitive().setMaterial(mats.get(pr.mat))
        .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(v)).setBuffer(buf))
        .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(ix)).setBuffer(buf));
      if (uv.length) prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(new Float32Array(uv)).setBuffer(buf));
      mesh.addPrimitive(prim);
    }
    scene.addChild(doc.createNode(nd.name).setMesh(mesh));
  }
  const ins = inspectDoc(doc);
  ins.bytes = 0;
  ins.textures = null; // planted documents carry no AO image: the AO format kinds are planted separately
  return ins;
}

/** Planted violations in in-memory GLBs, one per check kind: a bed 10 cm too wide and 3 cm under the floor without
 * TEXCOORD_1 or AO, a triangle 2 cm from its hide eye, a floor-standing wall prop 1.5 cm under the floor (inside the
 * 2 cm bbox tolerance), a wall slab 6 mm too thick, trims 1.9 cm proud, a pillar body flush with the walls' room face,
 * a mirrored poster; wave 2: a boiler 5 cm too tall, a bar stool 3 cm too wide but centred (1.5 cm per side), a
 * 708-triangle window half-wall (budget 700), pool water 5 cm too high, a pool coping 2 cm above the floor, a
 * stairs hinge anchor 10 cm off, a blank plate over the stair door's sign, an 11 cm fire frame over the plaques
 * beside it, AO as JPEG, a 3072 KTX2 AO, a KTX2 AO without its last mips. Every kind must be caught
 * and every correct control must pass, or the self test reports nothing (INVALID). */
export async function selftest() {
  const kit = loadJson('src/config/kit.json');
  const props = loadJson('src/config/props.json');
  const floors = loadJson('src/config/floors.json');
  const exp = expectations(kit, props, floors);
  const byNode = (nm) => exp.find((x) => x.node === nm);
  const kinds = [];
  const caughtBy = (res, re) => res.violations.filter((s) => re.test(s));
  // 1-4: bed: bbox, floor, UV1, AO (one document, each kind counted separately)
  const e = byNode('PROP_bed_double');
  const [w, h, d] = props.props.bed_double.size;
  const bed = plantDoc([{ name: 'PROP_bed_double', prims: [{ mat: 'M_wood_dark', boxes: [[[-w / 2 - 0.05, -0.03, -d / 2], [w / 2 + 0.05, h, d / 2]]] }] }]);
  const big = { ...e, big: true };
  const res = check([big], { props: bed }, { only: true });
  kinds.push(['bbox', caughtBy(res, /bbox .*\(err /)], ['floor', caughtBy(res, /below the floor/)], ['uv1', caughtBy(res, /lack TEXCOORD_1/)],
    ['ao', caughtBy(res, /no occlusionTexture/)]);
  // 5: a triangle 2 cm from the bed's hide eye
  const ey = e.eye;
  const near = check([{ ...big, min: e.min, max: e.max }], { props: { ...bed, nodes: new Map([['PROP_bed_double', { ...bed.nodes.get('PROP_bed_double'),
    triPos: [ey[0] - 0.1, ey[1] + 0.02, ey[2] - 0.1, ey[0] + 0.1, ey[1] + 0.02, ey[2] - 0.1, ey[0], ey[1] + 0.02, ey[2] + 0.1] }]]) } }, { only: true });
  kinds.push(['eye', caughtBy(near, /hide eye/)]);
  // 6: a wall prop standing on the floor, 1.5 cm under it (bbox error stays inside the 2 cm tolerance)
  const ew = byNode('PROP_wardrobe');
  const [ww, wh, wd] = props.props.wardrobe.size;
  const wr = plantDoc([{ name: 'PROP_wardrobe', prims: [{ mat: 'M_wood_dark', boxes: [[[-ww / 2, -0.015, 0], [ww / 2, wh, wd]]] }] }]);
  kinds.push(['wall-floor', caughtBy(check([ew], { props: wr }, { only: true }), /PROP_wardrobe: lowest vertex .* below the floor/)]);
  // 7-8: wall slab 6 mm too thick; trims 1.9 cm proud
  const c = kit.cell, H = kit.wallH, T = kit.wallT, P = kit.pillar;
  const wall = plantDoc([{ name: 'KIT_wall', prims: [{ mat: 'M_wall', boxes: [[[-c / 2, 0, 0], [c / 2, H, T + 0.006]]] },
    { mat: 'M_trim', boxes: [[[-c / 2, 0, T], [c / 2, 0.1, T + 0.019]]] }] }]);
  const rw = check([byNode('KIT_wall')], { kit: wall }, { only: true });
  kinds.push(['slab', caughtBy(rw, /wall slab \(M_wall\)/)], ['trim', caughtBy(rw, /trims stand .* proud/)]);
  // 9: pillar body flush with the walls' room face
  const pil = plantDoc([{ name: 'KIT_pillar', prims: [{ mat: 'M_wall', boxes: [[[-P / 2, 0, -P / 2], [P / 2, H, P / 2]]] }] }]);
  kinds.push(['pillar', caughtBy(check([byNode('KIT_pillar')], { kit: pil }, { only: true }), /pillar body/)]);
  // 10: mirrored poster (u runs right-to-left seen from the front)
  const [pw, ph] = props.props.poster.size;
  const pos = plantDoc([{ name: 'PROP_poster', prims: [{ mat: 'M_paper_poster', quad: { z: 0.003, x0: -pw / 2, x1: pw / 2, y0: 0, y1: ph, mirror: true } }] }]);
  kinds.push(['decal', caughtBy(check([byNode('PROP_poster')], { props: pos }, { only: true }), /decal M_paper_poster not an upright/)]);
  // 11 (wave 2): a new prop built 5 cm too tall (the boiler)
  const [bw, bh, bd] = props.props.boiler.size;
  const boil = plantDoc([{ name: 'PROP_boiler', prims: [{ mat: 'M_metal_rust', boxes: [[[-bw / 2, 0, -bd / 2], [bw / 2, bh + 0.05, bd / 2]]] }] }]);
  kinds.push(['size-new', caughtBy(check([byNode('PROP_boiler')], { props: boil }, { only: true }), /PROP_boiler: bbox .*\(err /)]);
  // 11b: a bar stool 3 cm too wide but centred: each side only 1.5 cm off (the corner test passes it), the size test not
  const [sw, sh, sd] = props.props.bar_stool.size;
  const stool = (dw) => plantDoc([{ name: 'PROP_bar_stool', prims: [{ mat: 'M_brass', boxes: [[[-sw / 2 - dw / 2, 0, -sd / 2], [sw / 2 + dw / 2, sh, sd / 2]]] }] }]);
  const rStool = check([byNode('PROP_bar_stool')], { props: stool(0.03) }, { only: true });
  kinds.push(['size-centred', rStool.violations.some((v) => /PROP_bar_stool: bbox/.test(v)) ? [] : caughtBy(rStool, /PROP_bar_stool: size .*\(err /)]);
  // 11c: a window half-wall of 708 triangles (59 boxes), over its 700 budget; the control has 696 (58 boxes)
  const winDoc = (nb) => plantDoc([{ name: 'KIT_wall_window', prims: [{ mat: 'M_wall', boxes: [[[-c / 2, 0, 0], [c / 2, H, T]]] },
    { mat: 'M_trim', boxes: Array.from({ length: nb - 1 }, (_, i) => [[-1 + i * 0.03, 0, T], [-0.99 + i * 0.03, 0.1, T + 0.01]]) }] }]);
  kinds.push(['wall-tris', caughtBy(check([byNode('KIT_wall_window')], { kit: winDoc(59) }, { only: true }), /KIT_wall_window: 708 triangles > budget 700/)]);
  // 12-13: pool basin with its water 5 cm too high; pool side whose coping stands 2 cm above the walkable floor
  const PD = kit.poolDepth, WY = kit.poolWaterY, CW = POOL_COPING(kit);
  const basin = (wy) => plantDoc([{ name: 'KIT_pool_basin', prims: [{ mat: 'M_pool_water', boxes: [[[-c / 2, wy, -c / 2], [c / 2, wy, c / 2]]] },
    { mat: 'M_pool_tile', boxes: [[[-c / 2, -PD, -c / 2], [c / 2, -PD, c / 2]]] }] }]);
  const side = (top) => plantDoc([{ name: 'KIT_pool_side', prims: [{ mat: 'M_marble_top', boxes: [[[-c / 2, -0.05, 0], [c / 2, top, CW]]] },
    { mat: 'M_pool_tile', boxes: [[[-c / 2, -PD, 0], [c / 2, -0.05, CW - 0.05]]] }] }]);
  kinds.push(['pool-water', caughtBy(check([byNode('KIT_pool_basin')], { kit: basin(WY + 0.05) }, { only: true }), /water plane/)]);
  kinds.push(['pool-coping', caughtBy(check([byNode('KIT_pool_side')], { kit: side(0.02) }, { only: true }), /coping top|above the floor beside the pool/)]);
  // 14: the stairs door's left hinge anchor 10 cm off its doorway edge
  const st = plantDoc([{ name: 'KIT_wall_stairs', prims: [{ mat: 'M_wall', boxes: [[[-c / 2, 0, 0], [c / 2, H, T]]] }] }]);
  const L = LEAF(kit);
  const hinges = (dx) => new Map([['ANCHOR_hinge_L_stairs', { pos: [-kit.doorW / 2 + L.gapW / 2 + dx, 0, 0] }], ['ANCHOR_hinge_R_stairs', { pos: [kit.doorW / 2 - L.gapW / 2, 0, 0] }],
    ['ANCHOR_sign_stairs', { pos: [0, props.props.exit_sign?.mount ?? 2.35, T + SIGNED.get('KIT_wall_stairs')] }]]);
  const stNode = st.nodes.get('KIT_wall_stairs');
  const stDoc = (dx) => ({ ...st, nodes: new Map([['KIT_wall_stairs', { ...stNode, children: hinges(dx) }]]) });
  kinds.push(['hinge', caughtBy(check([byNode('KIT_wall_stairs')], { kit: stDoc(0.1) }, { only: true }), /ANCHOR_hinge_L at/)]);
  // 14b-c: the stairs piece with a blank 46 x 26 cm plate 1 cm proud over the door (the wave-2 review's finding: it hid
  // the stair signs above the door) and with an 11 cm fire frame face reaching x = 0.61 (the door_out plaques start at 0.60)
  const stE = { ...byNode('KIT_wall_stairs'), anchors: [] };
  const stSigns = (extra) => plantDoc([{ name: 'KIT_wall_stairs', prims: [{ mat: 'M_wall', boxes: [[[-c / 2, 0, 0], [c / 2, H, T]]] }, { mat: 'M_metal_painted', boxes: extra }] }]);
  const legs = (fw) => [[[-kit.doorW / 2 - fw, 0, T], [-kit.doorW / 2, H, T + 0.018]], [[kit.doorW / 2, 0, T], [kit.doorW / 2 + fw, H, T + 0.018]]];
  const transom = [[[-kit.doorW / 2, kit.doorH + 0.07, T], [kit.doorW / 2, H, T + 0.003]]];
  const signCheck = (extra) => check([stE], { kit: stSigns(extra) }, { only: true });
  kinds.push(['sign-above', caughtBy(signCheck([...legs(0.07), ...transom, [[-0.23, 2.32, T], [0.23, 2.58, T + 0.01]]]), /door_above_out sign .* covered/)]);
  kinds.push(['sign-beside', caughtBy(signCheck([...legs(0.11), ...transom]), /door_out sign .* covered/)]);
  // 15-17: AO stored as JPEG; a 3072 KTX2 (non-power-of-two BC7 chain); a 4096 KTX2 missing its last 3 mip levels
  const tex = (t, req = ['KHR_texture_basisu']) => ({ textures: [t], required: req });
  const ktx = (s, levels) => ({ name: 'AO', mime: 'image/ktx2', ktx2: { valid: true, vkFormat: 0, width: s, height: s, levels } });
  kinds.push(['ao-jpeg', checkAOTextures('props', tex({ name: 'AO', mime: 'image/jpeg', ktx2: null })).filter((s) => /want KTX2/.test(s))]);
  kinds.push(['ao-npot', checkAOTextures('props', tex(ktx(3072, 12))).filter((s) => /power-of-two/.test(s))]);
  kinds.push(['ao-mips', checkAOTextures('props', tex(ktx(4096, 10))).filter((s) => /mip levels/.test(s))]);
  kinds.push(['held-ktx2', checkAOTextures('held', tex(ktx(512, 10))).filter((s) => /keep it JPEG/.test(s))]);
  const missed = kinds.filter(([, v]) => !v.length).map(([k]) => k);
  // controls: the same plants done right must pass those checks (a check that always fires proves nothing)
  const okWall = plantDoc([{ name: 'KIT_wall', prims: [{ mat: 'M_wall', boxes: [[[-c / 2, 0, 0], [c / 2, H, T]]] },
    { mat: 'M_trim', boxes: [[[-c / 2, 0, T], [c / 2, 0.1, T + 0.014]]] }] }]);
  const okPil = plantDoc([{ name: 'KIT_pillar', prims: [{ mat: 'M_wall', boxes: [[[-P / 2 - 0.003, 0, -P / 2 - 0.003], [P / 2 + 0.003, H, P / 2 + 0.003]]] }] }]);
  const okPos = plantDoc([{ name: 'PROP_poster', prims: [{ mat: 'M_paper_poster', quad: { z: 0.003, x0: -pw / 2, x1: pw / 2, y0: 0, y1: ph, mirror: false } }] }]);
  const okBoil = plantDoc([{ name: 'PROP_boiler', prims: [{ mat: 'M_metal_rust', boxes: [[[-bw / 2, 0, -bd / 2], [bw / 2, bh, bd / 2]]] }] }]);
  const falsePos = [
    ...caughtBy(check([byNode('KIT_wall')], { kit: okWall }, { only: true }), /wall slab|proud/),
    ...caughtBy(check([byNode('KIT_pillar')], { kit: okPil }, { only: true }), /pillar body/),
    ...caughtBy(check([byNode('PROP_poster')], { props: okPos }, { only: true }), /decal/),
    ...caughtBy(check([byNode('PROP_boiler')], { props: okBoil }, { only: true }), /bbox|size|below the floor/),
    ...caughtBy(check([byNode('PROP_bar_stool')], { props: stool(0.015) }, { only: true }), /bbox|size/),
    ...caughtBy(check([byNode('KIT_wall_window')], { kit: winDoc(58) }, { only: true }), /triangles > budget/),
    ...caughtBy(check([byNode('KIT_pool_basin')], { kit: basin(WY) }, { only: true }), /water plane|basin floor|M_pool_tile reaches|no M_pool|below the floor|bbox \(/),
    ...caughtBy(check([byNode('KIT_pool_side')], { kit: side(0) }, { only: true }), /coping|above the floor beside|M_pool_tile reaches|no M_pool|below the floor|bbox \(/),
    ...caughtBy(check([byNode('KIT_wall_stairs')], { kit: stDoc(0) }, { only: true }), /ANCHOR_/),
    ...caughtBy(signCheck([...legs(0.07), ...transom]), /sign .* covered/),
    ...checkAOTextures('props', tex(ktx(4096, 13))),
    ...checkAOTextures('held', tex({ name: 'AO', mime: 'image/jpeg', ktx2: null }, [])),
  ];
  if (missed.length || falsePos.length) {
    if (missed.length) console.log(`   glb-props selftest: planted kinds NOT caught: ${missed.join(', ')}`);
    for (const f of falsePos) console.log(`   glb-props selftest: correct control flagged: ${f}`);
    return { checked: 1, violations: [] };
  }
  return { checked: 1, violations: kinds.map(([k, v]) => `[${k}] ${v[0]}`) };
}
