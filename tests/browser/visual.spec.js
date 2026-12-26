// Visual and functional validation of the tabbed control UI at the requested
// mobile (390x844) and desktop (1440x900) viewports.
//
// Every state that cannot be produced by the deterministic mock provider is
// rendered with Playwright route interception, so this suite never needs a
// Spotify account, a live QR code or the live 8090 stack.
//
// Screenshots are written to tests/browser/artifacts/overnight/ (ignored by
// git) and attached to the Playwright report.
const path = require('path');
const fs = require('fs');
const { test, expect } = require('@playwright/test');

const CONTROL_TOKEN =
  process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';

const MOCK_TRACK_ONE = 'Mock Track One';
const MOCK_TRACK_TWO = 'Mock Track Two';
const MOCK_ARTIST = 'Mock Artist';
const MOCK_ALBUM = 'Mock Album';

const DISCOVERY_TRACK_A = 'Discovery Track A';
const DISCOVERY_TRACK_B = 'Discovery Track B';
const DISCOVERY_TRACK_C = 'Discovery Track C';

const CONTROL_CAPS = {
  play: true,
  pause: true,
  next: true,
  previous: true,
  seek: true,
  volume: true,
  repeat: true,
};

const NO_CAPS = {
  play: false,
  pause: false,
  next: false,
  previous: false,
  seek: false,
  volume: false,
  repeat: false,
};

// 1x1 transparent PNG: a fixture, never a live Spotify pairing code.
const LOGIN_QR_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const ARTIFACT_DIR = path.join(__dirname, 'artifacts', 'overnight');
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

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
  return false;
}

test.beforeEach(async ({ page }) => {
  browserErrors = [];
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

async function capture(page, testInfo, name, options = {}) {
  const file = path.join(ARTIFACT_DIR, `${name}-${testInfo.project.name}.png`);
  await page.evaluate(() =>
    document.fonts && document.fonts.ready ? document.fonts.ready : undefined,
  );
  await page.waitForTimeout(120);
  await page.screenshot({
    path: file,
    fullPage: Boolean(options.fullPage),
    animations: 'disabled',
  });
  await testInfo.attach(name, { path: file, contentType: 'image/png' });
  return file;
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

async function getState(page) {
  const response = await page.request.get('/api/state');
  expect(response.ok()).toBeTruthy();
  return response.json();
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
      if (!(await page.locator('#view-player').isVisible())) await openPlayer(page);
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
  if (page.viewportSize().width <= 850) {
    await expect(page.locator('#view-title')).toHaveText('Now Playing');
  } else {
    await expect(page.locator('#view-player')).toHaveAccessibleName('Now playing');
  }
}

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

function stoppedPayload() {
  return basePayload({
    available: false,
    connection: 'disconnected',
    playing: false,
    playback: 'stopped',
    positionMs: 0,
    volume: 0,
    repeat: 'none',
    capabilities: { ...NO_CAPS },
    track: {
      title: '',
      artist: '',
      album: '',
      artworkUrl: '',
      durationMs: 0,
      trackId: '',
    },
    lifecycle: { state: 'stopped', idleTimeoutMs: 1_800_000 },
  });
}

function startingPayload() {
  return basePayload({
    ...stoppedPayload(),
    playback: 'starting',
    lifecycle: { state: 'starting', idleTimeoutMs: 1_800_000 },
  });
}

function loginRequiredPayload() {
  return basePayload({
    available: true,
    connection: 'connected',
    playing: false,
    playback: 'login_required',
    positionMs: 0,
    volume: 0,
    capabilities: { ...NO_CAPS },
    track: {
      title: 'Stale Track Title',
      artist: 'Stale Artist',
      album: 'Stale Album',
      artworkUrl: '',
      durationMs: 0,
      trackId: 'mock:track:stale',
    },
    lifecycle: { state: 'ready', idleTimeoutMs: 1_800_000 },
  });
}

async function useState(page, payload) {
  await page.route('**/api/state', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    }),
  );
}

async function computedColor(page, selector) {
  return page
    .locator(selector)
    .evaluate((node) => getComputedStyle(node).color);
}

async function expectNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `${label} has horizontal overflow`).toBeLessThanOrEqual(1);
}

