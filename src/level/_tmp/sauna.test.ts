import { it } from 'vitest';
import { generateLevel, lastGenStats } from '../generator';
it('sauna', () => {
  const L = generateLevel('pool', 1);
  const r = L.rooms.find((x) => x.kind === 'sauna')!;
  console.log('SAUNA cells', JSON.stringify(r.cells), 'props', L.props.filter((p) => p.room === r.id).map((p) => p.kind).join(','));
  const rs = Object.entries(lastGenStats.reasons).filter(([k]) => k.startsWith('sauna')).sort((a, b) => b[1] - a[1]);
  console.log('REASONS', JSON.stringify(rs));
  console.log('DOOR', JSON.stringify(L.doors.filter((d) => d.id.includes('sauna'))));
});
