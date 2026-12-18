import { it } from 'vitest';
import { generateLevel, lastGenStats } from '../generator';
it('pent2', () => {
  let att = 0, cards = 0, libs = 0, req = 0; const fails: string[] = [];
  for (let s = 1; s <= 40; s++) {
    const L = generateLevel('penthouse', s);
    att += 1 + lastGenStats.attemptFailures.length;
    if (lastGenStats.attemptFailures.length) fails.push(`${s}: ${lastGenStats.attemptFailures.join('|')}`);
    cards += L.rooms.filter((r) => r.kind === 'card_room').length; libs += L.rooms.filter((r) => r.kind === 'library').length;
    req += lastGenStats.skipped.filter((x) => x.includes('REQ')).length;
  }
  console.log(`PENT2 40 seeds: attempts ${att}, card rooms ${cards}, libraries ${libs}, required skipped ${req}; ${fails.slice(0, 8).join(' ; ')}`);
}, 600000);
