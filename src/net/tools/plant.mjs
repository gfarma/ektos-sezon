// Planted violations for the net unit tests: each mutation must make its test file FAIL (else the test cannot fail
// and is not a check). Run from the repo root:
//   node src/net/tools/plant.mjs            run every plant
//   node src/net/tools/plant.mjs --restore  only put back sources left mutated by an interrupted run
// Crash safety: before a file is mutated its original is saved to <os tmp>/ektos-net-plant/ with a manifest. The
// original is put back after each plant, on SIGINT/SIGTERM/SIGHUP/exit, and, if the process was killed hard (no
// handler runs), at the start of the next run (or --restore). Do not run it while someone else edits src/net.
/* global process, console */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const M = [
  ['src/net/codec.ts', 'const qp = (v: number) => Math.round(v * Q.pos);', 'const qp = (v: number) => Math.round(v * Q.pos / 10) * 10;', 'src/net/codec.test.ts', 'position quantised to 10 cm'],
  ['src/net/codec.ts', '(p.flashFlicker ? 2 : 0) | (p.camcorder ? 4 : 0)', '(p.flashFlicker ? 4 : 0) | (p.camcorder ? 2 : 0)', 'src/net/codec.test.ts', 'player flag bits swapped'],
  ['src/net/protocol.ts', 'export const PROTOCOL_VERSION: string = `${packageVersion}+${protocolFingerprint(WIRE_SHAPE)}`;', 'export const PROTOCOL_VERSION: string = packageVersion;', 'src/net/codec.test.ts', 'version without the wire-shape hash'],
  ['src/net/protocol.ts', 'const s = JSON.stringify(shape);', 'const s = JSON.stringify((shape as { wireRev?: unknown }).wireRev);', 'src/net/codec.test.ts', 'fingerprint ignores the enum tables'],
  ['src/net/interp.ts', 'export function lerpAngle(a: number, b: number, f: number): number { return wrapAngle(a + angleDelta(a, b) * f); }', 'export function lerpAngle(a: number, b: number, f: number): number { return a + (b - a) * f; }', 'src/net/interp.test.ts', 'naive yaw lerp'],
  ['src/net/interp.ts', 'o = { ...pb, pos: lerpV(pa.pos, pb.pos, f) };', 'o = { ...pa, pos: lerpV(pa.pos, pb.pos, f) };', 'src/net/interp.test.ts', 'discrete fields from the older snapshot'],
  ['src/net/interp.ts', 'else { o = { ...pb, pos: prev?.pos ?? { x: 0, y: 0, z: 0 } };', 'else { o = { ...pa, pos: prev?.pos ?? { x: 0, y: 0, z: 0 } };', 'src/net/interp.test.ts', 'pooled path: discrete fields from the older snapshot'],
  ['src/net/interp.ts', 'const ext = Math.min(ahead, this.extrapolateMs / 1000);', 'const ext = ahead;', 'src/net/interp.test.ts', 'unbounded extrapolation'],
  ['src/net/interp.ts', 'const pooled = out !== undefined;', 'const pooled = false;', 'src/net/interp.test.ts', 'caller-owned output allocates per frame anyway'],
  ['src/net/session.ts', "s.inRound && s.connected && s.role === 'monster'", 's.inRound && s.connected', 'src/net/session.test.ts', "'hunter' events sent to everyone"],
  ['src/net/session.ts', "if (this.role === 'client' && now - this.lastHeard > TIMEOUT_MS - CHECK_MS) {", 'if (false) {', 'src/net/session.test.ts', 'client heartbeat timeout disabled'],
  ['src/net/session.ts', "if (this.role === 'client' && now - this.lastHeard > TIMEOUT_MS - CHECK_MS) {", "if (this.role === 'client' && now - this.lastHeard > TIMEOUT_MS + 2000) {", 'src/net/session.test.ts', 'client heartbeat 2 s too slow'],
  ['src/net/session.ts', 'if (m.k !== this.epoch || m.snap.tick <= this.lastTick)', 'if (m.snap.tick <= this.lastTick)', 'src/net/session.test.ts', 'epoch gate removed'],
  ['src/net/session.ts', "s.link.send('rel', encodeHost({ t: 'ev', k: this.epoch, events }));", "s.link.send('rel', encodeHost({ t: 'ev', k: this.epoch, events: [...events].reverse() }));", 'src/net/session.test.ts', 'event batch order reversed'],
  ['src/net/session.ts', 'for (let i = 1; i <= NET.maxPlayers; i++) {', 'for (let i = 1; i <= NET.maxPlayers + 1; i++) {', 'src/net/session.test.ts', '5th player admitted'],
  ['src/net/session.ts', "if (msg.version !== PROTOCOL_VERSION) { this.reject(link, 'version_mismatch'); return; }", '', 'src/net/session.test.ts', 'version check removed'],
  ['src/net/session.ts', 'if (this.snapRate.step()) snapDue = true;', 'snapDue = true;', 'src/net/session.test.ts', 'snapshot every step (30 Hz)'],
  ['src/net/ticker.ts', 'constructor(ratio: number) { this.ratio = Math.min(1, Math.max(0, ratio)); }', 'constructor(ratio: number) { this.ratio = 1 / Math.max(1, Math.round(1 / ratio)); }', 'src/net/session.test.ts', 'snapshot rate rounded to a whole step count (20 Hz → 15 Hz)'],
  ['src/net/session.ts', "try { fn(p); } catch (e) { this.st.handlerErrors++; console.error(`[net] session '${String(type)}' handler threw`, e); }", 'fn(p);', 'src/net/session.test.ts', 'a throwing game handler is not isolated'],
  ['src/net/session.ts', 'if (this.sim) this.resetToLobby(true); else this.broadcastLobby();\n    this.onError', 'this.onError', 'src/net/session.test.ts', 'a Sim exception does not abort the round'],
  ['src/net/session.ts', "this.simFailed('the Sim failed to start', e);", 'throw e;', 'src/net/session.test.ts', 'a throwing Sim factory escapes hostStart'],
  ['src/net/session.ts', 'core.onLobby = (l) => { this.lobbyState = l; };', '', 'src/net/session.test.ts', "host's lobby() stale until the loopback copy"],
  ['src/net/session.ts', '  if (!signal) return p;\n', '  return p;\n', 'src/net/session.test.ts', 'joinSession ignores its AbortSignal'],
  ['src/net/session.ts', "const to = setTimeout(() => this.failJoin(new NetError('timeout',", "const to = setTimeout(() => this.failJoin(new NetError('room_not_found',", 'src/net/session.test.ts', 'hello timeout reported as room_not_found'],
  ['src/net/session.ts', "this.core.transport?.kind === 'local' ? localLinkQuery() : ''", "''", 'src/net/transport.test.ts', 'join link drops net=local'],
  ['src/net/transport.ts', '    for (const cancel of [...this.connecting]) cancel();\n    for (const l of [...this.links]) l.close();', '    for (const l of [...this.links]) l.close();', 'src/net/transport.test.ts', 'LocalTransport.close leaves a pending connect running'],
  ['src/net/transport.ts', '    this.rel.push({ at: Math.max(now + Math.max(0, delayMs), prev), fn });\n    this.schedule();', '    const at = Math.max(now + Math.max(0, delayMs), prev, this.lastAt ?? 0); this.lastAt = at;\n    setTimeout(() => Delayer.call(fn), Math.max(0, at - now));', 'src/net/delayer.test.ts', "one timer per 'rel' message (the reordering bug)"],
  ['src/net/transport.ts', '    try { fn(); } catch (e) { console.error', '    { fn(); } if (0) { const e = 0; console.error', 'src/net/delayer.test.ts', 'a throwing receiver stalls the rel queue'],
  ['src/net/peer.ts', 'if (j < data.length && c >= 0xd800 && c <= 0xdbff) j--;', '', 'src/net/peer.test.ts', 'chunk split inside a surrogate pair'],
  ['src/net/peer.ts', 'if (c.got === n) {', 'if (c.parts.every((p) => p !== undefined)) {', 'src/net/peer.test.ts', 'chunk completion tested with every() on a sparse array'],
  ['src/net/peer.ts', ' || n > this.maxChunks', '', 'src/net/peer.test.ts', 'host accepts multi-part client messages'],
  ['src/net/peer.ts', 'while (this.chunks.size >= NET.relMaxPendingChunked)', 'while (false && this.chunks.size >= NET.relMaxPendingChunked)', 'src/net/peer.test.ts', 'partial chunked messages pile up without bound'],
  ['src/net/peer.ts', '    gone?.();\n', '', 'src/net/peer.test.ts', 'a closed PeerLink is never forgotten by its transport'],
  ['src/net/roomcode.json', '"generate": "ABGDEZHKLMNXPSTFW"', '"generate": "ABGDEZHKLMNXPSTFWR"', 'src/net/roomcode.test.ts', 'R (Rho looks like P) allowed in codes'],
  ['src/net/roomcode.ts', ".normalize('NFD').replace(/[\\u0300-\\u036F]/g, '')", '', 'src/net/roomcode.test.ts', 'accents not stripped'],
];

