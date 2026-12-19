// Hunt HUD, note reader, reel and ending data (owner: ui). Derived from the configs the screens read at runtime:
// - every ability a monster player can have (monsters.json hunt.abilities, hunt.json alwaysAllowed / extraAbilities /
//   abilities) has a name ui.ability.<id>;
// - a survivor line ui.hunt.hit.<id> exists only for an ability that is announced to everyone (hunt.json
//   announce 'all'): a line for a deceptive one (fake_ping, drip, swap...) would tell survivors it was the monster;
// - every survivor line has a ui.json hunt.hitReach entry (who it reaches: everyone, or within a config distance that
//   resolves to a positive number) and every entry has its line (UI.abilityHit shows nothing without both);
// - ui.json hunt.hints point at real monsters.json fields (a typo would silently never show) and real strings;
// - the reel caption, note reader, ending and Hunt-minimum strings carry the placeholders the code fills;
// - notes.el.json finale has the title/intro the lobby shows and a non-empty ending the ending screen plays.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'ui: hunt abilities, survivor lines, hints, reel/note/ending strings';

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
function at(obj, path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }

export function load() {
  const dir = 'src/config/strings';
  const strings = {};
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.el.json'))) Object.assign(strings, read(join(dir, f)));
  return {
    strings,
    monsters: read('src/config/monsters.json'),
    hunt: existsSync('src/config/hunt.json') ? read('src/config/hunt.json') : null,
    ui: read('src/ui/ui.json'),
    notes: read('src/config/notes.el.json'),
    controls: read('src/config/controls.json'),
    tuning: read('src/config/tuning.json'),
  };
}

