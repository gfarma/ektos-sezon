// Sim config references resolve (owner: sim). Data names code tables; when they drift apart nothing errors at load,
// the monster just silently does nothing. Checks:
//  - monsters.json <kind>.brain is a key of BRAINS in src/sim/ai/brains.ts
//  - director.json scares.kinds[*].target / .effect are keys of FINDERS / EFFECTS in src/sim/director/director.ts,
//    phases are build_up|peak|relax, 'to' is all|player, hints define every phase
//  - objectives.json shots[*].target is a key of FINDERS in src/sim/objective.ts
//  - every objective text key the HUD can ask for exists in src/config/strings/objectives.el.json
//    (perMonster -> one per monsters.json kind, roomVariant -> '.room' too, exits, obj.exit.open, obj.shot.done)
//  - shot texts and params agree: every {placeholder} is a param the shot provides, and a rolled 'dist' is told to
//    the player (the Sim refuses footage from farther away, so a text without {dist} hides the rule)
//  - hunt mode: every ability a monster may use (monsters.json hunt.abilities + hunt.json alwaysAllowed/extraAbilities)
//    has a hunt.json abilities entry (cooldownS > 0, announce all|hunter) and a function in src/sim/hunt.ts ABILITIES
//  - objectives.json floors pools: floor ids exist in floors.json, pool exit/shot keys exist, exit item kinds are
//    ItemKinds (src/sim/types.ts), a zone shot has a text per zone (zoneVariant), monsterFilter names real brains /
//    visibleTo values
//  - the statue rule's screen (director.json statue.observerVFovDeg / observerAspect) is at least as wide as any view a
//    client may show: the largest FOV setting (src/persist/defaults.json ranges.fov) and client.json camera.fov, at
//    16:9 or wider (a narrower observer lets a Mannequin walk at the edge of the screen)
import { readFileSync } from 'node:fs';

export const name = 'sim config references (brains, director finders/effects, shot finders, objective strings, hunt abilities, floor pools)';
const PHASES = ['build_up', 'peak', 'relax'];

function tableKeys(src, constName) {
  const m = src.match(new RegExp(`const ${constName}\\b[^\\n]*?= \\{\\n([\\s\\S]*?)\\n\\};`));
  if (!m) return null;
  return [...m[1].matchAll(/^\s{2}(\w+):/gm)].map((x) => x[1]);
}

function unionMembers(src, typeName) {
  const m = src.match(new RegExp(`export type ${typeName} =([^;]+);`));
  return m ? [...m[1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]) : null;
}

const MIN_SCREEN_ASPECT = 16 / 9;

