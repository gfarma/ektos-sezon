// Downloads the CC0 recordings named in src/config/audio.json (`assets` -> `sources`) and extracts only the files the
// bank uses into public/assets/audio/. Verifies each source page lists CC0 and names the expected author (and the
// licence file inside the archive when there is one), then writes docs/licenses/audio.md from what it downloaded.
// Idempotent: files already present with the recorded hash are kept; archives are cached.
//
//   node tools/fetch_audio.mjs [--cache <dir>] [--force]
//
// Prints FETCH_AUDIO=OK at the end, FETCH_AUDIO=FAIL (exit 1) on any problem. No account, no API key, no Freesound.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const ROOT = process.cwd();
const BANK = join(ROOT, 'src/config/audio.json');
const OUT = join(ROOT, 'public/assets/audio');
const OVERRIDE = join(OUT, 'override');
const DOC = join(ROOT, 'docs/licenses/audio.md');
const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const CACHE = argVal('--cache') ?? process.env.AUDIO_CACHE ?? join(tmpdir(), 'ektos-sezon-audio-cache');
const FORCE = args.includes('--force');

class FetchFail extends Error {}
// throw instead of process.exit: exiting while fetch sockets close aborts node on Windows (libuv assertion)
function fail(msg) { throw new FetchFail(msg); }
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function get(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'ektos-sezon-asset-fetch/1.0' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { last = e; }
  }
  throw new Error(`GET ${url}: ${last?.message ?? last}`);
}

// ───────────── minimal zip reader (store + deflate, no zip64) ─────────────
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory entry');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    entries.set(name, { method, csize, usize, lho });
    p += 46 + nlen + elen + clen;
  }
  return {
    names: () => [...entries.keys()],
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      if (buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error(`zip: bad local header for ${name}`);
      const start = e.lho + 30 + buf.readUInt16LE(e.lho + 26) + buf.readUInt16LE(e.lho + 28);
      const raw = buf.subarray(start, start + e.csize);
      const data = e.method === 0 ? Buffer.from(raw) : e.method === 8 ? inflateRawSync(raw) : null;
      if (!data) throw new Error(`zip: unsupported method ${e.method} for ${name}`);
      if (data.length !== e.usize) throw new Error(`zip: size mismatch for ${name}`);
      return data;
    },
  };
}

// ───────────── licence checks ─────────────
function pageLicence(html) {
  const m = html.match(/field-name-field-art-licenses[\s\S]*?License\(s\):([\s\S]*?)<\/div>\s*<\/div>/);
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : '';
}
function pageAuthor(html) {
  const m = html.match(/Author:&nbsp;\s*(?:<[^>]+>\s*)*([^<]+)/);
  return m ? m[1].trim() : '';
}

/** What a source page says about licence and author: OpenGameArt, BigSoundBank or Wikimedia Commons. */
export function pageInfo(url, html) {
  const host = new URL(url).hostname;
  if (host === 'opengameart.org') return { lic: pageLicence(html), author: pageAuthor(html) };
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  if (host === 'bigsoundbank.com') {
    return { lic: text.match(/License (CC0) \(public domain\)/)?.[1] ?? '', author: text.match(/ Author : (.+?) Sound number :/)?.[1] ?? '' };
  }
  if (host === 'commons.wikimedia.org') {
    const lic = /CC0 1\.0 Universal Public Domain Dedication/.test(text) ? 'CC0' : '';
    const cell = html.match(/id="fileinfotpl&#95;aut"[^>]*>[^<]*<\/td>\s*<td>([\s\S]*?)<\/td>/)?.[1] ?? '';
    return { lic, author: cell.replace(/<[^>]+>/g, ' ').trim() };
  }
  return { lic: '', author: '' };
}

