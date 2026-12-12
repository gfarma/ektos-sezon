import { defineConfig } from 'vite';

// base './' so the build works under any GitHub Pages sub-path (gfarma.github.io/ektos-sezon/).
export default defineConfig({
  base: './',
  server: { port: 5180, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000, sourcemap: true },
});
