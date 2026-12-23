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
    await page.goto(`/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&nohelp=1${gear ? `&gear=${gear}` : ''}`);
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

// ───────────────────────────── wave 4: fear and fairness (client) ─────────────────────────────

const uiStrings = JSON.parse(readFileSync('src/config/strings/ui.el.json', 'utf8')) as Record<string, string>;
const clientCfg = JSON.parse(readFileSync('src/config/client.json', 'utf8')) as {
  help: { holdS: Record<string, number>; darkFixtureFrac: number };
  catchCam: { snapS: number; cleanS: number };
  escape: { seconds: number };
};

/** The HUD clock as drawn: label, value, and whether it wears the red closing face. */
async function hudClock(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const t = document.querySelector('.es-hud-timer');
    return t ? {
      label: (t.querySelector('.es-timer-label') as HTMLElement | null)?.innerText.trim() ?? '',
      value: (t.querySelector('.es-timer-value') as HTMLElement | null)?.innerText.trim() ?? '',
      closing: t.classList.contains('is-closing'), stopped: t.classList.contains('is-stopped'),
    } : null;
  });
}
const clockSeconds = (v: string) => v.split(':').map(Number).reduce((a, x) => a * 60 + x, 0);

// Timer honesty (playtest: after a catch the clock snapped to a red 'the hotel is closing 0:00:00' with minutes left).
// A solo catch: the clock freezes at the time really left and says why ('caught'); never the closing face. The catch
// itself: a clean look at the face first (catchCam.cleanS after the snap: the post chain's clean window, no static),
// then the static and the sound cut. Planted opposite for the clock: the HUD fed the raw round phase ('ended') with no
// reason draws the closing face, so the measure can tell the two apart.
test('wave 4: a solo catch freezes the clock at the real time left and says why; the catch shows the face clean first', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[catch] ${type}: ${description}`); };
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1');
  await waitReady(page);
  await sleep(1500);
  // the debrief would replace the round 3 s after the catch: hold it back while the clock is read
  await page.evaluate(() => { const a = (window as unknown as { __app: { showDebrief: unknown; __sd?: unknown } }).__app; a.__sd = a.showDebrief; a.showDebrief = () => undefined; });
  const before = await hudClock(page);
  const left0 = await es<number>(page, 'ES.state().timeLeft');
  // the catch's timeline, sampled every frame in the page: post clean window, static envelope, duck
  // sampled past the end of the clean look, however long catchCam.cleanS holds it
  const sampleS = clientCfg.catchCam.snapS + clientCfg.catchCam.cleanS + 0.8;
  await page.evaluate((sampleS) => {
    const w = window as unknown as { __tl: Array<{ t: number; clean: number; cut: boolean; prox: number; snap: number }>; __app: { game: { currentRound: { catchT: number; catchCut: boolean; catchSnapS: number; post: { cleanLeft: number; proximityNow: number } } } } };
    w.__tl = [];
    const tick = () => { const r = w.__app.game.currentRound; if (r && r.catchT >= 0 && r.catchT < sampleS) w.__tl.push({ t: r.catchT, clean: r.post.cleanLeft, cut: r.catchCut, prox: r.post.proximityNow, snap: r.catchSnapS }); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, sampleS);
  const caught = await es(page, 'ES.debugCatch("p1")');
  note('debugCatch', JSON.stringify(caught));
  await sleep((sampleS + 0.2) * 1000);
  const tl = await page.evaluate(() => (window as unknown as { __tl: Array<{ t: number; clean: number; cut: boolean; prox: number; snap: number }> }).__tl);
  // the snap travels catchCam.snapS (or cuts: 0) to the face, then catchCam.cleanS of clean look
  const cleanEnd = (tl[0]?.snap ?? clientCfg.catchCam.snapS) + clientCfg.catchCam.cleanS;
  const cleanFrames = tl.filter((x) => x.t < cleanEnd - 0.02);
  const after = tl.filter((x) => x.t > cleanEnd + 0.05);
  note('catch timeline', `${tl.length} frames; first ${JSON.stringify(tl[0])}; clean window ${cleanEnd.toFixed(2)} s: ${cleanFrames.length} frames, all clean ${cleanFrames.every((x) => x.clean > 0 && !x.cut && x.prox === 0)}; after it ${after.length} frames, cut ${after.every((x) => x.cut)}, clean left ${Math.max(0, ...after.map((x) => x.clean)).toFixed(3)}`);
  expect(cleanFrames.length, 'frames sampled in the clean look').toBeGreaterThan(3);
  expect(cleanFrames.every((x) => x.clean > 0 && !x.cut && x.prox === 0), 'the face is clean (no static, no glitch, no sound cut) in the clean look').toBe(true);
  expect(after.length).toBeGreaterThan(3);
  expect(after.every((x) => x.cut && x.clean === 0), 'the static and the sound cut come after it').toBe(true);
  expect(await es(page, 'ES.state().stats.catchCuts')).toBe(1);

  const frozen = await hudClock(page);
  await sleep(2000);
  const frozenLater = await hudClock(page);
  await page.screenshot({ path: info.outputPath('caught-clock.png') });
  note('clock', `before ${JSON.stringify(before)} (timeLeft ${left0.toFixed(1)}); after the catch ${JSON.stringify(frozen)}; 2 s later ${JSON.stringify(frozenLater)}`);
  expect(frozen).not.toBeNull();
  expect(frozen!.closing, 'the red closing face after a catch').toBe(false);
  expect(frozen!.label).toBe(uiStrings['ui.hud.timer.caught']);
  expect(Math.abs(clockSeconds(frozen!.value) - left0), 'frozen at the time really left').toBeLessThan(3);
  expect(frozenLater!.value, 'the clock stands still').toBe(frozen!.value);
  // planted opposite: the round's raw phase with no reason, as wave 3 drew it
  const planted = await page.evaluate(() => {
    const ui = (window as unknown as { __app: { ui: { hud(m: unknown): void } } }).__app.ui;
    ui.hud({ phase: 'ended', life: 'downed', role: 'survivor', objective: [], timeLeft: 0, timerReason: null, stamina: 1, flashBattery: 1, flashlightOn: true, carrying: [] });
    const t = document.querySelector('.es-hud-timer')!;
    return { closing: t.classList.contains('is-closing'), label: (t.querySelector('.es-timer-label') as HTMLElement).innerText.trim() };
  });
  note('planted', `raw phase 'ended', no reason, no time: ${JSON.stringify(planted)}`);
  expect(planted.closing).toBe(true);
  // the debrief opens clean: a toast of the round does not stay over it (playtest: 'Έπεσε: Host' over the reel)
  await page.evaluate(() => {
    const a = (window as unknown as { __app: { ui: { toast(t: string, k: string): void }; showDebrief: (r: unknown) => void; __sd: (r: unknown) => void; lastResult: unknown } }).__app;
    a.ui.toast('round toast', 'bad');
    a.showDebrief = a.__sd;
    a.showDebrief.call(a, a.lastResult);
  });
  await page.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'debrief', null, { timeout: 15_000 });
  const toasts = await page.locator('.es-toast').count();
  note('debrief', `toasts over the debrief ${toasts}`);
  expect(toasts).toBe(0);
  expect(c.errors).toEqual([]);
});

// A REAL catch (review: the debug catch puts the monster 1 m in front, upright, facing you - the one geometry where any
// framing works; real catches come at contact range, mid-lunge, the body bent over the victim, often from behind). The
// Sim's own monster: we walk up in front of it, run at its sting, and let it catch us (standing again if it has not after
// a while: a catch from the front is checked the same way). The frame is held inside the clean look and measured: the
// face (the drawn head's eyes) in the middle of the view, the head facing the camera, its up pointing up on screen, the
// camera upright and outside the head at about faceDistM, nothing solid between, and the face lit (its box's luma).
// Planted (ES_PLANT=behind: the camera on the far side of the head; ES_PLANT=dark: the light behind the head): the checks
// fail. (The first wave-4 catch cam, framed on the line from the victim's eye, passes in THIS catch - the eye ends up in
// front of the face here; it failed where the eye was beside, behind or inside the head: review probes enc-*.)
test('wave 4: a real Sim catch frames the monster\'s face, upright and lit, in the clean look', async ({ page }, info) => {
  test.setTimeout(240_000);
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[real catch] ${type}: ${description}`); };
  await page.goto('/?autostart=solo&quality=low&seed=1&floor=lobby&monster=clerk&nohelp=1');
  await waitReady(page);
  const plant = process.env.ES_PLANT ?? '';
  await page.evaluate((plant) => {
    type V = { x: number; y: number; z: number };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any; const g = w.__app.game;
    const V3 = g.camera.position.constructor, Eu = g.camera.rotation.constructor;
    const of = g.frame.bind(g);
    w.__freezeAt = null; w.__frozen = null;
    // hold the frame (the game stops drawing new ones) once the catch is this far in, and measure it
    g.frame = (dt: number) => { const r = g.currentRound; if (r && w.__freezeAt !== null && r.catchT >= w.__freezeAt) { if (!w.__frozen) w.__frozen = w.__measure(); return; } of(dt); };
    w.__measure = () => {
      const r = g.currentRound, cam = g.camera;
      const e = new Eu().setFromQuaternion(cam.quaternion, 'YXZ');
      const mv = r.monsters.get(r.catchBy); const body = mv.view.body;
      mv.view.root.updateMatrixWorld(true);
      const eye = body.eye(new V3()).applyMatrix4(body.model.matrixWorld);
      const q = body.rig.D.head;
      const up = new V3(0, 1, 0).applyQuaternion(q).transformDirection(body.model.matrixWorld);
      const fwd = new V3(0, 0, 1).applyQuaternion(q).transformDirection(body.model.matrixWorld);
      const right = new V3(1, 0, 0).applyQuaternion(q).transformDirection(body.model.matrixWorld);
      const ndc = (p: V) => { const v = new V3(p.x, p.y, p.z).project(cam); return { x: +v.x.toFixed(3), y: +v.y.toFixed(3) }; };
      const at = (k: number, d: V) => ({ x: eye.x + d.x * k, y: eye.y + d.y * k, z: eye.z + d.z * k });
      const camDir = new V3(0, 0, -1).applyQuaternion(cam.quaternion);
      const eyeN = ndc(eye);
      const m = r.latest?.monsters?.find((x: { id: string }) => x.id === r.catchBy);
      return {
        catchT: +r.catchT.toFixed(3), clean: +r.post.cleanLeft.toFixed(3), cut: r.catchCut, snapS: r.catchSnapS,
        rollDeg: +(e.z * 180 / Math.PI).toFixed(2), pitchDeg: +(e.x * 180 / Math.PI).toFixed(1),
        dist: +cam.position.distanceTo(eye).toFixed(3), headCentre: +cam.position.distanceTo(eye.clone().addScaledVector(fwd, -0.09)).toFixed(3),
        facing: +(-fwd.dot(camDir)).toFixed(2), eyeN, eyeL: ndc(at(0.033, right)), eyeR: ndc(at(-0.033, right)), chin: ndc(at(-0.12, up)),
        upOnScreen: +(ndc(at(0.08, up)).y - eyeN.y).toFixed(3),
        los: r.collision.lineOfSight({ x: cam.position.x, y: cam.position.y, z: cam.position.z }, { x: eye.x, y: eye.y, z: eye.z }),
        monster: m ? { kind: m.kind, ai: m.ai, pose: m.pose } : null,
      };
    };
    // planted: 'behind' - the camera on the far side of the head (the review's camera inside / behind the skull);
    // 'dark' - the catch light behind the head, lighting its back (the review's light on the floor)
    const sh = g.catchShot.bind(g);
    if (plant === 'behind') {
      g.catchShot = (r: unknown, mons: unknown) => {
        const s = sh(r, mons); const f = s.face;
        const pos = { x: 2 * f.x - s.pos.x, y: s.pos.y, z: 2 * f.z - s.pos.z };
        return { ...s, pos, yaw: Math.atan2(-(f.x - pos.x), -(f.z - pos.z)), pitch: Math.atan2(f.y - pos.y, Math.hypot(f.x - pos.x, f.z - pos.z)) };
      };
    }
    if (plant === 'dark') {
      const pc = g.placeCamera.bind(g);
      g.placeCamera = (r: { catchLight: boolean; catchT: number; catchStart: unknown }, ...rest: unknown[]) => {
        pc(r, ...rest);
        if (!r.catchLight) return;
        const s = sh(r, rest[3]); const f = s.face, rig = g.catchLightRig;
        rig.position.set(f.x + (f.x - s.pos.x) * 5, f.y, f.z + (f.z - s.pos.z) * 5);
        rig.lookAt(f.x, f.y, f.z);
        rig.updateMatrixWorld(true);
      };
    }
  }, plant);
  await page.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 60_000, polling: 200 });
  // in front of the monster, where it can see us
  const spot = await es(page, `(() => { const r = window.__app.game.currentRound; const sim = ES.sim(); const m = r.latest.monsters[0];
    for (const d of [3.5, 3, 4, 2.5, 5]) for (const a of [0, 0.4, -0.4, 0.8, -0.8]) { const yaw = m.yaw + a; const p = { x: m.pos.x - Math.sin(yaw) * d, y: 0, z: m.pos.z - Math.cos(yaw) * d };
      if (sim.nav.isWalkable(p) && !sim.collision.overlapsCapsule(p, 0.3, 1.75) && sim.collision.lineOfSight({ ...p, y: 1.5 }, { ...m.pos, y: 1.5 })) return p; }
    return null; })()`);
  expect(spot, 'a spot in front of the monster').not.toBeNull();
  await es(page, `ES.debugMove(${spot.x}, ${spot.z})`);
  type Tick = { pos: { x: number; z: number }; life: string; sim: number; stings: number; catchT: number; stance: string; m: { pos: { x: number; z: number }; ai: string } };
  let stungAt: number | null = null, caught: Tick | null = null, flee: { x: number; z: number } | null = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000) {
    const s = await es<Tick>(page, `(() => { const st = ES.state(); const r = window.__app.game.currentRound; const m = r.latest.monsters[0];
      return { pos: st.pos, life: st.life, sim: st.simTime, stings: st.stats.spotStings, catchT: r.catchT, stance: st.stance, m: { pos: m.pos, ai: m.ai } }; })()`);
    if (s.catchT >= 0) { caught = s; break; }
    if (s.life !== 'alive') break;
    if (stungAt === null && s.stings > 0) stungAt = s.sim;
    // at its sting: run, away from it (a new place once there) - it catches us from behind, at contact range
    if (stungAt !== null && (!flee || Math.hypot(flee.x - s.pos.x, flee.z - s.pos.z) < 1.5)) {
      flee = await es(page, `(() => { const r = window.__app.game.currentRound; const sim = ES.sim(); const me = ES.state().pos, mp = ${JSON.stringify(s.m.pos)}; let best = null;
        for (const c of r.layout.cells) { if (c.zone === 'void') continue; const p = { x: (c.cx + 0.5) * 2.5, y: 0, z: (c.cz + 0.5) * 2.5 }; if (!sim.nav.isWalkable(p)) continue;
          const dm = Math.hypot(p.x - mp.x, p.z - mp.z), dme = Math.hypot(p.x - me.x, p.z - me.z), sc = dm - dme * 0.5; if (dme > 3 && dme < 25 && (!best || sc > best.sc)) best = { ...p, sc }; } return best; })()`);
    }
    const target = flee ?? s.m.pos;
    const way = flee ? await es<{ x: number; z: number }>(page, `(() => { const p = ES.sim().nav.findPath({ x: ${s.pos.x}, y: 0, z: ${s.pos.z} }, { x: ${target.x}, y: 0, z: ${target.z} }); return p && p.length > 1 ? p[1] : ${JSON.stringify(target)}; })()`) : target;
    const yaw = Math.atan2(-(way.x - s.pos.x), -(way.z - s.pos.z));
    await es(page, flee ? `(ES.setLook(${yaw}, 0), ES.keys(['KeyW', 'ShiftLeft'], []))` : `ES.setLook(${yaw}, 0)`);
    await sleep(120);
  }
  await es(page, `ES.keys([], ['KeyW', 'ShiftLeft'])`);
  expect(caught, 'the Sim\'s monster caught the player').not.toBeNull();
  // hold the frame inside the clean look (the snap, then catchCam.cleanS with nothing over the face)
  const holdAt = clientCfg.catchCam.snapS + clientCfg.catchCam.cleanS * 0.4;
  await page.evaluate((t) => { (window as unknown as { __freezeAt: number }).__freezeAt = t; }, holdAt);
  await page.waitForFunction(() => !!(window as unknown as { __frozen: unknown }).__frozen, null, { timeout: 10_000 });
  await sleep(250);
  const img = await shot(page);
  await page.screenshot({ path: info.outputPath('real-catch-clean.png') });
  type Nd = { x: number; y: number };
  const f = await page.evaluate(() => (window as unknown as { __frozen: Record<string, unknown> }).__frozen) as { catchT: number; clean: number; cut: boolean; snapS: number; rollDeg: number; pitchDeg: number; dist: number; headCentre: number; facing: number; eyeN: Nd; eyeL: Nd; eyeR: Nd; chin: Nd; upOnScreen: number; los: boolean; monster: { kind: string; ai: string; pose: string } | null };
  // the face's box on screen: the eyes' width either side, from over the brow to the chin; its luma
  const px = (n: Nd) => ({ x: (n.x * 0.5 + 0.5), y: 1 - (n.y * 0.5 + 0.5) });
  const e = px(f.eyeN), ch = px(f.chin), hh = Math.max(0.05, ch.y - e.y);
  const box = [Math.max(0, e.x - hh * 0.45), Math.max(0, e.y - hh * 0.5), Math.min(1, e.x + hh * 0.45), Math.min(1, ch.y + hh * 0.1)];
  const vals: number[] = [];
  const X0 = Math.floor(img.w * box[0]), X1 = Math.floor(img.w * box[2]), Y0 = Math.floor(img.h * box[1]), Y1 = Math.floor(img.h * box[3]);
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) { const i = (y * img.w + x) * img.ch; vals.push(0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]); }
  vals.sort((a, b) => a - b);
  const luma = { mean: vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length), p50: vals[Math.floor(vals.length * 0.5)] ?? 0, p90: vals[Math.floor(vals.length * 0.9)] ?? 0 };
  note('catch', `plant ${plant}; sting at sim ${stungAt}, caught at sim ${caught!.sim} (${caught!.m.ai}, victim ${caught!.stance}); held at catchT ${f.catchT} (clean left ${f.clean}, cut ${f.cut}, snap ${f.snapS}); monster ${JSON.stringify(f.monster)}`);
  note('framing', `eyes ndc ${JSON.stringify(f.eyeN)} (L ${JSON.stringify(f.eyeL)} R ${JSON.stringify(f.eyeR)}), chin ${JSON.stringify(f.chin)}, head up on screen ${f.upOnScreen}, facing the camera ${f.facing}, roll ${f.rollDeg} deg, pitch ${f.pitchDeg} deg, eye distance ${f.dist} m (faceDistM ${clientCfg.catchCam.faceDistM}), head centre ${f.headCentre} m, line of sight ${f.los}`);
  note('light', `face box ${box.map((v) => v.toFixed(2)).join(',')}: luma mean ${luma.mean.toFixed(1)}, p50 ${luma.p50.toFixed(1)}, p90 ${luma.p90.toFixed(1)}`);
  expect(f.clean > 0 && !f.cut, 'held inside the clean look').toBe(true);
  expect(f.monster?.ai, 'a real catch (the Sim\'s catch state)').toBe('catch');
  expect(f.facing, 'the head faces the camera').toBeGreaterThan(0.7);
  expect(Math.abs(f.eyeN.x), 'the face in the middle of the view').toBeLessThan(0.3);
  expect(f.eyeN.y).toBeGreaterThan(-0.1);
  expect(f.eyeN.y).toBeLessThan(0.7);
  for (const n of [f.eyeL, f.eyeR, f.chin]) expect(Math.max(Math.abs(n.x), Math.abs(n.y)), 'both eyes and the chin in frame').toBeLessThan(1);
  expect(f.upOnScreen, 'upright: the head\'s up points up on screen').toBeGreaterThan(0.2);
  expect(Math.abs(f.rollDeg), 'the camera upright').toBeLessThan(1);
  expect(f.dist).toBeGreaterThan(clientCfg.catchCam.faceDistM * 0.5);
  expect(f.dist).toBeLessThan(clientCfg.catchCam.faceDistM * 1.6);
  expect(f.headCentre, 'the camera outside the head').toBeGreaterThan(0.2);
  expect(f.los, 'nothing solid between the camera and the face').toBe(true);
  // measured: lit faces p50 74-166, mean 83-147 (lobby, basement, pool, five real catches); the light behind the head
  // (planted 'dark') p50 14, mean 53; the review's dark catch frames centre luma 6-24
  expect(luma.p50, 'the face lit (its middle)').toBeGreaterThan(45);
  expect(luma.mean, 'the face lit').toBeGreaterThan(50);
  expect(luma.p90, 'the face lit').toBeGreaterThan(100);
  expect(luma.p50, 'not washed out').toBeLessThan(235);
  await page.evaluate(() => { (window as unknown as { __freezeAt: null }).__freezeAt = null; });
  expect(c.errors).toEqual([]);
});

