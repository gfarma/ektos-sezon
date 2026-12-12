// Project rule validator. Every rule returns a list of violations; a rule that checked nothing reports NOT EXERCISED.
// Exit code 1 on any violation or on a rule that was not exercised.
import { readFileSync } from 'node:fs';

const rules = [
  {
    name: 'index.html declares Greek',
    run() {
      const html = readFileSync('index.html', 'utf8');
      return { checked: 1, violations: /<html lang="el">/.test(html) ? [] : ['index.html: <html lang="el"> missing'] };
    },
  },
];

let failed = false;
for (const r of rules) {
  const { checked, violations } = r.run();
  if (checked === 0) { console.log(`NOT EXERCISED  ${r.name}`); failed = true; continue; }
  if (violations.length) { failed = true; console.log(`FAIL  ${r.name} (${violations.length})`); for (const v of violations) console.log('   ' + v); }
  else console.log(`PASS  ${r.name} (${checked} checked)`);
}
console.log(failed ? 'RULES=FAIL' : 'RULES=OK');
process.exit(failed ? 1 : 0);
