// Network end-to-end test for sandbox/net.html (headless Chromium, Playwright). Run from the repo root:
//   node src/net/tools/e2e.mjs [probe|order|notfound|roomcode|local|peer|hang|reel|reellost|farewell|stall|reelsync|hold|all]
// Needs a dev server on 5197 with HMR off (a reload pushed by any file edit destroys a run):
//   npx vite --config src/net/tools/vite.config.mjs --bypass-lock
// Scenarios:
//   probe    what PeerJS 1.5 really creates for reliable:true/false (RTCDataChannel read back)
//   order    'rel' ordering under simulated latency + jitter in the browser (createLinkPair, LocalTransport)
//   notfound joining a code nobody hosts (peer and local): time until 'room_not_found'
//   local    1 host + 3 clients in ONE browser context over BroadcastChannel (?net=local)
//   peer     1 host + 3 clients through the public PeerJS broker (real WebRTC, internet needed)
//   hang     the host tab freezes (busy loop, no close): time until clients get closed{host_left}
//   reel     RoundResult.reel of 400 KB and 1600 KB plain JSON (about 110 / 430 KB packed on the wire) to 3 clients,
//            local and peer: time from the host's last Sim step to each client's roundEnd, and the reel hash
//   reellost the host drops every connection right after sending a 4 MB-plain reel (crashed tab), and a real host tab
//            closed the moment its round ends: clients must report closed.code 'reel_lost' exactly when no roundEnd came,
//            and learn it from the closed connection (within TAB_CLOSE_MAX_MS), not from the heartbeat (~7.8 s)
//   farewell the host sends ONLY its broker farewell (one relayed message per player; no 'bye', connections left open):
//            every player must close{host_left} through that path alone, well before the heartbeat (peer only)
//   roomcode createHostSession({ roomCode }) (local and peer): the host gets exactly that code from any spelling, a
//            player joins with the Greek display form, a second host on it gets RoomTakenError, a non-code RangeError
//   stall    one page's main thread is busy N ms in one piece the moment its roundStart arrives (a level build on a slow
//            laptop): a player (6 s, 12 s), the host (6 s, 12 s), every page (12 s). Nobody may be dropped or told
//            'host_left' (the heartbeat timeout is 7.75 s), and every client must get snapshots again afterwards
//   reelsync RoundResult.reelStartAt: the moment each of 4 pages' session clock reaches it (page clock; one machine, so
//            the pages share it). Spread across the 4 pages < REELSYNC_MAX_MS, local, local with 60 ms latency + 30 ms
//            jitter, local with a player stalled 3 s at round start, and peer
//   hold     DECISIONS 22 (wave 4): a round waits at time 0 until every page has loaded it: a page blocked 8 s at its
//            roundStart (no step, host clock 0 until its first intent, every page's wait ends together), pages loading 3 s
//            and 8 s (who each page waits for), the 30 s cap (net.json loadHoldMaxS) with a page still loading, and the
//            judge's lobby2 case: a page blocked 35 s is dropped and TOLD so ('dropped'), never 'host_left'.
//            NET_HOLD_ONLY=blocked_8s|loading_3s_8s|cap|dropped runs one case. Against an older sandbox (NET_BASE) the
//            same cases give the 'before' numbers.
// Every scenario has its own time budget: one that hangs is reported as FAIL and the run goes on with the next.
// Prints one JSON result per scenario and ends with NET_E2E=OK or NET_E2E=FAIL (missing token = failure).
/* global process, console, setTimeout, clearTimeout, window, URL, localStorage, performance */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = process.env.NET_BASE ?? 'http://localhost:5197/sandbox/net.html';
const OUT = process.env.NET_OUT ?? null;
const which = process.argv[2] ?? 'all';
const EXTRA = process.env.NET_QUERY ? `&${process.env.NET_QUERY}` : ''; // e.g. netLatency=60&netJitter=30&netLoss=0.05 (local only)
const SNAPS = Number(process.env.NET_SNAPS ?? 200);
const FULL_LIGHTS = Number(process.env.NET_FULL_LIGHTS ?? 3000); // host FakeSim 'full' event size → chunked over PeerJS
const PING_TIMEOUT_S = 8; // tuning.net.pingTimeoutS (checked against the page below)
// A closed host tab must reach its players as a closed connection. The heartbeat fallback only fires after
// pingTimeoutS - heartbeatCheckS (7.75 s), so anything under this bound proves the close itself got through.
const TAB_CLOSE_MAX_MS = Number(process.env.NET_TAB_CLOSE_MAX_MS ?? 2000);
// The broker farewell crosses the public PeerJS broker (two WebSocket hops); the heartbeat would take 7.75 s.
const FAREWELL_MAX_MS = Number(process.env.NET_FAREWELL_MAX_MS ?? 2000);
// View error vs main-thread stalls (sandbox box.stalls, >= 150 ms): while the HOST page or the walking player's page is
// starved, no update exists for anyone to show (a loaded machine, not the network code). The view check then counts
// only samples outside [stall start, stall end + STALL_RECOVER_MS] (lag <= 500 ms + interpolation delay + margin), and
// is only valid while at most STALL_EXCLUDE_MAX of the samples had to be left out. Of a stall of the VIEWING page only
// VIEWER_CATCHUP_MS after it is left out (its first frame can run before the snapshots queued meanwhile are handled);
// catching up after that is the interpolator's job.
const STALL_RECOVER_MS = 1000;
const STALL_EXCLUDE_MAX = 0.25;
const VIEWER_CATCHUP_MS = Number(process.env.NET_VIEWER_CATCHUP_MS ?? 100);
// Everyone watches the highlight reel together (DECISIONS 15): the 4 pages' reel starts must lie within this window.
const REELSYNC_MAX_MS = Number(process.env.NET_REELSYNC_MAX_MS ?? 100);
const results = {};
const failures = [];
const check = (scenario, name, ok, value) => {
  (results[scenario].checks ??= []).push({ name, ok, value });
  if (!ok) failures.push(`${scenario}: ${name} = ${JSON.stringify(value)}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** contexts of the running scenario: closed when its budget runs out, so its pages cannot disturb the next one */
const live = new Set();
async function newContext(browser) {
  const c = await browser.newContext();
  live.add(c);
  c.on('close', () => live.delete(c));
  return c;
}

async function open(context, query) {
  const p = await context.newPage();
  p.on('console', (m) => { if (m.type() === 'error') (results.consoleErrors ??= []).push(`${query}: ${m.text()}`); });
  p.on('pageerror', (e) => (results.consoleErrors ??= []).push(`${query}: ${e.message}`));
  await p.goto(`${BASE}?${query}${EXTRA}`);
  await p.waitForFunction(() => !!window.__netbox, null, { timeout: 30000 });
  return p;
}

/** The closed host tab's pagehide marks (sandbox markPageHide), read from a page of the same context: wall-clock ms
 *  relative to `t0`, or null when that stage never ran (or its storage write never got out of the dying tab). */
async function pagehideMarks(page, t0, id = 'p1') {
  const m = await page.evaluate((pid) => ({ start: localStorage.getItem(`netbox.pagehide.${pid}.start`), done: localStorage.getItem(`netbox.pagehide.${pid}.done`) }), id);
  return { startMs: m.start === null ? null : Number(m.start) - t0, doneMs: m.done === null ? null : Number(m.done) - t0 };
}

async function room(context, net, n, hostExtra = '', allExtra = '') {
  const host = await open(context, `net=${net}&name=Host&fullLights=${FULL_LIGHTS}${hostExtra}${allExtra}`);
  const t0 = Date.now();
  const id = await host.evaluate(() => window.__netbox.host());
  const hostMs = Date.now() - t0;
  const clients = [];
  for (let i = 0; i < n - 1; i++) {
    const page = await open(context, `net=${net}&name=C${i + 2}${allExtra}`);
    const join = await page.evaluate((code) => window.__netbox.join(code), id);
    clients.push({ page, join });
  }
  return { host, id, hostMs, clients };
}

const stats = (p) => p.evaluate(() => window.__netbox.stats());

/** p3's interpolated view of p2 against p2's own positions: error at the same wall time and at the best lag.
 *  stalls.source: [start, ms] main-thread stalls of the host page and the owner's page (no update exists for anyone
 *  then), left out with STALL_RECOVER_MS after; stalls.viewer: stalls of the viewing page, left out only until
 *  VIEWER_CATCHUP_MS after (its first frame after a freeze can run before the snapshots queued meanwhile are handled;
 *  after that, catching up is the interpolator's job). The samples left are summarised again (outsideStalls). */
async function viewError(ownerPage, viewerPage, pid, which = 'views', stalls = { source: [], viewer: [] }) {
  const own = await ownerPage.evaluate(() => window.__netbox.own);
  const all = await viewerPage.evaluate(([id, w]) => window.__netbox[w][id] ?? [], [pid, which]);
  if (own.length < 10 || all.length < 10) return { samples: all.length, note: 'not enough samples' };
  const within = (list, pad) => (t) => list.some(([st, ms]) => t >= st && t <= st + ms + pad);
  const bySource = within(stalls.source, STALL_RECOVER_MS);
  const byViewer = within(stalls.viewer, VIEWER_CATCHUP_MS);
  // where a worst sample sits: ms after the end of the last stall (of each kind) before it
  const since = (list, t) => { const ends = list.map(([st, ms]) => st + ms).filter((e) => e <= t); return ends.length ? Math.round(t - Math.max(...ends)) : null; };
  const where = (t) => ({ source: since(stalls.source, t), viewer: since(stalls.viewer, t) });
  const out = lagError(own, all);
  out.worstSinceStallEndMs = where(out.worstAt);
  if (stalls.source.length + stalls.viewer.length === 0) return out;
  const kept = all.filter(([t]) => !bySource(t) && !byViewer(t));
  const excluded = +(1 - kept.length / all.length).toFixed(3);
  out.outsideStalls = kept.length < 10 ? { n: kept.length, excluded, note: 'not enough samples outside stalls' } : { ...lagError(own, kept), excluded };
  if (out.outsideStalls.worstAt !== undefined) out.outsideStalls.worstSinceStallEndMs = where(out.outsideStalls.worstAt);
  return out;
}

function lagError(own, view) {
  const at = (t) => {
    let lo = 0, hi = own.length - 1;
    if (t <= own[0][0] || t >= own[hi][0]) return null;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (own[m][0] <= t) lo = m; else hi = m; }
    const a = own[lo], b = own[hi], f = (t - a[0]) / (b[0] - a[0]);
    return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  };
  let worstT = 0; // view time of the largest error of the last errs() call
  const errs = (lag) => {
    const e = [];
    let w = -1;
    for (const [t, x, z] of view) { const o = at(t - lag); if (o) { const d = Math.hypot(o[0] - x, o[1] - z); e.push(d); if (d > w) { w = d; worstT = t; } } }
    e.sort((a, b) => a - b);
    return e;
  };
  const summary = (e) => (e.length === 0 ? { n: 0 } : { n: e.length, mean: +(e.reduce((s, v) => s + v, 0) / e.length).toFixed(3), p95: +e[Math.floor(e.length * 0.95)].toFixed(3), max: +e[e.length - 1].toFixed(3) });
  let best = 0, bestMean = Infinity;
  for (let lag = 0; lag <= 500; lag += 5) { const e = errs(lag); const m = e.reduce((s, v) => s + v, 0) / e.length; if (m < bestMean) { bestMean = m; best = lag; } }
  const sameTime = summary(errs(0));
  const atBestLag = summary(errs(best));
  return { sameTime, bestLagMs: best, atBestLag, worstAt: worstT };
}

async function coop(browser, net) {
  const key = `coop_${net}`;
  results[key] = {};
  const context = await newContext(browser);
  const r = await room(context, net, 4);
  results[key].room = r.id;
  results[key].hostListenMs = r.hostMs;
  results[key].joins = r.clients.map((c) => c.join);
  check(key, 'all 3 joined', r.clients.every((c) => c.join.ok), r.clients.map((c) => c.join.ok ? c.join.id : c.join.code));
  const joinLink = await r.host.evaluate(() => window.__netbox.session.joinLink());
  results[key].joinLink = joinLink;
  if (net === 'local') check(key, 'join link keeps net=local', new URL(joinLink).searchParams.get('net') === 'local' && joinLink.endsWith(`#join=${r.id}`), joinLink);
  else check(key, 'join link = origin + pathname + #join=id (no query)', joinLink === `${new URL(BASE).origin}${new URL(BASE).pathname}#join=${r.id}`, joinLink);
  await r.host.evaluate(() => { window.__netbox.ready(true); });
  for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
  await sleep(300);
  const lobby = (await stats(r.host)).lobby;
  check(key, 'lobby: 4 players, all ready', lobby.players.length === 4 && lobby.players.every((p) => p.ready), lobby.players.map((p) => `${p.id}:${p.ready}`));
  const tStart = Date.now();
  await r.host.evaluate(() => window.__netbox.start());
  // wait for SNAPS snapshots on every client
  const deadline = Date.now() + 90000;
  let counts = [];
  while (Date.now() < deadline) {
    counts = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.snaps)));
    if (counts.every((n) => n >= SNAPS)) break;
    await sleep(250);
  }
  results[key].secondsTo200 = (Date.now() - tStart) / 1000;
  check(key, `every client got >= ${SNAPS} snapshots`, counts.every((n) => n >= SNAPS), counts);
  await sleep(500);
  const hs = await stats(r.host);
  const cs = await Promise.all(r.clients.map((c) => stats(c.page)));
  results[key].host = hs.net.host;
  results[key].clients = cs.map((s) => ({
    id: s.localId, snaps: s.net.snapshotsReceived, loss: s.net.snapshotLoss, stale: s.net.staleSnapshots, rttMs: s.net.rttMs,
    clockSamples: s.net.clockSamples, joinMs: s.net.joinMs, unordered: s.net.unordered, link: s.net.link, modes: s.modes, modesPing: s.modesPing, visibility: s.visibility,
  }));
  if (net === 'peer') results[key].iceRttS = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.iceRtt())));
  results[key].fullEvent = cs.map((s) => s.full);
  check(key, `the big 'full' event (${FULL_LIGHTS} lights, > relChunkChars) arrived whole on every client`, cs.every((s) => s.full && s.full.lights === FULL_LIGHTS && s.full.last === `light:${FULL_LIGHTS}`), results[key].fullEvent);
  for (const s of results[key].clients) check(key, `${s.id} unrel loss <= 5 %`, s.loss !== null && s.loss <= 0.05, s.loss);
  if (net === 'peer') {
    for (const s of results[key].clients) check(key, `${s.id} unrel is a real unordered/no-retransmit channel`, s.unordered && s.link?.unrel?.ordered === false && s.link?.unrel?.maxRetransmits === 0, s.link?.unrel);
    for (const s of results[key].clients) check(key, `${s.id} rel is ordered + reliable`, s.link?.rel?.ordered === true && s.link?.rel?.maxRetransmits === null, s.link?.rel);
  }
  // event order: numbered scares without gaps, same on every client
  const scares = await Promise.all([r.host, ...r.clients.map((c) => c.page)].map((p) => p.evaluate(() => window.__netbox.events.filter((e) => e.e === 'scare').map((e) => e.n))));
  check(key, 'events in order, no gaps, on every page', scares.every((n) => n.length > 5 && n.every((v, i) => v === i + 1)), scares.map((n) => n.length));
  // p2 as seen by p3 (interpolated) vs p2's own positions
  // main-thread stalls (sandbox box.stalls) of the host and of p2 (the walking player): see STALL_RECOVER_MS
  const pageStalls = (s) => ({ n: s.stalls.length, maxMs: s.stalls.reduce((m, x) => Math.max(m, x[1]), 0), totalMs: s.stalls.reduce((m, x) => m + x[1], 0) });
  const viewStalls = { source: [...hs.stalls, ...hs.simStalls.map(([st, ms]) => [st, ms]), ...cs[0].stalls], viewer: cs[1].stalls };
  results[key].stalls = { host: pageStalls(hs), hostSim: pageStalls({ stalls: hs.simStalls }), p2: pageStalls(cs[0]), p3: pageStalls(cs[1]), p4: pageStalls(cs[2]), hostDroppedSteps: hs.net.host.droppedSteps, hostMaxCatchUp: hs.net.host.maxCatchUp };
  results[key].p2SeenByP3 = await viewError(r.clients[0].page, r.clients[1].page, 'p2', 'views', viewStalls);
  results[key].p2SeenByP3_pingClock = await viewError(r.clients[0].page, r.clients[1].page, 'p2', 'viewsPing', viewStalls);
  const v = results[key].p2SeenByP3;
  const vo = v.outsideStalls;
  const vb = vo ? vo.atBestLag : v.atBestLag; // no host/p2 stall: every sample counts
  check(key, `p2 seen by p3 within 0.5 m of p2 own (max, at best lag; outside host/p2 page stalls >= 150 ms + ${STALL_RECOVER_MS} ms and p3 stalls + ${VIEWER_CATCHUP_MS} ms, at most ${STALL_EXCLUDE_MAX * 100} % of samples left out)`,
    !!vb && vb.n >= 10 && vb.max <= 0.5 && (!vo || vo.excluded <= STALL_EXCLUDE_MAX),
    { ...v, stalls: results[key].stalls });
  // host leaves: close the host tab
  const tClose = Date.now();
  await r.host.close({ runBeforeUnload: true });
  const closeCallMs = Date.now() - tClose;
  const closedDeadline = Date.now() + (PING_TIMEOUT_S + 4) * 1000;
  let closed = [];
  while (Date.now() < closedDeadline) {
    closed = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.closed)));
    if (closed.every((c) => c)) break;
    await sleep(50);
  }
  results[key].hostLeft = closed.map((c) => (c ? { reason: c.reason, afterMs: c.wall - tClose } : null));
  results[key].hostTabClose = { closeCallMs, pagehide: await pagehideMarks(r.clients[0].page, tClose) };
  check(key, `all clients closed{host_left} within ${TAB_CLOSE_MAX_MS} ms of the host tab closing (the heartbeat would take >= ${PING_TIMEOUT_S - 0.25} s)`, closed.every((c) => c && c.reason === 'host_left' && c.wall - tClose <= TAB_CLOSE_MAX_MS), results[key].hostLeft);
  await context.close();
}

