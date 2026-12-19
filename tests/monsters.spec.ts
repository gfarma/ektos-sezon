// M5 monsters on the survivor side, measured in the real renderer: each kind stands ~3 m in front of the player and
// is then moved out of the level (host Sim position); the frame WITH the body is compared with the frame WITHOUT it
// (mean abs difference over the body's part of the screen), once with the naked eye and once through the raised
// camcorder. The noise floor is two frames without the body. monsters.json visibleTo decides what must be seen:
// 'all' = a body in both views, 'camcorder' (the Lady at the Pool) = a body ONLY in the camcorder; the naked-eye
// difference must stay at the noise floor. The kinds seen by the eye are the planted opposite: they prove the
// measure does detect a body. Director scares are off (?nodirector=1): a fixture dying between the two frames of a
// pair would read as a body; so is first-round help (?nohelp=1: wave 4, a hint line that came up between the two
// camcorder frames put the block noise floor at 43). The monster-proximity distortion (BRIEF: proximity distorts the
// image, every monster, the Lady included: a tell by design) is held at 0 through ES.proximity(0) so the pair differs by the body alone;
// measured without it, the Lady's naked-eye pair differed by 16.8 (noise 3.2) from the glitch bands alone.
// Every frame of a measure is taken under the same lighting as its first one: the fixtures of the level flicker on their
// own (a dying tube's stutter, LightPool slot intensities), and a tube that dipped between the 'with' and the 'without'
// frame read as a body. Measured on seed 1234 before this rule: the Lady's pair 1.31-1.55 (noise 0.04) exactly when one
// pool slot went 2.6 -> 0 between the two frames, 0.05-0.12 whenever the slots matched; the noise pair alone reached
// 1.54 the same way. The measures hold the level's flicker clock still (ES.holdLights: the fixtures, the tubes'
// emissive and the beams' haze keep one moment; everything else runs), and as a guard
// lit() reads the pool's fixture slots right before and after the screenshot; a frame is kept only
// when both equal the reference (the flashlight and the camcorder IR, which dim slowly with their batteries, are left
// out: with the IR in the reference a camcorder measure never matched again).
// Through the camcorder the gate is a grain-proof measure (blockDiff): the night-vision grain differs in every frame, so
// the mean over the box carries a noise floor of 2-4 that a small pale body barely clears (run 8: a Mannequin, white
// on a pale wall, 6.57 against a floor of 3.96; the gate of 3 above the floor failed with the body plainly on screen).
// Block means of 8x8 pixels average the grain out and keep the body; the mean of the top decile of block differences
// is the body's part of the box however small it is. The naked eye keeps the mean over the box (no grain: noise 0.0x).
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, meanDiff, shot, sleep, waitReady, type Img } from './helpers';

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { height: number; visibleTo: string; count: number; sounds: Record<string, string> }>;
const monstersSounds = Object.fromEntries(Object.entries(monsters).map(([k, m]) => [k, m.sounds]));
const clientCfg = JSON.parse(readFileSync('src/config/client.json', 'utf8')) as {
  monsterCues: { spot: { ais: string[] } }; danger: { heartbeat: { id: string; beats: number; holdS: number; bpm: number[] } };
};
const KINDS = ['clerk', 'mannequins', 'pool_lady', 'guest214'] as const;
/** a body adds at least this much (0..255 mean abs diff over the box) above the noise floor */
const SEEN = 3;
/** camcorder gate (blockDiff, 0..255): a body adds at least this much above the noise floor, and the floor itself (two
 *  frames without the body: grain and the rolling static, 4-9.5 measured) stays under it, so grain alone never passes.
 *  Measured bodies 45-143 (the Mannequin, white on a pale wall, the least). */
const SEEN_BLOCK = 20;
const BLOCK_PX = 8;
const BLOCK_TOP = 0.9;

/** Grain-proof difference: the images as BLOCK_PX x BLOCK_PX block means, then the mean of the top (1 - q) share of the
 *  block differences (mean abs over RGB). */
