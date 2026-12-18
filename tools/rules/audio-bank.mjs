// Audio bank integrity: every sound file the bank names exists in public/assets/audio; every file there is used and has
// provenance in audio.json `assets` from a CC0 source and a row in docs/licenses/audio.md; required ids exist; the
// override manifest parses. (owner: audio)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'audio bank: files exist, licensed (CC0, documented), required ids present';

export function check(bank, diskFiles, licenceDoc, manifestText) {
  const violations = [];
  let checked = 0;
  const used = new Set();
  for (const [id, s] of Object.entries(bank.sounds ?? {})) {
    if (id.startsWith('_')) continue;
    checked++;
    const files = (s.files ?? []).map((f) => (typeof f === 'string' ? f : f.file));
    if (files.length === 0 && !s.synth && !s.bed && !s.mix) violations.push(`${id}: no files, no synth, no mix and not an ambience bed`);
    for (const l of s.mix?.layers ?? []) {
      const t = (bank.sounds ?? {})[l.id];
      if (!t) violations.push(`${id}: mix layer '${l.id}' is not in the bank`);
      else if (t.mix || t.loop) violations.push(`${id}: mix layer '${l.id}' is a mix or a loop`);
    }
    if (s.loopAs && !(bank.sounds ?? {})[s.loopAs]?.loop) violations.push(`${id}: loopAs '${s.loopAs}' is missing or does not loop`);
    if (s.synth && !(bank.synths ?? {})[s.synth]) violations.push(`${id}: synth '${s.synth}' has no params`);
    for (const f of files) {
      used.add(f);
      if (!diskFiles.has(f)) violations.push(`${id}: ${f} missing from public/assets/audio`);
    }
  }
  for (const f of diskFiles) {
    checked++;
    if (!used.has(f)) violations.push(`${f}: on disk but no sound uses it`);
    const a = bank.assets?.[f];
    if (!a) { violations.push(`${f}: no provenance in audio.json assets`); continue; }
    const src = bank.sources?.[a.src];
    if (!src) violations.push(`${f}: unknown source ${a.src}`);
    else if (!/\bCC0\b/.test(src.license)) violations.push(`${f}: source ${a.src} licence '${src.license}' is not CC0`);
    if (!licenceDoc.includes(`| \`${f}\` |`)) violations.push(`${f}: no row in docs/licenses/audio.md`);
  }
  for (const id of bank.required ?? []) { checked++; if (!(id in (bank.sounds ?? {}))) violations.push(`required id ${id} missing`); }
  if (manifestText === null) violations.push('public/assets/audio/override/manifest.json missing');
  else { try { const m = JSON.parse(manifestText); if (typeof m.overrides !== 'object') violations.push('override manifest has no overrides object'); } catch (e) { violations.push(`override manifest is not JSON: ${e.message}`); } }
  return { checked, violations };
}

export function run() {
  const bank = JSON.parse(readFileSync('src/config/audio.json', 'utf8'));
  const dir = 'public/assets/audio';
  const disk = new Set(existsSync(dir) ? readdirSync(dir).filter((f) => /\.(ogg|wav|mp3|flac)$/.test(f)) : []);
  const doc = existsSync('docs/licenses/audio.md') ? readFileSync('docs/licenses/audio.md', 'utf8') : '';
  const manPath = join(dir, 'override', 'manifest.json');
  return check(bank, disk, doc, existsSync(manPath) ? readFileSync(manPath, 'utf8') : null);
}

export function selftest() {
  const bank = {
    sounds: { door_open: { files: ['door_open_1.ogg'] }, power_down: { mix: { variants: 1, layers: [{ id: 'nope' }] } } },
    assets: { 'door_open_1.ogg': { src: 's', path: 'x' }, 'stray.ogg': { src: 's', path: 'y' } },
    sources: { s: { license: 'CC-BY-NC 4.0' } },
    required: ['slap'],
  };
  return check(bank, new Set(['stray.ogg']), '', '{"overrides":{}}');
}
