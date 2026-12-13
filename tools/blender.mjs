// Blender headless runner for the kit/prop pipeline.
//   node tools/blender.mjs kit            -> blender/kit.py   -> public/assets/models/kit.glb, then verify
//   node tools/blender.mjs props          -> blender/props.py -> props.glb, items.glb, held.glb, then verify
//   node tools/blender.mjs all            -> both, then the full glb-props rule
//   node tools/blender.mjs verify         -> only the Node-side verification of the four GLBs
//   node tools/blender.mjs preview <glb> <outdir> [px]  -> EEVEE 3/4 renders of every root node + contact sheets
// The Blender exit code means nothing: every script prints <TOKEN>=OK as its last act, the log goes to
// blender/_logs/<name>.log and THIS tool reads the log file; a missing token is a failure (exit 1).
// Verification reads the exported GLBs with @gltf-transform/core (tools/rules/glb-props.mjs), never Blender's report.
import { spawnSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { expectations, check, inspectAll } from './rules/glb-props.mjs';

const REPO = resolve(import.meta.dirname, '..');
const BLENDER = process.env.BLENDER ?? 'C:/Program Files/Blender Foundation/Blender 5.1/blender.exe';
const LOGS = join(REPO, 'blender', '_logs');

function runBlender(script, args, token, logName) {
  mkdirSync(LOGS, { recursive: true });
  const logPath = join(LOGS, `${logName}.log`);
  const fd = openSync(logPath, 'w');
  const t0 = Date.now();
  const res = spawnSync(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '--python', join(REPO, 'blender', script), '--', ...args], {
    stdio: ['ignore', fd, fd], cwd: REPO, timeout: 45 * 60 * 1000, windowsHide: true,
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
  const ins = await inspectAll(join(REPO, 'public/assets/models'));
  let exp = expectations(kit, props);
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
    const tris = st.reduce((a, s) => a + s.tris, 0);
    const occ = d ? d.materials.filter((m) => m.occlusion && m.occTexCoord === 1).length : 0;
    console.log(`VERIFY ${g}.glb: nodes ${c.found}/${c.expected}, worst bbox err ${(worst * 100).toFixed(2)} cm, tris ${tris}, ` +
      `${d ? (d.bytes / 1024).toFixed(0) : '-'} KB, materials with occlusion(TEXCOORD_1) ${occ}/${d ? d.materials.length : 0}, ` +
      `extensions [${d ? d.extensionsUsed.join(', ') : ''}]`);
    for (const s of st) console.log(`   ${s.node.padEnd(26)} err ${(s.err * 100).toFixed(2).padStart(5)} cm  minY ${s.minY.toFixed(4).padStart(8)}  tris ${String(s.tris).padStart(5)}  uv1 ${s.uv1}${s.eyeClear === null ? '' : `  hide-eye clearance ${(s.eyeClear * 100).toFixed(1)} cm`}`);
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
if (cmd === 'kit' || cmd === 'all') ok = runBlender('kit.py', rest, 'KIT', 'kit') && (await verify(['kit'])) && ok;
if (cmd === 'props' || cmd === 'all') ok = runBlender('props.py', rest, 'PROPS', 'props') && (await verify(['props', 'items', 'held'])) && ok;
if (cmd === 'all' || cmd === 'verify') ok = (await verify(null)) && ok;
if (cmd === 'preview') {
  const [glb, outdir, px = '320'] = rest;
  const name = basename(glb, '.glb');
  ok = runBlender('common.py', ['preview', resolve(glb).replace(/\\/g, '/'), resolve(outdir).replace(/\\/g, '/'), px], 'PREVIEW', `preview_${name}`);
  if (ok) await contactSheets(resolve(outdir), name, Number(px));
}
if (!['kit', 'props', 'all', 'verify', 'preview'].includes(cmd)) {
  console.log('usage: node tools/blender.mjs kit|props|all|verify|preview <glb> <outdir> [px]');
  ok = false;
}
console.log(ok ? 'BLENDER=OK' : 'BLENDER=FAIL');
process.exit(ok ? 0 : 1);
