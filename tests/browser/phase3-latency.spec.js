// Latency measurement and screenshot capture suite.
//
// This spec is deliberately separate from the reliability suite: it measures the
// browser/HTTP timeline against an isolated mock/synthetic container and does
// not assert that audio is acoustically audible. It requires:
//   - rac-phase3-latency  on 127.0.0.1:8192 (default policy: grace 5 s, window 30 s)
//   - rac-phase3-shots    on 127.0.0.1:8193 (LISTENER_GRACE=1s, LISTENER_RECOVERY_WINDOW=5s)
// Never 8090/8191.
//
// Run from tests/browser:
//   npx playwright test -c playwright.phase3-latency.config.js --reporter=line
//
// Raw samples are written to tests/browser/test-results/phase3-latency/*.json
// (gitignored). Screenshots go to tests/browser/artifacts/phase-3-screenshots/*.png
// (also gitignored).
//
// Environment caveat: AUDIO_SOURCE=synthetic means the Opus stream is generated
// by the server, not captured from PipeWire, and the provider is the mock. All
// statements below are about the Chromium media timeline and the HTTP/SSE
// timeline, not about real Spotify, Android audio focus or acoustic output.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { createFaultProxy } = require('./lib/fault-proxy');

const TOKEN =
  process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';
const TARGET_PORT = Number(process.env.CONTROL_TARGET_PORT || 8192);
const SHOTS_PORT = Number(process.env.CONTROL_TARGET_PORT_SHOTS || 8193);

for (const port of [TARGET_PORT, SHOTS_PORT]) {
  if (port === 8090 || port === 8191) {
    throw new Error(
      `Listener latency tests must not target ${port}; use 8192 (latency) and 8193 (shots).`,
    );
  }
}

const RESULTS_DIR = path.join(__dirname, 'test-results', 'phase3-latency');
const SHOTS_DIR = path.join(__dirname, 'artifacts', 'phase-3-screenshots');

const TRACK_A = 'spotify:track:0000000000000000000001';
const TRACK_B = 'spotify:track:0000000000000000000002';

const DESKTOP = { width: 1280, height: 720 };
const MOBILE = { width: 390, height: 844 };
const VIEWPORTS = [
  { name: 'desktop', ...DESKTOP },
  { name: 'mobile', ...MOBILE },
];

