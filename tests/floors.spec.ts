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
