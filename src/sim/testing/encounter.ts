// Encounter meter (wave 4, DECISIONS 17): does an encounter have a beginning, a middle and an end?
// Per (monster body, survivor) an EPISODE starts when the body turns on that survivor (ai 'stalk' or 'chase' with
// targetId = the survivor) and lasts through stalk / chase / search / catch; it ends with a catch of that survivor by
// that body, or as an ESCAPE when the body has been off that survivor for mergeS (a brief flip back to patrol and on
// again is one encounter), or when the round ends with the survivor not caught. Measured per catch: seconds from the
// episode's start, seconds the body was ON the victim's screen (client view frustum, line of sight to its chest or head)
// during the last windowS, seconds since the warning (the Sim's 'spotted' scare to the victim).
import type { GameEvent, PlayerId, Vec3 } from '../types';
import type { SimCore } from '../simcore';
import { TUNING, monsterConfig } from '../params';
import { withY } from '../geom';
import clientJson from '../../config/client.json';
import { onScreen } from './human';
import { leaveOwn } from '../camview';
import { propBoxes } from '../../level/catalog';

const P = TUNING.player;

export interface Episode {
  monster: string; victim: PlayerId; startT: number; endT: number | null; end: 'catch' | 'escape' | 'round_end' | null;
  chased: boolean; spottedT: number | null; inViewLastS: number | null; warnedS: number | null; fromFront: boolean | null;
  /** 'spot': the victim was pulled out of a hide spot; 'open': caught standing. */
  how?: 'spot' | 'open';
}

export class EncounterMeter {
  readonly episodes: Episode[] = [];
  private open = new Map<string, Episode & { offSince: number | null }>();
  private view = new Map<string, number[]>(); // key victim|monster -> tick times on screen (last windowS)
  private spotted = new Map<string, number>(); // victim -> last 'spotted' time
  private readonly dt = 1 / TUNING.sim.hz;
  constructor(private readonly o: { mergeS?: number; windowS?: number; vFovDeg?: number; aspect?: number } = {}) {}

  private get mergeS(): number { return this.o.mergeS ?? 3; }
  private get windowS(): number { return this.o.windowS ?? 5; }

  /** Line of sight from a survivor's eye; a hidden eye leaves its own furniture out (observe.eyeSees). */
  los(sim: SimCore, pid: PlayerId, eye: Vec3, q: Vec3): boolean {
    const p = sim.players.get(pid)!;
    if (p.hiddenIn) {
      const h = sim.hides.find((x) => x.def.id === p.hiddenIn);
      const prop = h ? sim.layout.props.find((x) => x.id === h.def.propId) : undefined;
      if (prop) return sim.collision.lineOfSight(leaveOwn(eye, q, propBoxes(prop)), q);
    }
    return sim.collision.lineOfSight(eye, q);
  }

  eye(sim: SimCore, pid: PlayerId): Vec3 {
    const p = sim.players.get(pid)!;
    if (p.hiddenIn) { const h = sim.hides.find((q) => q.def.id === p.hiddenIn); if (h) return { ...h.def.eye }; }
    return withY(p.pos, p.pos.y + (p.stance === 'crouch' ? P.eyeCrouch : P.eyeStand));
  }