async function hang(browser, net) {
  const key = `hang_${net}`;
  results[key] = {};
  const context = await newContext(browser);
  const r = await room(context, net, 3);
  await r.host.evaluate(() => window.__netbox.start());
  await sleep(3000);
  const tHang = Date.now();
  r.host.evaluate(() => window.__netbox.hang(20000)).catch(() => {});
  const deadline = Date.now() + (PING_TIMEOUT_S + 6) * 1000;
  let closed = [];
  while (Date.now() < deadline) {
    closed = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.closed)));
    if (closed.every((c) => c)) break;
    await sleep(100);
  }
  // a client page that was itself starved (sandbox box.stalls) ran its heartbeat check late by that stall: allowed for
  const cs = await Promise.all(r.clients.map((c) => stats(c.page)));
  const lateBy = cs.map((s, i) => s.stalls.filter(([st, ms]) => closed[i] && st + ms >= tHang && st <= closed[i].at).reduce((m, x) => Math.max(m, x[1]), 0));
  results[key].closed = closed.map((c, i) => (c ? { reason: c.reason, afterMs: Math.round(c.at - tHang), pageStallMaxMs: lateBy[i] } : null));
  check(key, `clients of a frozen host closed{host_left} within pingTimeoutS (${PING_TIMEOUT_S} s; + 300 ms, + the client page's own stall in that time)`, closed.every((c, i) => c && c.reason === 'host_left' && c.at - tHang <= PING_TIMEOUT_S * 1000 + 300 + lateBy[i]), results[key].closed);
  check(key, 'not before pingTimeoutS - 1 s (it is the heartbeat, not something else)', closed.every((c) => c && c.at - tHang >= (PING_TIMEOUT_S - 1) * 1000), results[key].closed);
  await context.close();
}