async function expectTabbarInViewport(page) {
  const viewport = page.viewportSize();
  const bar = page.locator('.tabbar');
  await expect(bar).toBeVisible();
  const barBox = await bar.boundingBox();
  expect(barBox).not.toBeNull();
  expect(barBox.x).toBeGreaterThanOrEqual(-1);
  expect(barBox.x + barBox.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(viewport.height + 1);
  expect(barBox.height).toBeGreaterThanOrEqual(44);

  const tabs = page.locator('.tab');
  await expect(tabs).toHaveCount(3);
  for (let i = 0; i < 3; i += 1) {
    const box = await tabs.nth(i).boundingBox();
    expect(box, `tab ${i} has no box`).not.toBeNull();
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(barBox.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(barBox.x + barBox.width + 1);
  }
}

// The fixed mini-player must not cover the last piece of scrollable content.
async function expectContentClearsMiniPlayer(page) {
  const mini = page.locator('#mini-player');
  if (!(await mini.isVisible())) return;
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await page.waitForTimeout(120);
  const miniBox = await mini.boundingBox();
  expect(miniBox).not.toBeNull();

  const view = page.locator('.view:visible').first();
  const candidates = view.locator(
    '.track-row, .media-card, .queue-current-card, .empty-state, .status-line',
  );
  const count = await candidates.count();
  let lastBox = null;
  for (let i = count - 1; i >= 0; i -= 1) {
    const node = candidates.nth(i);
    if (await node.isVisible()) {
      lastBox = await node.boundingBox();
      break;
    }
  }
  if (lastBox) {
    expect(
      lastBox.y + lastBox.height,
      'last content row is covered by the mini player',
    ).toBeLessThanOrEqual(miniBox.y + 2);
  }
}

// The Balanced player has no legacy footer; its bottom volume row must remain
// visible, in viewport and not covered by the tab bar or mini player.
async function expectPlayerBottomClear(page) {
  const bottom = page.locator('#view-player .volume-row');
  await bottom.scrollIntoViewIfNeeded();
  await expect(bottom).toBeInViewport({ ratio: 0.95 });
  expect(await bottom.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
}

async function expectPlayerControlsClear(page) {
  const viewport = page.viewportSize();
  for (const id of ['#repeat', '#previous', '#playpause', '#next', '#mute']) {
    const control = page.locator(id);
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box, `${id} has no box`).not.toBeNull();
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(40);
    expect(box.x).toBeGreaterThanOrEqual(-1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  }

  const previous = await page.locator('#previous').boundingBox();
  const playpause = await page.locator('#playpause').boundingBox();
  const next = await page.locator('#next').boundingBox();
  const intersects = (a, b) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  expect(intersects(previous, playpause)).toBe(false);
  expect(intersects(playpause, next)).toBe(false);

  const controls = await page.locator('#controls').boundingBox();
  const volume = await page.locator('.volume-row').boundingBox();
  expect(controls.y + controls.height).toBeLessThanOrEqual(volume.y + 1);

  await expect(page.locator('#volume')).toBeVisible();
  await expect(page.locator('#seek')).toBeVisible();
}

// ---------------------------------------------------------------------------
// Login surfaces

test('control token login form is usable without clipping', async ({
  page,
}, testInfo) => {
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Control access' })).toBeVisible();
  await expect(page.locator('#token')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

  const form = page.locator('.card');
  const box = await form.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1);

  await expectNoHorizontalOverflow(page, 'login form');
  await capture(page, testInfo, 'login-control-form');
});

// ---------------------------------------------------------------------------
// Main tabs

test('home shows shortcuts, discovery and the mini player', async ({
  page,
}, testInfo) => {
  await login(page);

  await expect(page.locator('.shortcut-grid .shortcut')).toHaveCount(4);
  await expect(page.locator('#home-recent .row-title')).toHaveText([
    DISCOVERY_TRACK_A,
    DISCOVERY_TRACK_B,
    DISCOVERY_TRACK_C,
  ]);
  await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
  await expect(page.locator(page.viewportSize().width <= 850 ? '#mini-playpause' : '#playpause')).toBeVisible();

  await expectTabbarInViewport(page);
  await expectNoHorizontalOverflow(page, 'home');

  // Capture the top of the view before scrolling to check the bottom.
  await capture(page, testInfo, 'home');
  await expectContentClearsMiniPlayer(page);
  await capture(page, testInfo, 'home-bottom');
  if (page.viewportSize().width <= 850) {
    const scroll = await page.evaluate(() => window.scrollY);
    await page.locator('#mini-expand').click();
    await page.locator('#player-back').click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scroll);
  }
  await expect(page.locator('.spotlight')).toHaveCount(0);
  await page.locator('#home-playlists .media-card').first().click();
  await expect(page.locator('#playlist-dialog')).toBeVisible();
});

test('search renders loading, empty, results, no-results and error states', async ({
  page,
}, testInfo) => {
  await login(page);
  await showTab(page, 'search');

  const input = page.locator('#search-input');

  await expect(page.getByRole('heading', { name: 'Browse playlists' })).toBeVisible();
  await expect(page.locator('#search-empty')).toBeHidden();
  await capture(page, testInfo, 'search-browse');

  // Loading state: hold the search response long enough to capture it.
  await page.route(/\/api\/search\?/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await input.fill('fixture');
  await expect(page.locator('#search-status')).toContainText('Searching');
  await capture(page, testInfo, 'search-loading');

  await expect(page.locator('#search-results .result-section')).toHaveCount(4);
  await page.unroute(/\/api\/search\?/);
  await expect(page.locator('#search-results .result-section h3')).toHaveText([
    'Tracks',
    'Artists',
    'Albums',
    'Playlists',
  ]);
  await expectNoHorizontalOverflow(page, 'search results');
  await capture(page, testInfo, 'search-results');
  await expectContentClearsMiniPlayer(page);
  await capture(page, testInfo, 'search-results-bottom');

  // No-results state.
  const noResultsResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/api/search?') && res.url().includes('zzzznomatch'),
  );
  await input.fill('zzzznomatch');
  await noResultsResponse;
  await expect(page.locator('#search-empty')).toContainText('No results for');
  await capture(page, testInfo, 'search-no-results');

  // Rate-limited/error state.
  const rateResponse = page.waitForResponse(
    (res) => res.url().includes('/api/search?') && res.url().includes('ratelimit'),
  );
  await input.fill('ratelimit');
  expect((await rateResponse).status()).toBe(429);
  await expect(page.locator('#search-status')).toContainText(
    /Too many requests\./,
  );
  await expect(
    page.locator('#search-status').getByRole('button', { name: 'Retry' }),
  ).toBeVisible();
  await capture(page, testInfo, 'search-error');
});

test('library renders liked songs and playlists', async ({ page }, testInfo) => {
  await login(page);
  await showTab(page, 'library');
  // Library opens on Playlists; select the Liked songs tab for this check.
  await page.locator('#library-liked').click();
  await expect(page.locator('#library-liked')).toHaveAttribute('aria-selected', 'true');

  await expect(page.locator('#library-list .row-title')).toHaveText([
    DISCOVERY_TRACK_A,
    DISCOVERY_TRACK_B,
    DISCOVERY_TRACK_C,
  ]);
  await expectTabbarInViewport(page);
  await expectNoHorizontalOverflow(page, 'library liked');
  await capture(page, testInfo, 'library-liked');
  await expectContentClearsMiniPlayer(page);

  await page.locator('#library-playlists').click();
  await expect(page.locator('#library-list .media-card')).toHaveCount(2);
  await expect(
    page.locator('#library-list .media-card .card-title'),
  ).toHaveText(['Fixture Playlist One', 'Fixture Playlist Two']);
  await expect(page.locator('#library-liked')).toHaveAttribute(
    'aria-selected',
    'false',
  );
  await expect(page.locator('#library-playlists')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectNoHorizontalOverflow(page, 'library playlists');
  await capture(page, testInfo, 'library-playlists');
  await expectContentClearsMiniPlayer(page);
});

test('queue shows the current item, next up and queued entries', async ({
  page,
}, testInfo) => {
  await login(page);
  await showTab(page, 'queue');

  await expect(page.locator('#queue-current .row-title')).toHaveText(
    /Discovery Track [ABC]/,
  );
  await expect(page.locator('#queue-next .row-title').first()).toBeVisible();
  await expect(page.locator('#queue-empty')).toBeHidden();

  await expectNoHorizontalOverflow(page, 'queue');
  await capture(page, testInfo, 'queue');
  await expectContentClearsMiniPlayer(page);
  await capture(page, testInfo, 'queue-bottom');
});

// ---------------------------------------------------------------------------
// Player

test('mini player and full player render without clipped controls', async ({
  page,
}, testInfo) => {
  await login(page);
  // Freeze the playback snapshot so another test's mock play action cannot
  // change the track between login and the player assertion.
  await useState(page, basePayload({ playing: true, playback: 'playing' }));
  await page.reload();
  await expect(page.locator('#mini-title')).toHaveText(MOCK_TRACK_ONE);
  await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
  await capture(page, testInfo, 'mini-player');

  await openPlayer(page);
  await expect(page.locator('#mini-player')).toBeHidden();
  await expect(page.locator('#track-title')).toHaveText(MOCK_TRACK_ONE);
  await expect(page.locator('#artwork-fallback')).toBeVisible();
  await expect(page.locator('#artwork-image')).toBeHidden();
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'connected',
  );
  await expect(page.locator('.tab')).toHaveCount(3);
  await expect(page.locator('.tab[aria-current="page"]')).toHaveCount(page.viewportSize().width <= 850 ? 0 : 1);

  await expectPlayerControlsClear(page);
  await expectTabbarInViewport(page);
  await expectNoHorizontalOverflow(page, 'player');
  await capture(page, testInfo, 'player');
  await expectPlayerBottomClear(page);
  await capture(page, testInfo, 'player-bottom');

  if (page.viewportSize().width <= 850) await page.locator('#player-back').click();
  await expect(page.locator('#view-home')).toBeVisible();
  await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
});

test('long track metadata wraps and clips instead of overflowing', async ({
  page,
}, testInfo) => {
  await login(page);
  const longText = 'W'.repeat(180);
  await useState(
    page,
    basePayload({
      playing: true,
      playback: 'playing',
      track: {
        title: longText,
        artist: longText,
        album: longText,
        artworkUrl: '',
        durationMs: 200_000,
        trackId: 'mock:track:long',
      },
    }),
  );
  await page.reload();
  await expect(page.locator('#mini-title')).toHaveText(longText);
  const title = page.locator(page.viewportSize().width <= 850 ? '#mini-title' : '#track-title');
  await expect(title).toBeVisible();
  expect(await title.evaluate(node => node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight)).toBe(true);
  await expectNoHorizontalOverflow(page, 'long metadata home');
  await capture(page, testInfo, 'long-metadata-home');
  await expectContentClearsMiniPlayer(page);
  await capture(page, testInfo, 'long-metadata-home-bottom');

  await openPlayer(page);
  await expect(page.locator('#track-title')).toHaveText(longText);
  await expect(page.locator('#track-artist')).toHaveText(longText);
  await expectNoHorizontalOverflow(page, 'long metadata player');
  await expectPlayerControlsClear(page);
  await capture(page, testInfo, 'long-metadata-player');
  await expectPlayerBottomClear(page);
  await capture(page, testInfo, 'long-metadata-player-bottom');
});

test('missing artwork falls back cleanly in the mini and full player', async ({
  page,
}, testInfo) => {
  await login(page);
  await useState(
    page,
    basePayload({
      playing: false,
      playback: 'idle',
      track: {
        title: MOCK_TRACK_TWO,
        artist: MOCK_ARTIST,
        album: 'Mock Album Two',
        artworkUrl: '',
        durationMs: 180_000,
        trackId: 'mock:track:2',
      },
    }),
  );
  await page.reload();
  await expect(page.locator('#mini-title')).toHaveText(MOCK_TRACK_TWO);
  await expect(page.locator('#mini-artwork-fallback:visible, #artwork-fallback:visible')).toBeVisible();
  await expect(page.locator('#mini-artwork')).toBeHidden();
  await capture(page, testInfo, 'missing-artwork-mini');

  await openPlayer(page);
  await expect(page.locator('#artwork-fallback')).toBeVisible();
  await expect(page.locator('#artwork-fallback')).toContainText('Album artwork');
  await expect(page.locator('#artwork-image')).toBeHidden();
  await expectNoHorizontalOverflow(page, 'missing artwork player');
  await capture(page, testInfo, 'missing-artwork-player');
});

// ---------------------------------------------------------------------------
// Failure and lifecycle states

test('provider unavailable disables transport and explains the state', async ({
  page,
}, testInfo) => {
  await login(page);
  await useState(
    page,
    basePayload({
      available: false,
      connection: 'disconnected',
      playing: false,
      playback: 'unavailable',
      track: {},
      positionMs: 0,
      volume: 0,
      capabilities: { ...NO_CAPS },
      lifecycle: { state: 'unavailable', idleTimeoutMs: 1_800_000 },
    }),
  );
  await page.reload();

  await expect(page.locator('#connection-text')).toHaveText('Spotify unavailable');
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'disconnected',
  );
  expect(await computedColor(page, '#connection-dot')).toBe(
    'rgb(255, 155, 143)',
  );
  await expect(page.locator('#mini-playpause')).toBeDisabled();
  await expect(page.locator('#mini-next')).toBeDisabled();
  await expectNoHorizontalOverflow(page, 'unavailable home');
  await capture(page, testInfo, 'unavailable-home');

  await openPlayer(page);
  await expect(page.locator('#track-title')).toHaveText('Spotify unavailable');
  await expect(page.locator('#track-artist')).toHaveText(
    'Start Spotify to control playback',
  );
  for (const id of [
    '#playpause',
    '#previous',
    '#next',
    '#repeat',
    '#mute',
    '#seek',
    '#volume',
  ]) {
    await expect(page.locator(id)).toBeDisabled();
  }
  await expectNoHorizontalOverflow(page, 'unavailable player');
  await capture(page, testInfo, 'unavailable-player');
  await expectPlayerBottomClear(page);
  await capture(page, testInfo, 'unavailable-player-bottom');
});

test('bridge-unavailable discovery degrades without breaking playback', async ({
  page,
}, testInfo) => {
  await login(page);

  await page.route('**/api/home', (route) =>
    route.fulfill({
      json: {
        available: false,
        error: 'Discovery is unavailable. Basic playback still works.',
      },
    }),
  );
  await page.evaluate(() => document.getElementById('refresh-current')?.click());
  await expect(page.locator('#home-status')).toContainText(
    'Discovery is unavailable',
  );
  await expect(page.locator('#home-status').getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
  await expectNoHorizontalOverflow(page, 'home bridge unavailable');
  await capture(page, testInfo, 'bridge-unavailable-home');

  await showTab(page, 'search');
  await page.route(/\/api\/search\?/, (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'discovery bridge is not configured' }),
    }),
  );
  const response = page.waitForResponse((res) => res.url().includes('/api/search?'));
  await page.locator('#search-input').fill('fixture');
  expect((await response).status()).toBe(503);
  // The deliberate 503 is logged by Chromium as a resource error; it is the
  // expected fixture response for this test, not a UI regression.
  await page.waitForTimeout(150);
  browserErrors = browserErrors.filter((message) => !/503/.test(message));
  await expect(page.locator('#search-status')).toContainText(
    'Discovery is unavailable. Basic playback still works.',
  );
  await expect(
    page.locator('#search-status').getByRole('button', { name: 'Retry' }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page, 'search bridge unavailable');
  await expectContentClearsMiniPlayer(page);
  await capture(page, testInfo, 'bridge-unavailable-search');
});

