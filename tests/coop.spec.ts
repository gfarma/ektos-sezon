// 4 players in ONE browser context over the local BroadcastChannel transport (?net=local): host + 3 joiners, all
// ready, auto start. Measures: every client builds the same level; p2's position as rendered by p3 vs p2's own
// (after the interpolation delay); a downed player is revived by a teammate's slaps (real mouse clicks); the round
// ends for all with the same outcome. Every number is printed.
import { expect, test, type Page } from '@playwright/test';
import { collect, es, sleep, waitReady } from './helpers';
import { readFileSync } from 'node:fs';

const Q = 'net=local&quality=low&nomonster=1';

test('4-player co-op over local transport', async ({ context }, info) => {
  // 4 pages each building and rendering the level on one iGPU: the harness budget, not a criterion (all numbers below are)
  test.setTimeout(480_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[coop] ${type}: ${description}`); };
  const host = await context.newPage();
  const logs = [collect(host, 'host ')];
  await host.goto(`/?${Q}&autostart=host&players=4&seed=777&name=Host`);
  await host.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(host, 'ES.joinCode()');
  note('room', code);

  const pages: Page[] = [host];
  for (let i = 2; i <= 4; i++) {
    const p = await context.newPage();
    logs.push(collect(p, `bot${i} `));
    await p.goto(`/?${Q}&autostart=join&code=${code}&name=Bot${i}`);
    pages.push(p);
  }
  // every page in the round; on a timeout, what each page shows (screen, lobby as it sees it) is printed
  const ready = await Promise.all(pages.map((p) => waitReady(p, 120_000).then(() => true, () => false)));
  if (!ready.every(Boolean)) {
    const st = await Promise.all(pages.map((p) => es(p, `({ screen: ES.screen(), ui: window.__app.ui.screen, lastError: ES.lastError(), lobby: (ES.lobby()?.players ?? []).map((x) => x.id + (x.ready ? ':R' : ':-') + (x.connected ? '' : '(dc)')).join(',') })`).catch((e) => String(e))));
    note('not ready', JSON.stringify(st));
    for (const l of logs) for (const e of [...l.errors, ...l.warnings].slice(0, 10)) console.log('  ' + e);
  }
  expect(ready, 'every page reaches the round').toEqual(pages.map(() => true));
  await sleep(1500);

  // ── same level everywhere
  const levels = await Promise.all(pages.map((p) => es(p, 'ES.level()')));
  const ids = await Promise.all(pages.map((p) => es<string>(p, 'ES.state().localId')));
  note('ids', ids.join(','));
  note('seeds', levels.map((l) => `${l.seed}/${l.w}x${l.h}/${l.doors}d`).join(' '));
  for (const l of levels) expect(JSON.stringify(l)).toBe(JSON.stringify(levels[0]));

  const byId = new Map(ids.map((id, i) => [id, pages[i]]));
  const p2 = byId.get('p2')!, p3 = byId.get('p3')!;
  expect(p2).toBeTruthy();
  expect(p3).toBeTruthy();

  // ── p2 walks (real key events on its page), p3 renders it
  await p2.bringToFront();
  let moved = 0;
  for (const key of ['KeyW', 'KeyS', 'KeyA', 'KeyD']) {
    const a = await es(p2, 'ES.state().pos');
    await p2.keyboard.down(key);
    // while moving: sample both at once (reported, not gated: the interpolation delay is a designed lag)
    await sleep(700);
    const [own, seen] = await Promise.all([es(p2, 'ES.state().pos'), es(p3, `ES.state().remotes.find(r => r.id === 'p2')`)]);
    if (seen?.pos) note(`moving ${key}`, `own ${own.x.toFixed(2)},${own.z.toFixed(2)} seen-by-p3 ${seen.pos.x.toFixed(2)},${seen.pos.z.toFixed(2)} d=${Math.hypot(own.x - seen.pos.x, own.z - seen.pos.z).toFixed(3)} m`);
    await sleep(500);
    await p2.keyboard.up(key);
    const b = await es(p2, 'ES.state().pos');
    moved = Math.max(moved, Math.hypot(b.x - a.x, b.z - a.z));
    if (moved > 1.5) break;
  }
  note('p2 moved', `${moved.toFixed(2)} m`);
  expect(moved).toBeGreaterThan(1.0);
  await sleep(120 + 600); // interpolation delay + snapshot period margin
  const own = await es(p2, 'ES.state().pos');
  const host2 = await es(p2, 'ES.state().hostPos');
  const seen = await es(p3, `ES.state().remotes.find(r => r.id === 'p2')`);
  const err = Math.hypot(own.x - seen.pos.x, own.z - seen.pos.z);
  note('p2 seen by p3 at rest', `own ${JSON.stringify(own)} host ${JSON.stringify(host2)} seen ${JSON.stringify(seen.pos)} error ${err.toFixed(3)} m`);
  expect(err).toBeLessThan(0.5);

  // ── down p2 next to p3 (host debug hook), p3 slaps it back up with real left clicks
  const p3pos = await es(p3, 'ES.state().pos');
  const downed = await es(host, `ES.debugDown('p2', { x: ${p3pos.x + 0.9}, y: 0, z: ${p3pos.z} })`);
  note('debugDown', JSON.stringify(downed));
  await p3.waitForFunction(() => {
    const st = (window as unknown as { __ES: { state(): { remotes: Array<{ id: string; life: string }> } } }).__ES.state();
    return st.remotes.find((r) => r.id === 'p2')?.life === 'downed';
  }, null, { timeout: 10_000 });
  const ring = await es(p3, 'ES.state().rings');
  note('ring on p3', JSON.stringify(ring));
  await sleep(1800); // past the catch cam on p2
  await p2.screenshot({ path: info.outputPath('p2-downed-view.png') });
  await p3.screenshot({ path: info.outputPath('p3-sees-ring.png') });
  note('p2 downed view', JSON.stringify(await es(p2, '({ life: ES.state().life, eye: ES.state().eye, catchT: ES.state().catchT })')));
  expect(ring.some((r: { id: string }) => r.id === 'p2')).toBe(true);
  const needed = (await es(host, `ES.sim().snapshot().players.find(p => p.id === 'p2').reviveNeeded`)) as number;
  // aim p3 at p2's body
  await es(p3, `(() => { const s = ES.state(); const t = s.remotes.find(r => r.id === 'p2').pos; ES.setLook(Math.atan2(-(t.x - s.pos.x), -(t.z - s.pos.z)), -0.7); })()`);
  await p3.bringToFront();
  await sleep(300);
  await p3.screenshot({ path: info.outputPath('p3-aims-at-downed-p2.png') });
  note('p3 prompt', String(await p3.locator('.es-prompt, [class*="prompt"]').first().innerText().catch(() => '(no prompt element)')));
  const box = await p3.locator('canvas').first().boundingBox();
  await p3.mouse.move((box?.x ?? 0) + (box?.width ?? 960) / 2, (box?.y ?? 0) + (box?.height ?? 540) / 2);
  let clicks = 0;
  for (; clicks < needed * 3; clicks++) {
    await p3.mouse.down({ button: 'left' });
    await sleep(60);
    await p3.mouse.up({ button: 'left' });
    await sleep(320);
    const life = await es(p2, 'ES.state().life');
    if (life === 'alive') break;
  }
  const p2life = await es(p2, 'ES.state().life');
  note('revive', `needed ${needed}, clicks ${clicks + 1}, p2 life ${p2life}, p3 actions sent ${(await es(p3, 'ES.state().stats.actionsSent'))}`);
  expect(p2life).toBe('alive');

  // ── the catch seen by the victim (BRIEF §10): camera snaps to the monster's face, then the downed view
  await sleep(3300); // tuning.revive.graceAfterReviveS: no catch right after a revive
  await p2.bringToFront();
  const caught = await es(host, `ES.debugCatch('p2')`);
  note('debugCatch', JSON.stringify(caught));
  expect(caught.ok).toBe(true);
  await sleep(450);
  await p2.screenshot({ path: info.outputPath('p2-catch-cam.png') });
  const cc = await es(p2, '({ catchT: ES.state().catchT, eye: ES.state().eye, life: ES.state().life })');
  note('p2 catch cam', JSON.stringify(cc));
  expect(cc.catchT).toBeGreaterThan(0);
  // ── spectator: follow-cam on a living teammate, camcorder view forced
  await sleep(2500);
  expect(await es(host, `ES.debugSpectate('p2')`)).toBe(true);
  await sleep(1200);
  const sp = await es(p2, '({ life: ES.state().life, camMode: ES.state().camMode, eye: ES.state().eye })');
  await p2.screenshot({ path: info.outputPath('p2-spectator.png') });
  note('p2 spectator', JSON.stringify(sp));
  expect(sp.life).toBe('spectator');
  expect(sp.camMode).toBe('camcorder');

  // ── p3 films the (dormant) monster for a clip, so the debrief has a reel playing when the host leaves
  const film = await es(host, `(() => { const sim = ES.sim(); const p = sim.players.get('p3'); const m = sim.monsters[0];
    for (const d of [3, 2.5, 3.5, 4]) for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8; const q = { x: p.pos.x + Math.cos(a) * d, y: 0, z: p.pos.z + Math.sin(a) * d };
      if (!sim.nav.isWalkable(q) || sim.collision.overlapsCapsule(q, 0.3, 2)) continue;
      if (!sim.collision.lineOfSight({ ...p.pos, y: 1.6 }, { x: q.x, y: 1.6, z: q.z })) continue;
      m.pos = q; const dx = p.pos.x - q.x, dz = p.pos.z - q.z; m.yaw = Math.atan2(-dx, -dz);
      return { at: q, p3: p.pos };
    }
    return null; })()`);
  note('p3 films', JSON.stringify(film));
  expect(film).not.toBeNull();
  await p3.bringToFront();
  await sleep(700);
  await es(p3, `(() => { const e = ES.state().eye; const dx = ${film.at.x} - e.x, dy = 1.4 - e.y, dz = ${film.at.z} - e.z; ES.setLook(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))); })()`);
  await p3.mouse.move(480, 270);
  await p3.mouse.down({ button: 'right' });
  // a clip long enough to still be playing after the reel's shared start has been measured on all four pages
  await sleep(8000);
  await p3.mouse.up({ button: 'right' });
  await sleep(1500);

  // ── the round ends for everybody with the same outcome
  note('debugEnd', JSON.stringify(await es(host, `ES.debugEnd()`)));
  note('host sim after end', JSON.stringify(await es(host, `({ ended: ES.sim()?.ended, phase: ES.sim()?.phase, result: !!ES.sim()?.result })`)));
  const outcomes: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    try {
      await p.waitForFunction(() => !!(window as unknown as { __ES?: { result(): unknown } }).__ES?.result(), null, { timeout: 20_000 });
      outcomes.push(await es(p, 'ES.result().outcome'));
    } catch {
      const diag = await es(p, `({ screen: ES.screen(), id: ES.state()?.localId, life: ES.state()?.life, phase: ES.state()?.phase, err: ES.lastError(), evs: ES.state()?.stats })`).catch((e) => String(e));
      note(`page ${ids[i]} has no result`, JSON.stringify(diag));
      outcomes.push('(none)');
    }
  }
  note('outcomes', outcomes.join(','));
  expect(outcomes.length).toBe(4);
  expect(outcomes, 'a page never got the round result').not.toContain('(none)');
  for (const o of outcomes) expect(o).toBe(outcomes[0]);

  // ── the reel starts at the same moment on every screen (DECISIONS 15): each page waits for RoundResult.reelStartAt
  //    on the host clock (a page opening its debrief late skips ahead by its lateness). Per page, on its own copy of
  //    the host clock: the tape's effective start (the clock when it started, less what it skipped) must be the
  //    result's reelStartAt within syncTolS, and never before it (a page that starts at once, as before DECISIONS 15,
  //    starts ~1.5 s early and fails here even when all four debriefs open together). Across pages, on one machine's
  //    wall clock: the spread of the starts.
  const starts: Array<{ at: number | null; sync: { wallMs: number; seekS: number; openedWallMs: number; at: number; serverNow: number; resultAt: number; openedAt: number } }> = [];
  for (const p of pages) {
    await p.waitForFunction(() => !!(window as unknown as { __ES: { reel(): { sync?: unknown } } }).__ES.reel().sync, null, { timeout: 30_000 });
    starts.push(await es(p, '({ at: ES.result().reelStartAt ?? null, sync: ES.reel().sync })'));
  }
  const eff = starts.map((x) => x.sync.wallMs - x.sync.seekS * 1000);
  const opened = starts.map((x) => x.sync.openedWallMs);
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
  note('reel starts', starts.map((x, i) => `${ids[i]}: host clock at result ${x.sync.resultAt.toFixed(3)}, debrief ${x.sync.openedAt.toFixed(3)}, due ${x.at?.toFixed(3)}, started ${x.sync.serverNow.toFixed(3)}, skipped ${x.sync.seekS.toFixed(3)} s`).join(' | '));
  note('reel start spread', `${spread(eff).toFixed(1)} ms over ${eff.length} pages (debriefs opened ${spread(opened).toFixed(1)} ms apart)`);
  expect(starts.every((x) => typeof x.at === 'number'), 'RoundResult.reelStartAt missing').toBe(true);
  const syncTolS = 0.1; // a few frames
  const offBy = starts.map((x) => x.sync.serverNow - x.sync.seekS - (x.at as number));
  note('reel start vs reelStartAt', offBy.map((d, i) => `${ids[i]} ${(d * 1000).toFixed(1)} ms (due ${((x) => (x.at as number) - x.sync.openedAt)(starts[i]).toFixed(3)} s after its debrief opened)`).join(', '));
  for (let i = 0; i < offBy.length; i++) {
    expect(offBy[i], `${ids[i]}: the tape started ${offBy[i].toFixed(3)} s off the shared start`).toBeGreaterThanOrEqual(-0.005);
    expect(offBy[i], `${ids[i]}: the tape started ${offBy[i].toFixed(3)} s off the shared start`).toBeLessThanOrEqual(syncTolS);
  }
  // the pages really had to wait (the debriefs opened before the shared start), so the check above exercised the wait
  expect(starts.every((x) => x.sync.openedAt < (x.at as number)), 'a debrief opened after reelStartAt: the wait was not exercised').toBe(true);
  expect(spread(eff)).toBeLessThan(100);

  // ── the host leaves during the debrief: the others keep their debrief and its reel, they are only told
  await p3.waitForFunction(() => (window as unknown as { __ES: { screen(): string } }).__ES.screen() === 'debrief', null, { timeout: 20_000 });
  await sleep(500);
  const before = await es(p3, '({ clips: ES.result().clips.length, reel: ES.reel() })');
  note('p3 debrief before the host left', JSON.stringify(before));
  expect(before.reel.playing, 'no reel plays on p3 (the case below needs one)').toBe(true);
  await host.close();
  await sleep(1500);
  const mid = await es(p3, '({ screen: ES.screen(), err: ES.lastError(), reel: ES.reel(), toast: [...document.querySelectorAll(".es-toast, [class*=toast]")].map((e) => e.textContent).join(" | ") })');
  note('p3 1.5 s after the host left', JSON.stringify(mid));
  await sleep(1500);
  const after = await es(p3, '({ screen: ES.screen(), err: ES.lastError(), reel: ES.reel() })');
  note('p3 3 s after the host left', JSON.stringify(after));
  expect(after.screen, 'the debrief was replaced by an error screen').toBe('debrief');
  expect(after.err).toBe('host_left');
  expect(mid.reel.framesDrawn, 'the reel stopped drawing when the host left').toBeGreaterThan(before.reel.framesDrawn);

  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// The host leaves in the seconds between the round's end and the debrief (tuning round.endScreenDelayS: the last
// moments play out first). The client already has the result: it must still open its debrief, not an error screen.
test('co-op: the host leaves right after the round ends', async ({ context }, info) => {
  test.setTimeout(300_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[coop-end] ${type}: ${description}`); };
  const host = await context.newPage();
  const logs = [collect(host, 'host ')];
  await host.goto(`/?${Q}&autostart=host&players=2&seed=778&name=Host`);
  await host.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(host, 'ES.joinCode()');
  const p2 = await context.newPage();
  logs.push(collect(p2, 'p2 '));
  await p2.goto(`/?${Q}&autostart=join&code=${code}&name=Bot2`);
  await waitReady(host, 120_000);
  await waitReady(p2, 120_000);
  await sleep(1000);
  note('debugEnd', JSON.stringify(await es(host, 'ES.debugEnd()')));
  await p2.waitForFunction(() => !!(window as unknown as { __ES: { result(): unknown } }).__ES.result(), null, { timeout: 20_000 });
  const atEnd = await es(p2, '({ screen: ES.screen(), result: ES.result().outcome })');
  note('p2 when the result came', JSON.stringify(atEnd));
  expect(atEnd.screen, 'the case needs the result to arrive before the debrief opens').toBe('round');
  await host.close();
  await sleep(500);
  const mid = await es(p2, '({ screen: ES.screen(), err: ES.lastError() })');
  note('p2 0.5 s after the host left', JSON.stringify(mid));
  await p2.waitForFunction(() => (window as unknown as { __ES: { screen(): string } }).__ES.screen() !== 'round', null, { timeout: 15_000 });
  await sleep(500);
  const after = await es(p2, '({ screen: ES.screen(), err: ES.lastError(), reel: ES.reel() })');
  note('p2 after', JSON.stringify(after));
  expect(after.err).toBe('host_left');
  expect(after.screen, 'the debrief was replaced by an error screen').toBe('debrief');
  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// ───────────────────────────── wave 4 (client) ─────────────────────────────