/** One round that ends after endAfterS with a reel of kb KB plain JSON; per client: transfer ms and hash match. */
async function reelRound(browser, net, kb, extra = '', allExtra = '', endAfterS = 3) {
  const context = await newContext(browser);
  const r = await room(context, net, 4, `&reelKB=${kb}&endAfterS=${endAfterS}${extra}`, allExtra);
  for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
  await r.host.evaluate(() => window.__netbox.ready(true));
  await sleep(300);
  await r.host.evaluate(() => window.__netbox.start());
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const all = await Promise.all(r.clients.map((c) => stats(c.page)));
    if (all.every((x) => x.reel || x.closed)) break;
    await sleep(20);
  }
  await sleep(300);
  const cs = await Promise.all(r.clients.map((c) => stats(c.page)));
  const hs = await stats(r.host);
  return { context, r, hs, cs };
}

async function reel(browser, net) {
  const key = `reel_${net}`;
  results[key] = {};
  for (const kb of [400, 1600]) {
    const { context, r, hs, cs } = await reelRound(browser, net, kb);
    const sent = hs.reelSent;
    const per = cs.map((x) => ({ id: x.localId, ms: x.reel ? Math.round((x.reel.at - hs.endedAt) * 10) / 10 : null, hashOk: !!x.reel && x.reel.hash === sent.hash, frames: x.reel?.frames ?? 0, closed: x.closed, chunkDrops: x.net?.link?.chunkDrops ?? null }));
    const hostOwn = hs.reel ? Math.round((hs.reel.at - hs.endedAt) * 10) / 10 : null;
    results[key][`${kb}KB`] = { sent, evCharsMax: hs.net.host.evCharsMax, hostOwnMs: hostOwn, hostHashOk: hs.reel?.hash === sent.hash, clients: per, unordered: cs.map((x) => x.net.unordered) };
    check(key, `${kb} KB reel: all 3 clients got it, hash = the host's canonical hash`, per.every((x) => x.hashOk) && hs.reel?.hash === sent.hash, per.map((x) => `${x.id}:${x.hashOk}`));
    check(key, `${kb} KB reel: arrived within 5 s of the round's end on every client`, per.every((x) => x.ms !== null && x.ms <= 5000), per.map((x) => x.ms));
    check(key, `${kb} KB reel: nobody closed`, per.every((x) => !x.closed), per.map((x) => x.closed));
    await r.host.evaluate(() => window.__netbox.close());
    await context.close();
  }
  const bench = await (async () => { const c = await newContext(browser); const pg = await open(c, 'net=local'); const b = { kb400: await pg.evaluate(() => window.__netbox.codecBench(400)), kb1600: await pg.evaluate(() => window.__netbox.codecBench(1600)) }; await c.close(); return b; })();
  results[key].codecBench = bench;
  check(key, 'codec bench: packed reel unpacks byte-exact in the browser', bench.kb400.exact === 1 && bench.kb1600.exact === 1, bench);
}

