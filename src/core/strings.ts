// Greek UI text. All player-facing text lives in src/config/strings/*.el.json (flat keys, {param} placeholders).
// Files are merged at load; a key defined twice is a bug (tools/rules.mjs checks it).

const modules = import.meta.glob('../config/strings/*.el.json', { eager: true, import: 'default' }) as Record<string, Record<string, string>>;

const table: Record<string, string> = {};
for (const path of Object.keys(modules).sort()) {
  for (const [k, v] of Object.entries(modules[path])) {
    if (k.startsWith('_')) continue;
    table[k] = v;
  }
}

const missing = new Set<string>();

export function t(key: string, params?: Record<string, string | number>): string {
  let s = table[key];
  if (s === undefined) {
    if (!missing.has(key)) { missing.add(key); console.warn(`[strings] missing key: ${key}`); }
    return key;
  }
  if (params) s = s.replace(/\{(\w+)\}/g, (m, p: string) => (params[p] !== undefined ? String(params[p]) : m));
  return s;
}

export function hasString(key: string): boolean { return key in table; }
export function missingStrings(): string[] { return [...missing]; }
