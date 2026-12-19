// characters.glb contract (owner: characters), read back with @gltf-transform (not the tool that wrote it):
// - CHR_survivor / CHR_clerk / CHR_pool_lady / CHR_mannequin each have ONE skin with exactly the 22 bone names;
// - every skinned vertex's weights sum to 1 (±0.01);
// - skeleton height measured on the joints (head joint + rig.json headLength along its own +Y) = tuning.player.height
//   (survivor) / monsters.json <kind>.height (clerk, pool_lady, mannequins), ±2 mm;
// - rest pose: lowest vertex on the floor (|y| < 0.5 mm), nothing taller than height + 3 cm (hair). Positions are
//   skinned the way a renderer does it (joint world matrix x inverse bind matrix, weighted), so a moved armature node,
//   joint or bind matrix is seen; skinned mesh nodes must carry an identity transform (glTF ignores it for skinned
//   meshes, but the runtime's bounding spheres and rest-vertex caches assume mesh space = character space);
// - triangle budgets (survivor 8k, clerk 9k, pool lady 9k, mannequin 6k, first-person arms 3k);
// - every unlocks.json partNames entry exists as CHR_survivor_part_<name>; every outfit colour slot exists as a
//   survivor material M_<slot> (Blender's '.001' suffix ignored); the normal and wrong face meshes of the clerk and the
//   survivor (the Guest in 214 wears it) exist;
// - every monsters.json model resolves (anim.json monsterViews.modelAlias) to a characters.glb node with a presenter;
// - first-person arms: CHR_fp_arm_R / _L are plain meshes (no skin) with an ANCHOR_fp_hand_<side> child each;
// - the realistic heads (wave 4): every <node>_face_normal / _wrong of the clerk and the survivor is a whole head of at
//   most HEAD_TRIS triangles (eyes included) with UVs and tangents, a skin material carrying a colour map AND a normal
//   map, and an eyeball material with a colour map; every map at most MAX_TEX px a side; the bodies carry no maps;
//   every tangent finite and of unit length (the eye sockets' faces sample a tiny UV block: no degenerate tangents).
import { readFileSync } from 'node:fs';
import { NodeIO } from '@gltf-transform/core';

export const name = 'characters.glb: 22 bones, weights, skeleton height, floor, budgets, parts, slots';

const GLB = 'public/assets/models/characters.glb';
export const BONES = [
  'root', 'pelvis', 'spine', 'chest', 'neck', 'head', 'shoulder_L', 'shoulder_R', 'upperarm_L', 'upperarm_R',
  'forearm_L', 'forearm_R', 'hand_L', 'hand_R', 'thigh_L', 'thigh_R', 'shin_L', 'shin_R', 'foot_L', 'foot_R', 'toe_L', 'toe_R',
];
const BUDGET = { CHR_survivor: 8000, CHR_clerk: 9000, CHR_pool_lady: 9000, CHR_mannequin: 6000 };
const FP_BUDGET = 3000;
const FACES = { CHR_clerk: ['CHR_clerk_face_normal', 'CHR_clerk_face_wrong'], CHR_survivor: ['CHR_survivor_face_normal', 'CHR_survivor_face_wrong'] };
export const HEAD_TRIS = 3000;
export const MAX_TEX = 1024;

/** One head mesh node (a face node): triangles, per-material maps, UV/tangent presence, broken tangents. */
export function measureHead(node) {
  let tris = 0, uv = true, tangent = true, badTangents = 0;
  const mats = [];
  for (const n of [node, ...descendants(node)]) {
    const m = n.getMesh();
    if (!m) continue;
    for (const prim of m.listPrimitives()) {
      const idx = prim.getIndices();
      tris += (idx ? idx.getCount() : prim.getAttribute('POSITION').getCount()) / 3;
      if (!prim.getAttribute('TEXCOORD_0')) uv = false;
      const tan = prim.getAttribute('TANGENT');
      if (!tan) tangent = false;
      else {
        const a = tan.getArray();
        for (let i = 0; i < a.length; i += 4) {
          const l = Math.hypot(a[i], a[i + 1], a[i + 2]);
          if (!Number.isFinite(l) || Math.abs(l - 1) > 0.05 || Math.abs(Math.abs(a[i + 3]) - 1) > 1e-3) badTangents++;
        }
      }
      const mat = prim.getMaterial();
      const size = (t) => (t ? t.getSize() : null);
      mats.push({
        name: (mat?.getName() ?? '').replace(/\.\d+$/, ''),
        color: size(mat?.getBaseColorTexture() ?? null), normal: size(mat?.getNormalTexture() ?? null),
      });
    }
  }
  return { tris, uv, tangent, badTangents, mats };
}
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));

