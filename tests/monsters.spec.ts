// M5 monsters on the survivor side, measured in the real renderer: each kind stands ~3 m in front of the player and
// is then moved out of the level (host Sim position); the frame WITH the body is compared with the frame WITHOUT it
// (mean abs difference over the body's part of the screen), once with the naked eye and once through the raised
// camcorder. The noise floor is two frames without the body. monsters.json visibleTo decides what must be seen:
// 'all' = a body in both views, 'camcorder' (the Lady at the Pool) = a body ONLY in the camcorder; the naked-eye
// difference must stay at the noise floor. The kinds seen by the eye are the planted opposite: they prove the
// measure does detect a body. Director scares are off (?nodirector=1): a fixture dying between the two frames of a
// pair would read as a body. The monster-proximity distortion (BRIEF: proximity distorts the image, every monster,
// the Lady included: a tell by design) is held at 0 through ES.proximity(0) so the pair differs by the body alone;
// measured without it, the Lady's naked-eye pair differed by 16.8 (noise 3.2) from the glitch bands alone.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, meanDiff, shot, sleep, waitReady, type Img } from './helpers';

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { height: number; visibleTo: string; count: number; sounds: Record<string, string> }>;
const monstersSounds = Object.fromEntries(Object.entries(monsters).map(([k, m]) => [k, m.sounds]));
const KINDS = ['clerk', 'mannequins', 'pool_lady', 'guest214'] as const;
/** a body adds at least this much (0..255 mean abs diff over the box) above the noise floor */
const SEEN = 3;

/** crop a box (fractions) out of an image */
function crop(img: Img, x0: number, y0: number, x1: number, y1: number): Img {
  const X0 = Math.floor(img.w * x0), X1 = Math.floor(img.w * x1), Y0 = Math.floor(img.h * y0), Y1 = Math.floor(img.h * y1);
  const w = X1 - X0, h = Y1 - Y0;
  const data = Buffer.alloc(w * h * img.ch);
  for (let y = 0; y < h; y++) img.data.copy(data, y * w * img.ch, ((Y0 + y) * img.w + X0) * img.ch, ((Y0 + y) * img.w + X1) * img.ch);
  return { w, h, ch: img.ch, data };
}
// the body stands at the centre of the view (the camera looks at its chest): a box around it, below the toasts
const box = (img: Img) => crop(img, 0.38, 0.2, 0.62, 0.95);

async function placeMonster(page: Page, at: { x: number; z: number } | null): Promise<void> {
  // inside the Sim's own step, like every change (the dormant brain does not move it back)
  await es(page, `(() => { const m = ES.sim().monsters[0]; m.pos = ${at ? `{ x: ${at.x}, y: 0, z: ${at.z} }` : '{ x: -60, y: 0, z: -60 }'}; return true; })()`);
  await sleep(900); // snapshot + interpolation delay + a few frames
}

