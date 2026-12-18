// Hide spots seen from the hidden player's eye (GAME.md §6: the eye defines a rule). For every props.json prop with a
// 'hide' block: rays from hide.eye in a cone around the view direction (prop +Z turned by hide.yaw; ±YAW_DEG, ±PITCH_DEG)
// are cast against the prop's own triangles in public/assets/models/props.glb (its PROP_* node and children: doors,
// drawers). At least MIN_OPEN of them must leave the prop within MAX_M: a hidden player sees out of the hiding place
// (measured broken before: the linen cart's eye inside the sack 0 %, the reception desk's eye facing the desk back 0 %).
// The exit point must also keep the generator's hideExitClearM from the prop's own collision boxes (else the generator
// can never place the prop: measured on the sauna bench, exit 0.30 m from its front). A prop whose GLB node is missing
// is listed as NOT EXERCISED for that prop (the others still count).
import { NodeIO } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import { existsSync, readFileSync } from 'node:fs';

export const name = 'level: hide spots see out (props.json hide blocks vs props.glb geometry)';
const YAW_DEG = 20, PITCH_DEG = 10, MAX_M = 1.5, N = 9;
/** Fraction of the central view the hiding prop may block at most: 1 - MIN_OPEN. Locker vents measured 0.30. */
export const MIN_OPEN = 0.25;
const GLB = 'public/assets/models/props.glb';
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const xf = (m, v) => [m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12], m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13], m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14]];

/** Triangles of every PROP_* root node, in the root's own frame. */
export async function propTriangles(path = GLB) {
  const doc = await new NodeIO().registerExtensions([KHRTextureBasisu]).read(path);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const out = new Map();
  for (const r of scene.listChildren()) {
    if (!r.getName().startsWith('PROP_')) continue;
    const tris = [];
    const walk = (n, m) => {
      const mesh = n.getMesh();
      if (mesh) for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute('POSITION');
        const idx = prim.getIndices();
        const cnt = idx ? idx.getCount() : pos.getCount();
        const el = [0, 0, 0];
        for (let i = 0; i + 2 < cnt; i += 3) {
          const t = [];
          for (let j = 0; j < 3; j++) { pos.getElement(idx ? idx.getScalar(i + j) : i + j, el); t.push(xf(m, el)); }
          tris.push(t);
        }
      }
      for (const c of n.listChildren()) walk(c, mul(m, c.getMatrix()));
    };
    walk(r, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    out.set(r.getName(), tris);
  }
  return out;
}

/** Möller–Trumbore: distance along the unit ray to the triangle, or Infinity. */
function rayTri(o, d, [a, b, c]) {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
  const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
  if (Math.abs(det) < 1e-12) return Infinity;
  const inv = 1 / det;
  const s = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
  const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) * inv;
  if (u < 0 || u > 1) return Infinity;
  const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
  const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) * inv;
  if (v < 0 || u + v > 1) return Infinity;
  const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * inv;
  return t > 1e-5 ? t : Infinity;
}

/** Fraction of the rays in the view cone that leave the prop's triangles within MAX_M. */
export function openFraction(tris, hide) {
  let open = 0, rays = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const yw = hide.yaw + (YAW_DEG * (2 * i / (N - 1) - 1)) * Math.PI / 180;
    const pt = (PITCH_DEG * (2 * j / (N - 1) - 1)) * Math.PI / 180;
    // the view looks along the prop's +Z turned by hide.yaw (object-yaw convention: forward = (sin, cos))
    const d = [Math.sin(yw) * Math.cos(pt), Math.sin(pt), Math.cos(yw) * Math.cos(pt)];
    rays++;
    let hit = false;
    for (const t of tris) if (rayTri(hide.eye, d, t) < MAX_M) { hit = true; break; }
    if (!hit) open++;
  }
  return { open: open / rays, rays };
}

/** XZ distance from a point to the prop's collision boxes (props.json col, else its size box by placement). */
function exitClearance(cfg, exit) {
  const [sx, sy, sz] = cfg.size;
  const boxes = cfg.col ?? [cfg.placement === 'wall' ? [-sx / 2, 0, 0, sx / 2, sy, sz] : [-sx / 2, 0, -sz / 2, sx / 2, sy, sz / 2]];
  let d = Infinity;
  for (const b of boxes) d = Math.min(d, Math.hypot(Math.max(b[0] - exit[0], 0, exit[0] - b[3]), Math.max(b[2] - exit[2], 0, exit[2] - b[5])));
  return d;
}

export function check({ props, floors, tris }) {
  const v = [];
  let checked = 0;
  const clearM = floors.floors.lobby.params.hideExitClearM;
  const rows = [];
  for (const [kind, cfg] of Object.entries(props.props)) {
    if (!cfg.hide) continue;
    checked++;
    const ec = exitClearance(cfg, cfg.hide.exit);
    if (!(ec >= clearM)) v.push(`${kind}: hide exit ${ec.toFixed(3)} m from its own collision box (need ≥ hideExitClearM ${clearM})`);
    const t = tris.get(cfg.node);
    if (!t) { rows.push(`${kind} NOT EXERCISED (no ${cfg.node} in props.glb)`); continue; }
    checked++;
    const { open } = openFraction(t, cfg.hide);
    rows.push(`${kind} ${(open * 100).toFixed(0)}%`);
    if (open < MIN_OPEN) v.push(`${kind}: from hide.eye [${cfg.hide.eye.join(', ')}] only ${(open * 100).toFixed(0)}% of the view (±${YAW_DEG}° x ±${PITCH_DEG}°, ${MAX_M} m) leaves the prop (need ≥ ${MIN_OPEN * 100}%)`);
  }
  return { checked, violations: v, rows };
}

async function load() {
  return { props: read('src/config/props.json'), floors: read('src/config/floors.json'), tris: existsSync(GLB) ? await propTriangles(GLB) : new Map() };
}

export async function run() {
  const d = await load();
  const r = check(d);
  console.log(`   hide views open: ${r.rows.join(', ')}`);
  return r;
}

/** Planted: the reception desk's eye back where it was measured broken (facing the desk back), the linen cart's eye
 *  back inside the sack, and the sauna bench's exit back at 0.9 m. All three must be caught. */
export async function selftest() {
  const d = await load();
  d.props.props.reception_desk.hide = { ...d.props.props.reception_desk.hide, eye: [0.6, 0.75, -0.55], yaw: 0 };
  d.props.props.linen_cart.hide = { ...d.props.props.linen_cart.hide, eye: [0, 0.72, 0] };
  d.props.props.sauna_bench.hide = { ...d.props.props.sauna_bench.hide, exit: [0, 0, 0.9] };
  const r = check(d);
  const caught = ['reception_desk', 'linen_cart', 'sauna_bench'].filter((k) => r.violations.some((x) => x.startsWith(k)));
  return { checked: r.checked, violations: caught.length === 3 ? r.violations : [] };
}
