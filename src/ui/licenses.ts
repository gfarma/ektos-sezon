// Asset licences for the credits screen, derived from docs/licenses/*.md (the asset workstreams write those tables
// when they download a file). Nothing is retyped here: the credits are whatever the licence files say.

export interface LicenceRow { file: string; title: string; author: string; source: string; licence: string }

const COLS: Array<[keyof Omit<LicenceRow, 'file'>, RegExp]> = [
  ['licence', /licen[cs]e/i],
  ['author', /author|creator|artist|^by$/i],
  ['source', /source|url|link/i],
  ['title', /title|name|asset|file|^id$|sound|texture/i],
];

function cells(line: string): string[] {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return s.split('|').map((c) => c.trim());
}

function plain(md: string): string {
  return md.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1').replace(/`/g, '').replace(/\*\*/g, '').trim();
}

function firstUrl(md: string): string {
  const m = /\]\((https?:[^)\s]+)\)/.exec(md) ?? /(https?:\/\/[^\s|)]+)/.exec(md);
  return m ? m[1] : '';
}

/** Parse every markdown table in a document into rows (tables without a licence column are ignored). */
export function parseLicenceTables(md: string, file: string): LicenceRow[] {
  const lines = md.split(/\r?\n/);
  const rows: LicenceRow[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim().startsWith('|') || !/^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) continue;
    const header = cells(lines[i]);
    const col: Partial<Record<keyof Omit<LicenceRow, 'file'>, number>> = {};
    header.forEach((h, idx) => {
      for (const [key, re] of COLS) if (col[key] === undefined && re.test(h) && !Object.values(col).includes(idx)) { col[key] = idx; break; }
    });
    i += 2;
    for (; i < lines.length && lines[i].trim().startsWith('|'); i++) {
      if (col.licence === undefined) continue;
      const c = cells(lines[i]);
      const licence = plain(c[col.licence] ?? '');
      if (!licence) continue;
      const rawTitle = col.title !== undefined ? c[col.title] ?? '' : '';
      const rawSource = col.source !== undefined ? c[col.source] ?? '' : '';
      rows.push({
        file,
        title: plain(rawTitle) || plain(rawSource),
        author: col.author !== undefined ? plain(c[col.author] ?? '') : '',
        source: firstUrl(rawSource) || firstUrl(rawTitle),
        licence,
      });
    }
  }
  return rows;
}

/** CC-BY family (attribution required), excluding NC variants which are not allowed at all. */
export function needsAttribution(licence: string): boolean {
  return /\bCC[- ]?BY\b/i.test(licence) && !/CC0/i.test(licence);
}

/** Normalised licence name for counting ("CC0 1.0" and "CC0" count together). */
export function licenceFamily(licence: string): string {
  const s = licence.toUpperCase().replace(/\s+/g, ' ').trim();
  if (/CC0/.test(s)) return 'CC0';
  const by = /CC[- ]?BY(?:[- ]?(SA|ND))?(?:[ -]?(\d\.\d))?/.exec(s);
  if (by) return `CC-BY${by[1] ? '-' + by[1] : ''}${by[2] ? ' ' + by[2] : ''}`;
  return licence.trim();
}

export function summarise(rows: readonly LicenceRow[]): { counts: Array<{ licence: string; n: number }>; attribution: LicenceRow[] } {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(licenceFamily(r.licence), (counts.get(licenceFamily(r.licence)) ?? 0) + 1);
  return {
    counts: [...counts].map(([licence, n]) => ({ licence, n })).sort((a, b) => b.n - a.n || a.licence.localeCompare(b.licence)),
    attribution: rows.filter((r) => needsAttribution(r.licence)),
  };
}

/** Rows from every docs/licenses/*.md, bundled at build time. */
export function loadLicences(): LicenceRow[] {
  const files = import.meta.glob('../../docs/licenses/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
  const rows: LicenceRow[] = [];
  for (const path of Object.keys(files).sort()) rows.push(...parseLicenceTables(files[path], path.split('/').pop() ?? path));
  return rows;
}
