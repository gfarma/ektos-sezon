import { it } from 'vitest';
import { generateLevel } from '../generator';
it('porch', () => {
  const L = generateLevel('pool', 1);
  const vest = L.rooms.find((r) => r.id === 'entrance_porch');
  console.log('PORCH', JSON.stringify(vest), 'h', L.h, 'ent', JSON.stringify(L.doors.find((d) => d.id === 'door:entrance')));
  const c = vest ? L.cells[vest.cells[0][1] * L.w + vest.cells[0][0]] : null;
  console.log('CELL', JSON.stringify(c));
});
