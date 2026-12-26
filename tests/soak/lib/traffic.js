// Synthetic but realistic traffic for the control service: four independent
// signed-in clients polling state, exercising discovery and transport, and
// holding an audio stream that is periodically reconnected.

import { ApiError, jitter, sleep } from "./client.js";

export const FIXTURE_URIS = {
  tracks: [
    "spotify:track:0000000000000000000001",
    "spotify:track:0000000000000000000002",
    "spotify:track:0000000000000000000003",
  ],
  album: "spotify:album:0000000000000000000201",
  playlist: "spotify:playlist:0000000000000000000301",
  artist: "spotify:artist:0000000000000000000101",
};

function statusOf(error) {
  return error instanceof ApiError ? error.status : 0;
}

function summaryOf(error) {
  if (error instanceof ApiError) {
    return `${error.message}${error.body ? ` (${String(error.body).slice(0, 120)})` : ""}`;
  }
  return error?.message || String(error);
}

export function createRunState() {
  return {
    startedAt: Date.now(),
    stopped: false,
    idle: false,
    hidden: false,
    phase: "startup",
    stopController: new AbortController(),
    counters: {
      statePolls: 0,
      stateOk: 0,
      stateFail: 0,
      stateAuthFail: 0,
      statePollsSteady: 0,
      stateOkSteady: 0,
      stateFailSteady: 0,
      stateDurations: [],
      stateDurationsSteady: [],
      discoveryCalls: 0,
      discoveryOk: 0,
      discoveryFail: 0,
      discoveryByKind: {},
      mutations: 0,
      mutationOk: 0,
      mutationFail: 0,
      mutationByKind: {},
      loginOk: 0,
      loginFail: 0,
      statusCalls: 0,
      statusFail: 0,
      streamConnections: 0,
      streamConnectFailures: 0,
      streamConnectFailuresSteady: 0,
      streamDisconnects: 0,
      streamReadErrors: 0,
      streamBytes: 0,
      streamDurations: [],
      activeStreams: 0,
    },
    errors: [],
    recovery: [],
  };
}

function bumpKind(map, kind, ok) {
  if (!map[kind]) map[kind] = { ok: 0, fail: 0 };
  map[kind][ok ? "ok" : "fail"] += 1;
}

export class Traffic {
  constructor({ config, clients, state, baseUrl }) {
    this.config = config;
    this.clients = clients;
    this.state = state;
    this.baseUrl = baseUrl;
    this.loops = [];
  }

  recordError(label, error) {
    const entry = {
      at: new Date().toISOString(),
      phase: this.state.phase,
      label,
      detail: summaryOf(error),
      status: statusOf(error),
    };
    this.state.errors.push(entry);
    if (this.state.errors.length > 50) this.state.errors.shift();
  }

  start() {
    this.clients.forEach((client, index) => {
      this.loops.push(this.run("state", index, () => this.stateLoop(client, index)));
      this.loops.push(this.run("stream", index, () => this.streamLoop(client, index)));
      this.loops.push(this.run("discovery", index, () => this.discoveryLoop(client, index)));
      this.loops.push(this.run("mutation", index, () => this.mutationLoop(client, index)));
      this.loops.push(this.run("status", index, () => this.statusLoop(client, index)));
    });
  }

  async run(name, index, loop) {
    try {
      await loop();
    } catch (error) {
      if (!this.state.stopController.signal.aborted) {
        this.recordError(`listener-${index}-${name}-loop`, error);
      }
    }
  }

  async stop() {
    this.state.stopController.abort();
    // Bound shutdown: a stuck socket must not prevent evidence from being
    // written. The process exits after cleanup anyway.
    await Promise.race([
      Promise.allSettled(this.loops),
      sleep(15000),
    ]);
  }

  async pauseUntil(predicate, signal) {
    while (!signal.aborted && predicate()) {
      await sleep(500, signal).catch(() => {});
    }
  }

  async stateLoop(client, index) {
    const signal = this.state.stopController.signal;
    await sleep(index * 120, signal).catch(() => {});
    while (!signal.aborted && !this.state.stopped) {
      if (this.state.idle) {
        await this.pauseUntil(() => this.state.idle || this.state.stopped, signal);
        continue;
      }
      const started = Date.now();
      const counters = this.state.counters;
      const steadyPhase = this.state.phase === "steady";
      counters.statePolls += 1;
      if (steadyPhase) counters.statePollsSteady += 1;
      try {
        const result = await client.state({ timeoutMs: 8000, signal });
        if (result.status !== 200 || !result.data || typeof result.data !== "object") {
          throw new ApiError(`unexpected state response ${result.status}`, {
            status: result.status,
            path: "/api/state",
          });
        }
        counters.stateOk += 1;
        if (steadyPhase) counters.stateOkSteady += 1;
        counters.stateDurations.push(result.durationMs);
        if (this.state.phase === "steady") {
          counters.stateDurationsSteady.push(result.durationMs);
          if (counters.stateDurationsSteady.length > 200000) {
            counters.stateDurationsSteady.shift();
          }
        }
        if (counters.stateDurations.length > 200000) counters.stateDurations.shift();
      } catch (error) {
        counters.stateFail += 1;
        if (steadyPhase) counters.stateFailSteady += 1;
        if (statusOf(error) === 401) counters.stateAuthFail += 1;
        if (counters.stateFail % 10 === 1) this.recordError(`listener-${index}-state`, error);
      }
      const duration = Date.now() - started;
      const base = this.state.hidden ? 5000 : 1000;
      await sleep(Math.max(200, base - (duration % base)) + jitter(80, 0.5), signal).catch(
        () => {},
      );
    }
  }

