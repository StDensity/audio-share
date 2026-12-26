// Periodic resource/traffic sampling and the final evidence files.
//
// CSV rows are append-only facts. The JSON/Markdown summary is a derived
// interpretation and keeps both the measured value and the envelope it was
// compared against, so a failed run cannot be mistaken for a pass.

import fs from "node:fs";
import path from "node:path";
import { logsSince, sampleContainer } from "./docker.js";
import { percentile, sleep } from "./client.js";
import { describeConfig } from "./config.js";

const CSV_COLUMNS = [
  "timestamp",
  "elapsedSeconds",
  "phase",
  "visibility",
  "listeners",
  "healthOk",
  "containerStatus",
  "restartCount",
  "statePollsDelta",
  "stateOkDelta",
  "stateFailDelta",
  "stateAuthFailDelta",
  "stateOkRatio",
  "stateP95Ms",
  "discoveryCallsDelta",
  "discoveryFailDelta",
  "mutationsDelta",
  "mutationFailDelta",
  "streamConnectionsDelta",
  "streamConnectFailuresDelta",
  "activeStreams",
  "streamBytesTotal",
  "cpuPctOneCore",
  "memCurrentMiB",
  "memAnonMiB",
  "memPeakMiB",
  "memMaxMiB",
  "oomEvents",
  "tmpBytes",
  "homeBytes",
  "pids",
  "logBytesDelta",
  "logBytesTotal",
];

function fmt(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return Number.isInteger(value) ? String(value) : value.toFixed(digits);
  }
  return String(value);
}

function mib(bytes) {
  return bytes > 0 ? bytes / (1024 * 1024) : 0;
}

