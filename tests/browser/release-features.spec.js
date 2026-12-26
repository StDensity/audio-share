// Focused browser-level validation of the 0.5.6 web player features.
//
// Requires the isolated control container documented in README-control.md:
//   npx playwright test -c playwright.release-features.config.js
//
// Every route fixture is deterministic and local. No live server, Spotify
// account, remote artwork host or successful audio decode is required.
const { test, expect } = require('@playwright/test');

const CONTROL_TOKEN =
  process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';

const MOCK_TRACK_ONE = 'Mock Track One';
const MOCK_ARTIST = 'Mock Artist';
const MOCK_ALBUM = 'Mock Album';
const DISCOVERY_TRACK_A = 'Discovery Track A';
const DISCOVERY_TRACK_A_URI = 'spotify:track:0000000000000000000001';

const CONTROL_CAPS = {
  play: true,
  pause: true,
  next: true,
  previous: true,
  seek: true,
  volume: true,
  repeat: true,
};

const COLOR_URL = 'https://i.scdn.co/image/release-palette-colorful';
const MONO_URL = 'https://i.scdn.co/image/release-palette-mono';

const COLOR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">' +
  '<rect width="60" height="30" fill="#d23723"/>' +
  '<rect y="30" width="60" height="30" fill="#1e5adc"/>' +
  '</svg>';
const MONO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">' +
  '<rect width="60" height="60" fill="#808080"/>' +
  '</svg>';

const FALLBACK_TOP = '#303133';
const FALLBACK_BOTTOM = '#1b1d1e';
const FALLBACK_ACCENT = '#d8f36a';
const FALLBACK_GLOW = '#646568';

let browserErrors = [];

function isExpectedBrowserNoise(message) {
  const text = message.text();
  const location = typeof message.location === 'function' ? message.location() : {};
  const url = location.url || '';
  if (url.includes('/stream')) return true;
  if (url.includes('/api/login/qr')) return true;
  if (/favicon\.ico/i.test(url) || /favicon\.ico/i.test(text)) return true;
  if (/Failed to load resource/i.test(text) && /ERR_ABORTED/i.test(text)) return true;
  if (/Failed to load resource/i.test(text) && /429/.test(text)) return true;
  if (/Failed to load resource/i.test(text) && /409/.test(text)) return true;
  return false;
}

test.beforeEach(async ({ page }) => {
  browserErrors = [];
  await page.addInitScript(() => {
    try {
      localStorage.setItem('ra_sse', 'off');
      window.__releaseVibrations = [];
      Object.defineProperty(navigator, 'vibrate', {
        configurable: true,
        value: (pattern) => {
          window.__releaseVibrations.push(pattern);
          return true;
        },
      });
    } catch {
      // Storage or navigator overrides are best-effort test hooks.
    }
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (isExpectedBrowserNoise(message)) return;
    browserErrors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    browserErrors.push(`pageerror: ${error.message}`);
  });
});

test.afterEach(() => {
  expect(
    browserErrors,
    `unexpected browser errors:\n${browserErrors.join('\n')}`,
  ).toEqual([]);
});

function basePayload(overrides = {}) {
  return {
    available: true,
    connection: 'connected',
    updatedAt: '2026-01-01T00:00:00Z',
    playing: false,
    playback: 'idle',
    track: {
      title: MOCK_TRACK_ONE,
      artist: MOCK_ARTIST,
      album: MOCK_ALBUM,
      artworkUrl: '',
      durationMs: 200_000,
      trackId: 'mock:track:1',
    },
    positionMs: 42_000,
    volume: 0.8,
    repeat: 'none',
    capabilities: { ...CONTROL_CAPS },
    stream: {
      container: 'ogg',
      codec: 'opus',
      bitrateKbps: 128,
      sampleRate: 48_000,
      channels: 2,
    },
    reconciled: true,
    lifecycle: { state: 'ready', idleTimeoutMs: 1_800_000 },
    ...overrides,
  };
}

function likedTrackPayload() {
  return basePayload({
    playing: true,
    playback: 'playing',
    track: {
      title: DISCOVERY_TRACK_A,
      artist: 'Mock Ensemble',
      album: 'Fixture Album',
      artworkUrl: '',
      durationMs: 210_000,
      trackId: DISCOVERY_TRACK_A_URI,
      uri: DISCOVERY_TRACK_A_URI,
    },
  });
}

