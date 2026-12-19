// UI sandbox: every screen with mock models. /sandbox/ui.html?screen=<id>[&bg=dark|lit|nv][&fresh=1]
// Greek mock text comes from the JSON block in sandbox/ui.html. window.__ui / window.__sandbox for Playwright.
import { UI } from '../ui/ui';
import { hasString, t } from '../core/strings';
import type { AbilityModel, DebriefModel, HudModel, HunterHudModel, LobbyModel, ObjectiveLine, ScoreboardModel, SettingsTab } from '../ui/models';
import {
  defaultProgress, loadProfile, loadProgress, loadSettings, resetAll, saveProfile, saveProgress, setStorage,
  type Progress,
} from '../persist/store';
import type { LobbyState, MonsterKind, PlayerRoundStats } from '../sim/types';
import { NOTES, monsterAbilities } from '../ui/catalog';
import * as store from '../persist/store';
import { loadLicences, type LicenceRow } from '../ui/licenses';

interface Mock {
  names: string[]; longNames: string[]; code: string; objective: ObjectiveLine[]; objectiveDone: ObjectiveLine[]; items: string[];
  prompt: string; abilities: string[]; toasts: Array<[string, 'info' | 'ping' | 'good' | 'warn' | 'bad']>; joinBad: string;
  /** fake licence rows (example.org, "Fixture Author"): exercises the CC-BY list on screen, not real assets */
  ccbyFixture: LicenceRow[];
}
const MOCK = JSON.parse(document.getElementById('mock')!.textContent!) as Mock;
const q = new URLSearchParams(location.search);
// &names=long: 20-character names (net.json profile.maxNameChars) to test layouts at the limit
if (q.get('names') === 'long') MOCK.names = MOCK.longNames;
const screenId = q.get('screen') ?? 'menu';
const bg = q.get('bg') ?? (screenId.startsWith('hud-cam') ? 'nv' : 'dark');
document.getElementById('scene')!.className = bg;

const log: string[] = [];
const note = (s: string) => { log.push(s); };

// ── storage: a seeded profile/progress unless ?fresh=1 (?mem=1 keeps everything in memory) ──
if (q.has('mem')) setStorage(null);
if (q.has('fresh')) resetAll();
else if (!q.has('keep')) {
  saveProfile({ name: MOCK.names[0], outfit: 'bomber', gear: ['big_battery'] });
  const p: Progress = { ...defaultProgress(), points: 2450, rounds: 9,
    unlocked: { floors: ['rooms'], monsters: ['mannequins'], outfits: ['tracksuit', 'fisherman'], gear: ['big_battery', 'quiet_shoes'] },
    notes: NOTES.slice(0, Number(q.get('notes') ?? 12)).map((n) => n.id) };
  // &points=N: a profile with N points and nothing bought (cheaper unlocks, DECISIONS 19: what a new player sees)
  if (q.get('points') !== null) { p.points = Number(q.get('points')); p.unlocked = { floors: [], monsters: [], outfits: [], gear: [] }; }
  saveProgress(p);
}
// &solo=1: the UI's solo context (as after a solo lobby)
if (q.get('solo') !== null) (globalThis as { __soloCtx?: boolean }).__soloCtx = q.get('solo') === '1';

const ui = new UI(document.body);
if ((globalThis as { __soloCtx?: boolean }).__soloCtx !== undefined) ui.solo = (globalThis as { __soloCtx?: boolean }).__soloCtx!;
ui.onSound = (id) => note(`sound:${id}`);