const uiStrings = JSON.parse(readFileSync('src/config/strings/ui.el.json', 'utf8')) as Record<string, string>;
const netCfg = JSON.parse(readFileSync('src/net/net.json', 'utf8')) as { loadHoldMaxS: number };

// The invite link (#join=CODE, BRIEF 4: "open the link and land in the lobby"): a friend's page joins by itself once
// the first-launch screens are done, and shows the room in its Greek form as the lobby does; a link opened in a page
// already on the menu (hashchange) joins too. Playtest: the link opened a 'join with code' dialog with the Latin code,
// and a second link in the same tab did nothing.
test('co-op: an invite link joins by itself (after the first launch) and on a hashchange', async ({ context }, info) => {
  test.setTimeout(240_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[invite] ${type}: ${description}`); };
  const host = await context.newPage();
  const logs = [collect(host, 'host ')];
  await host.goto(`/?${Q}&autostart=host&players=9&name=Host`);
  await host.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const link = await host.evaluate(() => (window as unknown as { __app: { session: { joinLink(): string } } }).__app.session.joinLink());
  const greek = await es<string>(host, 'ES.lobby().code');
  note('link', `${link} (lobby code ${greek})`);
  // a friend: the first-launch brightness screen (this profile already has a name), then nothing to click
  const fr = await context.newPage();
  logs.push(collect(fr, 'friend '));
  await fr.goto(link);
  await fr.getByRole('button', { name: uiStrings['ui.brightness.done'] }).first().click({ timeout: 60_000 });
  const t0 = Date.now();
  const inLobby = await fr.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'lobby', null, { timeout: 30_000, polling: 100 }).then(() => true, () => false);
  const st = await fr.evaluate(() => { const a = (window as unknown as { __app: { screen: string; ui: { screen: string | null }; session: { lobby(): { code: string; players: unknown[] } } | null } }).__app; return { screen: a.screen, ui: a.ui.screen, code: a.session?.lobby().code ?? null, players: a.session?.lobby().players.length ?? 0 }; });
  const toast = await fr.locator('.es-toasts, .es-toast').first().innerText().catch(() => '');
  await fr.screenshot({ path: info.outputPath('friend-lobby.png') });
  note('friend', `in the lobby ${inLobby} ${((Date.now() - t0) / 1000).toFixed(1)} s after the first-launch screen, no click: ${JSON.stringify(st)}; toast "${toast.replace(/\s+/g, ' ')}"`);
  expect(inLobby).toBe(true);
  expect(st.ui).toBe('lobby');
  expect(st.code).toBe(greek);
  expect(toast).toContain(greek);
  // a third page on the menu: the link arrives as a hash change
  const third = await context.newPage();
  logs.push(collect(third, 'third '));
  await third.goto(`/?${Q}`);
  await third.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'menu', null, { timeout: 60_000, polling: 100 });
  const before = await third.evaluate(() => (window as unknown as { __app: { screen: string } }).__app.screen);
  await third.evaluate((h) => { location.hash = h; }, new URL(link).hash);
  const joined = await third.waitForFunction(() => (window as unknown as { __app: { screen: string } }).__app.screen === 'lobby', null, { timeout: 30_000, polling: 100 }).then(() => true, () => false);
  const hostSees = await es<number>(host, 'ES.lobby().players.filter((p) => p.connected).length');
  note('hashchange', `menu (${before}) -> lobby ${joined}; the host sees ${hostSees} players`);
  expect(joined).toBe(true);
  expect(hostSees).toBe(3);
  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});

// A round whose load finishes after its result has come (playtest: a slow page saw its debrief, then the late load
// replaced it with a dead round it could not leave). A round waits for its players (DECISIONS 22) at most net.json
// loadHoldMaxS: the friend's level models are held back longer than that, the round starts without it, and the host
// ends it while the friend still loads. The friend gets the debrief and keeps it after its models arrive; no round is
// left built behind it. ES_PLANT=1 adds the planted opposite in a second round: the friend's abortLoad does nothing
// (the build is not abandoned) and the late load wipes the debrief.
test('co-op: a round that ends while a page still loads opens its debrief, never a dead round', async ({ context }, info) => {
  test.setTimeout(420_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[late] ${type}: ${description}`); };
  const host = await context.newPage();
  const logs = [collect(host, 'host ')];
  await host.goto(`/?${Q}&autostart=host&players=2&seed=779&name=Host`);
  await host.waitForFunction(() => !!(window as unknown as { __ES?: { joinCode(): string | null } }).__ES?.joinCode(), null, { timeout: 30_000 });
  const code = await es<string>(host, 'ES.joinCode()');
  const p2 = await context.newPage();
  logs.push(collect(p2, 'p2 '));
  // the friend's level models come HOLD_MS late (its own cache off, so the host's copies do not help it): longer than the
  // round waits for its players
  const HOLD_MS = (netCfg.loadHoldMaxS + 6) * 1000;
  const cdp = await context.newCDPSession(p2);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  let held = 0;
  await p2.route(/\/assets\/models\/(kit|props)\.glb/, async (route) => { held++; await sleep(HOLD_MS); await route.continue().catch(() => undefined); });
  const state = () => es(p2, `({ screen: ES.screen(), ui: window.__app.ui.screen, round: !!window.__app.game?.currentRound, loading: !!window.__app.game?.isLoading, result: ES.result()?.outcome ?? null })`);
  const plant = process.env.ES_PLANT === '1';
  // planted (ES_PLANT=1): the friend's game never abandons a build (abortLoad does nothing), from its first round on
  if (plant) await p2.addInitScript(() => { const t = setInterval(() => { const g = (window as unknown as { __app?: { game?: { abortLoad(): void } } }).__app?.game; if (g) { g.abortLoad = () => undefined; clearInterval(t); } }, 5); });
  const runRound = async (label: string) => {
    // DECISIONS 22: the host, built, waits for the friend: 'waiting for the others' on screen, the clock at 0
    const waiting = await host.waitForFunction(() => { const a = (window as unknown as { __app: { screen: string; game: { waitingForPlayers: boolean } } }).__app; return a.screen === 'round' && a.game.waitingForPlayers; }, null, { timeout: 120_000, polling: 100 }).then(() => true, () => false);
    const waitText = await host.locator('[data-screen="loading"]').first().innerText().catch(() => '');
    const waitClock = await es<number>(host, 'window.__app.session.serverTime()');
    note(`${label}: host waiting`, `${waiting}: "${waitText.replace(/\s+/g, ' ').slice(0, 80)}", clock ${waitClock.toFixed(2)}`);
    expect(waiting).toBe(true);
    expect(waitText).toContain(uiStrings['ui.loading.step.players']);
    expect(waitClock).toBeLessThan(0.2);
    await host.waitForFunction(() => (window as unknown as { __ES: { ready(): boolean } }).__ES.ready(), null, { timeout: 120_000, polling: 100 });
    const loading = await p2.waitForFunction(() => (window as unknown as { __app: { game?: { isLoading: boolean } } }).__app.game?.isLoading === true, null, { timeout: 30_000, polling: 50 }).then(() => true, () => false);
    note(`${label}: friend loading when the host ends the round`, `${loading} ${JSON.stringify(await state())}`);
    expect(loading).toBe(true);
    // the round starts without the friend once the wait's cap is over (the Sim steps again); then the host ends it
    await host.waitForFunction(() => ((window as unknown as { __ES: { state(): { simTime: number | null } | null } }).__ES.state()?.simTime ?? 0) > 0.5, null, { timeout: (netCfg.loadHoldMaxS + 30) * 1000, polling: 200 });
    note(`${label}: round running`, JSON.stringify(await state()));
    await es(host, 'ES.debugEnd()');
    await p2.waitForFunction(() => !!(window as unknown as { __ES: { result(): unknown } }).__ES.result(), null, { timeout: 20_000 });
    const atResult = await state();
    await sleep(4000);
    const debrief = await state();
    // the held models arrive and the build (if it went on) finishes
    await sleep(HOLD_MS + 8000);
    const late = await state();
    await p2.screenshot({ path: info.outputPath(`${label}-friend-late.png`) });
    note(label, `at the result ${JSON.stringify(atResult)}; 4 s later ${JSON.stringify(debrief)}; after the late load ${JSON.stringify(late)}`);
    return { debrief, late };
  };
  await p2.goto(`/?${Q}&autostart=join&code=${code}&name=Late`);
  const a = await runRound(plant ? 'planted' : 'fixed');
  if (plant) {
    note('planted result', `debrief kept ${a.late.ui === 'debrief' && !a.late.round}: ${JSON.stringify(a.late)}`);
    expect(a.late.ui === 'debrief' && !a.late.round, 'planted: without the abort the late load should break the debrief').toBe(false);
    return;
  }
  expect(a.debrief.screen).toBe('debrief');
  expect(a.debrief.ui).toBe('debrief');
  expect(a.late.screen, 'the late load replaced the debrief').toBe('debrief');
  expect(a.late.ui).toBe('debrief');
  expect(a.late.round, 'a round was left built behind the debrief').toBe(false);
  note('models held', String(held));
  const errors = logs.flatMap((l) => l.errors);
  note('console errors', String(errors.length));
  for (const e of errors) console.log('  ' + e);
  expect(errors).toEqual([]);
});