function csvEscape(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export class Sampler {
  constructor({ config, state, baseUrl }) {
    this.config = config;
    this.state = state;
    this.baseUrl = baseUrl;
    this.samples = [];
    this.csvPath = path.join(config.resultsDir, "samples.csv");
    this.lastSampleAt = Date.now();
    this.lastCpuUsec = null;
    this.lastLogReadAt = Date.now() - 1000;
    this.logBytesTotal = 0;
    this.logBytesMissed = false;
    this.healthOk = null;
    this.lastCumulative = {
      statePolls: 0,
      stateOk: 0,
      stateFail: 0,
      stateAuthFail: 0,
      discoveryCalls: 0,
      discoveryFail: 0,
      mutations: 0,
      mutationFail: 0,
      streamConnections: 0,
      streamConnectFailures: 0,
    };
    this.timer = null;
    this.running = false;
  }

  init() {
    fs.mkdirSync(this.config.resultsDir, { recursive: true });
    fs.writeFileSync(this.csvPath, `${CSV_COLUMNS.join(",")}\n`, "utf8");
    this.lastSampleAt = Date.now();
    this.lastLogReadAt = this.lastSampleAt - 1000;
  }

  async health() {
    try {
      const response = await fetch(`${this.baseUrl}/healthz`, {
        signal: AbortSignal.timeout(2000),
      });
      await response.text().catch(() => {});
      return response.ok;
    } catch {
      return false;
    }
  }

  async take(phaseOverride) {
    const now = Date.now();
    const counters = this.state.counters;
    const elapsedSeconds = (now - this.state.startedAt) / 1000;
    const phase = phaseOverride ?? this.state.phase;

    const [container, healthOk, logBytesDelta] = await Promise.all([
      sampleContainer(this.config.containerName),
      this.health(),
      logsSince(this.config.containerName, this.lastLogReadAt).catch(() => null),
    ]);
    this.healthOk = healthOk;

    let logDelta = 0;
    if (logBytesDelta !== null) {
      logDelta = logBytesDelta;
      this.logBytesTotal += logDelta;
      this.lastLogReadAt = now - 1000;
    } else {
      this.logBytesMissed = true;
    }

    let cpuPct = null;
    if (this.lastCpuUsec !== null && container.cpuUsec >= this.lastCpuUsec) {
      const deltaUsec = container.cpuUsec - this.lastCpuUsec;
      const deltaMs = now - this.lastSampleAt;
      if (deltaMs > 0) cpuPct = (deltaUsec / (deltaMs * 1000)) * 100;
    }
    if (container.cpuUsec > 0) this.lastCpuUsec = container.cpuUsec;

    const delta = (key) => {
      const value = counters[key] - this.lastCumulative[key];
      this.lastCumulative[key] = counters[key];
      return value;
    };
    const statePollsDelta = delta("statePolls");
    const stateOkDelta = delta("stateOk");
    const stateFailDelta = delta("stateFail");
    const stateAuthFailDelta = delta("stateAuthFail");
    const discoveryCallsDelta = delta("discoveryCalls");
    const discoveryFailDelta = delta("discoveryFail");
    const mutationsDelta = delta("mutations");
    const mutationFailDelta = delta("mutationFail");
    const streamConnectionsDelta = delta("streamConnections");
    const streamConnectFailuresDelta = delta("streamConnectFailures");
    const stateProtocol = counters.stateOk + counters.stateFail;

    const row = {
      timestamp: new Date(now).toISOString(),
      elapsedSeconds,
      phase,
      visibility: this.state.hidden ? "hidden" : "visible",
      listeners: this.config.listeners,
      healthOk: healthOk ? 1 : 0,
      containerStatus: container.container?.status || "unknown",
      restartCount: container.container?.restartCount ?? "",
      statePollsDelta,
      stateOkDelta,
      stateFailDelta,
      stateAuthFailDelta,
      stateOkRatio: stateProtocol > 0 ? counters.stateOk / stateProtocol : 1,
      stateP95Ms: percentile(counters.stateDurationsSteady, 95) ?? "",
      discoveryCallsDelta,
      discoveryFailDelta,
      mutationsDelta,
      mutationFailDelta,
      streamConnectionsDelta,
      streamConnectFailuresDelta,
      activeStreams: counters.activeStreams,
      streamBytesTotal: counters.streamBytes,
      cpuPctOneCore: cpuPct === null ? "" : Number(cpuPct.toFixed(2)),
      memCurrentMiB: Number(mib(container.memCurrent).toFixed(2)),
      memAnonMiB: Number(mib(container.memAnon).toFixed(2)),
      memPeakMiB: Number(mib(container.memPeak).toFixed(2)),
      memMaxMiB: Number(mib(container.memMax).toFixed(2)),
      oomEvents: container.oom,
      tmpBytes: container.tmpBytes,
      homeBytes: container.homeBytes,
      pids: container.pids,
      logBytesDelta: logDelta,
      logBytesTotal: this.logBytesTotal,
    };

    this.samples.push(row);
    fs.appendFileSync(
      this.csvPath,
      `${CSV_COLUMNS.map((column) => csvEscape(row[column])).join(",")}\n`,
      "utf8",
    );
    this.lastSampleAt = now;
    return row;
  }

  start() {
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.take();
      } catch (error) {
        this.state.errors.push({
          at: new Date().toISOString(),
          phase: this.state.phase,
          label: "sampler",
          detail: error?.message || String(error),
          status: 0,
        });
      }
      if (this.running) {
        this.timer = setTimeout(loop, this.config.intervalSec * 1000);
      }
    };
    this.timer = setTimeout(loop, this.config.intervalSec * 1000);
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    await sleep(50);
  }

  summarize({ environment, recovery, auth, startedAt, finishedAt }) {
    const samples = this.samples;
    const counters = this.state.counters;
    const first = samples[0] ?? null;
    const last = samples[samples.length - 1] ?? null;
    const elapsedHours = Math.max(
      (finishedAt - startedAt) / 1000 / 3600,
      1 / 3600,
    );

    // Intentional restarts take the service down; their downtime is measured by
    // the recovery scenarios, not counted against steady-state health.
    const healthSamples = samples.filter(
      (sample) =>
        sample.healthOk !== null && !sample.phase.startsWith("recovery"),
    );
    const healthOkRatio =
      healthSamples.length > 0
        ? healthSamples.reduce((sum, sample) => sum + (sample.healthOk ? 1 : 0), 0) /
          healthSamples.length
        : 0;

    let steadyPolls = 0;
    let steadyOk = 0;
    // Counters tagged with the steady phase avoid attributing a recovery-window
    // failure to the first sample after the scenario ends.
    steadyPolls = counters.statePollsSteady;
    steadyOk = counters.stateOkSteady;
    const stateOkRatio =
      steadyPolls > 0
        ? steadyOk / steadyPolls
        : counters.stateOk + counters.stateFail > 0
          ? counters.stateOk / (counters.stateOk + counters.stateFail)
          : 1;

    const stateP95 = percentile(counters.stateDurationsSteady, 95);
    const cpuValues = samples
      .map((sample) => sample.cpuPctOneCore)
      .filter((value) => value !== "");
    const cpuMean =
      cpuValues.length > 0
        ? cpuValues.reduce((sum, value) => sum + value, 0) / cpuValues.length
        : null;
    const cpuP95 = percentile(cpuValues, 95);

    const warmupIndex = Math.max(
      0,
      samples.findIndex(
        (sample) =>
          sample.elapsedSeconds >= Math.min(300, this.config.durationSec * 0.1),
      ),
    );
    const baseline = samples[warmupIndex] ?? first;
    const memAnonStart = baseline ? baseline.memAnonMiB * 1024 * 1024 : 0;
    const memAnonEnd = last ? last.memAnonMiB * 1024 * 1024 : 0;
    const memGrowthBytes = Math.max(0, memAnonEnd - memAnonStart);
    const memGrowthRatio = memAnonStart > 0 ? memGrowthBytes / memAnonStart : 0;
    // anon memory is noisy at tiny baselines (page reclaim can move it by MiB
    // while the process is healthy). The percentage is only meaningful once the
    // warm-up baseline is large enough; the absolute cap always applies.
    const memRatioApplicable = memAnonStart >= 16 * 1024 * 1024;
    const memGrowthOk =
      memGrowthBytes <= this.config.envelopes.maxMemGrowthBytes &&
      (!memRatioApplicable ||
        memGrowthRatio <= this.config.envelopes.maxMemGrowthRatio);
    const memCurrentPeak = samples.reduce(
      (max, sample) => Math.max(max, sample.memCurrentMiB),
      0,
    );
    const memPeak = samples.reduce((max, sample) => Math.max(max, sample.memPeakMiB), 0);
    const effectivePeakBytes = Math.max(memPeak, memCurrentPeak) * 1024 * 1024;
    const oomEvents = samples.reduce((max, sample) => Math.max(max, sample.oomEvents || 0), 0);
    const tmpMax = samples.reduce((max, sample) => Math.max(max, sample.tmpBytes), 0);
    const homeMax = samples.reduce((max, sample) => Math.max(max, sample.homeBytes), 0);
    const pidsMax = samples.reduce((max, sample) => Math.max(max, sample.pids), 0);
    const logBytesTotal = Math.max(
      last?.logBytesTotal ?? 0,
      this.logBytesTotal,
    );
    const logBytesPerHour = logBytesTotal / elapsedHours;

    const expectedSamples =
      Math.floor((finishedAt - startedAt) / 1000 / this.config.intervalSec) + 1;
    const completeness =
      expectedSamples > 0 ? Math.min(1, samples.length / expectedSamples) : 1;

    const streamAttempts = counters.streamConnections;
    const streamFailureRatio =
      streamAttempts > 0 ? counters.streamConnectFailures / streamAttempts : 1;
    const steadyStreamFailureRatio =
      streamAttempts > 0
        ? counters.streamConnectFailuresSteady / streamAttempts
        : 1;

    const recoveryByName = Object.fromEntries(
      (recovery || []).map((item) => [item.name, item]),
    );
    const sameTokenRestart = recoveryByName["same-token-restart"];
    const killRestart = recoveryByName["kill-restart"];
    const rotation = recoveryByName["token-rotation"];

    const env = this.config.envelopes;
    const check = (name, ok, actual, threshold, required = true) => ({
      name,
      ok: Boolean(ok),
      actual,
      threshold,
      required,
    });

    const checks = [
      check(
        "health ratio during run",
        healthOkRatio >= env.healthOkRatio,
        healthOkRatio,
        `>= ${env.healthOkRatio}`,
      ),
      check(
        "steady-state /api/state success ratio",
        stateOkRatio >= env.stateOkRatio,
        stateOkRatio,
        `>= ${env.stateOkRatio}`,
      ),
      check(
        "steady-state /api/state p95 latency",
        stateP95 !== null && stateP95 <= env.stateP95Ms,
        stateP95,
        `<= ${env.stateP95Ms} ms`,
      ),
      check(
        "cgroup RSS growth after warm-up",
        memGrowthOk,
        {
          bytes: memGrowthBytes,
          ratio: memGrowthRatio,
          baselineBytes: memAnonStart,
          ratioApplicable: memRatioApplicable,
        },
        `<= ${env.maxMemGrowthBytes} bytes; ratio <= ${env.maxMemGrowthRatio} when baseline >= 16 MiB`,
      ),
      check(
        "cgroup memory peak vs 256 MiB limit",
        effectivePeakBytes <= env.maxMemPeakBytes,
        effectivePeakBytes,
        `<= ${env.maxMemPeakBytes} bytes`,
      ),
      check("OOM kill events", oomEvents === 0, oomEvents, "== 0"),
      check(
        "/tmp growth",
        tmpMax <= env.maxTmpBytes,
        tmpMax,
        `<= ${env.maxTmpBytes} bytes`,
      ),
      check(
        "CPU mean (one-core percentage)",
        cpuMean !== null && cpuMean <= env.maxCpuMeanPct,
        cpuMean,
        `<= ${env.maxCpuMeanPct}%`,
        false,
      ),
      check(
        "estimated log growth per hour",
        logBytesPerHour <= env.maxLogBytesPerHour,
        logBytesPerHour,
        `<= ${env.maxLogBytesPerHour} bytes/h`,
        false,
      ),
      check(
        "sample completeness",
        completeness >= env.minSampleCompleteness,
        completeness,
        `>= ${env.minSampleCompleteness}`,
      ),
      check(
        "audio stream connections observed",
        counters.streamConnections >= this.config.listeners,
        counters.streamConnections,
        `>= ${this.config.listeners}`,
      ),
      check(
        "audio stream connect failure ratio (steady)",
        steadyStreamFailureRatio <= 0.1,
        steadyStreamFailureRatio,
        "<= 0.10",
        false,
      ),
      check(
        "auth survived same-token restart",
        !this.config.runScenarios || Boolean(sameTokenRestart?.ok && sameTokenRestart?.authPersisted),
        this.config.runScenarios ? (sameTokenRestart?.authPersisted ?? null) : "skipped",
        "session cookie still accepted",
        this.config.runScenarios,
      ),
      check(
        "old session rejected after token rotation",
        !this.config.runScenarios || Boolean(rotation?.oldCookieRejected && rotation?.newTokenLoginOk),
        this.config.runScenarios
          ? {
              oldCookieRejected: rotation?.oldCookieRejected ?? null,
              newTokenLoginOk: rotation?.newTokenLoginOk ?? null,
            }
          : "skipped",
        "old cookie 401; new token 200",
        this.config.runScenarios,
      ),
      check(
        "kill/restart time to health",
        !this.config.runScenarios || Boolean(killRestart?.ok && killRestart.healthMs <= env.maxKillHealthMs),
        this.config.runScenarios ? (killRestart?.healthMs ?? null) : "skipped",
        `<= ${env.maxKillHealthMs} ms`,
        this.config.runScenarios,
      ),
      check(
        "audio streams reconnected after kill/restart",
        !this.config.runScenarios ||
          Boolean(killRestart?.streamsRecoveredMs !== null && killRestart?.streamsRecoveredMs !== undefined),
        this.config.runScenarios ? (killRestart?.streamsRecoveredMs ?? null) : "skipped",
        "new connection observed after restart",
        this.config.runScenarios,
      ),
    ];
    if (this.config.runScenarios) {
      checks.push(
        check(
          "same-token restart time to health",
          Boolean(
            sameTokenRestart?.ok &&
              sameTokenRestart.healthMs <= env.maxRestartHealthMs,
          ),
          sameTokenRestart?.healthMs ?? null,
          `<= ${env.maxRestartHealthMs} ms`,
        ),
      );
    } else {
      checks.push(
        check(
          "recovery scenarios",
          true,
          "skipped",
          "run with recovery scenarios for acceptance",
          false,
        ),
      );
    }

    const requiredChecks = checks.filter((entry) => entry.required);
    const pass = requiredChecks.every((entry) => entry.ok);

    const summary = {
      runId: path.basename(this.config.resultsDir),
      mode: this.config.mode,
      verdict: pass ? "PASS" : "FAIL",
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(finishedAt).toISOString(),
      durationSeconds: (finishedAt - startedAt) / 1000,
      config: describeConfig(this.config),
      environment,
      samples: {
        count: samples.length,
        expected: expectedSamples,
        completeness,
        csv: this.csvPath,
        first,
        last,
      },
      traffic: {
        statePolls: counters.statePolls,
        stateOk: counters.stateOk,
        stateFail: counters.stateFail,
        stateAuthFail: counters.stateAuthFail,
        stateSteadyOkRatio: stateOkRatio,
        stateP95MsSteady: stateP95,
        discoveryCalls: counters.discoveryCalls,
        discoveryOk: counters.discoveryOk,
        discoveryFail: counters.discoveryFail,
        discoveryByKind: counters.discoveryByKind,
        mutations: counters.mutations,
        mutationOk: counters.mutationOk,
        mutationFail: counters.mutationFail,
        mutationByKind: counters.mutationByKind,
        logins: { ok: counters.loginOk, fail: counters.loginFail },
        statusCalls: counters.statusCalls,
        statusFail: counters.statusFail,
        streams: {
          connections: counters.streamConnections,
          connectFailures: counters.streamConnectFailures,
          steadyConnectFailures: counters.streamConnectFailuresSteady,
          readErrors: counters.streamReadErrors,
          bytes: counters.streamBytes,
          bytesPerListener:
            counters.streamBytes / Math.max(1, this.config.listeners),
          failureRatio: streamFailureRatio,
          steadyFailureRatio: steadyStreamFailureRatio,
          meanDurationMs:
            counters.streamDurations.length > 0
              ? counters.streamDurations.reduce((sum, value) => sum + value, 0) /
                counters.streamDurations.length
              : null,
        },
      },
      resources: {
        cpuMeanPctOneCore: cpuMean,
        cpuP95PctOneCore: cpuP95,
        memAnonStartBytes: memAnonStart,
        memAnonEndBytes: memAnonEnd,
        memGrowthBytes,
        memGrowthRatio,
        memCurrentPeakBytes: memCurrentPeak * 1024 * 1024,
        memPeakBytes: effectivePeakBytes,
        oomEvents,
        tmpMaxBytes: tmpMax,
        homeMaxBytes: homeMax,
        pidsMax,
        logBytesTotal,
        logBytesPerHour,
        logMeasurement: this.logBytesMissed
          ? "incremental docker logs reads; gaps possible across restarts/rotation"
          : "incremental docker logs reads",
      },
      auth: auth || {},
      recovery: recovery || [],
      checks,
      recentErrors: this.state.errors,
      limitations: [
        "Mock provider and synthetic audio: no Spotify, Spicetify bridge, MPRIS D-Bus, Pulse/PipeWire or real network is exercised.",
        "cgroup RSS is /sys/fs/cgroup/memory.stat anon (cgroup v2); memory.current includes page cache.",
        "log bytes are estimated from docker logs reads, not the rotated on-disk file size.",
        "Docker Desktop and the host kernel run beneath both the container and this sampler; absolute CPU/RSS values are indicative, not production host numbers.",
      ],
    };

    const jsonPath = path.join(this.config.resultsDir, "summary.json");
    fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    const mdPath = path.join(this.config.resultsDir, "summary.md");
    fs.writeFileSync(mdPath, renderMarkdown(summary), "utf8");
    return { summary, jsonPath, mdPath };
  }
}