// First-round help (playtest: nothing in the round told the controls; Tab did not bring the objective back). The control
// card shows the first time this profile has control of a round, and never again (persist progress.seen); a hint shows
// when its moment comes (dark here with the flashlight off); Tab shows the objective (the scoreboard repeats it).
test('wave 4: the control card once per profile, the flashlight hint in the dark, Tab shows the objective', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[help] ${type}: ${description}`); };
  const url = '/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1';
  await page.goto(url);
  await waitReady(page);
  await sleep(1200);
  const first = await page.locator('.es-help-card').count();
  const firstText = first ? await page.locator('.es-help-card').first().innerText() : '';
  await page.screenshot({ path: info.outputPath('card.png') });
  const seen1 = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.includes('progress')) ?? '') ?? '{}').seen ?? null);
  note('first round', `card shown ${first} (${firstText.replace(/\s+/g, ' ').slice(0, 120)}); progress.seen ${JSON.stringify(seen1)}; stats.cards ${await es(page, 'ES.state().stats.cards')}`);
  expect(first).toBe(1);
  for (const k of ['F', 'Shift', 'C', 'E', 'Q', 'Tab']) expect(firstText).toContain(k);

  // ── the flashlight hint: somewhere no working fixture lights, flashlight off, for holdS
  const spot = await es(page, `(() => { const r = window.__app.game.currentRound; const sim = ES.sim(); const lit = r.view.fixtures().filter((f) => f.mode !== 'off');
    let best = null;
    for (const c of r.layout.cells) { if (c.zone === 'void') continue; const p = { x: (c.cx + 0.5) * 2.5, y: 0, z: (c.cz + 0.5) * 2.5 };
      if (!sim.nav.isWalkable(p) || sim.collision.overlapsCapsule(p, 0.3, 1.75)) continue;
      const m = Math.min(...lit.map((f) => Math.hypot(f.pos.x - p.x, f.pos.z - p.z) - f.range * ${clientCfg.help.darkFixtureFrac}));
      if (!best || m > best.m) best = { ...p, m }; }
    return best; })()`);
  note('dark spot', JSON.stringify(spot));
  await es(page, `ES.debugMove(${spot.x}, ${spot.z})`);
  await sleep(600);
  await page.keyboard.press('KeyF');
  const hintAt = Date.now();
  const hinted = await page.waitForFunction(() => (window as unknown as { __ES: { state(): { stats: { hints: string[] } } } }).__ES.state().stats.hints.includes('flashlight'), null, { timeout: 25_000, polling: 100 }).then(() => true, () => false);
  const hintText = hinted ? await page.locator('.es-help-hint').first().innerText() : '';
  await page.screenshot({ path: info.outputPath('hint-flashlight.png') });
  note('flashlight hint', `shown ${hinted} after ${((Date.now() - hintAt) / 1000).toFixed(1)} s dark with the flashlight off: "${hintText}"; dark ${await es(page, 'window.__app.game.currentRound.dark')}`);
  expect(hinted).toBe(true);
  expect(hintText).toContain('F');

  // ── Tab: the objective on the scoreboard while held
  const lines = await es<string[]>(page, 'ES.state().objectiveText');
  await page.keyboard.down('Tab');
  await sleep(500);
  const board = await page.locator('.es-board-obj').first().innerText().catch(() => '');
  await page.screenshot({ path: info.outputPath('tab.png') });
  await page.keyboard.up('Tab');
  note('Tab', `scoreboard objective "${board.replace(/\s+/g, ' ')}"`);
  for (const l of lines) expect(board.replace(/\s+/g, ' ')).toContain(l.replace(/\s+/g, ' ').slice(0, 30));

  // ── the battery warns when it runs low (DECISIONS 20): the Sim's warning, the line on screen
  await page.keyboard.press('KeyF');
  await es(page, `(() => { const p = ES.sim().players.get('p1'); p.flashBattery = 0.12; })()`);
  const warned = await page.waitForFunction(() => (window as unknown as { __ES: { state(): { stats: { hints: string[] } } } }).__ES.state().stats.hints.includes('battery_low'), null, { timeout: 15_000, polling: 100 }).then(() => true, () => false);
  const warnText = warned ? await page.locator('.es-help-hint').first().innerText() : '';
  note('battery', `warned ${warned}: "${warnText.replace(/\s+/g, ' ')}"`);
  expect(warned).toBe(true);
  expect(warnText).toContain(uiStrings['ui.hint.battery_low'].slice(0, 12));

  // ── the next round on this profile: no card
  await page.goto(url);
  await waitReady(page);
  await sleep(2500);
  const second = await page.locator('.es-help-card').count();
  note('second round', `card shown ${second}; stats.cards ${await es(page, 'ES.state().stats.cards')}`);
  expect(second).toBe(0);
  expect(c.errors).toEqual([]);
});

// A round started from the menu (no test params: the pointer lock is needed) comes up behind 'click to play', never the
// pause menu (playtest: the round opened straight into Παύση), with the solo Sim held until the click. The browser is made
// to refuse the lock: the click then lets the round run without it (free look), keys work; the next round asks again.
test('wave 4: a menu start asks for a click, never the pause menu', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[click] ${type}: ${description}`); };
  await page.goto('/?quality=low');
  await page.getByRole('button', { name: uiStrings['ui.brightness.done'] }).first().click({ timeout: 60_000 });
  await page.locator('input').first().fill('Viewer');
  await page.getByRole('button', { name: uiStrings['ui.profile.save'] }).first().click();
  await page.getByRole('button', { name: uiStrings['menu.solo'] }).first().click({ timeout: 30_000 });
  await page.getByRole('button', { name: uiStrings['lobby.start'] }).first().click({ timeout: 30_000 });
  await page.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'round', null, { timeout: 120_000, polling: 250 });
  await sleep(1500);
  const st = () => page.evaluate(() => { const a = (window as unknown as { __app: { ui: { screen: string | null; clickToPlayOpen: boolean }; game: { waitingForClick: boolean; isPaused: boolean }; session: { paused(): boolean; serverTime(): number } } }).__app;
    return { ui: a.ui.screen, veil: a.ui.clickToPlayOpen, waiting: a.game.waitingForClick, menuPaused: a.game.isPaused, simPaused: a.session.paused(), t: a.session.serverTime(), free: (a.game as unknown as { input: { freeLook: boolean } }).input.freeLook }; });
  const s0 = await st();
  await sleep(1000);
  const s1 = await st();
  await page.screenshot({ path: info.outputPath('click-to-play.png') });
  note('after the load', `${JSON.stringify(s0)} -> 1 s later sim clock ${s1.t.toFixed(3)}`);
  expect(s0.ui, 'the pause menu opened').not.toBe('pause');
  expect(s0.veil).toBe(true);
  expect(s0.simPaused, 'solo: the hotel waits for the click').toBe(true);
  expect(Math.abs(s1.t - s0.t)).toBeLessThan(0.05);
  // this browser refuses the lock (some do, e.g. the page not focused at the click): the round runs without it
  await page.evaluate(() => {
    const proto = HTMLCanvasElement.prototype as unknown as { requestPointerLock: () => Promise<void>; __rpl?: unknown };
    proto.__rpl = proto.requestPointerLock;
    proto.requestPointerLock = () => { setTimeout(() => document.dispatchEvent(new Event('pointerlockerror')), 0); return Promise.resolve(); };
  });
  await page.mouse.click(640, 360);
  await sleep(1200);
  const s2 = await st();
  const p0 = await es(page, 'ES.state().pos');
  await page.keyboard.down('KeyW'); await sleep(900); await page.keyboard.up('KeyW');
  const p1 = await es(page, 'ES.state().pos');
  note('after the click', `${JSON.stringify(s2)}; W moved ${Math.hypot(p1.x - p0.x, p1.z - p0.z).toFixed(2)} m`);
  expect(s2.veil).toBe(false);
  expect(s2.ui).not.toBe('pause');
  expect(s2.simPaused).toBe(false);
  expect(Math.hypot(p1.x - p0.x, p1.z - p0.z), 'keys move the body after the click').toBeGreaterThan(0.5);
  expect(s2.free, 'the lock refused: free look').toBe(true);
  await page.evaluate(() => { const proto = HTMLCanvasElement.prototype as unknown as { requestPointerLock: unknown; __rpl?: unknown }; proto.requestPointerLock = proto.__rpl; });
  if (process.env.ES_PLANT === 'freelook') {
    // planted: free look that never clears (the review's sticky GameClient.freeLook)
    await page.evaluate(() => { const g = (window as unknown as { __app: { game: { setFreeLook(on: boolean): void } } }).__app.game; const f = g.setFreeLook.bind(g); g.setFreeLook = (on: boolean) => { if (on) f(on); }; });
  }
  // the next round asks for the lock again (review: one refusal left free look - a visible cursor, look stopping at the
  // screen's edge - for the rest of the session)
  await es(page, 'ES.debugEnd()');
  await page.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'debrief', null, { timeout: 30_000, polling: 250 });
  await page.getByRole('button', { name: uiStrings['debrief.again'] }).first().click({ timeout: 30_000 });
  await page.waitForFunction(() => (window as unknown as { __app: { screen: string; game: { isLoading: boolean } } }).__app.screen === 'round' && !(window as unknown as { __app: { game: { isLoading: boolean } } }).__app.game.isLoading, null, { timeout: 120_000, polling: 250 });
  await sleep(1500);
  const s3 = await st();
  note('next round', JSON.stringify(s3));
  expect(s3.veil, 'the next round asks for the click again').toBe(true);
  expect(s3.free, 'free look is not carried over').toBe(false);
  expect(s3.ui).not.toBe('pause');
  expect(c.errors).toEqual([]);
});

