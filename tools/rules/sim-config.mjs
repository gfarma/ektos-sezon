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
import { readFileSync } from 'node:fs';

export const name = 'sim config references (brains, director finders/effects, shot finders, objective strings)';
const PHASES = ['build_up', 'peak', 'relax'];

function tableKeys(src, constName) {
  const m = src.match(new RegExp(`const ${constName}\\b[^\\n]*?= \\{\\n([\\s\\S]*?)\\n\\};`));
  if (!m) return null;
  return [...m[1].matchAll(/^\s{2}(\w+):/gm)].map((x) => x[1]);
}

export function check({ monsters, director, objectives, strings, brainsSrc, directorSrc, objectiveSrc }) {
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
  for (const e of Object.values(objectives.exits)) need.add(e.textKey);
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
  for (const key of [...need].sort()) { checked++; if (typeof strings[key] !== 'string') v.push(`objectives.el.json: missing '${key}'`); }
  return { checked, violations: v };
}

function load() {
  const j = (p) => JSON.parse(readFileSync(p, 'utf8'));
  return {
    monsters: j('src/config/monsters.json'), director: j('src/config/director.json'), objectives: j('src/config/objectives.json'),
    strings: j('src/config/strings/objectives.el.json'),
    brainsSrc: readFileSync('src/sim/ai/brains.ts', 'utf8'), directorSrc: readFileSync('src/sim/director/director.ts', 'utf8'),
    objectiveSrc: readFileSync('src/sim/objective.ts', 'utf8'),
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
  const r = check({ ...d, monsters, strings });
  // The planted violations must be the ones reported (not a parse failure that would hide them).
  const ok = r.violations.some((x) => x.includes('planted_brain')) && r.violations.some((x) => x.includes("missing 'obj.shot.monster_close.clerk'"))
    && r.violations.some((x) => x.includes('obj.shot.anomaly:') && x.includes('{dist}')) && r.violations.some((x) => x.includes('{nope}'));
  return ok ? r : { checked: r.checked, violations: [] };
}
