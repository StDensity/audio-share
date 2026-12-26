// Focused browser-level release checks for the mock control app.
//
// Covers the 0.5.6 web player interactions that need a real browser: swipe
// exclusions, long-press action safety, double-tap likes, artwork palette
// fallbacks, initial-load skeletons and reduced-motion/haptic boundaries.
// It talks only to an isolated mock container and refuses the live 8090 stack.
const { defineConfig } = require('@playwright/test');

const baseURL = process.env.CONTROL_BASE_URL || 'http://127.0.0.1:8190';
if (new URL(baseURL).port === '8090') {
  throw new Error(
    'CONTROL_BASE_URL points at the live stack (port 8090). Use an isolated container, e.g. 18196.',
  );
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: 'release-features.spec.js',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  outputDir: './test-results/release-features',
  use: {
    baseURL,
    headless: true,
    hasTouch: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'mobile',
      use: {
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
      },
    },
    {
      name: 'desktop',
      use: {
        browserName: 'chromium',
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
});