function blockDiff(a: Img, b: Img, k = BLOCK_PX, q = BLOCK_TOP): number {
  expect(a.w).toBe(b.w);
  expect(a.h).toBe(b.h);
  const bw = Math.floor(a.w / k), bh = Math.floor(a.h / k);
  const d: number[] = [];
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let dr = 0, dg = 0, db = 0;
    for (let y = 0; y < k; y++) for (let x = 0; x < k; x++) {
      const i = ((by * k + y) * a.w + bx * k + x) * a.ch;
      dr += a.data[i] - b.data[i]; dg += a.data[i + 1] - b.data[i + 1]; db += a.data[i + 2] - b.data[i + 2];
    }
    d.push((Math.abs(dr) + Math.abs(dg) + Math.abs(db)) / (3 * k * k));
  }
  d.sort((x, y) => x - y);
  const top = d.slice(Math.floor(d.length * q));
  return top.reduce((t, x) => t + x, 0) / Math.max(1, top.length);
}

/** pixel-wise mean of same-sized images */
function average(list: Img[]): Img {
  const out = Buffer.alloc(list[0].data.length);
  for (let i = 0; i < out.length; i++) { let s = 0; for (const im of list) s += im.data[i]; out[i] = Math.round(s / list.length); }
  return { w: list[0].w, h: list[0].h, ch: list[0].ch, data: out };
}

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

/** The level's fixture lights as the pool serves them now (render LightPool slots 'PoolLight<i>'); the lights the
 *  player carries (flashlight, camcorder IR) dim slowly with their batteries and are left out. */
const lit = (page: Page): Promise<string> => page.evaluate(() => (window as unknown as { __app: { game: { currentRound: { lights: { lights(): Array<{ name: string; intensity: number }> } } } } })
  .__app.game.currentRound.lights.lights().filter((l) => l.name.startsWith('PoolLight')).map((l) => l.intensity.toFixed(3)).join(','));

/** A frame taken while the lighting is steady (same before and after) and, when given, equal to `ref`; tries counted. */
async function steadyShot(page: Page, ref: string | null, stats: { retries: number }, tries = 30): Promise<{ img: Img; lights: string } | null> {
  for (let n = 0; n < tries; n++) {
    const l0 = await lit(page);
    const img = await shot(page);
    const l1 = await lit(page);
    if (l0 === l1 && (ref === null || l0 === ref)) return { img, lights: l0 };
    stats.retries++;
    await sleep(60);
  }
  return null;
}

async function placeMonster(page: Page, at: { x: number; z: number } | null): Promise<void> {
  // inside the Sim's own step, like every change (the dormant brain does not move it back)
  await es(page, `(() => { const m = ES.sim().monsters[0]; m.pos = ${at ? `{ x: ${at.x}, y: 0, z: ${at.z} }` : '{ x: -60, y: 0, z: -60 }'}; return true; })()`);
  await sleep(900); // snapshot + interpolation delay + a few frames
}

