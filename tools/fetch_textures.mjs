#!/usr/bin/env node
// Texture pipeline for src/config/materials.json.
//
// For every texture folder referenced by a material's "maps" it downloads the CC0 source set (ambientCG zip or
// Poly Haven files) or runs a procedural generator (source.site "generated", e.g. "ripples"), builds the maps the
// folder's materials list (color = albedo, normal = OpenGL convention, orm = AO in R, roughness in G, metalness in B),
// applies the folder's "process" ops (crop, modulate, contrast, duotone, stripes, stains incl. stain roughness), encodes KTX2
// (Basis ETC1S for color/orm, UASTC + zstd for normal) at 1024 px and 512 px (suffix _512), and writes
//   public/assets/textures/<folder>/{color,normal,orm}[_512].ktx2 + CREDITS.txt   (only the kinds the folder uses)
//   public/assets/textures/manifest.json          (machine-readable: hash, files, bytes, mean colour per folder)
//   docs/licenses/textures.md                     (licence table, rewritten after every folder)
//   public/libs/basis/basis_transcoder.{js,wasm}  (copied from three, needed by KTX2Loader at runtime)
//
// Idempotent: a folder whose CREDITS hash matches its parameters and whose six files exist is skipped.
// Downloads are cached in $TEXTURE_CACHE (default: <os tmp>/ektos-sezon-textures).
// Fails loudly: any failed download/encode -> FETCH_TEXTURES=FAIL and exit 1. Success prints FETCH_TEXTURES=OK.
//
// Usage: node tools/fetch_textures.mjs [--check] [--force=<folder|all>] [--only=<folder,...>]
//   --check   no network, no writes: verify every material resolves (all files present, valid KTX2), that every
//             folder was built from its CURRENT materials.json parameters (CREDITS hash = parameter hash; a stale
//             folder means a source/process edit that was never rebuilt), and print sizes + GPU estimate.
//             Prints CHECK_TEXTURES=OK|FAIL.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const ROOT = process.cwd();
const CONFIG = join(ROOT, 'src/config/materials.json');
const LICENSES = join(ROOT, 'docs/licenses/textures.md');
const BASIS_SRC = join(ROOT, 'node_modules/three/examples/jsm/libs/basis');
const BASIS_DST = join(ROOT, 'public/libs/basis');
const CACHE = process.env.TEXTURE_CACHE || join(tmpdir(), 'ektos-sezon-textures');
const SIZES = [1024, 512];
// Bump when the processing/encoding code changes so every folder is rebuilt.
const PIPELINE_VERSION = 3;
// Bump when a procedural generator changes (only folders with source.site "generated" are rebuilt).
const GENERATOR_VERSION = 1;
const KINDS = ['color', 'normal', 'orm'];
const SITES = ['ambientcg', 'polyhaven', 'generated'];
const ENCODE = {
  color: { isUASTC: false, isPerceptual: true, isSetKTX2SRGBTransferFunc: true, qualityLevel: 200, compressionLevel: 2 },
  orm: { isUASTC: false, isPerceptual: false, isSetKTX2SRGBTransferFunc: false, qualityLevel: 220, compressionLevel: 2 },
  normal: { isUASTC: true, isPerceptual: false, isSetKTX2SRGBTransferFunc: false, isNormalMap: true, needSupercompression: true,
    uastcLDRQualityLevel: 2, enableRDO: true, rdoQualityLevel: 1.0 },
};

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const FORCE = (args.find((a) => a.startsWith('--force=')) || '').slice(8);
const ONLY = (args.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);

function fail(msg) {
  console.error(`ERROR ${msg}`);
  console.log(CHECK ? 'CHECK_TEXTURES=FAIL' : 'FETCH_TEXTURES=FAIL');
  process.exit(1);
}

// ---------------------------------------------------------------- config -> folders

export function loadConfig(path = CONFIG) {
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  if (!cfg.materials || typeof cfg.root !== 'string' || typeof cfg.lowSuffix !== 'string') throw new Error('materials.json: missing materials/root/lowSuffix');
  return cfg;
}

export function lowName(file, suffix) {
  const dot = file.lastIndexOf('.');
  return file.slice(0, dot) + suffix + file.slice(dot);
}

