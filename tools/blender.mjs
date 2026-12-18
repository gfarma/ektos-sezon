// Blender headless runner for the kit/prop pipeline.
//   node tools/blender.mjs kit            -> blender/kit.py   -> public/assets/models/kit.glb, then verify
//   node tools/blender.mjs props          -> blender/props.py -> props.glb, items.glb, held.glb, then verify
//   node tools/blender.mjs all            -> both, then the full glb-props rule
//   node tools/blender.mjs verify         -> only the Node-side verification of the four GLBs
//   node tools/blender.mjs preview <glb> <outdir> [px]  -> EEVEE 3/4 renders of every root node + contact sheets
// The Blender exit code means nothing: every script prints <TOKEN>=OK as its last act, the log goes to
// blender/_logs/<name>.log and THIS tool reads the log file; a missing token is a failure (exit 1).
// Verification reads the exported GLBs with @gltf-transform/core (tools/rules/glb-props.mjs), never Blender's report.
// AO atlases: Blender writes them as JPEG; this tool then re-encodes every GLB's AO image as KTX2 UASTC + zstd with a
// full mip chain (KHR_texture_basisu, required), which three's KTX2Loader transcodes to BC7 (1 byte/texel on the GPU,
// a quarter of the RGBA8 a JPEG decodes to). The Blender GLB is kept as blender/_logs/<name>.jpeg.glb: Blender cannot
// read KTX2, so `preview` renders from that copy. UASTC, not ETC1S: measured in the browser on the 2048 props atlas,
// ETC1S gave mean |err| 3.7/255 (p99 26, max 155), UASTC 0.7 (p99 6, max 14); RDO 1/3 saved 10-14 % of the file at
// 1.7x / 2.8x the error.
// ES_MODELS_OUT=<dir>: build, encode and verify into <dir> instead of public/assets/models (blender/common.py reads the
// same variable), with the Blender JPEG copies beside them: a rebuild to compare sha256 against the shipped GLBs then
// never touches the files other workstreams are loading.
import { spawnSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, existsSync, readdirSync, copyFileSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { NodeIO } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import { expectations, check, inspectAll, ktx2Info, KTX2_GLBS } from './rules/glb-props.mjs';

const REPO = resolve(import.meta.dirname, '..');
const BLENDER = process.env.BLENDER ?? 'C:/Program Files/Blender Foundation/Blender 5.1/blender.exe';
const LOGS = join(REPO, 'blender', '_logs');
const OUT = process.env.ES_MODELS_OUT ? resolve(process.env.ES_MODELS_OUT) : null;
const MODELS = OUT ?? join(REPO, 'public', 'assets', 'models');
const JPEGS = OUT ?? LOGS; // where the Blender (JPEG AO) copy of a KTX2 GLB is kept
const UASTC = { isUASTC: true, uastcLDRQualityLevel: 2, needSupercompression: true, enableRDO: false };
// KTX2_GLBS (tools/rules/glb-props.mjs): kit, props, items; held.glb keeps its JPEG AO (see there).

/** Re-encode the JPEG/PNG AO images of models/<name>.glb as KTX2 UASTC (in place); keep the Blender GLB in _logs. */
async function aoToKTX2(name) {
  const path = join(MODELS, `${name}.glb`);
  const io = new NodeIO().registerExtensions([KHRTextureBasisu]);
  const doc = await io.read(path);
  const texs = doc.getRoot().listTextures().filter((t) => t.getMimeType() !== 'image/ktx2');
  if (!texs.length) { console.log(`KTX2 ${name}.glb: no JPEG/PNG texture (already KTX2?)`); return true; }
  copyFileSync(path, join(JPEGS, `${name}.jpeg.glb`));
  const sharp = (await import('sharp')).default;
  const { encodeToKTX2 } = await import('ktx2-encoder');
  for (const tex of texs) {
    const src = tex.getImage();
    const { data, info } = await sharp(Buffer.from(src)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const t0 = Date.now();
    const log = console.log, write = process.stdout.write.bind(process.stdout);
    console.log = () => {}; process.stdout.write = () => true; // the Basis WASM prints progress to stdout
    let ktx;
    try {
      ktx = await encodeToKTX2(new Uint8Array(1), {
        ...UASTC, generateMipmap: true, isKTX2File: true, isPerceptual: false, isSetKTX2SRGBTransferFunc: false, isYFlip: false,
        enableDebug: false, imageDecoder: async () => ({ width: info.width, height: info.height, data: new Uint8Array(data) }),
      });
    } finally { console.log = log; process.stdout.write = write; }
    const k = ktx2Info(ktx);
    tex.setImage(new Uint8Array(ktx)).setMimeType('image/ktx2');
    console.log(`KTX2 ${name}.glb ${tex.getName() || '(texture)'}: ${info.width}x${info.height} ${(src.byteLength / 1024).toFixed(0)} KB JPEG -> ` +
      `${(ktx.byteLength / 1024).toFixed(0)} KB UASTC, ${k.levels} mip levels, supercompression ${k.supercompression}, ${((Date.now() - t0) / 1000).toFixed(1)} s, ` +
      `GPU BC7 ${(k.bc7Bytes / 1048576).toFixed(2)} MB (RGBA8 from JPEG was ${(info.width * info.height * 4 * 4 / 3 / 1048576).toFixed(2)} MB)`);
  }
  doc.createExtension(KHRTextureBasisu).setRequired(true);
  await io.write(path, doc);
  console.log(`KTX2 ${name}.glb: ${(statSync(join(JPEGS, `${name}.jpeg.glb`)).size / 1024).toFixed(0)} KB -> ${(statSync(path).size / 1024).toFixed(0)} KB, ` +
    `sha256 ${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)}`);
  return true;
}

function runBlender(script, args, token, logName) {
  mkdirSync(LOGS, { recursive: true });
  const logPath = join(LOGS, `${logName}.log`);
  const fd = openSync(logPath, 'w');
  const t0 = Date.now();
  // props.py alone took 2,522 s (42 min) on wave 2's 4096x2048 props AO bake: 45 min left no headroom on a busy machine
  const res = spawnSync(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '--python', join(REPO, 'blender', script), '--', ...args], {
    stdio: ['ignore', fd, fd], cwd: REPO, timeout: 120 * 60 * 1000, windowsHide: true,
  });
  closeSync(fd);
  const log = readFileSync(logPath, 'utf8');
  const ok = log.includes(`${token}=OK`);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`${ok ? 'OK  ' : 'FAIL'} blender ${script} ${args.join(' ')} (${secs}s, exit ${res.status}, log ${logPath})`);
  if (!ok) {
    const tail = log.split(/\r?\n/).filter((l) => /Error|Traceback|error|File "/.test(l)).slice(-15);
    console.log(tail.map((l) => '   ' + l).join('\n') || '   (token missing, no error lines in the log)');
  }
  for (const l of log.split(/\r?\n/)) if (/^(NODES? |\[common\] (bake|lightmap|exported))/.test(l)) console.log('   ' + l);
  return ok;
}

async function verify(only) {
  const kit = JSON.parse(readFileSync(join(REPO, 'src/config/kit.json'), 'utf8'));
  const props = JSON.parse(readFileSync(join(REPO, 'src/config/props.json'), 'utf8'));
  const floors = JSON.parse(readFileSync(join(REPO, 'src/config/floors.json'), 'utf8'));
  const ins = await inspectAll(MODELS);
  let exp = expectations(kit, props, floors);
  if (only) exp = exp.filter((e) => only.includes(e.glb));
  const sub = {};
  for (const g of only ?? Object.keys(ins)) sub[g] = ins[g];
  const res = check(exp, sub, { only: !!only });
  const byGlb = {};
  for (const e of exp) (byGlb[e.glb] ??= { expected: 0, found: 0 }).expected++;
  for (const s of res.stats) byGlb[s.glb].found++;
  for (const [g, c] of Object.entries(byGlb)) {
    const d = ins[g];
    const st = res.stats.filter((s) => s.glb === g);
    const worst = st.reduce((a, s) => Math.max(a, s.err), 0);
    const worstSize = st.reduce((a, s) => Math.max(a, s.sizeErr ?? 0), 0);
    const tris = st.reduce((a, s) => a + s.tris, 0);
    const occ = d ? d.materials.filter((m) => m.occlusion && m.occTexCoord === 1).length : 0;
    console.log(`VERIFY ${g}.glb: nodes ${c.found}/${c.expected}, worst bbox err ${(worst * 100).toFixed(2)} cm (size ${(worstSize * 100).toFixed(2)} cm), tris ${tris}, ` +
      `${d ? (d.bytes / 1024).toFixed(0) : '-'} KB, materials with occlusion(TEXCOORD_1) ${occ}/${d ? d.materials.length : 0}, ` +
      `extensions [${d ? d.extensionsUsed.join(', ') : ''}]`);
    for (const s of st) console.log(`   ${s.node.padEnd(26)} err ${(s.err * 100).toFixed(2).padStart(5)} cm  size ${s.sizeErr === null ? '   - ' : (s.sizeErr * 100).toFixed(2).padStart(5)} cm  minY ${s.minY.toFixed(4).padStart(8)}  tris ${String(s.tris).padStart(5)}  uv1 ${s.uv1}${s.eyeClear === null ? '' : `  hide-eye clearance ${(s.eyeClear * 100).toFixed(1)} cm`}`);
  }
  console.log(`VERIFY total ${(res.bytes / 1048576).toFixed(2)} MB, ${res.checked} checked, ${res.violations.length} violations`);
  for (const v of res.violations) console.log('   ' + v);
  return res.violations.length === 0 && res.checked > 0;
}

async function contactSheets(outdir, glbName, px) {
  const sharp = (await import('sharp')).default;
  const files = readdirSync(outdir).filter((f) => (f.endsWith('_a.png') || f.endsWith('_b.png')) && !f.includes('_sheet')).sort();
  const nodes = [...new Set(files.map((f) => f.replace(/_[ab]\.png$/, '')))];
  const cols = 6;
  const cell = px;
  const label = 22;
  const perSheet = 24;
  const sheets = [];
  for (let s = 0; s * perSheet < nodes.length; s++) {
    const chunk = nodes.slice(s * perSheet, (s + 1) * perSheet);
    for (const view of ['a', 'b']) {
      const rows = Math.ceil(chunk.length / cols);
      const comps = [];
      chunk.forEach((n, i) => {
        const x = (i % cols) * cell, y = Math.floor(i / cols) * (cell + label);
        const f = join(outdir, `${n}_${view}.png`);
        if (existsSync(f)) comps.push({ input: f, left: x, top: y + label });
        const svg = `<svg width="${cell}" height="${label}"><rect width="100%" height="100%" fill="#111"/><text x="4" y="16" font-family="Arial" font-size="14" fill="#eee">${n}</text></svg>`;
        comps.push({ input: Buffer.from(svg), left: x, top: y });
      });
      const out = join(outdir, `${glbName}_sheet${s}_${view}.png`);
      await sharp({ create: { width: cols * cell, height: rows * (cell + label), channels: 3, background: '#222' } }).composite(comps).png().toFile(out);
      sheets.push(out);
    }
  }
  for (const s of sheets) console.log('SHEET ' + s);
}

const [cmd, ...rest] = process.argv.slice(2);
let ok = true;
async function build(script, token, groups) {
  if (!runBlender(script, rest, token, token.toLowerCase())) return false;
  const only = rest.filter((a) => groups.includes(a));
  for (const g of only.length ? only : groups) if (KTX2_GLBS.includes(g) && !(await aoToKTX2(g))) return false;
  return verify(groups);
}
if (cmd === 'kit' || cmd === 'all') ok = (await build('kit.py', 'KIT', ['kit'])) && ok;
if (cmd === 'props' || cmd === 'all') ok = (await build('props.py', 'PROPS', ['props', 'items', 'held'])) && ok;
if (cmd === 'ktx2') for (const g of rest.length ? rest : KTX2_GLBS) ok = (KTX2_GLBS.includes(g) ? await aoToKTX2(g) : (console.log(`KTX2 ${g}.glb: not converted (see KTX2_GLBS)`), false)) && ok;
if (cmd === 'all' || cmd === 'verify') ok = (await verify(null)) && ok;
if (cmd === 'preview') {
  const [glb, outdir, px = '320'] = rest;
  const name = basename(glb, '.glb');
  // Blender cannot decode KTX2: render the Blender (JPEG) copy of a pipeline GLB when there is one
  const jpeg = join(JPEGS, `${name}.jpeg.glb`);
  const isKtx = (JSON.stringify(glbJsonSafe(resolve(glb)).extensionsUsed ?? [])).includes('KHR_texture_basisu');
  const src = isKtx && existsSync(jpeg) ? jpeg : resolve(glb);
  if (src !== resolve(glb)) console.log(`preview: ${basename(glb)} carries KTX2 AO; rendering its Blender copy ${src}`);
  ok = runBlender('common.py', ['preview', src.replace(/\\/g, '/'), resolve(outdir).replace(/\\/g, '/'), px], 'PREVIEW', `preview_${name}`);
  if (ok) await contactSheets(resolve(outdir), name, Number(px));
}
if (!['kit', 'props', 'all', 'verify', 'preview', 'ktx2'].includes(cmd)) {
  console.log('usage: node tools/blender.mjs kit|props|all|verify|ktx2 [glb names]|preview <glb> <outdir> [px]');
  ok = false;
}
function glbJsonSafe(p) {
  try { const b = readFileSync(p); return JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString('utf8')); } catch { return {}; }
}
console.log(ok ? 'BLENDER=OK' : 'BLENDER=FAIL');
process.exit(ok ? 0 : 1);
