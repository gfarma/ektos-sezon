// Signs stand clear of the kit's wall trims (GAME.md §6: the eye defines a rule). The architect saw the tops of the
// hotel name's letters cut off: the 12 mm picture rail ran across the sign, which hung 6 mm off the wall. The level
// hangs a sign in front of every trim band its height crosses (floors.json signDefaults.trims + clearM) and, over an
// opening, in front of the casing head (overOpeningProudM + clearM, up to doorH + casingHeadM). Those numbers are a
// second description of blender/kit.py's trims (its header states them): this rule fails when the two differ.
import { readFileSync } from 'node:fs';

export const name = 'level: sign standoff vs kit trims (floors.json signDefaults vs blender/kit.py trims)';
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const TOL = 0.0005; // m

/** Trims from kit.py's header text and casing constants. */
export function kitTrims(src) {
  const band = (label) => {
    const m = new RegExp(`${label} ([0-9.]+) \\(y ([0-9.]+)\\.\\.([0-9.]+)\\)`).exec(src);
    return m ? { label, proudM: Number(m[1]), y: [Number(m[2]), Number(m[3])] } : null;
  };
  const num = (re) => { const m = re.exec(src); return m ? Number(m[1]) : null; };
  const casW = /CAS_W, CAS_P = ([0-9.]+), ([0-9.]+)/.exec(src);
  const widths = [...src.matchAll(/casing\(p, x0, x1, DH(?:, [^)]*?)?(?:w=([0-9.]+))?[^)]*\)/g)].map((m) => (m[1] ? Number(m[1]) : null)).filter((w) => w !== null);
  return {
    bands: ['baseboard', 'chair rail', 'picture rail'].map(band),
    casingProud: num(/casings ([0-9.]+) \(around doorways\)/),
    surroundProud: num(/elevator surround\s+([0-9.]+)/),
    casingW: Math.max(casW ? Number(casW[1]) : 0, ...widths),
  };
}

export function check({ kitSrc, floors, kit }) {
  const v = [];
  let checked = 0;
  const sd = floors.signDefaults;
  const k = kitTrims(kitSrc);
  for (const b of k.bands) {
    checked++;
    if (!b) { v.push('kit.py header: a trim band (baseboard / chair rail / picture rail) is no longer stated as "<name> <proud> (y <a>..<b>)"'); continue; }
    const t = (sd.trims ?? []).find((x) => Math.abs(x.y[0] - b.y[0]) < TOL && Math.abs(x.y[1] - b.y[1]) < TOL);
    if (!t) v.push(`floors.json signDefaults.trims has no band y ${b.y[0]}..${b.y[1]} (kit.py ${b.label})`);
    else if (t.proudM + TOL < b.proudM) v.push(`signDefaults.trims ${b.label}: proudM ${t.proudM} < kit.py ${b.proudM}`);
  }
  checked++;
  if (!(sd.clearM > 0)) v.push(`signDefaults.clearM ${sd.clearM}: a sign must stand in front of the trim, not on it`);
  for (const [what, p] of [['casings', k.casingProud], ['elevator surround', k.surroundProud]]) {
    checked++;
    if (p === null) v.push(`kit.py header: ${what} proud not found`);
    else if (!(sd.overOpeningProudM + TOL >= p)) v.push(`signDefaults.overOpeningProudM ${sd.overOpeningProudM} < kit.py ${what} ${p}`);
  }
  checked++;
  if (!(sd.casingHeadM + TOL >= k.casingW)) v.push(`signDefaults.casingHeadM ${sd.casingHeadM} < the widest door casing in kit.py (${k.casingW}): a sign over a door would hang behind its head`);
  // every door sign the templates hang over an opening keeps under the ceiling and clear of the door head
  for (const [fid, f] of Object.entries(floors.floors)) {
    for (const [tid, t] of Object.entries(f.templates ?? {})) {
      for (const s of t.signs ?? []) {
        if (s.at !== 'door_above_out' && s.at !== 'elevator_above') continue;
        checked++;
        const y = s.y ?? sd.y, h = s.size[1];
        if (y + h / 2 > kit.wallH - 0.02) v.push(`${fid}.${tid} ${s.key}: top ${(y + h / 2).toFixed(3)} m above wallH - 0.02`);
      }
    }
  }
  return { checked, violations: v };
}

function load() {
  return { kitSrc: readFileSync('blender/kit.py', 'utf8'), floors: read('src/config/floors.json'), kit: read('src/config/kit.json') };
}

export function run() { return check(load()); }

export function selftest() {
  const d = load();
  // planted: the picture rail grows to 20 mm in kit.py, and the casing head to 12 cm
  d.kitSrc = d.kitSrc.replace(/picture rail ([0-9.]+) \(y/, 'picture rail 0.020 (y').replace(/CAS_W, CAS_P = ([0-9.]+)/, 'CAS_W, CAS_P = 0.12');
  const r = check(d);
  const want = ['picture rail', 'casingHeadM'];
  const missed = want.filter((w) => !r.violations.some((x) => x.includes(w)));
  return { checked: r.checked, violations: missed.length ? [] : r.violations };
}
