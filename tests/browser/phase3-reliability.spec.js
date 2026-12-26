// Reliability browser suite.
//
// Runs against an isolated control container with the mock provider and
// synthetic audio, through an in-process fault proxy so the API/SSE channel can
// stay up while only `/stream` (or only `/api/events`) is cut. The proxy is a
// real TCP/HTTP cut; Chromium media requests do not surface through
// page.route. Never point CONTROL_TARGET_PORT at the live 8090 stack.
//
//   docker run -d --rm --name rac-phase3 -p 127.0.0.1:8191:8090 \
//     -e CONTROL_PROVIDER=mock -e AUDIO_SOURCE=synthetic \
//     -e CONTROL_TOKEN=dev-insecure-control-token-change-me \
//     -e LISTENER_GRACE=5s -e LISTENER_RECOVERY_WINDOW=30s ...
//   cd tests/browser
//   $env:CONTROL_TARGET_PORT='8191'
//   npx playwright test -c playwright.phase3.config.js --reporter=line
//
// Assertions are about observed behaviour: authoritative /api/state,
// window.__raDiag, DOM text and the page's own request log. Real timings are
// used against the default 5 s grace / 30 s recovery window.
const { test, expect } = require('@playwright/test');
const { execSync } = require('node:child_process');
const { createFaultProxy } = require('./lib/fault-proxy');

const TARGET_PORT = Number(process.env.CONTROL_TARGET_PORT || 8191);
const TOKEN = process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';

// Mock discovery fixtures mirrored into the mock playback provider.
const TRACK_A = 'Discovery Track A';
const TRACK_B = 'Discovery Track B';
const TRACK_A_URI = 'spotify:track:0000000000000000000001';
const TRACK_B_URI = 'spotify:track:0000000000000000000002';

const DESKTOP_VIEWPORT = { width: 1280, height: 720 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const LIVE_TIMEOUT = 30_000;

let proxy;
let base;

test.beforeAll(async () => {
  proxy = createFaultProxy({ targetPort: TARGET_PORT });
  await proxy.listen();
  base = proxy.url;
});

test.afterAll(async () => {
  if (proxy) await proxy.close();
});

// Per-test diagnostics. `flags` scopes the console noise that an injected fault
// legitimately produces; anything else is a failure.
let browserErrors = [];
let posts = [];
let sseRequests = [];
let sseResponses = [];
let flags = {};

function isExpectedNoise(message) {
  const text = message.text();
  const location = typeof message.location === 'function' ? message.location() : {};
  const url = location.url || '';

  // Media element errors and the injected 503 for /stream. The synthetic Ogg
  // stream is expected to be aborted whenever the fault proxy destroys it.
  if (url.includes('/stream')) return true;
  if (/favicon\.ico/i.test(url) || /favicon\.ico/i.test(text)) return true;
  if (flags.sse && url.includes('/api/events')) return true;
  // The explicit takeover flow intentionally asks for the lease, gets the
  // designed "listener busy" 409, then confirms takeover. Chromium logs that
  // rejected fetch as a resource error.
  if (flags.takeover && url.includes('/api/listener/claim') && /409/.test(text)) return true;
  if (
    flags.auth &&
    (location.url || '').includes('/api/') &&
    (/401/.test(text) || /ERR_ABORTED/.test(text))
  ) {
    return true;
  }
  if (flags.block && /Failed to load resource/i.test(text)) return true;
  if (flags.block && /ERR_CONNECTION_(REFUSED|RESET|CLOSED|ABORTED)/.test(text)) return true;
  if (flags.block && /503 \(Service Unavailable\)/.test(text)) return true;
  if (
    flags.restart &&
    (/Failed to load resource/i.test(text) ||
      /ERR_CONNECTION_|ERR_ABORTED|ERR_INCOMPLETE_CHUNKED_ENCODING/.test(text))
  ) {
    return true;
  }
  return false;
}

function watchPage(page) {
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (isExpectedNoise(message)) return;
    const location = typeof message.location === 'function' ? message.location() : {};
    browserErrors.push(`console: ${message.text()} (${location.url || 'no-url'})`);
  });
  page.on('pageerror', (error) => {
    browserErrors.push(`pageerror: ${error.message}`);
  });
  page.on('request', (request) => {
    let path = '';
    try {
      path = new URL(request.url()).pathname;
    } catch {
      path = request.url();
    }
    if (request.method() === 'GET' && path === '/api/events') {
      sseRequests.push({ at: Date.now() });
    }
    if (request.method() !== 'POST') return;
    posts.push({ path, at: Date.now(), body: request.postData() || '' });
  });
  page.on('response', (response) => {
    let path = '';
    try {
      path = new URL(response.url()).pathname;
    } catch {
      path = response.url();
    }
    if (path === '/api/events') {
      sseResponses.push({ at: Date.now(), status: response.status() });
    }
  });
  return page;
}

test.beforeEach(async () => {
  browserErrors = [];
  posts = [];
  sseRequests = [];
  sseResponses = [];
  flags = {};
  // Fail fast if the shared container disappeared (for example an external
  // cleanup removed it) instead of letting every test wait out its timeout.
  await expect
    .poll(
      async () => {
        try {
          const response = await fetch(`${base}/healthz`);
          return response.status;
        } catch {
          return 0;
        }
      },
      { timeout: 10_000, intervals: [250] },
    )
    .toBe(200);
});

test.afterEach(() => {
  expect(browserErrors, `unexpected browser errors:\n${browserErrors.join('\n')}`).toEqual([]);
});

// ---------------------------------------------------------------------------
// Helpers

