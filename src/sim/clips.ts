// Clip scoring (BRIEF §8). At tuning.clips.evalHz the Sim scores each raised camcorder's frame; consecutive scoring
// frames (gaps <= mergeGapS) form a clip, split at maxClipS. A clip's score is the time integral of its frame scores
// (score/s x s); clips under minScore are dropped. Top clips go to RoundResult (best first).
import type { ClipRef, PlayerId } from './types';
import { TUNING } from './params';

interface OpenClip { t0: number; t1: number; score: number; tags: Set<string> }

export class ClipRecorder {
  private open = new Map<PlayerId, OpenClip>();
  private done: ClipRef[] = [];
  private readonly frameS = 1 / TUNING.clips.evalHz;

  /** One evaluation frame for one player. score = 0 when the camcorder is down or nothing is in frame. */
  frame(pid: PlayerId, t: number, score: number, tags: readonly string[]): void {
    const c = this.open.get(pid);
    if (score > 0) {
      if (c && t - c.t1 <= TUNING.clips.mergeGapS + EPS && t - c.t0 < TUNING.clips.maxClipS - EPS) {
        c.t1 = t; c.score += score * this.frameS; for (const g of tags) c.tags.add(g);
      } else {
        if (c) this.close(pid, c);
        this.open.set(pid, { t0: Math.max(0, t - this.frameS), t1: t, score: score * this.frameS, tags: new Set(tags) });
      }
    } else if (c && t - c.t1 > TUNING.clips.mergeGapS + EPS) this.close(pid, c);
  }

  private close(pid: PlayerId, c: OpenClip): void {
    this.open.delete(pid);
    if (c.score >= TUNING.clips.minScore) {
      this.done.push({ player: pid, t0: round2(c.t0), t1: round2(c.t1), score: round2(c.score), tags: [...c.tags].sort() });
    }
  }

  /** Close everything still open and return all kept clips (unsorted, in closing order). */
  finish(): ClipRef[] {
    for (const pid of [...this.open.keys()].sort()) this.close(pid, this.open.get(pid)!);
    return this.done.slice();
  }

  clipsSoFar(): ClipRef[] { return this.done.slice(); }
}

/** Points a clip earns its owner (tuning.scoring.clip per score point; RoundResult points add these up, then round). */
export function clipPoints(c: Pick<ClipRef, 'score'>): number {
  return c.score * TUNING.scoring.clip;
}

export function topClips(all: ClipRef[], n = TUNING.scoring.topClips): ClipRef[] {
  return all.slice().sort((a, b) => b.score - a.score || a.t0 - b.t0 || (a.player < b.player ? -1 : 1)).slice(0, n);
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const EPS = 1e-6; // frame times are sums of 1/evalHz: compare with a tolerance
