// Small front-view figure of a survivor in an outfit (unlocks.json colours + parts). Lobby cards, profile picker,
// unlocks screen. Parts are a table (name -> drawing), so a new part is one entry, not a branch.
import { svg } from './dom';
import { outfitDef, type OutfitColours } from '../persist/unlocks';

const DEFAULT_SKIN = '#d9a47e';

type PartDraw = (c: Required<OutfitColours>) => SVGElement[];

/** Drawn behind the body. */
const BACK_PARTS: Record<string, PartDraw> = {
  hood: (c) => [svg('ellipse', { cx: 30, cy: 24, rx: 14, ry: 15, fill: c.jacket })],
  backpack: (c) => [svg('rect', { x: 12, y: 36, width: 36, height: 30, rx: 5, fill: shade(c.accent, -0.35) })],
};

/** Drawn over the body. */
const FRONT_PARTS: Record<string, PartDraw> = {
  backpack: (c) => [
    svg('path', { d: 'M21 35 L22 62 M39 35 L38 62', stroke: c.accent, 'stroke-width': 3, 'stroke-linecap': 'round', fill: 'none' }),
  ],
  scarf: (c) => [
    svg('rect', { x: 22, y: 31, width: 16, height: 6, rx: 3, fill: c.accent }),
    svg('rect', { x: 32, y: 34, width: 5, height: 14, rx: 2, fill: c.accent }),
  ],
  beanie: (c) => [
    svg('path', { d: 'M19.5 21 C19.5 9 40.5 9 40.5 21 Z', fill: c.accent }),
    svg('rect', { x: 19, y: 18, width: 22, height: 4.5, rx: 2, fill: shade(c.accent, -0.25) }),
  ],
  cap: (c) => [
    svg('path', { d: 'M20 19 C20 9 40 9 40 19 Z', fill: c.accent }),
    svg('rect', { x: 17, y: 17.5, width: 17, height: 3.5, rx: 1.5, fill: shade(c.accent, -0.3) }),
  ],
  hood: (c) => [svg('path', { d: 'M17 26 C17 8 43 8 43 26 L40 26 C40 13 20 13 20 26 Z', fill: c.jacket })],
};

/** Darken (amount < 0) or lighten a #rrggbb colour. */
export function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const out = amount < 0 ? v * (1 + amount) : v + (255 - v) * amount;
    return Math.max(0, Math.min(255, Math.round(out)));
  });
  return `#${ch.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function outfitFigure(outfitId: string, opts: { muted?: boolean } = {}): SVGSVGElement {
  const def = outfitDef(outfitId);
  const c: Required<OutfitColours> = { skin: DEFAULT_SKIN, ...def.colours } as Required<OutfitColours>;
  const root = svg('svg', { viewBox: '0 0 60 120', class: `es-figure${opts.muted ? ' is-muted' : ''}`, 'aria-hidden': 'true' });
  const add = (els: SVGElement[]) => els.forEach((e) => root.appendChild(e));
  for (const p of def.parts) if (BACK_PARTS[p]) add(BACK_PARTS[p](c));
  // legs and shoes
  add([
    svg('rect', { x: 20.5, y: 68, width: 8.5, height: 43, rx: 2, fill: c.pants }),
    svg('rect', { x: 31, y: 68, width: 8.5, height: 43, rx: 2, fill: c.pants }),
    svg('rect', { x: 18.5, y: 109, width: 11, height: 6, rx: 2.5, fill: c.shoes }),
    svg('rect', { x: 30.5, y: 109, width: 11, height: 6, rx: 2.5, fill: c.shoes }),
  ]);
  // arms, hands, torso, neck, head, hair
  add([
    svg('rect', { x: 10, y: 35, width: 8, height: 34, rx: 4, fill: shade(c.jacket, -0.12) }),
    svg('rect', { x: 42, y: 35, width: 8, height: 34, rx: 4, fill: shade(c.jacket, -0.12) }),
    svg('circle', { cx: 14, cy: 71, r: 3.6, fill: c.skin }),
    svg('circle', { cx: 46, cy: 71, r: 3.6, fill: c.skin }),
    svg('rect', { x: 26, y: 27, width: 8, height: 8, fill: shade(c.skin, -0.15) }),
    svg('path', { d: 'M16 40 C16 34 20 32 26 32 L34 32 C40 32 44 34 44 40 L43 72 L17 72 Z', fill: c.jacket }),
    svg('rect', { x: 29.2, y: 33, width: 1.6, height: 38, fill: c.accent, opacity: 0.85 }),
    svg('rect', { x: 17, y: 66, width: 26, height: 5, fill: shade(c.jacket, -0.2) }),
    svg('circle', { cx: 30, cy: 20, r: 10, fill: c.skin }),
    svg('path', { d: 'M20 19 C20 8 40 8 40 19 C37 14 33 13 30 13 C26 13 22 15 20 19 Z', fill: c.hair }),
  ]);
  for (const p of def.parts) if (FRONT_PARTS[p]) add(FRONT_PARTS[p](c));
  return root;
}