for (const kind of KINDS) {
  test(`monster ${kind}: seen by the eye / the camcorder as monsters.json visibleTo='${monsters[kind].visibleTo}'`, async ({ page }, info) => {
    const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[monsters ${kind}] ${type}: ${description}`); };
    const log = collect(page);
    await page.goto(`/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&nohelp=1&monster=${kind}`);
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
    // a reference caught in a state the lighting does not come back to (a slot mid-fade, a tube's buzz level) cannot be
    // matched: after 30 tries the whole measure starts over with a new reference (at most 4 times)
    const measureOnce = async (label: string, stats: { retries: number; restarts: number }, n: number): Promise<Img[] | null> => {
      // n captures under the same lighting averaged into one frame: the camcorder's grain changes every frame and two
      // single frames of it differ by ~3-6 on their own (run 4: a Mannequin seen 8.04 against a noise floor of 5.29)
      const take = async (ref: string | null): Promise<{ img: Img; lights: string } | null> => {
        const shots: Img[] = [];
        let lights = ref;
        for (let k = 0; k < n; k++) {
          const s1 = await steadyShot(page, lights, stats);
          if (!s1) return null;
          lights = s1.lights;
          shots.push(box(s1.img));
          if (k + 1 < n) await sleep(80);
        }
        return { img: average(shots), lights: lights! };
      };
      const first = await take(null);
      if (!first) return null;
      await page.screenshot({ path: info.outputPath(`${kind}-${label}-with.png`) });
      await placeMonster(page, null);
      const b1 = await take(first.lights);
      await sleep(300);
      const b2 = b1 && await take(first.lights);
      await page.screenshot({ path: info.outputPath(`${kind}-${label}-without.png`) });
      await placeMonster(page, home);
      const a2 = b2 && await take(first.lights);
      return a2 && b1 && b2 ? [first.img, b1.img, b2.img, a2.img] : null;
    };
    const measure = async (label: string, n: number): Promise<{ body: number; bodyMax: number; noise: number; blockBody: number; blockNoise: number }> => {
      const stats = { retries: 0, restarts: 0 };
      let imgs = await measureOnce(label, stats, n);
      while (!imgs && stats.restarts < 4) { stats.restarts++; imgs = await measureOnce(label, stats, n); }
      if (!imgs) throw new Error(`${label}: the lighting never held still long enough for a with/without pair (${stats.restarts} restarts)`);
      const [a1, b1, b2, a2] = imgs;
      const noise = meanDiff(b1, b2);
      const body = Math.min(meanDiff(a1, b1), meanDiff(a2, b2));
      const bodyMax = Math.max(meanDiff(a1, b1), meanDiff(a2, b2));
      const blockNoise = blockDiff(b1, b2);
      const blockBody = Math.min(blockDiff(a1, b1), blockDiff(a2, b2));
      note(label, `with/without diff ${body.toFixed(2)} (pairs ${meanDiff(a1, b1).toFixed(2)}, ${meanDiff(a2, b2).toFixed(2)}), noise floor ${noise.toFixed(2)}; block measure ${blockBody.toFixed(2)} (pairs ${blockDiff(a1, b1).toFixed(2)}, ${blockDiff(a2, b2).toFixed(2)}), noise floor ${blockNoise.toFixed(2)}; mode ${await es(page, 'ES.state().camMode')}; frames retaken for a light change ${stats.retries}, measures restarted ${stats.restarts}, ${n} captures averaged per frame`);
      return { body, bodyMax, noise, blockBody, blockNoise };
    };

    // the level's own flicker (dying tubes) is held still for the measures: it is not the body (see lit() above)
    expect(typeof (await es(page, 'ES.holdLights(true)'))).toBe('number');
    const eye = await measure('eye', 1);
    const canvas = await page.locator('canvas').first().boundingBox();
    await page.mouse.move((canvas?.x ?? 0) + (canvas?.width ?? 1280) / 2, (canvas?.y ?? 0) + (canvas?.height ?? 720) / 2);
    await page.mouse.down({ button: 'right' });
    await sleep(1000);
    expect(await es(page, 'ES.state().camMode')).toBe('camcorder');
    const cam = await measure('camcorder', 3);
    await page.mouse.up({ button: 'right' });

    const camOnly = monsters[kind].visibleTo === 'camcorder';
    expect(cam.blockNoise, 'the camcorder noise floor (grain) alone stays under the gate').toBeLessThan(SEEN_BLOCK);
    expect(cam.blockBody - cam.blockNoise, 'the body is seen through the camcorder').toBeGreaterThan(SEEN_BLOCK);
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
  await page.goto('/?autostart=solo&quality=low&seed=1234&nocatch=1&nodirector=1&nohelp=1&monster=pool_lady');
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
  // by ear: her steps carry client.json monsterAudio.maxDistM; she may patrol far from the player by now (wave 4: she
  // no longer hunts from the start), so the listener stands where she walks for a few seconds
  const near = await es(page, `(() => { const sim = ES.sim(); const m = sim.monsters[0];
    for (const d of [3, 4, 2.5, 5, 6]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const q = { x: m.pos.x + Math.cos(a) * d, y: 0, z: m.pos.z + Math.sin(a) * d };
      if (sim.nav.isWalkable(q) && !sim.collision.overlapsCapsule(q, 0.3, 1.75)) return q; }
    return null; })()`);
  if (near) { await es(page, `ES.debugMove(${near.x}, ${near.z})`); await sleep(3500); }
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
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&nohelp=1&monster=guest214');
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
    const w = window as unknown as { __played: string[]; __beats: number[]; __app: { audio: { play(id: string, o?: { when?: number }): unknown; context: { currentTime: number } } } };
    w.__played = []; w.__beats = [];
    const a = w.__app.audio;
    const orig = a.play.bind(a);
    // every heartbeat, at the context time it sounds (the ambience schedules ahead: 'when')
    a.play = (id: string, o?: { when?: number }) => { w.__played.push(id); if (id === 'heartbeat') w.__beats.push(o?.when ?? a.context.currentTime); return orig(id, o); };
  });
  if (process.env.ES_PLANT === 'heartbeat') {
    // planted: the first wave-4 cue, a heartbeat of the client's own on top of the ambience's (review: doubled beats)
    await page.evaluate((hb) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const g = (window as any).__app.game; const sp = g.spotted.bind(g);
      g.spotted = (r: { scheduled: unknown[]; spotT: number }, kind: string) => {
        const was = r.spotT; sp(r, kind); if (was > 0) return;
        let at = 0;
        for (let i = 0; i < hb.beats; i++) { const f = i / (hb.beats - 1); r.scheduled.push({ t: at, kind: 'sound', id: hb.id, pos: null, bus: 'sfx', volume: 0.8 }); at += 60 / (hb.bpm[0] + (hb.bpm[1] - hb.bpm[0]) * f); }
      };
    }, clientCfg.danger.heartbeat);
  }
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
  // spotted (DECISIONS 17): its ai on the player in client.json monsterCues.spot.ais (the stalk before the chase, or the
  // chase), or the Sim's 'spotted' scare: whichever comes first starts the cue
  const chased = await page.waitForFunction((ais) => {
    const s = (window as unknown as { __app: { game: { currentRound: { monsters: Map<string, { snap: { ai: string; targetId: string | null } | null }> } } } }).__app.game.currentRound.monsters.get('m1')?.snap;
    return !!s && ais.includes(s.ai) && s.targetId === 'p1';
  }, clientCfg.monsterCues.spot.ais, { timeout: 30_000, polling: 100 }).then(() => true, () => false);
  await sleep(500);
  const t0 = await es<number>(page, 'window.__app.audio.context.currentTime');
  const first = await es(page, '({ stings: ES.state().stats.spotStings, heartbeats: ES.state().stats.heartbeatCues, vignettes: ES.state().stats.vignettes, ai: window.__app.game.currentRound.monsters.get("m1").snap?.ai })');
  await sleep(4000);
  const later = await es(page, `({ stings: ES.state().stats.spotStings, heartbeats: ES.state().stats.heartbeatCues, vignettes: ES.state().stats.vignettes, ai: window.__app.game.currentRound.monsters.get('m1').snap?.ai })`);
  const ids = await page.evaluate(() => (window as unknown as { __played: string[] }).__played);
  const played = ids.filter((id) => id === spot).length;
  // the heartbeats of the spot window (from the sting to holdS after), one heart: never two beats closer than a beat at
  // 140 bpm (the ambience's own goes to 132; review: a second heart on top gave beats 0.07-0.47 s apart)
  const beatTimes = (await page.evaluate(() => (window as unknown as { __beats: number[] }).__beats)).filter((x) => x >= t0 - 0.6 && x <= t0 + clientCfg.danger.heartbeat.holdS).sort((a, b) => a - b);
  const gaps = beatTimes.slice(1).map((x, i) => x - beatTimes[i]);
  const minGap = gaps.length ? Math.min(...gaps) : Infinity;
  note('sting', `before (ai ${before.ai}) ${before.stings}; spotted ${chased}; right after ${JSON.stringify(first)}; 4 s later ${JSON.stringify(later)}; '${spot}' played ${played} x; heartbeats in the spot window ${beatTimes.length}, gaps ${gaps.map((g) => g.toFixed(3)).join(' ')} (min ${minGap.toFixed(3)} s)`);
  expect(before.stings).toBe(0);
  expect(chased, 'the Clerk never went for the player (test setup)').toBe(true);
  expect(first.stings).toBe(1);
  expect(first.vignettes, 'the vignette pulse comes with the sting').toBe(1);
  expect(later.stings, 'no second sting while it goes on').toBe(1);
  expect(played).toBe(1);
  // the heartbeat: one cue, the ambience's heart beating fast (holdS at ~123 bpm: 6-7 beats), and only one heart
  expect(later.heartbeats).toBe(1);
  expect(beatTimes.length, 'the heart beats in the spot window').toBeGreaterThanOrEqual(4);
  expect(minGap, 'one heart: no doubled beats').toBeGreaterThan(60 / 140);
  expect(log.errors).toEqual([]);
});

// First-round help, the chase line (playtest: a chased player did not know E hides them): chased by the Clerk next to a
// hiding place, the line «E για να κρυφτείς» comes up at once, even over the control card (it saves a life). The player
// stands at a hide spot's exit, the Clerk is put a few metres away facing them (?nocatch=1: the chase never ends in a
// catch). Planted opposite: the same chase far from any hiding place - no line.
test('first-round help: chased next to a hiding place, the hide line', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hide hint] ${type}: ${description}`); };
  const log = collect(page);
  const far = process.env.ES_PLANT === 'hidehint';
  await page.goto('/?autostart=solo&quality=low&seed=1234&nocatch=1&nodirector=1');
  await waitReady(page);
  await page.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 40_000, polling: 250 });
  // a hide spot's exit (planted: the walkable spot farthest from every hide spot), and a place 3-4 m off it the Clerk can
  // see it from
  const setup = await es(page, `(() => { const r = window.__app.game.currentRound; const sim = ES.sim(); const hides = [...r.hideDefs.values()];
    const ok = (p) => sim.nav.isWalkable(p) && !sim.collision.overlapsCapsule(p, 0.3, 1.75);
    const cands = ${far} ? r.layout.cells.filter((c) => c.zone !== 'void').map((c) => ({ x: (c.cx + 0.5) * 2.5, y: 0, z: (c.cz + 0.5) * 2.5 })).filter(ok)
      .map((p) => ({ ...p, d: Math.min(...hides.map((h) => Math.hypot(h.exit.x - p.x, h.exit.z - p.z))) })).sort((a, b) => b.d - a.d).slice(0, 12)
      : hides.map((h) => ({ x: h.exit.x, y: 0, z: h.exit.z, d: 0 })).filter(ok);
    for (const p of cands) for (const d of [3.5, 3, 4]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const m = { x: p.x + Math.cos(a) * d, y: 0, z: p.z + Math.sin(a) * d };
      if (ok(m) && sim.collision.lineOfSight({ ...m, y: 1.8 }, { ...p, y: 1.6 })) return { me: p, mon: m, hideDist: p.d }; }
    return null; })()`);
  expect(setup, 'a hide spot with room for the Clerk').not.toBeNull();
  await es(page, `ES.debugMove(${setup.me.x}, ${setup.me.z})`);
  await es(page, `(() => { const m = ES.sim().monsters[0]; m.pos = { x: ${setup.mon.x}, y: 0, z: ${setup.mon.z} }; const dx = ${setup.me.x} - m.pos.x, dz = ${setup.me.z} - m.pos.z; m.yaw = Math.atan2(-dx, -dz); if (typeof m.headWorld === 'number') { m.headWorld = m.yaw; m.headTarget = m.yaw; } })()`);
  const t0 = Date.now();
  let chasedAt: number | null = null, hinted = false;
  while (Date.now() - t0 < 25_000) {
    const s = await es(page, `(() => { const r = window.__app.game.currentRound; const m = r.latest.monsters[0]; const p = ES.state().pos; return { ai: m.ai, target: m.targetId, hints: ES.state().stats.hints, d: Math.hypot(m.pos.x - p.x, m.pos.z - p.z) }; })()`);
    // keep facing it, standing where we were put (the chase comes to us)
    await es(page, `(() => { const r = window.__app.game.currentRound; const m = r.latest.monsters[0]; const p = ES.state().pos; ES.setLook(Math.atan2(-(m.pos.x - p.x), -(m.pos.z - p.z)), 0); })()`);
    if (chasedAt === null && ['stalk', 'chase'].includes(s.ai) && s.target === 'p1') chasedAt = Date.now();
    if (s.hints.includes('hide')) { hinted = true; break; }
    if (chasedAt !== null && Date.now() - chasedAt > 6000) break;
    await sleep(150);
  }
  const text = hinted ? await page.locator('.es-help-hint').first().innerText().catch(() => '') : '';
  await page.screenshot({ path: info.outputPath(far ? 'hide-hint-planted-far.png' : 'hide-hint.png') });
  note('chase', `${far ? 'planted: far from hiding places' : 'at a hide spot exit'} ${JSON.stringify(setup.me)} (nearest hide exit ${Number(setup.hideDist).toFixed(1)} m); chased ${chasedAt !== null} (${chasedAt !== null ? ((chasedAt - t0) / 1000).toFixed(1) : '-'} s); hide line ${hinted}: "${text.replace(/\s+/g, ' ')}"; seen ${JSON.stringify(await es(page, 'ES.state().stats.hints'))}`);
  expect(chasedAt, 'the Clerk went for the player (test setup)').not.toBeNull();
  expect(hinted, 'the hide line while chased next to a hiding place').toBe(true);
  expect(text).toContain('E');
  expect(log.errors).toEqual([]);
});

