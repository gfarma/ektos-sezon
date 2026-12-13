// URL parameters (tests, debug, deep links). Pure: parse from strings so it is unit-testable.
import type { QualityId } from '../core/config';

export type Autostart = 'solo' | 'host' | 'join' | null;

export interface UrlParams {
  net: 'peer' | 'local';
  debug: boolean;
  quality: QualityId | null;
  seed: number | null;
  autostart: Autostart;
  code: string | null; // ?code= for autostart host/join
  name: string | null; // ?name= for autostart (test bots)
  players: number; // host autostart: start when this many players joined and are ready
  nomonster: boolean;
  joinCode: string | null; // #join=CODE deep link
  /** true when any test automation param is present: input works without pointer lock, no first-launch screens. */
  test: boolean;
}

const QUALITIES: QualityId[] = ['low', 'medium', 'high'];

export function parseParams(search: string, hash: string): UrlParams {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const h = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const flag = (k: string) => q.has(k) && q.get(k) !== '0' && q.get(k) !== 'false';
  const qual = q.get('quality');
  const seedRaw = q.get('seed');
  const seedNum = seedRaw !== null && seedRaw.trim() !== '' ? Number(seedRaw) : NaN;
  const auto = q.get('autostart');
  const autostart: Autostart = auto === 'solo' || auto === 'host' || auto === 'join' ? auto : null;
  const playersRaw = Number(q.get('players') ?? '');
  return {
    net: q.get('net') === 'local' ? 'local' : 'peer',
    debug: flag('debug'),
    quality: qual && (QUALITIES as string[]).includes(qual) ? (qual as QualityId) : null,
    seed: Number.isFinite(seedNum) ? seedNum >>> 0 : null,
    autostart,
    code: q.get('code'),
    name: q.get('name'),
    players: Number.isFinite(playersRaw) && playersRaw >= 1 ? Math.min(4, Math.floor(playersRaw)) : 1,
    nomonster: flag('nomonster'),
    joinCode: h.get('join'),
    test: autostart !== null,
  };
}
