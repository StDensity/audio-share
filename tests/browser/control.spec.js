// Browser tests for the tabbed mobile control app.
//
// Prerequisite: the control service is running with CONTROL_PROVIDER=mock and
// AUDIO_SOURCE=synthetic. The mock provider also serves deterministic discovery
// fixtures (Home, Search, Library, Queue), so no Spotify account is required.
// Start an isolated instance and run from tests/browser:
//   npx playwright test -c playwright.control.config.js
//
// These tests deliberately make no claims about real Spotify metadata, remote
// artwork hosts or audio decoding: the synthetic stream may not decode in
// headless Chromium, so playback state is asserted through the UI/API instead.
const { test, expect } = require('@playwright/test');

const CONTROL_TOKEN =
  process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';

// Mock playback provider (GET /api/state).
const MOCK_TRACK_ONE = 'Mock Track One';
const MOCK_TRACK_TWO = 'Mock Track Two';
const MOCK_ARTIST = 'Mock Artist';

// Mock discovery bridge (GET /api/home|search|library|queue).
const DISCOVERY_TRACK_A = 'Discovery Track A';
const DISCOVERY_TRACK_B = 'Discovery Track B';
const DISCOVERY_TRACK_C = 'Discovery Track C';
const DISCOVERY_TRACK_A_URI = 'spotify:track:0000000000000000000001';
const DISCOVERY_TRACK_C_URI = 'spotify:track:0000000000000000000003';
const FIXTURE_PLAYLIST_ONE_URI = 'spotify:playlist:0000000000000000000301';

const VIEW_TITLES = {
  home: 'Home',
  search: 'Search',
  library: 'Library',
  queue: 'Queue',
  player: 'Now Playing',
};

const CONTROL_CAPS = {
  play: true,
  pause: true,
  next: true,
  previous: true,
  seek: true,
  volume: true,
  repeat: true,
};

// 1x1 transparent PNG. The UI only displays the agent-provided image.
const LOGIN_QR_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let browserErrors = [];

// Media/resource failures are expected: the synthetic Ogg stream is retried by
// the page and may not decode in headless Chromium. They are not JS errors.
function isExpectedBrowserNoise(message) {
  const text = message.text();
  const location = typeof message.location === 'function' ? message.location() : {};
  const url = location.url || '';

  if (url.includes('/stream')) return true;
  if (url.includes('/api/login/qr')) return true;
  if (/favicon\.ico/i.test(url) || /favicon\.ico/i.test(text)) return true;
  if (/Failed to load resource/i.test(text) && /ERR_ABORTED/i.test(text)) {
    return true;
  }
  // `search 'ratelimit'` intentionally returns 429 so the UI can show its
  // retry message. Chromium logs the rejected fetch as a resource error.
  if (/Failed to load resource/i.test(text) && /429/.test(text)) return true;
  // A second browser context can race a listener claim and receive 409; the
  // UI handles it by taking over or retrying. It is an expected control-flow
  // response, not a page error.
  if (/Failed to load resource/i.test(text) && /409/.test(text)) return true;
  return false;
}

test.beforeEach(async ({ page }) => {
  browserErrors = [];
  // Legacy assertions mock /api/state and expect polling; force the documented
  // polling fallback. Dedicated SSE tests opt back in with their own init script.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('ra_sse', 'off');
    } catch {
      // Storage may be unavailable; polling still works.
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

// Sign in through the real form and wait until the Home tab has loaded its
// discovery snapshot.
async function login(page, token = CONTROL_TOKEN) {
  await page.goto('/login');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.locator('#view-title')).toHaveText('Home');
  await expect(page.locator('#view-home')).toBeVisible();
  await expect(page.locator('#home-recent .track-row').first()).toBeVisible();
  // Each Playwright context is a different browser profile, so it is a new
  // listening device. The listener-lease protocol requires an explicit takeover; take it here so
  // the legacy per-test playback assertions start from a clean owner.
  await claimListenerForTest(page);
}

async function claimListenerForTest(page) {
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
  const origin = new URL(page.url()).origin;
  await page.request.post('/api/listener/claim', {
    headers: { 'X-Control-CSRF': csrf, Origin: origin },
    data: { listenerId, takeover: true, gapMs: 0 },
  });
}

async function getState(page) {
  const response = await page.request.get('/api/state');
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function showTab(page, name) {
  if (await page.locator('#view-queue').isVisible()) {
    await page.getByRole('button', { name: 'Close queue' }).click();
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
  await expect(page.locator('#view-title')).toHaveText(VIEW_TITLES[name]);
}

// The full player is opened from the persistent mini player, not a tab.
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

// The mock playback provider keeps its state for the lifetime of the control
// service, so tests running in the second project may start on any track. Walk
// backwards until the first mock track is current.
async function ensureFirstTrack(page) {
  await openPlayer(page);
  const title = page.locator('#track-title');
  await expect(title).toBeVisible();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = ((await title.textContent()) || '').trim();
    if (current === MOCK_TRACK_ONE) return;
    await page.locator('#previous').click();
    await expect(title).not.toHaveText(current);
  }
  await expect(title).toHaveText(MOCK_TRACK_ONE);
}

async function ensurePaused(page) {
  await openPlayer(page);
  const playpause = page.locator('#playpause');
  await expect(playpause).toBeEnabled();

  if ((await playpause.getAttribute('aria-label')) === 'Pause') {
    await playpause.click();
    await expect(playpause).toHaveAttribute('aria-label', 'Play');
  }
  await expect(playpause).toHaveAttribute('aria-label', 'Play');
}

async function ensureMiniPaused(page) {
  const miniPlay = page.locator('#mini-playpause');
  await expect(miniPlay).toBeEnabled();

  if ((await miniPlay.getAttribute('aria-label')) === 'Pause') {
    await miniPlay.click();
    await expect(miniPlay).toHaveAttribute('aria-label', 'Play');
  }
  await expect(miniPlay).toHaveAttribute('aria-label', 'Play');
}

async function ensureRepeatOff(page) {
  await openPlayer(page);
  const repeat = page.locator('#repeat');
  await expect(repeat).toBeEnabled();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const label = await repeat.getAttribute('aria-label');
    if (label === 'Repeat off') return;
    await repeat.click();
    await expect(repeat).not.toHaveAttribute('aria-label', label);
  }
  await expect(repeat).toHaveAttribute('aria-label', 'Repeat off');
}

function mockStatePayload(overrides = {}) {
  return {
    available: true,
    connection: 'connected',
    updatedAt: '2026-01-01T00:00:00Z',
    playing: false,
    track: {
      title: MOCK_TRACK_ONE,
      artist: MOCK_ARTIST,
      album: 'Mock Album',
      artworkUrl: '',
      durationMs: 200_000,
      trackId: 'mock:track:1',
    },
    positionMs: 0,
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
    ...overrides,
  };
}

// Replace /api/state after login so provider failure modes can be rendered
// without relying on the mock provider to actually break.
async function useMockState(page, overrides) {
  const payload = mockStatePayload(overrides);
  await page.route('**/api/state', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    }),
  );
  return payload;
}

