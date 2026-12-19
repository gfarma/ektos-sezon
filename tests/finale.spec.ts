// M6 story, through the player's own inputs (real E presses; the body is moved next to things with the debug move):
//  - a story note picked up: the note reader opens over the view with that note, the Archive (localStorage progress)
//    stores it;
//  - the finale floor: the objective HUD names the checkout, the key(s) are taken to the reception bell, the round
//    ends with outcome finale_complete, the ending sequence plays, then the credits, then the debrief.
// Every number and state is printed. The host-side Sim picks which items are the real ones (decoys exist): the test
// reads that from the Sim only to choose where to walk; every change of state goes through the client's own path.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { collect, es, sleep, waitReady } from './helpers';

/** A walkable point 0.6–1.4 m from `target` with a clear line from the eye to it (as the host's Sim sees the level). */
async function spotNear(page: Page, target: { x: number; y: number; z: number }): Promise<{ x: number; z: number } | null> {
  return es(page, `(() => {
    const sim = ES.sim(); const t = ${JSON.stringify(target)};
    for (const d of [0.8, 1.0, 0.6, 1.2, 1.4]) for (let k = 0; k < 24; k++) {
      const a = k * Math.PI / 12; const q = { x: t.x + Math.cos(a) * d, y: 0, z: t.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.3, 1.75)) continue;
      if (!sim.collision.lineOfSight({ x: q.x, y: 1.62, z: q.z }, { x: t.x, y: t.y + 0.12, z: t.z })) continue;
      return { x: q.x, z: q.z };
    }
    return null;
  })()`);
}

