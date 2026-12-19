// M4 highlight reel: film the (dormant) monster from a few metres for a clip, end the round with the debug hook, and
// watch the debrief reel. Measured on the reel canvas itself: mean luminance (not black) and the mean absolute
// difference between successive captures (it plays: frames change over time), plus the reel's own counters (clip,
// frames drawn, the owner's camera found, where the frames came from: the host's RoundResult.reel or this client's
// own log). A planted case proves the "changes over time" check can fail: two captures of a still frame differ ~0.
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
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
  // a clip long enough to outlast the captures below on a loaded machine (measured: 5 canvas captures + 4 x 450 ms took
  // 4.9 s of a 5.8 s tape, and the tape ran out before the skip button was looked for)
  await sleep(7000);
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

  const skip = page.getByRole('button', { name: /Παράλειψη/ });
  await expect(skip, 'the debrief has no skip button while the reel plays').toBeVisible();

  // captures only while the tape plays (an ended tape shows its last frame: that is not "playing")
  const shots: Array<{ data: Buffer; luma: number }> = [];
  for (let i = 0; i < 5 && (await es(page, 'ES.reel().playing')); i++) {
    shots.push(await canvasImg(page));
    await sleep(300);
  }
  note('captures while playing', String(shots.length));
  expect(shots.length, 'the tape ended before three captures (NOT EXERCISED)').toBeGreaterThanOrEqual(3);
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

  // skip: the debrief's button moves the reel on to the next clip; after the last one the tape ends (client.json
  // reel.loop false): the reel stops drawing and the skip button goes away
  expect(await es(page, 'ES.reel().playing'), 'the tape ended before the skip button could be pressed (NOT EXERCISED)').toBe(true);
  for (let n = 0; n < 8 && (await es(page, 'ES.reel().playing')); n++) {
    const before = await es(page, 'ES.reel()');
    await skip.click();
    await sleep(500);
    const afterSkip = await es(page, 'ES.reel()');
    note('skip', `clip ${before.clip} (${before.time.toFixed(2)} s) of ${before.clips} -> ${afterSkip.playing ? `clip ${afterSkip.clip}` : 'end of tape'}`);
    if (afterSkip.playing) expect(afterSkip.clip).not.toBe(before.clip);
  }
  const end = await es(page, 'ES.reel()');
  expect(end.playing, 'the reel never ended').toBe(false);
  await expect(skip).toBeHidden();
  const drawnAtEnd = end.framesDrawn;
  await sleep(500);
  expect((await es(page, 'ES.reel()')).framesDrawn, 'an ended reel keeps drawing').toBe(drawnAtEnd);

  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});