function signedOutState(base) {
  return {
    ...base,
    available: true,
    connection: 'connected',
    playing: false,
    playback: 'login_required',
    capabilities: {
      play: false,
      pause: false,
      next: false,
      previous: false,
      seek: false,
      volume: false,
      repeat: false,
    },
    lifecycle: { state: 'ready', idleTimeoutMs: 1800000 },
  };
}

// ---------------------------------------------------------------------------
// Authentication and shell

test('unauthenticated visit redirects to the login form', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveURL(/\/login$/);
  await expect(
    page.getByRole('heading', { name: 'Control access' }),
  ).toBeVisible();
  await expect(page.locator('#token')).toBeVisible();
});

test('wrong control token shows an error and stays on login', async ({
  page,
}) => {
  await page.goto('/login');
  await page.locator('#token').fill('this-is-not-the-configured-token');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page).toHaveURL(/\/login\?error=token$/);
  await expect(page.getByRole('alert')).toContainText(/Invalid control token/i);
  await expect(page.locator('#token')).toBeVisible();
});

test('correct token signs in and Home loads the discovery fixtures', async ({
  page,
}) => {
  await login(page);

  await expect(page.locator('#view-title')).toHaveText('Home');
  await expect(page.locator('#view-home')).toBeVisible();
  await expect(page.locator('.tab')).toHaveCount(3);
  for (const name of ['home', 'search', 'library']) {
    await expect(page.locator(`.tab[data-tab="${name}"]`)).toBeVisible();
  }
  await expect(page.locator('.shortcut-grid .shortcut')).toHaveCount(4);
  await expect(page.locator('#home-recent .row-title')).toHaveText([
    DISCOVERY_TRACK_A,
    DISCOVERY_TRACK_B,
    DISCOVERY_TRACK_C,
  ]);
  await expect(page.locator('#home-empty')).toBeHidden();

  const state = await getState(page);
  if (page.viewportSize().width > 850) {
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('#track-title')).toHaveText(state.track.title);
    return;
  }
  await expect(page.locator('#mini-player')).toBeVisible();
  await expect(page.locator('#mini-title')).toHaveText(state.track.title);
  await expect(page.locator('#mini-artist')).toHaveText(state.track.artist);
});

test('sign out returns to the login page', async ({ page }) => {
  await login(page);

  await page.locator('#menu').click();
  await page.locator('#menu-signout').click();

  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator('#token')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Control access' }),
  ).toBeVisible();
});

test('mobile layout shows the player without horizontal overflow', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'mobile',
    'This check only runs in the mobile project.',
  );

  await login(page);
  await openPlayer(page);

  await expect(page.locator('.artwork')).toBeVisible();
  await expect(page.locator('#controls')).toBeVisible();
  await expect(page.locator('#playpause')).toBeVisible();
  await expect(page.locator('#volume')).toBeVisible();
  await expect(page.locator('#mini-player')).toBeHidden();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test('long unbroken metadata wraps without horizontal overflow', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'mobile',
    'This check only runs in the mobile project.',
  );

  await login(page);
  const base = await getState(page);
  const longText = 'W'.repeat(512);
  await page.route('**/api/state', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...base,
        track: {
          ...base.track,
          title: longText,
          artist: longText,
          album: longText,
        },
      }),
    }),
  );
  await page.reload();
  // The persistent mini-player must clip, not widen, the mobile viewport.
  await expect(page.locator('#mini-title')).toHaveText(longText);
  const miniOverflow = await page
    .locator('#mini-title')
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(miniOverflow).toBeGreaterThan(0);
  const homeOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(homeOverflow).toBeLessThanOrEqual(1);

  await openPlayer(page);
  await expect(page.locator('#track-title')).toHaveText(longText);
  await expect(page.locator('#track-artist')).toHaveText(longText);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

// ---------------------------------------------------------------------------
// Tab bar, mini player and full player

