// Playwright configuration for listener latency measurements and screenshot
// capture. Requires the isolated mock/synthetic containers:
//   rac-phase3-latency on 127.0.0.1:8192 (default grace/window policy)
//   rac-phase3-shots   on 127.0.0.1:8193 (LISTENER_GRACE=1s,
//                                        LISTENER_RECOVERY_WINDOW=5s)
// Never target the live stack (8090) or the reserved reliability-test instance (8191).
//
// From tests/browser:
//   npx playwright test -c playwright.phase3-latency.config.js --reporter=line
const { defineConfig } = require('@playwright/test');

const target = Number(process.env.CONTROL_TARGET_PORT || 8192);
const shots = Number(process.env.CONTROL_TARGET_PORT_SHOTS || 8193);
if ([8090, 8191].includes(target) || [8090, 8191].includes(shots)) {
  throw new Error(
    'phase3-latency must target 8192 (default policy) and 8193 (fast policy), not 8090/8191.',
  );
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: /phase3-latency\.spec\.js/,
  outputDir: 'test-results/phase3-latency',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'line',
  use: {
    headless: true,
    browserName: 'chromium',
    viewport: { width: 1280, height: 720 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [{ name: 'desktop' }],
});