async function api(page, path, options = {}) {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((cookie) => cookie.name === 'ra_control_csrf')?.value || '';
  const headers = {
    Origin: base,
    'X-Control-CSRF': csrf,
    ...(options.headers || {}),
  };
  if (options.data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await page.context().request.fetch(`${base}${path}`, {
    ...options,
    headers,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body, headers: response.headers() };
}

async function getState(page) {
  const response = await api(page, '/api/state');
  expect(response.status, 'GET /api/state').toBe(200);
  return response.body;
}

async function diag(page) {
  return page.evaluate(() => window.__raDiag);
}

async function login(page) {
  await page.goto(`${base}/login`);
  await page.locator('#token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.locator('#view-title')).toHaveText('Home');
  await expect(page.locator('#mini-player:visible, #view-player:visible')).toBeVisible();
}

// Force a known paused fixture track. The mock provider keeps playback state
// for the container lifetime, so every test starts from Track A.
async function resetPlayback(page, uri = TRACK_A_URI) {
  await api(page, '/api/pause', { method: 'POST', data: '{}' });
  await api(page, '/api/play-uri', { method: 'POST', data: JSON.stringify({ uri }) });
  await api(page, '/api/pause', { method: 'POST', data: '{}' });
  await expect
    .poll(async () => (await getState(page)).playing, { timeout: 10_000 })
    .toBe(false);
}

// Strict listener-lease setup: login, force pause, then let the page itself claim and
// press Play. A test must not pre-claim with the page's public listener id and
// then click Play: rotating a live lease requires its secret leaseId+generation
// (N5), so the page's own claim would be rejected as superseded.
async function startListening(page) {
  await login(page);
  await resetPlayback(page);
  await listenViaUiTakeover(page);
  return diag(page);
}

async function waitLive(page, timeout = LIVE_TIMEOUT) {
  await expect.poll(() => page.evaluate(() => window.__raDiag.audioLive), { timeout }).toBe(true);
}

function playPostsSince(index) {
  return posts.slice(index).filter((entry) => entry.path === '/api/play');
}

// Start listening on a device that may not own the lease. Mirrors the real
// takeover flow: pause the shared player, try Play, follow the busy notice and
// confirm takeover. Returns once the takeover was requested (audio may still
// need a restored media path before it can come live).
async function triggerUiTakeover(page) {
  flags.takeover = true;
  const mini = page.locator('#mini-playpause:visible, #playpause:visible');
  await expect(mini).toBeEnabled();
  if ((await mini.getAttribute('aria-label')) === 'Pause') {
    await mini.click();
    await expect(mini).toHaveAttribute('aria-label', 'Play');
    await expect.poll(async () => (await getState(page)).playing, { timeout: 10_000 }).toBe(false);
  }
  await mini.click();

  const notice = page.locator('#listener-notice');
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await page.evaluate(() => window.__raDiag.audioLive)) break;
    const visible = await notice.isVisible().catch(() => false);
    if (visible) {
      const text = (await notice.textContent()) || '';
      if (/another device/i.test(text)) {
        await page.locator('#listener-notice-action').click();
        await expect(page.locator('#takeover-dialog')).toBeVisible();
        await page.locator('#takeover-confirm').click();
        break;
      }
    }
    await page.waitForTimeout(300);
  }
}

async function listenViaUiTakeover(page) {
  await triggerUiTakeover(page);
  await waitLive(page, LIVE_TIMEOUT);
}

async function openPlayer(page) {
  if (!(await page.locator('#view-player').isVisible())) {
    await page.locator('#mini-expand').click();
  }
  await expect(page.locator('#view-player')).toBeVisible();
  if (page.viewportSize().width <= 850) {
    await expect(page.locator('#view-title')).toHaveText('Now Playing');
  } else {
    await expect(page.locator('#view-player')).toHaveAccessibleName('Now playing');
  }
}

async function sendIntent(page, path, version, source = 'user') {
  return api(page, path, {
    method: 'POST',
    data: JSON.stringify({ intent: { version, source } }),
  });
}

async function newWatchedContext(browser, viewport) {
  const context = await browser.newContext({ viewport });
  return context;
}

// ---------------------------------------------------------------------------
// R1: 3 s stream cut

test('R1 3s stream cut: reconnects without explicit play and rotates generation', async ({ page }) => {
  test.setTimeout(120_000);
  watchPage(page);
  const initial = await startListening(page);
  const restoreIndex = posts.length;

  const cutAt = Date.now();
  proxy.cutStream();
  await page.waitForTimeout(3000);
  proxy.restoreStream();
  const restoreAt = Date.now();

  await waitLive(page);
  const recovered = await diag(page);
  const state = await getState(page);

  expect(recovered.audioLive).toBe(true);
  expect(recovered.generation).toBeGreaterThan(initial.generation);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(playPostsSince(restoreIndex)).toEqual([]);
  console.log(
    `[R1] cut=${((restoreAt - cutAt) / 1000).toFixed(2)}s restore->live=${((Date.now() - restoreAt) / 1000).toFixed(2)}s ` +
      `gen ${initial.generation}->${recovered.generation} playing=${state.playing}`,
  );
});

// ---------------------------------------------------------------------------
// R2: 10 s stream cut (grace auto-pause, bounded auto-resume)

test('R2 10s stream cut: auto-pauses after grace and auto-resumes without page Play', async ({ page }) => {
  test.setTimeout(150_000);
  watchPage(page);
  const initial = await startListening(page);
  const restoreIndex = posts.length;

  proxy.cutStream();
  await page.waitForTimeout(7000);
  const paused = await getState(page);
  console.log(
    `[R2] after 7s cut playing=${paused.playing} listener=${paused.listener.state} ` +
      `pausedByRecovery=${paused.listener.pausedByRecovery} intent=${paused.intent.kind}`,
  );
  expect(paused.playing).toBe(false);
  expect(paused.listener.state).toBe('interrupted');
  expect(paused.listener.pausedByRecovery).toBe(true);
  expect(playPostsSince(restoreIndex)).toEqual([]);

  await page.waitForTimeout(3000);
  proxy.restoreStream();
  const restoreAt = Date.now();
  await waitLive(page);
  const resumed = await getState(page);
  expect(resumed.playing).toBe(true);
  expect(resumed.listener.state).toBe('active');
  expect(playPostsSince(restoreIndex)).toEqual([]);
  const recovered = await diag(page);
  expect(recovered.generation).toBeGreaterThan(initial.generation);
  console.log(
    `[R2] restore->live=${((Date.now() - restoreAt) / 1000).toFixed(2)}s playing=${resumed.playing} ` +
      `pagePlayPosts=${playPostsSince(restoreIndex).length}`,
  );
});

// ---------------------------------------------------------------------------
// R3: 29 s stream cut. The server recovery deadline is 30 s from the detected
// disconnect; the browser tightens its retries in the final 4 s and a resumable
// claim grants a single-use 2 s attach grace, so a restore just before the
// deadline must still auto-resume.
test('R3 29s stream cut: auto-resumes inside the 30s recovery window', async ({ page }) => {
  test.setTimeout(180_000);
  watchPage(page);
  await startListening(page);
  const restoreIndex = posts.length;

  const cutAt = Date.now();
  proxy.cutStream();
  await page.waitForTimeout(29_000);
  const beforeRestore = await getState(page);
  const beforeDiag = await diag(page);
  proxy.restoreStream();
  const restoreAt = Date.now();
  const restoreAfterCut = (restoreAt - cutAt) / 1000;
  console.log(
    `[R3] before restore +${restoreAfterCut.toFixed(2)}s playing=${beforeRestore.playing} ` +
      `listener=${beforeRestore.listener.state} gap=${Math.round(beforeDiag.recoveryGapMs)}ms ` +
      `deadline=${beforeRestore.listener.recoveryDeadline}`,
  );
  await expect
    .poll(async () => (await diag(page)).audioLive, { timeout: 20_000 })
    .toBe(true);
  const state = await getState(page);
  const recovered = await diag(page);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(playPostsSince(restoreIndex)).toEqual([]);
  const claimTimes = posts
    .filter((entry) => entry.path === '/api/listener/claim' && entry.at >= cutAt)
    .map((entry) => `${((entry.at - cutAt) / 1000).toFixed(1)}s`);
  console.log(
    `[R3] restore->live=${((Date.now() - restoreAt) / 1000).toFixed(2)}s playing=${state.playing} ` +
      `listener=${state.listener.state} gap=${Math.round(recovered.recoveryGapMs)}ms ` +
      `claimCadence=[${claimTimes.join(', ')}]`,
  );
});

// ---------------------------------------------------------------------------
// R4: 31 s stream cut (window expired, explicit Play required)

test('R4 31s stream cut: no auto-resume, explicit Play resumes', async ({ page }) => {
  test.setTimeout(180_000);
  watchPage(page);
  await startListening(page);
  const restoreIndex = posts.length;

  proxy.cutStream();
  await page.waitForTimeout(31_000);
  const expired = await getState(page);
  console.log(
    `[R4] after 31s playing=${expired.playing} listener=${expired.listener.state} ` +
      `requiresExplicitPlay=${expired.listener.requiresExplicitPlay} intent=${expired.intent.kind}`,
  );
  expect(expired.playing).toBe(false);
  expect(expired.listener.state).toBe('expired');
  expect(expired.listener.requiresExplicitPlay).toBe(true);

  proxy.restoreStream();
  await page.waitForTimeout(5000);
  expect((await diag(page)).audioLive).toBe(false);
  await expect(page.locator('#audio-state')).toContainText(/Connection lost/i);
  expect(playPostsSince(restoreIndex)).toEqual([]);

  const mini = page.locator('#mini-playpause:visible, #playpause:visible');
  await expect(mini).toHaveAttribute('aria-label', 'Play');
  await mini.click();
  await waitLive(page);
  const resumed = await getState(page);
  expect(resumed.playing).toBe(true);
  expect(resumed.listener.state).toBe('active');
  console.log(`[R4] explicit Play -> live playing=${resumed.playing} listener=${resumed.listener.state}`);
});

// ---------------------------------------------------------------------------
// R5: 60 s stream cut

test('R5 60s stream cut: no auto-resume, explicit Play resumes', async ({ page }) => {
  test.setTimeout(240_000);
  watchPage(page);
  await startListening(page);
  const restoreIndex = posts.length;

  proxy.cutStream();
  await page.waitForTimeout(60_000);
  const expired = await getState(page);
  expect(expired.playing).toBe(false);
  expect(expired.listener.state).toBe('expired');
  expect(expired.listener.requiresExplicitPlay).toBe(true);

  proxy.restoreStream();
  await page.waitForTimeout(5000);
  expect((await diag(page)).audioLive).toBe(false);
  expect(playPostsSince(restoreIndex)).toEqual([]);
  await expect(page.locator('#audio-state')).toContainText(/Connection lost/i);

  await page.locator('#mini-playpause:visible, #playpause:visible').click();
  await waitLive(page);
  const resumed = await getState(page);
  expect(resumed.playing).toBe(true);
  expect(resumed.listener.state).toBe('active');
  console.log(`[R5] after 60s explicit Play -> live playing=${resumed.playing}`);
});

// ---------------------------------------------------------------------------
// R6: offline pause (all requests blocked, socket cut)

test('R6 offline pause: audio discarded immediately, intent synced on unblock', async ({ page }) => {
  test.setTimeout(120_000);
  watchPage(page);
  await startListening(page);
  flags.block = true;

  proxy.blockAll();
  await page.locator('#mini-playpause:visible, #playpause:visible').click();
  await expect(page.locator('#audio-state')).toContainText(/Paused .*syncing/i);
  const local = await diag(page);
  expect(local.audioWanted).toBe(false);
  expect(local.audioLive).toBe(false);
  expect(local.pendingPause).not.toBeNull();
  const media = await page.evaluate(() => {
    const audio = document.querySelector('audio');
    return {
      paused: audio ? audio.paused : true,
      src: audio ? audio.getAttribute('src') : 'missing',
    };
  });
  expect(media.paused).toBe(true);
  expect(media.src).toBeNull();

  proxy.unblock();
  await expect
    .poll(
      async () => {
        const state = await getState(page);
        return state.playing === false && state.intent.kind === 'pause';
      },
      { timeout: 25_000 },
    )
    .toBe(true);
  await expect
    .poll(async () => (await diag(page)).pendingPause, { timeout: 20_000 })
    .toBeNull();
  await expect(page.locator('#audio-state')).toHaveText('Paused');

  await page.waitForTimeout(3000);
  const settled = await getState(page);
  const after = await diag(page);
  expect(settled.playing).toBe(false);
  expect(settled.intent.kind).toBe('pause');
  expect(settled.intent.source).toBe('user');
  expect(after.audioLive).toBe(false);
  console.log(
    `[R6] synced intent=${settled.intent.kind}/${settled.intent.source} v=${settled.intent.version} ` +
      `playing=${settled.playing} pendingPause=${JSON.stringify(after.pendingPause)}`,
  );
});

// ---------------------------------------------------------------------------
// R7: offline pause then explicit Play

test('R7 offline pause then explicit Play: playback and audio return', async ({ page }) => {
  test.setTimeout(120_000);
  watchPage(page);
  await startListening(page);
  flags.block = true;

  proxy.blockAll();
  await page.locator('#mini-playpause:visible, #playpause:visible').click();
  await expect(page.locator('#audio-state')).toContainText(/Paused .*syncing/i);
  proxy.unblock();
  await expect
    .poll(async () => (await diag(page)).pendingPause, { timeout: 25_000 })
    .toBeNull();
  await expect(page.locator('#audio-state')).toHaveText('Paused');

  const mini = page.locator('#mini-playpause:visible, #playpause:visible');
  await expect(mini).toHaveAttribute('aria-label', 'Play');
  await mini.click();
  await waitLive(page);
  const state = await getState(page);
  expect(state.playing).toBe(true);
  expect(state.intent.kind).toBe('play');
  const recovered = await diag(page);
  expect(recovered.pendingPause).toBeNull();
  expect(recovered.audioLive).toBe(true);
  console.log(`[R7] explicit play after offline pause live=${recovered.audioLive} playing=${state.playing}`);
});

// ---------------------------------------------------------------------------
// R8: manual pause during recovery wins over auto-resume

test('R8 manual pause during recovery: newer pause intent blocks auto-resume', async ({ page }) => {
  test.setTimeout(150_000);
  watchPage(page);
  await startListening(page);

  proxy.cutStream();
  await expect
    .poll(async () => (await getState(page)).listener.state, { timeout: 15_000 })
    .toBe('interrupted');
  const paused = await getState(page);
  expect(paused.playing).toBe(false);

  const version = Number(paused.intent.version) + 1;
  const manual = await sendIntent(page, '/api/pause', version, 'user');
  expect(manual.status).toBe(200);
  console.log(`[R8] manual pause v=${version} while interrupted; restoring`);

  proxy.restoreStream();
  await page.waitForTimeout(10_000);
  const after = await getState(page);
  const diagAfter = await diag(page);
  expect(after.playing).toBe(false);
  expect(after.intent.kind).toBe('pause');
  expect(after.intent.version).toBeGreaterThanOrEqual(version);
  expect(diagAfter.audioLive).toBe(false);
  console.log(
    `[R8] 10s after restore playing=${after.playing} intent=${after.intent.kind} ` +
      `v=${after.intent.version} listener=${after.listener.state} live=${diagAfter.audioLive}`,
  );
});

// ---------------------------------------------------------------------------
// R9: repeated 3 s interruptions

test('R9 repeated interruptions: three 3s cuts recover with monotonic generations', async ({ page }) => {
  test.setTimeout(180_000);
  watchPage(page);
  let previous = (await startListening(page)).generation;

  for (let cycle = 1; cycle <= 3; cycle += 1) {
    proxy.cutStream();
    await page.waitForTimeout(3000);
    proxy.restoreStream();
    await waitLive(page);
    const recovered = await diag(page);
    const state = await getState(page);
    expect(recovered.superseded).toBe(false);
    expect(recovered.generation).toBeGreaterThan(previous);
    expect(state.playing).toBe(true);
    console.log(
      `[R9] cycle ${cycle}: gen ${previous}->${recovered.generation} playing=${state.playing} ` +
        `live=${recovered.audioLive}`,
    );
    previous = recovered.generation;
  }
});

// ---------------------------------------------------------------------------
// R10: stale connection callbacks after takeover

test('R10 stale callbacks: B takeover keeps playing; A superseded and old lease 409', async ({ browser }) => {
  test.setTimeout(180_000);
  const contextA = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageA = watchPage(await contextA.newPage());
  await startListening(pageA);
  const aOwner = await diag(pageA);
  const aLeaseHeaders = {
    'X-Listener-Lease': aOwner.leaseId,
    'X-Listener-Generation': String(aOwner.generation),
  };

  const contextB = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageB = watchPage(await contextB.newPage());
  await login(pageB);
  await listenViaUiTakeover(pageB);
  const bOwner = await diag(pageB);
  expect(bOwner.listenerId).not.toBe(aOwner.listenerId);

  await pageA.waitForTimeout(7500);
  const state = await getState(pageB);
  const aAfter = await diag(pageA);
  const bAfterWait = await diag(pageB);
  console.log(
    `[R10] +7.5s playing=${state.playing} listener=${state.listener.state}/` +
      `${String(state.listener.listenerId).slice(0, 12)} intent=${state.intent.kind}/${state.intent.version} ` +
      `B audioLive=${bAfterWait.audioLive} A superseded=${aAfter.superseded}`,
  );
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(state.listener.listenerId).toBe(bOwner.listenerId);
  expect(state.listener.held).toBe(true);
  expect(aAfter.superseded).toBe(true);
  expect(aAfter.audioLive).toBe(false);
  await expect(pageA.locator('#audio-state')).toContainText(/moved to another device/i);

  const stale = await api(pageA, '/api/pause', {
    method: 'POST',
    headers: aLeaseHeaders,
    data: JSON.stringify({ intent: { version: Number(state.intent.version) + 1, source: 'user' } }),
  });
  expect(stale.status).toBe(409);
  expect(stale.body?.error).toBe('listener superseded');
  console.log(
    `[R10] owner=${state.listener.listenerId.slice(0, 12)} playing=${state.playing} held=${state.listener.held} ` +
      `A superseded=${aAfter.superseded} staleCmd=${stale.status}`,
  );

  await contextB.close();
  await contextA.close();
});

// ---------------------------------------------------------------------------
// R11: simultaneous recovery retries and takeover

test('R11 takeover during A recovery: B owns audio, A stays superseded', async ({ browser }) => {
  test.setTimeout(180_000);
  const contextA = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageA = watchPage(await contextA.newPage());
  await startListening(pageA);
  const aOwner = await diag(pageA);

  const contextB = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageB = watchPage(await contextB.newPage());
  await login(pageB);

  proxy.cutStream();
  await pageA.waitForTimeout(1500);
  await triggerUiTakeover(pageB);
  proxy.restoreStream();
  await waitLive(pageB, LIVE_TIMEOUT);

  const bOwner = await diag(pageB);
  await pageA.waitForTimeout(5000);
  const state = await getState(pageB);
  const aAfter = await diag(pageA);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(state.listener.listenerId).toBe(bOwner.listenerId);
  expect(state.listener.listenerId).not.toBe(aOwner.listenerId);
  expect(aAfter.superseded).toBe(true);
  expect(bOwner.audioLive).toBe(true);

  const stale = await api(pageA, '/api/pause', {
    method: 'POST',
    headers: {
      'X-Listener-Lease': aOwner.leaseId,
      'X-Listener-Generation': String(aOwner.generation),
    },
    data: JSON.stringify({ intent: { version: Number(state.intent.version) + 1, source: 'user' } }),
  });
  expect(stale.status).toBe(409);
  console.log(
    `[R11] B live=${bOwner.audioLive} owner=${state.listener.listenerId.slice(0, 12)} ` +
      `A superseded=${aAfter.superseded} recoveryAttempts=${aAfter.recoveryAttempts}`,
  );

  await contextB.close();
  await contextA.close();
});

// ---------------------------------------------------------------------------
// R12: two control devices, one listener

test('R12 two control devices: B controls by intent ordering, A re-claims and plays', async ({ browser }) => {
  test.setTimeout(240_000);
  const contextA = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageA = watchPage(await contextA.newPage());
  await startListening(pageA);
  const aOwner = await diag(pageA);

  const contextB = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageB = watchPage(await contextB.newPage());
  await login(pageB);

  const before = await getState(pageA);
  expect(before.listener.listenerId).toBe(aOwner.listenerId);
  expect(before.listener.held).toBe(true);
  expect((await diag(pageB)).leaseId).toBe('');

  const unleased = await pageB.context().request.get(`${base}/stream?ts=${Date.now()}`, {
    headers: { Origin: base },
  });
  expect(unleased.status()).toBe(409);
  console.log(`[R12] B unleased /stream -> ${unleased.status()}`);

  const pauseVersion = Number(before.intent.version) + 1;
  const paused = await sendIntent(pageB, '/api/pause', pauseVersion, 'user');
  expect(paused.status).toBe(200);
  await expect
    .poll(async () => {
      const state = await getState(pageA);
      return `${state.playing}:${state.intent.kind}:${state.intent.version}`;
    }, { timeout: 15_000 })
    .toBe(`false:pause:${pauseVersion}`);
  await expect.poll(() => pageA.evaluate(() => window.__raDiag.audioLive), { timeout: 15_000 }).toBe(false);
  await expect(pageA.locator('#audio-state')).toHaveText('Paused');

  // N1: a remote explicit play intent makes the lease holder re-claim and start
  // audio without the control-only device ever taking the lease.
  const playVersion = pauseVersion + 1;
  const played = await sendIntent(pageB, '/api/play', playVersion, 'user');
  expect(played.status).toBe(200);
  await expect
    .poll(async () => {
      const state = await getState(pageA);
      return `${state.playing}:${state.intent.kind}:${state.intent.version}`;
    }, { timeout: 15_000 })
    .toBe(`true:play:${playVersion}`);
  await expect.poll(() => pageA.evaluate(() => window.__raDiag.audioLive), { timeout: 15_000 }).toBe(true);
  await expect(pageA.locator('#mini-playpause:visible, #playpause:visible')).toHaveAttribute('aria-label', 'Pause');
  const aResumed = await diag(pageA);
  expect(aResumed.generation).toBeGreaterThan(aOwner.generation);

  // N1/N4: a play-uri from B records a play intent; A re-claims again and starts
  // audio on the new fixture track, while B still holds no lease.
  const pauseAgainVersion = playVersion + 1;
  await sendIntent(pageB, '/api/pause', pauseAgainVersion, 'user');
  await expect.poll(() => pageA.evaluate(() => window.__raDiag.audioLive), { timeout: 15_000 }).toBe(false);
  const changed = await api(pageB, '/api/play-uri', {
    method: 'POST',
    data: JSON.stringify({ uri: TRACK_B_URI }),
  });
  expect(changed.status).toBe(200);
  await expect
    .poll(async () => (await getState(pageA)).intent.kind, { timeout: 15_000 })
    .toBe('play');
  await expect.poll(() => pageA.evaluate(() => window.__raDiag.audioLive), { timeout: 20_000 }).toBe(true);
  await expect(pageA.locator('#mini-title')).toHaveText(TRACK_B, { timeout: 30_000 });

  const after = await getState(pageA);
  const bAfter = await diag(pageB);
  expect(after.playing).toBe(true);
  expect(after.listener.listenerId).toBe(aOwner.listenerId);
  expect(bAfter.leaseId).toBe('');
  console.log(
    `[R12] B pause v=${pauseVersion} -> A stopped; B play v=${playVersion} -> A live ` +
      `gen ${aOwner.generation}->${aResumed.generation}; B pause v=${pauseAgainVersion} -> ` +
      `B play-uri ${TRACK_B} -> A live title=${after.track.title} intent=${after.intent.kind} ` +
      `owner=${after.listener.listenerId.slice(0, 12)} Blease=${JSON.stringify(bAfter.leaseId)}`,
  );

  await contextB.close();
  await contextA.close();
});

// ---------------------------------------------------------------------------
// R13: browser close and reopen. Closing a visible, playing page releases the
// lease and pauses Spotify once; the reopened device starts with an explicit
// Play (or the normal takeover flow if another lease still exists).

test('R13 browser close/reopen: pagehide releases and pauses, new context plays', async ({ browser }) => {
  test.setTimeout(180_000);
  const contextA = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
  const pageA = watchPage(await contextA.newPage());
  await startListening(pageA);
  const aOwner = await diag(pageA);

  await pageA.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  // Keep the document alive beyond the first reconnect delay. A late
  // stream error must not cause the exiting page to reclaim the lease.
  await pageA.waitForTimeout(3000);
  await contextA.close();

  const contextB = await newWatchedContext(browser, DESKTOP_VIEWPORT);
  const pageB = watchPage(await contextB.newPage());
  await login(pageB);
  await expect
    .poll(async () => (await getState(pageB)).playing, { timeout: 15_000 })
    .toBe(false);
  const released = await getState(pageB);
  expect(released.listener.state).toBe('none');
  expect(released.listener.listenerId || '').toBe('');
  console.log(
    `[R13] after pagehide: listener=${released.listener.state} playing=${released.playing} ` +
      `intent=${released.intent.kind}`,
  );

  await listenViaUiTakeover(pageB);
  const bOwner = await diag(pageB);
  const state = await getState(pageB);
  expect(bOwner.listenerId).not.toBe(aOwner.listenerId);
  expect(bOwner.audioLive).toBe(true);
  expect(state.playing).toBe(true);
  expect(state.listener.listenerId).toBe(bOwner.listenerId);
  expect(state.listener.held).toBe(true);
  console.log(
    `[R13] B live=${bOwner.audioLive} currentTime=${bOwner.audioCurrentTime.toFixed(2)} ` +
      `owner=${state.listener.listenerId.slice(0, 12)}`,
  );

  await contextB.close();
});

// ---------------------------------------------------------------------------
// R14: SSE disconnect/reconnect while audio stays up. The fault proxy rejects
// reconnects with 503, which is a fatal EventSource failure; the browser now
// detects readyState CLOSED and recreates the EventSource after 3-5 s, so the
// connection and its authoritative first snapshot must recover.
test('R14 SSE cut 12s: audio keeps advancing, SSE recovers with a fresh snapshot', async ({ page }) => {
  test.setTimeout(150_000);
  watchPage(page);
  await startListening(page);
  flags.sse = true;
  const before = await diag(page);
  const liveStatus = page.locator('#live-status');

  const cutAt = Date.now();
  proxy.cutSSE();
  await expect.poll(() => page.evaluate(() => window.__raDiag.sseState), { timeout: 8000 }).toBe('error');
  await expect(liveStatus).toBeVisible();
  await expect(liveStatus).toContainText(/Live updates reconnecting/i);
  const t1 = (await diag(page)).audioCurrentTime;
  await page.waitForTimeout(6000);
  const t2 = (await diag(page)).audioCurrentTime;
  expect(t2 - t1).toBeGreaterThan(4.0);

  await page.waitForTimeout(6000);
  proxy.restoreSSE();
  const restoreAt = Date.now();
  await expect.poll(() => page.evaluate(() => window.__raDiag.sseState), { timeout: 20_000 }).toBe('open');
  await expect(liveStatus).toBeHidden();
  const after = await diag(page);
  expect(after.audioLive).toBe(true);
  expect(after.sseEvents).toBeGreaterThan(before.sseEvents);
  expect(after.lastEventId).not.toBe(before.lastEventId);
  expect(sseRequests.some((entry) => entry.at >= restoreAt)).toBe(true);
  const state = await getState(page);
  expect(state.listener.state).toBe('active');
  const duringCut = sseRequests.filter((entry) => entry.at < restoreAt).length;
  const afterRestore = sseRequests.filter((entry) => entry.at >= restoreAt).length;
  const statuses = sseResponses.map((entry) => entry.status).join(',');
  console.log(
    `[R14] audio ${t1.toFixed(2)}->${t2.toFixed(2)} while SSE down; sseState=${after.sseState} ` +
      `requestsDuringCut=${duringCut} afterRestore=${afterRestore} statuses=[${statuses}] ` +
      `sseEvents=${before.sseEvents}->${after.sseEvents} lastEventId=${before.lastEventId}->${after.lastEventId}`,
  );
});

// Supporting coverage for R14: an SSE outage must never interrupt audio. The
// reconnect leg is covered by the (fixme) R14 case above.
test('R14a SSE loss for 12s does not interrupt audio', async ({ page }) => {
  test.setTimeout(120_000);
  watchPage(page);
  await startListening(page);
  flags.sse = true;
  const liveStatus = page.locator('#live-status');

  proxy.cutSSE();
  await expect.poll(() => page.evaluate(() => window.__raDiag.sseState), { timeout: 8000 }).toBe('error');
  await expect(liveStatus).toBeVisible();
  await expect(liveStatus).toContainText(/Live updates reconnecting/i);
  const t1 = (await diag(page)).audioCurrentTime;
  await page.waitForTimeout(6000);
  const t2 = (await diag(page)).audioCurrentTime;
  expect(t2 - t1).toBeGreaterThan(4.0);
  await page.waitForTimeout(6000);
  const after = await diag(page);
  expect(after.audioLive).toBe(true);
  expect(after.sseState).toBe('error');
  console.log(`[R14a] audio kept advancing ${t1.toFixed(2)}->${t2.toFixed(2)} with sseState=error`);

  proxy.restoreSSE();
});

// ---------------------------------------------------------------------------
// R15: track change during stream loss

test('R15 track change during loss: title becomes B and a fresh timeline starts', async ({ page }) => {
  test.setTimeout(150_000);
  watchPage(page);
  await startListening(page);
  await expect(page.locator('#mini-title')).toHaveText(TRACK_A);

  proxy.cutStream();
  await page.waitForTimeout(1500);
  const changed = await api(page, '/api/play-uri', {
    method: 'POST',
    data: JSON.stringify({ uri: TRACK_B_URI }),
  });
  expect(changed.status).toBe(200);
  await page.waitForTimeout(6500);
  proxy.restoreStream();

  await expect(page.locator('#mini-title')).toHaveText(TRACK_B, { timeout: 30000 });
  await waitLive(page);
  await page.waitForTimeout(1000);
  const recovered = await diag(page);
  const state = await getState(page);
  expect(state.track.title).toBe(TRACK_B);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(recovered.trackKey).toContain(TRACK_B_URI);
  expect(recovered.audioCurrentTime).toBeLessThan(5);
  console.log(
    `[R15] title=${state.track.title} currentTime=${recovered.audioCurrentTime.toFixed(2)} ` +
      `trackKey=${recovered.trackKey} gen=${recovered.generation}`,
  );
});

// ---------------------------------------------------------------------------
// R16: seek/progress sync and frozen position during loss

test('R16 seek/progress: displayed position tracks 1x and freezes while cut', async ({ page }) => {
  test.setTimeout(120_000);
  watchPage(page);
  await startListening(page);
  await openPlayer(page);

  const state = await getState(page);
  expect(state.track.durationMs).toBeGreaterThan(0);
  const target = Math.round(state.track.durationMs * 0.6);

  const seek = page.locator('#seek');
  await expect(seek).toBeEnabled();
  await seek.fill(String(target));
  await expect
    .poll(async () => Math.abs((await getState(page)).positionMs - target), { timeout: 10_000 })
    .toBeLessThanOrEqual(3000);
  await page.waitForTimeout(1000);
  const displayed = (await diag(page)).displayedPositionMs;
  expect(Math.abs(displayed - target)).toBeLessThanOrEqual(3000);

  const t1 = (await diag(page)).displayedPositionMs;
  await page.waitForTimeout(3000);
  const t2diag = await diag(page);
  const t2state = await getState(page);
  const t2 = t2diag.displayedPositionMs;
  console.log(
    `[R16] progress window t1=${t1.toFixed(0)} t2=${t2.toFixed(0)} audioT=${t2diag.audioCurrentTime.toFixed(2)} ` +
      `anchorPos=${t2diag.serverPositionMs} serverPos=${t2state.positionMs} playing=${t2state.playing} ` +
      `intent=${t2state.intent.kind} gen=${t2diag.generation}`,
  );
  expect(t2 - t1).toBeGreaterThan(2000);
  expect(t2 - t1).toBeLessThan(4500);

  proxy.cutStream();
  // Freeze only becomes the display contract once the reconnecting state is
  // confirmed; before that the server may still be transitioning to paused.
  await expect.poll(() => diag(page).then((d) => d.audioInterrupted), { timeout: 15_000 }).toBe(true);
  const frozen1 = (await diag(page)).displayedPositionMs;
  await page.waitForTimeout(3000);
  const frozen2 = (await diag(page)).displayedPositionMs;
  expect(Math.abs(frozen2 - frozen1)).toBeLessThanOrEqual(200);
  console.log(
    `[R16] target=${target} displayed=${displayed.toFixed(0)} 1x delta=${(t2 - t1).toFixed(0)}ms/3s ` +
      `frozen=${frozen1.toFixed(0)}->${frozen2.toFixed(0)}`,
  );

  proxy.restoreStream();
  await waitLive(page);
});

// ---------------------------------------------------------------------------
// R17: authentication expiry

test('R17 auth expiry: control command redirects to /login without uncaught errors', async ({ page }) => {
  test.setTimeout(90_000);
  watchPage(page);
  await startListening(page);
  flags.auth = true;

  await page.context().clearCookies();
  await page.locator('#mini-playpause:visible, #playpause:visible').click();
  await page.waitForURL((url) => url.pathname === '/login', { timeout: 10_000 });
  await expect(page.locator('#token')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  console.log(`[R17] redirected to ${new URL(page.url()).pathname}`);
});

// ---------------------------------------------------------------------------
// R18: stalled but open stream. A 7 s stall freezes the media timeline without
// closing sockets; the client watchdog must discard the media element, claim a
// new generation and start a fresh stream. Resuming the old response must not
// let its backlog jump the progress display backwards.

test('R18 stalled stream: watchdog starts a fresh generation and discards the backlog', async ({ page }) => {
  test.setTimeout(150_000);
  watchPage(page);
  await startListening(page);
  await expect
    .poll(() => page.evaluate(() => window.__raDiag.audioCurrentTime), { timeout: 10_000 })
    .toBeGreaterThan(0.5);
  const before = await diag(page);

  proxy.stallStream();
  const stallAt = Date.now();
  await expect
    .poll(
      async () => {
        const current = await diag(page);
        return current.generation > before.generation && current.audioLive;
      },
      { timeout: 25_000, intervals: [500] },
    )
    .toBe(true);
  const restarted = await diag(page);
  const state = await getState(page);
  expect(restarted.audioLive).toBe(true);
  expect(restarted.generation).toBeGreaterThan(before.generation);
  expect(restarted.audioSrc).not.toBe(before.audioSrc);
  expect(restarted.audioCurrentTime).toBeLessThan(5);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  console.log(
    `[R18] stall detected after ${((Date.now() - stallAt) / 1000).toFixed(2)}s; ` +
      `gen ${before.generation}->${restarted.generation} srcChanged=${restarted.audioSrc !== before.audioSrc} ` +
      `currentTime=${restarted.audioCurrentTime.toFixed(2)} playing=${state.playing}`,
  );

  const baseDisplay = restarted.displayedPositionMs;
  proxy.resumeStream();
  let minDisplay = baseDisplay;
  for (let sample = 0; sample < 16; sample += 1) {
    await page.waitForTimeout(250);
    const current = await diag(page);
    minDisplay = Math.min(minDisplay, current.displayedPositionMs);
  }
  expect(baseDisplay - minDisplay).toBeLessThanOrEqual(2000);
  const after = await diag(page);
  const finalState = await getState(page);
  expect(after.audioLive).toBe(true);
  expect(finalState.playing).toBe(true);
  console.log(
    `[R18] after resumeStream: live=${after.audioLive} playing=${finalState.playing} ` +
      `display ${baseDisplay.toFixed(0)}->${after.displayedPositionMs.toFixed(0)} ` +
      `maxBackJump=${Math.max(0, baseDisplay - minDisplay).toFixed(0)}ms`,
  );
});

// ---------------------------------------------------------------------------
// Mobile viewport spot checks: the same 3 s and 10 s recovery cases at 390x844.

test('R1 mobile 390x844: 3s stream cut reconnects without explicit Play', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: MOBILE_VIEWPORT });
  const page = watchPage(await context.newPage());
  const initial = await startListening(page);
  const restoreIndex = posts.length;

  proxy.cutStream();
  await page.waitForTimeout(3000);
  proxy.restoreStream();
  await waitLive(page);
  const state = await getState(page);
  const recovered = await diag(page);
  expect(state.playing).toBe(true);
  expect(recovered.generation).toBeGreaterThan(initial.generation);
  expect(playPostsSince(restoreIndex)).toEqual([]);
  console.log(`[R1-mobile] live=${recovered.audioLive} gen=${recovered.generation} viewport=390x844`);
  await context.close();
});

