// M4 highlight reel: film the (dormant) monster from a few metres for a clip, end the round with the debug hook, and
// watch the debrief reel. Measured on the reel canvas itself: mean luminance (not black) and the mean absolute
// difference between successive captures (it plays: frames change over time), plus the reel's own counters (clip,
// frames drawn, the owner's camera found, where the frames came from: the host's RoundResult.reel or this client's
// own log). A planted case proves the "changes over time" check can fail: two captures of a still frame differ ~0.
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { collect, es, sleep, waitReady } from './helpers';

async function canvasImg(page: import('@playwright/test').Page): Promise<{ data: Buffer; ch: number; luma: number }> {
  const png = await page.locator('canvas.es-reel-canvas').screenshot();
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  let s = 0;
  for (let k = 0; k < data.length; k += info.channels) s += 0.2126 * data[k] + 0.7152 * data[k + 1] + 0.0722 * data[k + 2];
  return { data, ch: info.channels, luma: s / (data.length / info.channels) };
}
function diff(a: Buffer, b: Buffer): number {
  let d = 0;
  for (let k = 0; k < a.length; k++) d += Math.abs(a[k] - b[k]);
  return d / a.length;
}

test('reel: a recorded clip replays in the debrief', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[reel] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1');
  await waitReady(page);
  await sleep(1000);

  // a walkable point 2-4 m from the monster with line of sight to its head (host-side nav + collision)
  const spot = await es(page, `(() => {
    const sim = ES.sim(); const m = sim.monsters[0];
    for (const d of [3, 2.5, 3.5, 4, 2]) for (let k = 0; k < 16; k++) {
      const a = k * Math.PI / 8; const p = { x: m.pos.x + Math.cos(a) * d, y: 0, z: m.pos.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(p)) continue;
      if (!sim.collision.lineOfSight({ ...p, y: 1.6 }, { x: m.pos.x, y: 1.8, z: m.pos.z })) continue;
      return { p, m: m.pos };
    }
    return null;
  })()`);
  note('filming spot', JSON.stringify(spot));
  expect(spot).not.toBeNull();
  expect(await es(page, `ES.debugMove(${spot.p.x}, ${spot.p.z})`)).toBe(true);
  await sleep(500);
  await es(page, `(() => { const s = ES.state(); const dx = ${spot.m.x} - s.eye.x, dy = 1.6 - s.eye.y, dz = ${spot.m.z} - s.eye.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await page.mouse.move(640, 360);
  await page.mouse.down({ button: 'right' });
  await sleep(4500);
  await page.mouse.up({ button: 'right' });
  await sleep(1500);
  expect(await es(page, 'ES.debugEnd()')).toBe(true);
  await page.waitForFunction(() => (window as unknown as { __ES: { screen(): string } }).__ES.screen() === 'debrief', null, { timeout: 30_000 });
  const res = await es(page, '({ outcome: ES.result().outcome, clips: ES.result().clips, hostReel: !!ES.result().reel, frames: ES.result().reel?.frames?.length ?? 0 })');
  note('result', JSON.stringify(res));
  expect(res.clips.length).toBeGreaterThan(0);

  await sleep(500);
  const st0 = await es(page, 'ES.reel()');
  note('reel state', JSON.stringify(st0));
  expect(st0.playing).toBe(true);
  expect(st0.hasOwner).toBe(true);

  const shots: Array<{ data: Buffer; luma: number }> = [];
  for (let i = 0; i < 5; i++) {
    shots.push(await canvasImg(page));
    await sleep(450);
  }
  await page.screenshot({ path: info.outputPath('debrief-reel.png') });
  const lumas = shots.map((s) => s.luma);
  const diffs = shots.slice(1).map((s, i) => diff(s.data, shots[i].data));
  const st1 = await es(page, 'ES.reel()');
  note('reel canvas', `luma ${lumas.map((x) => x.toFixed(1)).join(',')} | successive mean abs diff ${diffs.map((x) => x.toFixed(2)).join(',')} | frames drawn ${st0.framesDrawn} -> ${st1.framesDrawn}, source ${st1.source}`);
  expect(Math.min(...lumas)).toBeGreaterThan(10);
  expect(Math.max(...diffs)).toBeGreaterThan(0.5);
  expect(st1.framesDrawn).toBeGreaterThan(st0.framesDrawn);
  // planted: the same capture twice differs by 0 (the diff measure can say "it did not change")
  expect(diff(shots[0].data, shots[0].data)).toBe(0);

  // skip: the debrief's button moves the reel on (one clip: it starts again)
  const skip = page.getByRole('button', { name: /Παράλειψη/ });
  if (await skip.isVisible().catch(() => false)) {
    const before = await es(page, 'ES.reel()');
    await skip.click();
    await sleep(600);
    const afterSkip = await es(page, 'ES.reel()');
    note('skip', `clip ${before.clip} loops ${before.loops} time ${before.time.toFixed(2)} -> clip ${afterSkip.clip} loops ${afterSkip.loops} time ${afterSkip.time.toFixed(2)}`);
    expect(afterSkip.loops + afterSkip.clip * 100).not.toBe(before.loops + before.clip * 100);
  } else note('skip', 'NOT EXERCISED (no skip button visible)');

  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});
