// The repository is public. No tracked (or about to be tracked) file may carry a user's home folder, a key, a token,
// a TURN password or a personal email address. Owner: architect.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export const name = 'public repo: no home-folder paths, keys, tokens or personal emails';

const BINARY = /\.(ktx2|glb|ogg|wav|mp3|flac|wasm|png|jpe?g|webp|bin)$/i;
const RULES = [
  ['user home path', /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9_]|(?<![\w.])\/(?:[cd]\/Users|Users|home)\/[A-Za-z0-9_]/],
  ['user profile folder', /AppData[\\/]+(?:Local|Roaming)|C--Users-[A-Za-z]/],
  ['access token or key', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40}|AKIA[0-9A-Z]{16}|sk-(?:ant-)?[A-Za-z0-9_-]{32})/],
  ['private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['TURN password', /"credential"\s*:\s*"[^"]+"/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_OK = /(@users\.noreply\.github\.com|^noreply@anthropic\.com|@example\.(com|org))$/;
// Third-party licence texts must keep their authors' addresses; the lock file is written by npm.
const EMAIL_EXEMPT = new Set(['public/THIRD_PARTY_NOTICES.txt', 'package-lock.json']);

export function check(files, read) {
  const violations = [];
  for (const f of files) {
    const text = read(f);
    for (const [what, re] of RULES) {
      const m = re.exec(text);
      if (m) violations.push(`${f}:${text.slice(0, m.index).split('\n').length}: ${what}`);
    }
    if (BINARY.test(f) || EMAIL_EXEMPT.has(f)) continue;
    for (const m of text.matchAll(EMAIL)) {
      if (!EMAIL_OK.test(m[0])) violations.push(`${f}:${text.slice(0, m.index).split('\n').length}: email address`);
    }
  }
  return { checked: files.length, violations };
}

export function run() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
  const files = listed.split('\0').filter((f) => f && existsSync(f));
  return check(files, (f) => readFileSync(f, 'latin1'));
}

// The planted strings are assembled here so that this file does not trip its own rule. Every plant must be caught.
export function selftest() {
  const plants = [
    ['windows path', ['C:', 'Users', 'someone', 'x'].join('\\')],
    ['escaped windows path', ['C:', 'Users', 'someone'].join('\\\\')],
    ['msys path', ['', 'c', 'Users', 'someone'].join('/')],
    ['linux path', ['', 'home', 'someone', 'x'].join('/')],
    ['profile folder', ['AppData', 'Local', 'Temp'].join('/')],
    ['token', 'gh' + 'p_' + 'a'.repeat(36)],
    ['private key', '-----BEGIN ' + 'PRIVATE KEY-----'],
    ['turn password', '{"cred' + 'ential": "hunter2"}'],
    ['email', 'someone' + '@' + 'gmail.com'],
  ];
  const violations = [];
  for (const [label, text] of plants) {
    const r = check([`${label}.md`], () => text);
    if (r.violations.length === 0) return { checked: plants.length, violations: [] };
    violations.push(r.violations[0]);
  }
  const clean = check(['clean.md'], () => 'see https://example.org/home/page and gfarma' + '@users.noreply.github.com, C:/Program Files/x');
  return { checked: plants.length, violations: clean.violations.length ? [] : violations };
}
