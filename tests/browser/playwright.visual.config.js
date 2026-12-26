// Visual/functional validation configuration for the tabbed control UI.
//
// This is a separate project from control.spec.js so the screenshot matrix can
// use the requested 390x844 (mobile) and 1440x900 (desktop) viewports without
// changing the regression suite's 1280x720 desktop project.
//
// It talks to an isolated mock-mode container only, exactly like
// playwright.control.config.js, and refuses the live 8090 stack.
const { defineConfig } = require('@playwright/test');

const baseURL = process.env.CONTROL_BASE_URL || 'http://127.0.0.1:8190';
if (new URL(baseURL).port === '8090') {
  throw new Error(
    'CONTROL_BASE_URL points at the live stack (port 8090). Use an isolated container, e.g. 18123.',
  );
}

module.exports = defineConfig({
  testDir: '.',
  testMatch: 'visual.spec.js',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  outputDir: './test-results/visual',
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'mobile',
      use: {
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
        isMobile: false,
        hasTouch: false,
      },
    },
    {
      name: 'desktop',
      use: {
        browserName: 'chromium',
        viewport: { width: 1440, height: 900 },
        isMobile: false,
        hasTouch: false,
      },
    },
  ],
});