test('Spotify stopped and starting states are visually distinct', async ({
  page,
}, testInfo) => {
  await login(page);
  let payload = stoppedPayload();
  await page.route('**/api/state', (route) => route.fulfill({ json: payload }));
  await page.reload();
  await expect(page.locator('#home-status')).toContainText('Start Spotify to load your music.');
  await expect(
    page.locator('#home-status').getByRole('button', { name: 'Start Spotify' }),
  ).toBeVisible();
  await openPlayer(page);
  // Lifecycle controls and connection status live in the player menu.
  await page.locator('#player-menu').click();
  const menu = page.locator('#player-menu-panel');
  await expect(menu).toBeVisible();

  await expect(page.locator('#lifecycle-text')).toBeVisible();
  await expect(page.locator('#lifecycle-text')).toHaveText('Spotify stopped');
  await expect(page.locator('#lifecycle-start')).toBeVisible();
  await expect(page.locator('#lifecycle-stop')).toBeHidden();
  await expect(page.locator('#playpause')).toBeEnabled();
  await expect(page.locator('#next')).toBeDisabled();
  await expect(page.locator('#track-title')).toHaveText('Spotify stopped');
  await expect(page.locator('#connection-text')).toBeVisible();
  await expect(page.locator('#connection-text')).toHaveText('Spotify stopped');
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'disconnected',
  );
  expect(await computedColor(page, '#connection-dot')).toBe(
    'rgb(255, 155, 143)',
  );
  await expectNoHorizontalOverflow(page, 'stopped player');
  await capture(page, testInfo, 'spotify-stopped-player');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expectPlayerBottomClear(page);
  await capture(page, testInfo, 'spotify-stopped-player-bottom');

  payload = startingPayload();
  await page.reload();
  await openPlayer(page);
  await page.locator('#player-menu').click();
  await expect(menu).toBeVisible();
  await expect(page.locator('#lifecycle-text')).toBeVisible();
  await expect(page.locator('#lifecycle-text')).toHaveText(/Spotify starting/);
  await expect(page.locator('#lifecycle-start')).toBeHidden();
  await expect(page.locator('#lifecycle-stop')).toBeVisible();
  await expect(page.locator('#playpause')).toBeDisabled();
  await expect(page.locator('#track-title')).toHaveText(/Spotify starting/);
  await expect(page.locator('#connection-text')).toBeVisible();
  await expect(page.locator('#connection-text')).toHaveText(/Spotify starting/);
  await expect(page.locator('#connection-text')).not.toHaveText(
    'Spotify unavailable',
  );
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'starting',
  );
  expect(await computedColor(page, '#connection-dot')).toBe(
    'rgb(255, 194, 102)',
  );
  await expectNoHorizontalOverflow(page, 'starting player');
  await capture(page, testInfo, 'spotify-starting-player');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expectPlayerBottomClear(page);
  await capture(page, testInfo, 'spotify-starting-player-bottom');
});

