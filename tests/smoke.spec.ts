// Solo autostart smoke: boots to a round with zero console errors, the flashlight lights what it points at, the HUD
// shows the objective, keys move the body, the camcorder changes the image, F3 shows the debug overlay.
// Every check prints its number (test annotations) so a PASS can be read back, not just trusted.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, greenBias, meanDiff, meanLuma, shot, sleep, waitReady } from './helpers';

const URL = '/?autostart=solo&debug=1&quality=low&seed=1234&nomonster=1';

test('solo round: boot, light, HUD, walk, camcorder, F3', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[smoke] ${type}: ${description}`); };
  await page.goto(URL);
  await waitReady(page);
  await sleep(1500);

  // ── HUD objective: two lines, resolved strings (not raw keys), visible in the DOM
  const st = await es(page, 'ES.state()');
  note('objective', JSON.stringify(st.objectiveText));
  expect(st.objectiveText.length).toBe(2);
  for (const line of st.objectiveText as string[]) {
    expect(line).not.toMatch(/^obj\./);
    await expect(page.getByText(line, { exact: false }).first()).toBeVisible();
  }

  // ── flashlight: look a bit down at the floor in front; centre lit vs flashlight off. The director dims and kills
  //    the room's fixtures on its own (light_flicker / light_die, measured: centre 79 -> 31 for ~1 s with the flashlight
  //    on): three on/off pairs taken back to back, the MEDIAN difference is judged (one pair caught in a light event
  //    does not decide it), every pair printed.
  await es(page, `ES.setLook(ES.state().yaw, -0.35)`);
  await sleep(300);
  const pairs: Array<[number, number]> = [];
  for (let k = 0; k < 3; k++) {
    const lit = await shot(page);
    if (k === 0) await page.screenshot({ path: info.outputPath('flashlight-on.png') });
    await page.keyboard.press('KeyF');
    await sleep(350);
    const off = await shot(page);
    if (k === 0) await page.screenshot({ path: info.outputPath('flashlight-off.png') });
    await page.keyboard.press('KeyF');
    await sleep(350);
    pairs.push([meanLuma(lit, 0.38, 0.38, 0.62, 0.62), meanLuma(off, 0.38, 0.38, 0.62, 0.62)]);
  }
  const diffs = pairs.map(([a, b]) => a - b).sort((a, b) => a - b);
  const litMed = pairs.map((p) => p[0]).sort((a, b) => a - b)[1];
  note('flashlight', `centre luma on/off pairs ${pairs.map(([a, b]) => `${a.toFixed(1)}/${b.toFixed(1)}`).join(' ')}; median on ${litMed.toFixed(2)}, median diff ${diffs[1].toFixed(2)} (flashOn after toggles: ${(await es(page, 'ES.state().flashOn'))})`);
  expect(await es(page, 'ES.state().flashOn')).toBe(true);
  expect(litMed).toBeGreaterThan(6);
  expect(diffs[1]).toBeGreaterThan(2);

  // ── walking with real key events: try the four directions, keep the largest displacement (spawn may face a wall)
  await es(page, `ES.setLook(ES.state().yaw, 0)`);
  let best = 0;
  for (const key of ['KeyW', 'KeyS', 'KeyA', 'KeyD']) {
    const a = (await es(page, 'ES.state().pos')) as { x: number; z: number };
    await page.keyboard.down(key);
    await sleep(1200);
    await page.keyboard.up(key);
    await sleep(300);
    const b = (await es(page, 'ES.state().pos')) as { x: number; z: number };
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    note(`walk ${key}`, `${d.toFixed(2)} m`);
    best = Math.max(best, d);
    if (best > 1.5) break;
  }
  const hostPos = await es(page, 'ES.state()');
  note('walk', `best ${best.toFixed(2)} m; predicted ${JSON.stringify(hostPos.pos)} host ${JSON.stringify(hostPos.hostPos)} corrections ${hostPos.stats.corrections}`);
  expect(best).toBeGreaterThan(1.0);

  // ── camcorder: hold RMB on the canvas, compare frames
  const before = await shot(page);
  const box = await page.locator('canvas').first().boundingBox();
  await page.mouse.move((box?.x ?? 0) + (box?.width ?? 1280) / 2, (box?.y ?? 0) + (box?.height ?? 720) / 2);
  await page.mouse.down({ button: 'right' });
  await sleep(800);
  const during = await shot(page);
  const mode = await es(page, 'ES.state().camMode');
  await page.screenshot({ path: info.outputPath('camcorder.png') });
  await page.mouse.up({ button: 'right' });
  await sleep(500);
  const diff = meanDiff(before, during);
  const g0 = greenBias(before), g1 = greenBias(during);
  note('camcorder', `mean abs diff ${diff.toFixed(2)}; green bias ${g0.toFixed(2)} -> ${g1.toFixed(2)}; mode ${mode}`);
  expect(mode).toBe('camcorder');
  expect(diff).toBeGreaterThan(3);
  expect(await es(page, 'ES.state().camMode')).toBe('eye');

  // ── ping: hold Q, push the mouse up (segment 0), release → marker in the world
  await es(page, `ES.setLook(ES.state().yaw, -0.2)`);
  await page.keyboard.down('KeyQ');
  await sleep(150);
  await es(page, 'ES.mouse(0, -160)');
  await sleep(200);
  await page.keyboard.up('KeyQ');
  await sleep(600);
  const markers = await es(page, 'ES.state().markers');
  await page.screenshot({ path: info.outputPath('ping-marker.png') });
  note('ping', `markers ${markers}`);
  expect(markers).toBeGreaterThanOrEqual(1);

  // ── hiding: walk up to the nearest hide spot (debug move next to it), face it, real E press, look, E again
  const lv = await es(page, 'ES.level()');
  const me0 = (await es(page, 'ES.state().pos')) as { x: number; z: number };
  const spots = (lv.hideSpots as Array<{ id: string; kind: string; yaw: number; eye: { x: number; y: number; z: number }; exit: { x: number; z: number } }>)
    .map((h) => ({ ...h, d: Math.hypot(h.exit.x - me0.x, h.exit.z - me0.z) })).sort((a, b) => a.d - b.d);
  const kinds = new Map<string, (typeof spots)[number]>();
  for (const h of spots) if (!kinds.has(h.kind)) kinds.set(h.kind, h);
  note('hide kinds in level', [...kinds.keys()].join(','));
  expect(kinds.size).toBeGreaterThan(0);
  for (const [kind, h] of kinds) {
    await es(page, `ES.debugMove(${h.exit.x}, ${h.exit.z})`);
    await sleep(400);
    await es(page, `(() => { const s = ES.state(); const e = { x: ${h.eye.x}, y: ${h.eye.y}, z: ${h.eye.z} }; const dx = e.x - s.eye.x, dy = e.y - s.eye.y, dz = e.z - s.eye.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
    await sleep(300);
    await page.keyboard.press('KeyE');
    await sleep(900);
    const hid = await es(page, 'ES.state().hiddenIn');
    await page.screenshot({ path: info.outputPath(`hide-${kind}.png`) });
    // the look reported from a hide spot is the spot's view (the camera's), not the body's: the camera's own forward
    // is the second instrument (yaw 0 looks toward -Z)
    const look = await es(page, `(() => { const s = ES.state(); const d = window.__app.game.camera.getWorldDirection(new (window.__app.game.camera.position.constructor)());
      return { yaw: s.yaw, bodyYaw: s.bodyYaw, camYaw: Math.atan2(-d.x, -d.z) }; })()`);
    const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
    note(`hide ${kind}`, `${h.id}: hiddenIn ${hid}; reported yaw ${look.yaw.toFixed(3)}, camera ${look.camYaw.toFixed(3)}, spot ${h.yaw.toFixed(3)}, body ${look.bodyYaw.toFixed(3)}`);
    expect(hid).toBe(h.id);
    expect(Math.abs(wrap(look.yaw - look.camYaw)), 'ES.state().yaw is not the hidden view\'s yaw').toBeLessThan(0.05);
    await page.keyboard.press('KeyE');
    await sleep(700);
    expect(await es(page, 'ES.state().hiddenIn')).toBeNull();
  }

  // ── F3 overlay
  await page.keyboard.press('F3');
  await sleep(600);
  const ov = await es(page, 'ES.overlay()');
  await page.screenshot({ path: info.outputPath('overlay.png') });
  note('overlay', JSON.stringify(ov));
  expect(ov.visible).toBe(true);
  expect(ov.frames).toBeGreaterThan(5);
  expect(ov.navPoints).toBeGreaterThan(50);
  await expect(page.locator('#es-debug')).toBeVisible();
  await page.keyboard.press('F3');

  // ── zero console errors (and report missing strings, which only warn)
  const missing = await es(page, 'ES.missingStrings()');
  note('missingStrings', JSON.stringify(missing));
  note('console errors', String(c.errors.length));
  for (const e of c.errors) console.log('  ' + e);
  expect(c.errors).toEqual([]);
});