export function check({ monsters, director, objectives, strings, brainsSrc, directorSrc, objectiveSrc, hunt, huntSrc, floors, typesSrc, persist, client }) {
  const v = [];
  let checked = 0;
  const brains = tableKeys(brainsSrc, 'BRAINS');
  const dFinders = tableKeys(directorSrc, 'FINDERS');
  const dEffects = tableKeys(directorSrc, 'EFFECTS');
  const oFinders = tableKeys(objectiveSrc, 'FINDERS');
  for (const [n, t] of [['BRAINS', brains], ['director FINDERS', dFinders], ['director EFFECTS', dEffects], ['objective FINDERS', oFinders]]) {
    if (!t || !t.length) v.push(`could not read table ${n} from source`);
  }
  if (v.length) return { checked: 1, violations: v };
  const kinds = Object.keys(monsters).filter((k) => !k.startsWith('_'));
  for (const k of kinds) {
    checked++;
    if (!brains.includes(monsters[k].brain)) v.push(`monsters.json ${k}.brain '${monsters[k].brain}' not in BRAINS [${brains.join(', ')}]`);
  }
  for (const [k, s] of Object.entries(director.scares.kinds)) {
    checked++;
    if (!dFinders.includes(s.target)) v.push(`director.json scare ${k}: target '${s.target}' not in director FINDERS`);
    if (!dEffects.includes(s.effect)) v.push(`director.json scare ${k}: effect '${s.effect}' not in director EFFECTS`);
    for (const p of s.phases) if (!PHASES.includes(p)) v.push(`director.json scare ${k}: unknown phase '${p}'`);
    if (s.to !== 'all' && s.to !== 'player') v.push(`director.json scare ${k}: to '${s.to}'`);
  }
  for (const p of PHASES) { checked++; if (!director.hints[p]) v.push(`director.json hints.${p} missing`); }
  const need = new Set(['obj.exit.open', 'obj.shot.done']);
  for (const e of Object.values(objectives.exits)) { need.add(e.textKey); if (e.openTextKey) need.add(e.openTextKey); }
  for (const [k, s] of Object.entries(objectives.shots)) {
    checked++;
    if (!oFinders.includes(s.target)) v.push(`objectives.json shot ${k}: target '${s.target}' not in objective FINDERS`);
    const bases = s.perMonster ? kinds.map((m) => `${s.textKey}.${m}`) : [s.textKey];
    for (const b of bases) { need.add(b); if (s.roomVariant) need.add(`${b}.room`); }
    // params the Sim puts in shot.params: seconds always, the rolled ones, room for room targets / '.room' variants
    const given = new Set(['seconds', 'target', 'zone', ...Object.keys(s.params ?? {})]);
    for (const b of bases) {
      for (const key of s.roomVariant ? [b, `${b}.room`] : [b]) {
        const text = strings[key];
        if (typeof text !== 'string') continue;
        checked++;
        const room = s.target === 'room' || key.endsWith('.room');
        for (const m of text.matchAll(/\{(\w+)\}/g)) {
          if (!given.has(m[1]) && !(room && m[1] === 'room')) v.push(`objectives.el.json ${key}: {${m[1]}} is not a param of shot ${k}`);
        }
        if (s.params?.dist && !text.includes('{dist}')) v.push(`objectives.el.json ${key}: shot ${k} rolls a distance but the text does not tell it ({dist})`);
      }
    }
  }
  // zone shots: one text per zone
  for (const [k, s] of Object.entries(objectives.shots)) {
    if (!s.zoneVariant) continue;
    for (const z of s.zones ?? []) { checked++; need.add(`${s.textKey}.${z}`); if (typeof strings[`${s.textKey}.${z}`] !== 'string') v.push(`objectives.el.json: missing '${s.textKey}.${z}' (shot ${k} zone ${z})`); }
    if (!(s.zones ?? []).length) v.push(`objectives.json shot ${k}: zoneVariant without zones`);
  }
  for (const key of [...need].sort()) { checked++; if (typeof strings[key] !== 'string') v.push(`objectives.el.json: missing '${key}'`); }

  // hunt mode abilities
  if (hunt && huntSrc) {
    const fns = tableKeys(huntSrc, 'ABILITIES');
    if (!fns || !fns.length) v.push('could not read table ABILITIES from src/sim/hunt.ts');
    else {
      for (const kind of kinds) {
        const ids = new Set([...(hunt.alwaysAllowed ?? []), ...(monsters[kind].hunt?.abilities ?? []), ...((hunt.extraAbilities ?? {})[kind] ?? [])]);
        for (const id of [...ids].sort()) {
          checked++;
          const c = hunt.abilities[id];
          if (!c) { v.push(`hunt: ${kind} ability '${id}' has no hunt.json abilities entry`); continue; }
          if (!fns.includes(id)) v.push(`hunt: ${kind} ability '${id}' has no function in src/sim/hunt.ts ABILITIES`);
          if (!(c.cooldownS > 0)) v.push(`hunt.json abilities.${id}.cooldownS must be > 0`);
          if (c.announce !== 'all' && c.announce !== 'hunter') v.push(`hunt.json abilities.${id}.announce '${c.announce}'`);
        }
      }
      for (const k of Object.keys(hunt.extraAbilities ?? {})) { checked++; if (!kinds.includes(k)) v.push(`hunt.json extraAbilities: unknown monster '${k}'`); }
    }
  }
  // floor pools
  if (objectives.floors && floors) {
    const floorIds = Object.keys(floors.floors ?? {});
    const itemKinds = typesSrc ? unionMembers(typesSrc, 'ItemKind') : null;
    const exitKinds = typesSrc ? unionMembers(typesSrc, 'ExitKind') : null;
    const shotKinds = typesSrc ? unionMembers(typesSrc, 'ShotKind') : null;
    for (const [f, pool] of Object.entries(objectives.floors)) {
      checked++;
      if (!floorIds.includes(f)) v.push(`objectives.json floors.${f}: not a floor of floors.json`);
      for (const k of Object.keys(pool.exits ?? {})) { checked++; if (!objectives.exits[k]) v.push(`objectives.json floors.${f}.exits: unknown exit '${k}'`); }
      for (const k of Object.keys(pool.shots ?? {})) { checked++; if (!objectives.shots[k]) v.push(`objectives.json floors.${f}.shots: unknown shot '${k}'`); }
      for (const k of Object.keys(pool.rooms ?? {})) { checked++; if (!objectives.shots[k]) v.push(`objectives.json floors.${f}.rooms: unknown shot '${k}'`); }
      if (!Object.values(pool.exits ?? {}).some((w) => w > 0)) v.push(`objectives.json floors.${f}: no exit with weight > 0`);
    }
    for (const [k, e] of Object.entries(objectives.exits)) {
      checked++;
      if (exitKinds && !exitKinds.includes(k)) v.push(`objectives.json exits.${k}: not an ExitKind of types.ts`);
      if (!Array.isArray(e.items) || !e.items.length) { v.push(`objectives.json exits.${k}: no items`); continue; }
      for (const it of e.items) if (itemKinds && !itemKinds.includes(it.kind)) v.push(`objectives.json exits.${k}: item kind '${it.kind}' is not an ItemKind`);
    }
    for (const k of Object.keys(objectives.shots)) { checked++; if (shotKinds && !shotKinds.includes(k)) v.push(`objectives.json shots.${k}: not a ShotKind of types.ts`); }
    const brainsOk = brains;
    const vis = [...new Set(kinds.map((k) => monsters[k].visibleTo))];
    for (const [k, s] of Object.entries(objectives.shots)) {
      const f = s.monsterFilter;
      if (!f) continue;
      checked++;
      for (const b of f.brain ?? []) if (!brainsOk.includes(b)) v.push(`objectives.json shots.${k}.monsterFilter.brain '${b}' is not a registered brain`);
      for (const b of f.visibleTo ?? []) if (!vis.includes(b)) v.push(`objectives.json shots.${k}.monsterFilter.visibleTo '${b}' matches no monster`);
    }
  }
  // statue observer screen vs the client's widest view
  if (persist && client) {
    checked++;
    const st = director.statue ?? {};
    const widest = Math.max(persist.ranges?.fov?.[1] ?? 0, client.camera?.fov ?? 0);
    if (!(st.observerVFovDeg >= widest)) v.push(`director.json statue.observerVFovDeg ${st.observerVFovDeg} < the widest client view ${widest} (persist/defaults.json ranges.fov, client.json camera.fov)`);
    if (!(st.observerAspect >= MIN_SCREEN_ASPECT)) v.push(`director.json statue.observerAspect ${st.observerAspect} < 16:9`);
    if (!(st.observerMarginDeg >= 0) || !(st.turnLeadS >= 0) || !(st.turnWindowS > 0)) v.push('director.json statue: observerMarginDeg/turnLeadS must be >= 0 and turnWindowS > 0');
  }
  return { checked, violations: v };
}