async function reellost(browser, net) {
  const key = `reellost_${net}`;
  results[key] = {};
  // (a) in-page crash: every connection dropped right after the 4 MB-plain reel was handed to the transport
  {
    const { context, hs, cs } = await reelRound(browser, net, 4000, '&dieOnEnd=1');
    const per = cs.map((x) => ({ id: x.localId, gotRoundEnd: !!x.reel, reelHashOk: !!x.reel && x.reel.hash === hs.reelSent.hash, closed: x.closed?.reason ?? null, code: x.closedCode, afterMs: x.closed ? Math.round(x.closed.at - hs.endedAt) : null }));
    results[key].crash = { packedChars: hs.reelSent.packedChars, died: hs.died, diedAfterEndMs: hs.died ? Math.round((hs.diedAt - hs.endedAt) * 10) / 10 : null, clients: per };
    check(key, "crash: closed.code is 'reel_lost' exactly when the roundEnd never came (and 'host_left' when it did)", per.every((x) => x.closed === 'host_left' && (x.gotRoundEnd ? x.code === 'host_left' && x.reelHashOk : x.code === 'reel_lost')), per);
    if (net === 'peer') check(key, 'crash over PeerJS: the reel was cut off on at least one client (the scenario exercised reel_lost)', per.some((x) => x.code === 'reel_lost'), per.map((x) => x.code));
    if (net === 'local') check(key, 'crash over BroadcastChannel: a posted message is whole, every client still got the reel', per.every((x) => x.gotRoundEnd && x.reelHashOk), per.map((x) => x.gotRoundEnd));
    await context.close();
  }
  // (b) the real thing: Playwright closes the host tab as soon as its round has ended
  {
    const context = await newContext(browser);
    const busy = process.env.NET_HOST_BUSY_MS ? `&busyAfterEndMs=${process.env.NET_HOST_BUSY_MS}&busyChunkMs=${process.env.NET_HOST_BUSY_CHUNK_MS ?? 250}` : ''; // experiment: a busy host main thread
    const r = await room(context, net, 4, `&reelKB=4000&endAfterS=3${busy}`);
    for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
    await r.host.evaluate(() => window.__netbox.start());
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && !(await r.host.evaluate(() => window.__netbox.endedAt))) await sleep(5);
    const endedAt = await r.host.evaluate(() => window.__netbox.endedAt);
    const closedAt = Date.now(); // before the call: the bound includes however long closing the tab takes
    await r.host.close({ runBeforeUnload: true });
    const closeCallMs = Date.now() - closedAt;
    const deadline = Date.now() + (PING_TIMEOUT_S + 4) * 1000;
    let cs = [];
    while (Date.now() < deadline) {
      cs = await Promise.all(r.clients.map((c) => stats(c.page)));
      if (cs.every((x) => x.closed)) break;
      await sleep(50);
    }
    const per = cs.map((x) => ({ id: x.localId, gotRoundEnd: !!x.reel, closed: x.closed?.reason ?? null, code: x.closedCode, closedAfterTabCloseMs: x.closed ? x.closed.wall - closedAt : null }));
    results[key].tabClose = { hostEndedAt: endedAt, closeCallMs, pagehide: await pagehideMarks(r.clients[0].page, closedAt), clients: per };
    check(key, "tab close: every client closed; code 'reel_lost' exactly when its roundEnd never came", per.every((x) => x.closed === 'host_left' && (x.gotRoundEnd ? x.code === 'host_left' : x.code === 'reel_lost')), per);
    check(key, `tab close: every client learned it within ${TAB_CLOSE_MAX_MS} ms (the closed connection, not the ${PING_TIMEOUT_S - 0.25} s heartbeat)`, per.every((x) => x.closedAfterTabCloseMs !== null && x.closedAfterTabCloseMs <= TAB_CLOSE_MAX_MS), per.map((x) => x.closedAfterTabCloseMs));
    await context.close();
  }
}

