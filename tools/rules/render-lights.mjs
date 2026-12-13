// Fixed light pool (SPEC "Lights"): three.js recompiles every material when the number of lights changes, so lights
// are created ONLY by src/render/lights.ts (via flashlight.ts) and switched with intensity. (owner: render)
// Static half of the guard; the runtime half is LightPool.audit() (logs + repairs a hidden/removed pool light) and the
// program-count check of the render sandbox. Scans every .ts under src/ (outside the allowed files) for:
//   - light construction:                new THREE.PointLight(...) and the other *Light classes
//   - visibility writes on a light:       <light>.visible = ...   (receiver chain has a light-like segment, or is a
//                                         variable this file declares as / fills from a light)
//   - removing / re-adding / cloning:     scene.remove(<light>), <light>.removeFromParent(), x.add(<light>),
//                                         <light>.clone() / .copy(...)
// and every GLB/glTF under public/ for KHR_lights_punctual (lights arriving inside a model).
// Name-based: a light kept in a variable with a neutral name and never declared as a light in the same file is not
// seen here; that case is the runtime audit's.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, sep } from 'node:path';

export const name = 'render: lights only from the fixed pool (no new/remove/add/clone/hide of lights outside render/lights, no GLB lights)';

const NEW_LIGHT = /new\s+(?:THREE\.)?(?:Point|Spot|Directional|Hemisphere|Ambient|RectArea)Light\s*\(/;
// A member-chain segment that names a light: ...light / ...lights / ...Light(s) / lamp / spot / torch / bulb / ir.
// Not `flashlight` / `Flashlight`: in this codebase that is the held prop model or the render wrapper class (whose
// THREE light is `.light`, caught by its own segment); `flashLight` (camel case) is a light.
const LIGHT_SEG = /^(?!(?:[fF]lashlights?)$)(?:\w*[lL]ights?|\w*[lL]amps?|\w*[sS]pots?|\w*[tT]orch(?:es)?|\w*[bB]ulbs?|ir|IR)$/;
const CHAIN = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]]*\])*`;
const VISIBLE_W = new RegExp(String.raw`(${CHAIN})\s*\.\s*visible\s*=(?!=)`, 'g');
const REMOVE_FROM = new RegExp(String.raw`(${CHAIN})\s*\.\s*removeFromParent\s*\(`, 'g');
const CLONE = new RegExp(String.raw`(${CHAIN})\s*\.\s*(?:clone|copy)\s*\(`, 'g');
const ADD_REMOVE = new RegExp(String.raw`\.\s*(add|remove|attach)\s*\(([^)]*)\)`, 'g');
// Declarations that make a plain identifier a light in this file.
const DECL_TYPED = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*:\s*(?:THREE\.)?\w*Light\b/g;
const DECL_FROM = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(${CHAIN})\s*(?:[;,)]|$)`, 'g');
const FOR_OF = new RegExp(String.raw`\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+(${CHAIN})(?:\(\))?\s*\)`, 'g');
const PARAM_TYPED = /\(\s*([A-Za-z_$][\w$]*)\s*:\s*(?:THREE\.)?\w*Light\b/g;

// Allowed: the pool itself, the quality micro-benchmark (its own throwaway scene), test sandboxes, unit tests.
const ALLOW = ['src/render/lights.ts', 'src/render/flashlight.ts', 'src/render/renderer.ts', 'src/sandbox/'];
// Narrow exception: the level's constant ambient fill (one Hemisphere/Ambient light built WITH the level, before the
// round starts and never removed during it: SPEC FORBID is about adding/removing lights after round start).
// Any other light type, or any visibility/remove/add/clone of a light, still fails in these files.
const AMBIENT_OK = { 'src/level/view.ts': /new\s+(?:THREE\.)?(?:Hemisphere|Ambient)Light\s*\(/ };
const ASSET_DIR = 'public';

function walk(d, ext, out = []) {
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.some((e) => p.endsWith(e)) && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

const segments = (chain) => chain.replace(/\[[^\]]*\]/g, '').split(/\??\./).map((s) => s.trim()).filter(Boolean);
const lightChain = (chain, lightVars) => {
  const segs = segments(chain);
  return segs.some((s) => LIGHT_SEG.test(s)) || (segs.length === 1 && lightVars.has(segs[0]));
};

/** Identifiers this file declares as lights (typed, filled from a light-like chain, iterated over lights). */
function lightVarsOf(text) {
  const vars = new Set();
  for (const re of [DECL_TYPED, PARAM_TYPED]) for (const m of text.matchAll(re)) vars.add(m[1]);
  for (const m of text.matchAll(DECL_FROM)) if (segments(m[2]).some((s) => LIGHT_SEG.test(s))) vars.add(m[1]);
  for (const m of text.matchAll(FOR_OF)) if (segments(m[2]).some((s) => LIGHT_SEG.test(s))) vars.add(m[1]);
  return vars;
}

export function checkSource(norm, text) {
  const out = [];
  const lightVars = lightVarsOf(text);
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '');
    if (!line.trim()) return;
    const at = `${norm}:${i + 1}`;
    const show = raw.trim().slice(0, 90);
    if (NEW_LIGHT.test(line) && !(AMBIENT_OK[norm] && AMBIENT_OK[norm].test(line))) out.push(`${at}: creates a light outside the pool: ${show}`);
    for (const m of line.matchAll(VISIBLE_W)) {
      if (lightChain(m[1], lightVars) || /\bisLight\b/.test(line)) out.push(`${at}: toggles light visibility (use intensity): ${show}`);
    }
    for (const m of line.matchAll(REMOVE_FROM)) if (lightChain(m[1], lightVars)) out.push(`${at}: removes a light: ${show}`);
    for (const m of line.matchAll(CLONE)) if (lightChain(m[1], lightVars)) out.push(`${at}: clones/copies a light: ${show}`);
    for (const m of line.matchAll(ADD_REMOVE)) {
      const args = m[2].split(',').map((a) => a.trim()).filter(Boolean);
      if (args.some((a) => new RegExp(String.raw`^${CHAIN}$`).test(a) && lightChain(a, lightVars))) {
        out.push(`${at}: ${m[1]}s a light ${m[1] === 'remove' ? 'from' : 'to'} the scene graph: ${show}`);
      }
    }
  });
  return out;
}

