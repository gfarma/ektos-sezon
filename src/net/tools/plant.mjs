// Planted violations for the net unit tests: each mutation must make its test file FAIL (else the test cannot fail
// and is not a check). Run from the repo root:
//   node src/net/tools/plant.mjs            run every plant
//   node src/net/tools/plant.mjs --restore  only put back sources left mutated by an interrupted run
//   PLANT_ONLY=<text> node src/net/tools/plant.mjs   only the plants whose description contains <text>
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
  ['src/net/session.ts', "if (this.role === 'client' && now - this.lastHeard > this.silenceLimit()) {", 'if (false) {', 'src/net/session.test.ts', 'client heartbeat timeout disabled'],
  ['src/net/session.ts', "if (this.role === 'client' && now - this.lastHeard > this.silenceLimit()) {", "if (this.role === 'client' && now - this.lastHeard > this.silenceLimit() + 2250) {", 'src/net/session.test.ts', 'client heartbeat 2 s too slow'],
  ['src/net/session.ts', 'if (m.k !== this.epoch || m.snap.tick <= this.lastTick)', 'if (m.snap.tick <= this.lastTick)', 'src/net/session.test.ts', 'epoch gate removed'],
  ['src/net/session.ts', "let data = encodeHost({ t: 'ev', k: this.epoch, events });", "let data = encodeHost({ t: 'ev', k: this.epoch, events: [...events].reverse() });", 'src/net/session.test.ts', 'event batch order reversed'],
  ['src/net/session.ts', 'if (this.slots.length >= NET.maxPlayers) return null;', 'if (this.slots.length >= NET.maxPlayers + 1) return null;', 'src/net/session.test.ts', '5th player admitted'],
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
  ["src/net/codec.ts", "  if (hasV || d !== undefined) a.push(hasV ? m.variant : null);\n", "", "src/net/codec.test.ts", "monster variant not encoded"],
  ["src/net/codec.ts", "  if (d !== undefined) a.push(d === null ? 0 : d.of === undefined ? [d.outfit, d.name] : [d.outfit, d.name, encId(d.of)]);", "  if (d) a.push(d.of === undefined ? [d.outfit, d.name] : [d.outfit, d.name, encId(d.of)]);", "src/net/codec.test.ts", "disguise null not encoded"],
  ["src/net/codec.ts", "const rqp = (v: number) => Math.round(fin(v) * RQ.pos);", "const rqp = (v: number) => Math.round(fin(v) * RQ.pos / 10) * 10;", "src/net/codec.test.ts", "reel positions at 1 cm (not exact for replay frames)"],
  ["src/net/codec.ts", "    if (Array.isArray(result.reel)) {", "    if (Array.isArray(result.reel) && false) {", "src/net/codec.test.ts", "packed reel never unpacked"],
  ["src/net/codec.ts", "      if (!reel) console.warn('[net] RoundResult.reel is malformed; roundEnd delivered without it');", "      if (!reel) fail();", "src/net/codec.test.ts", "a malformed reel throws away the whole event batch"],
  ["src/net/codec.ts", "    return { ...ev, result: { ...ev.result, reel: packReel(ev.result.reel) } };", "    return { ...ev, result: { ...ev.result, reel: packReel(ev.result.reel) } }; // eslint-disable-line\n  } finally { /* planted */ }\n  try {", "src/net/codec.test.ts", "an unpackable reel aborts the roundEnd at the host"],
  ["src/net/session.ts", "if (this.hold || this.simEnded || this.pausedFlag) { this.pump(); return; }", "if (this.hold || this.simEnded) { this.pump(); return; }", "src/net/session.wave2.test.ts", "pause does not stop the Sim"],
  ["src/net/session.ts", "if (this.hold || this.simEnded || this.pausedFlag) { this.pump(); return; }", "if (this.hold || this.simEnded) { this.pump(); return; } if (this.pausedFlag) { this.acc += elapsed; this.pump(); return; }", "src/net/session.wave2.test.ts", "paused time piles up and is caught up on resume"],
  ["src/net/session.ts", "    if (this.pausedFlag) return this.steps * DT + Math.min(this.acc, DT * NET.maxCatchUpSteps);\n", "", "src/net/session.wave2.test.ts", "host clock keeps running while paused"],
  ["src/net/session.ts", "    if (this.slots.some((s) => !s.local && s.connected)) return false; // a remote player is here (in the round or waiting)\n", "", "src/net/session.wave2.test.ts", "pause allowed with other players in the round"],
  ["src/net/session.ts", "if (this.slots.some((s) => !s.local && s.connected)) return false;", "if (this.slots.some((s) => !s.local && s.connected && s.inRound)) return false;", "src/net/session.wave2.test.ts", "pause allowed while a player waits in the lobby"],
  ["src/net/session.ts", "      inRound: this.sim !== null,\n", "      inRound: false,\n", "src/net/session.wave2.test.ts", "LobbyState.inRound never set"],
  ["src/net/session.ts", "seed = Math.trunc(opts.seed) >>> 0;", "void opts.seed;", "src/net/session.wave2.test.ts", "hostStart seed ignored"],
  ["src/net/session.ts", "if (!this.depsReady) { this.startQueued = { ...opts }; return; }", "if (!this.depsReady) { this.startQueued = {}; return; }", "src/net/session.wave2.test.ts", "a queued hostStart loses its options"],
  ["src/net/session.ts", "        if (m.snap.phase === 'ended' && this.roundActive) this.roundOver = true;\n", "", "src/net/session.wave2.test.ts", "an 'ended' snapshot does not mark the result as due"],
  ["src/net/session.ts", "    return this.roundOver || (this.link.pendingRel?.() ?? 0) > 0;", "    return this.roundOver;", "src/net/session.wave2.test.ts", "a half-received chunked roundEnd is not reel_lost"],
  ["src/net/session.ts", "      else core.onNotice('broker_lost', 'lost the broker; reconnecting (players in the room stay connected)');", "      else core.onError('broker_unreachable', 'lost the broker');", "src/net/session.wave2.test.ts", "broker loss on a running host reported as an 'error'"],
  ["src/net/session.ts", "      for (const s of this.recipients(to)) {\n", "      for (const s of this.recipients(to)) {\n        if (ev.e === 'ping' && ev.from === s.id) continue;\n", "src/net/session.wave2.test.ts", "a player's own (mimicked) ping filtered out by the net layer"],
  ["src/net/interp.ts", "if (recvMs - this.lateSince >= confirmMs) {", "if (false) {", "src/net/interp.test.ts", "arrival clock never rebuilt (a pause or host stall holds every remote entity ~2 s)"],
  ["src/net/interp.ts", "NET.interpClockLateS * 1000, NET.interpClockConfirmS * 1000", "500, NET.interpClockConfirmS * 1000", "src/net/interp.test.ts", "arrival clock late threshold back at 0.5 s (a 0.3 s sim gap holds ~2 s)"],
  ["src/net/interp.ts", "if (recvMs - this.lateSince >= confirmMs) {", "if (true) {", "src/net/interp.test.ts", "arrival clock rebuilt on the first late snapshot (a receiving-tab stall drops the view behind)"],
  ["src/net/interp.ts", "      } else if (this.late.length > 0) this.late = [];", "      }", "src/net/interp.test.ts", "an on-time arrival does not end a run of late ones (jitter spikes rebuild the clock)"],
  ["src/net/session.ts", "const code = fixed ?? makeRoomCode();", "const code = makeRoomCode();", "src/net/session.wave2.test.ts", "roomCode option ignored"],
  ["src/net/session.ts", "if (e instanceof RoomTakenError && !fixed) continue;", "if (e instanceof RoomTakenError) continue;", "src/net/session.wave2.test.ts", "a taken fixed roomCode ends as broker_unreachable, not RoomTakenError"],
  ["src/net/session.ts", "    if (!id) throw new RangeError(", "    if (!id && false) throw new RangeError(", "src/net/session.wave2.test.ts", "a roomCode that is not a code is not refused"],
  ["src/net/session.ts", "      if (data.length > maxRelChars()) data = this.withoutReels(events, data.length);\n", "", "src/net/session.wave2.test.ts", "an 'ev' message over the rel limit is sent as is (its roundEnd never arrives over PeerJS)"],
  ["src/net/peer.ts", "if (parts.length > NET.relMaxChunks) {", "if (false) {", "src/net/peer.test.ts", "PeerLink sends a message its receiver will drop"],
  ["src/net/protocol.ts", "reel: { rev: REEL_REV, opt: REEL_OPT }, ", "", "src/net/codec.test.ts", "reel layout outside the version hash"],
  ["src/net/codec.ts", "  let mask = 0;\n  REEL_OPT.forEach((k, b) => {", "  let mask = 0;\n  [...REEL_OPT].reverse().forEach((k, b) => {", "src/net/codec.test.ts", "codec packs reel fields in another bit order than WIRE_SHAPE hashes"],
  ["src/net/session.ts", "const shut = () => { transport?.farewell?.(); for", "const shut = () => { for", "src/net/session.wave2.test.ts", "host leaves without the broker farewell (a lost connection close costs the players the 7.9 s heartbeat)"],
  ["src/net/peer.ts", "peer.socket.send({ ...FAREWELL_MSG, dst: l.remote });", "peer.socket.send({ type: 'LEAVE', dst: l.remote });", "src/net/peer.test.ts", "farewell sent as a PeerJS LEAVE (the PeerServer drops the host instead of telling the player)"],
  ["src/net/peer.ts", "o.type === FAREWELL_MSG.type && o.src === hostPeerId && o.payload?.ektosFarewell === 1", "o.type === FAREWELL_MSG.type && o.payload?.ektosFarewell === 1", "src/net/peer.test.ts", "a farewell from any host closes the link (src not checked)"],
  ["src/net/peer.ts", "if (!peer || peer.destroyed || peer.disconnected) return 0;", "if (!peer || peer.destroyed) return 0;", "src/net/peer.test.ts", "farewell counted as sent while the broker is gone"],
  ["src/net/ticker.ts", "      const backup = setInterval(fn, periodMs);\n", "      const backup = 0;\n", "src/net/ticker.test.ts", "worker ticker without the main-thread backup beat (a starved worker stops the host loop)"],
  ["src/net/session.ts","    this.pump();\n  }\n\n  /** Every event the Sim holds","  }\n\n  /** Every event the Sim holds","src/net/session.wave3.test.ts","w3: events a player input raises wait for a tick (not sent at once)"],
  ["src/net/session.ts","      const late = sim.drainEvents();","      const late: ReturnType<SimLike['drainEvents']> = [];","src/net/session.wave3.test.ts","w3: a tick never drains events raised between steps"],
  ["src/net/session.ts","if (this.hold || this.simEnded || this.pausedFlag) { this.pump(); return; }","if (this.hold || this.simEnded || this.pausedFlag) return;","src/net/session.wave3.test.ts","w3: ended/paused ticks return early (stranded events)"],
  ["src/net/session.ts","      if (!this.simEnded) this.input(() => sim.playerLeft(slot.id));","      if (!this.simEnded) sim.playerLeft(slot.id);","src/net/session.wave3.test.ts","w3: a player leaving is not drained at once"],
  ["src/net/session.ts","      if (ev.e === 'roundEnd') ev = { ...ev, result: { ...ev.result, reelStartAt: this.reelStartAt() } };\n","","src/net/session.wave3.test.ts","w3: no reelStartAt"],
  ["src/net/session.ts","    if (this.simEnded && this.endClock) return this.endClock.s + Math.max(0, now - this.endClock.at) / 1000;","    if (this.simEnded && this.endClock) return this.endClock.s;","src/net/session.wave3.test.ts","w3: host clock frozen after the end (wave 2)"],
  ["src/net/session.ts","(this.solo ? 0 : NET.reelStartMarginS)","NET.reelStartMarginS","src/net/session.wave3.test.ts","w3: solo reel start waits for a network margin"],
  ["src/net/session.ts","connected: s.connected, inRound: this.sim !== null && s.inRound })","connected: s.connected, inRound: s.connected })","src/net/session.wave3.test.ts","w3: players[i].inRound = connected"],
  ["src/net/session.ts","if (this.setupState.mode === 'hunt' && connected < HUNT_JSON.minPlayers) {","if (false) {","src/net/session.wave3.test.ts","w3: hunt minimum not enforced"],
  ["src/net/session.ts","    if (gap >= STALL_MS) this.creditStall(gap, now);\n","","src/net/session.wave3.test.ts","w3: host counts its own stall as the players' silence"],
  ["src/net/session.ts","      this.lastHeard = Math.min(now, this.lastHeard + gap);\n","","src/net/session.wave3.test.ts","w3: client counts its own stall as the host's silence"],
  ["src/net/session.ts","      const limit = this.sim && s.inRound && (s.loading || this.simEnded) ? LOAD_SILENCE_MS : SILENCE_MS;","      const limit = SILENCE_MS;","src/net/session.wave3.test.ts","w3: host drops a loading player at pingTimeoutS"],
  ["src/net/session.ts","        slot.loading = false; // its game runs the round: loaded\n","","src/net/session.wave3.test.ts","w3: a player is never done loading (silence tolerated for good)"],
  ["src/net/session.ts","    if (this.roundActive && this.hostLoading) ms = LOAD_SILENCE_MS;\n","","src/net/session.wave3.test.ts","w3: client drops a loading host at pingTimeoutS"],
  ["src/net/session.ts","        if (m.k >= this.epoch) this.hostLoading = m.l; // an older epoch's pong says nothing about this round\n","","src/net/session.wave3.test.ts","w3: client never learns the host has loaded"],
  ["src/net/clock.ts","    const kept = this.offsets.filter((_, i) => this.sampleRtts[i] <= limit);","    const kept = this.offsets; void limit;","src/net/session.wave3.test.ts","w3: clock keeps late pongs"],
  ["src/net/codec.ts","d.of === undefined ? [d.outfit, d.name] : [d.outfit, d.name, encId(d.of)]","[d.outfit, d.name]","src/net/codec.test.ts","w3: MonsterSnap.disguise.of dropped on the wire"],
  ["src/net/codec.ts","m.k, m.l ? 1 : 0]","m.k, 0]","src/net/codec.test.ts","w3: pong loading flag always 0"],
  ["src/net/codec.ts"," if (q.inRound !== undefined && typeof q.inRound !== 'boolean') fail();","","src/net/codec.test.ts","w3: a non-boolean players[i].inRound accepted"],
  ["src/net/clock.ts","      if (est !== null && Math.abs(offset - est) > this.jumpMs) { this.offsets = []; this.sampleRtts = []; this.jumps++; }","      void est;","src/net/session.wave3.test.ts","w3: a host clock jump is outvoted by older samples"],
  ["src/net/session.ts","this.hold = this.holdMaxMs > 0 ? {","this.hold = false ? {","src/net/session.wave4.test.ts","w4: no wait: a round runs before its players have loaded it"],
  ["src/net/session.ts","if (waiting.length > 0 && now - h.since < h.capMs) {","if (waiting.length > 0) {","src/net/session.wave4.test.ts","w4: no cap: a player who never loads holds the round for good"],
  ["src/net/session.ts","    if (this.hold) return this.steps * DT; // the round waits for its players: the clock stands still\n","","src/net/session.wave4.test.ts","w4: the host clock runs while the round waits"],
  ["src/net/session.ts","        if (this.hold) { this.stats.heldInputs++; break; }\n","","src/net/session.wave4.test.ts","w4: actions change the world while somebody still loads"],
  ["src/net/session.ts","          if (sim.markLoaded) this.input(() => sim.markLoaded?.(slot.id));\n","","src/net/session.wave4.test.ts","w4: the Sim is never told who has loaded (no protection after the cap)"],
  ["src/net/session.ts","return this.slots.filter((s) => s.inRound && s.connected && s.loading).map((s) => s.id);","return this.slots.filter((s) => s.inRound && s.loading).map((s) => s.id);","src/net/session.wave4.test.ts","w4: a player who left while loading is still waited for"],
  ["src/net/session.ts","      if (sig !== h.sig) { h.sig = sig; this.sendHold(now); }\n","","src/net/session.wave4.test.ts","w4: players are not told who the round still waits for"],
  ["src/net/session.ts","    if (this.hold && this.myRound) return this.hold.clockS; // the round waits: its clock stands still\n","","src/net/session.wave4.test.ts","w4: a client clock runs on while the round waits"],
  ["src/net/session.ts","return `p${++this.lastIdNum}`;","return `p${this.slots.length + 1}`;","src/net/session.wave4.test.ts","w4: ids handed out again (lowest free number)"],
  ["src/net/session.ts","      this.setupState.monsterPlayer = 'random';\n","","src/net/session.wave4.test.ts","w4: the Hunt pick stays on a player who left (judge lobby2c)"],
  ["src/net/session.ts","if (v === 'random' || this.pickable(v)) st.monsterPlayer = v;","if (v === 'random' || PLAYER_ID.test(v)) st.monsterPlayer = v;","src/net/session.wave4.test.ts","w4: hostSetup takes a pick of a player who has left"],
  ["src/net/session.ts","      if (notice) {","      if (notice && false) {","src/net/session.wave4.test.ts","w4: a player dropped for silence is not told (it reads host_left, judge lobby2)"],
  ["src/net/session.ts","    if (this.myRound && (!this.selfLoaded || this.resultSeen)) ms = Math.max(ms, CLIENT_LONG_SILENCE_MS);\n","","src/net/session.wave4.test.ts","w4: a page loading its round (or in its debrief) calls a busy host gone at pingTimeoutS"],
  ["src/net/session.ts","(s.loading || this.simEnded) ? LOAD_SILENCE_MS","s.loading ? LOAD_SILENCE_MS","src/net/session.wave4.test.ts","w4: the host drops a player building its debrief at pingTimeoutS"],
  ["src/net/session.ts","    this.gone = g;\n","","src/net/session.wave4.test.ts","w4: NetStats.gone never set"],
  ["src/net/codec.ts","return PLAYER_ID.test(id) ? id : fail();","return id;","src/net/codec.test.ts","w4: a 'hold' for a non-player id accepted"],
  ["src/net/session.ts","      if (sim.startClock) this.input(() => sim.startClock?.());\n","","src/net/session.wave4.test.ts","w4: the Sim is not told to start its clock at the cap (two waits in a row)"],
  ["src/net/session.ts","(!this.selfLoaded || this.resultSeen)","(!this.selfLoaded || this.roundOver)","src/net/session.wave4.test.ts","w4: a page whose roundEnd is still on its way waits 37.75 s for a vanished host (reel_lost found late)"],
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
const ONLY = process.env.PLANT_ONLY ?? ''; // run only the plants whose description contains this
for (const [file, from, to, test, what] of M) {
  if (ONLY && !what.includes(ONLY)) continue;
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
const ran = ONLY ? M.filter((m) => m[4].includes(ONLY)).length : M.length;
console.log(ran === 0 ? 'PLANT=FAIL (NOT EXERCISED: no plant matched)' : bad ? `PLANT=FAIL (${bad})` : `PLANT=OK (${ran} planted, all caught)`);
process.exit(bad || ran === 0 ? 1 : 0);
