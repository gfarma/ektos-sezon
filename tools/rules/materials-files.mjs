// materials.json resolves: every material id used by props.json "mats" and by the kit/zone/character contract exists;
// every texture file it references exists at 1024 and 512 px as valid KTX2; every texture folder carries CREDITS.txt
// with a CC0 licence; the fallback 'color' agrees with the measured mean of the colour map x tint (two descriptions of
// one fact must not diverge). Owner: textures workstream.
import { existsSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, posix } from 'node:path';

export const name = 'materials: ids resolve, texture files present (1K + 512), CC0 credits, fallback colour';

// Ids required beyond props.json "mats": zone floor/wall/ceiling sets, kit material slots, characters.
export const CONTRACT_IDS = [
  'carpet_hotel', 'terrazzo', 'tile_bath_floor', 'concrete', 'parquet', 'wallpaper_stained', 'plaster_damp', 'tile_bath_wall',
  'paint_service', 'wood_wainscot', 'ceiling_tiles', 'plaster_ceiling', 'trim_wood', 'frame_door', 'glass_window', 'curtain',
  'brick', 'skin', 'uniform', 'cloth_jacket', 'denim',
];
const COLOR_TOLERANCE = 40; // max per-channel difference, 0..255 sRGB
const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

function lowName(file, suffix) { const d = file.lastIndexOf('.'); return file.slice(0, d) + suffix + file.slice(d); }
const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
function rgb(hex) { const n = parseInt(String(hex).replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

/**
 * Pure check. io = { isKtx2(path) -> boolean, exists(path) -> boolean, readText(path) -> string|null }.
 * Paths are relative to the textures root.
 */
export function check(cfg, propsCfg, manifest, io, contractIds = CONTRACT_IDS) {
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
    if (!m.maps) continue;
    for (const k of ['color', 'normal', 'orm']) {
      for (const f of [m.maps[k], lowName(m.maps[k], cfg.lowSuffix)]) {
        checked++;
        if (!io.exists(f)) violations.push(`${id}: missing texture file ${f}`);
        else if (!io.isKtx2(f) && f.endsWith('.ktx2')) violations.push(`${id}: ${f} is not a KTX2 file`);
      }
    }
    const dir = posix.dirname(m.maps.color);
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir).push(id);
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
    if (!credits) violations.push(`${dir}: no CREDITS.txt (used by ${ids.join(', ')})`);
    else if (!/licence: CC0/.test(credits)) violations.push(`${dir}: CREDITS.txt does not state a CC0 licence`);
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

export function run() {
  const cfg = JSON.parse(readFileSync('src/config/materials.json', 'utf8'));
  const props = JSON.parse(readFileSync('src/config/props.json', 'utf8'));
  const root = join('public', cfg.root);
  const mf = join(root, 'manifest.json');
  const manifest = existsSync(mf) ? JSON.parse(readFileSync(mf, 'utf8')) : null;
  return check(cfg, props, manifest, diskIO(root));
}

export function selftest() {
  // Planted: a required id missing, a texture file missing, a fallback colour far from its measured mean.
  const cfg = {
    lowSuffix: '_512',
    materials: {
      a: { source: {}, maps: { color: 'a/color.ktx2', normal: 'a/normal.ktx2', orm: 'a/orm.ktx2' }, color: '#ffffff', tint: '#ffffff', roughness: 1, metalness: 0 },
    },
  };
  const props = { props: { thing: { mats: ['a', 'not_defined'] } } };
  const manifest = { folders: { a: { meanColor: '#202020' } } };
  const present = new Set(['a/color.ktx2', 'a/color_512.ktx2', 'a/normal.ktx2', 'a/orm.ktx2', 'a/orm_512.ktx2']); // normal_512 missing
  return check(cfg, props, manifest, { exists: (f) => present.has(f), isKtx2: () => true, readText: () => 'licence: CC0 1.0' }, []);
}