const BAK = join(tmpdir(), 'ektos-net-plant');
const MANIFEST = join(BAK, 'manifest.json');

/** Put back every source a previous (killed) run left mutated. */
function restoreLeftovers(why) {
  if (!existsSync(MANIFEST)) return 0;
  const list = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  for (const { file, backup } of list) { copyFileSync(backup, file); console.log(`RESTORED ${file} (${why})`); }
  rmSync(BAK, { recursive: true, force: true });
  return list.length;
}
function saveOriginal(file) {
  mkdirSync(BAK, { recursive: true });
  const backup = join(BAK, file.replace(/[\\/:]/g, '_'));
  copyFileSync(file, backup);
  writeFileSync(MANIFEST, JSON.stringify([{ file: resolve(file), backup }]));
}
function finishOne(file, orig) {
  writeFileSync(file, orig);
  rmSync(BAK, { recursive: true, force: true });
}

restoreLeftovers('left by an interrupted earlier run');
if (process.argv.includes('--restore')) process.exit(0);
const onSignal = (sig) => { restoreLeftovers(sig); process.exit(130); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => onSignal(sig));
process.on('exit', () => restoreLeftovers('exit'));

let bad = 0;
for (const [file, from, to, test, what] of M) {
  const orig = readFileSync(file, 'utf8');
  if (!orig.includes(from)) { console.log(`PLANT MISSING  ${what} (pattern not found in ${file})`); bad++; continue; }
  if (to && orig.replace(from, to) === orig) { console.log(`PLANT NO-OP  ${what}`); bad++; continue; }
  saveOriginal(file);
  try {
    writeFileSync(file, orig.replace(from, to));
    const r = spawnSync('npx', ['vitest', 'run', test, '--reporter=dot'], { encoding: 'utf8', shell: true });
    const failed = r.status !== 0;
    const m = /Tests\s+(.*)/.exec(r.stdout + r.stderr);
    console.log(`${failed ? 'CAUGHT ' : 'MISSED '}  ${what}  [${test}: ${m ? m[1].trim() : 'exit ' + r.status}]`);
    if (!failed) bad++;
  } finally {
    finishOne(file, orig);
  }
}
// sources are byte-identical to before the run
console.log(bad ? `PLANT=FAIL (${bad})` : `PLANT=OK (${M.length} planted, all caught)`);
process.exit(bad ? 1 : 0);
