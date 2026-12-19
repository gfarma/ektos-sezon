// First-round help (wave 4, playtest: "nothing in the round tells you the controls"). WHEN to help is the client's
// call (the UI draws: UI.controlCard / UI.hint; persist remembers what a profile has seen): the control card once,
// when the player first has control of a round; then one contextual line the first time each situation happens
// (dark with the flashlight off, a shot to take, chased next to a hiding place) and the low-battery warning each
// round the battery gets low (DECISIONS 20: it warns, it is not a lesson). Pure (unit-tested); numbers in client.json
// help.
import { CLIENT } from './config';
import type { HintId } from '../ui/models';

const H = CLIENT.help;

/** What the round looks like this frame (the game works these out; the director only times them). */
export interface HelpInput {
  dt: number;
  /** the player has control: alive, input live, the round running, no catch, not the monster player */
  control: boolean;
  /** the control card is on screen (the UI's own clock) */
  cardUp: boolean;
  /** the view is dark: no working fixture lights the player's spot */
  dark: boolean;
  flashOn: boolean;
  /** the flashlight has battery left (F would light it): a dead lamp is the battery line's business, not "press F" */
  canLight: boolean;
  hidden: boolean;
  /** the round asks for a shot (not done yet) and shots count now (phase play/escape) */
  shotAsked: boolean;
  /** a monster hunts this player (its ai in help.chasedAis, its target the player) */
  chased: boolean;
  /** a hiding place within help.hideNearM */
  nearHide: boolean;
  /** the flashlight battery is low (the Sim's warning, or the battery under help.batteryLowBelow) */
  batteryLow: boolean;
}

export interface HelpStore { seen(id: string): boolean; mark(id: string): void }

export type HelpCommand = { k: 'card' } | { k: 'hint'; id: HintId };

/** progress.seen ids (persist): 'card', 'hint.<id>' */
export const CARD_SEEN = 'card';
export const hintSeenId = (id: HintId): string => `hint.${id}`;

/** Contextual hints in priority order (the chase first: it is the one that saves a life). */
const ORDER: readonly HintId[] = ['hide', 'flashlight', 'camcorder'];

export class HelpDirector {
  private cardAsked = false;
  /** seconds since the last line went up (card or hint): one at a time */
  private quietT = Infinity;
  private hold: Partial<Record<HintId, number>> = {};
  private batteryWarned = false;

  constructor(private store: HelpStore) {}

  /** At most one command per call. */
  update(i: HelpInput): HelpCommand | null {
    this.quietT += i.dt;
    if (i.cardUp) this.quietT = 0;
    if (!i.control) { this.hold = {}; return null; }
    // the card, the first time this profile has control of a round
    if (!this.cardAsked) {
      this.cardAsked = true;
      if (!this.store.seen(CARD_SEEN)) {
        this.store.mark(CARD_SEEN);
        this.quietT = 0;
        return { k: 'card' };
      }
    }
    // the low battery warns every round it happens (once a round), as soon as the card is gone
    if (i.batteryLow && !this.batteryWarned && !i.cardUp) {
      this.batteryWarned = true;
      this.quietT = 0;
      return { k: 'hint', id: 'battery_low' };
    }
    const on: Record<string, boolean> = {
      hide: i.chased && i.nearHide && !i.hidden,
      flashlight: i.dark && !i.flashOn && i.canLight && !i.hidden,
      camcorder: i.shotAsked && !i.hidden,
    };
    const holdS = H.holdS as Record<string, number>;
    for (const id of ORDER) {
      this.hold[id] = on[id] ? (this.hold[id] ?? 0) + i.dt : 0;
      if (!on[id] || this.store.seen(hintSeenId(id))) continue;
      if ((this.hold[id] ?? 0) < (holdS[id] ?? 0)) continue;
      // one line at a time, never over the card, except the chase: it cannot wait
      if (id !== 'hide' && (i.cardUp || this.quietT < H.gapS)) continue;
      this.store.mark(hintSeenId(id));
      this.quietT = 0;
      return { k: 'hint', id };
    }
    return null;
  }
}
