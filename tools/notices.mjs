// Writes public/THIRD_PARTY_NOTICES.txt: the licence texts of all third-party code that reaches the published site.
// Run `node tools/notices.mjs` after adding a library or a three.js add-on; the licence rule fails until you do.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OUT = 'public/THIRD_PARTY_NOTICES.txt';

const lf = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
const read = (p) => lf(readFileSync(p, 'utf8'));
const pkg = (n) => JSON.parse(readFileSync(join('node_modules', n, 'package.json'), 'utf8'));

/** Runtime dependencies of package.json and everything they depend on. */
export function runtimeLibraries() {
  const seen = new Set();
  const queue = Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).dependencies ?? {});
  while (queue.length) {
    const n = queue.shift();
    if (seen.has(n)) continue;
    seen.add(n);
    queue.push(...Object.keys(pkg(n).dependencies ?? {}));
  }
  return [...seen].sort();
}

function licenceText(name) {
  const dir = join('node_modules', name);
  const f = readdirSync(dir).find((x) => /^licen[cs]e(\.(md|txt))?$/i.test(x));
  if (!f) throw new Error(`${name}: no licence file in node_modules; add its text to tools/notices.mjs`);
  return read(join(dir, f));
}

const APACHE = () => read('node_modules/sharp/LICENSE'); // the standard Apache 2.0 text

const BSD3_ZSTD = `BSD License, for Zstandard software

Copyright (c) 2016-present, Yann Collet, Facebook, Inc. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

 * Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.
 * Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.
 * Neither the name Facebook nor the names of its contributors may be used to endorse or promote products derived
   from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE
USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

/** Every `three/examples/jsm/...` module the game may import, with what it carries. A new one must be added here. */
export const ADDONS = {
  'libs/meshopt_decoder.module.js': 'meshoptimizer decoder',
  'loaders/DRACOLoader.js': 'three.js; loads the Draco decoder',
  'loaders/GLTFLoader.js': 'three.js',
  'loaders/KTX2Loader.js': 'three.js; carries ktx-parse, zstddec and loads the Basis transcoder',
  'utils/BufferGeometryUtils.js': 'three.js',
  'utils/SkeletonUtils.js': 'three.js',
};

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

export function publicLibFiles(dir = 'public/libs') {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? publicLibFiles(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
    .sort();
}

export function build() {
  const parts = [
    'THIRD-PARTY NOTICES',
    'The game uses the third-party code below. Each part keeps its own licence.',
    'Sounds and textures are CC0: see docs/licenses/ in the source repository.',
  ];
  const section = (title, body) => parts.push('='.repeat(100), title, body);
  for (const n of runtimeLibraries()) section(`${n} ${pkg(n).version} (${pkg(n).license})`, licenceText(n));
  section('meshoptimizer decoder, bundled with three.js (MIT)', licenceText('meshoptimizer'));
  section('ktx-parse, bundled with three.js (MIT)', licenceText('ktx-parse'));
  // same author and MIT text as ktx-parse; the BSD part covers the Zstandard code inside it
  section('zstddec, bundled with three.js (MIT), with the Zstandard decoder (BSD-3-Clause)', `${licenceText('ktx-parse')}\n\n${BSD3_ZSTD}`);
  section(
    'Basis Universal transcoder, Binomial LLC (Apache-2.0)',
    publicLibFiles('public/libs/basis').map((f) => `${f}  sha256 ${sha(f)}`).join('\n'),
  );
  section('Draco decoder, Google (Apache-2.0)', 'The decoder files that ship with three.js.');
  section('Apache License 2.0 (applies to Basis Universal and Draco)', APACHE());
  return parts.join('\n\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(OUT, build());
  console.log(`NOTICES=OK ${OUT} (${runtimeLibraries().length} libraries)`);
}