async function login(page, token = CONTROL_TOKEN) {
  await page.goto('/login');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.locator('#view-title')).toHaveText('Home');
  await expect(page.locator('#view-home')).toBeVisible();
  await expect(page.locator('#home-recent .track-row').first()).toBeVisible();
}

async function claimListener(page) {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((cookie) => cookie.name === 'ra_control_csrf')?.value;
  const listenerId = await page.evaluate(() => {
    try {
      return window.__raDiag ? window.__raDiag.listenerId : null;
    } catch {
      return null;
    }
  });
  if (!csrf || !listenerId) return;
  await page.request.post('/api/listener/claim', {
    headers: { 'X-Control-CSRF': csrf, Origin: new URL(page.url()).origin },
    data: { listenerId, takeover: true, gapMs: 0 },
  });
}

async function showTab(page, name) {
  if (await page.locator('#view-queue').isVisible()) {
    const close = page.getByRole('button', { name: 'Close queue' });
    if (await close.isVisible().catch(() => false)) {
      await close.click({ timeout: 2_000 }).catch(() => {});
    }
    await expect(page.locator('#view-queue')).toBeHidden();
  }
  if (name === 'queue') {
    const directQueue = page
      .locator('#mini-player button:visible, #view-player button:visible')
      .and(page.getByRole('button', { name: /queue/i }));
    if (await directQueue.count()) {
      await directQueue.first().click();
    } else {
      if (!(await page.locator('#view-player').isVisible())) {
        await page.locator('#mini-expand').click();
      }
      await page.locator('#player-menu').click();
      await page.locator('#player-queue').click();
    }
  } else {
    await page.locator(`.tab[data-tab="${name}"]`).click();
  }
  await expect(page.locator(`#view-${name}`)).toBeVisible();
}

async function openPlayer(page) {
  if (!(await page.locator('#view-player').isVisible())) {
    await page.locator('#mini-expand').click();
  }
  await expect(page.locator('#view-player')).toBeVisible();
}

function releaseGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function touchPoint(x, y) {
  return [{ x: Math.round(x), y: Math.round(y) }];
}

async function touchStart(client, x, y) {
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: touchPoint(x, y),
  });
}

async function touchMove(client, x, y) {
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: touchPoint(x, y),
  });
}

async function touchEnd(client) {
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function tap(client, x, y, holdMs = 40) {
  await touchStart(client, x, y);
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  await touchEnd(client);
}

async function doubleTapArtwork(page, client) {
  const artwork = page.locator('#view-player .player-artwork-wrap');
  await artwork.scrollIntoViewIfNeeded();
  const box = await artwork.boundingBox();
  expect(box).not.toBeNull();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await tap(client, x, y);
  await new Promise((resolve) => setTimeout(resolve, 90));
  await tap(client, x, y);
}

async function paletteVars(page) {
  return page.evaluate(() => {
    const style = document.body.style;
    return {
      light: style.getPropertyValue('--light'),
      lightLow: style.getPropertyValue('--light-low'),
      accent: style.getPropertyValue('--art-accent'),
      top: style.getPropertyValue('--art-bg-top'),
      bottom: style.getPropertyValue('--art-bg-bottom'),
    };
  });
}

async function expectFallbackPalette(page) {
  await expect
    .poll(async () => {
      const vars = await paletteVars(page);
      return (
        vars.light === FALLBACK_GLOW &&
        vars.lightLow === FALLBACK_GLOW &&
        vars.accent === FALLBACK_ACCENT &&
        vars.top === FALLBACK_TOP &&
        vars.bottom === FALLBACK_BOTTOM
      );
    })
    .toBe(true);
}

function likedPostResponse(page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/track/liked',
  );
}

async function ensureUnliked(page) {
  const like = page.locator('#like');
  await expect(like).toBeEnabled();
  if ((await like.getAttribute('aria-label')) === 'Unlike') {
    const response = likedPostResponse(page);
    await like.click();
    expect((await response).ok()).toBeTruthy();
    await expect(like).toHaveAttribute('aria-label', 'Like');
  }
}