/** Group materials by texture folder and validate the sharing rules. Returns { folders: Map, errors: [] }. */
export function collectFolders(cfg) {
  const folders = new Map();
  const errors = [];
  for (const id of Object.keys(cfg.materials).sort()) {
    const m = cfg.materials[id];
    if (!m || typeof m !== 'object') { errors.push(`${id}: not an object`); continue; }
    if ((m.source === null) !== (m.maps === null)) { errors.push(`${id}: source and maps must both be null or both set`); continue; }
    if (!m.maps) continue;
    const kinds = Object.keys(m.maps);
    if (!kinds.length || kinds.some((k) => !KINDS.includes(k) || typeof m.maps[k] !== 'string')) {
      errors.push(`${id}: maps needs one or more of color, normal, orm as file paths`); continue;
    }
    const badName = kinds.find((k) => posix.basename(m.maps[k]) !== `${k}.ktx2`);
    if (badName) { errors.push(`${id}: maps.${badName} must be <folder>/${badName}.ktx2 (the name the tool writes)`); continue; }
    const files = kinds.map((k) => m.maps[k]);
    const dirs = new Set(files.map((f) => posix.dirname(f)));
    if (dirs.size !== 1) { errors.push(`${id}: maps must share one folder`); continue; }
    const dir = [...dirs][0];
    if (!SITES.includes(m.source.site)) { errors.push(`${id}: unknown site ${m.source.site}`); continue; }
    if (m.source.site === 'generated' && !GENERATORS[m.source.id]) { errors.push(`${id}: unknown generator ${m.source.id}`); continue; }
    let f = folders.get(dir);
    if (!f) { f = { dir, source: m.source, process: null, materials: [], files: new Set(), kinds: new Set() }; folders.set(dir, f); }
    for (const k of kinds) f.kinds.add(k);
    if (f.source.site !== m.source.site || f.source.id !== m.source.id) errors.push(`${id}: folder ${dir} already sourced from ${f.source.site}:${f.source.id}`);
    if (m.process) {
      if (f.process && JSON.stringify(f.process) !== JSON.stringify(m.process)) errors.push(`${id}: conflicting process for folder ${dir}`);
      f.process = m.process;
    }
    f.materials.push(id);
    for (const file of files) { f.files.add(file); f.files.add(lowName(file, cfg.lowSuffix)); }
  }
  return { folders, errors };
}

/** Parameter hash of a folder (written to CREDITS.txt and manifest.json). A folder with all three kinds from a
 * downloaded source hashes exactly as in pipeline v3, so adding fields here does not rebuild existing folders. */
export function folderHash(f) {
  const kinds = KINDS.filter((k) => f.kinds.has(k));
  return createHash('sha256').update(JSON.stringify({
    v: PIPELINE_VERSION, s: f.source.site, id: f.source.id, p: f.process, e: ENCODE, sizes: SIZES,
    ...(kinds.length < KINDS.length ? { k: kinds } : {}),
    ...(f.source.site === 'generated' ? { g: GENERATOR_VERSION } : {}),
  })).digest('hex').slice(0, 16);
}

