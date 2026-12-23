import { defineConfig, devices } from '@playwright/test';

// Browser tests (tests/*.spec.ts). The dev server runs on 5190 so it never collides with `npm run dev` (5180).
// perf runs with the GPU (ANGLE/D3D11 on Windows); the others accept whatever WebGL the browser gives.
const PORT = Number(process.env.ES_PORT ?? 5190);
// GitHub's Linux machines have no graphics card: there the browser draws in software.
const GPU_ARGS = ['--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist', ...(process.platform === 'win32'
  ? ['--enable-gpu', '--use-angle=d3d11', '--enable-features=Vulkan']
  : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])];
// Several players' pages in one browser: on their own machines each page is in front. Background tabs here must not
// be throttled (timers, rendering) or a host page that is not in front stops serving the round.
const MULTI_ARGS = [...GPU_ARGS, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'];
// perf measures what a frame COSTS: with vsync on, the frame interval never drops under the display's 16.67 ms, so a
// "mean <= 16.7 ms" gate could only count hitches. Vsync and the frame-rate limit are off for the perf project.
const PERF_ARGS = [...GPU_ARGS, '--disable-gpu-vsync', '--disable-frame-rate-limit'];

export default defineConfig({
  testDir: 'tests',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 720 },
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'smoke', testMatch: /smoke\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, launchOptions: { args: GPU_ARGS } } },
    { name: 'coop', testMatch: /coop\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 960, height: 540 }, launchOptions: { args: MULTI_ARGS } } },
    { name: 'perf', testMatch: /perf\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, launchOptions: { args: PERF_ARGS } } },
    { name: 'floors', testMatch: /floors\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, launchOptions: { args: GPU_ARGS } } },
    { name: 'hunt', testMatch: /hunt\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 960, height: 540 }, launchOptions: { args: MULTI_ARGS } } },
    { name: 'reel', testMatch: /reel\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, launchOptions: { args: GPU_ARGS } } },
    { name: 'monsters', testMatch: /monsters\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, launchOptions: { args: GPU_ARGS } } },
    { name: 'finale', testMatch: /finale\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, launchOptions: { args: GPU_ARGS } } },
    { name: 'determinism', testMatch: /determinism\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 } } },
  ],
  webServer: {
    command: `npx vite --config tests/vite.e2e.config.ts --port ${PORT} --strictPort --bypass-lock`,
    url: `http://localhost:${PORT}`,
    // ES_REUSE=1: a dev server already running on ES_PORT is used as is (restart it after edits: it never reloads)
    reuseExistingServer: !!process.env.ES_REUSE,
    timeout: 120_000,
  },
});