function descendants(n, out = []) {
  for (const c of n.listChildren()) { out.push(c); descendants(c, out); }
  return out;
}
const tp = (m, p) => [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
const td = (m, p) => [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2]);
/** column-major 4x4 product a x b */
function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** largest absolute difference of a node's local matrix from identity */
const offIdentity = (n) => Math.max(...n.getMatrix().map((x, i) => Math.abs(x - IDENTITY[i])));

/** Per-character measurements (numbers, not verdicts). */
export function measure(doc, nodeName, headLength) {
  const root = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  if (!root) return null;
  const nodes = descendants(root);
  const skinned = nodes.filter((n) => n.getMesh() && n.getSkin());
  const skins = new Set(skinned.map((n) => n.getSkin()));
  const skin = skinned[0]?.getSkin();
  let tris = 0, verts = 0, badWeights = 0, maxWeightErr = 0, minY = Infinity, maxY = -Infinity, meshNodeOff = 0;
  const mats = new Set();
  const rawNames = new Set();
  const p = [0, 0, 0], w = [0, 0, 0, 0], j = [0, 0, 0, 0], ibm = new Array(16).fill(0);
  for (const n of skinned) {
    meshNodeOff = Math.max(meshNodeOff, offIdentity(n));
    // skinning matrices of this node's skin: joint world x inverse bind
    const sk = n.getSkin();
    const ibmAcc = sk.getInverseBindMatrices();
    const skinM = sk.listJoints().map((jn, k) => { if (ibmAcc) ibmAcc.getElement(k, ibm); return mul(jn.getWorldMatrix(), ibmAcc ? ibm : IDENTITY); });
    for (const prim of n.getMesh().listPrimitives()) {
      const mat = prim.getMaterial();
      if (mat) { mats.add(mat.getName().replace(/\.\d+$/, '')); rawNames.add(mat.getName()); }
      const pos = prim.getAttribute('POSITION');
      const wt = prim.getAttribute('WEIGHTS_0');
      const jt = prim.getAttribute('JOINTS_0');
      const idx = prim.getIndices();
      tris += (idx ? idx.getCount() : pos.getCount()) / 3;
      verts += pos.getCount();
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, p);
        if (!wt || !jt) { badWeights++; continue; }
        wt.getElement(i, w);
        jt.getElement(i, j);
        let y = 0;
        for (let k = 0; k < 4; k++) if (w[k] > 0) y += w[k] * tp(skinM[j[k]], p)[1];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        const err = Math.abs(w[0] + w[1] + w[2] + w[3] - 1);
        if (err > maxWeightErr) maxWeightErr = err;
        if (err > 0.01) badWeights++;
      }
    }
  }
  const joints = skin ? skin.listJoints().map((j) => j.getName()) : [];
  const head = skin?.listJoints().find((j) => j.getName() === 'head');
  let headTopY = NaN, headAxisY = NaN;
  if (head) {
    const m = head.getWorldMatrix();
    headTopY = tp(m, [0, headLength, 0])[1];
    const a = td(m, [0, 1, 0]);
    headAxisY = a[1] / Math.hypot(a[0], a[1], a[2]);
  }
  return {
    node: nodeName, skins: skins.size, joints, meshes: nodes.filter((n) => n.getMesh()).map((n) => n.getName()),
    tris, verts, badWeights, maxWeightErr, headTopY, headAxisY, restMinY: minY, restMaxY: maxY, mats: [...mats].sort(),
    rawMats: [...rawNames].sort(), meshNodeOff,
  };
}