const placeholders = (s) => new Set([...String(s ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

export function check(d) {
  const v = [];
  let checked = 0;
  const has = (k, where) => { checked++; if (!(k in d.strings)) v.push(`${where}: missing string ${k}`); };

  // ── every ability id the monster player can get has a name ──
  const ids = new Set();
  for (const [kind, def] of Object.entries(d.monsters)) {
    if (kind.startsWith('_')) continue;
    for (const id of def.hunt?.abilities ?? []) ids.add(id);
  }
  if (!d.hunt) v.push('src/config/hunt.json missing (ability cooldowns / announce)');
  for (const id of d.hunt?.alwaysAllowed ?? []) ids.add(id);
  for (const list of Object.values(d.hunt?.extraAbilities ?? {})) for (const id of list) ids.add(id);
  for (const id of Object.keys(d.hunt?.abilities ?? {})) ids.add(id);
  for (const id of [...ids].sort()) has(`ui.ability.${id}`, `ability ${id}`);
  // the HUD shows keys 1..4: monsters with more abilities than ability keys would lose some
  const abilityKeys = Object.keys(d.controls.bindings).filter((a) => /^ability\d+$/.test(a)).length;
  for (const [kind, def] of Object.entries(d.monsters)) {
    if (kind.startsWith('_')) continue;
    const always = d.hunt?.alwaysAllowed ?? [];
    const list = [...(def.hunt?.abilities ?? []), ...(d.hunt?.extraAbilities?.[kind] ?? [])].filter((id, i, a) => a.indexOf(id) === i && !always.includes(id));
    checked++;
    if (list.length > abilityKeys) v.push(`monster ${kind}: ${list.length} abilities but only ${abilityKeys} ability keys in controls.json`);
  }

  // ── survivor lines: only for abilities announced to everyone ──
  for (const k of Object.keys(d.strings).filter((k) => k.startsWith('ui.hunt.hit.'))) {
    const id = k.slice('ui.hunt.hit.'.length);
    checked++;
    const a = d.hunt?.abilities?.[id];
    if (!a) v.push(`${k}: no such ability in hunt.json`);
    else if (a.announce !== 'all') v.push(`${k}: ability ${id} is announce '${a.announce}' (deceptive): a survivor line would give it away`);
  }

  // ── who a survivor line reaches (UI.abilityHit -> catalog abilityReaches) ──
  const reach = d.ui.hunt?.hitReach ?? {};
  const sources = { hunt: d.hunt, tuning: d.tuning };
  for (const k of Object.keys(d.strings).filter((k) => k.startsWith('ui.hunt.hit.'))) {
    const id = k.slice('ui.hunt.hit.'.length);
    checked++;
    if (!reach[id]) v.push(`${k}: no ui.json hunt.hitReach.${id} entry (the line would never show)`);
  }
  for (const [id, r] of Object.entries(reach)) {
    checked++;
    if (!(`ui.hunt.hit.${id}` in d.strings)) v.push(`ui.json hunt.hitReach.${id}: no string ui.hunt.hit.${id}`);
    if (!d.hunt?.abilities?.[id]) v.push(`ui.json hunt.hitReach.${id}: no such ability in hunt.json`);
    if (r.everyone === true) continue;
    const [src, ...rest] = String(r.from ?? '').split('.');
    const val = sources[src] ? at(sources[src], rest.join('.')) : undefined;
    if (!(typeof val === 'number' && val > 0)) v.push(`ui.json hunt.hitReach.${id}.from '${r.from}': not a positive number in hunt.json / tuning.json (nobody would get the line)`);
    if (r.plusM !== undefined && !(typeof r.plusM === 'number' && r.plusM >= 0)) v.push(`ui.json hunt.hitReach.${id}.plusM: not a non-negative number`);
  }

  // ── reminder lines derived from monster fields (an entry without a field is shown for every monster) ──
  for (const h of d.ui.hunt?.hints ?? []) {
    has(h.key, 'ui.json hunt.hints');
    // keyAction fills {key} with the key bound to that action: the action must exist and the line must say {key}
    checked++;
    const ph = placeholders(d.strings[h.key]);
    if (h.keyAction !== undefined && !(h.keyAction in (d.controls.bindings ?? {}))) v.push(`ui.json hunt.hints ${h.key}: keyAction '${h.keyAction}' is not a controls.json binding`);
    if (h.keyAction !== undefined && !ph.has('key')) v.push(`ui.json hunt.hints ${h.key}: keyAction set but the line has no {key}`);
    if (h.keyAction === undefined && ph.size) v.push(`ui.json hunt.hints ${h.key}: placeholders ${[...ph].join(',')} that nothing fills`);
    if (h.field === undefined) continue;
    checked++;
    const kinds = Object.entries(d.monsters).filter(([k]) => !k.startsWith('_'));
    if (!kinds.some(([, def]) => at(def, h.field) !== undefined)) v.push(`ui.json hunt.hints: no monster has the field ${h.field}`);
    else if (!kinds.some(([, def]) => at(def, h.field) === h.equals)) v.push(`ui.json hunt.hints: no monster has ${h.field} = ${JSON.stringify(h.equals)} (the line never shows)`);
  }
  has('ui.hunt.observed', 'hunter HUD'); has('ui.hunt.in_reach', 'hunter HUD');
  has('ui.hunt.survivors', 'hunter HUD'); has('ui.hunt.survivors_one', 'hunter HUD (tn singular)');

  // ── strings whose placeholders the code fills ──
  const need = {
    'ui.reel.caption': ['n', 'total', 'name', 'time', 'points'],
    'ui.reel.caption_one': ['n', 'total', 'name', 'time', 'points'],
    'ui.reel.caption_nopoints': ['n', 'total', 'name', 'time'],
    'ui.note.archive': ['n', 'total'],
    'ui.note.close': ['key'],
    'ui.note.all_found': ['total'],
    'ui.note.all_found_soon': ['total'],
    'ui.hunt.survivors': ['n', 'total'],
    'ui.hunt.survivors_one': ['n', 'total'],
    'ui.lobby.abilities': ['list'],
    // the Hunt minimum is hunt.json minPlayers in both places (errorScreen fills {min}, the lobby {n}): a number
    // written into the text would drift from the one net enforces
    'err.hunt_needs_players': ['min'],
    'lobby.hunt_min': ['n'],
  };
  for (const [k, ps] of Object.entries(need)) {
    has(k, 'placeholders');
    if (!(k in d.strings)) continue;
    const got = placeholders(d.strings[k]);
    for (const p of ps) { checked++; if (!got.has(p)) v.push(`${k}: placeholder {${p}} missing ("${d.strings[k]}")`); }
    for (const p of got) if (!ps.includes(p)) v.push(`${k}: unknown placeholder {${p}} (the code does not fill it)`);
  }
  for (const k of ['ui.reel.skip', 'ui.reel.loading', 'ui.reel.done', 'ui.note.new', 'ui.note.known', 'ui.note.live', 'ui.ending.hint',
    'ui.ending.continue', 'ui.ending.thanks', 'ui.lobby.in_round', 'ui.lobby.in_round.wait', 'ui.pause.solo', 'ui.pause.live',
    'ui.unlocks.secret', 'ui.unlocks.secret.desc', 'ui.archive.all_found', 'ui.archive.all_found_soon', 'ui.archive.finale_ready']) has(k, 'new screens');
  // error codes the client shows (net NetErrorCode / closed.code): each needs a title and a body
  for (const k of ['reel_lost', 'hunt_needs_players']) { has(`err.${k}`, 'error screen'); has(`err.${k}.title`, 'error screen'); }

  // ── finale text in notes.el.json ──
  const f = d.notes.finale ?? {};
  for (const k of ['title', 'intro']) { checked++; if (typeof f[k] !== 'string' || !f[k].trim()) v.push(`notes.el.json finale.${k} missing`); }
  checked++;
  if (!Array.isArray(f.ending) || !f.ending.length || f.ending.some((x) => typeof x !== 'string' || !x.trim())) v.push('notes.el.json finale.ending must be a non-empty list of lines');

  // ── ending timings are positive seconds ──
  for (const [k, x] of Object.entries(d.ui.ending ?? {})) { checked++; if (!(typeof x === 'number' && x >= 0)) v.push(`ui.json ending.${k}: not a non-negative number`); }
  if (!d.ui.ending) v.push('ui.json ending block missing');
  return { checked, violations: v };
}

export function run() { return check(load()); }

export function selftest() {
  const d = load();
  d.strings = { ...d.strings };
  d.strings['ui.hunt.hit.fake_ping'] = 'planted'; // planted: a line that gives a deceptive ability away
  delete d.strings['ui.ability.lunge']; // planted: an ability without a name
  d.strings['ui.reel.caption'] = 'no placeholders'; // planted: caption that drops its numbers
  d.ui = JSON.parse(JSON.stringify(d.ui));
  d.ui.hunt.hints.push({ field: 'visibleTo', equals: 'camcoder', key: 'ui.hunt.hint.camcorder' }); // planted: typo, never shows
  d.ui.hunt.hitReach.slam_door = { from: 'tuning.noise.door_slamm' }; // planted: a reach path that resolves to nothing
  delete d.ui.hunt.hitReach.bell; // planted: a survivor line with no reach entry (never shown)
  d.ui.hunt.hints.push({ key: 'ui.hunt.hint.use', keyAction: 'uze' }); // planted: a key line for an action that does not exist
  d.ui.hunt.hints.push({ key: 'ui.hunt.hint.camcorder', keyAction: 'use' }); // planted: keyAction on a line without {key}
  delete d.strings['err.reel_lost.title']; // planted: an error code the client shows without a title
  d.strings['err.hunt_needs_players'] = 'The Hunt needs at least two players.'; // planted: the minimum written as a word
  return check(d);
}