test('mini player expands to the full player with the mock track', async ({
  page,
}) => {
  await login(page);
  await ensureFirstTrack(page);

  await expect(page.locator('#track-title')).toHaveText(MOCK_TRACK_ONE);
  await expect(page.locator('#track-artist')).toHaveText(MOCK_ARTIST);
  await expect(page.locator('#track-album')).toHaveText('Mock Album');
  await expect(page.locator('#connection-text')).toHaveText(
    /Connected to Spotify/,
  );
  await expect(page.locator('#playpause')).toBeEnabled();
  await expect(page.locator('#mini-player')).toBeHidden();
});

test('artwork fallback is visible when the track has no artwork URL', async ({
  page,
}) => {
  await login(page);
  await openPlayer(page);

  await expect(page.locator('#artwork-fallback')).toBeVisible();
  await expect(page.locator('#artwork-image')).toBeHidden();

  if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 844 });
  else await page.locator('#player-back').click();
  await expect(page.locator('#mini-player')).toBeVisible();
  await expect(page.locator('#mini-artwork-fallback')).toBeVisible();
  await expect(page.locator('#mini-artwork')).toBeHidden();
});

test('tab switching preserves the mini player and its track text', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);

  const mini = page.locator('#mini-player');
  const miniTitle = page.locator('#mini-title');
  const titleText = ((await miniTitle.textContent()) || '').trim();
  expect(titleText).not.toEqual('');

  for (const name of ['search', 'library', 'queue', 'home']) {
    await showTab(page, name);
    await expect(mini).toBeVisible();
    await expect(miniTitle).toHaveText(titleText);
    await expect(page.locator(`#view-${name}`)).toBeVisible();
  }
});

test('mini player play/pause works from any tab', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await showTab(page, 'search');
  await ensureMiniPaused(page);

  const miniPlay = page.locator('#mini-playpause');

  await miniPlay.click();
  await expect(miniPlay).toHaveAttribute('aria-label', 'Pause');
  // The stylesheet sizes the mini-player SVGs; assert the rendered icon
  // rather than only the hidden attribute.
  await expect(page.locator('#mini-icon-pause')).toBeVisible();
  await expect(page.locator('#mini-icon-play')).toBeHidden();
  await expect
    .poll(async () => (await getState(page)).playing)
    .toBe(true);

  await expect(miniPlay).toBeEnabled();
  await miniPlay.click();
  await expect(miniPlay).toHaveAttribute('aria-label', 'Play');
  await expect(page.locator('#mini-icon-play')).not.toHaveAttribute(
    'hidden',
    '',
  );
  await expect(page.locator('#mini-icon-pause')).toHaveAttribute('hidden', '');
  await expect
    .poll(async () => (await getState(page)).playing)
    .toBe(false);
});

test('mini expands to the full player and back returns to the originating tab', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await showTab(page, 'search');

  await expect(page.locator('#mini-player')).toBeVisible();
  await page.locator('#mini-expand').click();

  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#view-title')).toHaveText('Now Playing');
  await expect(page.locator('#mini-player')).toBeHidden();
  await expect(page).toHaveURL(/#player$/);

  await page.locator('#player-back').click();

  await expect(page.locator('#view-search')).toBeVisible();
  await expect(page.locator('#view-title')).toHaveText('Search');
  await expect(page.locator('#mini-player')).toBeVisible();
  await expect(page).toHaveURL(/#search$/);
});

test('tab buttons are keyboard reachable and activate their views', async ({
  page,
}) => {
  await login(page);

  const searchTab = page.locator('.tab[data-tab="search"]');
  await searchTab.focus();
  await expect(searchTab).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page.locator('#view-search')).toBeVisible();
  await expect(page.locator('#view-title')).toHaveText('Search');
  await expect(searchTab).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#search-input')).toBeFocused();

  const libraryTab = page.locator('.tab[data-tab="library"]');
  await libraryTab.focus();
  await expect(libraryTab).toBeFocused();
  await page.keyboard.press('Space');

  await expect(page.locator('#view-library')).toBeVisible();
  await expect(page.locator('#view-title')).toHaveText('Library');
  await expect(libraryTab).toHaveAttribute('aria-current', 'page');
  await expect(searchTab).toHaveAttribute('aria-current', 'false');
});

test('play button toggles to pause and back', async ({ page }) => {
  await login(page);
  await ensurePaused(page);

  const playpause = page.locator('#playpause');

  await playpause.click();
  await expect(playpause).toHaveAttribute('aria-label', 'Pause');
  await expect(page.locator('#icon-pause')).toBeVisible();
  await expect(page.locator('#icon-play')).toBeHidden();
  await expect
    .poll(async () => (await getState(page)).playing)
    .toBe(true);

  await expect(playpause).toBeEnabled();
  await playpause.click();
  await expect(playpause).toHaveAttribute('aria-label', 'Play');
  await expect(page.locator('#icon-play')).toBeVisible();
  await expect(page.locator('#icon-pause')).toBeHidden();
  await expect
    .poll(async () => (await getState(page)).playing)
    .toBe(false);
});

test('next advances to the second mock track and previous returns', async ({
  page,
}) => {
  await login(page);
  await ensureFirstTrack(page);
  await expect(page.locator('#track-title')).toHaveText(MOCK_TRACK_ONE);

  await page.locator('#next').click();
  await expect(page.locator('#track-title')).toHaveText(MOCK_TRACK_TWO);
  await expect(page.locator('#track-album')).toHaveText('Mock Album Two');

  await page.locator('#previous').click();
  await expect(page.locator('#track-title')).toHaveText(MOCK_TRACK_ONE);
});