test('R2 mobile 390x844: 10s stream cut auto-pauses then auto-resumes', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({ viewport: MOBILE_VIEWPORT });
  const page = watchPage(await context.newPage());
  await startListening(page);
  const restoreIndex = posts.length;

  proxy.cutStream();
  await page.waitForTimeout(7000);
  const paused = await getState(page);
  expect(paused.playing).toBe(false);
  expect(paused.listener.state).toBe('interrupted');
  await page.waitForTimeout(3000);
  proxy.restoreStream();
  await waitLive(page);
  const resumed = await getState(page);
  expect(resumed.playing).toBe(true);
  expect(playPostsSince(restoreIndex)).toEqual([]);
  console.log(
    `[R2-mobile] paused=${paused.playing} resumed=${resumed.playing} ` +
      `pagePlayPosts=${playPostsSince(restoreIndex).length} viewport=390x844`,
  );
  await context.close();
});

// ---------------------------------------------------------------------------
// R19: server restart. Executed as the last test in the file because it
// restarts the shared container. The page reload must resync from the fresh
// server (SSE snapshot) and play a new stream, with no stale audio.

test('R19 server restart: reload resyncs SSE and plays fresh audio', async ({ page }) => {
  test.setTimeout(240_000);
  watchPage(page);
  await startListening(page);
  await expect
    .poll(() => page.evaluate(() => window.__raDiag.audioCurrentTime), { timeout: 10_000 })
    .toBeGreaterThan(0.5);
  const before = await diag(page);
  flags.sse = true;
  flags.restart = true;

  const restartAt = Date.now();
  execSync('docker restart rac-phase3', { stdio: 'pipe', timeout: 60_000 });
  await expect
    .poll(
      async () => {
        try {
          const response = await fetch(`${base}/healthz`);
          return response.status;
        } catch {
          return 0;
        }
      },
      { timeout: 60_000, intervals: [500] },
    )
    .toBe(200);
  console.log(`[R19] container healthy again after ${((Date.now() - restartAt) / 1000).toFixed(2)}s`);

  await page.reload({ waitUntil: 'domcontentloaded' });
  if (new URL(page.url()).pathname === '/login') {
    await login(page);
  } else {
    await expect(page.locator('#view-title')).toHaveText('Home');
  }
  await expect.poll(() => page.evaluate(() => window.__raDiag.sseState), { timeout: 20_000 }).toBe('open');
  const restored = await diag(page);
  if (restored.leaseId) {
    // A restored lease is validated against the new server on the first
    // snapshot; wait for that claim to land before pressing Play.
    await expect
      .poll(
        async () => {
          const current = await diag(page);
          const state = await getState(page);
          return Boolean(current.leaseId) && state.listener.listenerId === current.listenerId &&
            state.listener.state === 'active';
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  }
  await expect.poll(async () => (await getState(page)).playing, { timeout: 15_000 }).toBe(false);

  await resetPlayback(page);
  const mini = page.locator('#mini-playpause:visible, #playpause:visible');
  await expect(mini).toHaveAttribute('aria-label', 'Play');
  await mini.click();
  await waitLive(page);

  const state = await getState(page);
  const after = await diag(page);
  expect(state.playing).toBe(true);
  expect(state.listener.state).toBe('active');
  expect(after.audioLive).toBe(true);
  expect(after.sseState).toBe('open');
  expect(after.sseEvents).toBeGreaterThan(0);
  expect(after.lastEventId).not.toBe('');
  expect(after.audioSrc).not.toBe(before.audioSrc);
  expect(after.audioCurrentTime).toBeLessThan(5);
  await expect(page.locator('#mini-title')).toHaveText(state.track.title);
  console.log(
    `[R19] reload sse=${after.sseState} events=${after.sseEvents} lastEventId=${after.lastEventId} ` +
      `gen=${before.generation}->${after.generation} srcChanged=${after.audioSrc !== before.audioSrc} ` +
      `currentTime=${after.audioCurrentTime.toFixed(2)} playing=${state.playing} title=${state.track.title}`,
  );
});