function players(n: number): LobbyState['players'] {
  const outfits = ['bomber', 'raincoat', 'tracksuit', 'fisherman'];
  return Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`, name: MOCK.names[i], outfit: outfits[i], gear: [], role: 'survivor' as const,
    ready: i === 1 || i === 3, connected: i !== 2,
  }));
}

function lobbyModel(role: LobbyModel['role'], n: number, mode: 'coop' | 'hunt' = 'coop'): LobbyModel {
  const lobby: LobbyState = { code: MOCK.code, players: players(n), mode, floor: 'lobby', monster: 'clerk', monsterPlayer: 'random', hostId: 'p1' };
  // &inround=1: a round is running; the local client joined late (not ready), everyone else is in it
  if (q.has('inround')) {
    lobby.inRound = true;
    // like net's lobbyState(): every slot says whether it plays the running round (the late joiner p2 does not)
    for (const p of lobby.players) { p.connected = true; p.ready = role === 'client' ? p.id !== 'p2' : true; p.inRound = role === 'client' ? p.id !== 'p2' : true; }
  }
  if (q.get('floor')) lobby.floor = q.get('floor') as LobbyState['floor'];
  if (q.get('monster')) lobby.monster = q.get('monster') as MonsterKind;
  // like main.ts: clients get no join link (session.joinLink() is host-only); &avail=list passes explicit lists
  const m: LobbyModel = {
    lobby, localId: role === 'client' ? 'p2' : 'p1', role, joinLink: role === 'client' ? null : `${location.origin}/#join=KRV482`,
    progress: loadProgress(),
  };
  if (q.get('avail') === 'list') { m.availableFloors = ['lobby']; m.availableMonsters = ['clerk']; }
  return m;
}

/**
 * The objective as the game words it (the sim's objectives.el.json: found and inserted counted apart) when those
 * strings exist; &obj=mock keeps the short mock lines.
 */
function realObjective(): ObjectiveLine[] {
  if (q.get('obj') === 'mock' || !hasString('obj.exit.fuses') || !hasString('obj.shot.monster_in_room.clerk')) return MOCK.objective;
  return [
    { text: t('obj.exit.fuses', { found: 2, inserted: 1, required: 3 }), done: false },
    { text: t('obj.shot.monster_in_room.clerk', { room: 214 }), done: false, progress: 0.4 },
  ];
}

function hudModel(over: Partial<HudModel> = {}): HudModel {
  return {
    phase: 'play', life: 'alive', role: 'survivor', objective: realObjective(), timeLeft: 252.4, stamina: 0.62,
    flashBattery: 0.71, flashlightOn: true, carrying: MOCK.items, fps: null, ...over,
  };
}

/** Hunt HUD of the monster player for a kind: its abilities on 1..4 at mixed cooldowns, grab, survivors left. */
function hunterAbilities(kind: MonsterKind): AbilityModel[] {
  const cds = [0, 0.62, 0.15, 1];
  const secs = [0, 18.4, 1.3, 45];
  return monsterAbilities(kind).slice(0, 4).map((id, i) => ({ id, key: ui.key(`ability${i + 1}`), cooldown01: cds[i], seconds: secs[i] }));
}
function hunterHud(kind: MonsterKind, over: Partial<HunterHudModel> = {}): HudModel {
  const hunter: HunterHudModel = { monster: kind, grab: { key: ui.key('hit'), cooldown01: 0, inRange: false }, survivors: { left: 3, total: 4 }, ...over };
  return hudModel({ role: 'monster', carrying: [], objective: [], abilities: hunterAbilities(kind), hunter });
}

function scoreModel(): ScoreboardModel {
  const lifes = ['alive', 'downed', 'spectator', 'escaped'] as const;
  return {
    rows: players(4).map((p, i) => ({ id: p.id, name: p.name, outfit: p.outfit, life: lifes[i], role: 'survivor', downs: i, shots: 3 - i, revives: i % 2, connected: p.connected, isLocal: i === 0 })),
    objective: MOCK.objective, timeLeft: 187, floor: 'lobby', monster: 'clerk', mode: 'coop',
  };
}

/**
 * Debrief variants: &kind=solo (one survivor escaped without the shot), hunter (&won=0|1: the local player was the
 * monster), huntsurv (Hunt mode seen by a survivor), afford (&before/&earned: many prices crossed at once).
 */
