// materials.json resolves: every material id used by props.json "mats" and by the kit/zone/character contract exists;
// every texture file it references exists at 1024 and 512 px as valid KTX2; every texture folder carries CREDITS.txt
// with a CC0 licence AND was built from the current materials.json parameters (CREDITS hash = parameter hash, so an
// edited process/source that was never rebuilt is caught); the fallback 'color' agrees with the measured mean of the
// colour map x tint (two descriptions of one fact must not diverge); scroll/macro fields are well-formed; materials on
// kit pieces that abut cell to cell tile seamlessly across the cell boundary (checkSeams).
// Owner: textures workstream.
import { existsSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

export const name = 'materials: ids resolve, texture files present (1K + 512), CC0 credits, built from current params, fallback colour, seamless across kit cells';

// Ids required beyond props.json "mats": zone floor/wall/ceiling sets, kit material slots, characters, M5 floors.
export const CONTRACT_IDS = [
  'carpet_hotel', 'terrazzo', 'tile_bath_floor', 'concrete', 'parquet', 'wallpaper_stained', 'plaster_damp', 'tile_bath_wall',
  'paint_service', 'wood_wainscot', 'ceiling_tiles', 'plaster_ceiling', 'trim_wood', 'frame_door', 'glass_window', 'curtain',
  'brick', 'skin', 'uniform', 'cloth_jacket', 'denim',
  // M5 (wave 2): basement, pool, penthouse surfaces and suite furniture; kit slots M_pool_water / M_pool_tile.
  'steel_kitchen', 'tile_kitchen', 'sauna_wood', 'wood_lacquer_black', 'ivory', 'velvet', 'pool_tile', 'pool_water',
  'wet_tile', 'marble_lux', 'wallpaper_lux', 'carpet_suite', 'concrete_wet',
];
const COLOR_TOLERANCE = 40; // max per-channel difference, 0..255 sRGB
const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

function lowName(file, suffix) { const d = file.lastIndexOf('.'); return file.slice(0, d) + suffix + file.slice(d); }
const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
function rgb(hex) { const n = parseInt(String(hex).replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
const isNumArr = (a, n) => Array.isArray(a) && a.length === n && a.every((v) => typeof v === 'number' && Number.isFinite(v));

/**
 * Pure check. io = { isKtx2(path) -> boolean, exists(path) -> boolean, readText(path) -> string|null }.
 * Paths are relative to the textures root. expectedHash(dir) -> parameter hash of the folder now (or null = skip).
 */
export function check(cfg, propsCfg, manifest, io, contractIds = CONTRACT_IDS, expectedHash = () => null) {
  const violations = [];
  let checked = 0;
  const mats = cfg.materials || {};
  const required = new Set(contractIds);
  for (const p of Object.values(propsCfg.props || {})) for (const m of p.mats || []) required.add(m);
  for (const id of [...required].sort()) { checked++; if (!mats[id]) violations.push(`material id "${id}" is required but missing from materials.json`); }
  const folders = new Map();
  for (const id of Object.keys(mats).sort()) {
    const m = mats[id];
    checked++;
    if (!m || typeof m.color !== 'string' || typeof m.roughness !== 'number' || typeof m.metalness !== 'number') {
      violations.push(`${id}: needs color, roughness, metalness`); continue;
    }
    if (m.scroll !== undefined && !isNumArr(m.scroll, 2)) violations.push(`${id}: scroll must be [u, v] metres per second`);
    if (m.macro !== undefined && !((isNumArr(m.macro, 3) || (isNumArr(m.macro, 4) && m.macro[3] > 0 && m.macro[3] < 1)) && m.macro[0] > 0 && m.macro[1] >= 0 && m.macro[1] <= 1 && m.macro[2] >= 0 && m.macro[2] <= 1)) {
      violations.push(`${id}: macro must be [periodM > 0, albedo 0..1, roughness 0..1(, patch threshold 0..1)]`);
    }
    if (!m.maps) continue;
    const kinds = Object.keys(m.maps);
    if (!kinds.length) { violations.push(`${id}: maps is empty (use null for scalar-only)`); continue; }
    for (const k of kinds) {
      for (const f of [m.maps[k], lowName(m.maps[k], cfg.lowSuffix)]) {
        checked++;
        if (!io.exists(f)) violations.push(`${id}: missing texture file ${f}`);
        else if (!io.isKtx2(f) && f.endsWith('.ktx2')) violations.push(`${id}: ${f} is not a KTX2 file`);
      }
    }
    const dir = posix.dirname(m.maps[kinds[0]]);
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir).push(id);
    if (!m.maps.color) continue; // no colour map: 'color' IS the albedo, nothing to compare
    const mean = manifest?.folders?.[dir]?.meanColor;
    checked++;
    if (!mean) violations.push(`${id}: no measured mean colour for folder ${dir} in manifest.json (run tools/fetch_textures.mjs)`);
    else {
      const t = rgb(m.tint ?? '#ffffff'), a = rgb(mean), want = a.map((v, i) => Math.round(255 * toSrgb(toLin(v / 255) * toLin(t[i] / 255))));
      const have = rgb(m.color);
      const d = Math.max(...have.map((v, i) => Math.abs(v - want[i])));
      if (d > COLOR_TOLERANCE) violations.push(`${id}: fallback color ${m.color} differs from mean x tint #${want.map((v) => v.toString(16).padStart(2, '0')).join('')} by ${d}`);
    }
  }
  for (const [dir, ids] of folders) {
    checked++;
    const credits = io.readText(`${dir}/CREDITS.txt`);
    if (!credits) { violations.push(`${dir}: no CREDITS.txt (used by ${ids.join(', ')})`); continue; }
    if (!/licence: CC0/.test(credits)) violations.push(`${dir}: CREDITS.txt does not state a CC0 licence`);
    const want = expectedHash(dir);
    if (want) {
      checked++;
      const built = /^hash:\s*(\w+)/m.exec(credits)?.[1] ?? null;
      if (built !== want) violations.push(`${dir}: built from other parameters than materials.json has now (CREDITS hash ${built}, now ${want}): re-run tools/fetch_textures.mjs`);
    }
  }
  return { checked, violations };
}

// Materials on kit pieces that abut cell to cell besides the zone floor/wall/ceiling sets: the pool basin floor and
// water plane, the pool-side coping lip (kit.json KIT_pool_basin / KIT_pool_side slot names M_<id>).
export const KIT_SEAM_IDS = { pool_tile: 'surface', pool_water: 'surface', marble_top: 'run' };

/**
 * Kit pieces carry piece-local metre UVs (u in [-cell/2, cell/2] on every piece), so a texture is continuous across
 * the boundary between two cells only if the UV jump (one cell) is a whole number of repeats: cell / tiling integral.
 * (A grid texture whose grout merely lines up is NOT enough: the boundary then falls mid-tile and cuts the content,
 * measured on ceiling_tiles; crop such a source to whole tiles instead, process.crop.) 'surface' uses (floor,
 * ceiling, pool) check both axes; 'run' uses (walls, trim, coping) check the axis along the wall (u, or v when the map
 * is rotated 90 / 270 degrees).
 */
export function checkSeams(cfg, floorsCfg, cell) {
  const violations = [];
  let checked = 0;
  const uses = new Map(); // id -> Set('surface' | 'run')
  const add = (id, use) => { if (typeof id !== 'string') return; if (!uses.has(id)) uses.set(id, new Set()); uses.get(id).add(use); };
  const walk = (o, key) => {
    if (!o || typeof o !== 'object') return;
    if (key === 'zones') for (const z of Object.values(o)) { if (z && typeof z === 'object') { add(z.floor, 'surface'); add(z.ceiling, 'surface'); add(z.wall, 'run'); } }
    for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(floorsCfg, '');
  add(floorsCfg?.kitSlots?.M_trim, 'run');
  for (const [id, use] of Object.entries(KIT_SEAM_IDS)) add(id, use);
  const whole = (x) => Math.round(x) >= 1 && Math.abs(x - Math.round(x)) < 1e-3;
  for (const [id, set] of [...uses].sort()) {
    const m = cfg.materials?.[id];
    if (!m || !m.maps) continue; // scalar: nothing to tear (missing ids are reported by check())
    const t = Array.isArray(m.tiling) ? m.tiling : [m.tiling, m.tiling];
    const rot = (((m.rotation ?? 0) % 180) + 180) % 180;
    const axes = new Set();
    if (set.has('surface')) { axes.add(0); axes.add(1); }
    if (set.has('run')) axes.add(rot === 90 ? 1 : 0);
    for (const a of axes) {
      checked++;
      if (!whole(cell / t[a])) violations.push(`${id}: tiling ${t[a]} m (${a ? 'v' : 'u'}) does not divide the ${cell} m kit cell: the texture tears at every cell boundary (${[...set].join('+')} use)`);
    }
  }
  return { checked, violations };
}

function diskIO(root) {
  return {
    exists: (f) => existsSync(join(root, f)),
    isKtx2: (f) => {
      const fd = openSync(join(root, f), 'r');
      const b = Buffer.alloc(12);
      readSync(fd, b, 0, 12, 0);
      closeSync(fd);
      return KTX2_MAGIC.every((v, i) => b[i] === v);
    },
    readText: (f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : null),
  };
}

export async function run() {
  const cfg = JSON.parse(readFileSync('src/config/materials.json', 'utf8'));
  const props = JSON.parse(readFileSync('src/config/props.json', 'utf8'));
  const root = join('public', cfg.root);
  const mf = join(root, 'manifest.json');
  const manifest = existsSync(mf) ? JSON.parse(readFileSync(mf, 'utf8')) : null;
  // Parameter hashes come from the tool itself (one definition of "what a folder is built from").
  const tool = await import(pathToFileURL(join(process.cwd(), 'tools/fetch_textures.mjs')).href);
  const { folders, errors } = tool.collectFolders(cfg);
  const r = check(cfg, props, manifest, diskIO(root), CONTRACT_IDS, (dir) => (folders.has(dir) ? tool.folderHash(folders.get(dir)) : null));
  for (const e of errors) r.violations.push(`materials.json: ${e}`);
  const floors = JSON.parse(readFileSync('src/config/floors.json', 'utf8'));
  const kit = JSON.parse(readFileSync('src/config/kit.json', 'utf8'));
  const s = checkSeams(cfg, floors, kit.cell);
  return { checked: r.checked + s.checked, violations: [...r.violations, ...s.violations] };
}

/**
 * Every planted violation must be caught ON ITS OWN; if any one is missed the selftest returns no violations, so the
 * runner reports it as a rule that cannot fail.
 */
export function selftest() {
  const base = () => ({
    lowSuffix: '_512',
    materials: {
      a: { source: {}, maps: { color: 'a/color.ktx2', normal: 'a/normal.ktx2', orm: 'a/orm.ktx2' }, color: '#202020', tint: '#ffffff', roughness: 1, metalness: 0 },
      w: { source: {}, maps: { normal: 'w/normal.ktx2' }, color: '#123430', roughness: 0.1, metalness: 0, scroll: [0.1, 0.0], macro: [3, 0.1, 0.1] },
    },
  });
  const files = ['a/color.ktx2', 'a/color_512.ktx2', 'a/normal.ktx2', 'a/normal_512.ktx2', 'a/orm.ktx2', 'a/orm_512.ktx2', 'w/normal.ktx2', 'w/normal_512.ktx2'];
  const credits = 'licence: CC0 1.0\nhash: h1\n';
  const okIO = (present = new Set(files), text = () => credits) => ({ exists: (f) => present.has(f), isKtx2: () => true, readText: text });
  const manifest = { folders: { a: { meanColor: '#202020' } } };
  const hashes = (dir) => ({ a: 'h1', w: 'h1' })[dir];
  const clean = check(base(), { props: {} }, manifest, okIO(), [], hashes);
  if (clean.violations.length) return { checked: clean.checked, violations: [] }; // the clean fixture must pass
  const plants = {
    'required id missing': () => check(base(), { props: { thing: { mats: ['a', 'not_defined'] } } }, manifest, okIO(), [], hashes),
    'file missing': () => check(base(), { props: {} }, manifest, okIO(new Set(files.filter((f) => f !== 'a/normal_512.ktx2'))), [], hashes),
    'normal-only file missing': () => check(base(), { props: {} }, manifest, okIO(new Set(files.filter((f) => f !== 'w/normal_512.ktx2'))), [], hashes),
    'fallback colour drift': () => { const c = base(); c.materials.a.color = '#ffffff'; return check(c, { props: {} }, manifest, okIO(), [], hashes); },
    'no CC0 credits': () => check(base(), { props: {} }, manifest, okIO(undefined, () => 'licence: CC-BY-NC\nhash: h1\n'), [], hashes),
    'stale folder': () => check(base(), { props: {} }, manifest, okIO(), [], (dir) => (dir === 'a' ? 'h2' : 'h1')),
    'bad scroll': () => { const c = base(); c.materials.w.scroll = [0.1]; return check(c, { props: {} }, manifest, okIO(), [], hashes); },
    'bad macro': () => { const c = base(); c.materials.w.macro = [0, 0.1, 0.1]; return check(c, { props: {} }, manifest, okIO(), [], hashes); },
    'bad macro patch': () => { const c = base(); c.materials.w.macro = [3, 0.1, 0.1, 1.5]; return check(c, { props: {} }, manifest, okIO(), [], hashes); },
    // seams: a zone floor at 2.4 m tears on a 2.5 m cell; a wall whose along-wall axis tears (rotated map: v runs along)
    'seam floor': () => { const c = base(); c.materials.a.tiling = 2.4; return checkSeams(c, { zones: { z: { floor: 'a' } } }, 2.5); },
    'seam rotated wall': () => { const c = base(); c.materials.a.tiling = [1.25, 1.3]; c.materials.a.rotation = 90; return checkSeams(c, { zones: { z: { wall: 'a' } } }, 2.5); },
    'seam grid only': () => { const c = base(); c.materials.a.tiling = 3.75; return checkSeams(c, { zones: { z: { ceiling: 'a' } } }, 2.5); },
  };
  // and the seam check must pass the cases it should pass (divides; 2.5/3 to 6 decimals; wall v is free)
  for (const [t, use] of [[1.25, 'floor'], [0.833333, 'ceiling'], [[0.833333, 1.264], 'wall']]) {
    const c = base(); c.materials.a.tiling = t;
    const r = checkSeams(c, { zones: { z: { [use]: 'a' } } }, 2.5);
    if (r.violations.length || r.checked === 0) return { checked: clean.checked, violations: [] };
  }
  const violations = [];
  let checked = clean.checked;
  for (const [label, run1] of Object.entries(plants)) {
    const r = run1();
    checked += r.checked;
    if (r.violations.length === 0) return { checked, violations: [] }; // a plant slipped through: the rule is broken
    violations.push(`[${label}] ${r.violations[0]}`);
  }
  return { checked, violations };
}
