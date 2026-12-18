// Audio references across modules (owner: audio): every sound id another module names (any string under a key sfx /
// sound(s) / *Sound(s) in any src/config/*.json, client.json footsteps, literal play('id') / sfx('id') calls in src/**/*.ts) exists in the
// audio bank; every floor in floors.json has a per-floor ambience in audio.json whose beds, events, loops, phrases and
// reverb exist and whose events and phrases never sound below the floor; the ending music names a looping id and a reverb.
// Two descriptions of the same thing diverge silently: this makes it loud.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'audio refs: sound ids used by other modules exist; every floor has a complete ambience';

const real = (o) => Object.keys(o ?? {}).filter((k) => !k.startsWith('_'));

/** ids: Array<[where, id]> named elsewhere; bank: audio.json; floorIds: floors.json floor ids; zoneIds: every zone id
 *  floors.json defines (audio.json zone multipliers for a zone that no longer exists are stale: a renamed zone went quiet). */
export function check(bank, ids, floorIds, zoneIds = null) {
  const violations = [];
  let checked = 0;
  const sounds = bank.sounds ?? {};
  for (const [where, id] of ids) {
    if (!id) continue; // '' = no sound
    checked++;
    if (!(id in sounds) || id.startsWith('_')) violations.push(`${where}: sound '${id}' is not in audio.json`);
    else if (sounds[id].bed) violations.push(`${where}: '${id}' is an ambience bed id (Ambience plays it, not play())`);
  }
  const A = bank.ambience ?? {};
  for (const f of floorIds) {
    checked++;
    const a = A.floors?.[f];
    if (!a) { violations.push(`floor ${f}: no ambience in audio.json ambience.floors`); continue; }
    for (const b of real(a.beds)) { checked++; const c = A.beds?.[b]; if (!c) violations.push(`floor ${f}: bed '${b}' not in ambience.beds`); else if (!sounds[c.id]?.bed) violations.push(`bed ${b}: id '${c.id}' is not a bed entry in sounds`); }
    for (const e of real(a.events)) { checked++; const c = A.events?.[e]; if (!c) violations.push(`floor ${f}: event '${e}' not in ambience.events`); else if (!(c.id in sounds)) violations.push(`event ${e}: sound '${c.id}' not in the bank`); }
    for (const l of real(a.loops)) { checked++; if (!sounds[l]?.loop) violations.push(`floor ${f}: loop '${l}' is not a looping bank id`); }
    for (const ph of real(a.phrases)) {
      checked++;
      const c = A.phrases?.[ph];
      if (!c) violations.push(`floor ${f}: phrase '${ph}' not in ambience.phrases`);
      else if (!(c.id in sounds)) violations.push(`phrase ${ph}: sound '${c.id}' not in the bank`);
      else if (sounds[c.id].loop) violations.push(`phrase ${ph}: '${c.id}' loops (a phrase plays one pass)`);
    }
    checked++;
    if (!A.reverbs?.[a.reverb]) violations.push(`floor ${f}: reverb '${a.reverb}' not in ambience.reverbs`);
  }
  if (zoneIds) {
    for (const z of real(A.zones)) {
      checked++;
      if (z !== 'default' && z !== 'void' && !zoneIds.has(z)) violations.push(`ambience.zones.${z}: no floor in floors.json has this zone (renamed?)`);
      for (const b of real(A.zones[z])) if (!A.beds?.[b]) violations.push(`ambience.zones.${z}.${b}: not a bed`);
    }
  }
  for (const [k, e] of Object.entries(A.events ?? {})) {
    if (k.startsWith('_')) continue;
    checked++;
    if (Math.min(...(e.height ?? [0])) < 0) violations.push(`event ${k}: height ${JSON.stringify(e.height)} goes below the floor`);
  }
  for (const [k, e] of Object.entries(A.phrases ?? {})) {
    if (k.startsWith('_')) continue;
    checked++;
    if (Math.min(...(e.height ?? [0])) < 0) violations.push(`phrase ${k}: height ${JSON.stringify(e.height)} goes below the floor`);
  }
  if (A.ending) {
    checked++;
    if (!sounds[A.ending.id]?.loop) violations.push(`ambience.ending: '${A.ending.id}' is not a looping bank id`);
    if (!A.reverbs?.[A.ending.reverb]) violations.push(`ambience.ending: reverb '${A.ending.reverb}' not in ambience.reverbs`);
  }
  return { checked, violations };
}

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** Every string under a key named sfx / *Sound / *Sounds / sound / sounds (any depth) of a config: sound ids. */
function soundStrings(node, path, out, inside = false) {
  if (typeof node === 'string') { if (inside) out.push([path, node]); return; }
  if (Array.isArray(node)) { node.forEach((x, i) => soundStrings(x, `${path}[${i}]`, out, inside)); return; }
  if (!node || typeof node !== 'object') return;
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('_')) continue;
    soundStrings(v, `${path}.${k}`, out, inside || /^(sfx|sounds?)$|Sounds?$/.test(k));
  }
}

/** configs: Array<[name, parsed json]> (every src/config/*.json but audio.json); tsFiles: Array<[path, text]>. */
export function collectIds(configs, tsFiles) {
  const ids = [];
  for (const [name, json] of configs) soundStrings(json, name, ids);
  const client = configs.find(([n]) => n === 'client.json')?.[1] ?? {};
  for (const s of client.footsteps?.surfaces ?? []) ids.push([`client.json footsteps.surfaces ${s[0]}`, s[1]]);
  if (client.footsteps?.default) ids.push(['client.json footsteps.default', client.footsteps.default]);
  for (const [file, text] of tsFiles) {
    for (const m of text.matchAll(/\b(?:play|sfx)\(\s*'([a-z0-9_]+)'/g)) ids.push([`${file}`, m[1]]);
  }
  return ids;
}

export function run() {
  const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const bank = read('src/config/audio.json');
  const configs = readdirSync('src/config').filter((f) => f.endsWith('.json') && f !== 'audio.json').sort().map((f) => [f, read(join('src/config', f))]);
  const fj = read('src/config/floors.json');
  const floors = real(fj.floors);
  const zones = new Set(floors.flatMap((f) => real(fj.floors[f].zones)));
  const ts = walk('src').map((p) => [p.replace(/\\/g, '/'), readFileSync(p, 'utf8')]);
  return check(bank, collectIds(configs, ts), floors, zones);
}

export function selftest() {
  const bank = {
    sounds: { door_open: { files: ['a.ogg'] }, amb_rain: { bed: 'rain', loop: true } },
    ambience: {
      floors: { lobby: { beds: { rain: 1, nope: 1 }, events: {}, loops: {}, phrases: { box: 1, ghost: 1 }, reverb: 'hall' } }, beds: { rain: { id: 'amb_rain' } },
      events: { drip: { id: 'drip', height: [-0.2, 0] } }, phrases: { box: { id: 'amb_rain', height: [-1, 1] } }, ending: { id: 'door_open', reverb: 'cave' },
      reverbs: { hall: {} }, zones: { default: {}, recepton: { rain: 1 } },
    },
  };
  const configs = [['client.json', { sfx: { doorOpen: 'door_open', slam: 'door_slam_typo' }, abilitySounds: { cut_lights: 'power_dwn' }, muffleSfx: 0.6 }]];
  return check(bank, collectIds(configs, [['x.ts', "audio.play('amb_rain')"]]), ['lobby', 'pool'], new Set(['reception']));
}
