// Network end-to-end test for sandbox/net.html (headless Chromium, Playwright). Run from the repo root:
//   node src/net/tools/e2e.mjs [probe|order|notfound|local|peer|hang|all]
// Needs a dev server on 5197 with HMR off (a reload pushed by any file edit destroys a run):
//   npx vite --config src/net/tools/vite.config.mjs --bypass-lock
// Scenarios:
//   probe    what PeerJS 1.5 really creates for reliable:true/false (RTCDataChannel read back)
//   order    'rel' ordering under simulated latency + jitter in the browser (createLinkPair, LocalTransport)
//   notfound joining a code nobody hosts (peer and local): time until 'room_not_found'
//   local    1 host + 3 clients in ONE browser context over BroadcastChannel (?net=local)
//   peer     1 host + 3 clients through the public PeerJS broker (real WebRTC, internet needed)
//   hang     the host tab freezes (busy loop, no close): time until clients get closed{host_left}
// Every scenario has its own time budget: one that hangs is reported as FAIL and the run goes on with the next.
// Prints one JSON result per scenario and ends with NET_E2E=OK or NET_E2E=FAIL (missing token = failure).
/* global process, console, setTimeout, clearTimeout, window, URL */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = process.env.NET_BASE ?? 'http://localhost:5197/sandbox/net.html';
const OUT = process.env.NET_OUT ?? null;
const which = process.argv[2] ?? 'all';
const EXTRA = process.env.NET_QUERY ? `&${process.env.NET_QUERY}` : ''; // e.g. netLatency=60&netJitter=30&netLoss=0.05 (local only)
const SNAPS = Number(process.env.NET_SNAPS ?? 200);
const FULL_LIGHTS = Number(process.env.NET_FULL_LIGHTS ?? 3000); // host FakeSim 'full' event size → chunked over PeerJS
const PING_TIMEOUT_S = 8; // tuning.net.pingTimeoutS (checked against the page below)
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

async function room(context, net, n) {
  const host = await open(context, `net=${net}&name=Host&fullLights=${FULL_LIGHTS}`);
  const t0 = Date.now();
  const id = await host.evaluate(() => window.__netbox.host());
  const hostMs = Date.now() - t0;
  const clients = [];
  for (let i = 0; i < n - 1; i++) {
    const page = await open(context, `net=${net}&name=C${i + 2}`);
    const join = await page.evaluate((code) => window.__netbox.join(code), id);
    clients.push({ page, join });
  }
  return { host, id, hostMs, clients };
}

const stats = (p) => p.evaluate(() => window.__netbox.stats());

/** p3's interpolated view of p2 against p2's own positions: error at the same wall time and at the best lag. */
async function viewError(ownerPage, viewerPage, pid, which = 'views') {
  const own = await ownerPage.evaluate(() => window.__netbox.own);
  const view = await viewerPage.evaluate(([id, w]) => window.__netbox[w][id] ?? [], [pid, which]);
  if (own.length < 10 || view.length < 10) return { samples: view.length, note: 'not enough samples' };
  const at = (t) => {
    let lo = 0, hi = own.length - 1;
    if (t <= own[0][0] || t >= own[hi][0]) return null;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (own[m][0] <= t) lo = m; else hi = m; }
    const a = own[lo], b = own[hi], f = (t - a[0]) / (b[0] - a[0]);
    return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  };
  const errs = (lag) => {
    const e = [];
    for (const [t, x, z] of view) { const o = at(t - lag); if (o) e.push(Math.hypot(o[0] - x, o[1] - z)); }
    e.sort((a, b) => a - b);
    return e;
  };
  const summary = (e) => ({ n: e.length, mean: +(e.reduce((s, v) => s + v, 0) / e.length).toFixed(3), p95: +e[Math.floor(e.length * 0.95)].toFixed(3), max: +e[e.length - 1].toFixed(3) });
  let best = 0, bestMean = Infinity;
  for (let lag = 0; lag <= 500; lag += 5) { const e = errs(lag); const m = e.reduce((s, v) => s + v, 0) / e.length; if (m < bestMean) { bestMean = m; best = lag; } }
  return { sameTime: summary(errs(0)), bestLagMs: best, atBestLag: summary(errs(best)) };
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
  results[key].p2SeenByP3 = await viewError(r.clients[0].page, r.clients[1].page, 'p2');
  results[key].p2SeenByP3_pingClock = await viewError(r.clients[0].page, r.clients[1].page, 'p2', 'viewsPing');
  const vb = results[key].p2SeenByP3.atBestLag;
  check(key, 'p2 seen by p3 within 0.5 m of p2 own (max, at best lag)', vb && vb.max <= 0.5, results[key].p2SeenByP3);
  // host leaves: close the host tab
  const tClose = Date.now();
  await r.host.close({ runBeforeUnload: true });
  const closedDeadline = Date.now() + (PING_TIMEOUT_S + 4) * 1000;
  let closed = [];
  while (Date.now() < closedDeadline) {
    closed = await Promise.all(r.clients.map((c) => c.page.evaluate(() => window.__netbox.closed)));
    if (closed.every((c) => c)) break;
    await sleep(50);
  }
  results[key].hostLeft = closed.map((c) => (c ? { reason: c.reason, afterMs: Math.round(c.at - tClose) } : null));
  check(key, `all clients closed{host_left} within pingTimeoutS (${PING_TIMEOUT_S} s) of the host tab closing`, closed.every((c) => c && c.reason === 'host_left' && c.at - tClose <= PING_TIMEOUT_S * 1000), results[key].hostLeft);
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
  results[key].closed = closed.map((c) => (c ? { reason: c.reason, afterMs: Math.round(c.at - tHang) } : null));
  check(key, `clients of a frozen host closed{host_left} within pingTimeoutS (${PING_TIMEOUT_S} s)`, closed.every((c) => c && c.reason === 'host_left' && c.at - tHang <= PING_TIMEOUT_S * 1000 + 300), results[key].closed);
  check(key, 'not before pingTimeoutS - 1 s (it is the heartbeat, not something else)', closed.every((c) => c && c.at - tHang >= (PING_TIMEOUT_S - 1) * 1000), results[key].closed);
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
const BUDGET_S = Object.fromEntries(Object.entries({ probe: 60, order: 60, notfound: 60, local: 150, peer: 180, hang: 120 }).map(([k, v]) => [k, v * BUDGET_SCALE]));
const WATCHDOG_S = Number(process.env.NET_WATCHDOG_S ?? 900);
let current = 'start';
setTimeout(() => {
  console.log(JSON.stringify({ ...results, failures: [...failures, `watchdog: still in '${current}' after ${WATCHDOG_S} s`] }, null, 1));
  console.log(`NET_E2E=FAIL (watchdog in ${current})`);
  process.exit(2);
}, WATCHDOG_S * 1000).unref();

const browser = await chromium.launch({ headless: true });
const steps = [
  ['probe', () => probe(browser)], ['order', () => order(browser)], ['notfound', () => notfound(browser)],
  ['local', () => coop(browser, 'local')], ['peer', () => coop(browser, 'peer')],
  ['hang', async () => { await hang(browser, 'local'); await hang(browser, 'peer'); }],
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
