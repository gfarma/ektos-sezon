// Dev server for the net e2e run (src/net/tools/e2e.mjs) with HMR and the file watcher OFF: the shared dev server
// reloads every open page whenever any workstream edits a file, which destroys a running network test.
//   npx vite --config src/net/tools/vite.config.mjs --bypass-lock
/* global URL */
import { fileURLToPath } from 'node:url';
export default { root: fileURLToPath(new URL('../../..', import.meta.url)), base: '/', server: { port: 5197, strictPort: true, hmr: false, watch: null } };
