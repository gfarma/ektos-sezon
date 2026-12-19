// Sim config references resolve (owner: sim). Data names code tables; when they drift apart nothing errors at load,
// the monster just silently does nothing. Checks:
//  - monsters.json <kind>.brain is a key of BRAINS in src/sim/ai/brains.ts
//  - director.json scares.kinds[*].target / .effect are keys of FINDERS / EFFECTS in src/sim/director/director.ts,
//    phases are build_up|peak|relax, 'to' is all|player, hints define every phase
//  - objectives.json shots[*].target is a key of FINDERS in src/sim/objective.ts
//  - every objective text key the HUD can ask for exists in src/config/strings/objectives.el.json
//    (perMonster -> one per monsters.json kind, roomVariant -> '.room' too, exits, obj.exit.open, obj.shot.done, and
//    obj.shot.none when a floor pool has no shot kind: the finale)
//  - shot texts and params agree: every {placeholder} is a param the shot provides, and a rolled 'dist' is told to
//    the player (the Sim refuses footage from farther away, so a text without {dist} hides the rule)
//  - hunt mode: every ability a monster may use (monsters.json hunt.abilities + hunt.json alwaysAllowed/extraAbilities)
//    has a hunt.json abilities entry (cooldownS > 0, announce all|hunter) and a function in src/sim/hunt.ts ABILITIES;
//    hunt.json noiseToHunter (DECISIONS 13) has audibleOnly (boolean) and alwaysWithinM >= 0
//  - objectives.json floors pools: floor ids exist in floors.json, pool exit/shot keys exist, exit item kinds are
//    ItemKinds (src/sim/types.ts), a zone shot has a text per zone (zoneVariant), monsterFilter names real brains /
//    visibleTo values
//  - the statue rule's screen (director.json statue.observerVFovDeg / observerAspect) is at least as wide as any view a
//    client may show: the largest FOV setting (src/persist/defaults.json ranges.fov) and client.json camera.fov, at
//    16:9 or wider (a narrower observer lets a Mannequin walk at the edge of the screen)
//  - objectives.json hideView (the hidden camcorder): every props.json prop kind with a hide block whose eye lies inside
//    its own collision boxes has an openings entry (a list of 6-number boxes, min <= max; [] = closed), every hide kind
//    has an overlay (base open|opaque, rects of 4 numbers in 0..1, ellipses [cu, cv, ru, rv, (amp, freq, phase)*]),
//    defaultOverlay is one of them, openTolM >= 0 and overlayFit >= 1 (a new hide prop without view data would
//    otherwise film through its own furniture or never)
import { readFileSync } from 'node:fs';

export const name = 'sim config references (brains, director finders/effects, shot finders, objective strings, hunt abilities, floor pools, hidden camcorder view)';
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

/** Local collision boxes of a props.json prop (catalog propLocalColBoxes: col, else the full bounds by placement). */
function colBoxes(p) {
  if (p.col) return p.col;
  const [sx, sy, sz] = p.size;
  if (p.placement === 'wall') return [[-sx / 2, 0, 0, sx / 2, sy, sz]];
  if (p.placement === 'ceiling') return [[-sx / 2, -sy, -sz / 2, sx / 2, 0, sz / 2]];
  return [[-sx / 2, 0, -sz / 2, sx / 2, sy, sz / 2]];
}
const isBox = (b) => Array.isArray(b) && b.length === 6 && b.every(Number.isFinite) && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5];

