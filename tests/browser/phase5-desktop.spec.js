// Temporary noVNC desktop viewer checks.
//
// Prerequisite: an isolated control service with the mock provider and no
// lifecycle socket (see playwright.phase5.config.js). The desktop start/stop
// API and the noVNC RFB module are intercepted, so this never touches Spotify,
// a real VNC server, the live 8090 stack or real profile data.
const { test, expect } = require('@playwright/test');

const CONTROL_TOKEN =
  process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';
const DESKTOP_PASSWORD = 'test-vnc-password';
const RFB_STUB = `
export default class RFB {
  constructor(target, url, options) {
    this.target = target;
    this.url = url;
    this.options = options || {};
    this.listeners = new Map();
    window.__rfbDiag = {
      url,
      targetConnected: Boolean(target && target.isConnected),
      credentials: this.options.credentials || null,
    };
    if (window.__rfbStuck !== true) {
      setTimeout(() => this.emit("connect", {}), 20);
    }
  }
  addEventListener(name, fn) {
    const list = this.listeners.get(name) || [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  emit(name, detail) {
    for (const fn of this.listeners.get(name) || []) fn(detail);
  }
  disconnect() {
    if (this.closed) return;
    this.closed = true;
    window.__rfbDisconnects = (window.__rfbDisconnects || 0) + 1;
    this.emit("disconnect", {});
  }
  focus() {}
}
`;

async function login(page) {
  await page.goto('/login');
  await page.locator('#token').fill(CONTROL_TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.locator('#view-home')).toBeVisible();
}

async function openSettings(page) {
  await page.locator('#menu').click();
  await page.locator('#menu-settings').click();
  await expect(page.locator('#view-settings')).toBeVisible();
  await expect(page.locator('#desktop-open')).toBeVisible();
}

// Force the lifecycle into "ready" so the desktop button is enabled without a
// real Spotify process. SSE is disabled so the polled /api/state response is
// authoritative.
async function forceLifecycleReady(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('ra_sse', 'off');
    } catch {
      // ignore
    }
  });
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.lifecycle = {
      state: 'ready',
      since: new Date().toISOString(),
      idleTimeoutMs: 1800000,
    };
    await route.fulfill({ response, json: body });
  });
}

async function installDesktopMocks(page, control) {
  await page.route('**/desktop/vnc/core/rfb.js', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: RFB_STUB,
    }),
  );
  await page.route('**/api/desktop/start', (route) => {
    control.startCalls += 1;
    control.startCsrf = route.request().headers()['x-control-csrf'] || '';
    if (control.startMode === 'unavailable') {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'desktop is unavailable' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        password: control.password,
        expiresAt: new Date(Date.now() + control.expiryMs).toISOString(),
      }),
    });
  });
  await page.route('**/api/desktop/stop', (route) => {
    control.stopCalls += 1;
    control.stopCsrf = route.request().headers()['x-control-csrf'] || '';
    return route.fulfill({ status: 204 });
  });
}

function newControl() {
  return {
    startCalls: 0,
    stopCalls: 0,
    startCsrf: '',
    stopCsrf: '',
    startMode: 'ok',
    password: DESKTOP_PASSWORD,
    expiryMs: 60_000,
  };
}