/** Verdicts for one document + the configs. */
export function check(doc, cfg) {
  const violations = [];
  let checked = 0;
  const want = [
    { node: 'CHR_survivor', key: 'survivor', height: cfg.tuning.player.height },
    { node: 'CHR_clerk', key: 'clerk', height: cfg.monsters.clerk.height },
    { node: 'CHR_pool_lady', key: 'lady', height: cfg.monsters.pool_lady.height },
    { node: 'CHR_mannequin', key: 'mannequin', height: cfg.monsters.mannequins.height },
  ];
  const reports = [];
  for (const c of want) {
    const r = measure(doc, c.node, cfg.rig[c.key].headLength);
    checked++;
    if (!r) { violations.push(`${c.node}: node missing`); continue; }
    reports.push(r);
    const v = (cond, msg) => { checked++; if (!cond) violations.push(`${c.node}: ${msg}`); };
    v(r.skins === 1, `${r.skins} skins (want 1)`);
    v(JSON.stringify([...r.joints].sort()) === JSON.stringify([...BONES].sort()), `joints [${r.joints.join(',')}]`);
    v(r.badWeights === 0, `${r.badWeights} vertices with weights not summing to 1 (max err ${r.maxWeightErr.toExponential(2)})`);
    v(Math.abs(r.headTopY - c.height) <= 0.002, `skeleton height ${r.headTopY.toFixed(4)} m (want ${c.height})`);
    v(r.headAxisY > 0.99, `head joint +Y axis not up (${r.headAxisY.toFixed(3)}): the headLength measure needs it`);
    v(Math.abs(r.restMinY) < 0.0005, `rest lowest vertex y=${r.restMinY.toFixed(4)} (soles must sit on the floor)`);
    v(r.restMaxY - c.height < 0.03, `rest highest vertex ${r.restMaxY.toFixed(4)} > height + 3 cm`);
    v(r.tris <= BUDGET[c.node], `${r.tris} triangles > ${BUDGET[c.node]}`);
    v(r.meshNodeOff < 1e-6, `skinned mesh node transform is not identity (max deviation ${r.meshNodeOff.toExponential(2)})`);
    v(r.rawMats.every((m) => !/\.\d+$/.test(m)), `material names carry a Blender suffix: ${r.rawMats.filter((m) => /\.\d+$/.test(m)).join(',')}`);
  }
  const surv = reports.find((r) => r.node === 'CHR_survivor');
  if (surv) {
    for (const part of cfg.unlocks.partNames ?? []) {
      checked++;
      if (!surv.meshes.includes(`CHR_survivor_part_${part}`)) violations.push(`CHR_survivor: part ${part} missing (unlocks.json partNames)`);
    }
    const slots = new Set();
    for (const o of cfg.unlocks.outfits ?? []) for (const k of Object.keys(o.colours ?? {})) slots.add(k);
    for (const s of slots) {
      checked++;
      if (!surv.mats.includes(`M_${s}`)) violations.push(`CHR_survivor: no material M_${s} for outfit colour '${s}'`);
    }
  }
  const heads = [];
  for (const [node, faces] of Object.entries(FACES)) {
    const r = reports.find((x) => x.node === node);
    if (r) for (const f of faces) {
      checked++;
      if (!r.meshes.includes(f)) { violations.push(`${node}: ${f} missing`); continue; }
      const h = measureHead(doc.getRoot().listNodes().find((x) => x.getName() === f));
      heads.push({ node: f, ...h });
      const v = (cond, msg) => { checked++; if (!cond) violations.push(`${f}: ${msg}`); };
      v(h.tris <= HEAD_TRIS, `${h.tris} triangles > ${HEAD_TRIS} (head with its eyes)`);
      v(h.uv, 'a primitive without TEXCOORD_0');
      v(h.tangent, 'a primitive without TANGENT (the normal map needs the baker\'s tangents)');
      v(h.badTangents === 0, `${h.badTangents} tangents not finite and of unit length`);
      const skin = h.mats.find((m) => m.name.startsWith('M_skin'));
      const eye = h.mats.find((m) => m.name.startsWith('M_eyeball'));
      v(!!skin?.color && !!skin?.normal, `skin material ${skin?.name ?? '(none)'} lacks a colour map or a normal map`);
      v(!!eye?.color, 'no eyeball material with a colour map');
      const sizes = h.mats.flatMap((m) => [m.color, m.normal]).filter(Boolean);
      v(sizes.every(([w, hh]) => w <= MAX_TEX && hh <= MAX_TEX), `a map larger than ${MAX_TEX}px: ${JSON.stringify(sizes)}`);
    }
  }
  // the bodies (everything that is not a head) carry no maps
  for (const c of ['CHR_survivor', 'CHR_clerk', 'CHR_pool_lady', 'CHR_mannequin']) {
    const root = doc.getRoot().listNodes().find((n) => n.getName() === c);
    if (!root) continue;
    for (const n of descendants(root)) {
      if (!n.getMesh() || /_face_(normal|wrong)$/.test(n.getName())) continue;
      checked++;
      const tex = n.getMesh().listPrimitives().some((pr) => pr.getMaterial()?.getBaseColorTexture() || pr.getMaterial()?.getNormalTexture());
      if (tex) violations.push(`${n.getName()}: a body mesh with a texture map (only the heads carry maps)`);
    }
  }
  // monsters.json models -> characters.glb nodes with a presenter (anim.json monsterViews)
  const nodes = doc.getRoot().listNodes();
  const has = (n) => nodes.some((x) => x.getName() === n);
  const mv = cfg.anim.monsterViews;
  for (const [kind, def] of Object.entries(cfg.monsters)) {
    if (!def || typeof def !== 'object' || !def.model) continue;
    checked++;
    const node = mv.modelAlias[def.model] ?? def.model;
    if (!has(node)) violations.push(`monsters.json ${kind}.model ${def.model} -> ${node}: no such node in characters.glb`);
    else if (!mv.byModel[node]) violations.push(`monsters.json ${kind}.model ${node}: no presenter in anim.json monsterViews.byModel`);
  }
  // first-person arms
  let fpTris = 0;
  for (const side of ['R', 'L']) {
    const arm = nodes.find((x) => x.getName() === `CHR_fp_arm_${side}`);
    checked++;
    if (!arm) { violations.push(`CHR_fp_arm_${side} missing`); continue; }
    checked++;
    if (arm.getSkin() || descendants(arm).some((d) => d.getSkin())) violations.push(`CHR_fp_arm_${side} is skinned (must be a plain mesh)`);
    checked++;
    if (!arm.listChildren().some((c) => c.getName() === `ANCHOR_fp_hand_${side}`)) violations.push(`CHR_fp_arm_${side}: no ANCHOR_fp_hand_${side} child`);
    for (const n of [arm, ...descendants(arm)]) {
      const m = n.getMesh();
      if (m) for (const prim of m.listPrimitives()) { const idx = prim.getIndices(); fpTris += (idx ? idx.getCount() : prim.getAttribute('POSITION').getCount()) / 3; }
    }
  }
  checked++;
  if (fpTris > FP_BUDGET) violations.push(`first-person arms ${fpTris} triangles > ${FP_BUDGET}`);
  return { checked, violations, reports, fpTris, heads };
}

