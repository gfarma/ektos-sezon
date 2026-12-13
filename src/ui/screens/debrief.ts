// Debrief: outcome, the reel area (the client puts its canvas in it), clip titles, per-player stats, points,
// unlock notices, Again / Back to lobby / Menu.
import { hasString, t } from '../../core/strings';
import { el } from '../dom';
import { clipTitle, minSec, points } from '../format';
import { newlyAffordable, noteById } from '../catalog';
import type { DebriefHandlers, DebriefModel } from '../models';
import { button, screen, type Screen } from './common';

export class DebriefScreen implements Screen {
  readonly el: HTMLElement;
  readonly reel: HTMLElement;
  focus: HTMLElement | null = null;
  private clipItems: HTMLElement[] = [];

  constructor(m: DebriefModel, h: DebriefHandlers) {
    const names = new Map(m.players.map((p) => [p.id, p.name]));
    // ── left: reel + clip index + stats ──
    this.reel = el('div.es-reel', { 'data-role': 'reel' });
    if (!m.clips.length) this.reel.append(el('div.es-reel-empty', { text: t('debrief.reel.empty') }));
    const clips = el('ol.es-clips', { 'aria-label': t('debrief.reel') });
    m.clips.forEach((c, i) => {
      const li = el('li', { 'data-clip': i },
        el('span.es-clip-n', { text: String(i + 1) }), el('b', { text: clipTitle(c) }), ' ',
        t('debrief.clip.by', { name: names.get(c.player) ?? c.player, time: minSec(c.t0) }));
      this.clipItems.push(li);
      clips.append(li);
    });
    const head = el('tr', null, ...['player', 'shots', 'downs', 'revives', 'time', 'points'].map((k, i) =>
      el('th', { class: i ? 'is-num' : '', text: t(`debrief.col.${k}`) })));
    const body = el('tbody');
    for (const p of m.players) {
      const s = p.stats;
      // long names end in an ellipsis (full name in the title), the notes after them stay readable
      const name = el('td', null, el('div.es-namecell', null, el('span.es-pname', { text: p.name, title: p.name }),
        s.escaped ? el('span.es-faded.es-small', { text: `(${t('debrief.escaped')})` }) : null,
        p.role === 'monster' ? el('span.es-role', { text: t('ui.role.monster') }) : null));
      body.append(el('tr', { class: p.isLocal ? 'is-local' : '', 'data-player': p.id }, name,
        el('td.is-num', { text: String(s.shots) }), el('td.is-num', { text: String(s.downs) }), el('td.is-num', { text: String(s.revives) }),
        el('td.is-num', { text: minSec(s.timeAlive) }), el('td.is-num', { text: points(s.points) })));
    }
    const left = el('div.es-debrief-left', null, this.reel, clips, el('div.es-debrief-stats.es-scroll', null, el('table.es-table', null, el('thead', null, head), body)));

    // ── right: outcome, points, notices, actions ──
    const outcomeKey = `outcome.${m.outcome}`;
    // outcome.* strings belong to the sim workstream (objectives.el.json); a generic title if they are missing
    const title = el('h1.es-outcome', { text: hasString(outcomeKey) ? t(outcomeKey) : t('debrief.title') });
    const subs: string[] = [];
    if (m.mode === 'hunt') subs.push(t(m.monsterWon ? 'debrief.hunt.monster_won' : 'debrief.hunt.survivors_won'));
    subs.push(t(m.shotDone ? 'debrief.shot.done' : 'debrief.shot.missed'));
    const outcome = el('div', null, title, el('p.es-outcome-sub', { text: subs.join(' ') }));
    const pts = el('div.es-points', null,
      el('div.es-faded', { text: t('debrief.points.label') }),
      el('div.es-points-big', { text: t('debrief.points.earned', { n: points(m.points.earned) }) }),
      el('div.es-mono.es-faded', { text: t('debrief.points.total', { n: points(m.points.after) }) }));
    const notices = el('ul.es-notices.es-scroll');
    for (const id of m.newNotes ?? []) {
      const n = noteById(id);
      if (n) notices.append(el('li', { text: t('debrief.unlock.note', { title: n.title }) }));
    }
    for (const a of newlyAffordable(m.points.before, m.points.after, m.progress)) notices.append(el('li', { text: t('debrief.unlock.affordable', { name: a.name }) }));
    const actions = el('div.es-debrief-actions');
    const again = h.again ? button(t('debrief.again'), () => h.again?.(), 'is-primary') : null;
    const lobby = h.lobby ? button(t('debrief.lobby'), () => h.lobby?.()) : null;
    const menu = button(t('debrief.menu'), () => h.menu(), again ? '' : 'is-primary');
    actions.append(...[again, lobby, menu].filter((x): x is HTMLButtonElement => !!x));
    if (!h.again && !h.lobby) actions.append(el('p.es-status.es-small', { text: t('debrief.wait_host'), style: 'margin:0;flex-basis:100%' }));
    this.focus = again ?? menu;
    const right = el('div.es-debrief-right', null, outcome, pts, notices, actions);
    this.el = screen(el('div.es-page', { style: 'grid-template-rows:minmax(0,1fr)' }, el('div.es-debrief', null, left, right)));
  }

  /** Highlight the clip the reel is playing (-1 = none). */
  setClip(index: number): void {
    this.clipItems.forEach((li, i) => li.classList.toggle('is-on', i === index));
  }
}