/** CREDITS.txt "hash:" of a built folder, or null. */
export function builtHash(outRoot, dir) {
  const p = join(outRoot, dir, 'CREDITS.txt');
  if (!existsSync(p)) return null;
  const m = /^hash:\s*(\w+)/m.exec(readFileSync(p, 'utf8'));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- KTX2 header (sizes, GPU estimate)

const KTX2_MAGIC = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
export function ktx2Info(buf) {
  if (buf.length < 80 || !buf.subarray(0, 12).equals(KTX2_MAGIC)) return null;
  const w = buf.readUInt32LE(20), h = buf.readUInt32LE(24), levels = Math.max(1, buf.readUInt32LE(40)), scheme = buf.readUInt32LE(44);
  // GPU bytes after transcoding to an 8 bpp block format (BC7 / ASTC 4x4; desktop Chrome picks BC7 for ETC1S and UASTC).
  let gpu = 0;
  for (let l = 0; l < levels; l++) gpu += Math.ceil(Math.max(1, w >> l) / 4) * Math.ceil(Math.max(1, h >> l) / 4) * 16;
  return { w, h, levels, scheme, gpu };
}

// ---------------------------------------------------------------- report / check

function report(cfg, folders, outRoot) {
  let expected = 0, present = 0;
  const missing = [];
  const totals = { disk1k: 0, disk512: 0, gpu1k: 0, gpu512: 0 };
  for (const f of folders.values()) {
    for (const file of [...f.files].sort()) {
      expected++;
      const p = join(outRoot, file);
      if (!existsSync(p)) { missing.push(file); continue; }
      const buf = readFileSync(p);
      const info = ktx2Info(buf);
      if (!info) { missing.push(`${file} (not KTX2)`); continue; }
      present++;
      const low = file.includes(cfg.lowSuffix + '.');
      totals[low ? 'disk512' : 'disk1k'] += buf.length;
      totals[low ? 'gpu512' : 'gpu1k'] += info.gpu;
    }
  }
  const ids = Object.keys(cfg.materials);
  const textured = ids.filter((id) => cfg.materials[id].maps);
  const resolved = textured.filter((id) => Object.values(cfg.materials[id].maps).every((file) =>
    existsSync(join(outRoot, file)) && existsSync(join(outRoot, lowName(file, cfg.lowSuffix)))));
  // Built from the current parameters? (CREDITS hash written at build time vs the hash of materials.json now.)
  const stale = [];
  for (const f of folders.values()) {
    const built = builtHash(outRoot, f.dir), want = folderHash(f);
    if (built !== want) stale.push(`${f.dir} (built ${built ?? 'never'}, materials.json now ${want})`);
  }
  const MB = (b) => (b / 1048576).toFixed(1);
  console.log(`materials: ${ids.length} ids, ${textured.length} textured, ${ids.length - textured.length} scalar-only; ` +
    `textured resolved ${resolved.length}/${textured.length}`);
  console.log(`texture folders: ${folders.size}; files present ${present}/${expected}; built from current parameters ${folders.size - stale.length}/${folders.size}`);
  console.log(`disk: 1K ${MB(totals.disk1k)} MB + 512 ${MB(totals.disk512)} MB = ${MB(totals.disk1k + totals.disk512)} MB`);
  console.log(`GPU estimate (8 bpp BC7/ASTC incl. mips, every folder resident): 1K ${MB(totals.gpu1k)} MB, 512 ${MB(totals.gpu512)} MB ` +
    `(uncompressed RGBA8 would be ${MB(totals.gpu1k * 4)} MB)`);
  for (const m of missing) console.log(`MISSING ${m}`);
  for (const s of stale) console.log(`STALE ${s}`);
  return { expected, present, missing, stale, totals, resolved: resolved.length, textured: textured.length };
}

// ---------------------------------------------------------------- network

/** First bytes of the file types we accept, so an HTML error page is never cached as an asset. */
function looksValid(dest, buf) {
  if (dest.endsWith('.zip')) return buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (/\.jpe?g$/i.test(dest)) return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
  if (dest.endsWith('.png')) return buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
  return buf.length > 0;
}

async function download(url, dest) {
  if (existsSync(dest) && statSync(dest).size > 0 && looksValid(dest, readFileSync(dest))) return readFileSync(dest);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'texture-fetch/1.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!looksValid(dest, buf)) throw new Error(`unexpected content (${buf.length} bytes, ${res.headers.get('content-type')})`);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buf);
      return buf;
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1000 * attempt)); }
  }
  throw new Error(`download failed ${url}: ${lastErr?.message}`);
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'texture-fetch/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** Minimal zip reader (stored + deflate) -> Map<name, Buffer>. */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const lNameLen = buf.readUInt16LE(local + 26), lExtraLen = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lNameLen + lExtraLen, local + 30 + lNameLen + lExtraLen + csize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, inflateRawSync(data));
    else throw new Error(`zip method ${method} unsupported (${name})`);
  }
  return out;
}

/** Fetch the source maps of one folder. Returns { color, normal, rough, ao, metal, arm, author, page } as image buffers. */
async function fetchSource(src) {
  if (src.site === 'generated') {
    return { generated: src.id, author: 'EKTOS SEZON (procedural, tools/fetch_textures.mjs)', page: 'tools/fetch_textures.mjs', download: `generated:${src.id}` };
  }
  const dir = join(CACHE, src.site, src.id);
  mkdirSync(dir, { recursive: true });
  if (src.site === 'ambientcg') {
    const zipName = `${src.id}_1K-JPG.zip`;
    const zip = await download(`https://ambientcg.com/get?file=${zipName}`, join(dir, zipName));
    const files = unzip(zip);
    const pick = (re) => { for (const [name, b] of files) if (re.test(name)) return b; return null; };
    const r = {
      color: pick(/_Color\.(jpe?g|png)$/i), normal: pick(/_NormalGL\.(jpe?g|png)$/i), rough: pick(/_Roughness\.(jpe?g|png)$/i),
      ao: pick(/_AmbientOcclusion\.(jpe?g|png)$/i), metal: pick(/_Metalness\.(jpe?g|png)$/i), arm: null,
      author: 'Lennart Demes (ambientCG)', page: `https://ambientcg.com/a/${src.id}`, download: `https://ambientcg.com/get?file=${zipName}`,
    };
    if (!r.color || !r.normal) throw new Error(`${src.id}: zip lacks Color or NormalGL (${[...files.keys()].join(', ')})`);
    return r;
  }
  // Poly Haven
  const infoPath = join(dir, 'info.json'), filesPath = join(dir, 'files.json');
  const info = existsSync(infoPath) ? JSON.parse(readFileSync(infoPath, 'utf8')) : await getJson(`https://api.polyhaven.com/info/${src.id}`);
  const fl = existsSync(filesPath) ? JSON.parse(readFileSync(filesPath, 'utf8')) : await getJson(`https://api.polyhaven.com/files/${src.id}`);
  writeFileSync(infoPath, JSON.stringify(info)); writeFileSync(filesPath, JSON.stringify(fl));
  const url = (key) => fl[key]?.['1k']?.jpg?.url;
  const need = { color: url('Diffuse'), normal: url('nor_gl'), arm: url('arm') };
  for (const [k, u] of Object.entries(need)) if (!u) throw new Error(`${src.id}: Poly Haven has no 1k jpg for ${k}`);
  const r = { rough: null, ao: null, metal: null, author: Object.keys(info.authors || {}).join(', ') || 'Poly Haven', page: `https://polyhaven.com/a/${src.id}`, download: need.color };
  for (const [k, u] of Object.entries(need)) r[k] = await download(u, join(dir, posix.basename(new URL(u).pathname)));
  return r;
}