// No radar through walls (playtest: the static told where the monster was behind walls: Mannequins 0.13 at 6-10 m for
// minutes, the Lady 0.24 at 3-6 m; and it buried the monster when it was finally in view). The dormant Clerk is put at
// set distances from the player, once behind a wall and once in plain sight, and the proximity amount in force is read
// after it settles (render post.proximityNow). Planted opposite: wave 3's curve (nearM 1.5, farM 14, ^1.6, x0.4 without
// line of sight) on the same distances is printed next to it and goes over the cap.
test('monster proximity: a faint unease behind walls, never radar; it builds when seen', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[radar] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1');
  await waitReady(page);
  await sleep(1000);
  const old = (d: number, los: boolean) => Math.pow(Math.max(0, Math.min(1, 1 - (d - 1.5) / 12.5)), 1.6) * (los ? 1 : 0.4);
  const scan = () => es(page, `(() => { const s = ES.state(); const sim = ES.sim(); let wall = null, open = null;
    for (let k = 0; k < 72; k++) { const a = k * Math.PI / 36; const d = { x: -Math.sin(a), y: 0, z: -Math.cos(a) };
      const h = sim.collision.raycast(s.eye, d, 12); const dist = h ? h.dist : 12;
      if (h && (!wall || dist < wall.dist)) wall = { a, dist, d };
      if (!open || dist > open.dist) open = { a, dist, d }; }
    return { eye: s.eye, wall, open }; })()`);
  const place = async (dir: { x: number; z: number }, d: number) => {
    await es(page, `(() => { const m = ES.sim().monsters[0]; const e = ES.state().eye; m.pos = { x: e.x + ${dir.x} * ${d}, y: 0, z: e.z + ${dir.z} * ${d} }; })()`);
    await sleep(3500);
    return es(page, `(() => { const r = window.__app.game.currentRound; const m = r.latest.monsters[0]; const e = ES.state().eye;
      return { prox: r.post.proximityNow, los: r.collision.lineOfSight(e, { x: m.pos.x, y: 1.9, z: m.pos.z }), d: Math.hypot(m.pos.x - e.x, m.pos.z - e.z) }; })()`);
  };
  const rows: string[] = [];
  // in plain sight: along the longest free line from the spawn
  const g0 = await scan();
  expect(g0.open.dist, 'a free line of sight of 8 m or more (test setup)').toBeGreaterThanOrEqual(8.5);
  const seen: Array<[number, number]> = [];
  for (const d of [8, 4, 2.5]) {
    const m = await place(g0.open.d, d);
    rows.push(`seen ${m.d.toFixed(1)} m: ${m.prox.toFixed(3)} (los ${m.los}; wave-3 curve ${old(m.d, true).toFixed(3)})`);
    expect(m.los, 'in sight').toBe(true);
    seen.push([m.d, m.prox]);
  }
  await page.screenshot({ path: info.outputPath('seen-2.5m.png') });
  // behind a wall: stand 1.2 m from the nearest wall, the body goes beyond it along the same line
  const w = g0.wall;
  await es(page, `ES.debugMove(${g0.eye.x + w.d.x * (w.dist - 1.2)}, ${g0.eye.z + w.d.z * (w.dist - 1.2)})`);
  await sleep(500);
  const g1 = await scan();
  const dir = g1.wall.dist < 2 ? g1.wall : w;
  const behind: number[] = [];
  let nearest = Infinity;
  for (const d of [dir.dist + 0.6, 3, 4.5, 6, 8].filter((x) => x > dir.dist + 0.3)) {
    const m = await place(dir.d, d);
    rows.push(`behind ${m.d.toFixed(1)} m: ${m.prox.toFixed(3)} (los ${m.los}; wave-3 curve ${old(m.d, false).toFixed(3)})`);
    expect(m.los, 'the wall is between them').toBe(false);
    behind.push(m.prox);
    nearest = Math.min(nearest, m.d);
    if (m.d >= 4.5) expect(m.prox, `nothing through walls at ${m.d.toFixed(1)} m`).toBeLessThan(0.02);
  }
  note('proximity', rows.join(' | '));
  const cap = 0.15;
  expect(Math.max(...behind), 'behind a wall: a faint unease at most').toBeLessThanOrEqual(cap + 1e-6);
  expect(seen[0][1], 'seen at 8 m: nothing yet').toBeLessThan(0.02);
  expect(seen[2][1], 'seen at 2.5 m: it builds').toBeGreaterThan(0.3);
  // planted: the wave-3 curve would have shown more than the cap through the wall at its nearest point
  expect(old(nearest, false)).toBeGreaterThan(cap);
  expect(log.errors).toEqual([]);
});
