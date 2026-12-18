// Low preset, 1280x720, 20 s scripted walk (real key events; turning through the look hook because headless has no
// pointer lock). Reports mean/p95 frame ms, draw calls and triangles averaged over the same window, with the sample
// count and the GPU string. Frame-time gates only apply on a hardware GPU: on a software rasteriser (SwiftShader)
// the frame time is reported as NOT EXERCISED instead of passed or failed.
// The browser runs with vsync and the frame-rate limit off (playwright.config.ts PERF_ARGS): the frame interval is
// then what a frame costs (CPU + GPU), not the display's 16.67 ms. Checked: the walk's own frame rate is above the
// display's 60 Hz (with vsync on it cannot be: measured 59.55 fps, mean 16.79 ms, at the vsync interval); an empty
// page's rAF rate is only reported (about:blank ran at 52 Hz with vsync off while the game ran at 115 fps: not a
// usable instrument). Hitches (frames > client.json debug.hitchMs) are counted apart from the mean.
import { expect, test } from '@playwright/test';
import { collect, es, sleep, waitReady } from './helpers';

test('perf: Low preset 20 s walk', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[perf] ${type}: ${description}`); };
  const c = collect(page);
  // vsync off? an empty page's animation frames over 1 s (with vsync the display's ~60 Hz caps it)
  await page.goto('about:blank');
  const rafHz = await page.evaluate(() => new Promise<number>((res) => {
    let n = 0; const t0 = performance.now();
    const f = () => { n++; const t = performance.now() - t0; if (t < 1000) requestAnimationFrame(f); else res((n * 1000) / t); };
    requestAnimationFrame(f);
  }));
  note('empty page rAF', `${rafHz.toFixed(0)} Hz (reported only)`);
  await page.goto('/?autostart=solo&quality=low&seed=4242&nomonster=1');
  await waitReady(page);
  await sleep(2000); // first-frame warm-up, not measured
  const gpu = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    return gl ? String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'no webgl2';
  });
  note('gpu', gpu);
  const programs0 = (await es(page, 'ES.frameStats(1)')).programsNow;

  const p0 = await es(page, 'ES.state().pos');
  let path = 0;
  let last = p0;
  const t0 = Date.now();
  const keys = ['KeyW', 'KeyW', 'KeyA', 'KeyW', 'KeyD', 'KeyS'];
  let k = 0;
  while (Date.now() - t0 < 20_000) {
    const key = keys[k++ % keys.length];
    await page.keyboard.down(key);
    if (k % 3 === 0) await page.keyboard.down('ShiftLeft');
    for (let i = 0; i < 6; i++) {
      await es(page, 'ES.look(0.12, 0)');
      await sleep(250);
      const p = await es(page, 'ES.state().pos');
      path += Math.hypot(p.x - last.x, p.z - last.z);
      last = p;
    }
    await page.keyboard.up('ShiftLeft');
    await page.keyboard.up(key);
  }
  note('walk', `path ${path.toFixed(1)} m (from ${JSON.stringify(p0)} to ${JSON.stringify(last)})`);
  expect(path, 'the scripted walk did not move: frame numbers would be of a standing camera').toBeGreaterThan(10);
  const fs = await es(page, 'ES.frameStats(20)');
  const w = fs.window;
  note('window', JSON.stringify(fs));
  expect(w, 'frame stats withheld: too few samples').not.toBeNull();
  note('frame ms', `mean ${w.meanMs.toFixed(2)} p95 ${w.p95Ms.toFixed(2)} max ${w.maxMs.toFixed(1)} over ${w.samples} frames / ${w.windowS} s (${w.fps.toFixed(1)} fps), hitches > 33.4 ms: ${w.hitches}`);
  note('cpu', `GameClient.frame mean ${w.cpuMeanMs.toFixed(2)} ms p95 ${w.cpuP95Ms.toFixed(2)} ms`);
  note('level view', String(await es(page, 'window.__app.game.viewIsReal ? "real (src/level/view.ts)" : "GRAYBOX (src/level/view.ts missing)"')));
  note('renderer.info', `draw calls ${w.calls.toFixed(1)} triangles ${Math.round(w.triangles)} programs ${w.programs} (max ${w.programsMax}, at start ${programs0})`);
  expect(w.calls).toBeLessThanOrEqual(250);
  expect(w.triangles).toBeLessThanOrEqual(600_000);
  expect(w.programsMax, 'programs grew during the walk (material recompiles)').toBeLessThanOrEqual(programs0);
  if (/swiftshader|llvmpipe|software/i.test(gpu)) {
    note('frame time gate', 'NOT EXERCISED (software rasteriser)');
  } else {
    expect(w.fps, 'the walk ran at the display rate: vsync is still on and the mean is the display interval, not the cost').toBeGreaterThan(61);
    expect(w.meanMs).toBeLessThanOrEqual(16.7);
  }
  expect(c.errors).toEqual([]);
});

// Every floor: a shorter walk (10 s) on Low. Gated: programs do not grow, draw calls <= 250, triangles <= 600k.
// The frame time is REPORTED per floor (the 16.7 ms acceptance gate is the 20 s lobby walk above).
for (const floor of ['rooms', 'basement', 'pool', 'penthouse', 'finale']) {
  test(`perf: Low preset 10 s walk on floor ${floor}`, async ({ page }, info) => {
    const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[perf ${floor}] ${type}: ${description}`); };
    const c = collect(page);
    await page.goto(`/?autostart=solo&quality=low&seed=4242&nomonster=1&floor=${floor}`);
    await waitReady(page);
    await sleep(2000);
    const programs0 = (await es(page, 'ES.frameStats(1)')).programsNow;
    const t0 = Date.now();
    const keys = ['KeyW', 'KeyA', 'KeyW', 'KeyD', 'KeyS'];
    let k = 0, path = 0;
    let last = await es(page, 'ES.state().pos');
    while (Date.now() - t0 < 10_000) {
      const key = keys[k++ % keys.length];
      await page.keyboard.down(key);
      for (let i = 0; i < 5; i++) {
        await es(page, 'ES.look(0.15, 0)');
        await sleep(200);
        const p = await es(page, 'ES.state().pos');
        path += Math.hypot(p.x - last.x, p.z - last.z);
        last = p;
      }
      await page.keyboard.up(key);
    }
    const fs = await es(page, 'ES.frameStats(10)');
    const w = fs.window;
    expect(w, 'frame stats withheld: too few samples').not.toBeNull();
    note('walk', `path ${path.toFixed(1)} m`);
    note('frame ms', `mean ${w.meanMs.toFixed(2)} p95 ${w.p95Ms.toFixed(2)} max ${w.maxMs.toFixed(1)} over ${w.samples} frames / ${w.windowS} s (${w.fps.toFixed(1)} fps), hitches ${w.hitches} (reported, not gated)`);
    note('renderer.info', `draw calls ${w.calls.toFixed(1)} triangles ${Math.round(w.triangles)} programs max ${w.programsMax} (at start ${programs0})`);
    expect(path).toBeGreaterThan(3);
    expect(w.calls).toBeLessThanOrEqual(250);
    expect(w.triangles).toBeLessThanOrEqual(600_000);
    expect(w.programsMax, 'programs grew during the walk (material recompiles)').toBeLessThanOrEqual(programs0);
    expect(c.errors).toEqual([]);
  });
}
