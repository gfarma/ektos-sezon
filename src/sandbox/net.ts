// Network sandbox (sandbox/net.html): a manual test page for sessions over ?net=local (BroadcastChannel tabs) or
// ?net=peer (PeerJS public broker), and the page the Playwright network test drives through window.__netbox.
// Uses FakeSim by default (?sim=real for src/sim/sim.ts). Once a round runs, the page walks its player in a circle
// (intents at tuning.net.intentHz) and records its own positions and the interpolated view of every other player.

import { TUNING } from '../core/config';
import { SnapshotInterpolator, type InterpMode } from '../net/interp';
import { NetError, PROTOCOL_VERSION } from '../net/protocol';
import { normalizeRoomCode, roomFromHash } from '../net/roomcode';
import { createHostSession, createSoloSession, joinSession, memoryAIHost, type Session, type SessionOptions } from '../net/session';
import { fakeSimFactory } from '../net/testing';
import { LocalTransport, createLinkPair, type Link } from '../net/transport';
import type { MonsterSnap, PlayerSnap } from '../sim/types';

const q = new URLSearchParams(location.search);
const NET_KIND: 'local' | 'peer' = q.get('net') === 'local' ? 'local' : 'peer';
const SIM = q.get('sim') === 'real' ? 'real' : 'fake';
const BROKER = q.get('broker'); // host:port of a PeerServer (e2e: a dead port → broker_unreachable)
const TICKER: 'worker' | 'interval' = q.get('ticker') === 'interval' ? 'interval' : 'worker';
const FULL_LIGHTS = Number(q.get('fullLights') ?? 1); // FakeSim: inflate the 'full' event (chunking test)
const WALK_R = Number(q.get('walkR') ?? 2); // m
const WALK_W = Number(q.get('walkW') ?? 1); // rad/s → speed = R·W
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const abs = () => performance.timeOrigin + performance.now();

type Sample = [number, number, number]; // [abs ms, x, z]
const CAP = 4000;
const push = (arr: Sample[], s: Sample) => { arr.push(s); if (arr.length > CAP) arr.shift(); };