test.describe('player swipe gestures', () => {
  test('mini player only expands on swipe up; horizontal swipes and controls never skip or expand', async ({
    page,
  }) => {
    await login(page);
    const payload = basePayload({ playing: true, playback: 'playing', positionMs: 42_000 });
    await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
    let nextCalls = 0;
    let previousCalls = 0;
    await page.route('**/api/next', (route) => {
      nextCalls += 1;
      return route.fulfill({ json: payload });
    });
    await page.route('**/api/previous', (route) => {
      previousCalls += 1;
      return route.fulfill({ json: payload });
    });
    await page.reload();
    if (page.viewportSize().width > 850) {
      await page.setViewportSize({ width: 850, height: 900 });
    }
    const mini = page.locator('#mini-player');
    await expect(mini).toBeVisible();
    const homeUrl = page.url();
    const client = await page.context().newCDPSession(page);
    const box = await page.locator('#mini-expand').boundingBox();
    expect(box).not.toBeNull();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    // Left and right swipes on the mini player must not skip tracks or expand.
    for (const dx of [-96, 96]) {
      await touchStart(client, x, y);
      await touchMove(client, x + Math.sign(dx) * 30, y);
      await touchMove(client, x + dx, y);
      await touchEnd(client);
    }
    await page.waitForTimeout(200);
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
    await expect(page.locator('#view-player')).toBeHidden();
    await expect(page.locator('#view-home')).toBeVisible();
    await expect(page).toHaveURL(homeUrl);

    // A swipe that starts on a transport control is excluded from gestures.
    for (const selector of ['#mini-playpause', '#mini-next', '#mini-queue']) {
      const control = await page.locator(selector).boundingBox();
      expect(control).not.toBeNull();
      const cx = control.x + control.width / 2;
      const cy = control.y + control.height / 2;
      await touchStart(client, cx, cy);
      await touchMove(client, cx, cy - 40);
      await touchMove(client, cx, cy - 96);
      await touchEnd(client);
    }
    await page.waitForTimeout(200);
    await expect(page.locator('#view-player')).toBeHidden();
    await expect(page.locator('#view-home')).toBeVisible();

    // Swiping the mini player up expands it without skipping.
    await touchStart(client, x, y);
    await touchMove(client, x, y - 50);
    await touchMove(client, x, y - 110);
    await touchEnd(client);
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('#view-title')).toHaveText('Now Playing');
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
  });

  test('full player artwork swipes skip horizontally and dismiss downward only at the top', async ({
    page,
  }) => {
    await login(page);
    const payload = basePayload({ playing: true, playback: 'playing', positionMs: 42_000 });
    await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
    let nextCalls = 0;
    let previousCalls = 0;
    await page.route('**/api/next', (route) => {
      nextCalls += 1;
      return route.fulfill({ json: payload });
    });
    await page.route('**/api/previous', (route) => {
      previousCalls += 1;
      return route.fulfill({ json: payload });
    });
    await page.reload();
    await openPlayer(page);
    const client = await page.context().newCDPSession(page);
    const artwork = page.locator('#view-player .player-artwork-wrap');
    let box = await artwork.boundingBox();
    expect(box).not.toBeNull();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    await touchStart(client, x, y);
    await touchMove(client, x - 30, y);
    await touchMove(client, x - 100, y);
    await touchEnd(client);
    await expect.poll(() => nextCalls).toBe(1);

    await touchStart(client, x, y);
    await touchMove(client, x + 30, y);
    await touchMove(client, x + 100, y);
    await touchEnd(client);
    await expect.poll(() => previousCalls).toBe(1);

    // A vertical swipe when the player panel is already scrolled must not dismiss.
    const scrolled = await page.evaluate(() => {
      const panel = document.getElementById('view-player');
      if (!panel) return false;
      panel.scrollTop = 40;
      return panel.scrollTop > 0;
    });
    if (scrolled) {
      box = await artwork.boundingBox();
      expect(box).not.toBeNull();
      await touchStart(client, box.x + box.width / 2, box.y + box.height / 2);
      await touchMove(client, box.x + box.width / 2, box.y + box.height / 2 + 45);
      await touchMove(client, box.x + box.width / 2, box.y + box.height / 2 + 110);
      await touchEnd(client);
      await expect(page.locator('#view-player')).toBeVisible();
    }

    // At the top, the same downward swipe dismisses the mobile player.
    if (page.viewportSize().width <= 850) {
      await page.evaluate(() => {
        const panel = document.getElementById('view-player');
        if (panel) panel.scrollTop = 0;
        window.scrollTo(0, 0);
      });
      box = await artwork.boundingBox();
      await touchStart(client, box.x + box.width / 2, box.y + box.height / 2);
      await touchMove(client, box.x + box.width / 2, box.y + box.height / 2 + 45);
      await touchMove(client, box.x + box.width / 2, box.y + box.height / 2 + 110);
      await touchEnd(client);
      await expect(page.locator('#view-player')).toBeHidden();
      await expect(page.locator('#view-home')).toBeVisible();
    }
  });
});