// Solo pause (BRIEF: solo can pause): the pause menu stops the Sim through session.setPaused (the host clock stands
// still), leaving the menu starts it again. The resumed clock advancing is the planted opposite: the measure can see
// time move.
test('solo pause: the menu stops the Sim, leaving it starts it again', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[pause] ${type}: ${description}`); };
  await page.goto(URL);
  await waitReady(page);
  await sleep(1000);
  const p0 = await es(page, 'ES.pause(true)');
  await sleep(1500);
  const p1 = await es(page, 'ES.pause()');
  note('paused', `menu ${p0.menu} local ${p0.paused} sim ${p0.simPaused}; sim clock ${p0.simTime.toFixed(3)} -> ${p1.simTime.toFixed(3)} s over 1.5 s`);
  await page.screenshot({ path: info.outputPath('pause.png') });
  expect(p0.menu).toBe(true);
  expect(p0.simPaused).toBe(true);
  expect(Math.abs(p1.simTime - p0.simTime)).toBeLessThan(0.05);
  const r0 = await es(page, 'ES.pause(false)');
  await sleep(1500);
  const r1 = await es(page, 'ES.pause()');
  note('resumed', `menu ${r0.menu} local ${r0.paused} sim ${r0.simPaused}; sim clock ${r0.simTime.toFixed(3)} -> ${r1.simTime.toFixed(3)} s over 1.5 s`);
  expect(r0.menu).toBe(false);
  expect(r0.simPaused).toBe(false);
  expect(r1.simTime - r0.simTime).toBeGreaterThan(1.0);
  note('console errors', String(c.errors.length));
  for (const e of c.errors) console.log('  ' + e);
  expect(c.errors).toEqual([]);
});

// Gear (unlocks.json strong_flashlight: flashIntensityMult, flashRangeMult): the client draws the beam its owner's
// roster gear asks for (render Flashlight.setGear), the same numbers the Sim takes for what the beam reaches. Two
// solo rounds on the same seed, one with ?gear=strong_flashlight: the multipliers in force, the light's reach, and
// the picture (beam on the floor ahead, median of three frames) are compared. The round without the gear is the
// planted opposite: the measures can tell a plain flashlight from a strong one.
test('gear: strong_flashlight makes the drawn beam brighter and longer', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[gear] ${type}: ${description}`); };
  const unlocks = JSON.parse(readFileSync('src/config/unlocks.json', 'utf8')) as { gear: Array<{ id: string; effects: Record<string, number> }> };
  const fx = unlocks.gear.find((g) => g.id === 'strong_flashlight')!.effects;
  const run = async (gear: string) => {
    await page.goto(`/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1${gear ? `&gear=${gear}` : ''}`);
    await waitReady(page);
    await sleep(1200);
    await es(page, 'ES.setLook(ES.state().yaw, -0.3)');
    await sleep(500);
    const lumas: number[] = [];
    for (let k = 0; k < 3; k++) { lumas.push(meanLuma(await shot(page), 0.3, 0.45, 0.7, 0.8)); await sleep(150); }
    await page.screenshot({ path: info.outputPath(`beam-${gear || 'plain'}.png`) });
    const st = await es(page, `(() => { const l = window.__app.game.currentRound.lights.local; return { gear: { ...l.gear }, distance: l.light.distance, used: ES.sim().gearUsed?.p1?.used ?? null }; })()`);
    return { ...st, luma: lumas.sort((a, b) => a - b)[1] };
  };
  const plain = await run('');
  const strong = await run('strong_flashlight');
  note('plain', JSON.stringify(plain));
  note('strong', JSON.stringify(strong));
  expect(strong.used).toEqual(['strong_flashlight']);
  expect(plain.gear).toEqual({ intensityMult: 1, rangeMult: 1 });
  expect(strong.gear.intensityMult).toBeCloseTo(fx.flashIntensityMult, 6);
  expect(strong.gear.rangeMult).toBeCloseTo(fx.flashRangeMult, 6);
  expect(strong.distance / plain.distance).toBeCloseTo(fx.flashRangeMult, 6);
  note('beam', `floor ahead luma ${plain.luma.toFixed(2)} -> ${strong.luma.toFixed(2)}`);
  expect(strong.luma - plain.luma, 'the strong beam lights the floor ahead more').toBeGreaterThan(2);
  expect(c.errors).toEqual([]);
});
