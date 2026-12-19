// The HUD's round clock, told honestly (wave 4, playtest: "the timer snaps to a red 'the hotel is closing 0:00:00'
// after a catch, as if the time had run out"). When the round stops for this player (down, caught, out, escaped) or
// for everyone (all down, the round over) the clock freezes at the time that was really left and says why
// (HudModel.timerReason); the red closing face is only for a round that really ran out of time. Pure (unit-tested).
import type { PlayerLife, RoundPhase } from '../sim/types';
import type { TimerReason } from '../ui/models';
import { CLIENT } from './config';

export interface ClockInput {
  /** the round's phase now (snapshot, else the event model) */
  phase: RoundPhase;
  /** Snapshot.timeLeft now (seconds until the hotel closes) */
  timeLeft: number;
  /** the local player's life; null for the Hunt-mode monster player */
  life: PlayerLife | null;
  /** one survivor in the round (RoundStart.solo) */
  solo: boolean;
  /** the round is over here (roundEnd arrived, or phase 'ended') */
  ended: boolean;
  /** every survivor's life (snapshot), the local one included */
  survivors: ReadonlyArray<PlayerLife>;
}

export interface ClockOut {
  timeLeft: number;
  /** the phase the HUD draws: never 'ended' (it reads as the hotel closing) unless the time really ran out */
  phase: RoundPhase;
  reason: TimerReason | null;
}

const LIVE: ReadonlySet<RoundPhase> = new Set<RoundPhase>(['arrival', 'play', 'escape', 'closing']);

export class RoundClock {
  private frozen: { left: number; reason: TimerReason } | null = null;
  /** the last phase the round was really in (before 'ended') */
  private live: RoundPhase = 'arrival';

  reset(): void { this.frozen = null; this.live = 'arrival'; }

  update(i: ClockInput): ClockOut {
    if (LIVE.has(i.phase)) this.live = i.phase;
    const ended = i.ended || i.phase === 'ended';
    // the hotel closed on them: the time is up (the clock at roundClock.timeUpS or less: the last snapshot may come a
    // tick early), the red face is the truth. A catch, an escape or everyone down DURING the closing phase is not a
    // time-out: it keeps its reason and the time that was left (review: a last-second escape read as a failure)
    const timedOut = ended && this.live === 'closing' && i.timeLeft <= CLIENT.roundClock.timeUpS;
    const reason = timedOut ? null : RoundClock.reasonOf(i, ended);
    if (!reason) {
      this.frozen = null;
      if (timedOut) return { timeLeft: 0, phase: 'closing', reason: null };
      return { timeLeft: i.timeLeft, phase: i.phase === 'ended' ? this.live : i.phase, reason: null };
    }
    // freeze once, at the moment the clock stopped for this player; a round-level reason (everyone down, the round
    // over) takes the time at the moment the round stopped
    if (!this.frozen || (this.frozen.reason !== reason && (reason === 'all_down' || reason === 'ended'))) this.frozen = { left: Math.max(0, i.timeLeft), reason };
    else this.frozen.reason = reason;
    return { timeLeft: this.frozen.left, phase: this.live === 'closing' ? 'play' : this.live, reason };
  }

  static reasonOf(i: ClockInput, ended: boolean): TimerReason | null {
    const anyUp = i.survivors.some((l) => l === 'alive' || l === 'escaped');
    if (i.survivors.length > 0 && !anyUp && !(i.solo && i.life !== null)) return 'all_down';
    switch (i.life) {
      case 'downed': return i.solo ? 'caught' : 'downed';
      case 'spectator': return 'spectator';
      case 'escaped': return 'escaped';
      default: break;
    }
    return ended ? 'ended' : null;
  }
}
