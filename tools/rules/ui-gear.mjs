// Gear honesty (owner: ui). Gear is sold only when every one of its effects is listed in unlocks.json
// availability.effectsApplied. This rule checks that list against the code: every tuning path an applied effect
// targets (unlocks.json effectTargets) must be named as a string literal somewhere in the game code that uses
// tuning (src/sim, src/client, src/render; tests excluded). A listed effect whose numbers no code names is a
// gear item that would be sold and do nothing. (Naming is the weakest proof of use; the Sim's SIM_GEAR_PATHS +
// gearMult is the intended pattern, see src/sim/params.ts.)
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'ui: gear effects sold only when the game applies them';

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

function walk(d, out = []) {
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

export function load() {
  const code = ['src/sim', 'src/client', 'src/render'].flatMap((d) => walk(d)).map((f) => [f, readFileSync(f, 'utf8')]);
  return { unlocks: read('src/config/unlocks.json'), code };
}

export function check(d) {
  const v = [];
  let checked = 0;
  const applied = new Set(d.unlocks.availability?.effectsApplied ?? []);
  const named = (path) => d.code.some(([, src]) => src.includes(`'${path}'`) || src.includes(`"${path}"`) || src.includes(`\`${path}\``));
  for (const [effect, paths] of Object.entries(d.unlocks.effectTargets ?? {})) {
    for (const p of paths) {
      checked++;
      if (applied.has(effect) && !named(p)) v.push(`effectsApplied lists ${effect}, but no code in src/sim|client|render names tuning path '${p}'`);
    }
  }
  for (const e of applied) { checked++; if (!(e in (d.unlocks.effectTargets ?? {}))) v.push(`effectsApplied: unknown effect ${e}`); }
  return { checked, violations: v };
}

export function run() { return check(load()); }

export function selftest() {
  const d = load();
  d.unlocks = JSON.parse(JSON.stringify(d.unlocks));
  d.unlocks.effectTargets.plantedMult = ['planted.notInAnyCode'];
  d.unlocks.availability.effectsApplied = [...d.unlocks.availability.effectsApplied, 'plantedMult']; // planted: sold, applied nowhere
  return check(d);
}