test('repeat cycles off, all and one with a repeat-one badge', async ({
  page,
}) => {
  await login(page);
  await ensureRepeatOff(page);

  const repeat = page.locator('#repeat');
  const badge = page.locator('#repeat-one');

  await expect(repeat).toHaveAttribute('aria-label', 'Repeat off');
  await expect(badge).toBeHidden();

  await repeat.click();
  await expect(repeat).toHaveAttribute('aria-label', 'Repeat all');
  await expect(repeat).toHaveAttribute('title', 'Repeat all');
  await expect(badge).toBeHidden();

  await repeat.click();
  await expect(repeat).toHaveAttribute('aria-label', 'Repeat one');
  await expect(repeat).toHaveAttribute('title', 'Repeat one');
  await expect(badge).toBeVisible();

  await repeat.click();
  await expect(repeat).toHaveAttribute('aria-label', 'Repeat off');
  await expect(badge).toBeHidden();
});

test('seek slider updates elapsed time and position', async ({ page }) => {
  await login(page);
  await ensurePaused(page);

  const seek = page.locator('#seek');
  await expect(seek).toBeEnabled();

  await seek.fill('60000');
  await expect(page.locator('#elapsed')).toHaveText('1:00');
  await expect(seek).toHaveAttribute('aria-valuetext', '1:00');
  await expect
    .poll(async () => {
      const state = await getState(page);
      return Math.abs(state.positionMs - 60_000);
    })
    .toBeLessThanOrEqual(1_500);
});

test('volume slider updates the volume label and server volume', async ({
  page,
}) => {
  await login(page);
  await openPlayer(page);

  const volume = page.locator('#volume');
  await expect(volume).toBeEnabled();

  await volume.fill('35');
  await expect(page.locator('#volume-value')).toHaveText('35%');
  await expect
    .poll(async () => (await getState(page)).volume)
    .toBeCloseTo(0.35, 2);
});

// ---------------------------------------------------------------------------
// Search, Library and Queue

test('search is debounced (no request per keystroke)', async ({ page }) => {
  await login(page);
  await showTab(page, 'search');

  const searchRequests = [];
  await page.route(/\/api\/search\?/, (route) => {
    searchRequests.push(route.request().url());
    return route.continue();
  });

  await page.locator('#search-input').pressSequentially('fixture', { delay: 40 });
  await expect(page.locator('#search-results .result-section')).toHaveCount(4);

  // Let any extra debounce timer fire before asserting. A slow CI gap between
  // keystrokes may legitimately produce a request for a settled prefix; the
  // assertion is that it never fires once per keystroke (seven here).
  await page.waitForTimeout(800);
  expect(searchRequests.length).toBeGreaterThanOrEqual(1);
  expect(searchRequests.length).toBeLessThan(6);
  expect(searchRequests[searchRequests.length - 1]).toContain('q=fixture');
});

test('search results are grouped into Tracks, Artists, Albums and Playlists', async ({
  page,
}) => {
  await login(page);
  await showTab(page, 'search');

  const input = page.locator('#search-input');
  const response = page.waitForResponse(
    (res) => res.url().includes('/api/search?') && res.url().includes('q=fixture'),
  );
  await input.fill('fixture');
  await response;

  const sections = page.locator('#search-results .result-section');
  await expect(sections.locator('h3')).toHaveText([
    'Tracks',
    'Artists',
    'Albums',
    'Playlists',
  ]);

  await expect(sections.nth(0).locator('.row-title')).toHaveText([
    DISCOVERY_TRACK_A,
    DISCOVERY_TRACK_B,
    DISCOVERY_TRACK_C,
  ]);
  await expect(sections.nth(1).locator('.card-title')).toHaveText([
    'Another Fixture',
  ]);
  await expect(sections.nth(2).locator('.card-title')).toHaveText([
    'Fixture Album',
    'Fixture Album Two',
  ]);
  await expect(sections.nth(3).locator('.card-title')).toHaveText([
    'Fixture Playlist One',
    'Fixture Playlist Two',
  ]);
  await expect(page.locator('#search-empty')).toBeHidden();
});

test('search shows playlists before and after a query', async ({ page }) => {
  await login(page);
  await showTab(page, 'search');

  const browse = page.getByRole('heading', { name: 'Browse playlists' });
  await expect(browse).toBeVisible();
  await expect(page.locator('#view-search .media-card')).toHaveCount(2);

  const input = page.locator('#search-input');
  const response = page.waitForResponse((res) =>
    res.url().includes('/api/search?'),
  );
  await input.fill('fixture');
  await response;
  await expect(page.locator('#search-results .result-section')).toHaveCount(4);

  await input.fill('');
  await expect(page.locator('#search-results')).toBeEmpty();
  await expect(browse).toBeVisible();
  await expect(page.locator('#search-clear')).toBeHidden();
});

test('search shows the no-results state', async ({ page }) => {
  await login(page);
  await showTab(page, 'search');

  const input = page.locator('#search-input');
  const response = page.waitForResponse(
    (res) =>
      res.url().includes('/api/search?') && res.url().includes('zzzznomatch'),
  );
  await input.fill('zzzznomatch');
  await response;

  await expect(page.locator('#search-empty')).toBeVisible();
  await expect(page.locator('#search-results')).toBeEmpty();
  await expect(page.locator('#search-status')).toBeHidden();
});