async function farewell(browser) {
  const key = 'farewell_peer';
  results[key] = {};
  const context = await newContext(browser);
  const r = await room(context, 'peer', 4);
  for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
  await r.host.evaluate(() => window.__netbox.start());
  await sleep(2000);
  const t0 = Date.now();
  const told = await r.host.evaluate(() => window.__netbox.farewellOnly());
  const deadline = Date.now() + (PING_TIMEOUT_S + 4) * 1000;
  let closed = [];
  while (Date.now() < deadline) {
    closed = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.closed)));
    if (closed.every((c) => c)) break;
    await sleep(25);
  }
  const codes = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.closedCode)));
  await sleep(500);
  const hs = await stats(r.host);
  results[key] = { told, clients: closed.map((c, i) => (c ? { reason: c.reason, code: codes[i], afterMs: c.wall - t0 } : null)), hostPlayersAfter: hs.net.host.players, hostClosed: hs.closed };
  check(key, 'the host handed one farewell per player to the broker', told === 3, told);
  check(key, `every player closed{host_left} within ${FAREWELL_MAX_MS} ms through the broker alone (no bye, connections open; the heartbeat would take ${PING_TIMEOUT_S - 0.25} s)`, closed.every((c, i) => c && c.reason === 'host_left' && codes[i] === 'host_left' && c.wall - t0 <= FAREWELL_MAX_MS), results[key].clients);
  check(key, 'the players closed their connections: the host (still running) is alone in its room', hs.net.host.players === 1 && !hs.closed, { players: hs.net.host.players, closed: hs.closed });
  await context.close();
}

async function roomcode(browser) {
  results.roomcode = {};
  const context = await newContext(browser);
  for (const net of ['local', 'peer']) {
    const digits = String(100 + Math.floor(Math.random() * 900)); // a fresh code per run: the public broker is shared
    const want = `KMB${digits}`;
    const a = await open(context, `net=${net}&name=A`);
    const ra = await a.evaluate((c) => window.__netbox.hostTry(c), `kmb-${digits}`);
    const c = await open(context, `net=${net}&name=C`);
    const rc = ra.ok ? await c.evaluate((code) => window.__netbox.join(code), ra.display) : null; // what a player reads off the screen
    const b = await open(context, `net=${net}&name=B`);
    const rb = await b.evaluate((code) => window.__netbox.hostTry(code), `#join=${want}`);
    const rn = await b.evaluate(() => window.__netbox.hostTry('nope'));
    results.roomcode[net] = { want, host: ra, join: rc, second: rb, notACode: rn };
    check('roomcode', `${net}: the host got exactly ${want} from 'kmb-${digits}'`, ra.ok && ra.id === want, ra);
    check('roomcode', `${net}: a player joined with the displayed (Greek) code`, !!rc && rc.ok && rc.id === 'p2', rc);
    check('roomcode', `${net}: a second host on the same code: RoomTakenError (no other code)`, !rb.ok && rb.name === 'RoomTakenError', rb);
    check('roomcode', `${net}: a roomCode that is not a code: RangeError at once`, !rn.ok && rn.name === 'RangeError' && rn.ms < 50, rn);
    await a.evaluate(() => window.__netbox.close());
  }
  await context.close();
}

async function notfound(browser) {
  results.notfound = {};
  const context = await newContext(browser);
  for (const net of ['peer', 'local']) {
    const p = await open(context, `net=${net}`);
    const r = await p.evaluate(() => window.__netbox.join('ZZZ999'));
    results.notfound[net] = r;
    check('notfound', `${net}: room_not_found`, !r.ok && r.code === 'room_not_found', r);
  }
  // the player backs out while the peer connect is still in flight (AbortSignal): AbortError at once, nothing later
  const q = await open(context, 'net=peer');
  const ab = await q.evaluate(() => window.__netbox.joinAbort('ZZZ998', 30));
  results.notfound.abortWhileConnecting = ab;
  check('notfound', 'abort while connecting: AbortError within 100 ms of the abort, nothing surfaces in the 3 s after', ab.outcome === 'AbortError' && ab.afterAbortMs >= 0 && ab.afterAbortMs <= 100 && ab.errorsAfter === 0, ab);
  // no broker at all (nothing listens on 127.0.0.1:59999): the clear-error path
  const dead = await open(context, 'net=peer&broker=127.0.0.1:59999');
  const d = await dead.evaluate(() => window.__netbox.join('ABC123'));
  results.notfound.brokerDown = d;
  check('notfound', 'broker down: broker_unreachable', !d.ok && d.code === 'broker_unreachable', d);
  await context.close();
}

