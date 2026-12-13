// Dev server for the browser tests: the project config without hot reload or file watching. Other workstreams edit
// files while tests run; a full-page HMR reload in the middle of a 4-page co-op run is a false failure.
import { defineConfig, mergeConfig } from 'vite';
import base from '../vite.config.ts';

export default mergeConfig(base, defineConfig({
  server: { hmr: false, watch: { ignored: ['**/*'] } },
}));
