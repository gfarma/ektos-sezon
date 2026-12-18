// Text formatting shared by the UI and the client (prompts need the same key names the settings screen shows).
import { hasString, t } from '../core/strings';
import type { ClipRef, PingKind } from '../sim/types';
import UI_CFG from './ui.json';

function pad2(n: number): string { return String(n).padStart(2, '0'); }

/** VCR tape counter / camcorder timecode: H:MM:SS (seconds floored, never negative). */
export function tapeCounter(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(s / 3600)}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`;
}

/** MM:SS, both padded (the reel caption's tape time: "02:14"). */
export function clockMS(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}

/** M:SS for short durations (the debrief writes every time, clip moments and time alive alike, as clockMS). */
export function minSec(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

/** OSD clock: the night starts at ui.json cam.clockStart and advances with the round. */
export function osdClock(roundSeconds: number, start: readonly number[] = UI_CFG.cam.clockStart): string {
  const total = (start[0] * 60 + start[1] + Math.floor(Math.max(0, roundSeconds) / 60)) % (24 * 60);
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

export function dateStamp(d: { day: number; month: number; year: number }): string {
  return t('ui.cam.date', { month: t(`ui.month.${d.month}`), day: pad2(d.day), year: d.year });
}

export function defaultCamDate(now = new Date()): { day: number; month: number; year: number } {
  return { day: now.getDate(), month: now.getMonth() + 1, year: UI_CFG.cam.dateYear };
}

/** Points with Greek digit grouping (1.250). */
export function points(n: number): string {
  return Math.round(n).toLocaleString('el-GR');
}

/**
 * Human name of a binding code (KeyboardEvent.code or MouseN). short = for "[E]"-style prompts.
 * Letters/digits are shown as typed; everything else comes from controls.key.* strings.
 */
export function keyLabel(code: string, short = false): string {
  if (!code) return '';
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^(?:Digit|Numpad)(\d)$/.exec(code);
  if (m) return code.startsWith('Numpad') ? `Num ${m[1]}` : m[1];
  if (/^F\d{1,2}$/.test(code)) return code;
  const k = code.toLowerCase();
  if (short && hasString(`controls.key.short.${k}`)) return t(`controls.key.short.${k}`);
  if (hasString(`controls.key.${k}`)) return t(`controls.key.${k}`);
  const named: Record<string, string> = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Backquote: '`',
    Backslash: '\\', Comma: ',', Period: '.', Slash: '/', IntlBackslash: '<',
  };
  return named[code] ?? code;
}

/** "label ×2" grouping of carried item labels, first-seen order. */
export function groupCarried(labels: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].map(([label, n]) => (n > 1 ? t('ui.hud.carry_count', { label, n }) : label));
}

/** Title of a highlight clip from its tags (priority in ui.json clipTagPriority; 'anomaly:<id>' counts as 'anomaly'). */
export function clipTitle(clip: Pick<ClipRef, 'tags'>, priority: readonly string[] = UI_CFG.clipTagPriority): string {
  const bases = new Set(clip.tags.map((tag) => tag.split(':')[0]));
  for (const p of priority) if (bases.has(p) && hasString(`debrief.clip.${p}`)) return t(`debrief.clip.${p}`);
  for (const b of bases) if (hasString(`debrief.clip.${b}`)) return t(`debrief.clip.${b}`);
  return t('debrief.clip.default');
}

/** Multiplier as a signed percentage: 1.5 -> "+50%", 0.7 -> "−30%". */
export function multPercent(mult: number): string {
  const p = Math.round((mult - 1) * 100);
  return `${p >= 0 ? '+' : '−'}${Math.abs(p)}%`;
}

/** Pull a room code out of whatever the player pasted: a full link with #join=CODE, ?join=CODE, or the bare code. */
export function extractJoinCode(input: string): string {
  const s = input.trim();
  const m = /[#?&]join=([^&#\s]+)/i.exec(s);
  if (m) {
    try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); }
  }
  return s;
}

export function pingLabel(kind: PingKind): string { return t(`ui.ping.${kind}`); }

/** Count-dependent text: `<key>_one` when n is 1 and that key exists, else `<key>` ("1 file" vs "3 files"). */
export function tn(key: string, n: number, params: Record<string, string | number> = {}): string {
  return t(n === 1 && hasString(`${key}_one`) ? `${key}_one` : key, { n, ...params });
}

/** Split "[E] Take the fuse" into a key cap and the rest (prompts are drawn with a key cap). */
export function splitPrompt(text: string): { key: string | null; rest: string } {
  const m = /^\s*\[([^\]]{1,24})\]\s*(.*)$/s.exec(text);
  return m ? { key: m[1], rest: m[2] } : { key: null, rest: text };
}