/** p-th percentile of luma (0..255) in a rectangle given as fractions of the image. */
function lumaPct(img: Awaited<ReturnType<typeof shot>>, p: number, x0: number, y0: number, x1: number, y1: number): number {
  const v: number[] = [];
  for (let y = Math.floor(img.h * y0); y < Math.floor(img.h * y1); y++) for (let x = Math.floor(img.w * x0); x < Math.floor(img.w * x1); x++) {
    const i = (y * img.w + x) * img.ch;
    v.push(0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]);
  }
  v.sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;
}

// The first-person hands in the dark (playtest: "a flat pale cut-out" in a dark room): with the flashlight off where no
// fixture lights, the hand is no brighter than the room around it (p90 hand <= 2.2 x p90 room + 4); in the beam at a
// wall it stays readable (the bounce). Planted opposite in the same frame: wave 3's viewmodel light (the scene's lights
// at full strength, a flat 0.02 floor) set back on the shared uniforms makes the hand stand out again.
test('wave 4: the hands darken with the room and stay readable in the beam', async ({ page }, info) => {
  const c = collect(page);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hands] ${type}: ${description}`); };
  await page.goto('/?autostart=solo&quality=low&seed=1234&nomonster=1&nodirector=1&nohelp=1');
  await waitReady(page);
  await sleep(1200);
  await es(page, 'ES.holdLights(true)');
  // the planted values are re-applied after every viewmodel update (the game writes vmAmbient each frame); null = the
  // game's own again (vmLight / vmUnder put back to what the round set)
  const own = await es<number[]>(page, '(() => { const u = window.__app.game.currentRound.viewmodel.liftUniforms; return [u.vmLight.value, u.vmAmbient.value, u.vmUnder.value]; })()');
  const hold = (v: number[] | null) => page.evaluate(([vals, base]) => {
    type U = Record<string, { value: number }>;
    const w = window as unknown as { __vmHold: number[] | null; __app: { game: { currentRound: { viewmodel: { liftUniforms: U; update: (...x: unknown[]) => void; __u?: (...x: unknown[]) => void } } } } };
    const vm = w.__app.game.currentRound.viewmodel;
    if (!vm.__u) {
      vm.__u = vm.update.bind(vm);
      vm.update = (...x: unknown[]) => { vm.__u!(...x); const h = w.__vmHold; if (h) { vm.liftUniforms.vmLight.value = h[0]; vm.liftUniforms.vmAmbient.value = h[1]; vm.liftUniforms.vmUnder.value = h[2]; } };
    }
    w.__vmHold = vals;
    if (!vals) { vm.liftUniforms.vmLight.value = base[0]; vm.liftUniforms.vmUnder.value = base[2]; }
  }, [v, own] as const);
  // where the room is lit (the spawn, the beam on the floor ahead, looking level): the arm is not a black cut-out over
  // the lit floor (review: viewmodel.light 0.4 left forearm 9.9 / hand 4.2 by a floor of 114). Planted: 0.4.
  const ARM = [930 / 1280, 650 / 720, 990 / 1280, 700 / 720] as const, FLOOR = [650 / 1280, 620 / 720, 750 / 1280, 700 / 720] as const;
  await es(page, 'ES.setLook(ES.state().yaw, 0)');
  await sleep(500);
  const litImg = await shot(page);
  await page.screenshot({ path: info.outputPath('lit-spawn.png') });
  await hold([0.4, own[1], own[2]]);
  await sleep(500);
  const litPlantImg = await shot(page);
  await hold(null);
  const lit = { arm: meanLuma(litImg, ...ARM), floor: meanLuma(litImg, ...FLOOR), planted: meanLuma(litPlantImg, ...ARM) };
  const spot = await es(page, `(() => { const r = window.__app.game.currentRound; const sim = ES.sim(); const lit = r.view.fixtures().filter((f) => f.mode !== 'off');
    let best = null;
    for (const c of r.layout.cells) { if (c.zone === 'void') continue; const p = { x: (c.cx + 0.5) * 2.5, y: 0, z: (c.cz + 0.5) * 2.5 };
      if (!sim.nav.isWalkable(p) || sim.collision.overlapsCapsule(p, 0.3, 1.75)) continue;
      const m = Math.min(...lit.map((f) => Math.hypot(f.pos.x - p.x, f.pos.z - p.z) - f.range));
      if (!best || m > best.m) best = { ...p, m }; }
    return best; })()`);
  await es(page, `ES.debugMove(${spot.x}, ${spot.z})`);
  await sleep(400);
  await page.keyboard.press('KeyF');
  await es(page, 'ES.setLook(ES.state().yaw, -0.1)');
  await sleep(700);
  const HAND = [0.64, 0.72, 0.8, 0.99] as const, ROOM = [0.2, 0.2, 0.8, 0.65] as const;
  const measure = async (label: string) => {
    const img = await shot(page);
    await page.screenshot({ path: info.outputPath(`${label}.png`) });
    return { hand: lumaPct(img, 0.9, ...HAND), room: lumaPct(img, 0.9, ...ROOM), handMean: meanLuma(img, ...HAND) };
  };
  const dark = await measure('dark-flashlight-off');
  await hold([1, 0.02, 1]);
  await sleep(500);
  const planted = await measure('dark-planted-wave3');
  await hold(null);
  // in the beam: a wall about 0.9 m ahead
  const wall = await es(page, `(() => { const s = ES.state(); const sim = ES.sim(); let best = null;
    for (let k = 0; k < 24; k++) { const y = k * Math.PI / 12; const d = { x: -Math.sin(y), y: 0, z: -Math.cos(y) }; const h = sim.collision.raycast(s.eye, d, 6);
      if (h && h.dist > 1.3 && (!best || h.dist < best.dist)) best = { y, dist: h.dist, x: s.eye.x + d.x * h.dist, z: s.eye.z + d.z * h.dist, dx: d.x, dz: d.z }; }
    return best; })()`);
  await es(page, `ES.debugMove(${wall.x - wall.dx * 0.9}, ${wall.z - wall.dz * 0.9})`);
  await sleep(300);
  await es(page, `ES.setLook(${wall.y}, -0.05)`);
  await page.keyboard.press('KeyF');
  await sleep(900);
  const beam = await measure('beam-wall');
  note('lit room', `spawn, beam on the floor, level look: forearm mean ${lit.arm.toFixed(1)} by the floor's ${lit.floor.toFixed(1)}; planted viewmodel.light 0.4: forearm ${lit.planted.toFixed(1)}`);
  note('hands', `dark spot ${JSON.stringify(spot)}: hand p90 ${dark.hand.toFixed(1)} vs room p90 ${dark.room.toFixed(1)} (mean ${dark.handMean.toFixed(1)}); planted wave-3 light: hand p90 ${planted.hand.toFixed(1)} vs room ${planted.room.toFixed(1)}; in the beam at a wall ${wall.dist.toFixed(2)} -> 0.9 m: hand mean ${beam.handMean.toFixed(1)}, p90 ${beam.hand.toFixed(1)}`);
  expect(lit.arm, 'the arm is not a black cut-out in a lit room').toBeGreaterThan(15);
  expect(lit.planted, 'planted: viewmodel.light 0.4 makes it one').toBeLessThan(15);
  expect(dark.hand, 'the hand stands out of the dark room').toBeLessThanOrEqual(dark.room * 2.2 + 4);
  expect(planted.hand, 'planted: wave 3 light makes it stand out').toBeGreaterThan(dark.hand * 1.5);
  expect(beam.handMean, 'readable in the beam').toBeGreaterThan(dark.handMean + 15);
  expect(c.errors).toEqual([]);
});
