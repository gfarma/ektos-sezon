// Photosensitivity bounds of every flicker (owner: render; DECISIONS 18, WCAG 2.3.1 general flash threshold).
// render/flicker.ts puts every brightness change of every flicker (fixtures, flashlights, the camcorder's low battery)
// on ONE shared slot grid (render.json lights.flicker.grid). The flash limit then follows from the numbers alone:
//   - rampS in [0.03, 0.06]: every change is a ramp, never a cut;
//   - jitterS + blinkS[1] + rampS < slotS: a slot's changes end inside the slot;
//   - 2 x slotS - jitterS + blinkS[0] > 1: three blinking slots never fit in one second (<= 5 changes = 2.5 flashes);
//   - blinkS[0] > rampS: a blink reaches its depth before it turns back;
//   - offRampS in [rampS, 0.4] and jitterS + offRampS < slotS: a power cut / power back (a fixture's 'off') fades, and
//     the fade ends inside its slot (personality changes are latched on the grid: flicker.ts FlickerLatch);
//   - flashlight.switchRampS in [0.03, 0.06]: switching a lamp on or off is a ramp, never a one-frame cut;
// and every personality (lights.flicker.flicker / dying, flashlight.flicker, post.camcorder.batteryFlicker):
//   - low > 0 (dim, never black; the camcorder picture >= 0.3), humDepth < 0.1 (a ripple is never a flash),
//     blinkDepth inside [0, 1], probabilities inside [0, 1].
// flicker.test.ts measures the WCAG count on the functions; the game probe measures it on screen.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'render: flicker numbers keep every flash source at or under 3 flashes per second, never black';

function checkCfg(r) {
  const v = [];
  let n = 0;
  const g = r?.lights?.flicker?.grid;
  if (!g) return { checked: 0, violations: ['render.json lights.flicker.grid missing'] };
  n++;
  if (!(g.rampS >= 0.03 && g.rampS <= 0.06)) v.push(`grid.rampS ${g.rampS} not in [0.03, 0.06] (smooth 30-60 ms ramps)`);
  if (!(g.jitterS + g.blinkS[1] + g.rampS < g.slotS)) v.push(`grid: jitterS + blinkS[1] + rampS = ${(g.jitterS + g.blinkS[1] + g.rampS).toFixed(3)} >= slotS ${g.slotS} (a slot's changes spill into the next)`);
  if (!(2 * g.slotS - g.jitterS + g.blinkS[0] > 1)) v.push(`grid: 2 x slotS - jitterS + blinkS[0] = ${(2 * g.slotS - g.jitterS + g.blinkS[0]).toFixed(3)} <= 1 (three blinks fit in one second: > 2.5 flashes)`);
  if (!(g.blinkS[0] > g.rampS)) v.push(`grid: blinkS[0] ${g.blinkS[0]} <= rampS ${g.rampS}`);
  if (!(g.offRampS >= g.rampS && g.offRampS <= 0.4)) v.push(`grid.offRampS ${g.offRampS} not in [rampS, 0.4] (a power cut must fade, never cut to black)`);
  if (!(g.jitterS + g.offRampS < g.slotS)) v.push(`grid: jitterS + offRampS = ${(g.jitterS + g.offRampS).toFixed(3)} >= slotS ${g.slotS} (a power fade spills into the next slot)`);
  n++;
  const sw = r.flashlight?.switchRampS;
  if (!(sw >= 0.03 && sw <= 0.06)) v.push(`flashlight.switchRampS ${sw} not in [0.03, 0.06] (switching a lamp is a ramp, never a cut)`);
  const cfgs = [
    ['lights.flicker.flicker', r.lights.flicker.flicker, 0.1],
    ['lights.flicker.dying', r.lights.flicker.dying, 0.05],
    ['flashlight.flicker', r.flashlight?.flicker, 0.1],
    ['post.camcorder.batteryFlicker', r.post?.camcorder?.batteryFlicker, 0.3],
  ];
  for (const [id, c, minLow] of cfgs) {
    n++;
    if (!c) { v.push(`${id} missing`); continue; }
    if (!(c.low >= minLow && c.low < 1)) v.push(`${id}.low ${c.low} not in [${minLow}, 1) (dim, never black)`);
    if (!(c.humDepth >= 0 && c.humDepth < 0.1)) v.push(`${id}.humDepth ${c.humDepth} not in [0, 0.1) (a ripple must stay under a flash)`);
    if (!(Array.isArray(c.blinkDepth) && c.blinkDepth[0] >= 0 && c.blinkDepth[1] <= 1 && c.blinkDepth[0] <= c.blinkDepth[1])) v.push(`${id}.blinkDepth ${JSON.stringify(c.blinkDepth)} not a range inside [0, 1]`);
    for (const k of ['pTroubled', 'pOut', 'pBlink']) if (!(c[k] >= 0 && c[k] <= 1)) v.push(`${id}.${k} ${c[k]} not in [0, 1]`);
    if (!(c.episodeS >= g.slotS)) v.push(`${id}.episodeS ${c.episodeS} shorter than a slot`);
  }
  return { checked: n, violations: v };
}

export function run() {
  const r = JSON.parse(readFileSync(join(process.cwd(), 'src', 'render', 'render.json'), 'utf8'));
  return checkCfg(r);
}

export function selftest() {
  const r = JSON.parse(readFileSync(join(process.cwd(), 'src', 'render', 'render.json'), 'utf8'));
  // the wave-3 shape: fast cells, black outs
  r.lights.flicker.grid = { ...r.lights.flicker.grid, slotS: 0.32, jitterS: 0.1, rampS: 0, offRampS: 0 };
  r.flashlight.switchRampS = 0;
  r.lights.flicker.flicker = { ...r.lights.flicker.flicker, low: 0 };
  return checkCfg(r);
}
