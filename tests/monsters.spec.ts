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

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { height: number; visibleTo: string; count: number }>;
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
const box = (img: Img) => crop(img, 0.3, 0.1, 0.7, 0.95);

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
      for (const d of [3, 2.6, 3.4, 2.2]) for (let k = 0; k < 24; k++) {
        const a = k * Math.PI / 12; const p = { x: m.x + Math.cos(a) * d, y: 0, z: m.z + Math.sin(a) * d };
        if (!sim.nav.isWalkable(p) || sim.collision.overlapsCapsule(p, 0.3, 1.75)) continue;
        if (!sim.collision.lineOfSight({ ...p, y: 1.62 }, { x: m.x, y: ${chest}, z: m.z })) continue;
        if (!sim.collision.lineOfSight({ ...p, y: 1.62 }, { x: m.x, y: 0.2, z: m.z })) continue;
        return p;
      }
      return null;
    })()`);
    note('viewing spot', `${JSON.stringify(spot)} -> body at ${JSON.stringify(home)}`);
    expect(spot).not.toBeNull();
    expect(await es(page, `ES.debugMove(${spot.x}, ${spot.z})`)).toBe(true);
    await sleep(500);
    await es(page, `(() => { const e = ES.state().eye; const dx = ${home.x} - e.x, dy = ${chest} - e.y, dz = ${home.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
    await sleep(500);

    const measure = async (label: string): Promise<{ body: number; noise: number }> => {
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
      note(label, `with/without diff ${body.toFixed(2)} (pairs ${meanDiff(a1, b1).toFixed(2)}, ${meanDiff(a2, b2).toFixed(2)}), noise floor ${noise.toFixed(2)}, mode ${await es(page, 'ES.state().camMode')}`);
      return { body, noise };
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
    if (camOnly) expect(eye.body - eye.noise, 'a camcorder-only body is NOT seen by the naked eye').toBeLessThan(1);
    else expect(eye.body - eye.noise, 'the body is seen by the naked eye').toBeGreaterThan(SEEN);

    note('console errors', String(log.errors.length));
    for (const e of log.errors) console.log('  ' + e);
    expect(log.errors).toEqual([]);
  });
}