const box = {
  session: null as Session | null,
  version: PROTOCOL_VERSION,
  transport: NET_KIND,
  events: [] as Array<{ at: number; e: string; n?: number }>,
  snaps: 0,
  closed: null as { reason: string; at: number } | null,
  errors: [] as Array<{ code: string; detail?: string }>,
  own: [] as Sample[],
  views: {} as Record<string, Sample[]>,
  modes: { empty: 0, interp: 0, extrap: 0, hold: 0, early: 0 } as Record<InterpMode, number>,
  /** the same, for a second interpolator driven by the ping/pong clock (session.serverTime()) instead of arrivals */
  viewsPing: {} as Record<string, Sample[]>,
  modesPing: { empty: 0, interp: 0, extrap: 0, hold: 0, early: 0 } as Record<InterpMode, number>,
  frames: 0,
  /** lights in the last 'full' event received, and its last light id (chunked reliable messages arrive whole) */
  full: null as { lights: number; last: string } | null,
  intents: 0,
  log: [] as string[],

  opts(): SessionOptions {
    const broker = BROKER ? { host: BROKER.split(':')[0], port: Number(BROKER.split(':')[1] ?? 9000), secure: false } : undefined;
    return { transport: NET_KIND, broker, simHost: memoryAIHost(), ticker: TICKER, ...(SIM === 'fake' ? { simFactory: fakeSimFactory({ fullLights: FULL_LIGHTS }) } : {}) };
  },
  async host(): Promise<string> { attach(await createHostSession(profile('Host'), box.opts())); return box.session!.netStats().roomId!; },
  solo(): string { attach(createSoloSession(profile('Solo'), box.opts())); return 'solo'; },
  async join(code: string, name = 'Guest'): Promise<{ ok: true; id: string; joinMs: number | null } | { ok: false; code: string; detail?: string; ms: number }> {
    const t0 = performance.now();
    try {
      attach(await joinSession(code, profile(name), box.opts()));
      return { ok: true, id: box.session!.localId, joinMs: box.session!.netStats().joinMs };
    } catch (e) {
      const ne = e instanceof NetError ? e : new NetError('broker_unreachable', String(e));
      say(`join failed: ${ne.code} ${ne.detail ?? ''}`);
      return { ok: false, code: ne.code, detail: ne.detail, ms: performance.now() - t0 };
    }
  },
  /** joinSession with an AbortSignal that fires after abortAfterMs (the player backs out while connecting). */
  async joinAbort(code: string, abortAfterMs: number): Promise<{ outcome: string; ms: number; afterAbortMs: number; errorsAfter: number }> {
    if (NET_KIND === 'peer') await import('../net/peer'); // warm: the timing below is the connect, not a module load
    const ac = new AbortController();
    const t0 = performance.now();
    let abortedAt = 0;
    setTimeout(() => { abortedAt = performance.now(); ac.abort(); }, abortAfterMs);
    let outcome: string;
    try {
      const s = await joinSession(code, profile('Quitter'), { ...box.opts(), signal: ac.signal });
      outcome = `joined ${s.localId}`;
      s.close();
    } catch (e) {
      outcome = e instanceof NetError ? `NetError ${e.code}` : `${(e as Error).name}`;
    }
    const ms = performance.now() - t0;
    const afterAbortMs = abortedAt ? performance.now() - abortedAt : -1;
    const before = box.errors.length + box.log.length;
    await sleepMs(3000); // nothing may surface later from the abandoned connect
    return { outcome, ms, afterAbortMs, errorsAfter: box.errors.length + box.log.length - before };
  },
  ready(on = true) { box.session?.setReady(on); },
  start() { box.session?.hostStart(); },
  lobbyReturn() { box.session?.hostReturnToLobby(); },
  close() { box.session?.close(); },
  /** freeze this tab's main thread (a hung host): no messages, no close */
  hang(ms: number) { const end = performance.now() + ms; while (performance.now() < end) { /* busy */ } },
  stats() {
    const s = box.session;
    return { localId: s?.localId ?? null, role: s?.role ?? null, lobby: s?.lobby() ?? null, net: s?.netStats() ?? null, snaps: box.snaps, frames: box.frames, intents: box.intents, modes: { ...box.modes }, modesPing: { ...box.modesPing }, full: box.full, closed: box.closed, errors: box.errors, events: box.events.length, ticker: s?.netStats().host?.ticker ?? null, visibility: document.visibilityState };
  },
  async iceRtt(): Promise<number | null> {
    const s = box.session as (Session & { iceRtt?: () => Promise<number | null> }) | null;
    return s?.iceRtt ? s.iceRtt() : null;
  },
  /** What PeerJS 1.5 really creates for reliable:true / reliable:false (read back from RTCDataChannel), two peers in this page.
   *  Both 'open' listeners are attached before anything is awaited (either peer may open first), and every wait has
   *  a deadline, so a broker problem returns an error instead of hanging the run. */
  async probePeerJs(timeoutMs = 20000): Promise<Record<string, unknown>> {
    const { default: Peer } = await import('peerjs');
    const opts = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } };
    const a = new Peer(opts);
    const b = new Peer(opts);
    const t0 = performance.now();
    const opened = (p: InstanceType<typeof Peer>, name: string) => new Promise<string>((res, rej) => {
      if (p.open) { res(p.id); return; }
      p.once('open', (id) => res(id));
      p.once('error', (e) => rej(new Error(`${name}: ${e.type} ${e.message}`)));
    });
    const inbound: Record<string, RTCDataChannel> = {};
    a.on('connection', (c) => c.on('open', () => { inbound[c.label] = c.dataChannel; }));
    try {
      const [idA] = await withTimeout(Promise.all([opened(a, 'peer a'), opened(b, 'peer b')]), timeoutMs, 'both peers open');
      const openMs = performance.now() - t0;
      const open = (label: string, reliable: boolean) => withTimeout(new Promise<RTCDataChannel & { pc: RTCPeerConnection }>((res, rej) => {
        const c = b.connect(idA, { label, reliable, serialization: 'raw' });
        c.on('open', () => res(Object.assign(c.dataChannel, { pc: c.peerConnection })));
        c.on('error', (e) => rej(new Error(`${label}: ${e.type} ${e.message}`)));
      }), timeoutMs, `DataConnection '${label}' open`);
      const r = await open('rel', true);
      const u = await open('unrel', false);
      await withTimeout(new Promise<void>((res) => { const t = setInterval(() => { if (inbound.rel && inbound.unrel) { clearInterval(t); res(); } }, 20); }), timeoutMs, 'inbound channels on peer a');
      const desc = (d: RTCDataChannel | undefined) => (d ? { ordered: d.ordered, maxRetransmits: d.maxRetransmits, maxPacketLifeTime: d.maxPacketLifeTime } : null);
      return {
        openMs: Math.round(openMs),
        outbound: { reliableTrue: desc(r), reliableFalse: desc(u) },
        inbound: { reliableTrue: desc(inbound.rel), reliableFalse: desc(inbound.unrel) },
        separatePeerConnections: r.pc !== u.pc,
      };
    } finally {
      a.destroy();
      b.destroy();
    }
  },
  /** Ordering of 'rel' under simulated latency + jitter, in this browser: createLinkPair and LocalTransport, bursts of
   *  `perBurst` messages 1 ms apart, then a close. Inversions must be 0 and the close must come after the last message. */
  async orderProbe(bursts = 50, perBurst = 20, latencyMs = 15, jitterMs = 20): Promise<Record<string, unknown>> {
    const cond = { latencyMs, jitterMs, loss: 0.1, seed: 5 };
    const run = async (tx: Link, rx: Link) => {
      const got: number[] = [];
      let closedAfter: number | null = null;
      rx.attach((ch, d) => { if (ch === 'rel') got.push(Number(d)); }, () => { closedAfter = got.length; });
      let n = 0;
      for (let b = 0; b < bursts; b++) { for (let i = 0; i < perBurst; i++) tx.send('rel', String(n++)); await sleepMs(1); }
      tx.close();
      const until = performance.now() + 3000;
      while (closedAfter === null && performance.now() < until) await sleepMs(20);
      let inversions = 0;
      for (let i = 1; i < got.length; i++) if (got[i] < got[i - 1]) inversions++;
      return { sent: n, received: got.length, inversions, closedAfter };
    };
    const [pa, pb] = createLinkPair('a', 'b', cond);
    const pair = await run(pa, pb);
    const host = new LocalTransport(cond);
    let hostLink: Link | null = null;
    const room = `ORD${Math.floor(Math.random() * 900 + 100)}`;
    await host.listen(room, (l) => { hostLink = l; });
    const client = new LocalTransport({ ...cond, seed: 6 });
    const c = await client.connect(room);
    const until = performance.now() + 2000;
    while (!hostLink && performance.now() < until) await sleepMs(5);
    const local = hostLink ? await run(c, hostLink) : { error: 'host link never opened' };
    host.close();
    client.close();
    return { createLinkPair: pair, localTransport: local };
  },
};

