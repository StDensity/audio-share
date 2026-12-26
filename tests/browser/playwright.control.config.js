// Playwright configuration for the Now Playing control UI.
//
// Start the control service with the mock provider first:
//   docker build --target control -t remote-audio-control:dev .
//   docker run --rm -p 127.0.0.1:8190:8090 -e APP_ENV=development \
//     -e CONTROL_PROVIDER=mock -e AUDIO_SOURCE=synthetic \
//     -e CONTROL_TOKEN=dev-insecure-control-token-change-me remote-audio-control:dev
// then from tests/browser:
//   npx playwright test -c playwright.control.config.js
//
// CONTROL_BASE_URL and CONTROL_TOKEN override the development defaults. The
// tests never assert on real Spotify data, remote artwork hosts or audio
// decoding.
const { defineConfig } = require('@playwright/test');

// Never default to the live development stack. 8090 is reserved for the live
// container; the suite signs in and mutates playback.
const baseURL = process.env.CONTROL_BASE_URL || 'http://127.0.0.1:8190';
if (new URL(baseURL).port === '8090') {
  throw new Error(
    'CONTROL_BASE_URL points at the live stack (port 8090). Use an isolated container, e.g. 8190.',
  );
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: 'control.spec.js',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'mobile',
      use: {
        browserName: 'chromium', // channel-free: uses Playwright's bundled Chromium
        viewport: { width: 390, height: 844 },
        isMobile: false,
        hasTouch: false,
      },
    },
    {
      name: 'desktop',
      use: {
        browserName: 'chromium',
        viewport: { width: 1280, height: 720 },
        isMobile: false,
        hasTouch: false,
      },
    },
  ],
});