// ---------------------------------------------------------------- image processing

let sharpMod = null;
async function sharp() { if (!sharpMod) sharpMod = (await import('sharp')).default; return sharpMod; }

/** Decode any image buffer to raw RGB at size x size (stretched: tiling [u,v] in materials.json undoes the aspect). */
async function rawRGB(buf, size) {
  const s = await sharp();
  const { data } = await s(buf).removeAlpha().resize(size, size, { fit: 'fill', kernel: 'lanczos3' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  if (data.length !== size * size * 3) throw new Error(`unexpected raw size ${data.length}`);
  return data;
}
async function rawGrey(buf, size) {
  const s = await sharp();
  const { data } = await s(buf).removeAlpha().resize(size, size, { fit: 'fill', kernel: 'lanczos3' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  if (data.length === size * size) return data;
  const out = Buffer.alloc(size * size); // greyscale may still be 3 channels on some inputs
  const ch = data.length / (size * size);
  for (let i = 0; i < size * size; i++) out[i] = data[i * ch];
  return out;
}

function hexRGB(hex) { const n = parseInt(hex.replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

/** Deterministic hash -> [0,1). */
function hash01(seed, x, y) {
  let h = (seed * 374761393 + x * 668265263 + y * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
/** Tileable fbm value noise on the unit square (period 1 in u and v). */
function makeNoise(seed, cells, octaves = 5) {
  return (u, v) => {
    let sum = 0, amp = 1, norm = 0;
    for (let o = 0; o < octaves; o++) {
      const g = cells << o;
      const fx = u * g, fy = v * g;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      let tx = fx - ix, ty = fy - iy;
      tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty);
      const x0 = ((ix % g) + g) % g, y0 = ((iy % g) + g) % g, x1 = (x0 + 1) % g, y1 = (y0 + 1) % g;
      const s = seed + o * 1013;
      const a = hash01(s, x0, y0), b = hash01(s, x1, y0), c = hash01(s, x0, y1), d = hash01(s, x1, y1);
      sum += amp * ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty);
      norm += amp; amp *= 0.5;
    }
    return sum / norm;
  };
}
const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/**
 * Recolour by luminance: the [range] quantiles of luminance map to 0..1, then (after ^gamma) onto the gradient
 * dark -> (mid) -> light, in sRGB. Turns any pattern into a chosen colourway (a damask, a carpet) without a new source.
 */
function applyDuotone(rgb, size, d) {
  const n = size * size;
  const L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2];
  const sorted = Float32Array.from(L).sort();
  const [q0, q1] = d.range ?? [0.02, 0.98];
  const lo = sorted[Math.floor(q0 * (n - 1))], hi = sorted[Math.floor(q1 * (n - 1))];
  const stops = [d.dark, ...(d.mid ? [d.mid] : []), d.light].map(hexRGB);
  const gamma = d.gamma ?? 1;
  for (let i = 0; i < n; i++) {
    let t = Math.min(1, Math.max(0, (L[i] - lo) / Math.max(1e-6, hi - lo)));
    t = t ** gamma;
    const seg = Math.min(stops.length - 2, Math.floor(t * (stops.length - 1)));
    const u = t * (stops.length - 1) - seg;
    for (let ch = 0; ch < 3; ch++) rgb[i * 3 + ch] = Math.round(stops[seg][ch] * (1 - u) + stops[seg + 1][ch] * u);
  }
}

/**
 * Colour ops in sRGB 8-bit space, in place. Order: duotone, stripes, stains (modulate/contrast run in sharp before).
 * Returns the stain coverage mask (0..1 per pixel) when stains ran, so the ORM pass can use it (stains.roughness).
 */
function applyColourOps(rgb, size, proc) {
  let stainMask = null;
  if (proc?.duotone) applyDuotone(rgb, size, proc.duotone);
  if (proc?.stripes) {
    const { count, contrast } = proc.stripes;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const s = ((x + 0.5) / size * count) % 1;
      const band = smooth(0.0, 0.03, s) - smooth(0.42, 0.45, s);
      const line = Math.exp(-(((s - 0.47) / 0.008) ** 2));
      const k = 1 - contrast * band - contrast * 0.8 * line;
      const i = (y * size + x) * 3;
      rgb[i] = Math.round(rgb[i] * k); rgb[i + 1] = Math.round(rgb[i + 1] * k); rgb[i + 2] = Math.round(rgb[i + 2] * k);
    }
  }
  if (proc?.stains) {
    const { seed, cells, coverage, strength, color, rim } = proc.stains;
    const noise = makeNoise(seed, cells);
    const detail = makeNoise(seed + 77, cells * 4, 3);
    const n = new Float32Array(size * size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) n[y * size + x] = noise((x + 0.5) / size, (y + 0.5) / size);
    // Threshold from the coverage quantile, so 'coverage' is the stained fraction of the texture.
    const sorted = Float32Array.from(n).sort();
    const t = sorted[Math.min(sorted.length - 1, Math.floor((1 - coverage) * sorted.length))];
    const c = hexRGB(color).map((v) => v / 255);
    stainMask = new Float32Array(size * size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x, v = n[i];
      const inside = smooth(t, t + 0.05, v) * (0.75 + 0.5 * detail((x + 0.5) / size, (y + 0.5) / size));
      const edge = Math.exp(-(((v - t - 0.004) / 0.01) ** 2)) * rim;
      stainMask[i] = Math.min(1, inside);
      for (let ch = 0; ch < 3; ch++) {
        const mInside = 1 - strength * Math.min(1, inside) * (1 - c[ch]);
        const mEdge = 1 - edge * (1 - c[ch] * 0.6);
        rgb[i * 3 + ch] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + ch] * mInside * mEdge)));
      }
    }
  }
  return stainMask;
}