export function configs() {
  return {
    tuning: json('src/config/tuning.json'), monsters: json('src/config/monsters.json'),
    unlocks: json('src/config/unlocks.json'), rig: json('src/client/avatar/rig.json'),
    anim: json('src/client/avatar/anim.json'),
  };
}

export async function run() {
  const doc = await new NodeIO().read(GLB);
  const { checked, violations } = check(doc, configs());
  return { checked, violations };
}

/**
 * Planted: a vertex 5 cm under the floor, a renamed joint, a broken weight, a missing part, the survivor's armature
 * node lowered 5 cm (only visible through the joint matrices), a moved skinned mesh node, a suffixed material name,
 * the survivor's wrong face missing, the lady's head joint 4 cm high, a first-person anchor renamed, a monster model
 * that resolves to nothing; wave 4: the Clerk's naked-eye head without its normal map, the survivor's head without
 * UVs (TEXCOORD_0 dropped), the Clerk's camcorder head without its eyeball map. Must report all.
 */
export async function selftest() {
  const io = new NodeIO();
  const doc = await io.readBinary(await io.writeBinary(await io.read(GLB)));
  const root = doc.getRoot();
  const clerk = root.listNodes().find((n) => n.getName() === 'CHR_clerk');
  const sk = descendants(clerk).find((n) => n.getSkin());
  const prim = sk.getMesh().listPrimitives()[0];
  const pos = prim.getAttribute('POSITION');
  const e = [0, 0, 0];
  pos.getElement(0, e);
  pos.setElement(0, [e[0], -0.05, e[2]]);
  prim.getAttribute('WEIGHTS_0').setElement(1, [0.5, 0.2, 0, 0]);
  sk.getSkin().listJoints().find((j) => j.getName() === 'toe_L').setName('toe_left');
  root.listNodes().find((n) => n.getName() === 'CHR_survivor_part_scarf')?.setName('CHR_survivor_part_scarf_gone');
  const surv = root.listNodes().find((n) => n.getName() === 'CHR_survivor');
  const t = surv.getTranslation();
  surv.setTranslation([t[0], t[1] - 0.05, t[2]]);
  root.listNodes().find((n) => n.getName() === 'CHR_clerk_face_normal')?.setTranslation([0, 0.02, 0]);
  const m0 = sk.getMesh().listPrimitives()[0].getMaterial();
  m0?.setName(`${m0.getName()}.001`);
  // wave 2: the Guest's camcorder face gone, the lady's head joint moved up 4 cm (skeleton height), a first-person
  // anchor renamed, and a monster model pointing at a node that does not exist
  root.listNodes().find((n) => n.getName() === 'CHR_survivor_face_wrong')?.setName('CHR_survivor_face_gone');
  const lady = root.listNodes().find((n) => n.getName() === 'CHR_pool_lady');
  const ladyHead = lady && descendants(lady).find((n) => n.getName() === 'head');
  if (ladyHead) { const h = ladyHead.getTranslation(); ladyHead.setTranslation([h[0], h[1] + 0.04, h[2]]); }
  root.listNodes().find((n) => n.getName() === 'ANCHOR_fp_hand_L')?.setName('ANCHOR_fp_hand_left');
  // wave 4 heads
  const prims = (name) => { const n = root.listNodes().find((x) => x.getName() === name); return n ? [n, ...descendants(n)].flatMap((d) => d.getMesh()?.listPrimitives() ?? []) : []; };
  for (const pr of prims('CHR_clerk_face_normal')) { const m = pr.getMaterial(); if (m?.getName().startsWith('M_skin')) m.setNormalTexture(null); }
  for (const pr of prims('CHR_survivor_face_normal')) pr.setAttribute('TEXCOORD_0', null);
  for (const pr of prims('CHR_clerk_face_wrong')) { const m = pr.getMaterial(); if (m?.getName().startsWith('M_eyeball')) m.setBaseColorTexture(null); }
  for (const pr of prims('CHR_clerk_face_normal')) {   // (the survivor's wrong face is renamed away above)
    const tan = pr.getAttribute('TANGENT');
    if (tan) { const a = tan.getArray().slice(); a[0] = NaN; a[5] = 0; a[6] = 0; a[4] = 0; tan.setArray(a); }
  }
  const cfg = configs();
  cfg.monsters = { ...cfg.monsters, pool_lady: { ...cfg.monsters.pool_lady, model: 'CHR_pool_lady_gone' } };
  return check(doc, cfg);
}
