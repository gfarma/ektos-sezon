// Story notes: unique ids note_01..note_NN, every note has a known floor, kind, title and body; the finale exists.
import { readFileSync } from 'node:fs';

export const name = 'story notes complete and well-formed';
const FLOORS = new Set(['lobby', 'rooms', 'basement', 'pool', 'penthouse']);

export function check(doc) {
  const violations = [];
  const ids = new Set();
  for (const n of doc.notes ?? []) {
    if (!/^note_\d\d$/.test(n.id)) violations.push(`bad id ${n.id}`);
    if (ids.has(n.id)) violations.push(`duplicate id ${n.id}`);
    ids.add(n.id);
    if (!FLOORS.has(n.floor)) violations.push(`${n.id}: unknown floor ${n.floor}`);
    for (const f of ['kind', 'title', 'body']) if (!n[f]) violations.push(`${n.id}: missing ${f}`);
  }
  if ((doc.notes ?? []).length < 30) violations.push(`only ${(doc.notes ?? []).length} notes (need 30)`);
  if (!doc.finale?.ending?.length) violations.push('finale.ending missing');
  return { checked: (doc.notes ?? []).length, violations };
}

export function run() { return check(JSON.parse(readFileSync('src/config/notes.el.json', 'utf8'))); }
export function selftest() {
  const doc = JSON.parse(readFileSync('src/config/notes.el.json', 'utf8'));
  doc.notes.push({ ...doc.notes[0] });
  return check(doc);
}