// ---------------------------------------------------------------- procedural generators (source.site "generated")

/**
 * "ripples": a tileable water-ripple normal map (OpenGL convention, +G = image up, like every NormalGL source).
 * Height = sum of sines with INTEGER wave vectors (kx, ky) cycles per tile, so the map tiles exactly and can be
 * scrolled (texture offset) without a seam. Amplitude ~ |k|^-power; the gradient is scaled so its RMS equals 'slope'.
 * Params (process.ripples): seed, waves, kMin, kMax, power, slope.
 */
function genRipples(proc, S) {
  const { seed = 1, waves = 40, kMin = 2, kMax = 14, power = 1.6, slope = 0.3 } = proc?.ripples ?? {};
  const list = [];
  for (let tries = 1; list.length < waves && tries < waves * 100; tries++) {
    const a = hash01(seed, tries, 1) * 2 * Math.PI;
    const r = kMin + (kMax - kMin) * hash01(seed, tries, 2);
    const kx = Math.round(r * Math.cos(a)), ky = Math.round(r * Math.sin(a));
    const k = Math.hypot(kx, ky);
    if (k < kMin || k > kMax || list.some((w) => w.kx === kx && w.ky === ky)) continue;
    list.push({ kx, ky, amp: k ** -power, phase: hash01(seed, tries, 3) * 2 * Math.PI });
  }
  if (list.length < waves) throw new Error(`ripples: only ${list.length}/${waves} distinct wave vectors in k ${kMin}..${kMax}`);
  const gx = new Float32Array(S * S), gy = new Float32Array(S * S);
  // Separable evaluation: sin/cos of (2 pi kx u + phase) per column and (2 pi ky v) per row, combined per pixel.
  const TAU = 2 * Math.PI;
  for (const w of list) {
    const cu = new Float32Array(S), su = new Float32Array(S), cv = new Float32Array(S), sv = new Float32Array(S);
    for (let i = 0; i < S; i++) {
      const pu = TAU * w.kx * (i + 0.5) / S + w.phase, pv = TAU * w.ky * (i + 0.5) / S;
      cu[i] = Math.cos(pu); su[i] = Math.sin(pu); cv[i] = Math.cos(pv); sv[i] = Math.sin(pv);
    }
    const ax = w.amp * TAU * w.kx, ay = w.amp * TAU * w.ky;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const c = cu[x] * cv[y] - su[x] * sv[y]; // cos(pu + pv): d/du and d/dv of sin(pu + pv)
      gx[y * S + x] += ax * c; gy[y * S + x] += ay * c;
    }
  }
  let ss = 0;
  for (let i = 0; i < S * S; i++) ss += gx[i] * gx[i] + gy[i] * gy[i];
  const scale = slope / Math.sqrt(ss / (S * S));
  const normal = Buffer.alloc(S * S * 3);
  for (let i = 0; i < S * S; i++) {
    // v runs image-down; OpenGL normal Y is image-up: n = (-dh/du, +dh/dv, 1) (same as tools' calibration domes).
    const nx = -gx[i] * scale, ny = gy[i] * scale, len = Math.hypot(nx, ny, 1);
    normal[i * 3] = Math.round((nx / len + 1) * 127.5);
    normal[i * 3 + 1] = Math.round((ny / len + 1) * 127.5);
    normal[i * 3 + 2] = Math.round((1 / len + 1) * 127.5);
  }
  return { normal, notes: { waves: list.length }, waves: list };
}

