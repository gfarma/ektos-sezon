import { describe, expect, it } from 'vitest';
import { licenceFamily, needsAttribution, parseLicenceTables, summarise } from './licenses';
import credits from './credits.json';
import pkg from '../../package.json';

const FIXTURE = `# Sounds

Some text | with a pipe that is not a table.

| File | Used by | Source | Author | Licence | Download |
|---|---|---|---|---|---|
| \`door_1.ogg\` | door_open | [Old door](https://example.org/door) | Someone | CC0 1.0 | https://x/y.zip |
| \`slap.wav\` | slap | [Slap](https://example.org/slap) | Jane Doe | CC-BY 4.0 | https://x/z.zip |
| \`hum.wav\` | hum | [Hum](https://example.org/hum) | J. Roe | CC BY-SA 3.0 | - |

| Material | Asset | URL | Author | Licence |
|---|---|---|---|---|
| brick | ambientcg:Bricks085 | https://ambientcg.com/a/Bricks085 | Lennart Demes | CC0 1.0 |
`;

describe('licence tables', () => {
  it('parses rows, finds columns by header, strips markdown', () => {
    const rows = parseLicenceTables(FIXTURE, 'x.md');
    expect(rows).toHaveLength(4);
    expect(rows[1]).toEqual({ file: 'x.md', title: 'slap.wav', author: 'Jane Doe', source: 'https://example.org/slap', licence: 'CC-BY 4.0' });
    expect(rows[3].title).toBe('ambientcg:Bricks085');
    expect(rows[3].source).toBe('https://ambientcg.com/a/Bricks085');
  });

  it('attribution and families', () => {
    expect(needsAttribution('CC-BY 4.0')).toBe(true);
    expect(needsAttribution('CC BY-SA 3.0')).toBe(true);
    expect(needsAttribution('CC0 1.0')).toBe(false);
    expect(licenceFamily('CC0 1.0')).toBe('CC0');
    expect(licenceFamily('CC BY-SA 3.0')).toBe('CC-BY-SA 3.0');
    const s = summarise(parseLicenceTables(FIXTURE, 'x.md'));
    expect(s.counts.find((c) => c.licence === 'CC0')?.n).toBe(2);
    expect(s.attribution.map((r) => r.author)).toEqual(['Jane Doe', 'J. Roe']);
  });

  it('the real docs/licenses files parse (every data row has a licence)', () => {
    const files = import.meta.glob('../../docs/licenses/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    expect(Object.keys(files).length, 'no docs/licenses/*.md found: test would check nothing').toBeGreaterThan(0);
    for (const [f, md] of Object.entries(files)) {
      const dataRows = md.split(/\r?\n/).filter((l) => l.trim().startsWith('|')).length;
      const rows = parseLicenceTables(md, f);
      if (dataRows === 0) continue;
      expect(rows.length, f).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.licence, `${f} ${r.title}`).not.toBe('');
        expect(r.title, `${f} row without a name`).not.toBe('');
      }
    }
  });
});

describe('credits.json', () => {
  it('lists every runtime dependency with the licence its package declares', () => {
    const listed = new Map(credits.software.map((s) => [s.pkg, s.licence]));
    for (const dep of Object.keys(pkg.dependencies)) {
      expect(listed.has(dep), `${dep} missing from credits.json`).toBe(true);
    }
    const declared = import.meta.glob('../../node_modules/{three,postprocessing,three-mesh-bvh,peerjs,vite,typescript}/package.json', { eager: true, import: 'license' }) as Record<string, string>;
    expect(Object.keys(declared).length).toBe(listed.size);
    for (const [name, licence] of listed) {
      const key = Object.keys(declared).find((k) => k.endsWith(`/node_modules/${name}/package.json`));
      expect(key, `${name}: package.json not found`).toBeDefined();
      expect(licence, name).toBe(declared[key!]);
    }
  });
});