/** Stand next to `target`, look at it, press E (a real key press). */
async function useAt(page: Page, target: { x: number; y: number; z: number }): Promise<boolean> {
  const at = await spotNear(page, target);
  if (!at) return false;
  expect(await es(page, `ES.debugMove(${at.x}, ${at.z})`)).toBe(true);
  await sleep(350);
  await es(page, `(() => { const s = ES.state(); const t = ${JSON.stringify(target)}; const dx = t.x - s.eye.x, dy = t.y + 0.05 - s.eye.y, dz = t.z - s.eye.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await sleep(250);
  await page.keyboard.press('KeyE');
  await sleep(700);
  return true;
}

test('note pickup: the reader opens and the Archive keeps it', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[note] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=4242&nomonster=1');
  await waitReady(page);
  await sleep(1000);
  const before = await es(page, 'JSON.parse(localStorage.getItem("es.progress") ?? "null")?.notes ?? []');
  const notes = await es(page, `ES.sim().items.filter((i) => i.kind === 'note' && !i.used).map((i) => ({ id: i.def.id, noteId: i.def.noteId ?? i.def.id, pos: i.pos }))`);
  note('notes in the level', JSON.stringify(notes.map((n: { noteId: string }) => n.noteId)));
  expect(notes.length, 'no story note placed on this floor').toBeGreaterThan(0);
  let picked: { noteId: string } | null = null;
  for (const n of notes) {
    if (!(await useAt(page, n.pos))) continue;
    if (await es(page, `ES.sim().items.find((i) => i.def.id === ${JSON.stringify(n.id)}).used`)) { picked = n; break; }
  }
  note('picked', JSON.stringify(picked));
  expect(picked, 'no note could be picked up with E').not.toBeNull();
  const open = await es(page, 'window.__app.ui.noteOpen');
  const reader = await page.locator('.es-note, [class*="note"]').first().innerText().catch(() => '');
  await page.screenshot({ path: info.outputPath('note-reader.png') });
  note('reader', `noteOpen ${open}; text ${JSON.stringify(reader.slice(0, 80))}`);
  expect(open).toBe(picked!.noteId);
  const after = await es(page, 'JSON.parse(localStorage.getItem("es.progress") ?? "null")?.notes ?? []');
  note('archive', `before ${before.length} after ${after.length} (has it: ${after.includes(picked!.noteId)})`);
  expect(after).toContain(picked!.noteId);
  // the use key puts the note down (after ui.json note.armS: the E that picked it up does not), the round goes on
  const armS = (JSON.parse(readFileSync('src/ui/ui.json', 'utf8')) as { note: { armS: number } }).note.armS;
  await sleep(armS * 1000 + 300);
  await page.keyboard.press('KeyE');
  await sleep(400);
  note('after E', `noteOpen ${await es(page, 'window.__app.ui.noteOpen')}`);
  expect(await es(page, 'window.__app.ui.noteOpen')).toBeNull();
  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});

test('finale: checkout at the reception bell ends the hotel, then the ending, the credits, the debrief', async ({ page }, info) => {
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[finale] ${type}: ${description}`); };
  const log = collect(page);
  await page.goto('/?autostart=solo&quality=low&seed=4242&nomonster=1&floor=finale');
  await waitReady(page, 120_000);
  await sleep(1000);
  const st = await es(page, 'ES.state()');
  note('objective', `${JSON.stringify(st.objectiveText)} exit ${JSON.stringify(st.objective.exit)}`);
  expect(st.objective.exit.kind).toBe('checkout');
  // the last shift has one goal, the checkout (DECISIONS 16): no shot line
  expect(st.objectiveText.length, 'objective lines on the finale').toBe(1);
  await expect(page.getByText(st.objectiveText[0], { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('finale-hud.png') });
  // the checkout line is ticked once the key is in (that exit never opens: the round ends at the bell). The client's
  // own objectiveLines() on the round with the key counted in, against the same with the key still out (planted).
  const tick = await es(page, `(() => { const g = window.__app.game; const r = g.currentRound; const o = r.model.objective;
    const at = (n) => g.objectiveLines({ ...r, model: { ...r.model, objective: { ...o, exit: { ...o.exit, inserted: n } } } })[0];
    return { out: at(0), in: at(o.exit.required) }; })()`);
  note('checkout tick', `key out: ${JSON.stringify(tick.out)}; key in: ${JSON.stringify(tick.in)}`);
  expect(tick.out.done).toBe(false);
  expect(tick.in.done).toBe(true);
  expect(tick.in.text).not.toBe(tick.out.text);

  const ex = st.objective.exit as { itemKind: string; required: number; targetId: string };
  const target = await es(page, `(() => { const sim = ES.sim(); const p = sim.layout.props.find((q) => q.id === ${JSON.stringify(ex.targetId)}); return p ? p.pos : (sim.layout.panel.id === ${JSON.stringify(ex.targetId)} ? sim.layout.panel.pos : null); })()`);
  note('target', `${ex.targetId} at ${JSON.stringify(target)}`);
  expect(target).not.toBeNull();
  const keys = await es(page, `ES.sim().items.filter((i) => i.kind === ${JSON.stringify(ex.itemKind)} && i.real && !i.used).map((i) => ({ id: i.def.id, pos: i.pos }))`);
  note('real items', `${keys.length} of kind ${ex.itemKind} (required ${ex.required})`);
  expect(keys.length).toBeGreaterThanOrEqual(ex.required);
  for (const k of keys.slice(0, ex.required)) {
    expect(await useAt(page, k.pos), `no standing spot next to ${k.id}`).toBe(true);
    const carrying = await es(page, 'ES.state().carrying'); // PlayerSnap.carrying: item kinds
    const held = await es(page, `ES.sim().items.find((i) => i.def.id === ${JSON.stringify(k.id)}).heldBy`);
    note('carrying', `${JSON.stringify(carrying)}; ${k.id} held by ${held}`);
    expect(carrying).toContain(ex.itemKind);
    expect(held).toBe('p1');
  }
  expect(await useAt(page, target), 'no standing spot next to the bell').toBe(true);
  await page.waitForFunction(() => !!(window as unknown as { __ES: { result(): unknown } }).__ES.result(), null, { timeout: 15_000 });
  const res = await es(page, '({ outcome: ES.result().outcome, finale: ES.result().finale })');
  note('result', JSON.stringify(res));
  expect(res.outcome).toBe('finale_complete');

  // the ending sequence, then the credits, then the debrief
  await page.waitForFunction(() => (window as unknown as { __app: { ui: { screen: string | null } } }).__app.ui.screen === 'ending', null, { timeout: 20_000 });
  await sleep(2500);
  await page.screenshot({ path: info.outputPath('ending.png') });
  const endingText = await page.locator('#ui').innerText();
  note('ending text', JSON.stringify(endingText.slice(0, 120)));
  expect(endingText.trim().length).toBeGreaterThan(0);
  // the music box under the ending (audio playEndingMusic): playing, and heard: RMS of the music bus input over 1 s
  // (tapped with an analyser), stopped once the debrief opens
  const music = await page.evaluate(async () => {
    const w = window as unknown as { __m: unknown; __app: { endingMusic: { playing: boolean } | null; audio: { context: AudioContext; busInput(b: string): AudioNode } } };
    w.__m = w.__app.endingMusic;
    const ctx = w.__app.audio.context;
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    w.__app.audio.busInput('music').connect(an);
    const buf = new Float32Array(an.fftSize);
    let sum = 0, n = 0;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      an.getFloatTimeDomainData(buf);
      for (const v of buf) { sum += v * v; n++; }
    }
    w.__app.audio.busInput('music').disconnect(an);
    return { playing: w.__app.endingMusic?.playing ?? false, rmsDb: 10 * Math.log10(sum / Math.max(1, n) + 1e-20), state: ctx.state };
  });
  note('ending music', JSON.stringify(music));
  expect(music.playing).toBe(true);
  expect(music.rmsDb, 'the music box is heard under the ending').toBeGreaterThan(-60);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => (window as unknown as { __app: { ui: { screen: string | null } } }).__app.ui.screen === 'credits', null, { timeout: 20_000 });
  await page.screenshot({ path: info.outputPath('credits.png') });
  note('credits', 'shown');
  await page.locator('button').last().click();
  await page.waitForFunction(() => (window as unknown as { __ES: { screen(): string } }).__ES.screen() === 'debrief', null, { timeout: 20_000 });
  await page.screenshot({ path: info.outputPath('debrief.png') });
  note('debrief', 'shown');
  const after = await es(page, '({ exists: !!window.__app.endingMusic, stopped: window.__m ? !window.__m.playing : null })');
  note('ending music after', JSON.stringify(after));
  expect(after.exists).toBe(false);
  expect(after.stopped).toBe(true);

  note('console errors', String(log.errors.length));
  for (const e of log.errors) console.log('  ' + e);
  expect(log.errors).toEqual([]);
});