const GENERATORS = { ripples: genRipples };

function renormalize(rgb) {
  for (let i = 0; i < rgb.length; i += 3) {
    let x = rgb[i] / 127.5 - 1, y = rgb[i + 1] / 127.5 - 1, z = Math.max(0, rgb[i + 2] / 127.5 - 1);
    const len = Math.hypot(x, y, z);
    if (len < 1e-4) { x = 0; y = 0; z = 1; } else { x /= len; y /= len; z /= len; }
    rgb[i] = Math.round((x + 1) * 127.5); rgb[i + 1] = Math.round((y + 1) * 127.5); rgb[i + 2] = Math.round((z + 1) * 127.5);
  }
}

function meanHex(rgb) {
  let r = 0, g = 0, b = 0;
  const n = rgb.length / 3;
  for (let i = 0; i < rgb.length; i += 3) { r += rgb[i]; g += rgb[i + 1]; b += rgb[i + 2]; }
  return '#' + [r, g, b].map((v) => Math.round(v / n).toString(16).padStart(2, '0')).join('');
}

let encoderMod = null;
async function encodeKTX2(rgb, size, opts) {
  if (!encoderMod) encoderMod = await import('ktx2-encoder');
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) { rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255; }
  // The Basis WASM prints progress to stdout regardless of enableDebug; mute it for the call.
  const log = console.log, write = process.stdout.write.bind(process.stdout);
  console.log = () => {}; process.stdout.write = () => true;
  try {
    const out = await encoderMod.encodeToKTX2(new Uint8Array(1), {
      ...opts, generateMipmap: true, isKTX2File: true, enableDebug: false, isYFlip: false,
      imageDecoder: async () => ({ width: size, height: size, data: rgba }),
    });
    return Buffer.from(out);
  } finally { console.log = log; process.stdout.write = write; }
}

/**
 * process.crop = [u0, v0, u1, v1] (fractions of the source): every source map is cut to that window before anything
 * else. Use it ONLY along the source's own period lines (e.g. 4 x 4 of a 6 x 6 tile grid, cut at grout lines), so the
 * cropped texture still tiles; that lets a grid texture keep its real tile size while its repeat divides the kit cell.
 */
async function cropSource(src, crop) {
  const s = await sharp();
  const [u0, v0, u1, v1] = crop;
  const out = { ...src };
  for (const k of ['color', 'normal', 'rough', 'ao', 'metal', 'arm']) {
    if (!src[k]) continue;
    const { width: w, height: h } = await s(src[k]).metadata();
    const left = Math.round(u0 * w), top = Math.round(v0 * h);
    out[k] = await s(src[k]).extract({ left, top, width: Math.round(u1 * w) - left, height: Math.round(v1 * h) - top }).png().toBuffer();
  }
  return out;
}

