// Every floor (?floor=) and every monster kind (?monster=) boots a solo round: zero console errors, the level the
// round asked for is the one built, the frame is not black (the flashlight on the floor ahead), the objective lines
// (exit, and the shot unless the floor asks for none: the finale) are resolved Greek strings shown in the DOM, and the monster bodies are the kind asked for (count from
// monsters.json). Numbers are printed per case. Floors the level workstream has not built yet fall back to another
// floor's layout: that is reported (layout floor vs asked) and fails, it is not hidden.
import { expect, test, type Page } from '@playwright/test';
import { collect, es, meanLuma, shot, sleep, waitReady } from './helpers';
import { readFileSync } from 'node:fs';

const monsters = JSON.parse(readFileSync('src/config/monsters.json', 'utf8')) as Record<string, { count: number }>;
const objectives = JSON.parse(readFileSync('src/config/objectives.json', 'utf8')) as { floors: Record<string, { shots: Record<string, number> }> };
/** a floor whose objectives.json pool weighs no shot kind asks for no shot (the finale, DECISIONS 16): one HUD line */
const hasShot = (floor: string) => Object.values(objectives.floors[floor]?.shots ?? { any: 1 }).some((w) => w > 0);

const FLOORS = ['lobby', 'rooms', 'basement', 'pool', 'penthouse', 'finale'] as const;
const KINDS = ['clerk', 'mannequins', 'pool_lady', 'guest214'] as const;

interface Case { floor: string; monster: string }
const CASES: Case[] = [
  ...FLOORS.map((floor) => ({ floor, monster: 'clerk' })),
  ...KINDS.filter((k) => k !== 'clerk').map((monster) => ({ floor: 'lobby', monster })),
];

async function bootSolo(page: Page, c: Case): Promise<void> {
  await page.goto(`/?autostart=solo&quality=low&seed=4242&nomonster=1&floor=${c.floor}&monster=${c.monster}`);
  await waitReady(page, 120_000);
  await sleep(1500);
}

