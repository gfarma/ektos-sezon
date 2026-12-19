// SPEC ACCEPTANCE 'Determinism': the same seed gives a byte-identical layout in Node and in the browser. Every client
// builds its level from the round seed on its own machine (the roundStart event carries the seed, not the layout), so
// a single bit of difference between two JavaScript engines puts a wall where another player sees a corridor.
// SHA-256 of JSON.stringify(generateLevel(floor, seed)) for every floor x 22 seeds, plus the call the game and the Sim
// really make, generateLevel(floor, seed, { monster }): 'mannequins' (the one that drops dressing) on every floor x 22
// seeds and every other monster on MONSTER_SEEDS. In the page (the module the game itself loads,
// /src/level/generator.ts from the dev server) and in Node (the same source through Vite's SSR loader, so TypeScript and
// the JSON configs go through the same transform; one server for both sides). Planted: a layout changed by one bit
// after generation hashes differently on the Node side, so a comparison that cannot fail is caught; and the
// 'mannequins' option must change some layouts (else the monster path is not exercised).
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type ViteDevServer } from 'vite';

const FLOORS = Object.keys((JSON.parse(readFileSync('src/config/floors.json', 'utf8')) as { floors: Record<string, unknown> }).floors);
const SEEDS = [0, 1, 2, 3, 7, 42, 99, 1234, 4242, 65535, 123456, 999999, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1, 271828, 314159, 8675309, 13, 777, 31337, 20261219];
const MONSTERS = ['clerk', 'mannequins', 'pool_lady', 'guest214'];
const MONSTER_SEEDS = [0, 42, 4242, 2 ** 32 - 1];
/** Every case: [floor, seed, monster | ''] ('' = no option). */
const CASES: Array<[string, number, string]> = [];
for (const f of FLOORS) for (const s of SEEDS) {
  CASES.push([f, s, '']);
  for (const m of MONSTERS) if (m === 'mannequins' || MONSTER_SEEDS.includes(s)) CASES.push([f, s, m]);
}
const key = (c: [string, number, string]) => `${c[0]}/${c[1]}${c[2] ? '/' + c[2] : ''}`;

type Gen = { generateLevel(floor: string, seed: number, opts?: { monster?: string }): unknown };

test('level layouts: Node and the browser generate byte-identical layouts (every floor x 22 seeds, with and without the monster)', async ({ page }, info) => {
  test.setTimeout(900_000);
  const note = (type: string, description: string) => { info.annotations.push({ type, description }); console.log(`[determinism] ${type}: ${description}`); };
  expect(FLOORS.length).toBe(6);
  expect(SEEDS.length).toBe(22);

  // One Vite server of its own (not the shared e2e server, whose module cache may predate another workstream's edit):
  // Node loads the generator through its SSR loader, the page from the same server, back to back, so both sides
  // hash the same source.
  let vite: ViteDevServer | null = null;
  const node: Record<string, string> = {};
  let web: Record<string, string> = {};
  let planted: string | undefined;
  try {
    vite = await createServer({ configFile: 'tests/vite.e2e.config.ts', server: { port: 0, strictPort: false, hmr: false }, logLevel: 'error' });
    await vite.listen();
    const addr = vite.httpServer?.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    expect(port).toBeGreaterThan(0);
    await page.goto(`http://localhost:${port}/src/config/kit.json`);
    await page.evaluate(async () => { await import(/* @vite-ignore */ '/src/level/generator.ts'); });
    const gen = await vite.ssrLoadModule('/src/level/generator.ts') as Gen;

    const t0 = Date.now();
    for (const c of CASES) node[key(c)] = createHash('sha256').update(JSON.stringify(c[2] ? gen.generateLevel(c[0], c[1], { monster: c[2] }) : gen.generateLevel(c[0], c[1]))).digest('hex');
    note('node', `${Object.keys(node).length} layouts in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    // planted: one coordinate nudged by the smallest step a double can take
    const L = gen.generateLevel(FLOORS[0], SEEDS[0]) as { spawn: { players: Array<{ x: number }> } };
    const x = L.spawn.players[0].x;
    L.spawn.players[0].x = x + (Math.abs(x) || 1) * Number.EPSILON;
    planted = createHash('sha256').update(JSON.stringify(L)).digest('hex');

    // the browser: the module the game loads, hashed with WebCrypto
    const t1 = Date.now();
    web = await page.evaluate(async ({ cases }) => {
      const g = await import(/* @vite-ignore */ '/src/level/generator.ts') as { generateLevel(f: string, s: number, o?: { monster?: string }): unknown };
      const out: Record<string, string> = {};
      for (const [f, s, m] of cases) {
        const bytes = new TextEncoder().encode(JSON.stringify(m ? g.generateLevel(f, s, { monster: m }) : g.generateLevel(f, s)));
        const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        out[`${f}/${s}${m ? '/' + m : ''}`] = [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
      }
      return out;
    }, { cases: CASES });
    note('browser', `${Object.keys(web).length} layouts in ${((Date.now() - t1) / 1000).toFixed(1)} s`);
  } finally {
    await vite?.close();
  }

  const keys = Object.keys(node);
  const differ = keys.filter((k) => web[k] !== node[k]);
  // the monster option must do something somewhere (the dressing mannequins), or its path is not exercised
  const dropped = FLOORS.flatMap((f) => SEEDS.filter((s) => node[`${f}/${s}/mannequins`] !== node[`${f}/${s}`]).map((s) => `${f}/${s}`));
  const perFloor = FLOORS.map((f) => `${f} ${dropped.filter((k) => k.startsWith(f + '/')).length}`).join(', ');
  note('compared', `${keys.length} layouts (${FLOORS.length * SEEDS.length} without a monster, ${keys.length - FLOORS.length * SEEDS.length} with one), ${differ.length} differ${differ.length ? ': ' + differ.join(' ') : ''}`);
  note('monster option', `'mannequins' changes ${dropped.length} of ${FLOORS.length * SEEDS.length} layouts (${perFloor})`);
  note('planted', `one coordinate +1 ulp: ${planted === node[`${FLOORS[0]}/${SEEDS[0]}`] ? 'SAME HASH (the check is blind)' : 'hash differs'}`);
  expect(keys.length).toBe(CASES.length);
  expect(dropped.length, "generateLevel(f, s, { monster: 'mannequins' }) never differs from the plain layout").toBeGreaterThan(0);
  expect(Object.keys(web).length).toBe(keys.length);
  expect(differ).toEqual([]);
  expect(planted).not.toBe(node[`${FLOORS[0]}/${SEEDS[0]}`]);
});
