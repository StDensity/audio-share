// Playwright configuration for the temporary noVNC desktop viewer.
//
// Start an isolated control service with the mock provider and no lifecycle
// socket. The tests intercept the desktop start/stop API and the noVNC RFB
// module so the UI can be exercised without Spotify, VNC or the live stack:
//
//   docker build --target control -t remote-audio-control:phase5 .
//   docker run -d --rm --name rac-phase5-ui -p 127.0.0.1:18128:8090 \
//     -e APP_ENV=development -e CONTROL_PROVIDER=mock -e AUDIO_SOURCE=synthetic \
//     -e CONTROL_TOKEN=dev-insecure-control-token-change-me \
//     remote-audio-control:phase5
//
// Then from tests/browser:
//   CONTROL_BASE_URL=http://127.0.0.1:18128 npx playwright test -c playwright.phase5.config.js
//
// 320 and 360 width projects exist to catch horizontal overflow regressions on
// the narrowest supported phones. Never point this at the live 8090 stack.
const { defineConfig } = require('@playwright/test');

const baseURL = process.env.CONTROL_BASE_URL || 'http://127.0.0.1:18128';
if (new URL(baseURL).port === '8090') {
  throw new Error(
    'CONTROL_BASE_URL points at the live stack (port 8090). Use an isolated container, e.g. 18128.',
  );
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: 'phase5-desktop.spec.js',
  timeout: 60_000,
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
      name: 'mobile-320',
      use: { browserName: 'chromium', viewport: { width: 320, height: 640 } },
    },
    {
      name: 'mobile-360',
      use: { browserName: 'chromium', viewport: { width: 360, height: 740 } },
    },
    {
      name: 'mobile-390',
      use: { browserName: 'chromium', viewport: { width: 390, height: 844 } },
    },
    {
      name: 'desktop',
      use: { browserName: 'chromium', viewport: { width: 1280, height: 720 } },
    },
  ],
});
