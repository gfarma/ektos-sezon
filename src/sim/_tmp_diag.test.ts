// @ts-nocheck
// TEMP diagnosis of real-level objective completion failures (deleted after use).
import { it } from 'vitest';
import type { FloorId, MonsterKind } from './types';
import { SimCore } from './simcore';
import { realLevel } from './testing/level';
import { ObjectiveBot, makeStart, memoryHost, runRound } from './testing/bots';
import { dist2 } from './geom';

const MONSTERS: MonsterKind[] = ['clerk', 'mannequins', 'pool_lady', 'guest214'];
const CASES = ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.DIAG ?? 'lobby:5,lobby:16,lobby:17').split(',');
const r2 = (v: number) => Math.round(v * 100) / 100;
const v = (p: { x: number; z: number } | null | undefined) => (p ? `(${r2(p.x)},${r2(p.z)})` : '-');

it('diag', async () => {
  for (const c of CASES) {
    const [floor, s0] = c.split(':');
    const seed = Number(s0);
    const monster = MONSTERS[seed % MONSTERS.length];
    const r = await realLevel(floor as FloorId, 7100 + seed);
    if (!r.level) { console.log('no level', r.reason); continue; }
    const L = r.level;
    const flags = monster === 'mannequins' ? { noCatch: true, monsterCount: 1 } : { noCatch: true };
    const s = new SimCore({ start: makeStart({ seed: 7100 + seed, players: 1, monster, floor: floor as FloorId }), host: memoryHost(), level: L, flags });
    const bot = new ObjectiveBot();
    const lines: string[] = [];
    let next = 0;
    const tr = (((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.TRACE) ?? '').split('-').map(Number);
    runRound(s, { p1: bot }, {
      onTick: (q) => {
        const fine = tr.length === 2 && q.time >= tr[0] && q.time <= tr[1];
        if (fine) {
          const p = q.players.get('p1')!; const m = q.monsters[0] as unknown as { observed?: boolean; pos: { x: number; z: number }; ai: string };
          const bi = bot as unknown as { path: Array<{ x: number; z: number }>; nextPos: { x: number; z: number } | null; noPath: unknown; stuckT: number; pathGoal: { x: number; z: number } | null };
          if (q.tick % 30 === 0) { const mb = q.monsters[0] as unknown as Record<string, unknown>; lines.push(`    mb path ${JSON.stringify(mb.path)} pathGoal ${JSON.stringify(mb.pathGoal)} repathT ${mb.repathT} stuckT ${mb.stuckT} motion ${mb.motion} movedLast ${mb.movedLast} speedNow ${mb.speedNow} wantDist ${mb.wantDist} doorWait ${JSON.stringify(mb.doorWait)} unseenT ${mb.unseenT} fp ${JSON.stringify(q.nav.findPath(q.monsters[0].pos, q.players.get('p1')!.pos, { allowLocked: false }))}`); }
          if (q.tick % 30 === 0) { const md = q.monsters[0].debug(); lines.push(`    mdbg goal ${v(md.goal)} path ${md.path.slice(0, 4).map(v).join('')} plen ${md.path.length} motion ${md.motion} stateT ${r2(md.stateT)} detail ${JSON.stringify(md.detail).slice(0, 200)} findPath ${q.nav.findPath(q.monsters[0].pos, p.pos)?.length ?? 'null'} walk ${q.nav.isWalkable(q.monsters[0].pos)}`); }
          if (q.tick % 3 === 0) lines.push(`  ${r2(q.time)} next ${v(bi.nextPos)} path0 ${v(bi.path?.[0])} plen ${bi.path?.length} goal ${v(bi.pathGoal)} noPath ${JSON.stringify(bi.noPath)} stuck ${r2(bi.stuckT)} hidden ${p.hiddenIn} life ${p.life} p ${v(p.pos)} cam ${p.camcorder} yaw ${r2(p.yaw)} pit ${r2(p.pitch)} | m ${v(m.pos)} ${m.ai} obs ${m.observed} spd ${r2(q.monsterSpeedOf('m1'))} d ${r2(dist2(p.pos, m.pos))} los ${q.collision.lineOfSight({ ...p.pos, y: 1.62 }, { ...m.pos, y: 1.2 } as never)} hold ${r2(q.objective.hold.p1 ?? 0)}`);
          return;
        }
        if (q.time < next) return;
        next += 10;
        const p = q.players.get('p1')!;
        const o = q.objective;
        const spot = (bot as unknown as { spot?: { x: number; z: number } | null }).spot;
        const m = q.monsters[0];
        lines.push(`t ${r2(q.time)} ${q.phase} p ${v(p.pos)} cam ${p.camcorder} bat ${r2(p.camBattery)} yaw ${r2(p.yaw)} | shot ${o.state.shot.kind} tgt ${o.target.kind} ${v(o.target.pos)} room ${o.target.room} spot ${v(spot)} dSpot ${spot ? r2(dist2(p.pos, spot)) : '-'} hold ${r2(o.hold.p1 ?? 0)} prog ${o.state.shot.progress} gaveUp ${bot.shotGaveUp} | exit ${o.state.exit.inserted}/${o.state.exit.required} | m ${v(m?.pos)} ${m?.ai} ${q.debug().monsters[0]?.pose}`);
      },
    });
    const res = s.result!;
    const ip = (await import('./objective')).interactPoint;
    const sp = L.layout.spawn.players[0];
    const items = s.items.filter((i) => (s.objective.needs[i.kind] ?? 0) > 0 && i.real).map((i) => {
      const at = ip(s, i.def.pos);
      return `${i.def.id}:${i.kind} pos ${v(i.def.pos)} y ${r2(i.def.pos.y)} used ${i.used} held ${i.heldBy} ip ${v(at)} path ${at ? r2(L.nav.pathDistance(sp, at)) : '-'} room ${L.nav.zoneAt(i.def.pos)?.room}`;
    });
    const skip = [...((bot as unknown as { skip: Set<string> }).skip ?? [])];
    {
      const tp = s.exitTargetPos();
      const ipt = ip(s, tp);
      const pp = s.players.get('p1')!;
      const eye = { ...pp.pos, y: 1.62 };
      const tgt = { ...tp, y: Math.max(tp.y, 0.4) };
      const panelDef = L.layout.panel;
      lines.push(`target ${s.objective.state.exit.targetId} kind ${panelDef.kind} pos ${v(tp)} y ${r2(tp.y)} ip ${v(ipt)} path ${ipt ? r2(L.nav.pathDistance(sp, ipt)) : '-'} | bot at ${v(pp.pos)} d ${r2(dist2(pp.pos, tp))} los ${L.collision.lineOfSight(eye, tgt)} walkable(tp) ${L.nav.isWalkable(tp)} nearestW ${v(L.nav.nearestWalkable(tp))} room ${L.nav.zoneAt(tp)?.room} panelDef ${JSON.stringify(panelDef).slice(0, 200)}`);
      const it = s.items.find((i) => i.kind === 'room_key');
      if (it) {
        const near = L.nav.nearestWalkable(it.def.pos);
        const hit = L.collision.raycast({ ...near, y: 1.62 }, (() => { const d = { x: it.def.pos.x - near.x, y: it.def.pos.y + 0.15 - 1.62, z: it.def.pos.z - near.z }; const n = Math.hypot(d.x, d.y, d.z); return { x: d.x / n, y: d.y / n, z: d.z / n }; })(), 10);
        const room = L.layout.rooms.find((r) => r.id === it.def.room);
        const doors = L.layout.doors.filter((d) => d.rooms?.includes?.(it.def.room) || d.room === it.def.room || dist2(d.pos, it.def.pos) < 6);
        lines.push(`room ${JSON.stringify(room).slice(0, 300)} doors ${JSON.stringify(doors).slice(0, 600)}`);
        lines.push(`doors214 ${JSON.stringify(L.layout.doors.filter((d) => d.id.includes('214') || d.label === '214'))}`);
        const cands: string[] = [];
        for (let dx = -2; dx <= 2; dx += 0.5) for (let dz = -2; dz <= 2; dz += 0.5) {
          const q = { x: it.def.pos.x + dx, y: 0, z: it.def.pos.z + dz };
          if (!L.nav.isWalkable(q)) continue;
          cands.push(`${v(q)} los ${L.collision.lineOfSight({ ...q, y: 1.62 }, { ...it.def.pos, y: 0.7 })} path ${r2(L.nav.pathDistance(sp, q))} room ${L.nav.zoneAt(q)?.room}`);
        }
        lines.push(`cands ${cands.join(' | ')}`);
        lines.push(`room_key ${v(it.def.pos)} y ${r2(it.def.pos.y)} nearestW ${v(near)} d ${r2(dist2(near, it.def.pos))} path ${r2(L.nav.pathDistance(sp, near))} los ${L.collision.lineOfSight({ ...near, y: 1.62 }, { ...it.def.pos, y: it.def.pos.y + 0.15 })} hit ${JSON.stringify(hit)} spawnDef ${JSON.stringify(L.layout.items.find((q) => q.id === it.def.id))} props near: ${L.layout.props.filter((q) => dist2(q.pos, it.def.pos) < 1.5).map((q) => q.kind + v(q.pos)).join(',')}`);
      }
    }
    lines.push(`items: ${items.join(' | ')} | skip ${skip.join(',')} | target ${s.objective.state.exit.targetId} at ${v(s.exitTargetPos())} | delivered ${JSON.stringify(s.objective.delivered)} needs ${JSON.stringify(s.objective.needs)}`);
    console.log(`[diag] ${floor}:${seed} ${monster} ${s.objective.state.exit.kind}+${s.objective.state.shot.kind} -> ${res.outcome} at ${r2(s.time)} prog ${s.objective.state.shot.progress} params ${JSON.stringify(s.objective.state.shot.params)}\n  ${lines.join('\n  ')}`);
  }
}, 3_600_000);
