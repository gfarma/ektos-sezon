// Two fear beats that need the player's own eyes, so they are decided here and not in the Sim (nothing of the game
// changes, only what is heard and seen). Pure (unit-tested); numbers: client.json fearBeats.
//   - breath: it stands close behind you, unseen: one breath at your ear. You have to turn around.
//   - stutter: you have it in your beam, close, long enough to be sure of it: your flashlight falters.

export interface BeatsCfg {
  breath: { maxDistM: number; minDistM: number; behindCos: number; holdS: number; cooldownS: number };
  stutter: { maxDistM: number; aheadCos: number; holdS: number; cooldownS: number };
}

/** One body this frame: distance on the floor plan, cosine between the view's forward and the way to it, clear line. */
export interface BeatBody { id: string; distM: number; aheadCos: number; los: boolean; hunting: boolean }

export class FearBeats {
  private behind = 0;
  private stared = 0;
  private breathWait = 0;
  private stutterWait = 0;

  constructor(private readonly cfg: BeatsCfg) {}

  /** `can`: alive, in play, not hidden. Returns the body breathing at your ear and/or whether the beam falters. */
  update(dt: number, bodies: readonly BeatBody[], can: boolean, lightOn: boolean): { breath: string | null; stutter: boolean } {
    const out = { breath: null as string | null, stutter: false };
    this.breathWait = Math.max(0, this.breathWait - dt);
    this.stutterWait = Math.max(0, this.stutterWait - dt);
    const B = this.cfg.breath, S = this.cfg.stutter;
    // a chase is loud enough already, and through a wall neither beat may point at it
    const at = can ? bodies.filter((b) => b.los && !b.hunting) : [];
    const back = at.find((b) => b.distM <= B.maxDistM && b.distM >= B.minDistM && b.aheadCos <= B.behindCos);
    this.behind = back ? this.behind + dt : 0;
    if (back && this.behind >= B.holdS && this.breathWait === 0) {
      out.breath = back.id;
      this.breathWait = B.cooldownS;
      this.behind = 0;
    }
    const seen = lightOn && at.some((b) => b.distM <= S.maxDistM && b.aheadCos >= S.aheadCos);
    this.stared = seen ? this.stared + dt : 0;
    if (seen && this.stared >= S.holdS && this.stutterWait === 0) {
      out.stutter = true;
      this.stutterWait = S.cooldownS;
      this.stared = 0;
    }
    return out;
  }
}
