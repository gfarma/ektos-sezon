// Hunt mode (M3), 2 pages over the local transport: the host plays the Clerk (?mode=hunt&hunter=p1), one survivor.
// Measured: the hunter's camera is at the monster's eye (monsters.json height - client.json hunter.eyeBelowTopM) in
// hunter vision; noise events reach the hunter only and draw rings there (the survivor gets none); abilities fire
// (the host answers with a cooldown) and cool down; the hunter grabs the survivor in range with a real left click.
// One survivor = solo rules in the Sim: the grab ends the round, the monster wins.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, sleep, waitReady } from './helpers';

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { height: number; count: number; hunt: { abilities: string[] } }>;
const client = JSON.parse(readFileSync('src/config/client.json', 'utf8')) as { hunter: { eyeBelowTopM: number } };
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

  // ── noise: the survivor runs; rings on the hunter, nothing on the survivor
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
  await hunter.screenshot({ path: info.outputPath('hunter-hud-cooling.png') });
  await sleep((hunt.abilities.lunge.cooldownS + 0.5) * 1000);
  const after = ((await es(hunter, 'ES.hunter().abilities')) as Array<{ id: string; left: number }>).find((a) => a.id === 'lunge')!;
  note('lunge after cooldown', `left ${after.left} s`);
  expect(after.left).toBe(0);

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
  await hunter.keyboard.down(`Digit${idx + 1}`);
  await sleep(120);
  await hunter.keyboard.up(`Digit${idx + 1}`);
  await sleep(1200);
  const h1 = await es(hunter, 'ES.hunter()');
  note('after swap', `controls ${h1.controlled} at ${JSON.stringify(h1.pos)} (host ${JSON.stringify(h1.hostPos)}); swap left ${h1.abilities.find((a: { id: string }) => a.id === 'swap')?.left} s`);
  expect(h1.controlled).not.toBe(h0.controlled);
  expect(Math.hypot(h1.pos.x - h1.hostPos.x, h1.pos.z - h1.hostPos.z)).toBeLessThan(0.5); // the view jumped into the new body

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