for (const c of CASES) {
  test(`solo floor=${c.floor} monster=${c.monster}`, async ({ page }, info) => {
    const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[floors ${c.floor}/${c.monster}] ${type}: ${description}`); };
    const log = collect(page);
    await bootSolo(page, c);

    const lv = await es(page, 'ES.level()');
    note('layout', `floor ${lv.floor} ${lv.w}x${lv.h} rooms ${lv.rooms} doors ${lv.doors} props ${lv.props} lights ${lv.lights} walkable ${lv.walkable}`);
    expect(lv.floor, `asked for floor ${c.floor}, the level built ${lv.floor}`).toBe(c.floor);
    expect(lv.walkable).toBeGreaterThan(20);

    const st = await es(page, 'ES.state()');
    note('objective', JSON.stringify(st.objectiveText));
    expect(st.objectiveText.length, 'the exit line, and the shot line when the floor asks for a shot').toBe(hasShot(c.floor) ? 2 : 1);
    for (const line of st.objectiveText as string[]) {
      expect(line).not.toMatch(/^[a-z_]+(\.[a-z_]+)+/); // a raw string key means a missing string
      await expect(page.getByText(line, { exact: false }).first()).toBeVisible();
    }

    const kinds = (st.monsters as Array<{ kind: string }>).map((m) => m.kind);
    const want = monsters[c.monster].count;
    note('monsters', `${kinds.join(',')} (monsters.json count ${want})`);
    expect(kinds.length).toBe(want);
    for (const k of kinds) expect(k).toBe(c.monster);

    // the frame is not black: look down at the floor ahead with the flashlight on
    await es(page, 'ES.setLook(ES.state().yaw, -0.45)');
    await sleep(400);
    const img = await shot(page);
    const centre = meanLuma(img, 0.38, 0.45, 0.62, 0.7);
    const whole = meanLuma(img);
    await page.screenshot({ path: info.outputPath(`${c.floor}-${c.monster}.png`) });
    note('luma', `centre ${centre.toFixed(2)} whole ${whole.toFixed(2)}`);
    expect(centre).toBeGreaterThan(6);

    const fs = await es(page, 'ES.frameStats(1)');
    note('renderer', `programs ${fs.programsNow} quality ${fs.quality}`);
    const missing = await es(page, 'ES.missingStrings()');
    note('missingStrings', JSON.stringify(missing));
    note('console errors', String(log.errors.length));
    for (const e of log.errors) console.log('  ' + e);
    expect(log.errors).toEqual([]);
  });
}

// ── wave 4, DECISIONS 23: the escape payoff. The exit is opened (the Sim's own openExit, as the last item would), the
//    player walks to it and uses it (a real 'use' action); its own 'escaped' event moves the camera out through the
//    exit door to the outside the level builds behind it (LevelView.outside()). Measured: where the camera is when the
//    move ends (past the door along the way out, outside the building's cells, looking out), and what it sees (the
//    frame is not black: the sky, the sea). The camera at the moment of the escape, before the move, is the planted
//    opposite: still inside, at the door.
const ESC_FLOORS = ['lobby', 'rooms', 'basement', 'pool', 'penthouse'] as const;
const clientEscape = (JSON.parse(readFileSync('src/config/client.json', 'utf8')) as { escape: { seconds: number } }).escape;
for (const floor of ESC_FLOORS) {
  test(`escape payoff floor=${floor}: out through the exit, the hotel behind`, async ({ page }, info) => {
    const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[escape ${floor}] ${type}: ${description}`); };
    const log = collect(page);
    await page.goto(`/?autostart=solo&quality=low&seed=4242&nomonster=1&nodirector=1&floor=${floor}`);
    await waitReady(page, 120_000);
    await sleep(1000);
    await page.evaluate(() => { const a = (window as unknown as { __app: { showDebrief: unknown } }).__app; a.showDebrief = () => undefined; });
    const outside = await es(page, 'window.__app.game.currentRound.view.outside?.() ?? null');
    note('outside', JSON.stringify(outside));
    const ex = await es(page, `(() => { const sim = ES.sim(); sim.openExit(); const L = sim.layout; const d = L.doors.find((x) => x.id === L.exit.doorId);
      // stand in front of the exit on the corridor side (the owner cell side), facing it
      const side = Math.sign((L.exit.outside.x - L.exit.pos.x) * Math.sin(d.yaw) + (L.exit.outside.z - L.exit.pos.z) * Math.cos(d.yaw)) || 1;
      const p = { x: L.exit.pos.x - Math.sin(d.yaw) * side * 1.1, z: L.exit.pos.z - Math.cos(d.yaw) * side * 1.1 };
      return { exit: L.exit, stand: p, open: sim.objective.state.exit.open }; })()`);
    note('exit', JSON.stringify(ex));
    expect(ex.open).toBe(true);
    await es(page, `ES.debugMove(${ex.stand.x}, ${ex.stand.z})`);
    await sleep(500);
    await es(page, `(() => { const s = ES.state(); const e = ${JSON.stringify(ex.exit.pos)}; ES.setLook(Math.atan2(-(e.x - s.eye.x), -(e.z - s.eye.z)), 0); })()`);
    await sleep(300);
    const cam0 = await es(page, 'ES.state().eye');
    await es(page, `ES.action({ a: 'use', id: '${ex.exit.id}' })`);
    // the camera is read in the page at the moment the escape shows: a round trip later (slow machine) it is on its way out
    const start = await page.waitForFunction(() => {
      const w = window as unknown as { __ES: { state(): { stats: { escapes: number } } | null }; __app: { game: { camera: { position: { x: number; z: number } } } } };
      if (!((w.__ES.state()?.stats.escapes ?? 0) > 0)) return null;
      const c = w.__app.game.camera.position;
      return { x: c.x, z: c.z };
    }, null, { timeout: 5000, polling: 'raf' }).then((h) => h.jsonValue(), () => null);
    if (!start) throw new Error('the use of the open exit did not escape the player');
    const camAt = async () => es(page, `(() => { const c = window.__app.game.camera; const d = c.getWorldDirection(new c.position.constructor()); return { x: c.position.x, y: c.position.y, z: c.position.z, dx: d.x, dy: d.y, dz: d.z }; })()`);
    await sleep(clientEscape.seconds * 1000 * 0.5);
    await page.screenshot({ path: info.outputPath(`${floor}-escape-mid.png`) });
    await sleep(clientEscape.seconds * 1000 * 0.6);
    const end = await camAt();
    const img = await shot(page);
    await page.screenshot({ path: info.outputPath(`${floor}-escape-end.png`) });
    const way = outside ? outside.out : (() => { const dx = ex.exit.outside.x - ex.exit.pos.x, dz = ex.exit.outside.z - ex.exit.pos.z, l = Math.hypot(dx, dz) || 1; return { x: dx / l, z: dz / l }; })();
    const past = (c: { x: number; z: number }) => (c.x - ex.exit.pos.x) * way.x + (c.z - ex.exit.pos.z) * way.z;
    const inside = (c: { x: number; z: number }) => es<boolean>(page, `(() => { const L = window.__app.game.currentRound.layout; const cx = Math.floor(${c.x} / 2.5), cz = Math.floor(${c.z} / 2.5);
      const cell = cx >= 0 && cz >= 0 && cx < L.w && cz < L.h ? L.cells[cz * L.w + cx] : null; return !!cell && cell.zone !== 'void'; })()`);
    const lookOut = end.dx * way.x + end.dz * way.z;
    const upper = meanLuma(img, 0.1, 0.05, 0.9, 0.45);
    note('camera', `eye before the use ${JSON.stringify(cam0)}; at the escape: past the exit ${past(start).toFixed(2)} m, in a building cell ${await inside(start)}; after ${clientEscape.seconds} s: past the exit ${past(end).toFixed(2)} m, in a building cell ${await inside(end)}, looking out ${lookOut.toFixed(2)}, upper frame luma ${upper.toFixed(2)}`);
    expect(past(start), 'planted opposite: the camera starts inside, at the door').toBeLessThan(0.5);
    expect(past(end), 'the camera went out through the exit').toBeGreaterThan(2);
    expect(lookOut, 'looking out, the hotel behind').toBeGreaterThan(0.7);
    if (outside) expect(await inside(end), 'outside the building').toBe(false);
    expect(upper, 'the outside is not a black frame (the sky, the moon, the sea)').toBeGreaterThan(8);
    note('console errors', String(log.errors.length));
    expect(log.errors).toEqual([]);
  });
}