  async streamLoop(client, index) {
    const signal = this.state.stopController.signal;
    await sleep(500 + index * 250, signal).catch(() => {});
    let reconnectDelay = this.config.streamGapSec * 1000;
    while (!signal.aborted && !this.state.stopped) {
      if (this.state.idle) {
        await this.pauseUntil(() => this.state.idle || this.state.stopped, signal);
        continue;
      }

      const streamController = new AbortController();
      const onStop = () => streamController.abort(signal.reason);
      signal.addEventListener("abort", onStop, { once: true });

      const holdMs = jitter(this.config.streamHoldSec * 1000, 0.15);
      let holdTimer = setTimeout(
        () => streamController.abort(new Error("planned stream reconnect")),
        holdMs,
      );
      // Idle simulation stops the audio too, without waiting for the hold timer.
      const idleWatch = setInterval(() => {
        if (this.state.idle || this.state.stopped) {
          streamController.abort(new Error("idle or shutdown"));
        }
      }, 500);

      const counters = this.state.counters;
      counters.streamConnections += 1;
      counters.activeStreams += 1;
      const started = Date.now();
      let endedByPlan = false;
      try {
        await client.stream({
          signal: streamController.signal,
          onBytes: (bytes) => {
            counters.streamBytes += bytes;
          },
        });
        endedByPlan = true;
      } catch (error) {
        const status = statusOf(error);
        if (status === 0 && streamController.signal.aborted) {
          endedByPlan = true;
        } else if (status === 401) {
          counters.streamConnectFailures += 1;
          if (this.state.phase === "steady") counters.streamConnectFailuresSteady += 1;
          this.recordError(`listener-${index}-stream-auth`, error);
          // A rotated token invalidates every session; try one fresh login so
          // the loop recovers on its own after an operator-visible auth event.
          try {
            await client.login();
            counters.loginOk += 1;
          } catch (loginError) {
            counters.loginFail += 1;
            this.recordError(`listener-${index}-stream-relogin`, loginError);
          }
        } else {
          counters.streamConnectFailures += 1;
          if (this.state.phase === "steady") counters.streamConnectFailuresSteady += 1;
          this.recordError(`listener-${index}-stream`, error);
          reconnectDelay = Math.min(reconnectDelay * 2, 15000);
        }
      } finally {
        clearTimeout(holdTimer);
        clearInterval(idleWatch);
        signal.removeEventListener("abort", onStop);
        counters.activeStreams = Math.max(0, counters.activeStreams - 1);
        counters.streamDurations.push(Date.now() - started);
        if (endedByPlan) reconnectDelay = this.config.streamGapSec * 1000;
      }

      await sleep(jitter(reconnectDelay, 0.2), signal).catch(() => {});
    }
  }

  async discoveryLoop(client, index) {
    const signal = this.state.stopController.signal;
    // Stagger listeners so four clients do not issue identical calls together.
    await sleep(2000 + index * 1300, signal).catch(() => {});
    let turn = index;
    while (!signal.aborted && !this.state.stopped) {
      if (this.state.idle) {
        await this.pauseUntil(() => this.state.idle || this.state.stopped, signal);
        continue;
      }
      const counters = this.state.counters;
      const action = turn % 6;
      turn += 1;
      const kind = [
        "home",
        "search",
        "library",
        "queue",
        "play-uri",
        "bridge",
      ][action];
      counters.discoveryCalls += 1;
      try {
        if (kind === "home") {
          const result = await client.home({ timeoutMs: 20000, signal });
          if (result.status !== 200) throw new ApiError(`home ${result.status}`, { status: result.status });
        } else if (kind === "search") {
          const query = turn % 17 === 0 ? "ratelimit" : "fixture";
          const result = await client.search(query, {
            timeoutMs: 20000,
            signal,
            allowStatuses: query === "ratelimit" ? [429] : [],
          });
          if (query === "ratelimit") {
            // The mock bridge intentionally returns 429 for this query; verify
            // the contract (retry-after present) and count it as expected.
            if (result.status !== 429 || !result.headers.get("retry-after")) {
              throw new ApiError(`ratelimit query returned ${result.status}`, {
                status: result.status,
              });
            }
          } else if (result.status !== 200) {
            throw new ApiError(`search ${result.status}`, { status: result.status });
          }
        } else if (kind === "library") {
          const result = await client.library({ timeoutMs: 20000, signal });
          if (result.status !== 200) throw new ApiError(`library ${result.status}`, { status: result.status });
        } else if (kind === "queue") {
          // Even listeners use distinct fixture tracks, avoiding add/remove
          // races between clients.
          const uri = FIXTURE_URIS.tracks[index % FIXTURE_URIS.tracks.length];
          const added = await client.queueAdd(uri, { timeoutMs: 15000, signal });
          if (added.status !== 200) throw new ApiError(`queue add ${added.status}`, { status: added.status });
          const listed = await client.queue({ timeoutMs: 15000, signal });
          if (listed.status !== 200) throw new ApiError(`queue list ${listed.status}`, { status: listed.status });
          const removed = await client.queueRemove(uri, { timeoutMs: 15000, signal });
          if (removed.status !== 200) throw new ApiError(`queue remove ${removed.status}`, { status: removed.status });
        } else if (kind === "play-uri") {
          const uris = [
            ...FIXTURE_URIS.tracks,
            FIXTURE_URIS.album,
            FIXTURE_URIS.playlist,
          ];
          const uri = uris[turn % uris.length];
          const result = await client.playURI(uri, { timeoutMs: 20000, signal });
          if (result.status !== 200) throw new ApiError(`play-uri ${result.status}`, { status: result.status });
        } else {
          const result = await client.bridge({ timeoutMs: 10000, signal });
          if (result.status !== 200) throw new ApiError(`bridge ${result.status}`, { status: result.status });
        }
        counters.discoveryOk += 1;
        bumpKind(counters.discoveryByKind, kind, true);
      } catch (error) {
        counters.discoveryFail += 1;
        bumpKind(counters.discoveryByKind, kind, false);
        if (counters.discoveryFail % 5 === 1) this.recordError(`listener-${index}-${kind}`, error);
      }
      await sleep(
        jitter(this.config.discoveryIntervalSec * 1000, 0.35),
        signal,
      ).catch(() => {});
    }
  }