function debriefVariant(base: DebriefModel, kind: string | null): DebriefModel {
  const won = q.get('won') !== '0';
  const p4 = players(4);
  const st = (o: Partial<PlayerRoundStats>): PlayerRoundStats => ({ shots: 0, downs: 0, revives: 0, timeAlive: 200, escaped: false, points: 0, itemsDelivered: 0, ...o });
  switch (kind) {
    case 'solo':
      return { ...base, outcome: 'escaped_no_shot', shotDone: false, players: [{ id: 'p1', name: MOCK.names[0], outfit: 'bomber', role: 'survivor', isLocal: true, stats: st({ shots: 2, escaped: true, timeAlive: 254, points: 380 }) }], clips: base.clips.filter((c) => c.player === 'p1') };
    case 'hunter':
    case 'huntsurv': {
      const hunterLocal = kind === 'hunter';
      const surv = p4.slice(0, 3).map((p, i) => ({ id: p.id, name: p.name, outfit: p.outfit, role: 'survivor' as const, isLocal: !hunterLocal && i === 0,
        stats: st(won ? { downs: [1, 2, 1][i], timeAlive: [140, 201, 188][i], points: [120, 90, 60][i] } : { downs: [0, 1, 1][i], escaped: i === 0, timeAlive: [301, 190, 260][i], points: [900, 140, 220][i] }) }));
      const monster = { id: 'p4', name: MOCK.names[3], outfit: p4[3].outfit, role: 'monster' as const, isLocal: hunterLocal, stats: st({ points: won ? 680 : 120, timeAlive: 0 }) };
      return { ...base, mode: 'hunt', monsterWon: won, outcome: won ? 'none_escaped' : 'one_escaped', shotDone: false, players: [...surv, monster], clips: base.clips.filter((c) => c.player !== 'p4') };
    }
    case 'afford':
      return { ...base, points: { before: Number(q.get('before') ?? 0), earned: Number(q.get('earned') ?? 900), after: Number(q.get('before') ?? 0) + Number(q.get('earned') ?? 900) }, newNotes: [] };
    default:
      return base;
  }
}

function debriefModel(): DebriefModel {
  const stat = (i: number): PlayerRoundStats => ({ shots: [4, 2, 1, 0][i], downs: [0, 1, 2, 1][i], revives: [2, 1, 0, 0][i], timeAlive: [318, 301, 190, 244][i], escaped: i < 2, points: [1250, 880, 310, 160][i], itemsDelivered: [2, 1, 0, 0][i] });
  return {
    outcome: 'some_escaped', mode: 'coop', monsterWon: false,
    // &shot=missed: the round's shot was not taken; &shot=none: the round asked for none (the finale: shotAsked false)
    shotDone: q.get('shot') !== 'missed', ...(q.get('shot') === 'none' ? { shotAsked: false } : {}),
    players: players(4).map((p, i) => ({ id: p.id, name: p.name, outfit: p.outfit, role: 'survivor', isLocal: i === 0, stats: stat(i) })),
    // points as the Sim sends them (ClipRef.points, not whole numbers); &nopoints=1: a host that sends none
    clips: [
      { player: 'p1', t0: 214, t1: 221, score: 88, points: 88.4, tags: ['monster_close', 'catch'] },
      { player: 'p2', t0: 131, t1: 137, score: 61, points: 61.2, tags: ['anomaly:anom:3'] },
      { player: 'p1', t0: 96, t1: 101, score: 44, points: 44, tags: ['objective'] },
      { player: 'p4', t0: 270, t1: 276, score: 31, points: 1, tags: ['monster'] },
    ].map((c) => (q.has('nopoints') ? { ...c, points: undefined } : c)),
    points: { before: 1800, earned: 1250, after: 3050 }, newNotes: [NOTES[12].id], progress: loadProgress(),
  };
}

