// floors.json references only things that exist: prop kinds (props.json), material ids (materials.json), sign keys
// (strings/*.el.json), sign styles, fixture kinds, surfaces; every floor id of the game has an entry (or a fallback);
// the generator's literal sign keys exist; every floor with notes in notes.el.json can place them. Floors are read with
// their 'extends' chain applied (as level/catalog.ts does); 'bands' plans name only existing templates (the start hall
// a 'hall'); the exit's panel template holds a prop rule of that name; objective item kinds exist in props.json items;
// zone kit pieces exist in kit.json pieces or kit.glb. Door aim spheres (view.interact door / double / exit) never show a
// prompt the Sim refuses (radius + margin <= objectives.json rules.interactSlackM: the prompt shows within
// interactRange + radius of the centre, the Sim acts within interactRange + slack) and a level look from the standing
// and the crouched eye (tuning.json) hits them; lightStates.oldTubeScale and the groups' overrides lie in (0, 1].
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'level: floors.json references (props, materials, signs, fixtures, notes, plans, panels, pieces)';
const FLOOR_IDS = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

function mergeDeep(base, over) {
  if (over === undefined) return base;
  if (!base || typeof base !== 'object' || Array.isArray(base) || !over || typeof over !== 'object' || Array.isArray(over)) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = mergeDeep(out[k], over[k]);
  return out;
}
/** A floor with its 'extends' chain applied (zones / templates by key, params merged per key, arrays replaced). */
function resolved(floors, id, depth = 0) {
  const d = floors.floors[id];
  if (!d || !d.extends || depth > 6) return d;
  const b = resolved(floors, d.extends, depth + 1) ?? {};
  return { ...b, ...d, params: mergeDeep(b.params, d.params), zones: { ...(b.zones ?? {}), ...(d.zones ?? {}) }, templates: { ...(b.templates ?? {}), ...(d.templates ?? {}) } };
}

const PROMPT_MARGIN_M = 0.05;

export function check({ floors, props, materials, strings, notes, generatorSrc, kitPieces, objectives, tuning }) {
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
  // item surfaces: only where a searching player looks (surfaceBand), and on top of the prop's collision (an item set
  // into the solid box is out of sight and out of reach)
  const band = floors.surfaceBand;
  if (!Array.isArray(band) || band.length !== 2) v.push('surfaceBand: [min, max] missing');
  for (const [k, sf] of Object.entries(floors.surfaces)) {
    if (k.startsWith('_') || !props.props[k] || !band) continue;
    checked++;
    const pc = props.props[k];
    const y = sf.y === 'top' ? pc.size[1] : sf.y;
    if (!(y >= band[0] && y <= band[1])) v.push(`surfaces.${k}: height ${y} m outside surfaceBand [${band[0]}, ${band[1]}]`);
    const cols = pc.col ?? null;
    const top = cols ? Math.max(...cols.map((c) => c[4])) : pc.size[1];
    if (cols && cols.length && y < top - 1e-6) v.push(`surfaces.${k}: height ${y} m is inside its collision box (top ${top} m)`);
  }
  for (const fid of Object.keys(floors.floors)) {
    const f = resolved(floors, fid);
    if (!f || !f.templates || !f.generator) continue;
    const tpl = (where, t) => { checked++; if (!f.templates[t]) v.push(`${fid}.${where}: no template '${t}'`); };
    for (const [zid, z] of Object.entries(f.zones)) if (!zid.startsWith('_')) for (const part of ['floor', 'wall', 'ceiling']) mat(`${fid}.zones.${zid}.${part}`, z[part]);
    for (const [zid, z] of Object.entries(f.zones)) for (const piece of Object.values(z.pieces ?? {})) { checked++; if (!kitPieces.has(piece)) v.push(`${fid}.zones.${zid}.pieces: no kit piece '${piece}'`); }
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
    const PL = f.params.plan;
    if (f.generator === 'bands') {
      checked++;
      if (!PL) v.push(`${fid}: generator 'bands' without params.plan`);
      else {
        for (const band of ['north', 'west', 'east', 'south']) {
          for (const b of PL[band].blocks ?? []) tpl(`plan.${band}.blocks`, b.tpl);
          for (const t of PL[band].fill.tpl) tpl(`plan.${band}.fill`, t);
        }
        tpl('plan.south.hall', PL.south.hall.tpl);
        if (PL.south.hall.porch) tpl('plan.south.hall.porch', PL.south.hall.porch);
        for (const t of PL.core.through) tpl('plan.core.through', t.tpl);
        for (const t of [...PL.core.blocks, ...PL.core.fill]) tpl('plan.core', t);
        tpl('plan.exitPorch', PL.exitPorch);
        checked++;
        if (f.templates[PL.south.hall.tpl]?.shape !== 'hall') v.push(`${fid}: plan.south.hall '${PL.south.hall.tpl}' is not a 'hall' template`);
      }
    }
    const panel = f.params.panel ?? { template: 'electrical', prop: 'panel' };
    if (panel.at === 'exit') prop(`${fid}.params.panel`, panel.prop);
    else {
      tpl('params.panel', panel.template);
      checked++;
      if (!(f.templates[panel.template]?.props ?? []).some((r) => r.name === panel.prop)) v.push(`${fid}.params.panel: template '${panel.template}' has no prop rule named '${panel.prop}'`);
    }
    for (const k of f.params.fuses.kinds ?? []) { checked++; if (!props.items[k.item]) v.push(`${fid}.params.fuses.kinds: no item '${k.item}' in props.json items`); }
    for (const [from, to] of Object.entries(f.params.signKeys ?? {})) {
      if (from.startsWith('_')) continue;
      checked++;
      if (!hasKey(from)) v.push(`${fid}.params.signKeys: no string '${from}'`);
      if (!hasKey(to)) v.push(`${fid}.params.signKeys: no string '${to}'`);
    }
  }
  // door prompts: never one E would not act on, always hit by a level look (standing / crouched)
  const slack = objectives.rules.interactSlackM, eyes = [tuning.player.eyeStand, tuning.player.eyeCrouch];
  for (const k of ['door', 'double', 'exit']) {
    const a = floors.view?.interact?.[k];
    checked++;
    if (!a) { v.push(`view.interact.${k} missing`); continue; }
    if (!(a.radius + PROMPT_MARGIN_M <= slack + 1e-9)) v.push(`view.interact.${k}: radius ${a.radius} m + ${PROMPT_MARGIN_M} > interactSlackM ${slack} (the prompt shows where the Sim refuses E)`);
    for (const e of eyes) if (!(Math.abs(e - a.y) < a.radius)) v.push(`view.interact.${k}: a level look from the eye at ${e} m misses the sphere (y ${a.y}, r ${a.radius})`);
  }
  // weak old tubes: a share of the kind's intensity
  const scales = [['lightStates', floors.lightStates.oldTubeScale], ['lightStates.emergency', floors.lightStates.emergency?.oldTubeScale]];
  for (const fid of Object.keys(floors.floors)) for (const [zid, z] of Object.entries(floors.floors[fid].zones ?? {})) if (z?.lights) scales.push([`${fid}.zones.${zid}.lights`, z.lights.oldTubeScale]);
  for (const [where, x] of scales) { checked++; if (x !== undefined && !(x > 0 && x <= 1)) v.push(`${where}.oldTubeScale ${x} outside (0, 1]`); }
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

/** Kit node names: kit.json pieces, plus the nodes of public/assets/models/kit.glb when it exists (door leaves). */
function kitPieceNames() {
  const out = new Set(Object.keys(read('src/config/kit.json').pieces));
  const glb = 'public/assets/models/kit.glb';
  if (existsSync(glb)) {
    const b = readFileSync(glb);
    const json = JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString('utf8'));
    for (const n of json.nodes ?? []) if (n.name) out.add(n.name);
  }
  return out;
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
    objectives: read('src/config/objectives.json'),
    tuning: read('src/config/tuning.json'),
    kitPieces: kitPieceNames(),
  };
}