/** KHR_lights_punctual in a .glb (JSON chunk) or .gltf. */
export function checkModel(norm, buf) {
  const glb = buf.length >= 20 && buf.readUInt32LE(0) === 0x46546c67;
  const json = glb ? buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8') : buf.toString('utf8');
  return json.includes('KHR_lights_punctual') ? [`${norm}: model contains lights (KHR_lights_punctual); strip them, fixtures are lit by the pool`] : [];
}

export function check(files, read = (p) => readFileSync(p, 'utf8'), models = [], readModel = (p) => readFileSync(p)) {
  const violations = [];
  for (const f of files) {
    const norm = f.split(sep).join('/');
    if (ALLOW.some((a) => norm === a || (a.endsWith('/') && norm.startsWith(a)))) continue;
    violations.push(...checkSource(norm, read(f)));
  }
  for (const m of models) violations.push(...checkModel(m.split(sep).join('/'), readModel(m)));
  return { checked: files.length + models.length, violations };
}

export function run() { return check(walk('src', ['.ts']), undefined, walk(ASSET_DIR, ['.glb', '.gltf'])); }

// Every planted violation must be caught AND none of the planted look-alikes flagged; otherwise the self-test
// returns no violations and the runner reports it INVALID.
const PLANTED = [
  'const l = new THREE.PointLight(0xffffff, 1);',
  'flashLight.visible = false;',
  'r.lights.ir.visible = false;',
  'spot.visible = on;',
  'for (const p of pool.lights()) p.visible = false;',
  'const lamp2: THREE.SpotLight = make(); lamp2.visible = false;',
  'scene.traverse((o) => { if (o.isLight) o.visible = false; });',
  'scene.remove(light);',
  'r.lights.ir.removeFromParent();',
  'const c = flashLight.clone();',
  'scene.add(spot);',
];
const LOOKALIKES = [
  'if (flashlight) { this.flash.remove(this.flashModel); this.flashModel = flashlight; this.flash.add(flashlight); }',
  'lightMesh.visible = false;',
  'const isLit = light.intensity > 0;',
  'group.add(lightMesh);',
  'if (flashLight.visible === false) return;',
  'tubeGroup.visible = true;',
];
export function selftest() {
  const bad = check(['src/client/planted.ts'], () => PLANTED.join('\n')).violations;
  const caughtLines = new Set(bad.map((v) => Number(v.split(':')[1])));
  const missed = PLANTED.filter((_, i) => !caughtLines.has(i + 1));
  const falsePos = check(['src/client/lookalike.ts'], () => LOOKALIKES.join('\n')).violations;
  const ambientOk = check(['src/level/view.ts'], () => 'const amb = new THREE.HemisphereLight(1, 2, 0.1);').violations;
  const otherInLevel = check(['src/level/view.ts'], () => 'const p = new THREE.PointLight(1, 2);').violations;
  if (ambientOk.length || otherInLevel.length !== 1) falsePos.push(`ambient exception: ${ambientOk.length} flagged, point light in level ${otherInLevel.length}`);
  const json = JSON.stringify({ asset: { version: '2.0' }, extensionsUsed: ['KHR_lights_punctual'] });
  const pad = (4 - (json.length % 4)) % 4;
  const body = Buffer.from(json + ' '.repeat(pad));
  const glb = Buffer.alloc(20 + body.length);
  glb.writeUInt32LE(0x46546c67, 0); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(body.length, 12); glb.writeUInt32LE(0x4e4f534a, 16); body.copy(glb, 20);
  const model = checkModel('public/assets/models/planted.glb', glb);
  if (missed.length || falsePos.length || model.length !== 1) {
    console.log(`  render-lights selftest: missed ${JSON.stringify(missed)} falsePositives ${JSON.stringify(falsePos)} glb ${model.length}`);
    return { checked: PLANTED.length, violations: [] };
  }
  return { checked: PLANTED.length + LOOKALIKES.length + 1, violations: [...bad, ...model] };
}