for (const kind of KINDS) {
  test(`monster ${kind}: seen by the eye / the camcorder as monsters.json visibleTo='${monsters[kind].visibleTo}'`, async ({ page }, info) => {
    const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[monsters ${kind}] ${type}: ${description}`); };
    const log = collect(page);
    await page.goto(`/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&monster=${kind}`);
    await waitReady(page);
    await sleep(1000);
    expect(await es(page, 'ES.proximity(0)')).toBe(0);
    const st = await es(page, 'ES.state()');
    const kinds = (st.monsters as Array<{ kind: string }>).map((m) => m.kind);
    note('bodies', `${kinds.join(',')} (monsters.json count ${monsters[kind].count})`);
    expect(kinds.length).toBe(monsters[kind].count);

    const home = await es(page, 'ES.sim().monsters[0].pos');
    const chest = monsters[kind].height * 0.6;
    const spot = await es(page, `(() => {
      const sim = ES.sim(); const m = ${JSON.stringify(home)};
      // in front of the body first (its facing: yaw 0 looks toward -Z), then further round: a body seen from the front
      const yaw = sim.monsters[0].yaw; const a0 = Math.atan2(-Math.cos(yaw), -Math.sin(yaw));
      for (const d of [3, 2.6, 3.4, 2.2]) for (let n = 0; n < 24; n++) {
        const k = n % 2 ? (n + 1) / 2 : -n / 2; const a = a0 + k * Math.PI / 12; const p = { x: m.x + Math.cos(a) * d, y: 0, z: m.z + Math.sin(a) * d };
        if (!sim.nav.isWalkable(p) || sim.collision.overlapsCapsule(p, 0.3, 1.75)) continue;
        if (!sim.collision.lineOfSight({ ...p, y: 1.62 }, { x: m.x, y: ${chest}, z: m.z })) continue;
        if (!sim.collision.lineOfSight({ ...p, y: 1.62 }, { x: m.x, y: 0.2, z: m.z })) continue;
        return p;
      }
      return null;
    })()`);
    note('viewing spot', `${JSON.stringify(spot)} -> body at ${JSON.stringify(home)}`);
    expect(spot).not.toBeNull();
    // the body turns to face the viewer (host Sim, as a dormant body stands): it is seen from the front, not edge-on
    await es(page, `(() => { const m = ES.sim().monsters[0]; const dx = ${spot.x} - m.pos.x, dz = ${spot.z} - m.pos.z; m.yaw = Math.atan2(-dx, -dz); if (typeof m.headWorld === 'number') { m.headWorld = m.yaw; m.headTarget = m.yaw; } return true; })()`);
    expect(await es(page, `ES.debugMove(${spot.x}, ${spot.z})`)).toBe(true);
    await sleep(500);
    await es(page, `(() => { const e = ES.state().eye; const dx = ${home.x} - e.x, dy = ${chest} - e.y, dz = ${home.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
    await sleep(500);

    // body: the smaller of the two with/without pairs (a body must show in both); bodyMax: the larger (a body that must
    // NOT be seen may not show in either)
    const measure = async (label: string): Promise<{ body: number; bodyMax: number; noise: number }> => {
      const a1 = box(await shot(page));
      await page.screenshot({ path: info.outputPath(`${kind}-${label}-with.png`) });
      await placeMonster(page, null);
      const b1 = box(await shot(page));
      await sleep(300);
      const b2 = box(await shot(page));
      await page.screenshot({ path: info.outputPath(`${kind}-${label}-without.png`) });
      await placeMonster(page, home);
      const a2 = box(await shot(page));
      const noise = meanDiff(b1, b2);
      const body = Math.min(meanDiff(a1, b1), meanDiff(a2, b2));
      const bodyMax = Math.max(meanDiff(a1, b1), meanDiff(a2, b2));
      note(label, `with/without diff ${body.toFixed(2)} (pairs ${meanDiff(a1, b1).toFixed(2)}, ${meanDiff(a2, b2).toFixed(2)}), noise floor ${noise.toFixed(2)}, mode ${await es(page, 'ES.state().camMode')}`);
      return { body, bodyMax, noise };
    };

    const eye = await measure('eye');
    const canvas = await page.locator('canvas').first().boundingBox();
    await page.mouse.move((canvas?.x ?? 0) + (canvas?.width ?? 1280) / 2, (canvas?.y ?? 0) + (canvas?.height ?? 720) / 2);
    await page.mouse.down({ button: 'right' });
    await sleep(1000);
    expect(await es(page, 'ES.state().camMode')).toBe('camcorder');
    const cam = await measure('camcorder');
    await page.mouse.up({ button: 'right' });

    const camOnly = monsters[kind].visibleTo === 'camcorder';
    expect(cam.body - cam.noise, 'the body is seen through the camcorder').toBeGreaterThan(SEEN);
    if (camOnly) expect(eye.bodyMax - eye.noise, 'a camcorder-only body is NOT seen by the naked eye (in either pair)').toBeLessThan(1);
    else expect(eye.body - eye.noise, 'the body is seen by the naked eye').toBeGreaterThan(SEEN);

    note('console errors', String(log.errors.length));
    for (const e of log.errors) console.log('  ' + e);
    expect(log.errors).toEqual([]);
  });
}

// The Lady at the Pool gives herself away to the eye only through what she leaves and what is heard: once she walks
// (after the arrival phase), wet footprints land on the floor (render DecalPool, scare kind 'wet_print'), never below
// it and not floating over it, and her steps play her own wet step (monsters.json sounds.step). Counted from the
// client: prints drawn, the heights the Sim sent before any clamp (lowest and highest), the sound ids the page played.
// Planted: a print sent 0.3 m under the floor shows in the same measure.
test('monster pool_lady: wet footprints on the floor, wet steps by ear', async ({ page }, info) => {
  test.setTimeout(240_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[lady] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nocatch=1&nodirector=1&monster=pool_lady');
  await waitReady(page);
  await page.evaluate(() => {
    const w = window as unknown as { __played: string[]; __app: { audio: { play(id: string, o?: unknown): unknown } } };
    w.__played = [];
    const a = w.__app.audio;
    const orig = a.play.bind(a);
    a.play = (id: string, o?: unknown) => { w.__played.push(id); return orig(id, o); };
  });
  const before = await es(page, 'ES.fx()');
  note('before she wakes', JSON.stringify(before));
  expect(before.wetPrints).toBe(0);
  await page.waitForFunction(() => ((window as unknown as { __ES: { fx(): { wetPrints: number } } }).__ES.fx().wetPrints ?? 0) >= 4, null, { timeout: 150_000, polling: 500 });
  const fx = await es(page, 'ES.fx()');
  const lady = await es(page, 'ES.monster()');
  note('prints', `${fx.wetPrints} received, ${fx.decals} drawn, sent y ${fx.printSent.min} .. ${fx.printSent.max} (drawn lowest ${fx.printMinY}), last ${JSON.stringify(fx.lastPrint)}; the Lady at ${JSON.stringify(lady?.snap?.pos)} pose ${lady?.snap?.pose}`);
  expect(fx.decals).toBeGreaterThan(0);
  // on the floor (y 0 where she walks): not under it, not floating over it
  const onFloor = (r: { min: number; max: number }) => r.min >= -0.01 && r.max <= 0.05;
  expect(onFloor(fx.printSent), `prints sent at y ${fx.printSent.min} .. ${fx.printSent.max}`).toBe(true);
  // look at the newest print from 1.5 m (the eye sees the prints, not her)
  const p = fx.lastPrint;
  const spot = await es(page, `(() => { const sim = ES.sim(); const t = ${JSON.stringify(p)};
    for (const d of [1.5, 2, 1.2, 2.5]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const q = { x: t.x + Math.cos(a) * d, y: 0, z: t.z + Math.sin(a) * d };
      if (sim.nav.isWalkable(q) && !sim.collision.overlapsCapsule(q, 0.3, 1.75) && sim.collision.lineOfSight({ ...q, y: 1.62 }, { x: t.x, y: 0.05, z: t.z })) return q; }
    return null; })()`);
  if (spot) {
    await es(page, `ES.debugMove(${spot.x}, ${spot.z})`);
    await sleep(400);
    await es(page, `(() => { const e = ES.state().eye; const dx = ${p.x} - e.x, dy = 0 - e.y, dz = ${p.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
    await sleep(600);
    await page.screenshot({ path: info.outputPath('lady-prints.png') });
  }
  const played = await page.evaluate(() => (window as unknown as { __played: string[] }).__played);
  // planted: one print sent 0.3 m under the floor through the client's own event path is caught by the same check
  await page.evaluate((q) => {
    const g = (window as unknown as { __app: { game: { handleEvent(ev: unknown): void } } }).__app.game;
    g.handleEvent({ e: 'scare', kind: 'wet_print', pos: { x: q.x, y: -0.3, z: q.z }, params: { yaw: 0, side: 1 } });
  }, p);
  const planted = (await es(page, 'ES.fx()')).printSent;
  note('planted print', `sent y ${planted.min} .. ${planted.max} -> on the floor ${onFloor(planted)}`);
  expect(onFloor(planted)).toBe(false);
  const step = monstersSounds.pool_lady.step;
  const steps = played.filter((id) => id === step).length;
  note('heard', `${steps} x '${step}' among ${played.length} sounds played`);
  expect(steps).toBeGreaterThan(0);
  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});

// The Guest in 214 passes as a survivor: it holds a lit flashlight like them (one of the pool's free remote lights).
// Measured with the viewer's own flashlight off: the frame with the Guest's light on vs off (the client's light
// switched off by hand), against two frames with it off (noise floor).
test('monster guest214: its flashlight lights the floor like a survivor\'s', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[guest-beam] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&monster=guest214');
  await waitReady(page);
  await sleep(1000);
  expect(await es(page, 'ES.proximity(0)')).toBe(0);
  const idx = await es(page, `window.__app.game.currentRound.monsters.get('m1').flashIdx`);
  note('light', `remote light ${idx}`);
  expect(idx).toBeGreaterThanOrEqual(0);
  const spot = await es(page, `(() => { const sim = ES.sim(); const m = sim.monsters[0].pos;
    for (const d of [4, 3.5, 4.5, 3]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const p = { x: m.x + Math.cos(a) * d, y: 0, z: m.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(p) || sim.collision.overlapsCapsule(p, 0.3, 1.75)) continue;
      if (!sim.collision.lineOfSight({ ...p, y: 1.6 }, { x: m.x, y: 0.2, z: m.z })) continue;
      return { p, m }; }
    return null; })()`);
  expect(spot).not.toBeNull();
  await es(page, `(() => { const m = ES.sim().monsters[0]; const dx = ${spot.p.x} - m.pos.x, dz = ${spot.p.z} - m.pos.z; m.yaw = Math.atan2(-dx, -dz); if (typeof m.headWorld === 'number') { m.headWorld = m.yaw; m.headTarget = m.yaw; } })()`);
  await es(page, `ES.debugMove(${spot.p.x}, ${spot.p.z})`);
  await sleep(500);
  const mid = { x: (spot.p.x + spot.m.x) / 2, z: (spot.p.z + spot.m.z) / 2 };
  await es(page, `(() => { const e = ES.state().eye; const dx = ${mid.x} - e.x, dz = ${mid.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(-e.y, Math.hypot(dx, dz))); })()`);
  await page.keyboard.press('KeyF'); // the viewer's own flashlight off
  await sleep(800);
  expect(await es(page, 'ES.state().flashOn')).toBe(false);
  const on1 = await shot(page);
  await page.screenshot({ path: info.outputPath('guest-beam-on.png') });
  const setLight = (on: boolean) => es(page, `(() => { const r = window.__app.game.currentRound; const m = r.monsters.get('m1');
    if (${on}) { m.flashIdx = ${idx}; } else { m.flashIdx = -1; r.lights.remote(${idx}).setOn(false); } })()`);
  await setLight(false);
  await sleep(500);
  const off1 = await shot(page);
  await page.screenshot({ path: info.outputPath('guest-beam-off.png') });
  await sleep(300);
  const off2 = await shot(page);
  await setLight(true);
  await sleep(500);
  const on2 = await shot(page);
  const beam = Math.min(meanDiff(on1, off1), meanDiff(on2, off2)), noise = meanDiff(off1, off2);
  note('beam', `on/off diff ${beam.toFixed(2)} (pairs ${meanDiff(on1, off1).toFixed(2)}, ${meanDiff(on2, off2).toFixed(2)}), noise floor ${noise.toFixed(2)}`);
  expect(beam - noise).toBeGreaterThan(1);
  expect(log.errors).toEqual([]);
});

// The Clerk's sting when it starts chasing YOU (monsters.json sounds.spot): once when the chase on the local player
// begins, not again while it goes on (client.json monsterCues.spot cooldownS). The player stands 3 m in front of the
// Clerk after the arrival (?nocatch=1: the chase never ends in a catch); before that, while it patrols, no sting.
test('monster clerk: the spot sting when it starts chasing you', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[spot] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nocatch=1&nodirector=1');
  await waitReady(page);
  await page.evaluate(() => {
    const w = window as unknown as { __played: string[]; __app: { audio: { play(id: string, o?: unknown): unknown } } };
    w.__played = [];
    const a = w.__app.audio;
    const orig = a.play.bind(a);
    a.play = (id: string, o?: unknown) => { w.__played.push(id); return orig(id, o); };
  });
  await page.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 40_000, polling: 250 });
  const spot = monstersSounds.clerk.spot;
  const before = await es(page, `({ stings: ES.state().stats.spotStings, ai: window.__app.game.currentRound.monsters.get('m1').snap?.ai })`);
  const at = await es(page, `(() => { const sim = ES.sim(); const m = sim.monsters[0];
    for (const d of [3, 4, 2.5, 5]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const p = { x: m.pos.x + Math.cos(a) * d, y: 0, z: m.pos.z + Math.sin(a) * d };
      if (sim.nav.isWalkable(p) && !sim.collision.overlapsCapsule(p, 0.3, 1.75) && sim.collision.lineOfSight({ ...p, y: 1.6 }, { x: m.pos.x, y: 1.8, z: m.pos.z })) {
        const dx = p.x - m.pos.x, dz = p.z - m.pos.z; m.yaw = Math.atan2(-dx, -dz); if (typeof m.headWorld === 'number') { m.headWorld = m.yaw; m.headTarget = m.yaw; }
        return p; } }
    return null; })()`);
  expect(at).not.toBeNull();
  await es(page, `ES.debugMove(${at.x}, ${at.z})`);
  const chased = await page.waitForFunction(() => {
    const s = (window as unknown as { __app: { game: { currentRound: { monsters: Map<string, { snap: { ai: string; targetId: string | null } | null }> } } } }).__app.game.currentRound.monsters.get('m1')?.snap;
    return !!s && s.ai === 'chase' && s.targetId === 'p1';
  }, null, { timeout: 30_000, polling: 100 }).then(() => true, () => false);
  await sleep(500);
  const first = await es(page, 'ES.state().stats.spotStings');
  await sleep(3000);
  const later = await es(page, `({ stings: ES.state().stats.spotStings, ai: window.__app.game.currentRound.monsters.get('m1').snap?.ai })`);
  const played = (await page.evaluate(() => (window as unknown as { __played: string[] }).__played)).filter((id) => id === spot).length;
  note('sting', `before (ai ${before.ai}) ${before.stings}; chase on p1 ${chased}; right after ${first}; 3 s later ${later.stings} (ai ${later.ai}); '${spot}' played ${played} x`);
  expect(before.stings).toBe(0);
  expect(chased, 'the Clerk never chased the player (test setup)').toBe(true);
  expect(first).toBe(1);
  expect(later.stings).toBe(1);
  expect(played).toBe(1);
  expect(log.errors).toEqual([]);
});
