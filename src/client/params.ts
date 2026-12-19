// URL parameters (tests, debug, deep links). Pure: parse from strings so it is unit-testable.
import type { QualityId } from '../core/config';
import type { FloorId, GameMode, MonsterKind } from '../sim/types';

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
  /** ?nodirector=1 (tests): SimFlags.directorDisabled, no scares (no light events between two compared frames) */
  nodirector: boolean;
  /** ?nocatch=1 (tests): SimFlags.noCatch, a monster that is awake never catches */
  nocatch: boolean;
  /** ?nohelp=1 (tests that compare frames): no first-round help (control card, hint lines) comes up over the view */
  nohelp: boolean;
  joinCode: string | null; // #join=CODE deep link
  /** ?floor=<id> (solo/host autostart): the lobby's floor choice before the round starts */
  floor: FloorId | null;
  /** ?monster=<kind> (solo/host autostart) */
  monster: MonsterKind | null;
  /** ?mode=coop|hunt (host autostart) */
  mode: GameMode | null;
  /** ?hunter=p2|random (host autostart, hunt mode): who plays the monster */
  hunter: string | null;
  /** ?gear=a,b (autostart, tests): the gear this player takes into the round, owned or not (the profile is not changed) */
  gear: string[] | null;
  /** true when any test automation param is present: input works without pointer lock, no first-launch screens. */
  test: boolean;
}

const QUALITIES: QualityId[] = ['low', 'medium', 'high'];
// Every id the contract allows (sim/types.ts); whether a floor/monster is built is the lobby's and the Sim's call.
const FLOOR_IDS: FloorId[] = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'];
const MONSTER_KINDS: MonsterKind[] = ['clerk', 'mannequins', 'pool_lady', 'guest214'];

function oneOf<T extends string>(v: string | null, list: readonly T[]): T | null {
  return v !== null && (list as readonly string[]).includes(v) ? (v as T) : null;
}

export function parseParams(search: string, hash: string): UrlParams {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const h = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const flag = (k: string) => q.has(k) && q.get(k) !== '0' && q.get(k) !== 'false';
  const seedRaw = q.get('seed');
  const seedNum = seedRaw !== null && seedRaw.trim() !== '' ? Number(seedRaw) : NaN;
  const auto = q.get('autostart');
  const autostart: Autostart = auto === 'solo' || auto === 'host' || auto === 'join' ? auto : null;
  const playersRaw = Number(q.get('players') ?? '');
  const hunter = q.get('hunter');
  return {
    net: q.get('net') === 'local' ? 'local' : 'peer',
    debug: flag('debug'),
    quality: oneOf(q.get('quality'), QUALITIES),
    seed: Number.isFinite(seedNum) ? seedNum >>> 0 : null,
    autostart,
    code: q.get('code'),
    name: q.get('name'),
    players: Number.isFinite(playersRaw) && playersRaw >= 1 ? Math.min(4, Math.floor(playersRaw)) : 1,
    nomonster: flag('nomonster'),
    nodirector: flag('nodirector'),
    nocatch: flag('nocatch'),
    nohelp: flag('nohelp'),
    joinCode: h.get('join'),
    floor: oneOf(q.get('floor'), FLOOR_IDS),
    monster: oneOf(q.get('monster'), MONSTER_KINDS),
    mode: oneOf(q.get('mode'), ['coop', 'hunt'] as const),
    hunter: hunter && (hunter === 'random' || /^p[1-4]$/.test(hunter)) ? hunter : null,
    gear: q.has('gear') ? (q.get('gear') ?? '').split(',').map((g) => g.trim()).filter((g) => g.length > 0) : null,
    test: autostart !== null,
  };
}