const back = () => note('back');
const menuHandlers = {
  solo: () => note('solo'), host: () => note('host'), join: () => note('join'), unlocks: () => note('unlocks'),
  archive: () => note('archive'), settings: () => note('settings'), credits: () => note('credits'), profile: () => note('profile'),
};
const lobbyHandlers = {
  setReady: (r: boolean) => note(`ready:${r}`), setup: (p: object) => note(`setup:${JSON.stringify(p)}`),
  start: () => note('start'), leave: () => note('leave'), editProfile: () => note('editProfile'),
};

function show(id: string): void {
  const prof = loadProfile();
  const [base, arg] = id.split(/-(.*)/s) as [string, string | undefined];
  switch (base) {
    case 'menu':
      ui.mainMenu(menuHandlers, arg === 'first' ? null : { name: prof.name, outfit: prof.outfit, points: loadProgress().points });
      break;
    case 'profile':
      ui.profile({ profile: arg === 'first' ? { name: '', outfit: prof.outfit, gear: [] } : prof, progress: loadProgress(), first: arg === 'first' }, { save: (p) => note(`save:${JSON.stringify(p)}`), cancel: back });
      break;
    case 'join':
      ui.joinDialog(arg === 'bad' ? MOCK.joinBad : '', {
        submit: (c) => note(`submit:${c}`), cancel: back,
        normalize: (s) => { const c = s.toUpperCase().replace(/[^\p{L}\d]/gu, ''); return /^\p{L}{3}\d{3}$/u.test(c) ? c : null; },
      });
      if (arg === 'bad') requestAnimationFrame(() => (document.querySelector('.es-dialog .es-btn.is-primary') as HTMLButtonElement)?.click());
      break;
    case 'lobby': {
      const m = arg === 'solo' ? lobbyModel('solo', 1) : arg === 'client' ? lobbyModel('client', 3) : arg === 'hunt' ? lobbyModel('host', 4, 'hunt')
        : arg === 'huntclient' ? lobbyModel('client', 3, 'hunt')
        : arg === 'ready' ? (() => { const x = lobbyModel('host', 3); x.lobby.players.forEach((p) => { p.ready = true; p.connected = true; }); return x; })() : lobbyModel('host', 3);
      ui.lobby(m, lobbyHandlers);
      break;
    }
    case 'settings':
      ui.settings({ settings: loadSettings(), tab: (arg ?? 'controls') as SettingsTab, detectedQuality: 'medium' }, { change: (s) => note(`change:${JSON.stringify(s.bindings.use)}`), close: back, calibrate: () => note('calibrate') });
      break;
    case 'brightness':
      // brightness-again: opened from Settings after a first calibration (Cancel / Esc offered)
      if (arg === 'again') { const s = loadSettings(); s.calibrated = true; store.saveSettings(s); }
      ui.brightness(loadSettings().brightness, { change: (g) => note(`gamma:${g}`), done: (g) => note(`done:${g}`) });
      break;
    case 'loading':
      ui.loading(0.42, 'ui.loading.step.models');
      break;
    case 'hud': {
      const prompt = MOCK.prompt.replace('{key}', ui.key('use'));
      const variants: Record<string, () => void> = {
        '': () => { ui.hud(hudModel()); ui.prompt(prompt); },
        cam: () => { ui.hud(hudModel()); ui.camHud({ rec: true, recSeconds: 83.4, roundSeconds: 140, battery: 0.58, nightVision: true }); },
        camlow: () => { ui.hud(hudModel({ objective: MOCK.objectiveDone })); ui.camHud({ rec: true, recSeconds: 2741, roundSeconds: 300, battery: 0.09, nightVision: true }); },
        downed: () => { ui.hud(hudModel({ life: 'downed', downed: { progress: 0.34, needed: 6, bleedout: 0.72 } })); },
        spectator: () => { ui.hud(hudModel({ life: 'spectator', spectating: MOCK.names[1] })); },
        hunter: () => { ui.hud(hunterHud('clerk')); },
        'hunter-mannequins': () => { ui.hud(hunterHud('mannequins', { observed: true })); },
        'hunter-lady': () => { ui.hud(hunterHud('pool_lady', { grab: { key: ui.key('hit'), cooldown01: 0, inRange: true } })); },
        'hunter-legacy': () => { ui.hud(hudModel({ role: 'monster', carrying: [], abilities: MOCK.abilities.map((label, i) => ({ label, key: String(i + 1), cooldown01: [0, 0.6, 0.15, 1][i] })) })); },
        // &ability=id, &dist=metres from the event position (default 3); &dist=none passes no positions
        strike: () => {
          ui.hud(hudModel());
          const d = q.get('dist');
          ui.abilityHit(q.get('ability') ?? 'cut_lights', d === 'none' ? undefined : { pos: { x: Number(d ?? 3), z: 0 }, listener: { x: 0, z: 0 } });
        },
        closing: () => { ui.hud(hudModel({ phase: 'closing', timeLeft: 0, flashBattery: 0.08, stamina: 0.1, objective: MOCK.objectiveDone, reviving: { name: MOCK.names[2], progress: 0.5 } })); },
        escaped: () => { ui.hud(hudModel({ life: 'escaped', carrying: [] })); },
        // wave 4: the honest clock and solo wording. caught: a solo catch, the round over with 4:47 left
        caught: () => { ui.hud(hudModel({ phase: 'ended', life: 'downed', timeLeft: 287.3, solo: true, downed: { progress: 0, needed: 3, bleedout: 1, solo: true } })); },
        'escaped-solo': () => { ui.hud(hudModel({ phase: 'ended', life: 'escaped', timeLeft: 256.2, solo: true, carrying: [] })); },
        alldown: () => { ui.hud(hudModel({ phase: 'ended', life: 'downed', timeLeft: 140.6, timerReason: 'all_down', downed: { progress: 0.1, needed: 6, bleedout: 0.4 } })); },
        timeout: () => { ui.hud(hudModel({ phase: 'ended', life: 'downed', timeLeft: 0, downed: { progress: 0.1, needed: 6, bleedout: 0.4 } })); },
        // first-round help: the control card, a hint (&hint=id), click to play
        card: () => { ui.hud(hudModel()); ui.controlCard(true); },
        hint: () => { ui.hud(hudModel()); ui.hint(q.get('hint') ?? 'flashlight'); },
        play: () => { ui.hud(hudModel()); ui.clickToPlay({ play: () => note('play') }); },
        // with a menu handler the veil offers Esc (and Esc opens the menu)
        'play-menu': () => { ui.hud(hudModel()); ui.clickToPlay({ play: () => note('play'), menu: () => note('menu') }); },
        toasts: () => { ui.hud(hudModel({ fps: 58.6 })); MOCK.toasts.forEach(([text, kind]) => ui.toast(text, kind)); },
      };
      (variants[arg ?? ''] ?? variants[''])();
      break;
    }
    case 'ping':
      ui.hud(hudModel());
      ui.pingWheel({ selected: Number(arg ?? 2) });
      break;
    case 'scoreboard':
      ui.hud(hudModel());
      ui.scoreboard(scoreModel());
      break;
    case 'pause':
      ui.hud(hudModel());
      ui.pause({ resume: () => note('resume'), settings: () => note('settings'), leave: () => note('leave') }, { solo: arg === 'solo', host: arg === 'host' });
      break;
    case 'debrief': {
      const skip = () => note('skip');
      const reel = ui.debrief(debriefVariant(debriefModel(), q.get('kind')), arg === 'client' ? { menu: () => note('menu'), skip } : { again: () => note('again'), lobby: () => note('lobby'), menu: () => note('menu'), skip });
      reel.append(Object.assign(document.createElement('div'), { id: 'reelstub' }));
      // &tape=0,2: the clips the reel really plays (UI.debriefPlaylist)
      if (q.get('tape') !== null) ui.debriefPlaylist(q.get('tape') ? q.get('tape')!.split(',').map(Number) : []);
      if (arg === 'loading') ui.debriefClip(-1);
      else if (arg === 'done') ui.debriefReelDone();
      else ui.debriefClip(Number(q.get('clip') ?? 1), Number(q.get('p') ?? 0.4));
      break;
    }
    case 'note': {
      // note-<n>: the n-th note (1-based) picked up in the round; &notes=29 with note-30 completes the Archive
      ui.hud(hudModel());
      const n = NOTES[Math.max(0, Math.min(NOTES.length - 1, Number(arg ?? 1) - 1))];
      ui.readNote(n.id, { closed: () => note('note-closed') });
      break;
    }
    case 'ending': {
      // ending: the real timing (&scale=0.2 for a quicker look); ending-title / ending-credits jump ahead
      const scale = Number(q.get('scale') ?? 1);
      ui.ending({ done: () => note('ending-done') }, arg === 'title' ? { lines: [], timeScale: scale } : { timeScale: scale });
      if (arg === 'credits') (document.querySelector('.es-ending') as HTMLElement | null)?.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
      break;
    }
    case 'unlocks':
      ui.unlocks({ progress: loadProgress(), profile: prof, tab: (arg ?? 'floors') as 'floors' }, { back, changed: (s) => note(`changed:${s.progress.points}`) });
      break;
    case 'archive':
      if (arg === 'empty') { const p = loadProgress(); p.notes = []; saveProgress(p); }
      ui.archive({ found: loadProgress().notes, open: arg === 'read' ? loadProgress().notes[4] : null }, { back });
      break;
    case 'credits':
      // credits-ccby: the real rows plus the fixture rows, so the CC-BY list is drawn with entries
      ui.credits({ back }, arg === 'ccby' ? [...loadLicences(), ...MOCK.ccbyFixture] : undefined);
      break;
    case 'error':
      ui.error(arg ?? 'unknown', { back, retry: () => note('retry'), settings: arg === 'ice_failed' ? () => note('settings') : undefined });
      break;
    default:
      ui.mainMenu(menuHandlers, null);
  }
}

