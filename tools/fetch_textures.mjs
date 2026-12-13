#!/usr/bin/env node
// Texture pipeline for src/config/materials.json.
//
// For every texture folder referenced by a material's "maps" it downloads the CC0 source set (ambientCG zip or
// Poly Haven files), builds three maps (color = albedo, normal = OpenGL convention, orm = AO in R, roughness in G,
// metalness in B), applies the folder's colour "process" ops (modulate, contrast, stripes, stains), encodes KTX2 (Basis ETC1S
// for color/orm, UASTC + zstd for normal) at 1024 px and 512 px (suffix _512), and writes
//   public/assets/textures/<folder>/{color,normal,orm}[_512].ktx2 + CREDITS.txt
//   public/assets/textures/manifest.json          (machine-readable: hash, files, bytes, mean colour per folder)
//   docs/licenses/textures.md                     (licence table, rewritten after every folder)
//   public/libs/basis/basis_transcoder.{js,wasm}  (copied from three, needed by KTX2Loader at runtime)
//
// Idempotent: a folder whose CREDITS hash matches its parameters and whose six files exist is skipped.
// Downloads are cached in $TEXTURE_CACHE (default: <os tmp>/ektos-sezon-textures).
// Fails loudly: any failed download/encode -> FETCH_TEXTURES=FAIL and exit 1. Success prints FETCH_TEXTURES=OK.
//
// Usage: node tools/fetch_textures.mjs [--check] [--force=<folder|all>] [--only=<folder,...>]
//   --check   no network, no writes: verify every material resolves (all files present, valid KTX2) and print
//             sizes + GPU estimate. Prints CHECK_TEXTURES=OK|FAIL.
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
    const files = ['color', 'normal', 'orm'].map((k) => m.maps[k]);
    if (files.some((f) => typeof f !== 'string')) { errors.push(`${id}: maps needs color, normal, orm`); continue; }
    const dirs = new Set(files.map((f) => posix.dirname(f)));
    if (dirs.size !== 1) { errors.push(`${id}: maps must share one folder`); continue; }
    const dir = [...dirs][0];
    if (!['ambientcg', 'polyhaven'].includes(m.source.site)) { errors.push(`${id}: unknown site ${m.source.site}`); continue; }
    let f = folders.get(dir);
    if (!f) { f = { dir, source: m.source, process: null, materials: [], files: new Set() }; folders.set(dir, f); }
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

function folderHash(f) {
  return createHash('sha256').update(JSON.stringify({ v: PIPELINE_VERSION, s: f.source.site, id: f.source.id, p: f.process, e: ENCODE, sizes: SIZES })).digest('hex').slice(0, 16);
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
  const resolved = textured.filter((id) => ['color', 'normal', 'orm'].every((k) => {
    const file = cfg.materials[id].maps[k];
    return existsSync(join(outRoot, file)) && existsSync(join(outRoot, lowName(file, cfg.lowSuffix)));
  }));
  const MB = (b) => (b / 1048576).toFixed(1);
  console.log(`materials: ${ids.length} ids, ${textured.length} textured, ${ids.length - textured.length} scalar-only; ` +
    `textured resolved ${resolved.length}/${textured.length}`);
  console.log(`texture folders: ${folders.size}; files present ${present}/${expected}`);
  console.log(`disk: 1K ${MB(totals.disk1k)} MB + 512 ${MB(totals.disk512)} MB = ${MB(totals.disk1k + totals.disk512)} MB`);
  console.log(`GPU estimate (8 bpp BC7/ASTC incl. mips, every folder resident): 1K ${MB(totals.gpu1k)} MB, 512 ${MB(totals.gpu512)} MB ` +
    `(uncompressed RGBA8 would be ${MB(totals.gpu1k * 4)} MB)`);
  for (const m of missing) console.log(`MISSING ${m}`);
  return { expected, present, missing, totals, resolved: resolved.length, textured: textured.length };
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

/** Colour ops in sRGB 8-bit space, in place. Order: stripes, stains (modulate runs in sharp before). */
function applyColourOps(rgb, size, proc) {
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
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x, v = n[i];
      const inside = smooth(t, t + 0.05, v) * (0.75 + 0.5 * detail((x + 0.5) / size, (y + 0.5) / size));
      const edge = Math.exp(-(((v - t - 0.004) / 0.01) ** 2)) * rim;
      for (let ch = 0; ch < 3; ch++) {
        const mInside = 1 - strength * Math.min(1, inside) * (1 - c[ch]);
        const mEdge = 1 - edge * (1 - c[ch] * 0.6);
        rgb[i * 3 + ch] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + ch] * mInside * mEdge)));
      }
    }
  }
}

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

/** Build the processed raw maps at 1024 from the source buffers. */
async function buildMaps(src, proc) {
  const S = 1024, s = await sharp();
  let colorBuf = src.color;
  if (proc?.modulate) colorBuf = await s(colorBuf).modulate(proc.modulate).toBuffer();
  if (proc?.contrast) colorBuf = await s(colorBuf).linear(proc.contrast, 128 * (1 - proc.contrast)).toBuffer();
  const color = await rawRGB(colorBuf, S);
  applyColourOps(color, S, proc);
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
    '`tools/fetch_textures.mjs` (resize to 1024/512 px, ORM channel packing, colour ops, KTX2 encoding). Each folder also',
    'holds a `CREDITS.txt` written at download time. Generated file: edit `src/config/materials.json` and re-run the tool.',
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
    const ok = r.missing.length === 0 && r.expected > 0 && basisOk;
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
      for (const size of SIZES) {
        const suffix = size === 1024 ? '' : cfg.lowSuffix;
        for (const kind of ['color', 'normal', 'orm']) {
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
      const meanColor = meanHex(maps.color);
      writeFileSync(join(dirPath, 'CREDITS.txt'), [
        `asset: ${f.source.site}:${f.source.id}`,
        `page: ${src.page}`,
        `download: ${src.download}`,
        `author: ${src.author}`,
        `licence: CC0 1.0 Universal (public domain)`,
        `date: ${date}`,
        `materials: ${f.materials.join(', ')}`,
        `process: ${JSON.stringify(f.process ?? {})}`,
        `orm_sources: ao=${maps.notes.ao ? 'map' : 'white'} roughness=${maps.notes.rough ? 'map' : 'white'} metalness=${maps.notes.metal ? 'map' : 'white(scalar decides)'}`,
        `hash: ${hash}`,
        ...Object.entries(files).map(([n, b]) => `file: ${n} ${b}`),
        '',
      ].join('\n'));
      manifest.folders[f.dir] = { hash, site: f.source.site, id: f.source.id, page: src.page, author: src.author, date, materials: f.materials, meanColor, files };
      writeIfChanged(manifestPath, JSON.stringify(manifest, null, 1));
      writeLicenses(manifest);
      built++;
      console.log(`built ${f.dir} <- ${f.source.site}:${f.source.id} (${((performance.now() - t0) / 1000).toFixed(1)} s, mean ${meanColor})`);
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

export { encodeKTX2, renormalize };

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) main().catch((e) => fail(e.stack || e.message));