test.describe('track row long press', () => {
  test('hold opens the action sheet, movement cancels it, and release/click-through cannot play or act', async ({
    page,
  }) => {
    await login(page);
    await claimListener(page);
    const playRequests = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/play-uri') {
        playRequests.push(request.postDataJSON());
      }
    });
    const row = page.locator('#home-recent .track-row').first();
    await expect(row.locator('.row-title')).toHaveText(DISCOVERY_TRACK_A);
    await row.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForTimeout(100);
    let box = await row.boundingBox();
    expect(box).not.toBeNull();
    let x = box.x + box.width * 0.4;
    let y = box.y + box.height / 2;
    const client = await page.context().newCDPSession(page);

    // Moving more than 8px during the hold cancels the pending action sheet.
    await touchStart(client, x, y);
    await page.waitForTimeout(100);
    await touchMove(client, x, y + 24);
    await page.waitForTimeout(560);
    await expect(page.locator('#track-sheet')).toBeHidden();
    await touchEnd(client);
    await page.waitForTimeout(150);
    expect(playRequests).toHaveLength(0);

    // Holding still opens the sheet with contextual actions.
    await row.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForTimeout(100);
    box = await row.boundingBox();
    expect(box).not.toBeNull();
    x = box.x + box.width * 0.4;
    y = box.y + box.height / 2;
    await touchStart(client, x, y);
    await page.waitForTimeout(540);
    const sheet = page.locator('#track-sheet');
    await expect(sheet).toBeVisible();
    await expect(page.locator('#sheet-name')).toHaveText(DISCOVERY_TRACK_A);
    const actions = page.locator('#sheet-actions');
    await expect(actions).toContainText('Play now');
    await expect(actions).toContainText('Add to queue');
    await expect(actions).toContainText('Go to artist');
    await expect(actions).toContainText('Go to album');

    // Releasing the finger and a delayed synthetic click-through must not act.
    await touchEnd(client);
    await page.waitForTimeout(120);
    await expect(sheet).toBeVisible();
    expect(playRequests).toHaveLength(0);
    await page.evaluate(() => {
      document.querySelector('#sheet-play')?.click();
      document.querySelector('#home-recent .track-row')?.click();
    });
    await page.waitForTimeout(150);
    await expect(sheet).toBeVisible();
    expect(playRequests).toHaveLength(0);
    await expect(page.locator('#home-recent .track-row').first()).toBeVisible();

    // A fresh intentional interaction clears the guard and performs the action once.
    const playResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/play-uri',
    );
    await page.locator('#sheet-play').click();
    expect((await playResponse).ok()).toBeTruthy();
    await expect.poll(() => playRequests.length).toBe(1);
    expect(playRequests[0]).toEqual({ uri: DISCOVERY_TRACK_A_URI });
    await expect(sheet).toBeHidden();
  });

  test('right-click, options button and keyboard alternatives open the same sheet', async ({
    page,
  }) => {
    await login(page);
    const row = page.locator('#home-recent .track-row').first();
    const sheet = page.locator('#track-sheet');
    await row.click({ button: 'right' });
    await expect(sheet).toBeVisible();
    await expect(page.locator('#sheet-name')).toHaveText(DISCOVERY_TRACK_A);
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toBeHidden();

    await row.getByRole('button', { name: 'Track options' }).click();
    await expect(sheet).toBeVisible();
    await expect(page.locator('#sheet-name')).toHaveText(DISCOVERY_TRACK_A);
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toBeHidden();

    await row.getByRole('button', { name: 'Track options' }).focus();
    await page.keyboard.press('Shift+F10');
    await expect(sheet).toBeVisible();
    await expect(page.locator('#sheet-name')).toHaveText(DISCOVERY_TRACK_A);
  });
});