/** A page busy for ms in one piece when its roundStart arrives (who: p1 = the host, p3 = a player, all). */
async function stallCase(browser, key, who, ms) {
  const context = await newContext(browser);
  const r = await room(context, 'local', 4, '', `&blockOnStartMs=${ms}&blockId=${who}`);
  const pages = [r.host, ...r.clients.map((c) => c.page)];
  for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
  await r.host.evaluate(() => window.__netbox.ready(true));
  await sleep(300);
  const t0 = Date.now();
  await r.host.evaluate(() => window.__netbox.start());
  // the blocked pages answer evaluate() only after their block: wait it out, then 4 s of normal play
  await sleep(ms + 500);
  const before = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.snaps)));
  await sleep(4000);
  const all = await Promise.all(pages.map((p) => stats(p)));
  const after = all.slice(1).map((x) => x.snaps);
  const hs = all[0];
  const per = all.map((x, i) => ({ id: x.localId, closed: x.closed ? { reason: x.closed.reason, code: x.closedCode, afterStartMs: x.closed.wall - t0 } : null, blocks: x.blocks.map(([, b]) => b), stallMaxMs: x.stalls.reduce((m, y) => Math.max(m, y[1]), 0), snapsGained: i === 0 ? null : after[i - 1] - before[i - 1], clockSamples: x.net?.clockSamples ?? null }));
  const players = hs.lobby ? hs.lobby.players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`) : null;
  results[key][`${who}_${ms}ms`] = { pages: per, hostPlayers: players, hostDroppedSteps: hs.net?.host?.droppedSteps ?? null, hostStats: hs.net?.host ?? null };
  check(key, `${who} busy ${ms} ms at round start: the planted block ran`, per.some((x) => x.blocks.includes(ms) && x.stallMaxMs >= ms - 50), per.map((x) => `${x.id}:${x.blocks.join('+') || '-'}/${x.stallMaxMs}`));
  check(key, `${who} busy ${ms} ms at round start: nobody closed (no host_left, nobody dropped)`, per.every((x) => !x.closed), per.map((x) => `${x.id}:${x.closed ? x.closed.reason + '/' + x.closed.code + '@' + x.closed.afterStartMs : 'open'}`));
  check(key, `${who} busy ${ms} ms at round start: the host still has 4 connected players`, !!players && players.length === 4 && players.every((p) => p.endsWith(':on')), players);
  check(key, `${who} busy ${ms} ms at round start: every client got >= 40 snapshots in the 4 s after`, per.slice(1).every((x) => x.snapsGained >= 40), per.slice(1).map((x) => `${x.id}:${x.snapsGained}`));
  await context.close();
}

async function stall(browser) {
  const key = 'stall_local';
  results[key] = {};
  const only = process.env.NET_STALL_ONLY ?? ''; // e.g. 'p3_6000'
  for (const [who, ms] of [['p3', 6000], ['p3', 12000], ['p1', 6000], ['p1', 12000], ['all', 12000]]) {
    if (only && !`${who}_${ms}`.includes(only)) continue;
    await stallCase(browser, key, who, ms);
  }
}

/** Reel start sync: 4 pages, the round ends after endAfterS with a 400 KB reel; the 4 pages' fired reel starts. */
async function reelsyncCase(browser, key, name, net, allExtra = '', endAfterS = 3) {
  const { context, r, hs, cs } = await reelRound(browser, net, 400, '', allExtra, endAfterS);
  const pages = [r.host, ...r.clients.map((c) => c.page)];
  // wait for every page's reel start (lead ~4.5 s after the round's end)
  const deadline = Date.now() + 15000;
  let all = [hs, ...cs];
  while (Date.now() < deadline) {
    all = await Promise.all(pages.map((p) => stats(p)));
    if (all.every((x) => x.reelStart && x.reelStart.fired !== null)) break;
    await sleep(200);
  }
  const rs = all.map((x) => ({ id: x.localId, startAt: x.reelStart?.startAt ?? null, leadMs: x.reelStart ? Math.round(x.reelStart.leadMs) : null, predicted: x.reelStart?.predicted ?? null, fired: x.reelStart?.fired ?? null, rttMs: x.net?.rttMs ?? null, samples: x.net?.clockSamples ?? null, closed: x.closed?.reason ?? null }));
  const fired = rs.map((x) => x.fired).filter((v) => v !== null);
  const pred = rs.map((x) => x.predicted).filter((v) => v !== null);
  const spread = (a) => (a.length ? Math.round((Math.max(...a) - Math.min(...a)) * 10) / 10 : null);
  const t0 = fired.length ? Math.min(...fired) : 0;
  results[key][name] = { spreadFiredMs: spread(fired), spreadPredictedMs: spread(pred), pages: rs.map((x) => ({ ...x, fired: x.fired === null ? null : Math.round((x.fired - t0) * 10) / 10, predicted: x.predicted === null ? null : Math.round((x.predicted - t0) * 10) / 10 })) };
  check(key, `${name}: every page has RoundResult.reelStartAt (one value) and reached it`, fired.length === 4 && new Set(rs.map((x) => x.startAt)).size === 1, rs.map((x) => `${x.id}:${x.startAt}/${x.fired !== null}`));
  check(key, `${name}: the start was still ahead when the roundEnd came (lead > 0 on every page)`, rs.every((x) => x.leadMs !== null && x.leadMs > 0), rs.map((x) => x.leadMs));
  check(key, `${name}: the 4 reel starts lie within ${REELSYNC_MAX_MS} ms`, fired.length === 4 && spread(fired) < REELSYNC_MAX_MS, results[key][name]);
  await context.close();
}

async function reelsync(browser) {
  const key = 'reelsync';
  results[key] = {};
  await reelsyncCase(browser, key, 'local', 'local');
  await reelsyncCase(browser, key, 'local_60ms_30jitter', 'local', '&netLatency=60&netJitter=30');
  await reelsyncCase(browser, key, 'local_p3_stalled_3s_at_start', 'local', '&blockOnStartMs=3000&blockId=p3', 6);
  if (!process.env.NET_NO_PEER) await reelsyncCase(browser, key, 'peer', 'peer');
}

/** DECISIONS 22 (wave 4): the round waits at time 0 for every page to load it. 3 pages over ?net=local; `extra` makes
 *  p3 (and maybe p2) slow: '&blockOnStartMs=8000&blockId=p3' (its main thread busy, as a level build) or
 *  '&loadMs=p2:3000,p3:8000' (not blocking: it keeps answering pings). The test runner samples the host's clock and
 *  steps every 200 ms meanwhile. Works against an older sandbox too (no roundHold / loadMs there: those fields are null),
 *  which is how the 'before' numbers are taken. */
async function holdCase(browser, key, name, extra, waitMs) {
  const context = await newContext(browser);
  const r = await room(context, 'local', 3, '', extra);
  const pages = [r.host, ...r.clients.map((c) => c.page)];
  for (const c of r.clients) await c.page.evaluate(() => window.__netbox.ready(true));
  await r.host.evaluate(() => window.__netbox.ready(true));
  await sleep(300);
  await r.host.evaluate(() => window.__netbox.start());
  const samples = []; // host [page clock, steps, serverTime]
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const h = await r.host.evaluate(() => { const s = window.__netbox.session; return [performance.timeOrigin + performance.now(), s.netStats().host.steps, s.serverTime()]; });
    samples.push(h);
    await sleep(200);
  }
  const all = await Promise.all(pages.map(async (p) => {
    const x = await stats(p);
    // an older sandbox (the 'before' run) has no firstIntentAt / roundStartAt: its first walking sample and its roundStart event
    const old = await p.evaluate(() => ({ own0: window.__netbox.own[0]?.[0] ?? 0, rs: window.__netbox.events.filter((e) => e.e === 'roundStart').pop()?.at ?? 0 }));
    return { ...x, firstIntentAt: x.firstIntentAt ?? (old.own0 >= old.rs ? old.own0 : 0), roundStartAt: x.roundStartAt ?? old.rs, serverTime: x.serverTime ?? await p.evaluate(() => window.__netbox.session.serverTime()), at: x.at ?? Date.now() };
  }));
  const hostAt = (t) => { let best = null; for (const s of samples) if (s[0] <= t && (!best || s[0] > best[0])) best = s; return best; };
  const per = all.map((x) => {
    const rel = x.holdLog ? x.holdLog.filter((h) => h[1] === null && h[0] >= x.roundStartAt).pop() ?? null : null;
    return {
      id: x.localId, firstIntentMs: x.firstIntentAt ? Math.round(x.firstIntentAt - all[0].roundStartAt) : null,
      released: rel ? { ms: Math.round(rel[0] - all[0].roundStartAt), serverTime: Math.round(rel[2] * 1000) / 1000 } : null,
      holdLog: x.holdLog ? x.holdLog.filter((h) => h[0] >= x.roundStartAt - 50).map(([t, w, st]) => `${Math.round(t - all[0].roundStartAt)}ms:${w ? w.join('+') : 'run'}@${st.toFixed(3)}`) : null,
      closed: x.closed ? { reason: x.closed.reason, code: x.closedCode, ms: Math.round(x.closed.at - all[0].roundStartAt) } : null,
      gone: x.net?.gone ?? null, serverTime: x.serverTime, at: x.at, stallMaxMs: x.stalls.reduce((m, y) => Math.max(m, y[1]), 0),
    };
  });
  const last = per.reduce((m, x) => (x.firstIntentMs !== null && x.firstIntentMs > m ? x.firstIntentMs : m), 0);
  const atLast = hostAt(all[0].roundStartAt + last - 150); // the host just before the last page's first intent
  const hs = all[0].net?.host ?? {};
  const players = all[0].lobby ? all[0].lobby.players.map((p) => `${p.id}:${p.connected ? 'on' : 'GONE'}`) : null;
  const res = {
    lastFirstIntentMs: last, hostBeforeLastLoad: atLast ? { steps: atLast[1], serverTime: Math.round(atLast[2] * 1000) / 1000 } : null,
    hostEnd: { steps: hs.steps, holdMsLast: hs.holdMsLast ?? null, holdCapped: hs.holdCapped ?? null, heldInputs: hs.heldInputs ?? null, dropped: hs.dropped ?? null, lastDrop: hs.lastDrop ?? null },
    simLoaded: all[0].simLoaded, simClockStarts: all[0].simClockStarts ?? null, hostPlayers: players, pages: per,
  };
  results[key][name] = res;
  await context.close();
  return res;
}

/** SimLike.markLoaded order as the host's FakeSim saw it: p1 and p2 (loading at once) in either order, then p3 */
const loadedP3Last = (l) => Array.isArray(l) && l.length === 3 && l[2] === 'p3' && [...l].sort().join() === 'p1,p2,p3';

async function hold(browser) {
  const key = 'hold';
  results[key] = {};
  const only = process.env.NET_HOLD_ONLY ?? '';
  const want = (n) => !only || n.includes(only);
  // A: p3's page builds its round for 8 s in one piece (blocked); host and p2 load at once
  if (want('blocked_8s')) {
    const a = await holdCase(browser, key, 'blocked_8s', '&blockOnStartMs=8000&blockId=p3', 13000);
    check(key, 'blocked_8s: p3 really was blocked ~8 s (its first intent 8-10 s after the roundStart)', a.lastFirstIntentMs >= 7900 && a.lastFirstIntentMs < 10000, a.lastFirstIntentMs);
    check(key, 'blocked_8s: the host made no Sim step and its clock stood at 0 until p3 had loaded', !!a.hostBeforeLastLoad && a.hostBeforeLastLoad.steps === 0 && a.hostBeforeLastLoad.serverTime === 0, a.hostBeforeLastLoad);
    check(key, "blocked_8s: every page's wait ended within 300 ms of p3's first intent, its clock then < 0.1 s", a.pages.every((x) => x.released && Math.abs(x.released.ms - a.lastFirstIntentMs) <= 300 && x.released.serverTime < 0.1), a.pages.map((x) => ({ id: x.id, released: x.released })));
    check(key, 'blocked_8s: the clocks agree afterwards (each page within 50 ms of the host)', a.pages.every((x) => Math.abs((x.serverTime - (x.at - a.pages[0].at) / 1000) - a.pages[0].serverTime) < 0.05), a.pages.map((x) => x.serverTime));
    check(key, 'blocked_8s: nobody closed; the Sim learnt every load once, p3 last (host and p2 race for first)', a.pages.every((x) => !x.closed) && loadedP3Last(a.simLoaded), { closed: a.pages.map((x) => x.closed), simLoaded: a.simLoaded });
  }
  // A2: the same without blocking (p2 after 3 s, p3 after 8 s): the pages say who they wait for
  if (want('loading_3s_8s')) {
    const b = await holdCase(browser, key, 'loading_3s_8s', '&loadMs=p2:3000,p3:8000', 11000);
    check(key, 'loading_3s_8s: no step and a host clock of 0 until the last page loaded', !!b.hostBeforeLastLoad && b.hostBeforeLastLoad.steps === 0 && b.hostBeforeLastLoad.serverTime === 0, b.hostBeforeLastLoad);
    check(key, 'loading_3s_8s: each page waited for p1+p2+p3, then p2+p3, then p3, then ran (Session.roundHold)', b.pages.every((x) => (x.holdLog ?? []).map((h) => h.split(':')[1].split('@')[0]).join(' ').endsWith('p2+p3 p3 run')), b.pages.map((x) => x.holdLog));
    check(key, 'loading_3s_8s: host held the round 7.8-8.6 s', b.hostEnd.holdMsLast >= 7800 && b.hostEnd.holdMsLast <= 8600, b.hostEnd.holdMsLast);
  }
  // B: p3 never finishes loading inside net.json loadHoldMaxS (30 s); it keeps answering pings
  if (want('cap')) {
    const c = await holdCase(browser, key, 'cap', '&loadMs=p3:36000', 38000);
    const first = c.pages[0].released;
    check(key, 'cap: the round starts without p3 at loadHoldMaxS (30 s; 29.8-30.6 s after the roundStart), counted, the Sim told once (startClock, p1+p2 loaded)', !!first && first.ms >= 29800 && first.ms <= 30600 && c.hostEnd.holdCapped === 1 && JSON.stringify((c.simClockStarts ?? []).map((l) => [...l].sort())) === '[["p1","p2"]]', { released: first, holdCapped: c.hostEnd.holdCapped, simClockStarts: c.simClockStarts });
    check(key, 'cap: p3 (pinging, still loading) is not dropped; it is told to the Sim when it loads at 36 s', (c.hostPlayers ?? []).every((p) => p.endsWith(':on')) && loadedP3Last(c.simLoaded), { players: c.hostPlayers, simLoaded: c.simLoaded });
  }
  // C: the judge's lobby2 case: p3's page is busy 35 s at round start (longer than loadSilenceS = 30 s)
  if (want('dropped')) {
    const d = await holdCase(browser, key, 'dropped_35s', '&blockOnStartMs=35000&blockId=p3', 38000);
    const p3 = d.pages[2];
    check(key, "dropped_35s: the silent page is told it was dropped ('kicked'/'dropped', NetStats.gone.cause 'dropped'), not 'host_left'", !!p3.closed && p3.closed.reason === 'kicked' && p3.closed.code === 'dropped' && p3.gone?.cause === 'dropped', { closed: p3.closed, gone: p3.gone });
    check(key, 'dropped_35s: host and p2 stay; the host counted the drop with its silence (30-31 s)', !d.pages[0].closed && !d.pages[1].closed && d.hostEnd.dropped === 1 && d.hostEnd.lastDrop?.silenceMs >= 30000 && d.hostEnd.lastDrop?.silenceMs < 31000, { host: d.pages[0].closed, p2: d.pages[1].closed, lastDrop: d.hostEnd.lastDrop });
  }
}

async function probe(browser) {
  results.probe = {};
  const context = await newContext(browser);
  const p = await open(context, 'net=peer');
  results.probe.peerjs = await p.evaluate(() => window.__netbox.probePeerJs(20000));
  const pr = results.probe.peerjs;
  check('probe', 'measured: PeerJS reliable:false = ordered:false but maxRetransmits null (still retransmits)', pr.outbound.reliableFalse.ordered === false && pr.outbound.reliableFalse.maxRetransmits === null && pr.outbound.reliableFalse.maxPacketLifeTime === null, pr.outbound.reliableFalse);
  check('probe', 'measured: each PeerJS DataConnection has its own RTCPeerConnection', pr.separatePeerConnections === true, pr.separatePeerConnections);
  await context.close();
}

async function order(browser) {
  results.order = {};
  const context = await newContext(browser);
  const p = await open(context, 'net=local');
  const r = await p.evaluate(() => window.__netbox.orderProbe(50, 20, 15, 20));
  results.order.result = r;
  for (const k of ['createLinkPair', 'localTransport']) {
    const x = r[k];
    check('order', `${k}: rel complete and in order under 15 ms latency + 20 ms jitter (inversions 0, close after the last message)`, x && x.received === x.sent && x.inversions === 0 && x.closedAfter === x.sent, x);
  }
  await context.close();
}

// Per-scenario budgets (s): a scenario that overruns is a FAIL, its contexts are closed, and the next one runs.
// The global watchdog is only a last resort (e.g. the browser itself stops answering).
// NET_BUDGET_SCALE shrinks or stretches every budget (e.g. 0.01 to see an overrun reported and the run go on).
const BUDGET_SCALE = Number(process.env.NET_BUDGET_SCALE ?? 1);
const BUDGET_S = Object.fromEntries(Object.entries({ probe: 60, order: 60, notfound: 60, roomcode: 90, local: 150, peer: 180, hang: 120, reel: 240, reellost: 240, farewell: 90, stall: 240, reelsync: 240, hold: 300 }).map(([k, v]) => [k, v * BUDGET_SCALE]));
const WATCHDOG_S = Number(process.env.NET_WATCHDOG_S ?? 900);
let current = 'start';
setTimeout(() => {
  console.log(JSON.stringify({ ...results, failures: [...failures, `watchdog: still in '${current}' after ${WATCHDOG_S} s`] }, null, 1));
  console.log(`NET_E2E=FAIL (watchdog in ${current})`);
  process.exit(2);
}, WATCHDOG_S * 1000).unref();

const browser = await chromium.launch({ headless: true });
const steps = [
  ['probe', () => probe(browser)], ['order', () => order(browser)], ['notfound', () => notfound(browser)], ['roomcode', () => roomcode(browser)],
  ['local', () => coop(browser, 'local')], ['peer', () => coop(browser, 'peer')],
  ['hang', async () => { await hang(browser, 'local'); await hang(browser, 'peer'); }],
  ['reel', async () => { await reel(browser, 'local'); await reel(browser, 'peer'); }],
  ['reellost', async () => { await reellost(browser, 'local'); await reellost(browser, 'peer'); }],
  ['farewell', () => farewell(browser)],
  ['stall', () => stall(browser)],
  ['reelsync', () => reelsync(browser)],
  ['hold', () => hold(browser)],
];
results.scenarioSeconds = {};
for (const [name, run] of steps) {
  if (which !== name && which !== 'all') continue;
  current = name;
  const t0 = Date.now();
  let timer;
  const budget = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`scenario budget of ${BUDGET_S[name]} s exceeded`)), BUDGET_S[name] * 1000); });
  try {
    const running = run();
    running.catch(() => {}); // after an overrun its pages are closed under it: that late rejection is expected
    await Promise.race([running, budget]);
  } catch (e) {
    failures.push(`${name}: ${e?.message?.startsWith('scenario budget') ? e.message : `exception: ${e?.stack ?? e}`}`);
    (results[name] ??= {}).checks ??= [];
    results[name].checks.push({ name: 'finished within its budget', ok: false, value: String(e?.message ?? e) });
  } finally {
    clearTimeout(timer);
    for (const c of [...live]) await c.close().catch(() => {});
  }
  results.scenarioSeconds[name] = Math.round((Date.now() - t0) / 100) / 10;
}
current = 'close';
await browser.close();
results.failures = failures;
const json = JSON.stringify(results, null, 1);
console.log(json);
if (OUT) writeFileSync(OUT, json);
const checks = Object.values(results).flatMap((r) => (r && Array.isArray(r.checks) ? r.checks : []));
if (checks.length === 0) console.log('NET_E2E=FAIL (NOT EXERCISED: zero checks ran)');
else console.log(failures.length ? `NET_E2E=FAIL (${failures.length} of ${checks.length})` : `NET_E2E=OK (${checks.length} checks)`);
process.exit(failures.length || checks.length === 0 ? 1 : 0);