  async mutationLoop(client, index) {
    const signal = this.state.stopController.signal;
    await sleep(4000 + index * 900, signal).catch(() => {});
    let turn = index;
    while (!signal.aborted && !this.state.stopped) {
      if (this.state.idle) {
        await this.pauseUntil(() => this.state.idle || this.state.stopped, signal);
        continue;
      }
      const counters = this.state.counters;
      const actions = [
        ["play", () => client.request("POST", "/api/play", { signal })],
        ["pause", () => client.request("POST", "/api/pause", { signal })],
        ["next", () => client.request("POST", "/api/next", { signal })],
        ["previous", () => client.request("POST", "/api/previous", { signal })],
        [
          "seek",
          () =>
            client.request("POST", "/api/seek", {
              signal,
              body: { positionMs: Math.floor(Math.random() * 180000) },
            }),
        ],
        [
          "volume",
          () =>
            client.request("PUT", "/api/volume", {
              signal,
              body: { volume: Number((0.2 + Math.random() * 0.7).toFixed(2)) },
            }),
        ],
        [
          "repeat",
          () =>
            client.request("PUT", "/api/repeat", {
              signal,
              body: { mode: ["none", "track", "context"][turn % 3] },
            }),
        ],
      ];
      const [kind, run] = actions[turn % actions.length];
      turn += 1;
      counters.mutations += 1;
      try {
        const result = await run();
        if (result.status !== 200) {
          throw new ApiError(`${kind} ${result.status}`, { status: result.status });
        }
        counters.mutationOk += 1;
        bumpKind(counters.mutationByKind, kind, true);
      } catch (error) {
        counters.mutationFail += 1;
        bumpKind(counters.mutationByKind, kind, false);
        if (counters.mutationFail % 10 === 1) this.recordError(`listener-${index}-${kind}`, error);
      }
      await sleep(
        jitter(this.config.mutationIntervalSec * 1000, 0.3),
        signal,
      ).catch(() => {});
    }
  }

  async statusLoop(client, index) {
    const signal = this.state.stopController.signal;
    await sleep(6000 + index * 1700, signal).catch(() => {});
    while (!signal.aborted && !this.state.stopped) {
      if (this.state.idle) {
        await this.pauseUntil(() => this.state.idle || this.state.stopped, signal);
        continue;
      }
      const counters = this.state.counters;
      counters.statusCalls += 1;
      try {
        const result = await client.status({ timeoutMs: 8000, signal });
        if (result.status !== 200) {
          throw new ApiError(`status ${result.status}`, { status: result.status });
        }
      } catch (error) {
        counters.statusFail += 1;
        this.recordError(`listener-${index}-status`, error);
      }
      await sleep(jitter(this.config.smoke ? 25000 : 180000, 0.3), signal).catch(() => {});
    }
  }
}

// Re-authenticates every listener after a token rotation. Returns per-client
// results; failures are recorded but do not throw so the soak can continue.
export async function reauthenticateAll(clients, token, state) {
  const results = [];
  for (const client of clients) {
    try {
      const info = await client.login(token);
      state.counters.loginOk += 1;
      results.push({ label: client.label, ok: true, tookMs: info.tookMs });
    } catch (error) {
      state.counters.loginFail += 1;
      results.push({
        label: client.label,
        ok: false,
        error: summaryOf(error),
        status: statusOf(error),
      });
    }
  }
  return results;
}
