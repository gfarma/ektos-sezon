// Frame statistics over a time window (not a frame count: headless runs at other rates). Every number travels with
// its sample count; a window with fewer than CLIENT.debug.frameStatsMinSamples frames is withheld (null), not returned
// with a warning (GAME.md §5 "the sample count travels with the number").
import { CLIENT } from '../client/config';

export interface FrameSample { t: number; ms: number; cpuMs: number; calls: number; triangles: number; programs: number }

export interface FrameStats {
  samples: number;
  windowS: number;
  meanMs: number;
  p95Ms: number;
  maxMs: number;
  /** frames longer than client.json debug.hitchMs (two 60 Hz intervals): stalls, counted apart from the mean */
  hitches: number;
  /** time spent in GameClient.frame() (JS + draw submission; the GPU part is in meanMs) */
  cpuMeanMs: number;
  cpuP95Ms: number;
  fps: number;
  calls: number;
  triangles: number;
  programs: number;
  programsMax: number;
}

export class FrameStatsLog {
  private buf: FrameSample[] = [];
  constructor(private keepS = 60) {}

  push(s: FrameSample): void {
    this.buf.push(s);
    const cut = s.t - this.keepS * 1000;
    let i = 0;
    while (i < this.buf.length && this.buf[i].t < cut) i++;
    if (i > 0) this.buf.splice(0, i);
  }

  clear(): void { this.buf = []; }

  /** Stats over the last windowS seconds (ms clock of the samples), or null with too few samples. */
  window(windowS: number, nowMs?: number, minSamples = CLIENT.debug.frameStatsMinSamples): FrameStats | null {
    const end = nowMs ?? (this.buf.length ? this.buf[this.buf.length - 1].t : 0);
    const xs = this.buf.filter((s) => s.t > end - windowS * 1000 && s.t <= end);
    if (xs.length < minSamples) return null;
    const ms = xs.map((s) => s.ms).sort((a, b) => a - b);
    const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
    const p95 = ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))];
    const avg = (f: (s: FrameSample) => number) => xs.reduce((a, s) => a + f(s), 0) / xs.length;
    const cpu = xs.map((s) => s.cpuMs).sort((a, b) => a - b);
    return {
      samples: xs.length,
      windowS,
      meanMs: mean,
      p95Ms: p95,
      maxMs: ms[ms.length - 1],
      hitches: ms.filter((x) => x > CLIENT.debug.hitchMs).length,
      cpuMeanMs: avg((s) => s.cpuMs),
      cpuP95Ms: cpu[Math.min(cpu.length - 1, Math.floor(cpu.length * 0.95))],
      fps: 1000 / mean,
      calls: avg((s) => s.calls),
      triangles: avg((s) => s.triangles),
      programs: xs[xs.length - 1].programs,
      programsMax: Math.max(...xs.map((s) => s.programs)),
    };
  }
}

/** On-screen FPS counter (?debug=1). */
export class FpsCounter {
  readonly el: HTMLDivElement;
  private acc = 0;
  private frames = 0;
  value = 0;

  constructor(parent: HTMLElement, visible = true) {
    this.el = document.createElement('div');
    this.el.id = 'es-fps';
    Object.assign(this.el.style, {
      position: 'fixed', top: '6px', right: '8px', font: '12px monospace', color: '#7f7', zIndex: '50',
      pointerEvents: 'none', textShadow: '0 0 2px #000', display: visible ? 'block' : 'none',
    } as Partial<CSSStyleDeclaration>);
    parent.appendChild(this.el);
  }

  tick(dt: number, extra = ''): void {
    this.acc += dt;
    this.frames++;
    if (this.acc >= CLIENT.debug.fpsUpdateS) {
      this.value = Math.round(this.frames / this.acc);
      this.el.textContent = `${this.value} fps${extra ? ' · ' + extra : ''}`;
      this.acc = 0;
      this.frames = 0;
    }
  }

  dispose(): void { this.el.remove(); }
}