function load() {
  const j = (p) => JSON.parse(readFileSync(p, 'utf8'));
  return {
    monsters: j('src/config/monsters.json'), director: j('src/config/director.json'), objectives: j('src/config/objectives.json'),
    strings: j('src/config/strings/objectives.el.json'),
    brainsSrc: readFileSync('src/sim/ai/brains.ts', 'utf8'), directorSrc: readFileSync('src/sim/director/director.ts', 'utf8'),
    objectiveSrc: readFileSync('src/sim/objective.ts', 'utf8'),
    hunt: j('src/config/hunt.json'), huntSrc: readFileSync('src/sim/hunt.ts', 'utf8'),
    floors: j('src/config/floors.json'), typesSrc: readFileSync('src/sim/types.ts', 'utf8'),
    persist: j('src/persist/defaults.json'), client: j('src/config/client.json'),
  };
}

export function run() { return check(load()); }

export function selftest() {
  const d = load();
  const monsters = JSON.parse(JSON.stringify(d.monsters));
  monsters.clerk.brain = 'planted_brain';
  const strings = { ...d.strings };
  delete strings['obj.shot.monster_close.clerk'];
  strings['obj.shot.anomaly'] = 'planted text without the distance';
  strings['obj.shot.bell_ringing'] = 'planted {nope}';
  delete strings['obj.shot.zone_video.pool'];
  delete strings['obj.exit.checkout.done'];
  monsters.pool_lady.hunt = { ...monsters.pool_lady.hunt, abilities: [...monsters.pool_lady.hunt.abilities, 'planted_ability'] };
  const objectives = JSON.parse(JSON.stringify(d.objectives));
  objectives.floors.lobby.shots.planted_shot = 1;
  objectives.exits.fuses.items = [{ kind: 'planted_item', count: 1, spare: 0 }];
  const director = JSON.parse(JSON.stringify(d.director));
  director.statue.observerVFovDeg = 100 - 1; // planted: narrower than the widest FOV setting
  const persist = JSON.parse(JSON.stringify(d.persist));
  persist.ranges.fov[1] = 100;
  const r = check({ ...d, monsters, strings, objectives, director, persist });
  // The planted violations must be the ones reported (not a parse failure that would hide them).
  const ok = r.violations.some((x) => x.includes('planted_brain')) && r.violations.some((x) => x.includes("missing 'obj.shot.monster_close.clerk'"))
    && r.violations.some((x) => x.includes('obj.shot.anomaly:') && x.includes('{dist}')) && r.violations.some((x) => x.includes('{nope}'))
    && r.violations.some((x) => x.includes("'planted_ability' has no hunt.json")) && r.violations.some((x) => x.includes('obj.shot.zone_video.pool'))
    && r.violations.some((x) => x.includes("unknown shot 'planted_shot'")) && r.violations.some((x) => x.includes("'planted_item' is not an ItemKind"))
    && r.violations.some((x) => x.includes("missing 'obj.exit.checkout.done'")) && r.violations.some((x) => x.includes('statue.observerVFovDeg 99'));
  return ok ? r : { checked: r.checked, violations: [] };
}