test('search rate limiting shows a retry message with the countdown', async ({
  page,
}) => {
  await login(page);
  await showTab(page, 'search');

  const input = page.locator('#search-input');
  const responsePromise = page.waitForResponse(
    (res) =>
      res.url().includes('/api/search?') && res.url().includes('ratelimit'),
  );
  await input.fill('ratelimit');
  const response = await responsePromise;
  expect(response.status()).toBe(429);

  const status = page.locator('#search-status');
  await expect(status).toBeVisible();
  await expect(status).toContainText(/Too many requests\./);
  await expect(status).toContainText(/Try again in [12]s\./);
  await expect(status.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.locator('#search-results')).toBeEmpty();
});

test('library switches liked songs and playlists and plays a playlist', async ({
  page,
}) => {
  await login(page);
  await showTab(page, 'library');

  await expect(page.locator('#library-playlists')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.locator('#library-liked').click();
  await expect(page.locator('#library-liked')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('#library-list .row-title')).toHaveText([
    DISCOVERY_TRACK_A,
    DISCOVERY_TRACK_B,
    DISCOVERY_TRACK_C,
  ]);

  await page.locator('#library-playlists').click();
  await expect(page.locator('#library-playlists')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('#library-liked')).toHaveAttribute(
    'aria-selected',
    'false',
  );
  await expect(page.locator('#library-list .media-card .card-title')).toHaveText(
    ['Fixture Playlist One', 'Fixture Playlist Two'],
  );

  const playlist = page
    .locator('#library-list .media-card')
    .filter({ hasText: 'Fixture Playlist One' });
  const playRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/play-uri') && request.method() === 'POST',
  );
  if (page.viewportSize().width <= 850) {
    await playlist.click();
    await page.locator('#playlist-play').click();
  } else {
    await playlist.hover();
    await playlist.getByRole('button', { name: 'Play Fixture Playlist One' }).click();
  }

  const request = await playRequest;
  expect(request.postDataJSON()).toEqual({ uri: FIXTURE_PLAYLIST_ONE_URI });
  await expect(page.locator('#banner')).toContainText('Playing');
});

test('a track can be added from the library and removed from the queue', async ({
  page,
}) => {
  await login(page);
  await showTab(page, 'library');
  await page.locator('#library-liked').click();
  await expect(page.locator('#library-liked')).toHaveAttribute(
    'aria-selected',
    'true',
  );

  const libraryTrack = page
    .locator('#library-list .track-row')
    .filter({ hasText: DISCOVERY_TRACK_C });
  await expect(libraryTrack).toHaveCount(1);

  const addRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/queue') && request.method() === 'POST',
  );
  await libraryTrack.getByRole('button', { name: 'Add to queue' }).click();
  expect((await addRequest).postDataJSON()).toEqual({
    uri: DISCOVERY_TRACK_C_URI,
  });
  await expect(page.locator('#banner')).toContainText('Added to queue');

  await showTab(page, 'queue');
  await expect(page.locator('#queue-current .row-title')).toHaveText(
    /Discovery Track [ABC]/,
  );
  await expect(page.locator('#queue-next .row-title').first()).toBeVisible();

  const queuedTrack = page
    .locator('#queue-queued .track-row')
    .filter({ hasText: DISCOVERY_TRACK_C });
  await expect(queuedTrack).toHaveCount(1);

  const removeRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/queue') && request.method() === 'DELETE',
  );
  await queuedTrack
    .getByRole('button', { name: 'Remove from queue' })
    .click();
  expect((await removeRequest).postDataJSON()).toEqual({
    uri: DISCOVERY_TRACK_C_URI,
  });
  await expect(page.locator('#banner')).toContainText('Removed from queue');
  await expect(queuedTrack).toHaveCount(0);
});

test('playing a search track updates the player title', async ({ page }) => {
  await login(page);
  await showTab(page, 'search');

  const response = page.waitForResponse((res) =>
    res.url().includes('/api/search?'),
  );
  await page.locator('#search-input').fill('fixture');
  await response;

  const trackRow = page
    .locator('#search-results .result-section')
    .first()
    .locator('.track-row')
    .filter({ hasText: DISCOVERY_TRACK_A });
  await expect(trackRow).toBeVisible();

  const playRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/play-uri') && request.method() === 'POST',
  );
  await trackRow.getByRole('button', { name: 'Play' }).click();
  expect((await playRequest).postDataJSON()).toEqual({
    uri: DISCOVERY_TRACK_A_URI,
  });

  // The mock discovery bridge mirrors the play into the mock playback provider,
  // so the real polling path updates the titles without stubbing /api/state.
  await openPlayer(page);
  await expect(page.locator('#track-title')).toHaveText(DISCOVERY_TRACK_A);
  await expect(page.locator('#track-artist')).toHaveText('Mock Ensemble');
  await expect(page.locator('#track-album')).toHaveText('Fixture Album');

  if (page.viewportSize().width <= 850) await page.locator('#player-back').click();
  await expect(page.locator('#view-search')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Provider failure modes and lifecycle

test('unavailable state shows the footer message and disables controls', async ({
  page,
}) => {
  await login(page);
  await useMockState(page, {
    available: false,
    connection: 'disconnected',
    playing: false,
    track: {},
    positionMs: 0,
    volume: 0,
    repeat: 'none',
    capabilities: {
      play: false,
      pause: false,
      next: false,
      previous: false,
      seek: false,
      volume: false,
      repeat: false,
    },
  });

  await expect(page.locator('#track-title')).toHaveText('Spotify unavailable');
  await expect(page.locator('#track-artist')).toHaveText(
    'Start Spotify to control playback',
  );
  await expect(page.locator('#connection-text')).toHaveText(
    'Spotify unavailable',
  );
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'disconnected',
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

  if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 844 });
  await expect(page.locator('#mini-player')).toBeVisible();
  await expect(page.locator('#mini-playpause')).toBeDisabled();
  await expect(page.locator('#mini-next')).toBeDisabled();
});

