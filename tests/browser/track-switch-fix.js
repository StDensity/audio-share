// Focused measurement harness for the live-audio track selection fix.
//
// Runs the same scenario against a control container (mock provider +
// synthetic audio) and writes a JSON report under
// tests/browser/artifacts/track-switch-fix/.
//
// Usage (from tests/browser):
//   node track-switch-fix.js <port> <label>
// Example:
//   node track-switch-fix.js 8191 baseline
//   node track-switch-fix.js 8192 new
const { chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.argv[2] || 8192);
const LABEL = process.argv[3] || `port-${PORT}`;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = process.env.CONTROL_TOKEN || 'dev-insecure-control-token-change-me';
const ARTIFACT_DIR = path.join(__dirname, 'artifacts', 'track-switch-fix');
const PLAY_BUTTON = '#mini-playpause:visible, #playpause:visible';

const TRACKS = {
  A: { title: 'Discovery Track A', key: '0000000000000000000001', uri: 'spotify:track:0000000000000000000001' },
  B: { title: 'Discovery Track B', key: '0000000000000000000002', uri: 'spotify:track:0000000000000000000002' },
};

async function installProbe(page) {
  await page.addInitScript(() => {
    const probe = {
      samples: [],
      clicks: [],
      mutedEvents: [],
      audioEvents: [],
      titles: [],
      sse: [],
    };
    window.__ts = probe;
    window.__tsPlayState = () => {
      let button = null;
      for (const id of ['mini-playpause', 'playpause']) {
        const candidate = document.getElementById(id);
        if (candidate && candidate.getClientRects().length > 0) {
          button = candidate;
          break;
        }
      }
      const controls = document.getElementById('controls');
      return {
        found: Boolean(button),
        disabled: Boolean(button && button.disabled),
        ariaLabel: button ? button.getAttribute('aria-label') || '' : '',
        controlsBusy: Boolean(controls && controls.getAttribute('aria-busy') === 'true'),
      };
    };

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
                // Ignore non-JSON frames.
              }
              probe.sse.push({
                type,
                t: performance.now(),
                trackId: payload && payload.track ? payload.track.trackId : null,
                trackUri: payload && payload.track ? payload.track.uri : null,
                trackKey: payload && payload.trackKey ? payload.trackKey : null,
                title: payload && payload.track ? payload.track.title : null,
                playing: payload ? Boolean(payload.playing) : null,
                listenerState: payload && payload.listener ? payload.listener.state : null,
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

    document.addEventListener(
      'click',
      (event) => {
        const target = event.target;
        const button = target && target.closest ? target.closest('.row-play,#mini-playpause,#playpause') : null;
        if (!button) return;
        const row = button.closest ? button.closest('.track-row') : null;
        const titleNode = row ? row.querySelector('.row-title') : null;
        probe.clicks.push({
          t: performance.now(),
          id: button.id || button.className,
          track: titleNode ? titleNode.textContent : '',
        });
      },
      true,
    );

    let attached = false;
    const attach = () => {
      if (attached) return;
      if (!document.getElementById('track-title') || !document.getElementById('audio')) return;
      attached = true;
      for (const id of ['track-title', 'mini-title']) {
        const node = document.getElementById(id);
        if (!node) continue;
        const record = () => {
          probe.titles.push({ id, t: performance.now(), text: node.textContent });
        };
        new MutationObserver(record).observe(node, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        record();
      }
      const audio = document.getElementById('audio');
      audio.addEventListener('volumechange', () => {
        probe.mutedEvents.push({ t: performance.now(), muted: Boolean(audio.muted) });
      });
      for (const name of ['emptied', 'loadstart', 'playing', 'pause', 'waiting', 'error', 'ended', 'seeked']) {
        audio.addEventListener(name, () => {
          probe.audioEvents.push({
            name,
            t: performance.now(),
            ct: Number(audio.currentTime) || 0,
            muted: Boolean(audio.muted),
            src: audio.getAttribute('src') || '',
          });
        });
      }
      setInterval(() => {
        const a = document.getElementById('audio');
        const d = window.__raDiag;
        let end = 0;
        if (a && a.buffered && a.buffered.length) {
          try {
            end = a.buffered.end(a.buffered.length - 1);
          } catch {
            end = 0;
          }
        }
        probe.samples.push({
          t: performance.now(),
          ct: a ? Number(a.currentTime) || 0 : 0,
          end,
          muted: a ? Boolean(a.muted) : false,
          paused: a ? Boolean(a.paused) : true,
          readyState: a ? a.readyState : -1,
          src: a ? a.currentSrc || a.getAttribute('src') || '' : '',
          live: Boolean(d && d.audioLive),
          wanted: Boolean(d && d.audioWanted),
          interrupted: Boolean(d && d.audioInterrupted),
          trackKey: d ? d.trackKey || '' : '',
          displayedPositionMs: d ? d.displayedPositionMs : null,
          serverPositionMs: d ? d.serverPositionMs : null,
          generation: d ? d.generation : 0,
        });
      }, 20);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', attach);
    } else {
      attach();
    }
    // React can mount after DOMContentLoaded. Observe the first render, then
    // disconnect once the title and audio probes are attached.
    const mounted = new MutationObserver(() => {
      attach();
      if (attached) mounted.disconnect();
    });
    mounted.observe(document, { childList: true, subtree: true });
  });
}

async function api(page, route, options = {}) {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((cookie) => cookie.name === 'ra_control_csrf')?.value || '';
  const headers = {
    Origin: BASE,
    'X-Control-CSRF': csrf,
    ...(options.headers || {}),
  };
  if (options.data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await page.context().request.fetch(`${BASE}${route}`, { ...options, headers });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

async function getState(page) {
  const res = await api(page, '/api/state');
  return res.body;
}

async function login(page) {
  await page.goto(`${BASE}/login`);
  await page.locator('#token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await page.locator('#view-home').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#home-recent .track-row').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#mini-player:visible, #view-player:visible').waitFor({ state: 'visible', timeout: 15000 });
}

async function resetPlayback(page, uri = TRACKS.A.uri) {
  await api(page, '/api/pause', { method: 'POST', data: '{}' });
  await api(page, '/api/play-uri', { method: 'POST', data: JSON.stringify({ uri }) });
  await api(page, '/api/pause', { method: 'POST', data: '{}' });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const state = await getState(page);
    if (state && state.playing === false) return;
    await page.waitForTimeout(100);
  }
  throw new Error('resetPlayback timed out waiting for paused state');
}

async function triggerUiTakeover(page) {
  const play = page.locator(PLAY_BUTTON);
  await play.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(
    () => {
      const state = window.__tsPlayState();
      return state.found && !state.disabled;
    },
    null,
    { timeout: 15000 },
  );
  if ((await play.getAttribute('aria-label')) === 'Pause') {
    await play.click();
    await page.waitForFunction(
      () => window.__tsPlayState().ariaLabel === 'Play',
      null,
      { timeout: 12000 },
    );
  }
  await play.click();
  const notice = page.locator('#listener-notice');
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await page.evaluate(() => Boolean(window.__raDiag && window.__raDiag.audioLive))) break;
    const visible = await notice.isVisible().catch(() => false);
    if (visible) {
      const text = (await notice.textContent()) || '';
      if (/another device/i.test(text)) {
        await page.locator('#listener-notice-action').click();
        await page.locator('#takeover-dialog').waitFor({ state: 'visible', timeout: 5000 });
        await page.locator('#takeover-confirm').click();
        break;
      }
    }
    await page.waitForTimeout(200);
  }
}

async function waitLive(page, timeout = 35000) {
  await page.waitForFunction(() => Boolean(window.__raDiag && window.__raDiag.audioLive), null, { timeout });
}

async function startListening(page) {
  await login(page);
  await resetPlayback(page);
  await triggerUiTakeover(page);
  await waitLive(page);
  await page.waitForTimeout(500);
}

async function newSession(browser, { latencyMs = 0 } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const reqs = { stream: 0, streamTimes: [], postDurations: [] };
  const consoleLines = [];
  const inFlightPosts = new Map();
  page.on('request', (request) => {
    let pathname = '';
    try {
      pathname = new URL(request.url()).pathname;
    } catch {
      pathname = request.url();
    }
    if (request.method() === 'GET' && pathname === '/stream') {
      reqs.stream += 1;
      reqs.streamTimes.push(Date.now());
    }
    if (request.method() === 'POST' && pathname === '/api/play-uri') {
      inFlightPosts.set(request, Date.now());
    }
  });
  page.on('response', (response) => {
    let pathname = '';
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      pathname = response.url();
    }
    if (pathname === '/api/play-uri' && inFlightPosts.has(response.request())) {
      reqs.postDurations.push(Date.now() - inFlightPosts.get(response.request()));
      inFlightPosts.delete(response.request());
    }
  });
  page.on('console', (message) => {
    const text = message.text();
    if (/\[ra\]/.test(text)) consoleLines.push({ t: Date.now(), text });
  });
  if (latencyMs > 0) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    try {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: latencyMs,
        downloadThroughput: -1,
        uploadThroughput: -1,
        connectionType: 'wifi',
      });
    } catch {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: latencyMs,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }
  }
  await installProbe(page);
  return { context, page, reqs, consoleLines };
}

