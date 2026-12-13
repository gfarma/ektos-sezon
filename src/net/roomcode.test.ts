import { describe, expect, it } from 'vitest';
import { Rng } from '../core/rng';
import { displayRoomCode, makeRoomCode, normalizeRoomCode, roomFromHash, roomLink } from './roomcode';
import RC from './roomcode.json';

// No Greek literals in .ts files: Greek strings are built from roomcode.json or written as \u escapes.
const G = RC.letters as Record<string, string>;
const greek = (latin: string) => [...latin].map((c) => G[c] ?? c).join('');

/** Greek capitals that look like a Latin capital (homoglyphs), written as escapes: Greek -> the Latin letter it looks like. */
const LOOKS_LIKE: Record<string, string> = {
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039A': 'K', '\u039C': 'M',
  '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X',
};
/** Latin letters whose Greek display a reader would type as a DIFFERENT Latin letter (-> another room). */
function ambiguous(alphabet: string): string[] {
  return [...alphabet].filter((l) => {
    const look = LOOKS_LIKE[G[l]];
    return look !== undefined && normalizeRoomCode(`${look}AA000`)?.[0] !== l;
  });
}

describe('room codes', () => {
  it('generated codes: 3 letters from the unambiguous alphabet + 3 digits, both ways', () => {
    const rng = new Rng(12345);
    for (let i = 0; i < 2000; i++) {
      const c = makeRoomCode(rng);
      expect(c.id).toMatch(/^[A-Z]{3}[0-9]{3}$/);
      for (const ch of c.id.slice(0, 3)) expect(RC.generate).toContain(ch);
      expect(c.display).toBe(displayRoomCode(c.id));
      expect(c.display).toBe(`${greek(c.id.slice(0, 3))}-${c.id.slice(3)}`);
      expect(normalizeRoomCode(c.display)).toBe(c.id);
      expect(normalizeRoomCode(c.id)).toBe(c.id);
      expect(normalizeRoomCode(c.display.toLowerCase())).toBe(c.id);
      expect(normalizeRoomCode(c.id.toLowerCase())).toBe(c.id);
    }
  });

  it('no generated letter can be misread as another (planted: the full map has exactly R and C)', () => {
    expect(ambiguous(RC.generate)).toEqual([]);
    expect(ambiguous(Object.keys(G).join('')).sort()).toEqual(['C', 'R']);
  });

  it('accepts Greek or Latin, any case, accents, separators, whole links', () => {
    const id = 'KMB482';
    expect(normalizeRoomCode(greek('KMB') + '-482')).toBe(id);
    expect(normalizeRoomCode(greek('KMB').toLowerCase() + '482')).toBe(id);
    expect(normalizeRoomCode('  kmb 482 ')).toBe(id);
    expect(normalizeRoomCode('KMB\u2013482')).toBe(id); // en dash
    expect(normalizeRoomCode('KM' + G.B + '_482')).toBe(id); // mixed scripts
    expect(normalizeRoomCode('\u03AC' + 'MB482')).toBe('AMB482'); // alpha with tonos
    expect(normalizeRoomCode('\u03C3\u03C2' + 'A482')).toBe('SSA482'); // sigma and final sigma
    expect(normalizeRoomCode('https://gfarma.github.io/ektos-sezon/#join=KMB482')).toBe(id);
    expect(normalizeRoomCode('https://gfarma.github.io/ektos-sezon/?x=1#join=kmb482&y=2')).toBe(id);
    expect(normalizeRoomCode(`#join=${encodeURIComponent(greek('KMB') + '-482')}`)).toBe(id);
  });

  it('rejects what is not a room code', () => {
    for (const s of ['', 'KM482', 'KMBB482', 'KMB48', 'KMB4821', 'KQB482', 'KMB48O', '\u041AMB482' /* Cyrillic Ka */, '\u0398MB482' /* Theta */, 'join=', '#join=%E0%A4%A', '482KMB']) {
      expect(normalizeRoomCode(s)).toBeNull();
    }
    expect(displayRoomCode('xyz')).toBe('xyz');
  });

  it('join link = origin + pathname + #join=id, and it reads back', () => {
    const link = roomLink('KMB482', { origin: 'https://gfarma.github.io', pathname: '/ektos-sezon/' });
    expect(link).toBe('https://gfarma.github.io/ektos-sezon/#join=KMB482');
    expect(normalizeRoomCode(link)).toBe('KMB482');
    expect(roomFromHash('#join=KMB482')).toBe('KMB482');
    expect(roomFromHash('#other')).toBeNull();
    expect(roomLink('KMB482', null)).toBe('#join=KMB482');
    // tabs of one browser: the link keeps ?net=local and still reads back
    const local = roomLink('KMB482', { origin: 'http://localhost:5180', pathname: '/' }, 'net=local');
    expect(local).toBe('http://localhost:5180/?net=local#join=KMB482');
    expect(normalizeRoomCode(local)).toBe('KMB482');
    expect(new URL(local).searchParams.get('net')).toBe('local');
    expect(roomFromHash(new URL(local).hash)).toBe('KMB482');
  });
});