function sleepMs(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout after ${ms} ms: ${what}`)), ms);
    p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
  });
}
declare global { interface Window { __netbox: typeof box } }
window.__netbox = box;

function profile(name: string) { return { name: q.get('name') ?? name, outfit: 'default', gear: [] as string[] }; }
function say(s: string) { box.log.push(`${new Date().toISOString().slice(11, 23)} ${s}`); if (box.log.length > 200) box.log.shift(); $('log').textContent = box.log.slice(-40).join('\n'); }

let interp = new SnapshotInterpolator();
const pingClock = () => (box.session ? box.session.serverTime() * 1000 : 0);
let interpPing = new SnapshotInterpolator({ clock: pingClock });
let intentTimer: ReturnType<typeof setInterval> | null = null;
let latestPlayers = new Map<string, PlayerSnap>();
let latestMonsters = new Map<string, MonsterSnap>();

function attach(s: Session) {
  box.session = s;
  say(`session ${s.role} as ${s.localId}`);
  s.on('lobby', () => render());
  s.on('event', (ev) => {
    box.events.push({ at: abs(), e: ev.e, n: ev.e === 'scare' ? Number(ev.params?.n) : undefined });
    if (ev.e === 'roundStart') { interp = new SnapshotInterpolator(); interpPing = new SnapshotInterpolator({ clock: pingClock }); startWalking(); say(`roundStart seed ${ev.start.seed}, roster ${ev.start.roster.map((r) => `${r.id}:${r.role}`).join(' ')}`); }
    if (ev.e === 'roundEnd' || (ev.e === 'phase' && ev.phase === 'lobby')) stopWalking();
    if (ev.e === 'full') box.full = { lights: ev.state.lights.length, last: ev.state.lights[ev.state.lights.length - 1]?.id ?? '' };
    if (ev.e !== 'noise') say(`event ${ev.e}`);
  });
  s.on('snapshot', (snap) => { box.snaps++; interp.push(snap, performance.now()); interpPing.push(snap, performance.now()); });
  s.on('error', (e) => { box.errors.push(e); say(`error ${e.code} ${e.detail ?? ''}`); });
  s.on('closed', (c) => { box.closed = { reason: c.reason, at: abs() }; stopWalking(); say(`closed: ${c.reason}`); render(); });
  render();
}

function startWalking() {
  stopWalking();
  const s = box.session!;
  const phase = (Number(s.localId.slice(1)) || 1) * 1.7;
  let seq = 0;
  intentTimer = setInterval(() => {
    const t = performance.now() / 1000;
    const x = 10 + WALK_R * Math.cos(WALK_W * t + phase), z = 10 + WALK_R * Math.sin(WALK_W * t + phase);
    s.sendIntent({ seq: ++seq, pos: { x, y: 0, z }, yaw: WALK_W * t + phase + Math.PI, pitch: 0, stance: 'stand', gait: 'walk', flashlight: true, camcorder: false, holdBreath: false });
    push(box.own, [abs(), x, z]);
    box.intents++;
  }, 1000 / TUNING.net.intentHz);
}
function stopWalking() { if (intentTimer) clearInterval(intentTimer); intentTimer = null; }

// view loop: setInterval (not rAF) so background pages keep sampling in the Playwright run
setInterval(() => {
  const s = box.session;
  if (!s) return;
  const smp = interp.sample(performance.now());
  box.modes[smp.mode]++;
  box.frames++;
  latestPlayers = smp.players;
  latestMonsters = smp.monsters;
  const now = abs();
  for (const [id, p] of smp.players) {
    if (id === s.localId) continue;
    (box.views[id] ??= []);
    push(box.views[id], [now, p.pos.x, p.pos.z]);
  }
  const sp = interpPing.sample(performance.now());
  box.modesPing[sp.mode]++;
  for (const [id, p] of sp.players) {
    if (id === s.localId) continue;
    (box.viewsPing[id] ??= []);
    push(box.viewsPing[id], [now, p.pos.x, p.pos.z]);
  }
}, 1000 / 60);

function draw() {
  const c = $<HTMLCanvasElement>('view');
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, c.width, c.height);
  const k = c.width / 20;
  g.strokeStyle = '#1b2026';
  for (let i = 0; i <= 20; i++) { g.beginPath(); g.moveTo(i * k, 0); g.lineTo(i * k, c.height); g.stroke(); g.beginPath(); g.moveTo(0, i * k); g.lineTo(c.width, i * k); g.stroke(); }
  const own = box.own[box.own.length - 1];
  if (own && intentTimer) { g.fillStyle = '#ffd27a'; g.beginPath(); g.arc(own[1] * k, own[2] * k, 7, 0, 7); g.fill(); }
  for (const [id, p] of latestPlayers) {
    if (id === box.session?.localId) continue;
    g.strokeStyle = '#7fb7ff'; g.lineWidth = 2; g.beginPath(); g.arc(p.pos.x * k, p.pos.z * k, 8, 0, 7); g.stroke();
    g.fillStyle = '#7fb7ff'; g.fillText(id, p.pos.x * k + 10, p.pos.z * k - 8);
  }
  for (const m of latestMonsters.values()) { g.fillStyle = '#ff5a5a'; g.fillRect(m.pos.x * k - 6, m.pos.z * k - 6, 12, 12); }
}

function render() {
  const s = box.session;
  $('net').textContent = NET_KIND;
  if (!s) return;
  const l = s.lobby();
  $('code').textContent = l.code || (s.role === 'solo' ? 'solo' : '-');
  $('link').textContent = s.joinLink() ?? '';
  $('lobby').innerHTML = l.players.map((p) => `<tr><td>${p.id}${p.id === s.localId ? ' (you)' : ''}</td><td>${escapeHtml(p.name)}</td><td>${p.role}</td><td class="${p.ready ? 'ok' : ''}">${p.ready ? 'ready' : '-'}</td><td class="${p.connected ? '' : 'bad'}">${p.connected ? '' : 'gone'}</td></tr>`).join('')
    + `<tr><td>mode</td><td colspan="4">${l.mode} / ${l.floor} / ${l.monster} / monster: ${l.monsterPlayer}</td></tr>`;
  $('status').innerHTML = box.closed ? `<span class="bad">closed: ${box.closed.reason}</span>` : `<span class="ok">${s.role} ${s.localId}</span>${s.inRound() ? ' - in round' : ' - lobby'}`;
}
function escapeHtml(s: string) { return s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`); }

