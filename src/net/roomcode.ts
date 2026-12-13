// Room codes: 3 letters + 3 digits. The id is Latin ('KMB482': PeerJS peer id suffix, #join= link); players see it
// in Greek capitals (the Greek K, M, B, a dash, 482) through the fixed map in roomcode.json (no Greek characters in .ts files).
// normalizeRoomCode accepts what a person types or pastes: Greek or Latin, any case, accents, with or without the
// separator, or a whole link.

import { Rng, freshSeed } from '../core/rng';
import RC from './roomcode.json';

const LATIN_TO_GREEK: Record<string, string> = RC.letters;
const GREEK_TO_LATIN: Record<string, string> = Object.fromEntries(Object.entries(RC.letters).map(([l, g]) => [g, l]));
const ID_RE = new RegExp(`^[A-Z]{${RC.letterCount}}[0-9]{${RC.digitCount}}$`);

export interface RoomCode { id: string; display: string }

/** Random code from the unambiguous alphabet (roomcode.json:generate). */
export function makeRoomCode(rng: Rng = new Rng(freshSeed())): RoomCode {
  let id = '';
  for (let i = 0; i < RC.letterCount; i++) id += RC.generate[rng.int(0, RC.generate.length - 1)];
  for (let i = 0; i < RC.digitCount; i++) id += String(rng.int(0, 9));
  return { id, display: displayRoomCode(id) };
}

/** Canonical Latin id ('KMB482') or null if the input is not a room code. */
export function normalizeRoomCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  const key = `${RC.linkKey}=`;
  const at = s.indexOf(key);
  if (at >= 0) {
    s = s.slice(at + key.length).split(/[&#?/]/)[0];
    try { s = decodeURIComponent(s); } catch { return null; }
  }
  s = s.normalize('NFD').replace(/[\u0300-\u036F]/g, '').toUpperCase().replace(/[\s\-\u2010-\u2015_.]/g, '');
  let out = '';
  for (const ch of s) {
    if (ch >= '0' && ch <= '9') out += ch;
    else if (ch in LATIN_TO_GREEK) out += ch;
    else if (ch in GREEK_TO_LATIN) out += GREEK_TO_LATIN[ch];
    else return null;
  }
  return ID_RE.test(out) ? out : null;
}

/** 'KMB482' -> Greek 'KMB' + '-482' (letters through roomcode.json). Input that is not a valid id is returned unchanged. */
export function displayRoomCode(id: string): string {
  const norm = normalizeRoomCode(id);
  if (!norm) return id;
  const letters = [...norm.slice(0, RC.letterCount)].map((c) => LATIN_TO_GREEK[c]).join('');
  return `${letters}${RC.separator}${norm.slice(RC.letterCount)}`;
}

/** Shareable link for a room id: origin + pathname + '#join=' + id. Outside a browser: '#join=' + id.
 *  `query` (e.g. 'net=local' for tabs of one browser) goes between the path and the hash. */
export function roomLink(id: string, loc: { origin: string; pathname: string } | null = typeof location !== 'undefined' ? location : null, query = ''): string {
  const hash = `#${RC.linkKey}=${id}`;
  const q = query ? `?${query.replace(/^\?/, '')}` : '';
  return loc ? `${loc.origin}${loc.pathname}${q}${hash}` : `${q}${hash}`;
}

/** Room id from the current URL hash (#join=CODE), or null. */
export function roomFromHash(hash: string = typeof location !== 'undefined' ? location.hash : ''): string | null {
  return hash.includes(`${RC.linkKey}=`) ? normalizeRoomCode(hash) : null;
}