test('login-required overlay uses only the mocked QR fixture', async ({
  page,
}, testInfo) => {
  await login(page);
  await useState(page, loginRequiredPayload());
  await page.route('**/api/login/qr', (route) =>
    route.fulfill({
      json: {
        image: LOGIN_QR_PNG,
        loginUrl: 'https://spotify.com/pair?code=TEST01',
        capturedAt: '2026-01-01T00:00:00Z',
      },
    }),
  );
  await page.reload();

  await expect(page.locator('#lifecycle-text')).toHaveText('Login required', {
    timeout: 10_000,
  });
  await expect(page.locator('#login-overlay')).not.toHaveAttribute('hidden', '');
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#login-qr')).toBeVisible();
  await expect(page.locator('#login-qr')).toHaveAttribute(
    'src',
    /^data:image\/png;base64,/,
  );
  await expect(page.locator('#login-link')).toHaveAttribute(
    'href',
    'https://spotify.com/pair?code=TEST01',
  );
  await expect(page.locator('#track-title')).toHaveText('Login required');
  await expect(page.locator('#mini-player')).toBeHidden();
  await expect(page.locator('#playpause')).toBeDisabled();

  const overlay = await page.locator('#login-overlay').boundingBox();
  const viewport = page.viewportSize();
  expect(overlay.x).toBeLessThanOrEqual(1);
  expect(overlay.y).toBeLessThanOrEqual(1);
  expect(overlay.width).toBeGreaterThanOrEqual(viewport.width - 1);
  expect(overlay.height).toBeGreaterThanOrEqual(viewport.height - 1);
  await expectNoHorizontalOverflow(page, 'login required overlay');
  await capture(page, testInfo, 'login-required-overlay');
});