test('stale connection shows reconnecting, a warning and disabled controls', async ({
  page,
}) => {
  await login(page);

  const warning = 'State may be stale: mock provider error';
  await useMockState(page, {
    connection: 'stale',
    warning,
  });

  await expect(page.locator('#connection-text')).toHaveText(/Reconnecting/);
  await expect(page.locator('#connection-dot')).toHaveAttribute(
    'data-state',
    'stale',
  );
  await expect(page.locator('#banner')).toBeVisible();
  await expect(page.locator('#banner')).toHaveText(warning);

  await expect(page.locator('#playpause')).toBeDisabled();
  await expect(page.locator('#next')).toBeDisabled();
  await expect(page.locator('#seek')).toBeDisabled();

  if (page.viewportSize().width > 850) await page.setViewportSize({ width: 850, height: 844 });
  await expect(page.locator('#mini-player')).toBeVisible();
  await expect(page.locator('#mini-playpause')).toBeDisabled();
  await expect(page.locator('#mini-next')).toBeDisabled();
});

test('lifecycle controls start, ready and stop states', async ({ page }) => {
  await login(page);
  const base = await getState(page);
  let phase = 'stopped';
  let startCalls = 0;
  let stopCalls = 0;
  let playCalls = 0;

  const stoppedState = {
    ...base,
    available: false,
    connection: 'disconnected',
    playing: false,
    playback: 'stopped',
    positionMs: 0,
    volume: 0,
    repeat: 'none',
    capabilities: {
      play: false,
      pause: false,
      next: false,
      previous: false,
      seek: false,
      volume: false,
      repeat: false,
    },
    track: {
      title: '',
      artist: '',
      album: '',
      artworkUrl: '',
      durationMs: 0,
      trackId: '',
    },
    lifecycle: { state: 'stopped', idleTimeoutMs: 1800000 },
  };
  const readyState = {
    ...base,
    available: true,
    connection: 'connected',
    playing: true,
    playback: 'playing',
    capabilities: { ...CONTROL_CAPS },
    lifecycle: { state: 'ready', idleTimeoutMs: 1800000, coldStartMs: 4200 },
  };

  await page.route('**/api/state', (route) => {
    const state =
      phase === 'starting'
        ? {
            ...stoppedState,
            playback: 'starting',
            lifecycle: { state: 'starting', idleTimeoutMs: 1800000 },
          }
        : phase === 'ready'
          ? readyState
          : stoppedState;
    return route.fulfill({ json: state });
  });
  await page.route('**/api/lifecycle/start', (route) => {
    startCalls += 1;
    phase = 'starting';
    return route.fulfill({
      json: { state: 'starting', idleTimeoutMs: 1800000 },
    });
  });
  await page.route('**/api/lifecycle/stop', (route) => {
    stopCalls += 1;
    phase = 'stopped';
    return route.fulfill({ json: { state: 'stopped', idleTimeoutMs: 1800000 } });
  });
  await page.route('**/api/play', (route) => {
    playCalls += 1;
    return route.fulfill({ json: readyState });
  });

  await page.reload();
  await openPlayer(page);
  await expect(page.locator('#lifecycle-text')).toHaveText('Spotify stopped');
  await page.locator('#player-menu').click();
  await expect(page.locator('#lifecycle-start')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#lifecycle-start')).toBeHidden();
  await expect(page.locator('#playpause')).toBeEnabled();
  await expect(page.locator('#next')).toBeDisabled();

  await page.locator('#playpause').click();
  await expect.poll(() => startCalls).toBe(1);
  await expect.poll(() => playCalls).toBe(0);
  await expect(page.locator('#lifecycle-text')).toHaveText(/Spotify starting/);
  await expect(page.locator('#playpause')).toBeDisabled();

  phase = 'ready';
  await expect(page.locator('#lifecycle-text')).toHaveText('Playback active', {
    timeout: 5000,
  });
  await page.locator('#player-menu').click();
  await expect(page.locator('#lifecycle-stop')).toBeVisible();
  await expect(page.locator('#lifecycle-start')).toBeHidden();
  await expect(page.locator('#playpause')).toHaveAttribute(
    'aria-label',
    'Pause',
  );

  await page.locator('#lifecycle-stop').click();
  await expect.poll(() => stopCalls).toBe(1);
  await expect(page.locator('#lifecycle-text')).toHaveText('Spotify stopped');
  await page.locator('#player-menu').click();
  await expect(page.locator('#lifecycle-start')).toBeVisible();
});

test('ready, nothing playing and playback active are distinct', async ({
  page,
}) => {
  await login(page);
  const base = await getState(page);
  const readyState = {
    ...base,
    playing: false,
    playback: 'ready',
    track: {
      title: '',
      artist: '',
      album: '',
      artworkUrl: '',
      durationMs: 0,
      trackId: '',
    },
    lifecycle: { state: 'ready', idleTimeoutMs: 1800000 },
  };

  await page.route('**/api/state', (route) => route.fulfill({ json: readyState }));
  await page.reload();
  await expect(page.locator('#lifecycle-text')).toHaveText('Spotify ready');
  await expect(page.locator('#track-title')).toHaveText('Nothing playing');
  await expect(page.locator('#playpause')).toBeEnabled();

  const idleState = {
    ...readyState,
    playback: 'idle',
    playing: false,
    track: { ...base.track },
  };
  await page.unroute('**/api/state');
  await page.route('**/api/state', (route) => route.fulfill({ json: idleState }));
  await expect(page.locator('#lifecycle-text')).toHaveText('Nothing playing');
  await expect(page.locator('#track-title')).toHaveText(base.track.title);

  const playingState = { ...idleState, playback: 'playing', playing: true };
  await page.unroute('**/api/state');
  await page.route('**/api/state', (route) =>
    route.fulfill({ json: playingState }),
  );
  await expect(page.locator('#lifecycle-text')).toHaveText('Playback active');
});

test('a signed-out Spotify shows login required and hides the mini player', async ({
  page,
}) => {
  await login(page);
  const base = await getState(page);
  const signedOut = {
    ...signedOutState(base),
    track: {
      ...base.track,
      title: 'Stale Track Title',
      trackId: 'mock:track:stale',
    },
  };

  await page.route('**/api/state', (route) =>
    route.fulfill({ json: signedOut }),
  );
  await page.reload();

  // The UI waits out the startup grace before declaring login required.
  await expect(page.locator('#lifecycle-text')).toHaveText('Login required', {
    timeout: 10000,
  });
  // The hint lives inside the player view, which stays hidden on the Home tab
  // while the login overlay is shown; assert its state, not pixel visibility.
  await expect(page.locator('#lifecycle-hint')).toContainText('not signed in');
  await expect(page.locator('#lifecycle-hint')).not.toHaveAttribute(
    'hidden',
    '',
  );
  await expect(page.locator('#track-title')).toHaveText('Login required');
  await expect(page.locator('#track-title')).not.toHaveText(
    'Stale Track Title',
  );
  await expect(page.locator('#connection-text')).toHaveText(/login required/i);
  await expect(page.locator('#mini-player')).toBeHidden();
  await expect(page.locator('#playpause')).toBeDisabled();
  await expect(page.locator('#next')).toBeDisabled();
  await expect(page.locator('#seek')).toBeDisabled();
});

test('signed-out player shows the login QR and recovers without reload', async ({
  page,
}) => {
  await login(page);
  const base = await getState(page);
  const signedOut = {
    ...signedOutState(base),
    track: {
      ...base.track,
      title: 'Stale Track Title',
      trackId: 'mock:track:stale',
    },
  };
  const authed = {
    ...base,
    available: true,
    connection: 'connected',
    playing: true,
    playback: 'playing',
    capabilities: { ...CONTROL_CAPS },
    lifecycle: { state: 'ready', idleTimeoutMs: 1800000 },
  };
  let phase = 'login';

  await page.route('**/api/state', (route) =>
    route.fulfill({ json: phase === 'login' ? signedOut : authed }),
  );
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
    timeout: 10000,
  });
  // The overlay itself is a zero-height wrapper (the panel is absolutely
  // positioned and the new overlay class has no layout CSS), so assert that it
  // is no longer hidden and that the panel is rendered.
  await expect(page.locator('#login-overlay')).not.toHaveAttribute(
    'hidden',
    '',
  );
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#login-qr')).toBeVisible();
  await expect(page.locator('#login-qr')).toHaveAttribute(
    'src',
    /^data:image\/png;base64,/,
  );
  const link = page.locator('#login-link');
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute(
    'href',
    'https://spotify.com/pair?code=TEST01',
  );
  await expect(link).toHaveAttribute('rel', /noopener/);
  await expect(page.locator('#track-title')).toHaveText('Login required');
  await expect(page.locator('#mini-player')).toBeHidden();

  // Signing in is picked up by polling; the QR is removed without a reload.
  phase = 'authed';
  await expect(page.locator('#lifecycle-text')).toHaveText('Playback active', {
    timeout: 5000,
  });
  await expect(page.locator('#login-overlay')).toHaveAttribute('hidden', '');
  await expect(page.locator('#login-panel')).toBeHidden();
  await expect(page.locator('#login-qr')).toBeHidden();
  await expect(page.locator('#login-qr')).not.toHaveAttribute('src', /data:/);
  await expect(link).toBeHidden();
});

