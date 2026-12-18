import { it } from 'vitest';
import { generateLevel, lastGenStats } from '../generator';
import type { FloorId } from '../../sim/types';
it('smoke', () => {
  for (const f of ['rooms', 'basement', 'pool', 'penthouse', 'finale', 'lobby'] as FloorId[]) {
    for (let s = 1; s <= 6; s++) {
      try {
        const L = generateLevel(f, s);
        const kinds = [...new Set(L.items.map((i) => i.kind))].join('/');
        console.log(`SMOKE ${f} ${s}: ${L.w}x${L.h} rooms ${L.rooms.length} props ${L.props.length} hides ${L.hideSpots.length} items ${L.items.length} (${kinds}) panel ${L.panel.kind} attempts ${1 + lastGenStats.attemptFailures.length} fails ${lastGenStats.attemptFailures.slice(-1).join(' ')} skipped ${lastGenStats.skipped.filter((x) => x.includes('REQ')).join(',')}`);
      } catch (e) { console.log(`SMOKE ${f} ${s}: THROW ${(e as Error).message}`); }
    }
  }
});
