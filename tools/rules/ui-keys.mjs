// UI data integrity (owner: ui). Every string key the UI builds at runtime (t(`err.${code}`), labelKey/nameKey in
// configs, ping/month/effect/life keys) exists; unlocks.json is well formed and covers every FloorId; gear effects
// target real tuning numbers; CC-BY assets name their author (the credits screen shows them); no NC licences.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'ui: runtime string keys, unlocks.json, credits data';

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
function unionOf(src, typeName) {
  const m = new RegExp(`type ${typeName}\\s*=([^;]+);`).exec(src);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
}
function closedReasons(api) {
  const m = /closed:\s*\{\s*reason:\s*([^}]+)\}/.exec(api);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
}
function at(obj, path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }

export function load() {
  const dir = 'src/config/strings';
  const strings = {};
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.el.json'))) Object.assign(strings, read(join(dir, f)));
  const types = readFileSync('src/sim/types.ts', 'utf8');
  const models = readFileSync('src/ui/models.ts', 'utf8');
  const api = readFileSync('docs/API.md', 'utf8');
  const licences = existsSync('docs/licenses') ? readdirSync('docs/licenses').filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join('docs/licenses', f), 'utf8')]) : [];
  return {
    strings,
    controls: read('src/config/controls.json'),
    quality: read('src/config/quality.json'),
    monsters: read('src/config/monsters.json'),
    unlocks: read('src/config/unlocks.json'),
    tuning: read('src/config/tuning.json'),
    notes: read('src/config/notes.el.json'),
    client: read('src/config/client.json'),
    ui: read('src/ui/ui.json'),
    floorIds: unionOf(types, 'FloorId'),
    modes: unionOf(types, 'GameMode'),
    lives: unionOf(types, 'PlayerLife'),
    outcomes: unionOf(types, 'RoundOutcome'),
    timerReasons: unionOf(models, 'TimerReason'),
    hintIds: unionOf(models, 'HintId'),
    netErrors: unionOf(api, 'NetErrorCode'),
    closedReasons: closedReasons(api),
    licences,
  };
}

