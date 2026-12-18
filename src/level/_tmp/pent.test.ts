import { it } from 'vitest';
import { generateLevel, lastGenStats } from '../generator';
it('pent', () => {
  for (const seed of [43, 1, 3, 5, 6]) {
    generateLevel('penthouse', seed);
    console.log('PENT', seed, JSON.stringify(lastGenStats.attemptFailures), 'skipped', lastGenStats.skipped.filter((s) => s.startsWith('cover')).join(','), 'relaxed', lastGenStats.relaxed.filter((s) => s.startsWith('cover')).join(','));
  }
});