function percent(value, digits = 2) {
  return value === null || value === undefined || Number.isNaN(value)
    ? "n/a"
    : `${value.toFixed(digits)}%`;
}

function bytes(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return "n/a";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function ratio(value) {
  return value === null || value === undefined ? "n/a" : value.toFixed(5);
}

function renderMarkdown(summary) {
  const lines = [];
  lines.push(`# Local reliability soak — ${summary.verdict}`);
  lines.push("");
  lines.push(`Run \`${summary.runId}\` (${summary.mode}), ${summary.startedAt} → ${summary.finishedAt}.`);
  lines.push("");
  lines.push(
    summary.verdict === "PASS"
      ? "All required local envelopes passed for this mock/synthetic configuration."
      : "At least one required local envelope failed. See the checks table before drawing conclusions.",
  );
  lines.push("");
  lines.push("## Configuration");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("|---|---|");
  for (const [key, value] of Object.entries(summary.config)) {
    lines.push(`| ${key} | ${typeof value === "object" ? JSON.stringify(value) : value} |`);
  }
  lines.push(`| samples | ${summary.samples.count} / ${summary.samples.expected} (${ratio(summary.samples.completeness)}) |`);
  lines.push("");
  lines.push("## Traffic");
  lines.push("");
  lines.push(
    `State polls ${summary.traffic.statePolls} (ok ${summary.traffic.stateOk}, fail ${summary.traffic.stateFail}, auth ${summary.traffic.stateAuthFail}); steady success ${ratio(summary.traffic.stateSteadyOkRatio)}, p95 ${summary.traffic.stateP95MsSteady ?? "n/a"} ms.`,
  );
  lines.push(
    `Discovery ${summary.traffic.discoveryCalls} calls (fail ${summary.traffic.discoveryFail}); mutations ${summary.traffic.mutations} (fail ${summary.traffic.mutationFail}); logins ok/fail ${summary.traffic.logins.ok}/${summary.traffic.logins.fail}.`,
  );
  lines.push(
    `Streams: ${summary.traffic.streams.connections} connections, ${bytes(summary.traffic.streams.bytes)} total, connect failures ${summary.traffic.streams.connectFailures}, mean hold ${summary.traffic.streams.meanDurationMs ? (summary.traffic.streams.meanDurationMs / 1000).toFixed(1) : "n/a"} s.`,
  );
  lines.push("");
  lines.push("## Resources");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| CPU mean / p95 (one core) | ${percent(summary.resources.cpuMeanPctOneCore)} / ${percent(summary.resources.cpuP95PctOneCore)} |`);
  lines.push(`| anon RSS start → end | ${bytes(summary.resources.memAnonStartBytes)} → ${bytes(summary.resources.memAnonEndBytes)} |`);
  lines.push(`| RSS growth after warm-up | ${bytes(summary.resources.memGrowthBytes)} (${percent(summary.resources.memGrowthRatio * 100)}) |`);
  lines.push(`| cgroup memory peak | ${bytes(summary.resources.memPeakBytes)} |`);
  lines.push(`| OOM events | ${summary.resources.oomEvents} |`);
  lines.push(`| /tmp peak | ${bytes(summary.resources.tmpMaxBytes)} |`);
  lines.push(`| home peak | ${bytes(summary.resources.homeMaxBytes)} |`);
  lines.push(`| pids peak | ${summary.resources.pidsMax} |`);
  lines.push(`| log bytes total / hour | ${bytes(summary.resources.logBytesTotal)} / ${bytes(summary.resources.logBytesPerHour)} |`);
  lines.push("");
  lines.push("## Auth and recovery");
  lines.push("");
  lines.push("| Scenario | Result | Time to health | Detail |");
  lines.push("|---|---|---|---|");
  for (const item of summary.recovery) {
    const detail = Object.entries(item)
      .filter(([key]) => !["name", "ok", "healthMs"].includes(key))
      .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : value}`)
      .join("; ");
    lines.push(
      `| ${item.name} | ${item.ok ? "PASS" : "FAIL"} | ${item.healthMs ?? "n/a"} ms | ${detail || "—"} |`,
    );
  }
  if (summary.recovery.length === 0) lines.push("| — | not run | — | SOAK_SCENARIOS=false |");
  lines.push("");
  if (summary.auth.loginCookieAttributes) {
    lines.push(
      `Initial session cookie attributes: ${JSON.stringify(summary.auth.loginCookieAttributes)}; CSRF cookie attributes: ${JSON.stringify(summary.auth.csrfCookieAttributes)}.`,
    );
    lines.push("");
  }
  lines.push("## Envelope checks");
  lines.push("");
  lines.push("| Check | Required | Actual | Envelope | Result |");
  lines.push("|---|---|---|---|---|");
  for (const check of summary.checks) {
    const actual =
      typeof check.actual === "object" && check.actual !== null
        ? JSON.stringify(check.actual)
        : check.actual;
    lines.push(
      `| ${check.name} | ${check.required ? "yes" : "no (warning)"} | ${actual} | ${check.threshold} | ${check.ok ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push("");
  if (summary.recentErrors.length > 0) {
    lines.push("## Recent errors");
    lines.push("");
    lines.push("| At | Phase | Label | Detail |");
    lines.push("|---|---|---|---|");
    for (const error of summary.recentErrors.slice(-10)) {
      lines.push(`| ${error.at} | ${error.phase} | ${error.label} | ${String(error.detail).replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }
  lines.push("## Limitations");
  lines.push("");
  for (const limitation of summary.limitations) lines.push(`- ${limitation}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export { CSV_COLUMNS, fmt };
