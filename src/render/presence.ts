// The lamps give it away: a lamp near the thing that walks the hotel sinks low and stays low while it is there, so the
// dark is seen coming down a corridor before it is. Pure (unit-tested): LightPool feeds it where those bodies are and
// puts the result on the fixture's flicker (flicker.ts setFixtureDim: the pool light, the tube's glow and its shaft).
// Photosensitivity: the level never moves faster than ratePerS and its ripple is under 10%: never a flash.
import RCFG from './render.json';

export type PresenceCfg = typeof RCFG.presence;

export class LampPresence {
  private readonly levels = new Map<number, number>();
  constructor(private readonly cfg: PresenceCfg = RCFG.presence) {}

  /** The brightness a lamp `distM` (on the floor plan) from the nearest such body heads for: 1 = untouched. */
  target(distM: number): number {
    const { radiusM, fullM, low } = this.cfg;
    if (!(distM < radiusM)) return 1;
    const x = Math.min(1, (radiusM - distM) / (radiusM - fullM));
    return 1 - (1 - low) * x * x * (3 - 2 * x);
  }

  /** One frame of one lamp (seed = its flicker seed). Returns the multiplier to draw it with. */
  step(seed: number, distM: number, dt: number, t: number): number {
    const want = this.target(distM);
    const cur = this.levels.get(seed) ?? 1;
    const max = this.cfg.ratePerS * Math.max(0, dt);
    const next = cur + Math.min(max, Math.max(-max, want - cur));
    this.levels.set(seed, next);
    // a slow, shallow uneasiness while something is near it
    const near = 1 - next;
    return next * (1 - near * this.cfg.wobbleDepth * (0.5 + 0.5 * Math.sin((t * this.cfg.wobbleHz + (seed % 97) / 97) * 2 * Math.PI)));
  }
}