async function resetProbe(page) {
  await page.evaluate(() => {
    const p = window.__ts;
    p.samples = [];
    p.clicks = [];
    p.mutedEvents = [];
    p.audioEvents = [];
    p.titles = [];
    p.sse = [];
  });
}

async function clickTrack(page, title) {
  const row = page
    .locator('#home-recent .track-row')
    .filter({ has: page.locator('.row-title', { hasText: title }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10000 });
  await row.locator('.row-play').click();
}

async function waitTrack(page, track, timeout = 20000) {
  await page.waitForFunction(
    ({ title, key }) => {
      const d = window.__raDiag;
      const audio = document.getElementById('audio');
      const titleText = document.getElementById('track-title')?.textContent || '';
      const miniText = document.getElementById('mini-title')?.textContent || '';
      const keyOk = Boolean(d && (d.trackKey || '').includes(key));
      const titleOk = titleText === title || miniText === title;
      const liveOk = Boolean(d && d.audioLive);
      const unmuted = Boolean(audio && !audio.muted);
      const notPaused = Boolean(audio && !audio.paused);
      const playing =
        Boolean(audio) &&
        !audio.seeking &&
        audio.readyState >= 3 &&
        (Number(audio.currentTime) || 0) > 0.05;
      return keyOk && titleOk && liveOk && unmuted && notPaused && playing;
    },
    { title: track.title, key: track.key },
    { timeout },
  );
}

function analyzeSelections(probe, targets) {
  const clicks = probe.clicks.filter((c) => c.track);
  const results = [];
  for (let i = 0; i < Math.min(clicks.length, targets.length); i += 1) {
    const click = clicks[i];
    const clickT = click.t;
    const nextClickT = i + 1 < clicks.length ? clicks[i + 1].t : null;
    const maxSampleT = probe.samples.length ? probe.samples[probe.samples.length - 1].t : clickT;
    const endT = nextClickT != null ? nextClickT : maxSampleT;
    const target = targets[i];
    const samples = probe.samples.filter((s) => s.t >= clickT && s.t <= endT);
    const stateHit = samples.find((s) => (s.trackKey || '').includes(target.key));
    const uiTitleHit = probe.titles.find(
      (e) => e.t >= clickT && e.t <= endT && e.text === target.title,
    );
    let stalledMs = 0;
    for (let j = 1; j < samples.length; j += 1) {
      const dt = samples[j].t - samples[j - 1].t;
      if (samples[j].ct <= samples[j - 1].ct + 0.002) stalledMs += dt;
    }
    const muteEv = probe.mutedEvents.find((e) => e.t >= clickT && e.t <= endT && e.muted);
    const unmuteEv = muteEv
      ? probe.mutedEvents.find((e) => e.t > muteEv.t && e.t <= endT && !e.muted)
      : null;
    const restartEv = probe.audioEvents.find(
      (e) => e.t >= clickT && e.t <= endT && (e.name === 'emptied' || e.name === 'loadstart'),
    );
    const staleStop = muteEv ? muteEv.t : restartEv ? restartEv.t : null;
    const staleMs = staleStop != null ? staleStop - clickT : null;
    const mutedMs = muteEv ? (unmuteEv ? unmuteEv.t : endT) - muteEv.t : 0;
    results.push({
      selection: i + 1,
      target: target.title,
      clickMs: clickT,
      stateOrDiagLatencyMs: stateHit ? stateHit.t - clickT : null,
      uiTitleLatencyMs: uiTitleHit ? uiTitleHit.t - clickT : null,
      timelineStallMs: Math.round(stalledMs),
      mutedMs: Math.round(mutedMs),
      staleMs: staleMs != null ? Math.round(staleMs) : null,
      staleStop: muteEv ? 'muted' : restartEv ? restartEv.name : null,
      unmutedAfter: muteEv ? Boolean(unmuteEv) : null,
    });
  }
  return results;
}

function summarize(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const sum = nums.reduce((a, b) => a + b, 0);
  const at = (p) => nums[Math.min(nums.length - 1, Math.floor((p / 100) * nums.length))];
  return {
    n: nums.length,
    min: Math.round(nums[0]),
    avg: Math.round(sum / nums.length),
    p50: Math.round(at(50)),
    max: Math.round(nums[nums.length - 1]),
  };
}

function summarizeSelections(selections) {
  return {
    stateOrDiagLatencyMs: summarize(selections.map((s) => s.stateOrDiagLatencyMs)),
    uiTitleLatencyMs: summarize(selections.map((s) => s.uiTitleLatencyMs)),
    timelineStallMs: summarize(selections.map((s) => s.timelineStallMs)),
    mutedMs: summarize(selections.map((s) => s.mutedMs)),
    staleMs: summarize(selections.map((s) => s.staleMs)),
  };
}

async function fiveSelections(browser, { latencyMs = 0 } = {}) {
  const session = await newSession(browser, { latencyMs });
  const { page, reqs, consoleLines } = session;
  await startListening(page);
  await resetProbe(page);
  const streamBefore = reqs.stream;
  const targets = [
    { title: TRACKS.B.title, key: TRACKS.B.key },
    { title: TRACKS.A.title, key: TRACKS.A.key },
    { title: TRACKS.B.title, key: TRACKS.B.key },
    { title: TRACKS.A.title, key: TRACKS.A.key },
    { title: TRACKS.B.title, key: TRACKS.B.key },
  ];
  for (const target of targets) {
    await clickTrack(page, target.title);
    await waitTrack(page, target, latencyMs > 0 ? 30000 : 20000);
    await page.waitForTimeout(650);
  }
  const probe = await page.evaluate(() => window.__ts);
  const diag = await page.evaluate(() => window.__raDiag);
  const selections = analyzeSelections(probe, targets);
  const streamDuringSelections = reqs.stream - streamBefore;
  const interruptionLogs = consoleLines.filter((line) => /\[ra\] interruption/.test(line.text));
  const streamStartLogs = consoleLines.filter((line) => /\[ra\] stream start/.test(line.text));
  const firstClickT = probe.clicks[0] ? probe.clicks[0].t : 0;
  const firstWindow = probe.samples
    .filter((s) => s.t >= firstClickT - 80 && s.t <= firstClickT + 1600)
    .map((s) => ({
      t: Math.round(s.t - firstClickT),
      ct: Math.round(s.ct * 1000) / 1000,
      end: Math.round(s.end * 1000) / 1000,
      muted: s.muted,
      paused: s.paused,
      ready: s.readyState,
      live: s.live,
      gen: s.generation,
      key: (s.trackKey || '').slice(-4),
    }));
  const result = {
    latencyMs,
    streamRequestsTotal: reqs.stream,
    streamRequestsDuringSelections: streamDuringSelections,
    streamStartLogs: streamStartLogs.length,
    interruptionLogs: interruptionLogs.length,
    postDurationsMs: reqs.postDurations,
    selections,
    summary: summarizeSelections(selections),
    firstSelectionTimeline: firstWindow,
    finalDiag: {
      audioLive: diag.audioLive,
      audioWanted: diag.audioWanted,
      audioInterrupted: diag.audioInterrupted,
      audioPaused: diag.audioPaused,
      trackKey: diag.trackKey,
      generation: diag.generation,
      recoveryAttempts: diag.recoveryAttempts,
      lastError: diag.lastError,
    },
    finalMuted: await page.evaluate(() => Boolean(document.getElementById('audio')?.muted)),
  };
  await session.context.close();
  return result;
}

async function rapidDoubleSelection(browser) {
  const session = await newSession(browser);
  const { page, reqs, consoleLines } = session;
  await startListening(page);
  await resetProbe(page);
  const streamBefore = reqs.stream;
  const firstPost = page.waitForResponse((response) => {
    try {
      return (
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/play-uri'
      );
    } catch {
      return false;
    }
  });
  await clickTrack(page, TRACKS.B.title);
  await firstPost;
  // Let the first selection enter the live-switch confirmation wait, then
  // supersede it while its POST is already resolved.
  await page.waitForTimeout(80);
  await clickTrack(page, TRACKS.A.title);
  await waitTrack(page, TRACKS.A, 15000);
  await page.waitForFunction(
    () => {
      const state = window.__tsPlayState();
      return state.found && !state.disabled && !state.controlsBusy;
    },
    null,
    { timeout: 8000 },
  );
  await page.waitForTimeout(400);
  const diag = await page.evaluate(() => window.__raDiag);
  const muted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const controls = await page.evaluate(() => window.__tsPlayState());
  const title = await page.locator('#track-title').textContent();
  const probe = await page.evaluate(() => window.__ts);
  const srcs = new Set(probe.samples.map((s) => s.src).filter(Boolean));
  const firstClickT = probe.clicks[0] ? probe.clicks[0].t : 0;
  const lastMutedEvent = probe.mutedEvents[probe.mutedEvents.length - 1] || null;
  const timeline = probe.samples
    .filter((s) => s.t >= firstClickT - 50)
    .filter((_, index) => index % 4 === 0)
    .map((s) => ({
      t: Math.round(s.t - firstClickT),
      ct: Math.round(s.ct * 1000) / 1000,
      muted: s.muted,
      paused: s.paused,
      live: s.live,
      key: (s.trackKey || '').slice(-4),
      srcTail: (s.src || '').split('=').pop().slice(-18),
    }));
  const result = {
    finalTrackTitle: title,
    finalTrackKey: diag.trackKey,
    audioLive: diag.audioLive,
    audioPaused: diag.audioPaused,
    audioWanted: diag.audioWanted,
    audioInterrupted: diag.audioInterrupted,
    muted,
    pendingCleared: controls.found && !controls.disabled && !controls.controlsBusy,
    lastMutedEvent,
    streamRequestsDuring: reqs.stream - streamBefore,
    distinctSrcs: srcs.size,
    interruptionLogs: consoleLines.filter((line) => /\[ra\] interruption/.test(line.text)).length,
    consoleLines: consoleLines.map((line) => line.text),
    clicks: probe.clicks.map((c) => c.track),
    timeline,
  };
  await session.context.close();
  return result;
}

async function boundedMutedSwitch(browser) {
  const session = await newSession(browser);
  const { page, reqs, consoleLines } = session;
  await startListening(page);
  let delayed = false;
  await page.route('**/api/play-uri', async (route) => {
    if (!delayed && route.request().method() === 'POST') {
      delayed = true;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    await route.continue().catch(() => {});
  });
  await resetProbe(page);
  const streamBefore = reqs.stream;
  await clickTrack(page, TRACKS.B.title);
  // The hard cap must unmute and refetch before the delayed POST resolves.
  await page.waitForFunction(
    () => {
      const d = window.__raDiag;
      const a = document.getElementById('audio');
      return Boolean(
        d &&
          d.audioLive &&
          a &&
          !a.muted &&
          !a.paused &&
          a.readyState >= 3 &&
          (Number(a.currentTime) || 0) > 0.05,
      );
    },
    null,
    { timeout: 10000 },
  );
  const fallbackAt = Date.now();
  const fallbackDiag = await page.evaluate(() => window.__raDiag);
  const fallbackStreamRequests = reqs.stream - streamBefore;
  await page.waitForFunction(
    () => {
      const state = window.__tsPlayState();
      return state.found && !state.disabled && !state.controlsBusy;
    },
    null,
    { timeout: 7000 },
  );
  await page.waitForTimeout(300);
  const settledDiag = await page.evaluate(() => window.__raDiag);
  const settledMuted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const settledControls = await page.evaluate(() => window.__tsPlayState());
  const title = await page.locator('#track-title').textContent();
  const probe = await page.evaluate(() => window.__ts);
  const endT = probe.samples.length ? probe.samples[probe.samples.length - 1].t : 0;
  const mutedSample = probe.samples.find((s) => s.muted);
  const unmutedSample = mutedSample
    ? probe.samples.find((s) => s.t > mutedSample.t && !s.muted)
    : null;
  const mutedMs = mutedSample ? (unmutedSample ? unmutedSample.t : endT) - mutedSample.t : null;
  const lastMutedEvent = probe.mutedEvents[probe.mutedEvents.length - 1] || null;

  let pauseWorked = false;
  let playWorked = false;
  const play = page.locator(PLAY_BUTTON);
  if ((await play.getAttribute('aria-label')) === 'Pause') {
    await play.click();
    try {
      await page.waitForFunction(
        () => {
          const d = window.__raDiag;
          return Boolean(d && !d.audioWanted && !d.audioLive && !d.pendingPause);
        },
        null,
        { timeout: 8000 },
      );
      pauseWorked = true;
    } catch {
      pauseWorked = false;
    }
  }
  if (pauseWorked) {
    const label = await play.getAttribute('aria-label');
    if (label === 'Play' || label === 'Start Spotify') {
      await play.click();
      try {
        await waitLive(page, 12000);
        playWorked = true;
      } catch {
        playWorked = false;
      }
    }
  }
  await page.waitForTimeout(300);
  const finalDiag = await page.evaluate(() => window.__raDiag);
  const finalMuted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const result = {
    mutedMs: mutedMs != null ? Math.round(mutedMs) : null,
    fallbackAtMs: fallbackAt,
    fallbackStreamRequests,
    fallbackLive: fallbackDiag.audioLive,
    settledTrackTitle: title,
    settledTrackKey: settledDiag.trackKey,
    settledAudioLive: settledDiag.audioLive,
    settledMuted,
    pendingCleared: settledControls.found && !settledControls.disabled && !settledControls.controlsBusy,
    controls: { pauseWorked, playWorked },
    finalAudioLive: finalDiag.audioLive,
    finalMuted,
    finalTrackKey: finalDiag.trackKey,
    streamRequestsTotal: reqs.stream - streamBefore,
    lastMutedEvent,
    mutedEvents: probe.mutedEvents,
    audioEvents: probe.audioEvents,
    interruptionLogs: consoleLines.filter((line) => /\[ra\] interruption/.test(line.text)).length,
  };
  await session.context.close();
  return result;
}

async function selectionWhilePaused(browser) {
  const session = await newSession(browser);
  const { page, reqs } = session;
  await startListening(page);
  await page.locator(PLAY_BUTTON).click();
  await page.waitForFunction(
    () => {
      const d = window.__raDiag;
      return d && !d.audioWanted && !d.audioLive && !d.pendingPause;
    },
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(300);
  await resetProbe(page);
  const streamBefore = reqs.stream;
  await clickTrack(page, TRACKS.B.title);
  await waitTrack(page, TRACKS.B);
  await page.waitForTimeout(400);
  const diag = await page.evaluate(() => window.__raDiag);
  const muted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const result = {
    trackKey: diag.trackKey,
    audioLive: diag.audioLive,
    muted,
    streamRequests: reqs.stream - streamBefore,
  };
  await session.context.close();
  return result;
}

async function pauseDuringPendingSwitch(browser) {
  const session = await newSession(browser, { latencyMs: 300 });
  const { page, reqs } = session;
  await startListening(page);
  await resetProbe(page);
  const streamBefore = reqs.stream;
  await clickTrack(page, TRACKS.B.title);
  await page.waitForFunction(
    () => {
      const state = window.__tsPlayState();
      return state.found && !state.disabled && state.ariaLabel === 'Pause';
    },
    null,
    { timeout: 8000 },
  );
  await page.locator(PLAY_BUTTON).click();
  await page.waitForFunction(
    () => {
      const d = window.__raDiag;
      return d && !d.audioWanted && !d.audioLive && !d.pendingPause;
    },
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(2000);
  const diag = await page.evaluate(() => window.__raDiag);
  const muted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const probe = await page.evaluate(() => window.__ts);
  const result = {
    audioWanted: diag.audioWanted,
    audioLive: diag.audioLive,
    pendingPause: diag.pendingPause,
    muted,
    streamRequestsDuring: reqs.stream - streamBefore,
    mutedEventCount: probe.mutedEvents.length,
    finalMutedEvent: probe.mutedEvents[probe.mutedEvents.length - 1] || null,
  };
  await session.context.close();
  return result;
}

async function takeoverScenario(browser) {
  const first = await newSession(browser);
  await startListening(first.page);
  const secondContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const secondPage = await secondContext.newPage();
  await installProbe(secondPage);
  await login(secondPage);
  const listenerId = await secondPage.evaluate(() => window.__raDiag.listenerId);
  const claim = await api(secondPage, '/api/listener/claim', {
    method: 'POST',
    data: JSON.stringify({ listenerId, takeover: true, gapMs: 0 }),
  });
  await secondPage.waitForTimeout(500);
  await first.page.waitForFunction(() => Boolean(window.__raDiag && window.__raDiag.superseded), null, {
    timeout: 10000,
  });
  const diag = await first.page.evaluate(() => window.__raDiag);
  const muted = await first.page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const result = {
    claimStatus: claim.status,
    firstSuperseded: diag.superseded,
    firstAudioLive: diag.audioLive,
    firstAudioWanted: diag.audioWanted,
    firstMuted: muted,
  };
  await secondContext.close();
  await first.context.close();
  return result;
}

async function offlinePauseScenario(browser) {
  const session = await newSession(browser);
  const { page, reqs } = session;
  await startListening(page);
  await resetProbe(page);
  const streamBefore = reqs.stream;
  await session.context.setOffline(true);
  await page.waitForFunction(
    () => {
      const d = window.__raDiag;
      return Boolean(d && !d.audioLive && d.audioInterrupted);
    },
    null,
    { timeout: 10000 },
  );
  const offlineDiag = await page.evaluate(() => window.__raDiag);
  const offlineMuted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  await session.context.setOffline(false);
  await waitLive(page, 25000);
  await page.waitForTimeout(800);
  const onlineDiag = await page.evaluate(() => window.__raDiag);
  const onlineMuted = await page.evaluate(() => Boolean(document.getElementById('audio')?.muted));
  const result = {
    offline: {
      audioLive: offlineDiag.audioLive,
      audioInterrupted: offlineDiag.audioInterrupted,
      muted: offlineMuted,
    },
    online: {
      audioLive: onlineDiag.audioLive,
      audioInterrupted: onlineDiag.audioInterrupted,
      muted: onlineMuted,
      recoveryAttempts: onlineDiag.recoveryAttempts,
      streamRequestsAfterOffline: reqs.stream - streamBefore,
    },
  };
  await session.context.close();
  return result;
}

(async () => {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const report = { label: LABEL, port: PORT, base: BASE, startedAt: new Date().toISOString() };
  const only = process.env.TRACK_SWITCH_ONLY || '';
  const wanted = (name) => !only || only === name;
  try {
    if (wanted('five')) {
      console.log(`[${LABEL}] 5 selections (no added latency)...`);
      report.fiveSelections = await fiveSelections(browser);
      console.log(`[${LABEL}] 5 selections (+300 ms CDP network latency)...`);
      report.latencySimulation = await fiveSelections(browser, { latencyMs: 300 });
    }
    if (wanted('rapid')) {
      console.log(`[${LABEL}] rapid double selection...`);
      report.rapidDoubleSelection = await rapidDoubleSelection(browser);
    }
    if (wanted('bounded')) {
      console.log(`[${LABEL}] bounded muted switch...`);
      report.boundedMutedSwitch = await boundedMutedSwitch(browser);
    }
    if (wanted('extra')) {
      console.log(`[${LABEL}] selection while paused...`);
      report.selectionWhilePaused = await selectionWhilePaused(browser);
      console.log(`[${LABEL}] pause during pending switch...`);
      report.pauseDuringPendingSwitch = await pauseDuringPendingSwitch(browser);
      console.log(`[${LABEL}] takeover...`);
      report.takeover = await takeoverScenario(browser);
      console.log(`[${LABEL}] offline/online...`);
      report.offlinePause = await offlinePauseScenario(browser);
    }
  } catch (error) {
    report.error = String(error && error.stack ? error.stack : error);
    console.error(error);
  } finally {
    await browser.close();
    report.finishedAt = new Date().toISOString();
    const file = path.join(ARTIFACT_DIR, `report-${LABEL}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(`[${LABEL}] wrote ${file}`);
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.error) process.exitCode = 1;
})();