// ---------------------------------------------------------------------------
// Navigation consistency

test('navigation, queue and responsive player preserve the session', async ({ page }) => {
  await login(page);
  for (const name of ['home', 'search', 'library']) {
    await showTab(page, name);
    await expect(page.locator(`.tab[data-tab="${name}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.tab[aria-current="page"]')).toHaveCount(1);
    await expectTabbarInViewport(page);
    await expectNoHorizontalOverflow(page, name);
  }
  await showTab(page, 'queue');
  await page.getByRole('button', { name: 'Close queue' }).click();
  await expect(page.locator('#view-library')).toBeVisible();
  for (const width of [851, 850]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('#view-player')).toBeVisible({ visible: width > 850 });
    await expect(page.locator('#mini-player')).toBeVisible({ visible: width <= 850 });
    await expect(page.locator('audio')).toHaveCount(1);
  }
  await openPlayer(page);
  await expect(page).toHaveURL(/#player$/);
  await page.locator('#player-back').click();
  await expect(page.locator('#view-library')).toBeVisible();
  await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
});

test('Home has no artwork hero while the player keeps artwork fallback on decode failure', async ({ page }) => {
  await login(page);
  await page.route('**/api/home', route => route.fulfill({ json: { available: true, playlists: [], recent: [] } }));
  const payload = basePayload();
  payload.track.artworkUrl = 'https://i.scdn.co/image/testcover';
  await useState(page, payload);
  let broken = false;
  await page.route(payload.track.artworkUrl, route => route.fulfill({
    contentType: 'image/svg+xml',
    body: broken ? 'invalid' : '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60"/></svg>',
  }));
  await page.reload();
  await expect(page.locator('#spotlight-art')).toHaveCount(0);
  await expect(page.locator('.spotlight')).toHaveCount(0);
  await openPlayer(page);
  await expect(page.locator('#artwork-image')).toBeVisible();
  broken = true;
  await page.reload();
  await openPlayer(page);
  await expect(page.locator('#artwork-image')).toHaveAttribute('src', payload.track.artworkUrl);
  await expect.poll(() => page.locator('#artwork-image').evaluate(img => img.complete)).toBe(true);
  await expect(page.locator('#artwork-image')).toBeHidden();
  await expect(page.locator('#artwork-fallback')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Touch player regressions

test.describe('touch player controls', () => {
  test.use({ hasTouch: true });

  test('queue sheet opens at content height and drags down to dismiss', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);
    await page.locator('#mini-expand').click();
    await page.locator('#player-menu').click();
    await page.locator('#player-queue').click();
    const sheet = page.locator('#view-queue');
    await expect(sheet).toHaveAttribute('data-presentation', 'sheet');
    await expect(page.locator('#queue-next .row-title').first()).toBeInViewport();
    const box = await sheet.boundingBox();
    expect(box.height).toBeGreaterThan(200);
    const client = await page.context().newCDPSession(page);
    for (let step = 0; step <= 10; step++) {
      await client.send('Input.dispatchTouchEvent', {
        type: step ? 'touchMove' : 'touchStart',
        touchPoints: [{ x: 170, y: box.y + 16 + step * box.height * .075 }],
      });
      // Let Chromium turn the touch stream into native scroll frames so the
      // sheet's scroll-snap driver sees a real drag, not a same-frame batch.
      await page.waitForTimeout(24);
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(sheet).toBeHidden();
    await expect(page.locator('#view-player')).toBeVisible();
  });

  test('mini player progress is a native element reflecting track position and duration', async ({
    page,
  }) => {
    // Exercise both the phone and the upper boundary of the compact layout.
    if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 900 });
    await login(page);
    await useState(
      page,
      basePayload({
        playing: false,
        playback: 'idle',
        positionMs: 42_000,
        track: {
          title: MOCK_TRACK_ONE,
          artist: MOCK_ARTIST,
          album: MOCK_ALBUM,
          artworkUrl: '',
          durationMs: 200_000,
          trackId: 'mock:track:progress',
        },
      }),
    );
    await page.reload();

    const progress = page.locator('#mini-progress');
    await expect(progress).toBeVisible();
    expect(await progress.evaluate((node) => node.tagName)).toBe('PROGRESS');
    await expect(progress).toHaveAttribute('max', '200000');
    await expect(progress).toHaveAttribute('value', '42000');
    await expect(progress).toHaveJSProperty('max', 200_000);
    await expect(progress).toHaveJSProperty('value', 42_000);
  });

  test('mini player horizontal swipes and control starts never skip or expand; swipe up expands', async ({
    page,
    context,
  }) => {
    // Exercise both the phone and the upper boundary of the compact layout.
    if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 900 });
    await login(page);
    const payload = basePayload({
      playing: true,
      playback: 'playing',
      positionMs: 42_000,
    });
    await useState(page, payload);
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
    await expect(page.locator('#mini-player')).toBeVisible();

    const client = await context.newCDPSession(page);
    const box = await page.locator('#mini-expand').boundingBox();
    expect(box).not.toBeNull();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const initialURL = page.url();
    const touch = (type, px, py) => client.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x: Math.round(px), y: Math.round(py) }],
    });

    // Horizontal swipes on the mini player are ignored: the compact player
    // only accepts swipe up, so tracks never skip and it never expands.
    for (const dx of [-90, 90]) {
      await touch('touchStart', x, y);
      await touch('touchMove', x + Math.sign(dx) * 30, y);
      await touch('touchMove', x + dx, y);
      await touch('touchEnd');
    }
    await page.waitForTimeout(150);
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
    await expect(page.locator('#view-player')).toBeHidden();
    await expect(page.locator('#view-home')).toBeVisible();
    await expect(page).toHaveURL(initialURL);

    // A swipe starting on a transport control is excluded from the gesture.
    for (const selector of ['#mini-playpause', '#mini-next', '#mini-queue']) {
      const control = await page.locator(selector).boundingBox();
      expect(control).not.toBeNull();
      const cx = control.x + control.width / 2;
      const cy = control.y + control.height / 2;
      await touch('touchStart', cx, cy);
      await touch('touchMove', cx, cy - 45);
      await touch('touchMove', cx, cy - 100);
      await touch('touchEnd');
    }
    await page.waitForTimeout(150);
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
    await expect(page.locator('#view-player')).toBeHidden();
    await expect(page.locator('#view-home')).toBeVisible();

    // Swiping up on the mini player expands without skipping.
    await touch('touchStart', x, y);
    await touch('touchMove', x, y - 50);
    await touch('touchMove', x, y - 110);
    await touch('touchEnd');
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('#view-title')).toHaveText('Now Playing');
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
  });

  test('horizontal swipes on the full player artwork invoke next and previous', async ({
    page,
    context,
  }) => {
    await login(page);
    const payload = basePayload({
      playing: true,
      playback: 'playing',
      positionMs: 42_000,
    });
    await useState(page, payload);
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
    const playerURL = page.url();

    const client = await context.newCDPSession(page);
    for (const [dx, endpoint] of [
      [-90, 'next'],
      [90, 'previous'],
    ]) {
      const box = await page.locator('#view-player .artwork').boundingBox();
      expect(box).not.toBeNull();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + Math.sign(dx) * 30, y }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + dx, y }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });

      if (endpoint === 'next') {
        await expect.poll(() => nextCalls).toBe(1);
      } else {
        await expect.poll(() => previousCalls).toBe(1);
      }
      await expect(page.locator('#controls')).toHaveAttribute('aria-busy', 'false');
      await expect(page.locator('#view-player')).toBeVisible();
      await expect(page.locator('#mini-player')).toBeHidden();
      await expect(page).toHaveURL(playerURL);
    }
  });

  test('downward swipe over full player artwork closes it at the top of the page', async ({
    page,
    context,
  }) => {
    // Exercise both the phone and the upper boundary of the compact layout.
    if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 900 });
    await login(page);
    await useState(
      page,
      basePayload({
        playing: true,
        playback: 'playing',
        positionMs: 42_000,
      }),
    );
    await page.reload();
    await openPlayer(page);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

    const client = await context.newCDPSession(page);
    const box = await page.locator('#view-player .artwork').boundingBox();
    expect(box).not.toBeNull();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + 30 }],
    });
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + 90 }],
    });
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });

    await expect(page.locator('#view-player')).toBeHidden();
    await expect(page.locator('#view-home')).toBeVisible();
    await expect(page.locator('#mini-player')).toBeVisible({ visible: page.viewportSize().width <= 850 });
    await expect(page).toHaveURL(/#home$/);
  });

  test('swipes over the seek and volume sliders do not trigger player gestures', async ({
    page,
    context,
  }) => {
    await login(page);
    const payload = basePayload({
      playing: true,
      playback: 'playing',
      positionMs: 42_000,
    });
    await useState(page, payload);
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
    await page.route('**/api/seek', (route) =>
      route.fulfill({ json: payload }),
    );
    await page.route('**/api/volume', (route) =>
      route.fulfill({ json: payload }),
    );
    await page.reload();
    await openPlayer(page);
    const playerURL = page.url();

    const client = await context.newCDPSession(page);
    for (const [selector, dx, dy] of [
      ['#seek', -90, 0],
      ['#seek', 90, 0],
      ['#seek', 0, 90],
      ['#volume', -90, 0],
      ['#volume', 90, 0],
      ['#volume', 0, 90],
    ]) {
      await page.evaluate((selector) => {
        if (selector === '#seek') window.scrollTo(0, 0);
        else window.scrollTo(0, document.documentElement.scrollHeight);
      }, selector);
      await page.waitForTimeout(50);
      const slider = page.locator(selector);
      const box = await slider.boundingBox();
      expect(box).not.toBeNull();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + dx * 0.4, y: y + dy * 0.4 }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + dx, y: y + dy }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await page.waitForTimeout(50);
      await expect(page.locator('#view-player')).toBeVisible();
      await expect(page).toHaveURL(playerURL);
    }

    await page.waitForTimeout(150);
    expect(nextCalls).toBe(0);
    expect(previousCalls).toBe(0);
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('#mini-player')).toBeHidden();
  });
});