function renderStats() {
  const s = box.session;
  if (!s) return;
  const n = s.netStats();
  const rows: Array<[string, string]> = [
    ['version', box.version], ['role / id', `${n.role} ${s.localId}`], ['room', `${n.roomId ?? '-'}`],
    ['rtt (ping/pong median)', n.rttMs === null ? '-' : `${n.rttMs.toFixed(1)} ms (${n.clockSamples} samples)`],
    ['server time', `${s.serverTime().toFixed(3)} s`],
    ['snapshots in', `${n.snapshotsReceived} (serial ${n.snapshotSerialFirst}..${n.snapshotSerialLast}, loss ${n.snapshotLoss === null ? '-' : (100 * n.snapshotLoss).toFixed(1) + ' %'}, stale ${n.staleSnapshots})`],
    ['events in', String(n.eventsReceived)], ['unordered channel', String(n.unordered)], ['join', n.joinMs === null ? '-' : `${n.joinMs.toFixed(0)} ms`],
    ['interp modes', Object.entries(box.modes).map(([k, v]) => `${k} ${v}`).join(', ')],
    ['link', n.link ? JSON.stringify(n.link) : '-'],
  ];
  if (n.host) rows.push(['host', `ticker ${n.host.ticker}, steps ${n.host.steps}, dropped ${n.host.droppedSteps}, max catch-up ${n.host.maxCatchUp}, snaps sent ${n.host.snapshotsSent}, snap ${n.host.snapBytesLast} B (max ${n.host.snapBytesMax}), players ${n.host.players}`]);
  $('stats').innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${escapeHtml(v)}</td></tr>`).join('');
}
setInterval(() => { renderStats(); render(); }, 500);
(function loop() { draw(); requestAnimationFrame(loop); })();

$('bSolo').onclick = () => box.solo();
$('bHost').onclick = () => void box.host();
$('bJoin').onclick = () => void box.join($<HTMLInputElement>('iCode').value);
$('bReady').onclick = () => box.ready(true);
$('bStart').onclick = () => box.start();
$('bLobby').onclick = () => box.lobbyReturn();
$('bClose').onclick = () => box.close();
$('net').textContent = NET_KIND;
const fromHash = roomFromHash();
if (fromHash) { $<HTMLInputElement>('iCode').value = fromHash; if (q.get('autojoin') !== '0') void box.join(fromHash); }
if (q.get('code')) $<HTMLInputElement>('iCode').value = normalizeRoomCode(q.get('code')!) ?? q.get('code')!;