test.describe('temporary desktop viewer', () => {
  let control;

  test.beforeEach(async ({ page }) => {
    control = newControl();
    await installDesktopMocks(page, control);
    await forceLifecycleReady(page);
    await login(page);
  });

  test('Settings opens a secure desktop session and close ends it', async ({ page }) => {
    await openSettings(page);
    await expect(page.locator('#view-settings')).toContainText('Manage Extensions');
    await expect(page.locator('#extensions-required')).toHaveCount(0);
    await expect(page.locator('#desktop-open')).toBeEnabled();

    await page.locator('#desktop-open').click();
    await page.waitForURL((url) => url.pathname === '/desktop');
    await expect(page.locator('#desktop-screen')).toBeVisible();
    await expect(page.locator('#desktop-error')).toBeHidden();
    await expect(page.locator('#desktop-status')).toContainText('Connected', {
      timeout: 10_000,
    });

    const diag = await page.evaluate(() => ({
      rfb: window.__rfbDiag,
      url: location.href,
      html: document.documentElement.outerHTML,
      text: document.body.textContent,
      storage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
      disconnects: window.__rfbDisconnects || 0,
    }));
    expect(diag.rfb).toBeTruthy();
    expect(diag.rfb.targetConnected).toBe(true);
    expect(diag.rfb.credentials.password).toBe(DESKTOP_PASSWORD);
    expect(diag.rfb.url).toContain('/desktop/vnc/websockify');
    expect(diag.rfb.url.startsWith('ws://') || diag.rfb.url.startsWith('wss://')).toBe(true);
    expect(diag.url).not.toContain(DESKTOP_PASSWORD);
    expect(diag.html).not.toContain(DESKTOP_PASSWORD);
    expect(diag.text).not.toContain(DESKTOP_PASSWORD);
    expect(diag.storage).not.toContain(DESKTOP_PASSWORD);
    expect(control.startCsrf).toBeTruthy();

    await page.locator('#desktop-close').click();
    await page.waitForURL((url) => url.pathname === '/');
    await expect.poll(() => control.stopCalls).toBeGreaterThanOrEqual(1);
    expect(control.stopCsrf).toBeTruthy();
    await expect(page.locator('#view-home')).toBeVisible();
  });

  test('the viewer closes itself and stops the agent session at expiry', async ({ page }) => {
    control.expiryMs = 1200;
    await openSettings(page);
    await page.locator('#desktop-open').click();
    await page.waitForURL((url) => url.pathname === '/desktop');
    await expect(page.locator('#desktop-error')).toBeVisible({ timeout: 6000 });
    await expect(page.locator('#desktop-error-text')).toContainText('expired');
    await expect
      .poll(() => page.evaluate(() => window.__rfbDisconnects || 0))
      .toBeGreaterThanOrEqual(1);
    await expect.poll(() => control.stopCalls).toBeGreaterThanOrEqual(1);
    const text = await page.locator('body').innerText();
    expect(text).not.toContain(DESKTOP_PASSWORD);
  });

  test('a stalled viewer handshake times out and releases the session', async ({ page }) => {
    await page.addInitScript(() => {
      window.__rfbStuck = true;
    });
    await page.clock.install();
    await page.goto('/desktop');
    await expect
      .poll(() => page.evaluate(() => Boolean(window.__rfbDiag)))
      .toBe(true);
    await expect(page.locator('#desktop-error')).toBeHidden();

    await page.clock.fastForward(12_000);

    await expect(page.locator('#desktop-error')).toBeVisible();
    await expect(page.locator('#desktop-error-text')).toContainText('could not connect');
    await expect(page.locator('#desktop-retry')).toBeEnabled();
    await expect.poll(() => control.stopCalls).toBeGreaterThanOrEqual(1);
  });

  test('an unavailable desktop degrades without leaking details', async ({ page }) => {
    control.startMode = 'unavailable';
    await openSettings(page);
    await page.locator('#desktop-open').click();
    await page.waitForURL((url) => url.pathname === '/desktop');
    await expect(page.locator('#desktop-error')).toBeVisible();
    await expect(page.locator('#desktop-error-text')).toContainText('unavailable');
    await expect(page.locator('#desktop-retry')).toBeVisible();
    await expect(page.locator('a[href="/"]')).toBeVisible();
    const text = await page.locator('body').innerText();
    expect(text).not.toContain(DESKTOP_PASSWORD);
    expect(control.startCalls).toBe(1);
  });

  test('settings and viewer layouts do not overflow the viewport', async ({ page }) => {
    await openSettings(page);
    const settingsOffenders = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      const out = [];
      for (const node of document.querySelectorAll('#view-settings, #view-settings *')) {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && (rect.right > viewport + 1 || rect.left < -0.5)) {
          out.push(node.id || node.className || node.tagName);
        }
      }
      return out;
    });
    expect(settingsOffenders).toEqual([]);

    await page.locator('#desktop-open').click();
    await page.waitForURL((url) => url.pathname === '/desktop');
    const viewerOffenders = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      const out = [];
      for (const node of document.querySelectorAll('.desktop-shell, .desktop-shell *')) {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && (rect.right > viewport + 1 || rect.left < -0.5)) {
          out.push(node.id || node.className || node.tagName);
        }
      }
      return out;
    });
    expect(viewerOffenders).toEqual([]);
  });
});