export function check({ monsters, director, objectives, strings, brainsSrc, directorSrc, objectiveSrc, hunt, huntSrc, floors, typesSrc, persist, client, props }) {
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
  // a floor whose shot pool is empty asks for no shot (the finale): its hidden HUD line still needs the key
  if (Object.values(objectives.floors ?? {}).some((p) => !Object.values(p.shots ?? {}).some((w) => w > 0))) need.add('obj.shot.none');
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
      // DECISIONS 13: the hunter's noise filter
      const nf = hunt.noiseToHunter;
      checked++;
      if (!nf || typeof nf.audibleOnly !== 'boolean' || !(Number.isFinite(nf.alwaysWithinM) && nf.alwaysWithinM >= 0)) v.push(`hunt.json noiseToHunter: needs audibleOnly (boolean) and alwaysWithinM >= 0, got ${JSON.stringify(nf)}`);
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
  // the hidden camcorder's view data
  if (props) {
    const hv = objectives.hideView ?? {};
    checked++;
    if (!(hv.openTolM >= 0) || !(hv.overlayFit >= 1)) v.push(`objectives.json hideView: openTolM must be >= 0 and overlayFit >= 1, got ${hv.openTolM} / ${hv.overlayFit}`);
    const ov = hv.overlays ?? {};
    if (!ov[hv.defaultOverlay]) v.push(`objectives.json hideView.defaultOverlay '${hv.defaultOverlay}' is not an overlay`);
    for (const [k, m] of Object.entries(ov)) {
      checked++;
      const okRect = (r) => Array.isArray(r) && r.length === 4 && r.every((x) => Number.isFinite(x) && x >= 0 && x <= 1) && r[0] <= r[2] && r[1] <= r[3];
      const okEll = (e) => Array.isArray(e) && e.length >= 4 && (e.length - 4) % 3 === 0 && e.every(Number.isFinite) && e[2] > 0 && e[3] > 0;
      if (m.base !== 'open' && m.base !== 'opaque') v.push(`objectives.json hideView.overlays.${k}.base '${m.base}' (open|opaque)`);
      if (!Array.isArray(m.rects) || !m.rects.every(okRect)) v.push(`objectives.json hideView.overlays.${k}.rects: [u0, v0, u1, v1] in 0..1`);
      if (m.ellipses !== undefined && !(Array.isArray(m.ellipses) && m.ellipses.every(okEll))) v.push(`objectives.json hideView.overlays.${k}.ellipses: [cu, cv, ru, rv, (amp, freq, phase)*]`);
    }
    for (const [kind, p] of Object.entries(props.props ?? {})) {
      if (!p?.hide) continue;
      checked++;
      if (!ov[p.hide.kind]) v.push(`objectives.json hideView.overlays: no overlay for hide kind '${p.hide.kind}' (props.json ${kind})`);
      const [ex, ey, ez] = p.hide.eye;
      const inside = colBoxes(p).some((b) => ex >= b[0] && ex <= b[3] && ey >= b[1] && ey <= b[4] && ez >= b[2] && ez <= b[5]);
      const entry = (hv.props ?? {})[kind];
      if (inside && !Array.isArray(entry)) v.push(`objectives.json hideView.props: '${kind}' has its hide eye inside its collision box but no openings entry ([] = closed)`);
      if (entry !== undefined && !(Array.isArray(entry) && entry.every(isBox))) v.push(`objectives.json hideView.props.${kind}: boxes of 6 numbers [x0, y0, z0, x1, y1, z1], min <= max`);
    }
    for (const k of Object.keys(hv.props ?? {})) { checked++; if (!props.props?.[k]?.hide) v.push(`objectives.json hideView.props.${k}: not a props.json prop with a hide block`); }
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
    persist: j('src/persist/defaults.json'), client: j('src/config/client.json'), props: j('src/config/props.json'),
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
  delete strings['obj.shot.none'];
  const hunt = JSON.parse(JSON.stringify(d.hunt));
  hunt.noiseToHunter.alwaysWithinM = -1;
  monsters.pool_lady.hunt = { ...monsters.pool_lady.hunt, abilities: [...monsters.pool_lady.hunt.abilities, 'planted_ability'] };
  const objectives = JSON.parse(JSON.stringify(d.objectives));
  objectives.floors.lobby.shots.planted_shot = 1;
  objectives.exits.fuses.items = [{ kind: 'planted_item', count: 1, spare: 0 }];
  delete objectives.hideView.props.bed_double; // planted: an eye-inside hide prop without openings
  objectives.hideView.overlays.desk.base = 'planted_base';
  const director = JSON.parse(JSON.stringify(d.director));
  director.statue.observerVFovDeg = 100 - 1; // planted: narrower than the widest FOV setting
  const persist = JSON.parse(JSON.stringify(d.persist));
  persist.ranges.fov[1] = 100;
  const r = check({ ...d, monsters, strings, objectives, director, persist, hunt });
  // The planted violations must be the ones reported (not a parse failure that would hide them).
  const ok = r.violations.some((x) => x.includes('planted_brain')) && r.violations.some((x) => x.includes("missing 'obj.shot.monster_close.clerk'"))
    && r.violations.some((x) => x.includes('obj.shot.anomaly:') && x.includes('{dist}')) && r.violations.some((x) => x.includes('{nope}'))
    && r.violations.some((x) => x.includes("'planted_ability' has no hunt.json")) && r.violations.some((x) => x.includes('obj.shot.zone_video.pool'))
    && r.violations.some((x) => x.includes("unknown shot 'planted_shot'")) && r.violations.some((x) => x.includes("'planted_item' is not an ItemKind"))
    && r.violations.some((x) => x.includes("missing 'obj.exit.checkout.done'")) && r.violations.some((x) => x.includes('statue.observerVFovDeg 99'))
    && r.violations.some((x) => x.includes("missing 'obj.shot.none'")) && r.violations.some((x) => x.includes('noiseToHunter'))
    && r.violations.some((x) => x.includes("'bed_double' has its hide eye inside")) && r.violations.some((x) => x.includes("overlays.desk.base 'planted_base'"));
  return ok ? r : { checked: r.checked, violations: [] };
}
