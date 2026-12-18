import { it } from 'vitest';
import { generateLevel } from '../generator';
import { CollisionWorld } from '../collision';
import { NavGrid } from '../navgrid';
import type { FloorId } from '../../sim/types';
it('check', () => {
  for (const f of ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'] as FloorId[]) {
    const rows: string[] = [];
    for (let s = 1; s <= 5; s++) {
      const L = generateLevel(f, s);
      const N = NavGrid.fromLayout(L, CollisionWorld.fromLayout(L));
      const sp = L.spawn.players[0];
      const ms = L.shotTargets.filter((t) => t.kind === 'monster_spawn');
      const dists = ms.map((t) => N.pathDistance(sp, t.pos).toFixed(0));
      const main = N.pathDistance(sp, L.spawn.monster).toFixed(0);
      const kinds = [...new Set(L.shotTargets.map((t) => t.kind))].join(',');
      const notes = L.items.filter((i) => i.kind === 'note').map((i) => i.noteId).join(',');
      const r214 = L.rooms.find((r) => r.number === '214');
      const key = L.items.find((i) => i.kind === 'room_key');
      const mann = L.props.filter((p) => p.kind === 'mannequin').length;
      rows.push(`  seed ${s}: monster spawn ${main} m, candidates ${ms.length} [${dists.join(' ')}] m; notes ${notes || '-'}; 214 ${r214 ? r214.id : '-'} key ${key ? key.room : '-'}; mannequins ${mann}; targets ${kinds}`);
    }
    console.log(`CHECK ${f}\n${rows.join('\n')}`);
  }
}, 600000);