/** Build the processed raw maps at 1024 from the source buffers (or a generator). */
async function buildMaps(src, proc) {
  const S = 1024, s = await sharp();
  if (src.generated) return GENERATORS[src.generated](proc, S);
  if (proc?.crop) src = await cropSource(src, proc.crop);
  let colorBuf = src.color;
  if (proc?.modulate) colorBuf = await s(colorBuf).modulate(proc.modulate).toBuffer();
  if (proc?.contrast) colorBuf = await s(colorBuf).linear(proc.contrast, 128 * (1 - proc.contrast)).toBuffer();
  const color = await rawRGB(colorBuf, S);
  const stainMask = applyColourOps(color, S, proc);
  const normal = await rawRGB(src.normal, S);
  renormalize(normal);
  const orm = Buffer.alloc(S * S * 3);
  if (src.arm) {
    const arm = await rawRGB(src.arm, S);
    arm.copy(orm);
  } else {
    const ao = src.ao ? await rawGrey(src.ao, S) : null;
    const rough = src.rough ? await rawGrey(src.rough, S) : null;
    const metal = src.metal ? await rawGrey(src.metal, S) : null;
    for (let i = 0; i < S * S; i++) {
      orm[i * 3] = ao ? ao[i] : 255;
      orm[i * 3 + 1] = rough ? rough[i] : 255;
      orm[i * 3 + 2] = metal ? metal[i] : 255; // no metalness map: the material's scalar metalness decides (x 1.0)
    }
  }
  // Damp stains are smoother than the dry surface: roughness (G) x (1 - stains.roughness x coverage).
  const sr = proc?.stains?.roughness ?? 0;
  if (stainMask && sr > 0) for (let i = 0; i < S * S; i++) orm[i * 3 + 1] = Math.round(orm[i * 3 + 1] * (1 - sr * stainMask[i]));
  return { color, normal, orm, notes: { ao: !!(src.arm || src.ao), rough: !!(src.arm || src.rough), metal: !!(src.arm || src.metal) } };
}

async function downscale(rgb, from, to) {
  const s = await sharp();
  return s(Buffer.from(rgb), { raw: { width: from, height: from, channels: 3 } }).resize(to, to, { kernel: 'lanczos3' }).raw().toBuffer();
}

// ---------------------------------------------------------------- outputs

function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Write only when the content changes, so an up-to-date re-run touches nothing. */
function writeIfChanged(path, text) {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return false;
  writeFileSync(path, text);
  return true;
}

function readCredits(dirPath) {
  const p = join(dirPath, 'CREDITS.txt');
  if (!existsSync(p)) return null;
  const kv = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) { const m = /^([a-z_]+):\s*(.*)$/.exec(line.trim()); if (m) kv[m[1]] = m[2]; }
  return kv;
}

