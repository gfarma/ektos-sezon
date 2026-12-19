// Debrief: outcome, the reel area (the client puts its canvas in it) with a progress strip across the clips, the
// caption of the clip that is playing and a skip button, the clip index, per-player stats, points, unlock notices,
// Again / Back to lobby / Menu.
import { hasString, t } from '../../core/strings';
import { el, setText } from '../dom';
import { clipTitle, clockMS, points } from '../format';
import { newlyAffordable, noteById } from '../catalog';
import { allNotesFound, isAvailable } from '../../persist/unlocks';
import type { ClipRef } from '../../sim/types';
import type { DebriefHandlers, DebriefModel } from '../models';
import { button, screen, type Screen } from './common';
import UI_CFG from '../ui.json';

/**
 * Caption of clip i of n: "Shot 2/5 · Maria · 02:14 · 380 points" (in Greek). The points are the Sim's own
 * ClipRef.points (rounded to a whole number for display, never recomputed here); a clip without them (a host
 * that does not send them) shows no number rather than a guess.
 */
export function reelCaption(c: ClipRef, i: number, n: number, name: string): string {
  const base = { n: i + 1, total: n, name, time: clockMS(c.t0) };
  if (typeof c.points !== 'number' || !Number.isFinite(c.points)) return t('ui.reel.caption_nopoints', base);
  const pts = Math.round(c.points);
  return t(pts === 1 ? 'ui.reel.caption_one' : 'ui.reel.caption', { ...base, points: points(pts) });
}

/**
 * The line under the outcome about the round's shot (strings key), or null for none. A round that asked for no
 * shot (DebriefModel.shotAsked === false: the finale, DECISIONS 16) and the true ending say nothing about it;
 * absent shotAsked means the round asked for one.
 */
export function shotLineKey(m: Pick<DebriefModel, 'shotAsked' | 'shotDone' | 'outcome'>): string | null {
  if (m.shotAsked === false || m.outcome === 'finale_complete') return null;
  return m.shotDone ? 'debrief.shot.done' : 'debrief.shot.missed';
}

/**
 * Segment widths of the progress strip: each clip's share of the total running time, but never under
 * ui.json reel.minSegmentFrac of an equal share (a 1 s clip stays visible next to a 9 s one). Sums to 1.
 */
export function segmentFractions(clips: readonly Pick<ClipRef, 't0' | 't1'>[], minFrac: number = UI_CFG.reel.minSegmentFrac): number[] {
  const n = clips.length;
  if (!n) return [];
  const d = clips.map((c) => Math.max(0, c.t1 - c.t0));
  const floor = Math.min(1 / n, minFrac / n);
  // clips that would fall under the floor get exactly the floor; the rest share what is left by duration
  // (repeat: taking budget away can push another clip under the floor)
  const fixed = new Array<boolean>(n).fill(false);
  for (let pass = 0; pass < n; pass++) {
    const free = d.map((x, i) => (fixed[i] ? 0 : x));
    const sum = free.reduce((a, b) => a + b, 0);
    const budget = 1 - floor * fixed.filter(Boolean).length;
    const share = (i: number) => (sum > 0 ? (free[i] / sum) * budget : budget / fixed.filter((f) => !f).length);
    let changed = false;
    for (let i = 0; i < n; i++) if (!fixed[i] && share(i) < floor) { fixed[i] = true; changed = true; }
    if (!changed) return d.map((_, i) => (fixed[i] ? floor : share(i)));
  }
  return d.map(() => 1 / n);
}

type ReelState = 'loading' | 'playing' | 'done';

/**
 * The clips the reel really plays, in order: valid indices into the debrief's clip list, each once. null = all of
 * them in list order (until the client says otherwise).
 */
export function tapeOrder(indices: readonly number[] | null, clipCount: number): number[] {
  const all = Array.from({ length: clipCount }, (_, i) => i);
  if (!indices) return all;
  return indices.filter((x, k) => Number.isInteger(x) && x >= 0 && x < clipCount && indices.indexOf(x) === k);
}