function writeJson(name, data) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = path.join(RESULTS_DIR, name);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[phase3-latency] wrote ${path.relative(process.cwd(), file)}`);
  return file;
}

function stats(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const sum = nums.reduce((a, b) => a + b, 0);
  const at = (p) => nums[Math.min(nums.length - 1, Math.floor((p / 100) * nums.length))];
  return {
    n: nums.length,
    min: Math.round(nums[0] * 10) / 10,
    p50: Math.round(at(50) * 10) / 10,
    avg: Math.round((sum / nums.length) * 10) / 10,
    p95: Math.round(at(95) * 10) / 10,
    max: Math.round(nums[nums.length - 1] * 10) / 10,
  };
}

// Attach diagnostics that survive app.js internals: raw EventSource frames,
// click timestamps, title mutations and media-element events, all in the page
// performance.now() clock.
async function installProbes(page) {
  await page.addInitScript(() => {
    window.__p3 = { clicks: [], sse: [], titles: [], audioEvents: [], samples: [] };

    document.addEventListener(
      'click',
      (event) => {
        const target = event.target;
        const button =
          target && target.closest
            ? target.closest(
                '#mini-playpause,#playpause,#listener-notice-action,#takeover-confirm,#takeover-cancel',
              )
            : null;
        if (button) {
          window.__p3.clicks.push({ id: button.id, t: performance.now() });
        }
      },
      true,
    );

    const Original = window.EventSource;
    if (typeof Original === 'function') {
      function Wrapped(url, init) {
        const source = new Original(url, init);
        const add = source.addEventListener.bind(source);
        source.addEventListener = function (type, listener, options) {
          const wrapped = function (event) {
            if (type === 'state' || type === 'position' || type === 'listener') {
              let payload = null;
              try {
                payload = JSON.parse(event.data);
              } catch {
                // Keep the timing even if a frame is not JSON.
              }
              window.__p3.sse.push({
                type,
                t: performance.now(),
                trackId: payload && payload.track ? payload.track.trackId : null,
                title: payload && payload.track ? payload.track.title : null,
                playing: payload ? payload.playing : null,
                positionMs: payload ? payload.positionMs : null,
                latencyHintMs:
                  payload && payload.audio ? payload.audio.latencyHintMs : null,
                listenerState:
                  payload && payload.listener ? payload.listener.state : null,
              });
            }
            return listener.call(this, event);
          };
          return add(type, wrapped, options);
        };
        return source;
      }
      Wrapped.prototype = Original.prototype;
      window.EventSource = Wrapped;
    }

    const attach = () => {
      const title = document.getElementById('track-title');
      if (title) {
        const record = () =>
          window.__p3.titles.push({
            t: performance.now(),
            text: title.textContent,
          });
        new MutationObserver(record).observe(title, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        record();
      }

      const audio = document.getElementById('audio');
      if (audio) {
        for (const name of [
          'loadstart',
          'loadedmetadata',
          'canplay',
          'playing',
          'pause',
          'waiting',
          'stalled',
          'ended',
          'error',
          'emptied',
        ]) {
          audio.addEventListener(name, () => {
            window.__p3.audioEvents.push({
              name,
              t: performance.now(),
              ct: Number(audio.currentTime) || 0,
              readyState: audio.readyState,
            });
          });
        }
      }
    };
    // React can mount after DOMContentLoaded. Observe the first render, then
    // disconnect so later mutations are measured only by the title probe.
    const mounted = new MutationObserver(() => {
      if (!document.getElementById('track-title') || !document.getElementById('audio')) return;
      mounted.disconnect();
      attach();
    });
    mounted.observe(document, { childList: true, subtree: true });
  });
}

async function login(page, base) {
  await page.goto(`${base}/login`);
  await page.locator('#token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.locator('#view-title')).toHaveText('Home');
  await expect(page.locator('#view-home')).toBeVisible();
  await expect(page.locator('#home-recent .track-row').first()).toBeVisible();
  // Let the SSE snapshot and initial render settle before tests sample.
  await page.waitForTimeout(400);
}

async function csrfOf(page) {
  const cookies = await page.context().cookies();
  return cookies.find((c) => c.name === 'ra_control_csrf')?.value || '';
}

async function api(page, base, route, options = {}) {
  const csrf = await csrfOf(page);
  return page.request.fetch(`${base}${route}`, {
    ...options,
    headers: {
      Origin: base,
      'X-Control-CSRF': csrf,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
}

async function getState(page, base) {
  const response = await api(page, base, '/api/state');
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function diag(page) {
  return page.evaluate(() => window.__raDiag);
}

async function resetMockPosition(page, base) {
  const state = await getState(page, base);
  if (Number(state.positionMs) !== 0) {
    const response = await api(page, base, '/api/seek', {
      method: 'POST',
      data: JSON.stringify({ positionMs: 0 }),
    });
    expect(response.ok()).toBeTruthy();
    await page.waitForTimeout(400);
  }
}

async function claimTakeover(page, base) {
  const listenerId = await page.evaluate(
    () => window.__raDiag && window.__raDiag.listenerId,
  );
  expect(listenerId).toBeTruthy();
  const response = await api(page, base, '/api/listener/claim', {
    method: 'POST',
    data: JSON.stringify({ listenerId, takeover: true, gapMs: 0 }),
  });
  expect(response.ok()).toBeTruthy();
  return response.json();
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

async function pauseViaUi(page, base, selector = '#mini-playpause:visible, #playpause:visible') {
  const button = page.locator(selector);
  if ((await getState(page, base)).playing) {
    await expect(button).toHaveAttribute('aria-label', 'Pause');
    await button.click();
  }
  await expect
    .poll(async () => (await getState(page, base)).playing, { timeout: 12000 })
    .toBe(false);
  await expect(button).toHaveAttribute('aria-label', 'Play', { timeout: 12000 });
  await page.waitForTimeout(350);
}

async function startListening(page, base) {
  // The page may attach to a mock provider that is still playing from a
  // previous test. Pause through the UI so the app itself owns the intent.
  await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
  await claimTakeover(page, base);
  await expect(page.locator('#mini-playpause:visible, #playpause:visible')).toHaveAttribute(
    'aria-label',
    'Play',
  );
  await page.locator('#mini-playpause:visible, #playpause:visible').click();
  await expect
    .poll(() => page.evaluate(() => window.__raDiag.audioLive), {
      timeout: 25000,
    })
    .toBe(true);
  await page.waitForTimeout(300);
}

async function startSampler(page, intervalMs) {
  await page.evaluate((interval) => {
    if (window.__p3.samplerId) clearInterval(window.__p3.samplerId);
    window.__p3.samples = [];
    window.__p3.samplerStarted = performance.now();
    const audio = document.getElementById('audio');
    const audioState = document.getElementById('audio-state');
    const tick = () => {
      const snapshot = window.__raDiag;
      if (!snapshot) return;
      const end =
        audio && audio.buffered && audio.buffered.length
          ? audio.buffered.end(audio.buffered.length - 1)
          : 0;
      window.__p3.samples.push({
        t: performance.now(),
        ct: Math.round((Number(snapshot.audioCurrentTime) || 0) * 1000) / 1000,
        aheadMs: Math.round((end - snapshot.audioCurrentTime) * 1000),
        displayed: Math.round(Number(snapshot.displayedPositionMs) || 0),
        server: Math.round(Number(snapshot.serverPositionMs) || 0),
        live: Boolean(snapshot.audioLive),
        paused: Boolean(snapshot.audioPaused),
        generation: snapshot.generation,
        src: snapshot.audioSrc,
        stateText: audioState ? audioState.textContent : '',
      });
    };
    tick();
    window.__p3.samplerId = setInterval(tick, interval);
  }, intervalMs);
}

async function stopSampler(page) {
  return page.evaluate(() => {
    if (window.__p3.samplerId) clearInterval(window.__p3.samplerId);
    window.__p3.samplerId = null;
    return {
      started: window.__p3.samplerStarted,
      ended: performance.now(),
      samples: window.__p3.samples,
      sse: window.__p3.sse,
      titles: window.__p3.titles,
      clicks: window.__p3.clicks,
      audioEvents: window.__p3.audioEvents,
    };
  });
}

async function resetProbeArrays(page) {
  await page.evaluate(() => {
    window.__p3.audioEvents = [];
    window.__p3.clicks = [];
    window.__p3.sse = [];
    window.__p3.titles = window.__p3.titles.length
      ? [
          {
            t: performance.now(),
            text: document.getElementById('track-title')
              ? document.getElementById('track-title').textContent
              : '',
          },
        ]
      : [];
  });
}

async function measureTtfb(page, streamPath) {
  return page.evaluate(async (url) => {
    const controller = new AbortController();
    const started = performance.now();
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
      });
      const headersMs = performance.now() - started;
      if (!response.ok) {
        controller.abort();
        return { ok: false, status: response.status, ttfbMs: null };
      }
      const reader = response.body.getReader();
      const first = await reader.read();
      const ttfbMs = performance.now() - started;
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // Already aborted.
      }
      return {
        ok: true,
        status: response.status,
        headersMs: Math.round(headersMs),
        firstChunkMs: Math.round(ttfbMs),
        ttfbMs: Math.round(ttfbMs),
        firstChunkBytes: first.value ? first.value.length : 0,
      };
    } catch (error) {
      return { ok: false, status: null, error: String(error), ttfbMs: null };
    }
  }, streamPath);
}

async function overflowPx(page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
}

const shots = [
  'artifacts',
  'phase-3-screenshots',
];

function shotPath(name) {
  return path.join(__dirname, ...shots, `${name}.png`);
}

async function capture(page, name, viewport, scrollSelector) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.waitForTimeout(200);
  if (scrollSelector === '#audio-state') {
    await openPlayer(page);
    await page.locator('.player-details').evaluate(details => { details.open = true; });
  }
  if (scrollSelector) {
    await page.evaluate((selector) => {
      const element = document.querySelector(selector);
      if (element) {
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    }, scrollSelector);
  }
  await page.waitForTimeout(350);
  const file = shotPath(`${name}-${viewport.name}`);
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: file, fullPage: false });
  const overflow = await overflowPx(page);
  console.log(
    `[phase3-latency] shot ${path.basename(file)} overflow=${overflow}px`,
  );
  return {
    viewport: { name: viewport.name, width: viewport.width, height: viewport.height },
    file: path.relative(path.join(__dirname, '..', '..'), file),
    overflowPx: overflow,
  };
}

// ---------------------------------------------------------------------------
// Measurement suite (desktop Chromium 1280x720, synthetic/mock only)

test.describe('latency measurements', () => {
  let proxy;
  let base;
  let streamRequests = [];
  let leaseReport = {};

  test.beforeAll(async () => {
    proxy = createFaultProxy({ targetPort: TARGET_PORT });
    await proxy.listen();
    base = proxy.url;
  });

  test.afterAll(async () => {
    if (proxy) await proxy.close();
  });

  test.beforeEach(async ({ page }) => {
    streamRequests = [];
    page.on('request', (request) => {
      if (request.url().includes('/stream')) streamRequests.push(request.url());
    });
    await installProbes(page);
  });

  test('initial playback latency, 3 runs', async ({ page }) => {
    test.setTimeout(180_000);
    await login(page, base);

    const claim = await claimTakeover(page, base);
    leaseReport = {
      leaseIdPresent: Boolean(claim.leaseId),
      generation: claim.generation,
      streamPathPresent: Boolean(claim.streamPath),
      recovery: claim.recovery || null,
    };
    // Three direct probes: the first attach can be cold (encoder/source start),
    // so report all three rather than a single optimistic number.
    const ttfbProbes = [];
    for (let probe = 0; probe < 3 && claim.streamPath; probe += 1) {
      ttfbProbes.push(
        await measureTtfb(page, `${claim.streamPath}&ts=${Date.now()}-${probe}`),
      );
      await page.waitForTimeout(350);
    }
    const ttfb = {
      probes: ttfbProbes,
      headersMs: stats(ttfbProbes.map((probe) => probe.headersMs)),
      firstChunkMs: stats(ttfbProbes.map((probe) => probe.firstChunkMs)),
      ttfbMs: stats(ttfbProbes.map((probe) => probe.ttfbMs)),
    };
    if (!claim.streamPath) ttfb.error = 'claim response had no streamPath';
    // The aborted TTFB probes detach the stream; the app's own claim on Play
    // rotates the generation and reattaches.
    await page.waitForTimeout(300);

    const runs = [];
    for (let run = 1; run <= 3; run += 1) {
      if (run > 1) await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
      await expect(page.locator('#mini-playpause:visible, #playpause:visible')).toHaveAttribute(
        'aria-label',
        'Play',
      );
      await resetProbeArrays(page);
      streamRequests = [];
      await startSampler(page, 20);
      await page.locator('#mini-playpause:visible, #playpause:visible').click();
      await expect
        .poll(() => page.evaluate(() => window.__raDiag.audioLive), {
          timeout: 30000,
        })
        .toBe(true);
      await page.waitForTimeout(1400);
      const dump = await stopSampler(page);
      const snapshot = await diag(page);

      const click = dump.clicks.find((c) => ['mini-playpause', 'playpause'].includes(c.id));
      const clickAt = click ? click.t : null;
      const first = (name) => {
        if (clickAt === null) return null;
        const event = dump.audioEvents.find(
          (e) => e.name === name && e.t >= clickAt,
        );
        return event ? Math.round(event.t - clickAt) : null;
      };
      const liveSamples = dump.samples.filter((s) => s.live);
      const firstLive = liveSamples[0] || null;
      const firstAhead = firstLive ? firstLive.aheadMs : null;
      const maxAhead = liveSamples.length
        ? Math.max(...liveSamples.map((s) => s.aheadMs))
        : null;

      runs.push({
        run,
        clickPerfNow: clickAt === null ? null : Math.round(clickAt),
        loadstartMs: first('loadstart'),
        loadedmetadataMs: first('loadedmetadata'),
        canplayMs: first('canplay'),
        playingEventMs: first('playing'),
        audioLiveMs:
          clickAt !== null && firstLive
            ? Math.round(firstLive.t - clickAt)
            : null,
        firstBufferedAheadMs: firstAhead,
        maxBufferedAheadMsFirstWindow: maxAhead,
        generation: snapshot.generation,
        audioSrc: snapshot.audioSrc,
        latencyHintMs: snapshot.estimatedLatencyMs,
        streamRequests: streamRequests.length,
        audioEvents: dump.audioEvents.map((e) => ({
          name: e.name,
          atMs: clickAt === null ? null : Math.round(e.t - clickAt),
          readyState: e.readyState,
        })),
      });

      if (run < 3) await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
    }

    await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
    const summary = {
      mode: 'synthetic audio, mock provider, fault proxy in pass mode',
      viewport: '1280x720',
      server: base,
      lease: leaseReport,
      streamTtfb: ttfb,
      runs,
      clickToAudioLiveMs: runs.map((r) => r.audioLiveMs),
      clickToPlayingEventMs: runs.map((r) => r.playingEventMs),
    };
    writeJson('initial-playback.json', summary);

    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect(run.audioLiveMs).not.toBeNull();
      expect(run.audioLiveMs).toBeLessThan(25_000);
      expect(run.audioSrc).toContain('/stream');
    }
  });

  test('steady state, 60 s at 250 ms', async ({ page }) => {
    test.setTimeout(160_000);
    await login(page, base);
    await resetMockPosition(page, base);
    await startListening(page, base);
    const startState = await getState(page, base);

    await startSampler(page, 250);
    await page.waitForTimeout(60_000);
    const dump = await stopSampler(page);
    const endState = await getState(page, base);

    const live = dump.samples.filter((s) => s.live);
    expect(live.length).toBeGreaterThan(100);
    const first = live[0];
    const last = live[live.length - 1];
    const wallMs = last.t - first.t;
    const mediaMs = (last.ct - first.ct) * 1000;
    const displayedMs = last.displayed - first.displayed;
    const ahead = live.map((s) => s.aheadMs).filter((v) => v >= 0);
    const pausedSamples = dump.samples.filter((s) => s.paused).length;

    const summary = {
      mode: 'synthetic audio, mock provider, fault proxy in pass mode',
      viewport: '1280x720',
      intervalMs: 250,
      sampleCount: dump.samples.length,
      liveSampleCount: live.length,
      wallMs: Math.round(wallMs),
      mediaMs: Math.round(mediaMs),
      mediaClockRatio: wallMs > 0 ? Math.round((mediaMs / wallMs) * 10000) / 10000 : null,
      displayedDeltaMs: Math.round(displayedMs),
      displayedMediaRatio:
        mediaMs > 0 ? Math.round((displayedMs / mediaMs) * 10000) / 10000 : null,
      bufferedAheadMs: stats(ahead),
      pausedSamples,
      serverPlayingAtStart: startState.playing,
      serverPlayingAtEnd: endState.playing,
      serverPositionAtStart: startState.positionMs,
      serverPositionAtEnd: endState.positionMs,
      latencyHintMs: (await diag(page)).estimatedLatencyMs,
      lastAudioStateText: dump.samples[dump.samples.length - 1].stateText,
      samples: dump.samples,
    };
    writeJson('steady-state.json', summary);

    expect(summary.mediaClockRatio).toBeGreaterThan(0.9);
    expect(summary.mediaClockRatio).toBeLessThan(1.1);
    expect(summary.bufferedAheadMs).not.toBeNull();
    await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
  });

  test('interruption: 10 s /stream cut', async ({ page }) => {
    test.setTimeout(180_000);
    await login(page, base);
    await resetMockPosition(page, base);
    await startListening(page, base);
    await startSampler(page, 100);

    const before = await diag(page);
    const pageNowBeforeCut = await page.evaluate(() => performance.now());
    proxy.cutStream();
    const cutAt = pageNowBeforeCut;

    await page.waitForTimeout(10_000);
    const during = await diag(page);
    const pageNowBeforeRestore = await page.evaluate(() => performance.now());
    proxy.restoreStream();
    const pageNowAfterRestore = await page.evaluate(() => performance.now());
    const restoreAt = (pageNowBeforeRestore + pageNowAfterRestore) / 2;

    await expect
      .poll(() => page.evaluate(() => window.__raDiag.audioLive), {
        timeout: 40_000,
      })
      .toBe(true);
    await page.waitForTimeout(6000);
    const dump = await stopSampler(page);
    const after = await diag(page);

    const preRestore = dump.samples.filter((s) => s.t <= restoreAt);
    const postRestore = dump.samples.filter((s) => s.t > restoreAt);
    const lastCtBefore = preRestore.length
      ? Math.max(...preRestore.map((s) => s.ct))
      : 0;
    const firstLiveAfter = postRestore.find((s) => s.live) || null;
    const firstProgressAfter = postRestore.find((s) => s.ct > lastCtBefore + 0.05) || null;
    const recoveredLive = dump.samples.filter(
      (s) => s.live && s.t > restoreAt,
    );
    const firstLiveAt = recoveredLive.length ? recoveredLive[0].t : null;
    const offsetOf = (sample) => sample.displayed - sample.ct * 1000;
    const earlyOffsets = firstLiveAt
      ? recoveredLive
          .filter((s) => s.t >= firstLiveAt && s.t <= firstLiveAt + 1200)
          .map(offsetOf)
      : [];
    const lateOffsets = firstLiveAt
      ? recoveredLive
          .filter((s) => s.t >= firstLiveAt + 3000 && s.t <= firstLiveAt + 5600)
          .map(offsetOf)
      : [];
    let maxBackwardJumpMs = 0;
    for (let i = 1; i < recoveredLive.length; i += 1) {
      const jump = recoveredLive[i - 1].displayed - recoveredLive[i].displayed;
      if (jump > maxBackwardJumpMs) maxBackwardJumpMs = jump;
    }
    const displayedMinusServer = recoveredLive.map((s) => s.displayed - s.server);
    const displayedMinusAudioAxis = recoveredLive.map(offsetOf);
    const srcDuringCut = during.audioSrc;
    const srcChanged =
      Boolean(after.audioSrc) &&
      Boolean(before.audioSrc) &&
      after.audioSrc !== before.audioSrc;

    const summary = {
      mode: 'synthetic audio, mock provider, fault proxy (only /stream cut)',
      viewport: '1280x720',
      cutMs: 10_000,
      before: {
        generation: before.generation,
        audioSrc: before.audioSrc,
        currentTime: before.audioCurrentTime,
        audioLive: before.audioLive,
      },
      during: {
        generation: during.generation,
        audioSrc: during.audioSrc,
        currentTime: during.audioCurrentTime,
        audioLive: during.audioLive,
        audioStateText: during.listenerState,
        lastError: during.lastError,
      },
      after: {
        generation: after.generation,
        audioSrc: after.audioSrc,
        currentTime: after.audioCurrentTime,
        audioLive: after.audioLive,
        listenerState: after.listenerState,
      },
      cutAt,
      restoreAt: Math.round(restoreAt),
      restoreClockUncertaintyMs: Math.round(
        pageNowAfterRestore - pageNowBeforeRestore,
      ),
      restoreToAudioLiveMs: firstLiveAfter
        ? Math.round(firstLiveAfter.t - restoreAt)
        : null,
      restoreToFirstMediaProgressMs: firstProgressAfter
        ? Math.round(firstProgressAfter.t - restoreAt)
        : null,
      lastCurrentTimeBeforeRestore: lastCtBefore,
      generationIncreased: after.generation > before.generation,
      srcChanged,
      srcDuringCut,
      recoveryDisplayOffset: {
        note:
          'offset = displayedPositionMs - audioCurrentTime*1000 on the fresh stream; the mock server anchor is constant 0, so absolute track alignment is not observable',
        atFirstLiveMs: recoveredLive.length ? offsetOf(recoveredLive[0]) : null,
        earlyMs: stats(earlyOffsets),
        lateMs: stats(lateOffsets),
        maxBackwardJumpMs,
      },
      displayedMinusServerAnchorMs: stats(displayedMinusServer),
      displayedMinusAudioAxisMs: stats(displayedMinusAudioAxis),
      serverPositionAtRecovery: after.serverPositionMs,
      recoveredAudioCurrentTime: recoveredLive.length ? recoveredLive[0].ct : null,
      streamRequests: streamRequests.length,
      samples: dump.samples,
      sseTimeline: dump.sse,
      audioEvents: dump.audioEvents.map((e) => ({
        name: e.name,
        atMs: Math.round(e.t - cutAt),
        readyState: e.readyState,
      })),
    };
    writeJson('interruption-10s.json', summary);

    expect(summary.restoreToAudioLiveMs).not.toBeNull();
    expect(summary.srcChanged).toBe(true);
    expect(summary.generationIncreased).toBe(true);
    await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
  });

  test('track transition: SSE state to DOM title', async ({ page }) => {
    test.setTimeout(140_000);
    await login(page, base);

    // Start from a known fixture track, then play it through the normal path.
    await api(page, base, '/api/play-uri', {
      method: 'POST',
      data: JSON.stringify({ uri: TRACK_A }),
    });
    await page.waitForTimeout(800);
    await startListening(page, base);
    await expect(page.locator('#mini-title')).toHaveText('Discovery Track A', {
      timeout: 10_000,
    });

    const before = await diag(page);
    await resetProbeArrays(page);
    const commandAt = await page.evaluate(() => performance.now());
    const response = await api(page, base, '/api/play-uri', {
      method: 'POST',
      data: JSON.stringify({ uri: TRACK_B }),
    });
    expect(response.ok()).toBeTruthy();

    await expect(page.locator('#mini-title')).toHaveText('Discovery Track B', {
      timeout: 10_000,
    });
    await page.waitForTimeout(1500);
    const dump = await stopSampler(page);
    const after = await diag(page);

    const stateForB = dump.sse.find(
      (e) => e.type === 'state' && e.trackId === TRACK_B && e.t >= commandAt,
    );
    const titleForB = dump.titles.find(
      (e) => e.text === 'Discovery Track B' && e.t >= commandAt,
    );
    const latencyHintMs = stateForB ? stateForB.latencyHintMs : after.estimatedLatencyMs;
    const delayMs =
      stateForB && titleForB ? Math.round(titleForB.t - stateForB.t) : null;

    const summary = {
      mode: 'synthetic audio, mock provider, raw POST /api/play-uri',
      viewport: '1280x720',
      fromTrack: 'Discovery Track A',
      toTrack: 'Discovery Track B',
      latencyHintMs,
      sseStateAt: stateForB ? Math.round(stateForB.t) : null,
      titleChangeAt: titleForB ? Math.round(titleForB.t) : null,
      sseStateToTitleMs: delayMs,
      expectedTitleDelayMs: latencyHintMs,
      rawSseTrackId: stateForB ? stateForB.trackId : null,
      rawSseTitle: stateForB ? stateForB.title : null,
      before: {
        generation: before.generation,
        audioSrc: before.audioSrc,
        currentTime: before.audioCurrentTime,
        displayed: Math.round(before.displayedPositionMs),
        trackKey: before.trackKey,
      },
      after: {
        generation: after.generation,
        audioSrc: after.audioSrc,
        currentTime: after.audioCurrentTime,
        displayed: Math.round(after.displayedPositionMs),
        trackKey: after.trackKey,
      },
      audioTimelineRestarted: after.audioCurrentTime + 0.5 < before.audioCurrentTime,
      audioSrcChanged: after.audioSrc !== before.audioSrc,
      generationChanged: after.generation !== before.generation,
      audioCurrentTimeDelta: Math.round((after.audioCurrentTime - before.audioCurrentTime) * 1000),
      titleTimeline: dump.titles,
      sseTimeline: dump.sse,
    };
    writeJson('track-transition.json', summary);

    expect(delayMs).not.toBeNull();
    expect(delayMs).toBeGreaterThanOrEqual(0);
    expect(delayMs).toBeLessThan(5000);
    // The contract delays the title by the latency hint while audio is live.
    expect(delayMs).toBeGreaterThanOrEqual(Math.max(0, latencyHintMs - 120));
    await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
  });

  test('seek: direct /api/seek plus the UI seek path', async ({ page }) => {
    test.setTimeout(150_000);
    await login(page, base);
    await resetMockPosition(page, base);
    await startListening(page, base);
    await openPlayer(page);

    const state = await getState(page, base);
    const durationMs = Number(state.track.durationMs) || 200_000;
    const directTarget = Math.round(durationMs * 0.6);
    const before = await diag(page);

    await startSampler(page, 250);
    const commandAt = await page.evaluate(() => performance.now());
    const directResponse = await api(page, base, '/api/seek', {
      method: 'POST',
      data: JSON.stringify({ positionMs: directTarget }),
    });
    expect(directResponse.ok()).toBeTruthy();
    await expect
      .poll(async () => (await getState(page, base)).positionMs, {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(directTarget - 1000);
    const directServerPosition = (await getState(page, base)).positionMs;
    await page.waitForTimeout(8000);

    const directDump = await stopSampler(page);
    const directSettled = directDump.samples.filter(
      (s) => s.t > commandAt + 500,
    );
    const directLast = directSettled[directSettled.length - 1] || null;
    const within = directSettled.find(
      (s) => Math.abs(s.displayed - directTarget) <= 3000,
    );
    let maxDisplayedJumpMs = 0;
    let lastJumpIndex = 0;
    for (let i = 1; i < directSettled.length; i += 1) {
      const jump = Math.abs(
        directSettled[i].displayed - directSettled[i - 1].displayed,
      );
      if (jump > maxDisplayedJumpMs) maxDisplayedJumpMs = jump;
      if (jump > 1000) lastJumpIndex = i;
    }
    const afterJump = directSettled.slice(lastJumpIndex);
    const directRate =
      afterJump.length > 1 && afterJump[afterJump.length - 1].t > afterJump[0].t
        ? Math.round(
            ((afterJump[afterJump.length - 1].displayed - afterJump[0].displayed) /
              (afterJump[afterJump.length - 1].t - afterJump[0].t)) *
              10000,
          ) / 10000
        : null;

    // Secondary observation: the app's own seek path re-anchors the audio
    // clock. This is the path a user actually takes; the direct API call above
    // is the requested measurement and is reported separately.
    const uiTarget = Math.round(durationMs * 0.3);
    await page.locator('#seek').fill(String(uiTarget));
    await expect
      .poll(async () => (await getState(page, base)).positionMs, {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(uiTarget - 1000);
    const uiCommandAt = await page.evaluate(() => performance.now());
    await startSampler(page, 250);
    await page.waitForTimeout(4000);
    const uiDump = await stopSampler(page);
    const uiSettled = uiDump.samples.filter((s) => s.t > uiCommandAt + 800);
    const uiFirst = uiSettled[0] || null;
    const uiLast = uiSettled[uiSettled.length - 1] || null;

    const latencyHintMs = before.estimatedLatencyMs;
    const summary = {
      mode: 'synthetic audio, mock provider; live stream has no media seek',
      viewport: '1280x720',
      durationMs,
      latencyHintMs,
      directApiSeek: {
        targetMs: directTarget,
        serverPositionAfter: directServerPosition,
        displayedBefore: Math.round(before.displayedPositionMs),
        displayedLast: directLast ? directLast.displayed : null,
        deviationFromTargetMs: directLast ? directLast.displayed - directTarget : null,
        deviationFromTargetMinusLatencyMs: directLast
          ? directLast.displayed - (directTarget - latencyHintMs)
          : null,
        reachedWithin3sMs: within ? Math.round(within.t - commandAt) : null,
        observedDisplayedJumpMs: maxDisplayedJumpMs,
        advancedAtApprox1xAfterLastJump: directRate,
      },
      uiSeek: {
        targetMs: uiTarget,
        displayedFirst: uiFirst ? uiFirst.displayed : null,
        displayedLast: uiLast ? uiLast.displayed : null,
        deviationFromTargetMs: uiFirst ? uiFirst.displayed - uiTarget : null,
        within3sTolerance: uiFirst
          ? Math.abs(uiFirst.displayed - uiTarget) <= 3000
          : false,
        advancedAtApprox1x:
          uiFirst && uiLast && uiLast.t > uiFirst.t
            ? Math.round(
                ((uiLast.displayed - uiFirst.displayed) / (uiLast.t - uiFirst.t)) *
                  10000,
              ) / 10000
            : null,
      },
      directSamples: directDump.samples,
      uiSamples: uiDump.samples,
    };
    writeJson('seek.json', summary);

    expect(summary.uiSeek.within3sTolerance).toBe(true);
    await pauseViaUi(page, base, '#playpause');
    await api(page, base, '/api/seek', {
      method: 'POST',
      data: JSON.stringify({ positionMs: 0 }),
    });
  });
});

// ---------------------------------------------------------------------------
// Screenshots (both viewports). Each state is captured independently so a
// failure cannot blank the rest of the matrix.

test.describe('screenshots', () => {
  let proxy;
  let base;
  let fastProxy;
  let fastBase;

  test.beforeAll(async () => {
    proxy = createFaultProxy({ targetPort: TARGET_PORT });
    await proxy.listen();
    base = proxy.url;

    fastProxy = createFaultProxy({ targetPort: SHOTS_PORT });
    await fastProxy.listen();
    fastBase = fastProxy.url;
  });

  test.afterAll(async () => {
    if (proxy) await proxy.close();
    if (fastProxy) await fastProxy.close();
  });

  test.beforeEach(async ({ page }) => {
    await installProbes(page);
  });

  test('screenshot: idle Home with mini player', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page, base);
    // Deterministic fixture track for the whole screenshot matrix.
    await api(page, base, '/api/play-uri', {
      method: 'POST',
      data: JSON.stringify({ uri: TRACK_A }),
    });
    await expect(page.locator('#track-title')).toHaveText('Discovery Track A');
    await pauseViaUi(page, base, '#mini-playpause:visible, #playpause:visible');
    await expect(page.locator('#mini-player:visible, #view-player:visible')).toBeVisible();
    await expect(page.locator('#view-home')).toBeVisible();

    const captures = [];
    for (const viewport of VIEWPORTS) {
      captures.push(await capture(page, 'idle-home-mini-player', viewport));
    }
    writeJson('screenshot-idle.json', { captures });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }
  });

  test('screenshot: Now Playing while audio is live', async ({ page }) => {
    test.setTimeout(140_000);
    await login(page, base);
    await startListening(page, base);
    await openPlayer(page);
    await expect(page.locator('#audio-state')).toHaveText(/Audio live/i, {
      timeout: 15_000,
    });

    const captures = [];
    for (const viewport of VIEWPORTS) {
      captures.push(
        await capture(page, 'now-playing-live', viewport, '#audio-state'),
      );
    }
    writeJson('screenshot-now-playing.json', {
      captures,
      audioStateText: await page.locator('#audio-state').textContent(),
    });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }
    await pauseViaUi(page, base, '#playpause');
  });

  test('screenshot: takeover confirmation dialog', async ({ browser, page }) => {
    test.setTimeout(150_000);
    await login(page, base);
    await startListening(page, base);
    await openPlayer(page);
    const owner = await diag(page);

    const second = await browser.newContext({ viewport: DESKTOP });
    const other = await second.newPage();
    await installProbes(other);
    await login(other, base);
    // The first device owns the lease. Make the second device's control show
    // Play (a pause command is allowed for non-owners) and then attempt Play,
    // which triggers the busy notice and the explicit takeover dialog.
    await api(other, base, '/api/pause', { method: 'POST', data: '{}' });
    await expect(other.locator('#mini-playpause:visible, #playpause:visible')).toHaveAttribute(
      'aria-label',
      'Play',
      { timeout: 15_000 },
    );
    await other.locator('#mini-playpause:visible, #playpause:visible').click();
    await expect(other.locator('#listener-notice')).toBeVisible({
      timeout: 15_000,
    });
    await expect(other.locator('#listener-notice-text')).toContainText(
      /another device/i,
    );
    await expect(other.locator('#listener-notice-action')).toBeVisible();
    await other.locator('#listener-notice-action').click();
    await expect(other.locator('#takeover-dialog')).toBeVisible();
    await expect(other.locator('#takeover-confirm')).toBeFocused();

    const captures = [];
    const geometry = [];
    for (const viewport of VIEWPORTS) {
      captures.push(await capture(other, 'takeover-confirmation', viewport));
      geometry.push(
        await other.evaluate(() => {
          const dialog = document.getElementById('takeover-dialog');
          const panel = dialog ? dialog.querySelector('.takeover-panel') : null;
          const rect = panel ? panel.getBoundingClientRect() : null;
          return {
            viewport: { width: window.innerWidth, height: window.innerHeight },
            panel: rect
              ? {
                  left: Math.round(rect.left),
                  top: Math.round(rect.top),
                  right: Math.round(rect.right),
                  bottom: Math.round(rect.bottom),
                }
              : null,
            usable:
              Boolean(rect) &&
              rect.left >= -1 &&
              rect.top >= -1 &&
              rect.right <= window.innerWidth + 1 &&
              rect.bottom <= window.innerHeight + 1,
          };
        }),
      );
    }
    writeJson('screenshot-takeover.json', {
      captures,
      geometry,
      ownerGeneration: owner.generation,
      noticeText: await other.locator('#listener-notice-text').textContent(),
    });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }
    for (const item of geometry) {
      expect(item.usable, JSON.stringify(item)).toBe(true);
    }

    await second.close();
  });

  test('screenshot: audio interrupted / reconnecting', async ({ page }) => {
    test.setTimeout(160_000);
    await login(page, base);
    await startListening(page, base);
    await openPlayer(page);

    proxy.cutStream();
    await expect(page.locator('#audio-state')).toHaveText(
      /interrupted|reconnecting/i,
      { timeout: 15_000 },
    );

    const captures = [];
    for (const viewport of VIEWPORTS) {
      captures.push(
        await capture(
          page,
          'audio-interrupted-reconnecting',
          viewport,
          '#audio-state',
        ),
      );
    }
    writeJson('screenshot-interrupted.json', {
      captures,
      audioStateText: await page.locator('#audio-state').textContent(),
      diag: await diag(page),
    });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }

    proxy.restoreStream();
    await expect
      .poll(() => page.evaluate(() => window.__raDiag.audioLive), {
        timeout: 40_000,
      })
      .toBe(true);
    await pauseViaUi(page, base, '#playpause');
  });

  test('screenshot: paused but syncing (all requests blocked)', async ({ page }) => {
    test.setTimeout(160_000);
    await login(page, base);
    await startListening(page, base);
    await openPlayer(page);

    proxy.blockAll();
    await page.locator('#playpause').click();
    await expect(page.locator('#audio-state')).toHaveText(
      /Paused\s*[—-]\s*syncing/i,
      { timeout: 10_000 },
    );

    const captures = [];
    for (const viewport of VIEWPORTS) {
      captures.push(
        await capture(page, 'paused-syncing', viewport, '#audio-state'),
      );
    }
    writeJson('screenshot-paused-syncing.json', {
      captures,
      audioStateText: await page.locator('#audio-state').textContent(),
      diag: await diag(page),
    });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }

    proxy.unblock();
    await expect
      .poll(
        async () => {
          const state = await getState(page, base);
          return state.intent ? state.intent.kind : null;
        },
        { timeout: 30_000 },
      )
      .toBe('pause');
  });

  test('screenshot: explicit play required (fast policy on 8193)', async ({
    page,
  }) => {
    test.setTimeout(160_000);
    await login(page, fastBase);
    await startListening(page, fastBase);
    await openPlayer(page);

    const stateBefore = await getState(page, fastBase);
    fastProxy.cutStream();
    await expect(page.locator('#audio-state')).toHaveText(
      /Connection lost\. Press play to resume/i,
      { timeout: 25_000 },
    );
    const stateAfter = await getState(page, fastBase);

    const captures = [];
    for (const viewport of VIEWPORTS) {
      captures.push(
        await capture(page, 'explicit-play-required', viewport, '#audio-state'),
      );
    }
    writeJson('screenshot-explicit-play.json', {
      captures,
      audioStateText: await page.locator('#audio-state').textContent(),
      listenerBefore: stateBefore.listener,
      listenerAfter: stateAfter.listener,
      playingAtCapture: stateAfter.playing,
      recovery: stateBefore.listener
        ? {
            graceMs: stateBefore.listener.graceMs,
            windowMs: stateBefore.listener.windowMs,
          }
        : null,
      diag: await diag(page),
    });
    for (const captureInfo of captures) {
      expect(captureInfo.overflowPx).toBeLessThanOrEqual(1);
    }

    fastProxy.restoreStream();
    await page.waitForTimeout(2000);
    expect((await getState(page, fastBase)).playing).toBe(false);
  });
});