async function main() {
  const bank = JSON.parse(readFileSync(BANK, 'utf8'));
  const { sources, assets, sounds } = bank;
  if (!sources || !assets) fail('audio.json has no sources/assets');
  mkdirSync(OUT, { recursive: true });
  mkdirSync(OVERRIDE, { recursive: true });
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(join(ROOT, 'docs/licenses'), { recursive: true });

  // which ids use each file (for the doc)
  const usedBy = {};
  for (const [id, s] of Object.entries(sounds)) for (const f of s.files ?? []) { const n = typeof f === 'string' ? f : f.file; (usedBy[n] ??= new Set()).add(id); }
  for (const f of Object.keys(usedBy)) if (!(f in assets)) fail(`bank file ${f} has no entry in assets`);

  // previous record (idempotency): file -> { hash, download url, path } from the doc rows
  const prev = {};
  if (existsSync(DOC)) {
    for (const line of readFileSync(DOC, 'utf8').split('\n')) {
      const c = line.split(' | ');
      const m = line.match(/^\| `([^`]+)` \|/);
      if (m && c.length >= 9) prev[m[1]] = { dl: c[5], path: c[6], hash: c[8].replace(/ \|$/, '').trim() };
    }
  }
  const dlOf = (s, path) => (/\.zip$/i.test(s.url) ? s.url : s.url + path);

  const bySource = {};
  for (const [file, a] of Object.entries(assets)) {
    if (!(a.src in sources)) fail(`asset ${file}: unknown source ${a.src}`);
    (bySource[a.src] ??= []).push([file, a.path]);
  }

  const rows = [];
  let downloaded = 0, kept = 0, bytesNet = 0;
  for (const sid of Object.keys(bySource).sort()) {
    const s = sources[sid];
    const list = bySource[sid].sort((x, y) => x[0].localeCompare(y[0]));
    // up to date = same provenance (download + path) as recorded and the same bytes on disk
    const upToDate = !FORCE && list.every(([file, path]) => {
      const p = join(OUT, file), r = prev[file];
      return existsSync(p) && r && r.dl === dlOf(s, path) && r.path === (/\.zip$/i.test(s.url) ? path : '-') && sha256(readFileSync(p)).slice(0, 12) === r.hash;
    });
    if (upToDate) {
      for (const [file, path] of list) {
        const buf = readFileSync(join(OUT, file));
        rows.push({ file, sid, s, path, bytes: buf.length, hash: sha256(buf).slice(0, 12) });
        kept++;
      }
      console.log(`KEEP  ${sid} (${list.length} files, provenance + hashes match)`);
      continue;
    }
    // 1. licence on the page, at download time
    const html = (await get(s.page)).toString('utf8');
    const { lic, author } = pageInfo(s.page, html);
    if (!/\bCC0\b/.test(lic)) fail(`${sid}: page ${s.page} licence field is '${lic}', not CC0`);
    const want = s.author.split(' ')[0].toLowerCase();
    if (!author.toLowerCase().includes(want)) fail(`${sid}: page author '${author}' does not match '${s.author}'`);
    // 2. download
    const isZip = /\.zip$/i.test(s.url);
    let zip = null;
    if (isZip) {
      const cached = join(CACHE, decodeURIComponent(basename(s.url)).replace(/[^\w.-]/g, '_'));
      let buf;
      if (existsSync(cached) && statSync(cached).size > 0 && !FORCE) buf = readFileSync(cached);
      else { buf = await get(s.url); writeFileSync(cached, buf); bytesNet += buf.length; }
      zip = readZip(buf);
      if (s.licenseFile) {
        const lf = zip.read(s.licenseFile);
        if (!lf) fail(`${sid}: licence file ${s.licenseFile} not in archive`);
        if (!/CC0|Creative Commons Zero|publicdomain\/zero/i.test(lf.toString('utf8'))) fail(`${sid}: ${s.licenseFile} does not say CC0`);
      }
    }
    for (const [file, path] of list) {
      let data;
      if (zip) { data = zip.read(path); if (!data) fail(`${sid}: ${path} not in ${s.url} (has: ${zip.names().slice(0, 8).join(', ')}...)`); }
      else { data = await get(s.url + path); bytesNet += data.length; }
      if (data.length < 64) fail(`${sid}: ${path} is only ${data.length} bytes`);
      writeFileSync(join(OUT, file), data);
      rows.push({ file, sid, s, path, bytes: data.length, hash: sha256(data).slice(0, 12) });
      downloaded++;
    }
    console.log(`FETCH ${sid}: page licence '${lic}', author '${author}', ${list.length} files${s.licenseFile ? `, ${s.licenseFile} says CC0` : ''}`);
    writeDoc(rows, usedBy); // recorded at download time, source by source
  }
  writeDoc(rows, usedBy);

  // override seam scaffolding
  const man = join(OVERRIDE, 'manifest.json');
  if (!existsSync(man)) writeFileSync(man, JSON.stringify({ _doc: 'Ids listed here play files from this folder instead of the built-in ones. true -> <id>.ogg; a string or an array names the file(s). Static hosting cannot list a folder, so the list is required.', overrides: {} }, null, 2) + '\n');

  // stale files (on disk, not in the bank)
  const onDisk = readdirSync(OUT).filter((f) => /\.(ogg|wav|mp3|flac)$/.test(f));
  const stale = onDisk.filter((f) => !(f in assets));
  const total = onDisk.filter((f) => f in assets).reduce((a, f) => a + statSync(join(OUT, f)).size, 0);
  console.log(`files: ${rows.length} (downloaded ${downloaded}, kept ${kept}), network ${(bytesNet / 1048576).toFixed(2)} MB, on disk ${(total / 1048576).toFixed(2)} MB`);
  if (stale.length) fail(`stale files in public/assets/audio not referenced by audio.json assets: ${stale.join(', ')}`);
  if (rows.length !== Object.keys(assets).length) fail(`expected ${Object.keys(assets).length} files, have ${rows.length}`);
  console.log('FETCH_AUDIO=OK');
}

function writeDoc(rows, usedBy) {
  const sorted = [...rows].sort((a, b) => a.file.localeCompare(b.file));
  const lines = [
    '# Audio licences',
    '',
    'Written by `tools/fetch_audio.mjs` when it downloads (do not edit by hand; edit `src/config/audio.json` `assets`/`sources` and re-run).',
    'Every source page was checked at download time: its licence field lists CC0 and it names the author below; where the archive',
    'carries a licence file (Kenney packs, Thwack Sounds) that file was checked for CC0 too. CC0 needs no credit; we credit anyway.',
    'Procedural sounds (ids with `synth` in audio.json: static, hums, stingers, beeps, buzz, ticks, drips, the piano note, the music box,',
    'ambience beds and room reverbs) are generated in code (`src/audio/procedural.ts`) and have no external source. Ids with `mix`',
    '(e.g. `power_down` = recorded breaker clunk + synthesized hum) are layered at load from the ids they name.',
    '',
    'Override seam: a file in `public/assets/audio/override/` replaces the built-in one when its id is listed in',
    '`public/assets/audio/override/manifest.json` (static hosting cannot list a folder). The game logs `[audio] overrides: N found`.',
    'The ambience beds have ids too (every `amb_*` id in audio.json, e.g. `amb_rain`, `amb_boiler`, `amb_lapping`): listing one replaces that procedural loop with',
    'the file (looped with a crossfade, scaled to the RMS of the procedural bed it replaces, then through the same bed filters).',
    'An override plays as it is: it also replaces built entries whole (a `mix` such as `power_down` is not layered, a `compose`',
    'entry such as `knock` or `bell_hunt` is not re-assembled into several hits). If every file of an override fails to load,',
    'the built-in sound plays instead and the console names the id (a typo in the manifest must not silence a sound).',
    '',
    '| File | Used by | Source | Author | Licence | Download | Path in archive | Bytes | sha256 |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of sorted) {
    const isZip = /\.zip$/i.test(r.s.url);
    const dl = isZip ? r.s.url : r.s.url + r.path;
    lines.push(`| \`${r.file}\` | ${[...(usedBy[r.file] ?? [])].sort().join(', ')} | [${r.s.title}](${r.s.page}) | ${r.s.author} | ${r.s.license} | ${dl} | ${isZip ? r.path : '-'} | ${r.bytes} | ${r.hash} |`);
  }
  writeFileSync(DOC, lines.join('\n') + '\n');
}

main().catch((e) => {
  console.error(`ERROR ${e instanceof FetchFail ? e.message : (e?.stack ?? String(e))}`);
  console.log('FETCH_AUDIO=FAIL');
  process.exitCode = 1;
});