test('QR sign-in with no current track clears the login overlay without reload', async ({
  page,
}) => {
  await login(page);
  const base = await getState(page);
  const payload = {
    ...base,
    available: true,
    connection: 'connected',
    playing: false,
    stopped: true,
    capabilities: {
      play: false,
      pause: false,
      next: false,
      previous: false,
      seek: false,
      volume: false,
      repeat: false,
    },
    track: {
      title: '',
      artist: '',
      album: '',
      artworkUrl: '',
      durationMs: 0,
      trackId: '',
    },
    lifecycle: { state: 'ready', idleTimeoutMs: 1800000 },
  };
  // Exercise the browser fallback rather than the server-computed playback.
  delete payload.playback;

  let sessionAuthenticated = false;
  await page.route('**/api/state', (route) =>
    route.fulfill({ json: { ...payload, sessionAuthenticated } }),
  );
  await page.route('**/api/login/qr', (route) =>
    sessionAuthenticated
      ? route.fulfill({ status: 409 })
      : route.fulfill({
          json: {
            image: LOGIN_QR_PNG,
            loginUrl: 'https://spotify.com/pair?code=TEST01',
            capturedAt: '2026-01-01T00:00:00Z',
          },
        }),
  );

  await page.reload();
  await expect(page.locator('#login-qr')).toBeVisible();
  sessionAuthenticated = true;
  await expect(page.locator('#lifecycle-text')).toHaveText('Spotify ready', {
    timeout: 10000,
  });
  await expect(page.locator('#track-title')).toHaveText('Nothing playing');
  await expect(page.locator('#login-overlay')).toHaveAttribute('hidden', '');
  await expect(page.locator('#login-panel')).toBeHidden();
  await expect(page.locator('#login-qr')).toBeHidden();
});