test.describe('artwork double-tap like', () => {
  test('double-tap likes only after confirmation, never unlikes, and the heart button stays explicit', async ({
    page,
  }) => {
    await login(page);
    const payload = likedTrackPayload();
    await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
    await page.reload();
    await openPlayer(page);

    const like = page.locator('#like');
    // The mock bridge persists likes across tests, so normalize to unliked first.
    await ensureUnliked(page);
    const postBodies = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/track/liked'
      ) {
        postBodies.push(request.postDataJSON());
      }
    });

    const client = await page.context().newCDPSession(page);
    await doubleTapArtwork(page, client);
    await expect(like).toHaveAttribute('aria-label', 'Unlike');
    await expect(page.locator('#artwork-like-feedback')).toBeVisible();
    await expect(page.locator('#artwork-like-feedback svg')).toBeVisible();
    await expect(page.locator('#like-status')).toContainText('Added to Liked Songs');
    await expect.poll(() => postBodies.length).toBe(1);
    expect(postBodies[0]).toEqual({ uri: DISCOVERY_TRACK_A_URI, liked: true });
    const likedState = await page.request.get(
      `/api/track/liked?uri=${encodeURIComponent(DISCOVERY_TRACK_A_URI)}`,
    );
    expect(likedState.ok()).toBeTruthy();
    expect((await likedState.json()).liked).toBe(true);

    // The heart fades; a second double-tap must not send liked:false.
    await expect(page.locator('#artwork-like-feedback')).toHaveCount(0, { timeout: 3_000 });
    await doubleTapArtwork(page, client);
    await page.waitForTimeout(400);
    expect(postBodies).toHaveLength(1);
    await expect(like).toHaveAttribute('aria-label', 'Unlike');
    await expect(page.locator('#artwork-like-feedback')).toHaveCount(0);

    // The heart control itself remains the explicit unlike path.
    const explicitResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/track/liked',
    );
    await like.click();
    expect((await explicitResponse).ok()).toBeTruthy();
    await expect(like).toHaveAttribute('aria-label', 'Like');
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]).toEqual({ uri: DISCOVERY_TRACK_A_URI, liked: false });
  });
});

test.describe('artwork palette', () => {
  test('CORS artwork tints the player and monochrome or missing artwork restores the fallback', async ({
    page,
  }) => {
    await login(page);
    let payload = basePayload({
      playing: true,
      playback: 'playing',
      track: { ...basePayload().track, artworkUrl: COLOR_URL },
    });
    await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
    await page.route('https://i.scdn.co/image/release-palette-*', (route) => {
      const colorful = route.request().url().endsWith('release-palette-colorful');
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        },
        body: colorful ? COLOR_SVG : MONO_SVG,
      });
    });

    await page.reload();
    await openPlayer(page);
    await expect(page.locator('#artwork-image')).toBeVisible();
    await expect
      .poll(async () => {
        const vars = await paletteVars(page);
        return (
          vars.top !== '' &&
          vars.top !== FALLBACK_TOP &&
          vars.bottom !== FALLBACK_BOTTOM &&
          vars.accent !== FALLBACK_ACCENT &&
          vars.light !== FALLBACK_GLOW &&
          vars.lightLow !== FALLBACK_GLOW
        );
      })
      .toBe(true);
    let vars = await paletteVars(page);
    for (const value of Object.values(vars)) {
      expect(value).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(vars.top).not.toBe(FALLBACK_TOP);
    expect(vars.accent).not.toBe(FALLBACK_ACCENT);
    await page.waitForTimeout(700);
    const background = await page
      .locator('#view-player')
      .evaluate((node) => getComputedStyle(node).backgroundImage);
    expect(background).toContain('linear-gradient');
    expect(background).not.toContain('rgb(48, 49, 51)');

    // A mid-grey monochrome cover carries no hue and falls back to charcoal/lime.
    payload = basePayload({
      playing: true,
      playback: 'playing',
      track: { ...basePayload().track, artworkUrl: MONO_URL },
    });
    await page.reload();
    await openPlayer(page);
    await expect(page.locator('#artwork-image')).toBeVisible();
    await expectFallbackPalette(page);
    await page.waitForTimeout(700);
    const fallbackBackground = await page
      .locator('#view-player')
      .evaluate((node) => getComputedStyle(node).backgroundImage);
    expect(fallbackBackground).toContain('rgb(48, 49, 51)');

    // Missing artwork also keeps the fallback palette and the artwork fallback.
    payload = basePayload({
      playing: true,
      playback: 'playing',
      track: { ...basePayload().track, artworkUrl: '' },
    });
    await page.reload();
    await openPlayer(page);
    await expect(page.locator('#artwork-fallback')).toBeVisible();
    await expectFallbackPalette(page);
  });
});

