import { it } from 'vitest';
import { generateLevel, lastGenStats } from '../generator';
import type { FloorId } from '../../sim/types';
it('time', () => {
  for (const f of ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'] as FloorId[]) {
    const ms: number[] = []; let att = 0;
    for (let s = 1; s <= 10; s++) { const t0 = performance.now(); generateLevel(f, s); ms.push(performance.now() - t0); att += 1 + lastGenStats.attemptFailures.length; }
    console.log(`TIME ${f}: mean ${(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(0)} ms max ${Math.max(...ms).toFixed(0)} attempts ${att}/10`);
  }
}, 600000);