export class DebriefScreen implements Screen {
  readonly el: HTMLElement;
  readonly reel: HTMLElement;
  focus: HTMLElement | null = null;
  private clipItems: HTMLElement[] = [];
  private clipNums: HTMLElement[] = [];
  private segFills: HTMLElement[] = [];
  private segs: HTMLElement[] = [];
  private strip: HTMLElement;
  private caption = el('div.es-reel-caption', { 'aria-live': 'polite' });
  private skipBtn: HTMLButtonElement | null = null;
  private clips: readonly ClipRef[];
  /** indices into clips, in the order the tape plays them (caption "Shot n/total" and the strip count these) */
  private tape: number[];
  private names: Map<string, string>;
  private state: ReelState = 'loading';
  /** position on the tape of the clip playing (-1 = none) */
  private pos = -2;
  private step = -1;
  /** the last progress the client reported for the clip playing (kept when the playlist arrives mid-clip) */
  private progress = 0;
  /** times the tape came back to an earlier clip (a looping reel, client.json reel.loop) */
  private loops = 0;
  private readonly steps = Math.round(1 / UI_CFG.reel.progressQuantum);

  constructor(m: DebriefModel, h: DebriefHandlers) {
    this.clips = m.clips;
    this.tape = tapeOrder(null, m.clips.length);
    this.names = new Map(m.players.map((p) => [p.id, p.name]));
    // ── left: reel, progress strip, caption + skip, clip index, stats ──
    this.reel = el('div.es-reel', { 'data-role': 'reel' });
    if (!m.clips.length) this.reel.append(el('div.es-reel-empty', { text: t('debrief.reel.empty') }));
    this.strip = el('div.es-reel-strip', { role: 'progressbar', 'aria-label': t('ui.reel.progress'), 'aria-valuemin': 0 });
    const strip = this.strip;
    if (h.skip && m.clips.length) {
      this.skipBtn = button(t('ui.reel.skip'), () => h.skip?.(), 'is-quiet es-reel-skip');
      this.skipBtn.hidden = true;
    }
    // the clip's title is in the index below (highlighted), the caption carries who/when/how much
    const capRow = el('div.es-reel-caprow', null, this.caption, this.skipBtn);
    const clips = el('ol.es-clips', { 'aria-label': t('debrief.reel') });
    m.clips.forEach((c, i) => {
      // the same clock as the caption above ("02:14"): one moment, one way of writing it
      const num = el('span.es-clip-n');
      const li = el('li', { 'data-clip': i },
        num, el('b', { text: clipTitle(c) }), ' ',
        t('debrief.clip.by', { name: this.names.get(c.player) ?? c.player, time: clockMS(c.t0) }));
      this.clipItems.push(li);
      this.clipNums.push(num);
      clips.append(li);
    });
    this.buildStrip();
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
        el('td.is-num', { text: clockMS(s.timeAlive) }), el('td.is-num', { text: points(s.points) })));
    }
    const reelBlock = el('div.es-reel-block', null, this.reel, m.clips.length ? strip : null, m.clips.length ? capRow : null);
    const left = el('div.es-debrief-left', null, reelBlock, clips, el('div.es-debrief-stats.es-scroll', null, el('table.es-table', null, el('thead', null, head), body)));

    // ── right: outcome, points, notices, actions ──
    const outcomeKey = `outcome.${m.outcome}`;
    // outcome.* strings belong to the sim workstream (objectives.el.json); a generic title if they are missing
    const title = el('h1.es-outcome', { text: hasString(outcomeKey) ? t(outcomeKey) : t('debrief.title') });
    const subs: string[] = [];
    if (m.mode === 'hunt') subs.push(t(m.monsterWon ? 'debrief.hunt.monster_won' : 'debrief.hunt.survivors_won'));
    const shot = shotLineKey(m);
    if (shot) subs.push(t(shot));
    const outcome = el('div', null, title, el('p.es-outcome-sub', { text: subs.join(' ') }));
    const pts = el('div.es-points', null,
      el('div.es-faded', { text: t('debrief.points.label') }),
      el('div.es-points-big', { text: t('debrief.points.earned', { n: points(m.points.earned) }) }),
      el('div.es-mono.es-faded', { text: t('debrief.points.total', { n: points(m.points.after) }) }));
    const notices = el('ul.es-notices.es-scroll');
    const newNotes = (m.newNotes ?? []).filter((id) => noteById(id));
    for (const id of newNotes) notices.append(el('li', { text: t('debrief.unlock.note', { title: noteById(id)!.title }) }));
    // this round's notes completed the Archive: the true ending is open
    if (newNotes.length && allNotesFound(m.progress)) notices.append(el('li.is-finale', { text: t(isAvailable('floors', 'finale') ? 'ui.archive.all_found' : 'ui.archive.all_found_soon') }));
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
    this.paintCaption();
  }

  /**
   * The clips the reel really plays, in order (indices into DebriefModel.clips; the client's reel can drop clips
   * its frames do not cover, or cap their number). The caption's "Shot n/total", the strip and the numbers in the
   * clip index count only these; the other clips stay listed, dimmed and unnumbered. Default: all clips.
   */
  setPlaylist(indices: readonly number[] | null): void {
    // the reel may already be running (its first clip starts as it is built) or over: keep showing that
    const wasDone = this.state === 'done';
    const playing = this.state === 'playing' && this.pos >= 0 ? this.tape[this.pos] : -1;
    this.tape = tapeOrder(indices, this.clips.length);
    this.buildStrip();
    this.state = 'loading';
    this.pos = -2;
    this.loops = 0;
    if (wasDone) this.done();
    else this.setClip(playing, this.progress);
  }

  /**
   * The clip the reel is playing (index into DebriefModel.clips) and how far into it (0..1). -1 = not started
   * (the tape rewinds). Cheap to call every frame: only a changed clip or a visible progress step touches the DOM.
   * A looping reel (it comes back to an earlier clip) simply starts the strip over.
   */
  setClip(index: number, progress01 = 0): void {
    this.progress = progress01;
    const pos = index >= 0 ? this.tape.indexOf(index) : -1;
    const state: ReelState = pos < 0 ? 'loading' : 'playing';
    if (pos !== this.pos || state !== this.state) {
      if (pos >= 0 && this.pos >= 0 && pos < this.pos) this.loops++;
      this.pos = pos;
      this.state = state;
      const playing = pos >= 0 ? this.tape[pos] : -1;
      this.clipItems.forEach((li, k) => li.classList.toggle('is-on', k === playing));
      this.segs.forEach((s, k) => { s.classList.toggle('is-on', k === pos); s.classList.toggle('is-past', pos >= 0 && k < pos); });
      this.segFills.forEach((f, k) => { if (k !== pos) f.style.transform = `scaleX(${pos >= 0 && k < pos ? 1 : 0})`; });
      this.step = -1;
      this.paintCaption();
    }
    if (pos < 0) return;
    const p = progress01 > 0 ? (progress01 < 1 ? Math.round(progress01 * this.steps) : this.steps) : 0;
    if (p !== this.step) {
      this.step = p;
      this.segFills[pos].style.transform = `scaleX(${(p / this.steps).toFixed(4)})`;
      this.strip.setAttribute('aria-valuenow', (pos + p / this.steps).toFixed(2));
    }
  }

  /** The reel is over: every segment full, the caption says so, the skip button goes. */
  done(): void {
    this.state = 'done';
    this.pos = -1;
    this.clipItems.forEach((li) => li.classList.remove('is-on'));
    this.segs.forEach((s) => { s.classList.remove('is-on'); s.classList.add('is-past'); });
    this.segFills.forEach((f) => { f.style.transform = 'scaleX(1)'; });
    this.paintCaption();
  }

  /** index = the clip playing (index into DebriefModel.clips, -1 none); pos = its place on the tape; loops = wraps */
  get reelState(): { state: ReelState; index: number; pos: number; count: number; loops: number } {
    return { state: this.state, index: this.pos >= 0 ? this.tape[this.pos] : -1, pos: this.pos, count: this.tape.length, loops: this.loops };
  }

  /** strip segments for the clips on the tape (sized by their running time) and the numbers in the clip index */
  private buildStrip(): void {
    this.strip.textContent = '';
    this.segs = [];
    this.segFills = [];
    this.strip.setAttribute('aria-valuemax', String(this.tape.length));
    segmentFractions(this.tape.map((i) => this.clips[i])).forEach((f, k) => {
      const fill = el('i');
      const seg = el('div.es-reel-seg', { style: `flex:${f.toFixed(4)} 1 0`, 'data-clip': this.tape[k] }, fill);
      this.segs.push(seg);
      this.segFills.push(fill);
      this.strip.append(seg);
    });
    this.clipItems.forEach((li, i) => {
      const k = this.tape.indexOf(i);
      li.classList.toggle('is-offtape', k < 0);
      setText(this.clipNums[i], k < 0 ? '·' : String(k + 1));
    });
  }

  private paintCaption(): void {
    if (this.skipBtn) this.skipBtn.hidden = this.state !== 'playing';
    if (this.state === 'playing') {
      const i = this.tape[this.pos];
      const c = this.clips[i];
      const text = reelCaption(c, this.pos, this.tape.length, this.names.get(c.player) ?? c.player);
      setText(this.caption, text);
      this.caption.title = text; // a long name ends in an ellipsis: the whole caption on hover
      this.caption.classList.remove('is-idle');
      return;
    }
    setText(this.caption, t(this.state === 'done' ? 'ui.reel.done' : 'ui.reel.loading'));
    this.caption.title = '';
    this.caption.classList.add('is-idle');
  }
}
