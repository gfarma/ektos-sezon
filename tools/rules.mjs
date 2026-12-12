// Project rule runner. Loads every tools/rules/*.mjs; each exports `name` and `run()` → { checked, violations[] },
// and optionally `selftest()` → { checked, violations[] } run against a PLANTED violation (must report ≥ 1).
// A rule that checked nothing is NOT EXERCISED (failure). `--selftest` proves every rule can fail.
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const dir = join(process.cwd(), 'tools', 'rules');
const files = readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort();
const selftest = process.argv.includes('--selftest');
let failed = false;
let ran = 0;
for (const f of files) {
  const mod = await import(pathToFileURL(join(dir, f)).href);
  const name = mod.name ?? f;
  if (selftest) {
    if (typeof mod.selftest !== 'function') { console.log(`NO SELFTEST  ${name}`); failed = true; continue; }
    const { violations } = await mod.selftest();
    if (violations.length > 0) console.log(`SELFTEST OK  ${name} (planted violation caught: ${violations[0]})`);
    else { console.log(`SELFTEST INVALID  ${name} (planted violation NOT caught)`); failed = true; }
    ran++;
    continue;
  }
  const { checked, violations } = await mod.run();
  ran++;
  if (!checked) { console.log(`NOT EXERCISED  ${name}`); failed = true; continue; }
  if (violations.length) {
    failed = true;
    console.log(`FAIL  ${name} (${violations.length} of ${checked})`);
    for (const v of violations.slice(0, 40)) console.log('   ' + v);
  } else console.log(`PASS  ${name} (${checked} checked)`);
}
if (ran === 0) { console.log('NOT EXERCISED  no rules found'); failed = true; }
console.log(failed ? 'RULES=FAIL' : 'RULES=OK');
process.exit(failed ? 1 : 0);
