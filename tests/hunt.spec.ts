// Hunt mode (M3), 2 pages over the local transport: the host plays the Clerk (?mode=hunt&hunter=p1), one survivor.
// Measured: the hunter's camera is at the monster's eye (monsters.json height - client.json hunter.eyeBelowTopM) in
// hunter vision; noise events reach the hunter only and draw rings there (the survivor gets none); abilities fire
// (the host answers with a cooldown) and cool down; the hunter grabs the survivor in range with a real left click.
// One survivor = solo rules in the Sim: the grab ends the round, the monster wins.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, meanDiff, shot, sleep, waitReady } from './helpers';

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { height: number; count: number; hunt: { abilities: string[] } }>;
const client = JSON.parse(readFileSync('src/config/client.json', 'utf8')) as {
  hunter: { eyeBelowTopM: number }; abilitySounds: Record<string, string>; abilityReplacedSounds: Record<string, string>;
};
const hunt = JSON.parse(readFileSync('src/config/hunt.json', 'utf8')) as { abilities: Record<string, { cooldownS: number }> };

const Q = 'net=local&quality=low&seed=777';

test('hunt: hunter eye, rings on the hunter only, abilities cool down, the grab', async ({ context }, info) => {
  test.setTimeout(420_000); // two pages on one iGPU + waiting out a cooldown: the harness budget, not a criterion
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hunt] ${type}: ${description}`); };
  const hunter = await context.newPage();
  const logs = [collect(hunter, 'hunter ')];
  await hunter.goto(`/?${Q}&autostart=host&players=2&name=Hunter&mode=hunt&hunter=p1&monster=clerk`);
  await hunter.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(hunter, 'ES.joinCode()');
  const surv = await context.newPage();
  logs.push(collect(surv, 'survivor '));
  await surv.goto(`/?${Q}&autostart=join&code=${code}&name=Maria`);
  await waitReady(hunter);
  await waitReady(surv);
  await sleep(1500);

  // ── the hunter is the monster: hunter vision, eye at the monster's eye height, no PlayerSnap of its own
  const h0 = await es(hunter, 'ES.hunter()');
  note('hunter', JSON.stringify(h0));
  expect(h0, 'the host is not playing the monster').not.toBeNull();
  expect(h0.camMode).toBe('hunter');
  expect(h0.controlled).toBe('m1');
  const eyeWant = monsters.clerk.height - client.hunter.eyeBelowTopM;
  note('eye height', `${(h0.eye.y - h0.pos.y).toFixed(3)} m (want ${eyeWant.toFixed(3)})`);
  expect(Math.abs(h0.eye.y - h0.pos.y - eyeWant)).toBeLessThan(0.08); // head bob amplitude
  const sv0 = await es(surv, '({ role: ES.state().localId, camMode: ES.state().camMode, hunter: ES.hunter() })');
  note('survivor', JSON.stringify(sv0));
  expect(sv0.hunter).toBeNull();
  expect(sv0.camMode).toBe('eye');
  await hunter.screenshot({ path: info.outputPath('hunter-view.png') });

  // ── noise: the survivor runs a few metres from the monster's body, in its sight (DECISIONS 13: the monster player
  //    is shown only what its body would hear, hunt.json noiseToHunter); rings on the hunter, nothing on the survivor
  const near = await es(hunter, `(() => { const sim = ES.sim(); const m = sim.monsters.find((b) => b.controlledBy === 'p1') ?? sim.monsters[0];
    for (const d of [4, 5, 3, 6]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const p = { x: m.pos.x + Math.cos(a) * d, y: 0, z: m.pos.z + Math.sin(a) * d };
      if (sim.nav.isWalkable(p) && !sim.collision.overlapsCapsule(p, 0.3, 1.75) && sim.collision.lineOfSight({ ...p, y: 1.2 }, { x: m.pos.x, y: 1.2, z: m.pos.z })) return p; }
    return null; })()`);
  note('survivor moved near the monster', JSON.stringify(near));
  expect(near, 'no open spot a few metres from the monster').not.toBeNull();
  await es(hunter, `ES.sim().test.move('p2', ${JSON.stringify(near)})`);
  await sleep(800);
  await surv.bringToFront();
  for (const key of ['KeyW', 'KeyS', 'KeyA', 'KeyD']) {
    await surv.keyboard.down('ShiftLeft');
    await surv.keyboard.down(key);
    await sleep(700);
    await surv.keyboard.up(key);
    await surv.keyboard.up('ShiftLeft');
  }
  await hunter.bringToFront();
  await sleep(300);
  const h1 = await es(hunter, 'ES.hunter()');
  const hNoise = await es(hunter, 'ES.state().stats.noiseEvents');
  const sNoise = await es(surv, 'ES.state().stats.noiseEvents');
  note('noise', `hunter got ${hNoise} noise events, ${h1.ringsAdded} rings added, ${h1.rings} showing; survivor got ${sNoise}`);
  await hunter.screenshot({ path: info.outputPath('hunter-rings.png') });
  expect(hNoise).toBeGreaterThan(0);
  expect(h1.ringsAdded).toBeGreaterThan(0);
  expect(sNoise).toBe(0);

  // ── abilities fire once the round is in play, and cool down (lunge: always possible; bell: the lobby has one)
  await hunter.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 40_000, polling: 250 });
  // every sound each page plays from here on (ids and where), to check the abilities' world sounds
  for (const p of [hunter, surv]) {
    await p.evaluate(() => {
      const w = window as unknown as { __played: Array<{ id: string; pos: unknown }>; __app: { audio: { play(id: string, o?: { pos?: unknown }): unknown } } };
      w.__played = [];
      const a = w.__app.audio;
      const orig = a.play.bind(a);
      a.play = (id: string, o?: { pos?: unknown }) => { w.__played.push({ id, pos: o?.pos ?? null }); return orig(id, o); };
    });
  }
  const played = async (p: typeof hunter): Promise<string[]> => p.evaluate(() => (window as unknown as { __played: Array<{ id: string }> }).__played.map((x) => x.id));
  const keys = monsters.clerk.hunt.abilities.slice(0, 4);
  const fire = async (id: string) => {
    const k = `Digit${keys.indexOf(id) + 1}`;
    await hunter.keyboard.down(k);
    await sleep(120);
    await hunter.keyboard.up(k);
    await sleep(700);
    return (await es(hunter, 'ES.hunter().abilities')) as Array<{ id: string; left: number }>;
  };
  const lunge = (await fire('lunge')).find((a) => a.id === 'lunge')!;
  note('lunge', `left ${lunge.left} s after firing (hunt.json cooldown ${hunt.abilities.lunge.cooldownS} s)`);
  expect(lunge.left).toBeGreaterThan(0);
  const bell = (await fire('bell')).find((a) => a.id === 'bell')!;
  note('bell', `left ${bell.left} s after firing (cooldown ${hunt.abilities.bell.cooldownS} s)`);
  expect(bell.left).toBeGreaterThan(0);
  // the abilities' world sounds (client.json abilitySounds), on both pages; the bell scare's plain ring is replaced
  // by the hunt bell, never both (abilityReplacedSounds)
  await sleep(300);
  const hp = await played(hunter), sp = await played(surv);
  const snd = client.abilitySounds;
  note('sounds', `hunter: ${JSON.stringify(hp)} | survivor: ${JSON.stringify(sp)}`);
  for (const list of [hp, sp]) {
    expect(list).toContain(snd.lunge);
    expect(list).toContain(snd.bell);
    expect(list).not.toContain(client.abilityReplacedSounds.bell);
  }
  await hunter.screenshot({ path: info.outputPath('hunter-hud-cooling.png') });
  await sleep((hunt.abilities.lunge.cooldownS + 0.5) * 1000);
  const after = ((await es(hunter, 'ES.hunter().abilities')) as Array<{ id: string; left: number }>).find((a) => a.id === 'lunge')!;
  note('lunge after cooldown', `left ${after.left} s`);
  expect(after.left).toBe(0);

  // ── the survivors' flashlights are seen by the hunter: from 3-5 m the survivor lights the floor between them; the
  //    hunter's frame with that beam on vs off (survivor presses F), against two frames with it off (noise floor)
  const view = await es(hunter, `(() => {
    const sim = ES.sim(); const p = [...sim.players.values()].find((q) => q.id === 'p2');
    for (const d of [4, 3.5, 4.5, 3, 5]) for (let k = 0; k < 16; k++) {
      const a = k * Math.PI / 8; const q = { x: p.pos.x + Math.cos(a) * d, y: 0, z: p.pos.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.35, 2.05)) continue;
      if (!sim.collision.lineOfSight({ ...q, y: 1.9 }, { x: p.pos.x, y: 0.3, z: p.pos.z })) continue;
      return { at: q, surv: p.pos };
    }
    return null;
  })()`);
  note('beam spot', JSON.stringify(view));
  expect(view).not.toBeNull();
  expect(await es(hunter, `ES.debugMove(${view.at.x}, ${view.at.z})`)).toBe(true);
  const mid = { x: (view.at.x + view.surv.x) / 2, z: (view.at.z + view.surv.z) / 2 };
  await sleep(400);
  await es(hunter, `(() => { const e = ES.hunter().eye; const dx = ${mid.x} - e.x, dz = ${mid.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(-e.y, Math.hypot(dx, dz))); })()`);
  await es(surv, `(() => { const e = ES.state().eye; const dx = ${mid.x} - e.x, dz = ${mid.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(-e.y, Math.hypot(dx, dz))); })()`);
  expect(await es(surv, 'ES.state().flashOn')).toBe(true);
  await sleep(800);
  const on1 = await shot(hunter);
  await hunter.screenshot({ path: info.outputPath('hunter-sees-beam.png') });
  await surv.keyboard.press('KeyF');
  await sleep(800);
  const off1 = await shot(hunter);
  await hunter.screenshot({ path: info.outputPath('hunter-beam-off.png') });
  await sleep(300);
  const off2 = await shot(hunter);
  await surv.keyboard.press('KeyF');
  await sleep(800);
  const on2 = await shot(hunter);
  const beam = Math.min(meanDiff(on1, off1), meanDiff(on2, off2));
  const beamNoise = meanDiff(off1, off2);
  note('survivor beam on the hunter', `on/off diff ${beam.toFixed(2)} (pairs ${meanDiff(on1, off1).toFixed(2)}, ${meanDiff(on2, off2).toFixed(2)}), noise floor ${beamNoise.toFixed(2)}`);
  expect(beam - beamNoise, 'the survivor\'s flashlight is not seen in the hunter\'s view').toBeGreaterThan(1);

  // ── the grab: the monster body on a walkable spot next to the survivor (host nav + collision, as the Sim sees it),
  //    facing the chest, one real left click
  const spot = await es(hunter, `(() => {
    const sim = ES.sim(); const p = [...sim.players.values()].find((q) => q.id === 'p2');
    for (const d of [0.8, 0.9, 1.0, 0.7]) for (let k = 0; k < 16; k++) {
      const a = k * Math.PI / 8; const q = { x: p.pos.x + Math.cos(a) * d, y: 0, z: p.pos.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.3, 2)) continue;
      if (!sim.collision.lineOfSight({ ...q, y: 1.8 }, { x: p.pos.x, y: 1.2, z: p.pos.z })) continue;
      return { at: q, surv: p.pos };
    }
    return null;
  })()`);
  note('grab spot', JSON.stringify(spot));
  expect(spot).not.toBeNull();
  expect(await es(hunter, `ES.debugMove(${spot.at.x}, ${spot.at.z})`)).toBe(true);
  await sleep(400);
  await es(hunter, `(() => { const h = ES.hunter(); const dx = ${spot.surv.x} - h.eye.x, dy = 1.2 - h.eye.y, dz = ${spot.surv.z} - h.eye.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await sleep(500);
  note('before grab', JSON.stringify(await es(hunter, '({ inRange: ES.hunter().inRange, pos: ES.hunter().pos, sent: ES.hunter().abilitiesSent })')));
  await hunter.screenshot({ path: info.outputPath('hunter-before-grab.png') });
  const box = await hunter.locator('canvas').first().boundingBox();
  await hunter.mouse.move((box?.x ?? 0) + (box?.width ?? 960) / 2, (box?.y ?? 0) + (box?.height ?? 540) / 2);
  await hunter.mouse.down({ button: 'left' });
  await sleep(80);
  await hunter.mouse.up({ button: 'left' });
  await sleep(150);
  await surv.bringToFront(); // each player's page is in front on their own machine
  const grabbed = await surv.waitForFunction(() => {
    const es = (window as unknown as { __ES: { state(): { catchT: number; life: string } | null; result(): unknown } }).__ES;
    const s = es.state();
    return !!es.result() || (!!s && (s.catchT >= 0 || s.life !== 'alive'));
  }, null, { timeout: 20_000, polling: 100 }).then(() => true, () => false);
  note('after click (host sim)', JSON.stringify(await es(hunter, `({ sent: ES.hunter()?.abilitiesSent, grab: ES.hunter()?.abilities?.[0], monster: ES.sim().monsters[0].pos, p2: [...ES.sim().players.values()].find((q) => q.id === 'p2')?.life })`).catch((e) => String(e))));
  note('survivor page', JSON.stringify(await es(surv, `({ life: ES.state()?.life, catchT: ES.state()?.catchT, phase: ES.state()?.phase, snaps: ES.state()?.stats.snapsIn, events: ES.state()?.stats.eventsIn, screen: ES.screen(), result: !!ES.result() })`).catch((e) => String(e))));
  expect(grabbed, 'the grab did not catch the survivor').toBe(true);
  const caught = await es(surv, '({ catchT: ES.state()?.catchT ?? null, life: ES.state()?.life ?? null })');
  note('survivor after grab', JSON.stringify(caught));
  await surv.screenshot({ path: info.outputPath('survivor-caught.png') });
  await sleep(1500);
  // one survivor plays by solo rules (caught = over) or is downed; end the round either way and read the winner
  if (!(await es(surv, '!!ES.result()'))) await es(hunter, 'ES.debugEnd()');
  await surv.waitForFunction(() => !!(window as unknown as { __ES: { result(): unknown } }).__ES.result(), null, { timeout: 20_000 });
  const res = await es(surv, '({ outcome: ES.result().outcome, monsterWon: ES.result().monsterWon })');
  note('result', JSON.stringify(res));
  expect(res.monsterWon).toBe(true);

  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// The Mannequins' hunter drives ONE body of several: 'swap' (a real key press) moves control (and the view) into
// another body; a body a survivor looks at is frozen (statue brain) and the hunt HUD says so ("observed" line in the
// DOM); when nobody looks, the line goes away. The survivor is put in front of the body on the host (the Sim's
// own position) and its predicted body is teleported to match.
test('hunt (mannequins): swap changes body, a watched body is frozen and the HUD says so', async ({ context }, info) => {
  test.setTimeout(420_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hunt-mq] ${type}: ${description}`); };
  const hunter = await context.newPage();
  const logs = [collect(hunter, 'hunter ')];
  await hunter.goto(`/?${Q}&autostart=host&players=2&name=Hunter&mode=hunt&hunter=p1&monster=mannequins`);
  await hunter.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(hunter, 'ES.joinCode()');
  const surv = await context.newPage();
  logs.push(collect(surv, 'survivor '));
  await surv.goto(`/?${Q}&autostart=join&code=${code}&name=Maria`);
  await waitReady(hunter);
  await waitReady(surv);
  await hunter.bringToFront();
  await hunter.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 40_000, polling: 250 });

  const h0 = await es(hunter, 'ES.hunter()');
  const bodies = await es(hunter, 'ES.sim().monsters.length');
  note('start', `controls ${h0.controlled} of ${bodies} bodies; keys ${JSON.stringify(h0.abilities.map((a: { id: string }) => a.id))}`);
  expect(bodies).toBe(monsters.mannequins.count);
  const idx = monsters.mannequins.hunt.abilities.indexOf('swap');
  expect(idx).toBeGreaterThanOrEqual(0);
  // the survivor's side: what a per-body rule (a body's driver going to nobody) would say - the planted opposite of the
  // 'monster player left' check below
  await surv.evaluate(() => {
    const w = window as unknown as { __perBody: number; __app: { game: { currentRound: { latest: { monsters: Array<{ id: string; controlledBy: string | null }> } | null } | null } } };
    w.__perBody = 0;
    const prev = new Map<string, string | null>();
    const tick = () => { for (const m of w.__app.game.currentRound?.latest?.monsters ?? []) { if (prev.get(m.id) && !m.controlledBy) w.__perBody++; prev.set(m.id, m.controlledBy); } requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  await hunter.keyboard.down(`Digit${idx + 1}`);
  await sleep(120);
  await hunter.keyboard.up(`Digit${idx + 1}`);
  await sleep(1200);
  const h1 = await es(hunter, 'ES.hunter()');
  note('after swap', `controls ${h1.controlled} at ${JSON.stringify(h1.pos)} (host ${JSON.stringify(h1.hostPos)}); swap left ${h1.abilities.find((a: { id: string }) => a.id === 'swap')?.left} s`);
  expect(h1.controlled).not.toBe(h0.controlled);
  expect(Math.hypot(h1.pos.x - h1.hostPos.x, h1.pos.z - h1.hostPos.z)).toBeLessThan(0.5); // the view jumped into the new body
  // nobody left: the survivor is not told the monster player did (review: the Mannequins' every swap said so)
  const told = await es(surv, `({ left: ES.state().stats.hunterLeft, perBody: window.__perBody, toasts: [...document.querySelectorAll('.es-toast')].map((e) => e.innerText) })`);
  note('survivor after the swap', `'monster player left' toasts ${told.left} (${JSON.stringify(told.toasts)}); planted per-body rule: ${told.perBody} body(ies) lost their driver`);
  expect(told.left).toBe(0);
  expect(told.perBody, 'planted: a per-body rule would have told them').toBeGreaterThan(0);

  // the survivor stands in front of the controlled body and looks at it
  const body = h1.hostPos as { x: number; z: number };
  const spot = await es(hunter, `(() => { const b = ${JSON.stringify(body)}; const sim = ES.sim();
    for (const d of [3, 2.5, 4, 2]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const q = { x: b.x + Math.cos(a) * d, y: 0, z: b.z + Math.sin(a) * d };
      if (sim.nav.isWalkable(q) && !sim.collision.overlapsCapsule(q, 0.3, 1.75) && sim.collision.lineOfSight({ ...q, y: 1.6 }, { x: b.x, y: 1.2, z: b.z })) return q; }
    return null; })()`);
  note('watch spot', JSON.stringify(spot));
  expect(spot).not.toBeNull();
  await es(hunter, `(() => { const p = ES.sim().players.get('p2'); p.pos = { x: ${spot.x}, y: 0, z: ${spot.z} }; })()`);
  await es(surv, `ES.teleport(${spot.x}, ${spot.z})`);
  await sleep(400);
  await es(surv, `(() => { const e = ES.state().eye; const dx = ${body.x} - e.x, dy = 1.2 - e.y, dz = ${body.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await sleep(1500);
  const h2 = await es(hunter, 'ES.hunter()');
  const line = hunter.locator('.es-hunt-observed');
  const shown = await line.isVisible();
  note('watched', `observed ${h2.observed} pose ${h2.pose}; HUD line visible ${shown} (${JSON.stringify(await line.innerText().catch(() => ''))})`);
  await hunter.screenshot({ path: info.outputPath('mannequin-hunter-observed.png') });
  expect(h2.observed).toBe(true);
  expect(h2.pose).toBe('frozen');
  expect(shown).toBe(true);
  // a frozen body does not move: W held for a second
  const p0 = (await es(hunter, 'ES.hunter()')).hostPos;
  await hunter.keyboard.down('KeyW');
  await sleep(1000);
  await hunter.keyboard.up('KeyW');
  const p1 = (await es(hunter, 'ES.hunter()')).hostPos;
  note('frozen move', `host body moved ${Math.hypot(p1.x - p0.x, p1.z - p0.z).toFixed(3)} m with W held 1 s`);
  expect(Math.hypot(p1.x - p0.x, p1.z - p0.z)).toBeLessThan(0.05);

  // the survivor looks away: the line goes away (planted opposite of the check above)
  await es(surv, `(() => { const s = ES.state(); ES.setLook(s.yaw + Math.PI, 0); })()`);
  await sleep(1500);
  const h3 = await es(hunter, 'ES.hunter()');
  note('unwatched', `observed ${h3.observed} pose ${h3.pose}; HUD line visible ${await line.isVisible()}`);
  expect(h3.observed).toBe(false);
  expect(await line.isVisible()).toBe(false);

  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// The Sim holds the monster body for the whole arrival phase: the hunter's predicted body must stay on the host's
// (no walking off and snapping back), the prompt line says why and how long, abilities are refused locally (nothing
// sent). The opposite case: once the round is in play, the same W moves the body. Then E (a real key): the hunter
// opens a closed door it faces (the host's door state flips), and opens the hide spot a survivor hides in: the
// survivor is caught (simcore hunterUse). One survivor = solo rules: that catch ends the round.
test('hunt: held during arrival; E opens a door and a hide spot', async ({ context }, info) => {
  test.setTimeout(420_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hunt-use] ${type}: ${description}`); };
  const hunter = await context.newPage();
  const logs = [collect(hunter, 'hunter ')];
  await hunter.goto(`/?${Q}&autostart=host&players=2&name=Hunter&mode=hunt&hunter=p1&monster=clerk`);
  await hunter.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(hunter, 'ES.joinCode()');
  const surv = await context.newPage();
  logs.push(collect(surv, 'survivor '));
  await surv.goto(`/?${Q}&autostart=join&code=${code}&name=Maria`);
  // ── arrival, measured from the moment the hunter's page is in the round (the survivor's page may still be loading:
  //    the arrival runs from the round start, and on a loaded machine the pages are ready 11-14 s into its 20 s, each
  //    page round trip then taking up to a second). The page samples itself every 100 ms (body, host body, phase,
  //    prompt, counters) while keys 1-2 are pressed and W is held; only samples still in 'arrival' count.
  await waitReady(hunter);
  await hunter.bringToFront();
  await hunter.waitForFunction(() => !!(window as unknown as { __ES: { hunter(): { controlled: string | null } | null } }).__ES.hunter()?.controlled, null, { timeout: 20_000 });
  await hunter.evaluate(() => {
    const w = window as unknown as { __arr: unknown[]; __ES: { hunter(): Record<string, unknown> | null } };
    w.__arr = [];
    const t0 = performance.now();
    const f = () => {
      const h = w.__ES.hunter();
      const el = document.querySelector('.es-prompt') as HTMLElement | null;
      if (h) w.__arr.push({ t: Math.round(performance.now() - t0), phase: h.phase, simTime: h.simTime, pos: h.pos, hostPos: h.hostPos, reconciles: h.reconciles, sent: h.abilitiesSent, denied: h.heldDenied, prompt: el && el.offsetParent !== null ? el.textContent : null });
      if (performance.now() - t0 < 4000) setTimeout(f, 100);
    };
    f();
  });
  for (const k of ['Digit1', 'Digit2']) { await hunter.keyboard.down(k); await sleep(60); await hunter.keyboard.up(k); }
  await hunter.keyboard.down('KeyW');
  await sleep(2500);
  await hunter.keyboard.up('KeyW');
  await hunter.screenshot({ path: info.outputPath('hunter-arrival.png') });
  type ArrSample = { t: number; phase: string; simTime: number; pos: { x: number; z: number }; hostPos: { x: number; z: number }; reconciles: number; sent: number; denied: number; prompt: string | null };
  const arr = (await hunter.evaluate(() => (window as unknown as { __arr: unknown[] }).__arr)) as ArrSample[];
  const inArrival = arr.filter((h) => h.phase === 'arrival');
  const a0 = arr[0];
  note('arrival start', `phase ${a0?.phase} at sim ${a0?.simTime?.toFixed(2)} s, body ${JSON.stringify(a0?.pos)} host ${JSON.stringify(a0?.hostPos)}, reconciles ${a0?.reconciles}`);
  expect(a0?.phase, 'the round left arrival before the test could look at it').toBe('arrival');
  const lastA = inArrival[inArrival.length - 1];
  const gapMax = Math.max(...inArrival.map((h) => Math.hypot(h.pos.x - h.hostPos.x, h.pos.z - h.hostPos.z)));
  const moved = Math.max(...inArrival.map((h) => Math.hypot(h.pos.x - a0.pos.x, h.pos.z - a0.pos.z)));
  const waitText = inArrival.find((h) => h.prompt)?.prompt ?? '';
  note('arrival prompt', JSON.stringify(waitText));
  note('arrival, W held', `${inArrival.length} samples (${((lastA.t - a0.t) / 1000).toFixed(2)} s) in arrival of ${arr.length}; predicted body moved ${moved.toFixed(3)} m, gap to the host body max ${gapMax.toFixed(3)} m, reconciles ${a0.reconciles} -> ${lastA.reconciles}; keys 1-2: abilities sent ${a0.sent} -> ${lastA.sent}, refused locally ${lastA.denied}`);
  expect(inArrival.length, 'too little of the arrival left to watch W being held (NOT EXERCISED)').toBeGreaterThanOrEqual(8);
  expect(waitText).toMatch(/\d:\d\d/);
  expect(moved).toBeLessThan(0.05);
  expect(gapMax).toBeLessThan(0.05);
  expect(lastA.reconciles).toBe(a0.reconciles);
  expect(lastA.sent).toBe(a0.sent);
  expect(lastA.denied).toBeGreaterThanOrEqual(2);
  await waitReady(surv);

  // ── the opposite: in play, the same W moves the body (and the prompt no longer says "wait")
  await hunter.waitForFunction(() => (window as unknown as { __ES: { state(): { phase: string } } }).__ES.state().phase === 'play', null, { timeout: 40_000, polling: 250 });
  await sleep(300);
  const p0 = await es(hunter, 'ES.hunter()');
  await hunter.keyboard.down('KeyW');
  await sleep(1000);
  await hunter.keyboard.up('KeyW');
  await sleep(500);
  const p1 = await es(hunter, 'ES.hunter()');
  const playMoved = Math.hypot(p1.hostPos.x - p0.hostPos.x, p1.hostPos.z - p0.hostPos.z);
  note('play, W held 1 s', `host body moved ${playMoved.toFixed(3)} m`);
  expect(playMoved).toBeGreaterThan(0.5);

  // ── a closed, unlocked door: the hunter 1.1 m in front of it, facing its middle, one real E
  const door = await es(hunter, `(() => {
    const sim = ES.sim(); const L = window.__app.game.currentRound.layout;
    for (const d of L.doors) {
      const rt = sim.doorById.get(d.id); if (!rt || rt.open || rt.locked || d.kind === 'exit' || d.kind === 'elevator') continue;
      for (const s of [1, -1]) {
        const q = { x: d.pos.x - Math.sin(d.yaw) * 1.1 * s, y: 0, z: d.pos.z - Math.cos(d.yaw) * 1.1 * s };
        if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.35, 2.05)) continue;
        return { id: d.id, at: q, pos: d.pos };
      }
    }
    return null;
  })()`);
  note('door', JSON.stringify(door));
  expect(door).not.toBeNull();
  expect(await es(hunter, `ES.debugMove(${door.at.x}, ${door.at.z})`)).toBe(true);
  await sleep(400);
  await es(hunter, `(() => { const e = ES.hunter().eye; const dx = ${door.pos.x} - e.x, dy = 1.0 - e.y, dz = ${door.pos.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await sleep(400);
  const d0 = await es(hunter, `({ target: ES.hunter().useTarget, prompt: document.querySelector('.es-prompt')?.innerText ?? '', open: ES.sim().doorById.get('${door.id}').open, uses: ES.hunter().uses })`);
  note('facing the door', JSON.stringify(d0));
  await hunter.screenshot({ path: info.outputPath('hunter-door-prompt.png') });
  expect(d0.target?.id).toBe(door.id);
  expect(d0.open).toBe(false);
  await hunter.keyboard.press('KeyE');
  await sleep(600);
  const d1 = await es(hunter, `({ open: ES.sim().doorById.get('${door.id}').open, uses: ES.hunter().uses, client: window.__app.game.currentRound.model.doors.get('${door.id}')?.open })`);
  note('after E', `host door open ${d1.open}, client model open ${d1.client}, uses sent ${d0.uses} -> ${d1.uses}`);
  await hunter.screenshot({ path: info.outputPath('hunter-door-opened.png') });
  expect(d1.uses).toBe(d0.uses + 1);
  expect(d1.open, 'E did not open the door on the host').toBe(true);

  // ── a hide spot with the survivor inside: the survivor hides (the host's body put at the spot's exit, a 'use'),
  //    then the hunter stands at the exit, faces the spot, one real E
  const spot = await es(hunter, `(() => {
    const sim = ES.sim(); const g = window.__app.game; const L = g.currentRound.layout;
    const inter = new Map(g.currentRound.view.interactables().map((i) => [i.id, i]));
    for (const h of L.hideSpots) {
      const ip = inter.get(h.id); if (!ip) continue;
      if (!sim.nav.isWalkable(h.exit) || sim.collision.overlapsCapsule(h.exit, 0.35, 2.05)) continue;
      return { id: h.id, kind: h.kind, exit: h.exit, aim: ip.pos };
    }
    return null;
  })()`);
  note('hide spot', JSON.stringify(spot));
  expect(spot).not.toBeNull();
  // intents already in flight from the old position can pull the host body back a little: put it there until it stays
  let hostAt = Infinity;
  for (let k = 0; k < 4 && hostAt > 0.1; k++) {
    await es(hunter, `(() => { const p = ES.sim().players.get('p2'); p.pos = { x: ${spot.exit.x}, y: 0, z: ${spot.exit.z} }; })()`);
    await es(surv, `ES.teleport(${spot.exit.x}, ${spot.exit.z})`);
    await sleep(700);
    const hp = await es(hunter, "ES.sim().players.get('p2').pos");
    hostAt = Math.hypot(hp.x - spot.exit.x, hp.z - spot.exit.z);
  }
  note('survivor at the exit', `host body ${hostAt.toFixed(3)} m from the spot's exit`);
  let hiddenOk = false;
  for (let k = 0; k < 3 && !hiddenOk; k++) {
    await es(surv, `ES.action({ a: 'use', id: '${spot.id}' })`);
    hiddenOk = await surv.waitForFunction((id) => (window as unknown as { __ES: { state(): { hiddenIn: string | null } } }).__ES.state().hiddenIn === id, spot.id, { timeout: 4_000 }).then(() => true, () => false);
  }
  if (!hiddenOk) note('survivor did not hide', JSON.stringify(await es(hunter, "(() => { const p = ES.sim().players.get('p2'); return { pos: p.pos, life: p.life, hiddenIn: p.hiddenIn }; })()")));
  expect(hiddenOk, 'the survivor could not hide (test setup)').toBe(true);
  note('survivor', `hidden in ${await es(surv, 'ES.state().hiddenIn')} (host ${await es(hunter, "ES.sim().players.get('p2').hiddenIn")})`);
  // the hunter's own intents in flight from the door can pull the host body back: put it there until it stays
  let bodyAt = Infinity;
  for (let k = 0; k < 4 && bodyAt > 0.1; k++) {
    expect(await es(hunter, `ES.debugMove(${spot.exit.x}, ${spot.exit.z})`)).toBe(true);
    await sleep(700);
    const hp = (await es(hunter, 'ES.hunter()')).hostPos;
    bodyAt = Math.hypot(hp.x - spot.exit.x, hp.z - spot.exit.z);
  }
  note('hunter at the exit', `host body ${bodyAt.toFixed(3)} m from the spot's exit`);
  await es(hunter, `(() => { const e = ES.hunter().eye; const dx = ${spot.aim.x} - e.x, dy = ${spot.aim.y} - e.y, dz = ${spot.aim.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await sleep(400);
  const s0 = await es(hunter, `({ target: ES.hunter().useTarget, prompt: document.querySelector('.es-prompt')?.innerText ?? '', uses: ES.hunter().uses, grabLeft: ES.hunter().abilities[0].left })`);
  note('facing the hide spot', JSON.stringify(s0));
  await hunter.screenshot({ path: info.outputPath('hunter-hide-prompt.png') });
  expect(s0.target?.id).toBe(spot.id);
  await hunter.keyboard.press('KeyE');
  await surv.bringToFront();
  const caught = await surv.waitForFunction(() => {
    const e = (window as unknown as { __ES: { state(): { catchT: number; life: string; hiddenIn: string | null } | null; result(): unknown } }).__ES;
    const s = e.state();
    return !!e.result() || (!!s && (s.catchT >= 0 || s.life !== 'alive'));
  }, null, { timeout: 15_000, polling: 100 }).then(() => true, () => false);
  const after = await es(surv, '({ life: ES.state()?.life ?? null, catchT: ES.state()?.catchT ?? null, hiddenIn: ES.state()?.hiddenIn ?? null, result: ES.result() ? ES.result().outcome : null })');
  note('after E at the hide spot', `${JSON.stringify(after)}; hunter uses ${s0.uses} -> ${await es(hunter, 'ES.hunter()?.uses ?? null').catch(() => 'n/a')}`);
  if (!caught) {
    note('host on failure', JSON.stringify(await es(hunter, `(() => { const sim = ES.sim(); const m = sim.monsters.find((q) => q.controlledBy === 'p1'); const h = sim.hideById.get('${spot.id}');
      return { phase: sim.phase, body: m?.pos, toExit: m ? Math.hypot(m.pos.x - ${spot.exit.x}, m.pos.z - ${spot.exit.z}) : null, occupant: h?.occupant, grabReadyAt: sim.hunt?.readyAt?.grab ?? null, time: sim.time,
        p2: (() => { const p = sim.players.get('p2'); return { life: p.life, hiddenIn: p.hiddenIn }; })(),
        // events the Sim emitted that the host session never drained (read last: this takes them out of the Sim)
        stranded: sim.drainEvents().map((x) => x.ev.e) }; })()`).catch((e) => String(e))));
  }
  expect(caught, 'E at the occupied hide spot did not catch the survivor').toBe(true);

  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// Wave 4 (playtest: when the monster player left mid-round, survivors got no message; the body stood still, then the
// computer silently took over). A joiner plays the Clerk (hunter=p2); its page closes mid-round; the host survivor is
// told (client.toast.hunter_left) once the body loses its driver.
test('hunt: the monster player leaves mid-round and the survivors are told', async ({ context }, info) => {
  test.setTimeout(300_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[hunt-left] ${type}: ${description}`); };
  const host = await context.newPage();
  const logs = [collect(host, 'host ')];
  await host.goto(`/?${Q}&autostart=host&players=2&name=Host&mode=hunt&hunter=p2&monster=clerk`);
  await host.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(host, 'ES.joinCode()');
  const hunterPage = await context.newPage();
  await hunterPage.goto(`/?${Q}&autostart=join&code=${code}&name=Babis`);
  await waitReady(host);
  await waitReady(hunterPage);
  await sleep(1500);
  const driver0 = await es(host, `window.__app.game.currentRound.latest?.monsters.map((m) => m.controlledBy) ?? []`);
  note('before', `bodies driven by ${JSON.stringify(driver0)}; host toasts ${await es(host, 'ES.state().stats.hunterLeft')}`);
  expect(driver0).toContain('p2');
  const t0 = Date.now();
  await hunterPage.close();
  const told = await host.waitForFunction(() => (window as unknown as { __ES: { state(): { stats: { hunterLeft: number } } } }).__ES.state()?.stats.hunterLeft > 0, null, { timeout: 40_000, polling: 100 }).then(() => true, () => false);
  const text = await host.locator('.es-toasts').first().innerText().catch(() => '');
  await host.screenshot({ path: info.outputPath('hunter-left.png') });
  const driver1 = await es(host, `window.__app.game.currentRound.latest?.monsters.map((m) => m.controlledBy) ?? []`);
  note('after the close', `told ${told} after ${((Date.now() - t0) / 1000).toFixed(1)} s; bodies driven by ${JSON.stringify(driver1)}; toast "${text.replace(/\s+/g, ' ')}"`);
  expect(told).toBe(true);
  expect(text).toContain('Babis');
  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});
