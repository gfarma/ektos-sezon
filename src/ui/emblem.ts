// The hotel's halcyon (kingfisher) emblem: a perched bird over two lines of calm sea, inside a ring.
// Used on the main menu and as the brightness calibration symbol. Drawn in currentColor.
import { svg } from './dom';

// Upright perched kingfisher facing left: dagger beak, big head, eye and wing cut out (even-odd), short tail.
const BIRD =
  'M36 88 L82 76.5 C84 66 92 62 99 62 C110 62 118 70 118 82 C118 86 117 89 115 92 C128 102 138 116 141 131 L153 150 ' +
  'L145 154 L131 139 C120 141 106 138 97 130 C88 122 85 110 84 98 C83 94 83 91 82 89.5 Z ' +
  'M93 77 a3.2 3.2 0 1 0 0.01 0 Z ' +
  'M109 101 C124 106 135 118 138 129 C129 121 119 113 108 106 Z';
const WAVE = (y: number) => `M10 ${y} q10 -6 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0`;
let clipSeq = 0;

export function emblem(opts: { mode?: 'fill' | 'line'; title?: string } = {}): SVGSVGElement {
  const mode = opts.mode ?? 'fill';
  const root = svg('svg', { viewBox: '0 0 200 200', class: 'es-emblem', 'aria-hidden': opts.title ? 'false' : 'true', role: 'img' });
  if (opts.title) { const ti = svg('title'); ti.textContent = opts.title; root.appendChild(ti); }
  const sw = mode === 'fill' ? 7 : 3;
  root.appendChild(svg('circle', { cx: 100, cy: 100, r: 92, fill: 'none', stroke: 'currentColor', 'stroke-width': sw }));
  root.appendChild(svg('circle', { cx: 100, cy: 100, r: 84, fill: 'none', stroke: 'currentColor', 'stroke-width': mode === 'fill' ? 2.5 : 1 }));
  root.appendChild(svg('path', {
    d: BIRD, 'fill-rule': 'evenodd',
    fill: mode === 'fill' ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': mode === 'fill' ? 0 : 2.4, 'stroke-linejoin': 'round',
  }));
  // feet on the waterline
  root.appendChild(svg('path', { d: 'M110 138 L109 151 M119 140 L119 151', stroke: 'currentColor', 'stroke-width': mode === 'fill' ? 4 : 2.4, 'stroke-linecap': 'round', fill: 'none' }));
  const clipId = `es-emblem-clip-${++clipSeq}`;
  root.appendChild(svg('defs', {}, svg('clipPath', { id: clipId }, svg('circle', { cx: 100, cy: 100, r: 78 }))));
  const sea = svg('g', { 'clip-path': `url(#${clipId})` });
  for (const y of [158, 170]) sea.appendChild(svg('path', { d: WAVE(y), fill: 'none', stroke: 'currentColor', 'stroke-width': mode === 'fill' ? 5 : 2.4, 'stroke-linecap': 'round' }));
  root.appendChild(sea);
  return root;
}