// A clip filmed from INSIDE a hide spot replays from the spot's eye, as the Sim scored it (simcore camPose), not from
// a standing eye over the furniture: the reel tracks the round's 'hide' events (ReelEntityFrame has no hiddenIn).
// Measured: the live camera height while filming hidden, the reel camera height while that clip plays, the spot's
// eye. The spot is the one whose eye is farthest from the standing eye (1.62 m) that can film the monster's head
// (from under a desk the desk's edge hides a head closer than ~4.5 m: measured, legs only, no clip), so the planted
// opposite (the reel without hide tracking: owner feet + 1.62) is measurably wrong.
test('reel: a clip filmed from a hide spot replays from the spot', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[reel-hide] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1');
  await waitReady(page);
  await sleep(1000);
  const standEye = await es(page, 'ES.state().eye.y - ES.state().pos.y');

  // hide spots by how far their eye is from the standing eye; for each: hide, look straight out, need a walkable
  // point 2.5-4 m ahead the spot's eye sees (host collision), then the monster goes there facing the spot
  const spots = await es(page, `ES.level().hideSpots.map((h) => ({ id: h.id, kind: h.kind, eye: h.eye, exit: h.exit, d: Math.abs(h.eye.y - ${standEye}) })).sort((a, b) => b.d - a.d)`);
  let chosen: { id: string; kind: string; eye: { x: number; y: number; z: number }; at: { x: number; z: number } } | null = null;
  // the Sim films out of a hide spot from its opening (objectives.json rules.hideViewPortFrac of the way to the exit):
  // a spot is used only when the monster is in sight from there too, else the Sim scores no clip
  const portFrac = (JSON.parse(readFileSync('src/config/objectives.json', 'utf8')) as { rules: { hideViewPortFrac: number } }).rules.hideViewPortFrac;
  const rejected: string[] = [];
  for (const h of spots.slice(0, 30)) {
    if (h.d < 0.05) break;
    const ok = await es(page, `(() => { const sim = ES.sim(); const e = ${JSON.stringify(h.exit)}; return sim.nav.isWalkable(e); })()`);
    if (!ok) continue;
    await es(page, `ES.debugMove(${h.exit.x}, ${h.exit.z})`);
    await sleep(250);
    await es(page, `ES.action({ a: 'use', id: '${h.id}' })`);
    const hid = await page.waitForFunction((id) => (window as unknown as { __ES: { state(): { hiddenIn: string | null } } }).__ES.state().hiddenIn === id, h.id, { timeout: 3000 }).then(() => true, () => false);
    if (!hid) continue;
    await sleep(600); // the hide tween ends
    const at = await es(page, `(() => {
      const sim = ES.sim(); const r = window.__app.game.currentRound; const yaw = r.hideLook.yaw; const e = ${JSON.stringify(h.eye)}; const x = ${JSON.stringify(h.exit)};
      const port = { x: e.x + (x.x - e.x) * ${portFrac}, y: e.y, z: e.z + (x.z - e.z) * ${portFrac} };
      let why = 'no walkable point ahead';
      for (const d of [6, 5.5, 6.5, 5, 7, 4.5, 4, 3.5, 3]) {
        const q = { x: e.x - Math.sin(yaw) * d, y: 0, z: e.z - Math.cos(yaw) * d };
        if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.3, 1.8)) continue;
        const pts = [1.0, 1.75].map((y) => ({ x: q.x, y, z: q.z }));
        if (!pts.every((p) => sim.collision.lineOfSight(e, p))) { why = 'eye blocked'; continue; }
        if (!pts.every((p) => sim.collision.lineOfSight(port, p))) { why = 'opening blocked (Sim)'; continue; }
        return { q, why: '' };
      }
      return { q: null, why };
    })()`);
    if (at.q) { chosen = { id: h.id, kind: h.kind, eye: h.eye, at: at.q }; break; }
    rejected.push(`${h.id} ${h.kind} eye ${h.eye.y}: ${at.why}`);
    await es(page, `ES.action({ a: 'use', id: '${h.id}' })`); // out again, try the next spot
    await page.waitForFunction(() => (window as unknown as { __ES: { state(): { hiddenIn: string | null } } }).__ES.state().hiddenIn === null, null, { timeout: 3000 }).catch(() => undefined);
    await sleep(300);
  }
  note('spot', `${JSON.stringify(chosen)}; tried first: ${rejected.join(' | ') || 'none'}`);
  expect(chosen, 'no hide spot with a view out to film from').not.toBeNull();
  await es(page, `(() => { const m = ES.sim().monsters[0]; m.pos = { x: ${chosen!.at.x}, y: 0, z: ${chosen!.at.z} }; const dx = ${chosen!.eye.x} - m.pos.x, dz = ${chosen!.eye.z} - m.pos.z; m.yaw = Math.atan2(-dx, -dz); if (typeof m.headWorld === 'number') { m.headWorld = m.yaw; m.headTarget = m.yaw; } return true; })()`);
  await sleep(800);
  await page.mouse.move(640, 360);
  await page.mouse.down({ button: 'right' });
  await sleep(1500);
  const live = await es(page, '({ eye: ES.state().eye, hiddenIn: ES.state().hiddenIn, camMode: ES.state().camMode })');
  await page.screenshot({ path: info.outputPath('hidden-filming-live.png') });
  await sleep(3000);
  await page.mouse.up({ button: 'right' });
  await sleep(1500);
  note('live filming', `${JSON.stringify(live)} (spot eye y ${chosen!.eye.y}, standing eye ${standEye.toFixed(2)})`);
  expect(live.hiddenIn).toBe(chosen!.id);
  expect(await es(page, 'ES.debugEnd()')).toBe(true);
  await page.waitForFunction(() => (window as unknown as { __ES: { screen(): string } }).__ES.screen() === 'debrief', null, { timeout: 30_000 });
  const res = await es(page, '({ clips: ES.result().clips, hostReel: !!ES.result().reel, hideEvents: (ES.result().reel?.events ?? []).filter((e) => e.ev.e === "hide").length })');
  note('result', JSON.stringify(res));
  expect(res.clips.length, 'filming from the hide spot gave no clip').toBeGreaterThan(0);
  await sleep(600);
  const rl = await es(page, 'ES.reel()');
  note('reel while the clip plays', JSON.stringify(rl));
  await page.screenshot({ path: info.outputPath('hidden-filming-reel.png') });
  expect(rl.playing).toBe(true);
  expect(rl.ownerHiddenIn).toBe(chosen!.id);
  const dyLive = Math.abs(rl.cam.y - live.eye.y), dySpot = Math.abs(rl.cam.y - chosen!.eye.y);
  const planted = Math.abs(standEye - chosen!.eye.y); // the reel without hide tracking: feet (y 0) + standing eye
  note('heights', `reel cam y ${rl.cam.y} vs live ${live.eye.y} (dy ${dyLive.toFixed(3)}), vs spot eye ${chosen!.eye.y} (dy ${dySpot.toFixed(3)}); planted standing-eye reel would be off by ${planted.toFixed(3)} m`);
  expect(dySpot).toBeLessThan(0.01);
  expect(dyLive).toBeLessThan(0.05);
  expect(planted).toBeGreaterThan(0.05);
  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});
