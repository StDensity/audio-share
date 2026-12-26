// Playwright configuration for the reliability suite.
//
// Requires an isolated control container with the mock provider and synthetic
// audio, normally on port 8191 (never the live 8090 stack):
//   docker run -d --rm --name rac-phase3 -p 127.0.0.1:8191:8090 \
//     -e APP_ENV=development -e CONTROL_PROVIDER=mock -e AUDIO_SOURCE=synthetic \
//     -e CONTROL_TOKEN=dev-insecure-control-token-change-me \
//     -e LISTENER_GRACE=5s -e LISTENER_RECOVERY_WINDOW=30s \
//     remote-audio-control:phase3
//
// Tests talk to an in-process fault proxy (tests/browser/lib/fault-proxy.js)
// so a stream can be cut without taking down the API or SSE channel.
const { defineConfig } = require('@playwright/test');

const target = process.env.CONTROL_TARGET_URL || `http://127.0.0.1:${process.env.CONTROL_TARGET_PORT || 8191}`;
if (new URL(target).port === '8090') {
  throw new Error('Listener reliability tests must not run against the live stack on 8090.');
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: /phase3-(reliability)\.spec\.js/,
  outputDir: 'test-results/phase3',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    viewport: { width: 1280, height: 720 },
  },
  projects: [{ name: 'desktop', use: { browserName: 'chromium' } }],
});