test.describe('initial-load skeletons', () => {
  test('Home, Search, Library and Queue skeleton placeholders only cover the first missing payload', async ({
    page,
  }) => {
    const gates = { home: [], search: [], library: [], queue: [] };
    const requests = { home: 0, search: 0, library: 0, queue: 0 };
    const hold = (key, handler) =>
      page.route(`**/api/${key}*`, async (route) => {
        requests[key] += 1;
        const gate = gates[key].shift();
        if (gate) await gate.promise;
        await handler(route);
      });
    await hold('home', (route) => route.continue());
    await hold('search', (route) => route.continue());
    await hold('library', (route) => route.continue());
    await hold('queue', (route) => route.continue());

    // Home: the first payload is missing, so placeholders show with the status line.
    const homeGate = releaseGate();
    gates.home.push(homeGate);
    await page.goto('/login');
    await page.locator('#token').fill(CONTROL_TOKEN);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((url) => url.pathname === '/');
    await expect(page.locator('#home-skeleton')).toBeVisible();
    await expect(page.locator('#home-skeleton .skeleton-row')).toHaveCount(5);
    await expect(page.locator('#home-skeleton')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#home-status')).toContainText('Loading your music');
    await expect
      .poll(() =>
        page
          .locator('#home-skeleton .skeleton')
          .first()
          .evaluate((node) => getComputedStyle(node).animationName),
      )
      .toBe('skeleton-shimmer');
    homeGate.release();
    await expect(page.locator('#home-skeleton')).toHaveCount(0);
    await expect(page.locator('#home-recent .track-row').first()).toBeVisible();

    // A Home refresh with cached content keeps the rows instead of skeletons.
    const refreshGate = releaseGate();
    gates.home.push(refreshGate);
    await page.evaluate(() => document.getElementById('refresh-current')?.click());
    await expect.poll(() => requests.home).toBe(2);
    await expect(page.locator('#home-skeleton')).toHaveCount(0);
    await expect(page.locator('#home-recent .track-row').first()).toBeVisible();
    refreshGate.release();
    await expect(page.locator('#home-skeleton')).toHaveCount(0);

    // Library: the first open shows six card placeholders, then cached tabs stay instant.
    const libraryGate = releaseGate();
    gates.library.push(libraryGate);
    await showTab(page, 'library');
    await expect(page.locator('#library-skeleton')).toBeVisible();
    expect(requests.library).toBeGreaterThanOrEqual(1);
    await expect(page.locator('#library-skeleton .skeleton-card')).toHaveCount(6);
    await expect(page.locator('#library-skeleton')).toHaveAttribute('aria-hidden', 'true');
    libraryGate.release();
    await expect(page.locator('#library-skeleton')).toHaveCount(0);
    await expect(page.locator('#library-list .media-card')).toHaveCount(2);
    await page.locator('#library-liked').click();
    await expect(page.locator('#library-list .track-row').first()).toBeVisible();
    await expect(page.locator('#library-skeleton')).toHaveCount(0);

    // Queue: its first load shows rows and hides results until loaded.
    const queueGate = releaseGate();
    gates.queue.push(queueGate);
    await showTab(page, 'queue');
    await expect(page.locator('#queue-skeleton')).toBeVisible();
    await expect(page.locator('#queue-skeleton .skeleton-row')).toHaveCount(6);
    await expect(page.locator('#queue-skeleton')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#queue-current')).toHaveCount(0);
    queueGate.release();
    await expect(page.locator('#queue-skeleton')).toHaveCount(0);
    await expect(page.locator('#queue-current .row-title')).toHaveText(/Discovery Track [ABC]/);
    await page.getByRole('button', { name: 'Close queue' }).click();
    await expect(page.locator('#view-queue')).toBeHidden();

    // Search: first search shows a skeleton, a later query keeps prior results.
    await showTab(page, 'search');
    const searchGate = releaseGate();
    gates.search.push(searchGate);
    await page.locator('#search-input').fill('fixture');
    await expect.poll(() => requests.search).toBe(1);
    await expect(page.locator('#search-skeleton')).toBeVisible();
    await expect(page.locator('#search-skeleton .skeleton-row')).toHaveCount(5);
    await expect(page.locator('#search-skeleton')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#search-status')).toContainText('Searching');
    searchGate.release();
    await expect(page.locator('#search-skeleton')).toHaveCount(0);
    await expect(page.locator('#search-results .result-section')).toHaveCount(4);

    const secondSearchGate = releaseGate();
    gates.search.push(secondSearchGate);
    await page.locator('#search-input').fill('zzzznomatch');
    await expect.poll(() => requests.search).toBe(2);
    await expect(page.locator('#search-skeleton')).toHaveCount(0);
    await expect(page.locator('#search-results .result-section')).toHaveCount(4);
    secondSearchGate.release();
    await expect(page.locator('#search-empty')).toContainText('No results for');
    await expect(page.locator('#search-skeleton')).toHaveCount(0);
  });
});

test.describe('reduced motion', () => {
  test('reduced motion disables animations and playback-control haptics while normal motion keeps subtle cues', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await login(page);
    const payload = likedTrackPayload();
    await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
    const postBody = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/track/liked'
      ) {
        postBody.push(request.postDataJSON());
      }
    });
    await page.reload();
    await openPlayer(page);

    const reduceStyles = await page.evaluate(() => {
      const body = getComputedStyle(document.body);
      const player = getComputedStyle(document.getElementById('view-player'));
      return {
        bodyTransition: body.transitionDuration,
        playerAnimation: player.animationName,
      };
    });
    expect(
      reduceStyles.bodyTransition
        .split(',')
        .every((value) => Number.parseFloat(value) === 0),
      `body transition should be disabled: ${reduceStyles.bodyTransition}`,
    ).toBe(true);
    expect(reduceStyles.playerAnimation).toBe('none');

    // Unlike first, then double-tap to show the reduced-motion static heart.
    const like = page.locator('#like');
    await ensureUnliked(page);
    const client = await page.context().newCDPSession(page);
    await doubleTapArtwork(page, client);
    await expect(like).toHaveAttribute('aria-label', 'Unlike');
    await expect(page.locator('#artwork-like-feedback')).toBeVisible();
    const pulseAnimation = await page
      .locator('#artwork-like-feedback svg')
      .evaluate((node) => getComputedStyle(node).animationName);
    expect(pulseAnimation).toBe('none');

    // Trusted playback-control clicks do not vibrate under reduced motion.
    await page.locator('#mute').click();
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => window.__releaseVibrations)).toEqual([]);

    // Normal motion restores the heart animation and the subtle 8ms haptic cue.
    await expect(page.locator('#artwork-like-feedback')).toHaveCount(0, { timeout: 3_000 });
    const unlikeResponse = likedPostResponse(page);
    await like.click();
    expect((await unlikeResponse).ok()).toBeTruthy();
    await expect(like).toHaveAttribute('aria-label', 'Like');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await doubleTapArtwork(page, client);
    await expect(like).toHaveAttribute('aria-label', 'Unlike');
    await expect(page.locator('#artwork-like-feedback')).toBeVisible();
    const normalPulseAnimation = await page
      .locator('#artwork-like-feedback svg')
      .evaluate((node) => getComputedStyle(node).animationName);
    expect(normalPulseAnimation).toBe('artwork-like-pop');
    await page.locator('#mute').click();
    await expect
      .poll(() => page.evaluate(() => window.__releaseVibrations))
      .toEqual([8]);
  });
});
