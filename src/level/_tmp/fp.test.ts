import { it } from 'vitest';
import { generateLevel } from '../generator';
function h(s: string): string { let a = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { a ^= s.charCodeAt(i); a = Math.imul(a, 16777619) >>> 0; } return a.toString(16); }
it('fingerprint', () => {
  const out: string[] = [];
  for (let s = 1; s <= 100; s++) out.push(h(JSON.stringify(generateLevel('lobby', s))));
  console.log('FP', h(out.join(',')), out.slice(0, 5).join(','));
});
