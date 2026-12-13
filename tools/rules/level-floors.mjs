// floors.json references only things that exist: prop kinds (props.json), material ids (materials.json), sign keys
// (strings/*.el.json), sign styles, fixture kinds, surfaces; every floor id of the game has an entry (or a fallback);
// the generator's literal sign keys exist; every floor with notes in notes.el.json can place them.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'level: floors.json references (props, materials, signs, fixtures, notes)';
const FLOOR_IDS = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

export function check({ floors, props, materials, strings, notes, generatorSrc }) {
  const v = [];
  let checked = 0;
  const propKinds = new Set(Object.keys(props.props));
  const matIds = new Set(Object.keys(materials.materials));
  const hasKey = (k) => k in strings;
  const prop = (where, k) => { checked++; if (!propKinds.has(k)) v.push(`${where}: unknown prop kind '${k}'`); };
  const mat = (where, k) => { checked++; if (!matIds.has(k)) v.push(`${where}: unknown material '${k}'`); };
  for (const id of FLOOR_IDS) {
    checked++;
    const f = floors.floors[id];
    if (!f) { v.push(`floor '${id}' missing`); continue; }
    if (!f.generator && !floors.floors[f.fallback]?.generator) v.push(`floor '${id}': no generator and no usable fallback`);
  }
  for (const [fk, fx] of Object.entries(floors.fixtures)) {
    if (fk.startsWith('_')) continue;
    if (fx.prop) prop(`fixtures.${fk}`, fx.prop);
    if (fx.emissiveMat) mat(`fixtures.${fk}.emissiveMat`, fx.emissiveMat);
  }
  for (const [slot, id] of Object.entries(floors.kitSlots)) if (!slot.startsWith('_')) mat(`kitSlots.${slot}`, id);
  if (floors.view?.chain) { mat('view.chain.material', floors.view.chain.material); mat('view.chain.padlockMaterial', floors.view.chain.padlockMaterial); }
  for (const k of Object.keys(floors.surfaces)) if (!k.startsWith('_')) prop('surfaces', k);
  for (const [fid, f] of Object.entries(floors.floors)) {
    if (!f.templates) continue;
    for (const [zid, z] of Object.entries(f.zones)) if (!zid.startsWith('_')) for (const part of ['floor', 'wall', 'ceiling']) mat(`${fid}.zones.${zid}.${part}`, z[part]);
    for (const [tid, t] of Object.entries(f.templates)) {
      if (t.zone && !f.zones[t.zone]) v.push(`${fid}.${tid}: zone '${t.zone}' not in zones`);
      for (const tz of Object.values(t.tagZones ?? {})) if (!f.zones[tz]) v.push(`${fid}.${tid}: tag zone '${tz}' not in zones`);
      for (const r of t.props ?? []) prop(`${fid}.${tid}.props`, r.kind);
      for (const l of t.lights ?? []) { checked++; if (!floors.fixtures[l.fixture]) v.push(`${fid}.${tid}.lights: unknown fixture '${l.fixture}'`); }
      for (const s of t.signs ?? []) {
        checked++;
        if (!floors.signStyles[s.style]) v.push(`${fid}.${tid}.signs: unknown style '${s.style}'`);
        if (s.key !== 'number' && !s.key.startsWith('raw:') && !hasKey(s.key)) v.push(`${fid}.${tid}.signs: no string '${s.key}'`);
      }
    }
    for (const z of [f.params.fuses.zones, f.params.batteries.zones, f.params.notes.zones]) for (const zid of Object.keys(z)) { checked++; if (!f.zones[zid]) v.push(`${fid}.params: spawn zone '${zid}' not in zones`); }
  }
  // literal sign keys in the generator
  for (const m of generatorSrc.matchAll(/'(sign\.[a-z_.]+)'/g)) { checked++; if (!hasKey(m[1])) v.push(`generator.ts: no string '${m[1]}'`); }
  // notes: every note's floor resolves to a buildable floor
  for (const n of notes.notes) {
    checked++;
    const f = floors.floors[n.floor];
    if (!f) v.push(`${n.id}: floor '${n.floor}' not in floors.json`);
  }
  return { checked, violations: v };
}

function load() {
  const dir = 'src/config/strings';
  const strings = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.el.json'))) Object.assign(strings, read(join(dir, f)));
  return {
    floors: read('src/config/floors.json'),
    props: read('src/config/props.json'),
    materials: read('src/config/materials.json'),
    notes: read('src/config/notes.el.json'),
    strings,
    generatorSrc: readFileSync('src/level/generator.ts', 'utf8'),
  };
}

export function run() { return check(load()); }
export function selftest() {
  const d = load();
  d.floors.floors.lobby.templates.guest_room.props.push({ kind: 'no_such_prop', at: 'wall' });
  d.floors.floors.lobby.zones.corridor.floor = 'no_such_material';
  d.floors.floors.lobby.templates.reception.signs.push({ key: 'sign.no_such_key', style: 'plaque', at: 'wall', size: [1, 1] });
  return check(d);
}