  /** Call after every sim.step with the events it raised (runRound onTick). */
  tick(sim: SimCore, events: readonly GameEvent[]): void {
    const t = sim.time;
    for (const e of events) {
      if (e.e === 'scare' && e.kind === 'spotted' && typeof e.params?.target === 'string') this.spotted.set(e.params.target, t);
    }
    // screen time per victim and body
    for (const p of sim.survivorList()) {
      if (p.life !== 'alive') continue;
      const eye = this.eye(sim, p.id);
      for (const m of sim.monsters) {
        const h = monsterConfig(m.kind).height;
        const chest = withY(m.pos, m.pos.y + h * 0.62), head = withY(m.pos, m.pos.y + h * 0.93);
        const fov = this.o.vFovDeg ?? clientJson.camera.fov, asp = this.o.aspect ?? 16 / 9;
        const on = (onScreen(eye, p.yaw, p.pitch, chest, fov, asp) && this.los(sim, p.id, eye, chest))
          || (onScreen(eye, p.yaw, p.pitch, head, fov, asp) && this.los(sim, p.id, eye, head));
        const key = `${p.id}|${m.id}`;
        let a = this.view.get(key);
        if (!a) { a = []; this.view.set(key, a); }
        if (on) a.push(t);
        while (a.length && a[0] < t - this.windowS - 1e-9) a.shift();
      }
    }
    // catches first (the body's state turns to 'catch' in the same step)
    for (const e of events) {
      if (e.e !== 'downed') continue;
      const key = `${e.by}|${e.id}`;
      let ep = this.open.get(key);
      if (!ep) { ep = { monster: e.by, victim: e.id, startT: t, endT: null, end: null, chased: false, spottedT: null, inViewLastS: null, warnedS: null, fromFront: null, offSince: null }; }
      const a = this.view.get(`${e.id}|${e.by}`) ?? [];
      ep.inViewLastS = Math.round(a.filter((x) => x >= t - this.windowS - 1e-9).length * this.dt * 100) / 100;
      const sp = this.spotted.get(e.id);
      ep.warnedS = sp !== undefined ? Math.round((t - sp) * 100) / 100 : null;
      ep.how = events.some((q) => q.e === 'hide' && q.occupant === null && events.some((c) => c.e === 'scare' && c.kind === 'hide_check' && c.id === q.id)) ? 'spot' : 'open';
      const m = sim.monsters.find((q) => q.id === e.by);
      const p = sim.players.get(e.id);
      if (m && p) {
        const f = { x: -Math.sin(p.yaw), z: -Math.cos(p.yaw) };
        const dx = m.pos.x - p.pos.x, dz = m.pos.z - p.pos.z, l = Math.hypot(dx, dz) || 1;
        ep.fromFront = (f.x * dx + f.z * dz) / l >= Math.cos((120 * Math.PI) / 180);
      }
      this.close(key, ep, t, 'catch');
    }
    for (const m of sim.monsters) {
      const s = m.snapshot();
      for (const p of sim.survivorList()) {
        const key = `${m.id}|${p.id}`;
        const on = s.targetId === p.id && (s.ai === 'stalk' || s.ai === 'chase' || s.ai === 'search' || s.ai === 'catch');
        const starts = s.targetId === p.id && (s.ai === 'stalk' || s.ai === 'chase');
        let ep = this.open.get(key);
        if (!ep && starts && p.life === 'alive') {
          ep = { monster: m.id, victim: p.id, startT: t, endT: null, end: null, chased: false, spottedT: this.spotted.get(p.id) ?? null, inViewLastS: null, warnedS: null, fromFront: null, offSince: null };
          this.open.set(key, ep);
        }
        if (!ep) continue;
        if (s.ai === 'chase' && s.targetId === p.id) ep.chased = true;
        if (on) ep.offSince = null;
        else {
          ep.offSince ??= t;
          if (t - ep.offSince >= this.mergeS || p.life !== 'alive') this.close(key, ep, ep.offSince, p.life === 'alive' || p.life === 'escaped' ? 'escape' : 'round_end');
        }
      }
    }
  }

  private close(key: string, ep: Episode & { offSince?: number | null }, t: number, end: Episode['end']): void {
    ep.endT = Math.round(t * 100) / 100;
    ep.end = end;
    this.open.delete(key);
    const { offSince: _o, ...rest } = ep as Episode & { offSince?: number | null };
    void _o;
    this.episodes.push(rest);
  }

  /** The round ended: open episodes close (not caught). */
  finish(sim: SimCore): void {
    for (const [key, ep] of [...this.open.entries()]) this.close(key, ep, sim.time, 'round_end');
  }
}

export interface EncounterSummary {
  rounds: number; wins: number; winRate: number; catches: number; episodes: number;
  chaseEpisodes: number; chaseEscapes: number; escapeFromChaseRate: number;
  medianStartToCatchS: number | null; startToCatchS: number[];
  inViewCatches: number; inViewRate: number; medianInViewS: number | null;
  medianWarnedS: number | null; frontCatches: number; spotCatches: number; openInViewRate: number;
  outcomes: Record<string, number>; medianRoundS: number | null; firstEncounterS: number[];
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)] * 100) / 100;
};

export function summarizeEncounters(rows: Array<{ episodes: Episode[]; won: boolean; outcome: string; seconds: number; firstEncounterS: number | null }>, minInViewS = 1): EncounterSummary {
  const eps = rows.flatMap((r) => r.episodes);
  const catches = eps.filter((e) => e.end === 'catch');
  const chase = eps.filter((e) => e.chased);
  const chaseEsc = chase.filter((e) => e.end !== 'catch');
  const s2c = catches.map((e) => (e.endT ?? 0) - e.startT);
  const outcomes: Record<string, number> = {};
  for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  const inView = catches.filter((e) => (e.inViewLastS ?? 0) >= minInViewS);
  return {
    rounds: rows.length, wins: rows.filter((r) => r.won).length, winRate: rows.length ? rows.filter((r) => r.won).length / rows.length : 0,
    catches: catches.length, episodes: eps.length, chaseEpisodes: chase.length, chaseEscapes: chaseEsc.length,
    escapeFromChaseRate: chase.length ? chaseEsc.length / chase.length : 0,
    medianStartToCatchS: median(s2c), startToCatchS: s2c.map((x) => Math.round(x * 10) / 10),
    inViewCatches: inView.length, inViewRate: catches.length ? inView.length / catches.length : 0,
    medianInViewS: median(catches.map((e) => e.inViewLastS ?? 0)),
    medianWarnedS: median(catches.map((e) => e.warnedS).filter((x): x is number => x !== null)),
    frontCatches: catches.filter((e) => e.fromFront).length,
    spotCatches: catches.filter((e) => e.how === 'spot').length,
    openInViewRate: (() => { const o = catches.filter((e) => e.how !== 'spot'); return o.length ? o.filter((e) => (e.inViewLastS ?? 0) >= minInViewS).length / o.length : 0; })(),
    outcomes, medianRoundS: median(rows.map((r) => r.seconds)),
    firstEncounterS: rows.map((r) => r.firstEncounterS).filter((x): x is number => x !== null),
  };
}