show(screenId);

// ── test hooks ──
interface SandboxApi {
  log: string[];
  show(id: string): void;
  hudModel(over?: Partial<HudModel>): HudModel;
  /** ability ids on keys 1..4 for a monster kind (catalog monsterAbilities: what the lobby lists and the client sends) */
  abilities(kind: string): string[];
  /** the HUD's objective line is faded out right now */
  objectiveFaded(): boolean;
  /** runs hud(model) n times; returns DOM mutation records observed (0 expected for an unchanged model) */
  hudMutations(n: number, scenario?: 'same' | 'timer' | 'stamina'): Promise<{ calls: number; records: number; ms: number }>;
}
const api: SandboxApi = {
  log,
  show,
  hudModel,
  abilities: (kind) => monsterAbilities(kind),
  objectiveFaded: () => !!document.querySelector('.es-hud-obj.is-faded'),
  async hudMutations(n, scenario = 'same') {
    const change = (mm: HudModel, i: number) => {
      if (scenario === 'timer') mm.timeLeft -= i / 60;
      if (scenario === 'stamina') mm.stamina = Math.max(0, mm.stamina - i * 0.001);
    };
    const m = hudModel();
    ui.hud(m);
    const obs = new MutationObserver(() => {});
    obs.observe(ui.root, { subtree: true, childList: true, attributes: true, characterData: true });
    const t0 = performance.now();
    for (let i = 0; i < n; i++) { const mm = { ...m, objective: m.objective.map((l) => ({ ...l })), carrying: [...m.carrying] }; change(mm, i); ui.hud(mm); }
    const ms = performance.now() - t0;
    const records = obs.takeRecords().length;
    obs.disconnect();
    return { calls: n, records, ms };
  },
};
(window as unknown as { __ui: UI; __sandbox: SandboxApi }).__ui = ui;
(window as unknown as { __ui: UI; __sandbox: SandboxApi }).__sandbox = api;
(window as unknown as { __store: typeof store }).__store = store;