export function run() { return check(load()); }

/** Eleven planted violations, every one must be reported: a prop kind, a material, a sign key, a plan template, a panel
 *  template without its prop rule, a zone kit piece, a sign key remap target, an item surface below the band, the first
 *  wave-4 door sphere (r 0.75: 'E' shown up to 2.85 m, the Sim acts within 2.7), wave 3's (y 1.0 / r 0.6: a level look
 *  from the standing eye passes over it), an old tube brighter than new. */
export function selftest() {
  const d = load();
  d.floors.floors.lobby.templates.guest_room.props.push({ kind: 'no_such_prop', at: 'wall' });
  d.floors.floors.lobby.zones.corridor.floor = 'no_such_material';
  d.floors.floors.lobby.templates.reception.signs.push({ key: 'sign.no_such_key', style: 'plaque', at: 'wall', size: [1, 1] });
  d.floors.floors.pool.params.plan.core.through[0].tpl = 'no_such_template';
  d.floors.floors.basement.params.panel.template = 'kitchen';
  d.floors.floors.lobby.zones.stair.pieces.leaf = 'KIT_no_such_leaf';
  d.floors.floors.finale.params.signKeys = { 'sign.directory': 'sign.no_such_remap' };
  d.floors.surfaces.coffee_table = { y: 'top', offset: [0, 0], area: [0.4, 0.18] }; // 0.45 m: below the band (wave 3)
  d.floors.view.interact.door = { y: 1.15, radius: 0.75 };
  d.floors.view.interact.exit = { y: 1.0, radius: 0.55 };
  d.floors.floors.pool.zones.spa.lights = { ...d.floors.floors.pool.zones.spa.lights, oldTubeScale: 1.4 };
  const r = check(d);
  const want = ['no_such_prop', 'no_such_material', 'sign.no_such_key', 'no_such_template', "no prop rule named 'panel'", 'KIT_no_such_leaf', 'sign.no_such_remap', 'surfaces.coffee_table: height', 'view.interact.door: radius 0.75', 'view.interact.exit: a level look from the eye at 1.62', 'pool.zones.spa.lights.oldTubeScale 1.4'];
  const missed = want.filter((w) => !r.violations.some((x) => x.includes(w)));
  return { checked: r.checked, violations: missed.length ? [] : r.violations };
}