test('login QR failures show a retry action', async ({ page }) => {
  await login(page);
  const base = await getState(page);
  let fail = true;

  await page.route('**/api/state', (route) =>
    route.fulfill({ json: signedOutState(base) }),
  );
  await page.route('**/api/login/qr', (route) => {
    if (fail) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'login QR is not available' }),
      });
    }
    return route.fulfill({
      json: { image: LOGIN_QR_PNG, loginUrl: '', capturedAt: '' },
    });
  });

  await page.reload();
  await expect(page.locator('#login-retry')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#login-qr-status')).toContainText(
    /not available|Retrying/,
  );

  fail = false;
  await page.locator('#login-retry').click();
  await expect(page.locator('#login-qr')).toBeVisible({ timeout: 5000 });
  await expect(page.locator('#login-link')).toBeHidden();
});

test('the login QR refreshes while authentication is pending', async ({
  page,
}) => {
  await login(page);
  const base = await getState(page);
  let calls = 0;

  await page.route('**/api/state', (route) =>
    route.fulfill({ json: signedOutState(base) }),
  );
  await page.route('**/api/login/qr', (route) => {
    calls += 1;
    return route.fulfill({
      json: {
        image: LOGIN_QR_PNG,
        loginUrl: 'https://spotify.com/pair?code=REFRESH',
        capturedAt: '2026-01-01T00:00:00Z',
      },
    });
  });

  await page.reload();
  await expect(page.locator('#login-qr')).toBeVisible({ timeout: 15000 });
  await expect
    .poll(() => calls, { timeout: 12000, intervals: [500] })
    .toBeGreaterThanOrEqual(2);
});

test('Settings defaults to Auto and persists the distinct HTTP-only transport choice', async ({
  page,
}) => {
  await login(page);
  await page.locator('#menu').click();
  await page.locator('#menu-settings').click();
  await expect(page.locator('#view-settings')).toBeVisible();

  const auto = page.locator('#transport-auto');
  const http = page.locator('#transport-http');
  const webrtc = page.locator('#transport-webrtc');
  await expect(auto).toHaveText('Auto');
  await expect(http).toHaveText('HTTP only');
  await expect(webrtc).toHaveText('WebRTC');
  await expect(auto).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#settings-transport-preference')).not.toContainText(
    /experimental/i,
  );
  // The isolated mock service has WebRTC disabled; availability stays honest
  // while Auto and HTTP only remain usable.
  await expect(page.locator('#transport-hint')).toContainText(/not enabled/i, {
    timeout: 10000,
  });
  await expect(webrtc).toBeDisabled();

  await http.click();
  await expect(http).toHaveAttribute('aria-pressed', 'true');
  expect(
    await page.evaluate(() => localStorage.getItem('ra_transport_preference')),
  ).toBe('http');
  expect(
    await page.evaluate(() => localStorage.getItem('ra_webrtc_preferred')),
  ).toBeNull();
  await expect(page.locator('#settings-transport')).toHaveText(/HTTP/);

  await page.reload();
  await expect(page.locator('#view-settings')).toBeVisible();
  await expect(page.locator('#transport-http')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(
    await page.evaluate(() => localStorage.getItem('ra_transport_preference')),
  ).toBe('http');
});

test('Now Playing Connection details reports HTTP honestly and opening it does not interrupt playback', async ({
  page,
}) => {
  // Keep the real page/audio element flow but make the synthetic audio element
  // reach `playing` deterministically in headless Chromium.
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = function play() {
      Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
      setTimeout(() => this.dispatchEvent(new Event('playing')), 0);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function pause() {
      Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
    };
    HTMLMediaElement.prototype.load = function load() {};
  });
  await login(page);
  await ensureFirstTrack(page);
  await ensurePaused(page);
  const playpause = page.locator('#playpause');
  await expect(playpause).toBeEnabled();
  await playpause.click();
  await expect(playpause).toHaveAttribute('aria-label', 'Pause');
  await expect
    .poll(async () => (await getState(page)).playing)
    .toBe(true);
  const before = await getState(page);

  await page.locator('#player-menu').click();
  await expect(page.locator('#player-connection-details')).toBeVisible();
  await expect(page.locator('#player-menu-panel')).not.toContainText(
    /Active transport|experimental/i,
  );
  await expect(page.locator('#transport-info')).toHaveCount(0);

  await page.locator('#player-connection-details').click();
  const dialog = page.locator('#connection-details-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  await expect(page.locator('#connection-preference')).toHaveText(
    'Auto (WebRTC first)',
  );
  await expect(page.locator('#connection-transport')).toHaveText('HTTP');
  for (const metric of ['loss', 'jitter', 'buffer', 'concealment']) {
    await expect(page.locator(`#connection-${metric}`)).toHaveText(
      'Not measured over HTTP',
    );
  }
  await expect(page.locator('#connection-stats-status')).toContainText(
    /not measured while HTTP/i,
  );
  await expect(page.locator('#connection-switch-http')).toBeHidden();

  // The same playback state and player remain active; closing restores the
  // player surface and transport controls.
  await expect(playpause).toHaveAttribute('aria-label', 'Pause');
  const after = await getState(page);
  expect(after.playing).toBe(before.playing);
  expect(after.track.title).toBe(before.track.title);
  await page.locator('#connection-details-close').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#player-menu')).toBeFocused();
  await expect(playpause).toBeVisible();
  await expect(page.locator('#controls')).toBeVisible();
});