function writeLicenses(manifest) {
  const rows = Object.keys(manifest.folders).sort().map((dir) => {
    const f = manifest.folders[dir];
    return `| ${f.materials.join(', ')} | ${f.site}:${f.id} | ${f.page} | ${f.author} | CC0 1.0 | ${f.date} |`;
  });
  const md = [
    '# Texture licences',
    '',
    'Every texture under `public/assets/textures/` comes from a CC0 1.0 (public domain) source and was processed by',
    '`tools/fetch_textures.mjs` (resize to 1024/512 px, ORM channel packing, colour ops, KTX2 encoding), or was generated',
    'procedurally by that tool (asset `generated:<name>`: original work of this project, released as CC0 1.0). Each folder',
    'also holds a `CREDITS.txt` written at download/build time. Generated file: edit `src/config/materials.json` and re-run the tool.',
    '',
    '- ambientCG licence: https://docs.ambientcg.com/license/ (CC0 1.0)',
    '- Poly Haven licence: https://polyhaven.com/license (CC0 1.0)',
    '',
    '| Material id(s) | Asset | URL | Author | Licence | Downloaded |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
  mkdirSync(dirname(LICENSES), { recursive: true });
  writeIfChanged(LICENSES, md);
}

function copyBasis() {
  mkdirSync(BASIS_DST, { recursive: true });
  let copied = 0;
  for (const f of ['basis_transcoder.js', 'basis_transcoder.wasm']) {
    const a = join(BASIS_SRC, f), b = join(BASIS_DST, f);
    if (!existsSync(a)) throw new Error(`missing ${a}`);
    if (existsSync(b) && readFileSync(a).equals(readFileSync(b))) continue;
    copyFileSync(a, b); copied++;
  }
  return copied;
}

// ---------------------------------------------------------------- main

async function main() {
  const cfg = loadConfig();
  const outRoot = join(ROOT, 'public', cfg.root);
  const { folders, errors } = collectFolders(cfg);
  if (errors.length) fail(`materials.json:\n  ${errors.join('\n  ')}`);

  if (CHECK) {
    const r = report(cfg, folders, outRoot);
    const basisOk = ['basis_transcoder.js', 'basis_transcoder.wasm'].every((f) => existsSync(join(BASIS_DST, f)));
    if (!basisOk) console.log('MISSING public/libs/basis/basis_transcoder.{js,wasm}');
    const ok = r.missing.length === 0 && r.stale.length === 0 && r.expected > 0 && basisOk;
    console.log(ok ? 'CHECK_TEXTURES=OK' : 'CHECK_TEXTURES=FAIL');
    process.exit(ok ? 0 : 1);
  }

  console.log(`cache: ${CACHE}`);
  const manifestPath = join(outRoot, 'manifest.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : { folders: {} };
  // Drop folders no longer referenced.
  for (const dir of Object.keys(manifest.folders)) if (!folders.has(dir)) delete manifest.folders[dir];

  let built = 0, skipped = 0;
  const failures = [];
  for (const f of [...folders.values()].sort((a, b) => a.dir.localeCompare(b.dir))) {
    if (ONLY.length && !ONLY.includes(f.dir)) { skipped++; continue; }
    const dirPath = join(outRoot, f.dir);
    const hash = folderHash(f);
    const credits = readCredits(dirPath);
    const allFiles = [...f.files].every((file) => existsSync(join(outRoot, file)));
    const force = FORCE === 'all' || FORCE === f.dir;
    if (!force && credits?.hash === hash && allFiles && manifest.folders[f.dir]?.hash === hash) {
      manifest.folders[f.dir].materials = f.materials; // material list may change without a rebuild
      skipped++;
      continue;
    }
    const t0 = performance.now();
    try {
      const src = await fetchSource(f.source);
      const maps = await buildMaps(src, f.process);
      mkdirSync(dirPath, { recursive: true });
      const files = {};
      for (const kind of f.kinds) if (!maps[kind]) throw new Error(`source/generator gave no ${kind} map`);
      for (const size of SIZES) {
        const suffix = size === 1024 ? '' : cfg.lowSuffix;
        for (const kind of KINDS.filter((k) => f.kinds.has(k))) {
          let rgb = maps[kind];
          if (size !== 1024) { rgb = await downscale(rgb, 1024, size); if (kind === 'normal') renormalize(rgb); }
          const ktx = await encodeKTX2(rgb, size, ENCODE[kind]);
          const info = ktx2Info(ktx);
          if (!info || info.w !== size || info.h !== size) throw new Error(`${kind}@${size}: encoder output invalid`);
          const name = `${kind}${suffix}.ktx2`;
          writeFileSync(join(dirPath, name), ktx);
          files[name] = ktx.length;
        }
      }
      const date = credits?.date && credits?.asset === `${f.source.site}:${f.source.id}` ? credits.date : localDate();
      const meanColor = f.kinds.has('color') ? meanHex(maps.color) : null;
      writeFileSync(join(dirPath, 'CREDITS.txt'), [
        `asset: ${f.source.site}:${f.source.id}`,
        `page: ${src.page}`,
        `download: ${src.download}`,
        `author: ${src.author}`,
        src.generated ? 'licence: CC0 1.0 Universal (public domain; original procedural texture of this project)' : 'licence: CC0 1.0 Universal (public domain)',
        `date: ${date}`,
        `materials: ${f.materials.join(', ')}`,
        `maps: ${KINDS.filter((k) => f.kinds.has(k)).join(', ')}`,
        `process: ${JSON.stringify(f.process ?? {})}`,
        src.generated ? `generator: ${src.generated} v${GENERATOR_VERSION} ${JSON.stringify(maps.notes)}`
          : `orm_sources: ao=${maps.notes.ao ? 'map' : 'white'} roughness=${maps.notes.rough ? 'map' : 'white'} metalness=${maps.notes.metal ? 'map' : 'white(scalar decides)'}`,
        `hash: ${hash}`,
        ...Object.entries(files).map(([n, b]) => `file: ${n} ${b}`),
        '',
      ].join('\n'));
      manifest.folders[f.dir] = { hash, site: f.source.site, id: f.source.id, page: src.page, author: src.author, date, materials: f.materials, meanColor, files };
      writeIfChanged(manifestPath, JSON.stringify(manifest, null, 1));
      writeLicenses(manifest);
      built++;
      console.log(`built ${f.dir} <- ${f.source.site}:${f.source.id} [${KINDS.filter((k) => f.kinds.has(k)).join(',')}] (${((performance.now() - t0) / 1000).toFixed(1)} s, mean ${meanColor ?? 'n/a'})`);
    } catch (e) {
      failures.push(`${f.dir}: ${e.message}`);
      console.log(`FAILED ${f.dir}: ${e.message}`);
    }
  }
  writeIfChanged(manifestPath, JSON.stringify(manifest, null, 1));
  writeLicenses(manifest);
  const basisCopied = copyBasis();
  console.log(`folders: built ${built}, up to date ${skipped}, failed ${failures.length}; basis transcoder files copied ${basisCopied}`);
  const r = report(cfg, folders, outRoot);
  if (failures.length || r.missing.length) fail(`${failures.length} folder(s) failed, ${r.missing.length} file(s) missing`);
  console.log('FETCH_TEXTURES=OK');
}

export { encodeKTX2, renormalize, buildMaps, fetchSource, genRipples };

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) main().catch((e) => fail(e.stack || e.message));