export function check(d) {
  const v = [];
  let checked = 0;
  const key = (k, where) => {
    checked++;
    if (k.startsWith('notes:')) { if (typeof at(d.notes, k.slice(6)) !== 'string') v.push(`${where}: ${k} not found in notes.el.json`); return; }
    if (!(k in d.strings)) v.push(`${where}: missing string ${k}`);
  };
  for (const [a, b] of Object.entries(d.controls.bindings)) key(b.labelKey, `controls.json ${a}`);
  for (const q of ['low', 'medium', 'high']) key(d.quality[q].labelKey, `quality.json ${q}`);
  key('settings.quality.auto', 'settings quality');
  for (const [m, def] of Object.entries(d.monsters)) { if (m.startsWith('_')) continue; key(def.nameKey, `monsters.json ${m}`); key(def.descKey, `monsters.json ${m}`); }
  for (const kind of d.client.ping.order) key(`ui.ping.${kind}`, 'client.json ping.order');
  if (!d.netErrors.length) v.push('docs/API.md: NetErrorCode union not found');
  for (const code of [...d.netErrors, 'in_progress', 'unknown']) { key(`err.${code}`, 'net error'); key(`err.${code}.title`, 'net error'); }
  // SessionEvents.closed.reason values reach ui.error() too (client maps some, the UI must not fall back to "unknown")
  if (!d.closedReasons.length) v.push('docs/API.md: SessionEvents closed reason union not found');
  for (const r of d.closedReasons) { if (r === 'host_left') continue; key(`err.${r}`, 'closed reason'); key(`err.${r}.title`, 'closed reason'); }
  for (let i = 1; i <= 12; i++) key(`ui.month.${i}`, 'camcorder date');
  for (const bus of ['master', 'sfx', 'amb', 'music', 'ui']) key(`settings.vol.${bus}`, 'volume bus');
  for (const m of d.modes) { key(`lobby.mode.${m}`, 'GameMode'); key(`lobby.mode.${m}.desc`, 'GameMode'); }
  for (const l of d.lives) key(`ui.life.${l}`, 'PlayerLife');
  // wave 4: the stopped clock says why (hud.ts timerFace), every reason has words
  if (!d.timerReasons.length) v.push('src/ui/models.ts: TimerReason union not found');
  for (const r of d.timerReasons) key(`ui.hud.timer.${r}`, 'TimerReason');
  // solo wording: what the UI switches to for one player (ui.loading <key>.solo, the catch line, debrief outcomes)
  key('ui.loading.step.players.solo', 'solo loading step');
  key('ui.hud.downed.solo', 'solo catch line');
  // the HUD's stillness clock: the walking keys are real actions (a typo would make every player "still")
  const moveActions = d.ui.hud?.moveActions ?? [];
  if (!moveActions.length) v.push('ui.json hud.moveActions missing or empty');
  for (const a of moveActions) { checked++; if (!(a in d.controls.bindings)) v.push(`ui.json hud.moveActions: unknown action ${a}`); }
  for (const o of ['all_escaped', 'none_escaped', 'escaped_no_shot']) key(`outcome.${o}.solo`, 'solo debrief outcome');
  for (const o of d.outcomes) key(`outcome.${o}`, 'RoundOutcome');
  // first-round help: the HintId union (what the client may ask for) = ui.json help.hints.list, each with words;
  // card rows name real actions with a label (ui.card.<action> or the action's own labelKey)
  const hintList = Object.keys(d.ui.help?.hints?.list ?? {});
  if (!d.hintIds.length) v.push('src/ui/models.ts: HintId union not found');
  for (const id of d.hintIds) { checked++; if (!hintList.includes(id)) v.push(`models.ts HintId ${id} is not in ui.json help.hints.list`); }
  for (const id of hintList) {
    checked++;
    if (!d.hintIds.includes(id)) v.push(`ui.json help.hints.list ${id} is not in models.ts HintId`);
    key(`ui.hint.${id}`, 'ui.json help.hints');
    const ka = d.ui.help.hints.list[id].keyAction;
    if (ka) {
      checked++;
      if (!(ka in d.controls.bindings)) v.push(`ui.json help.hints ${id}: unknown keyAction ${ka}`);
      if (`ui.hint.${id}` in d.strings && !d.strings[`ui.hint.${id}`].includes('{key}')) v.push(`ui.hint.${id} names a key (keyAction ${ka}) but has no {key}`);
    }
  }
  for (const row of d.ui.help?.card?.rows ?? []) for (const a of row) {
    checked++;
    if (!(a in d.controls.bindings)) { v.push(`ui.json help.card: unknown action ${a}`); continue; }
    if (!(`ui.card.${a}` in d.strings) && !(d.controls.bindings[a].labelKey in d.strings)) v.push(`ui.json help.card: action ${a} has no label`);
  }
  for (const k of ['ui.play.click', 'ui.play.esc', 'debrief.hunter.won', 'debrief.hunter.won.all', 'debrief.hunter.won.closed', 'debrief.hunter.lost', 'debrief.hunter.lost.one', 'debrief.hunter.lost.all', 'debrief.hunter.caught', 'debrief.col.caught', 'debrief.monster_caught', 'debrief.monster_caught_one', 'debrief.unlock.affordable_more']) key(k, 'wave-4 ui');
  for (const tag of d.ui.clipTagPriority) key(`debrief.clip.${tag}`, 'ui.json clipTagPriority');
  for (const g of d.ui.controlGroups) {
    key(g.key, 'ui.json controlGroups');
    for (const a of g.actions) { checked++; if (!(a in d.controls.bindings)) v.push(`ui.json controlGroups: unknown action ${a}`); }
  }
  for (const k of [...new Set(d.notes.notes.map((n) => n.kind))]) key(`ui.archive.kind.${k}`, 'notes.el.json kind');
  if (!('ui.loading.flavour.1' in d.strings)) v.push('no ui.loading.flavour.1');
  // co-op-only flavour lines (left out for one player) must name real lines
  for (const n of d.ui.loading?.coopOnly ?? []) key(`ui.loading.flavour.${n}`, 'ui.json loading.coopOnly');
  // count-dependent keys read through format.ts tn() (singular forms)
  for (const k of ['ui.credits.licence_count_one', 'ui.unlocks.short_one']) key(k, 'tn() singular');

  // unlocks.json
  const u = d.unlocks;
  const hex = /^#[0-9a-f]{6}$/i;
  const ids = (list, what) => { const s = new Set(); for (const it of list) { checked++; if (s.has(it.id)) v.push(`unlocks.json ${what}: duplicate id ${it.id}`); s.add(it.id); if (!Number.isInteger(it.cost) || it.cost < 0) v.push(`unlocks.json ${what} ${it.id}: bad cost ${it.cost}`); } return s; };
  const floors = ids(u.floors, 'floors');
  for (const f of d.floorIds) { checked++; if (!floors.has(f)) v.push(`unlocks.json floors: FloorId ${f} has no entry (floor costs live only here)`); }
  for (const f of floors) if (!d.floorIds.includes(f)) v.push(`unlocks.json floors: ${f} is not a FloorId`);
  for (const f of u.floors) { key(f.nameKey, `unlocks.json floor ${f.id}`); key(f.descKey, `unlocks.json floor ${f.id}`); }
  ids(u.outfits, 'outfits');
  if (u.outfits.length < 6 || u.outfits.length > 8) v.push(`unlocks.json: ${u.outfits.length} outfits (6..8 wanted)`);
  if (!u.outfits.some((o) => o.cost === 0)) v.push('unlocks.json: no free outfit');
  for (const o of u.outfits) {
    key(o.nameKey, `unlocks.json outfit ${o.id}`);
    for (const c of ['jacket', 'pants', 'shoes', 'hair', 'accent']) { checked++; if (!hex.test(o.colours?.[c] ?? '')) v.push(`unlocks.json outfit ${o.id}: colour ${c} is not #rrggbb`); }
    if (o.colours?.skin !== undefined && !hex.test(o.colours.skin)) v.push(`unlocks.json outfit ${o.id}: skin is not #rrggbb`);
    for (const p of o.parts) { checked++; if (!u.partNames.includes(p)) v.push(`unlocks.json outfit ${o.id}: unknown part ${p}`); }
  }
  ids(u.gear, 'gear');
  for (const g of u.gear) {
    key(g.nameKey, `unlocks.json gear ${g.id}`); key(g.descKey, `unlocks.json gear ${g.id}`);
    for (const [eff, mult] of Object.entries(g.effects)) {
      checked++;
      if (typeof mult !== 'number' || !(mult > 0)) v.push(`unlocks.json gear ${g.id}: effect ${eff} must be a positive multiplier`);
      key(`ui.effect.${eff}`, `gear effect ${eff}`);
      const targets = u.effectTargets[eff];
      if (!targets?.length) v.push(`unlocks.json: effect ${eff} has no effectTargets`);
      for (const p of targets ?? []) {
        checked++;
        const x = at(d.tuning, p);
        const ok = typeof x === 'number' || (Array.isArray(x) && x.length > 0 && x.every((n) => typeof n === 'number'));
        if (!ok) v.push(`unlocks.json effectTargets ${eff}: tuning.${p} is not a number or a number array`);
      }
    }
  }
  if (!(Number.isInteger(u.gearSlots) && u.gearSlots > 0)) v.push('unlocks.json: gearSlots must be a positive integer');
  // availability: listed ids/effects must exist (a typo would silently sell a stub monster)
  for (const m of u.availability?.monstersComingSoon ?? []) { checked++; if (!(m in d.monsters)) v.push(`unlocks.json availability: unknown monster ${m}`); }
  for (const e of u.availability?.effectsApplied ?? []) { checked++; if (!(e in u.effectTargets)) v.push(`unlocks.json availability: unknown effect ${e}`); }
  if (!u.availability) v.push('unlocks.json: availability block missing');

  // licences shown in the credits
  for (const [file, md] of d.licences) {
    for (const line of md.split(/\r?\n/)) {
      if (!line.trim().startsWith('|') || /^\|\s*-/.test(line.trim())) continue;
      const cells = line.split('|').map((c) => c.trim());
      const lic = cells.find((c) => /\bCC[- ]?BY|CC0|licen[cs]e/i.test(c)) ?? '';
      if (/licen[cs]e/i.test(lic)) continue; // header row
      checked++;
      if (/\bNC\b|NonCommercial/i.test(line)) v.push(`${file}: non-commercial licence not allowed: ${line.slice(0, 80)}`);
      if (/\bCC[- ]?BY\b/i.test(lic) && !/CC0/i.test(lic) && cells.filter(Boolean).length < 4) v.push(`${file}: CC-BY row without enough fields to credit: ${line.slice(0, 80)}`);
    }
  }
  return { checked, violations: v };
}

export function run() { return check(load()); }

export function selftest() {
  const d = load();
  d.unlocks = JSON.parse(JSON.stringify(d.unlocks));
  d.unlocks.floors = d.unlocks.floors.filter((f) => f.id !== 'pool'); // planted: a floor without a cost entry
  d.strings = { ...d.strings };
  delete d.strings['err.ice_failed']; // planted: a runtime key that is gone
  delete d.strings['err.failed.title']; // planted: a closed reason without its title
  delete d.strings['ui.hud.timer.caught']; // planted: a stopped-clock reason without words
  d.ui = JSON.parse(JSON.stringify(d.ui));
  d.ui.help.hints.list.ghost = {}; // planted: a hint the client cannot ask for (not in HintId) and without words
  d.unlocks.availability = { ...d.unlocks.availability, monstersComingSoon: ['manequins'] }; // planted: typo
  d.ui.hud.moveActions = [...d.ui.hud.moveActions, 'foward']; // planted: a walking key that is no action
  return check(d);
}
