// Configuration for the local reliability soak harness.
//
// Everything is read from the environment so both the PowerShell and the bash
// wrappers behave identically. No third-party modules are used.

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

// Ports owned by other documented stacks. The harness must never touch them.
const RESERVED_PORTS = new Set([8090, 8190, 8080, 18080, 18092, 6080, 16081]);

function envString(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  return String(raw).trim();
}

function envInt(env, key, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = envString(env, key, "");
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `${key} must be an integer between ${min} and ${max}, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

function envBool(env, key, fallback = false) {
  const raw = envString(env, key, "");
  if (raw === "") return fallback;
  switch (raw.toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    case "0":
    case "false":
    case "no":
    case "off":
      return false;
    default:
      throw new Error(`${key} must be true/false, got ${JSON.stringify(raw)}`);
  }
}

// Accepts pure seconds ("90"), durations with a unit ("90s", "5m", "24h",
// "1h30m") and returns whole seconds.
export function parseDurationSeconds(value, label) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${label} must be a positive duration`);
    }
    return Math.round(value);
  }
  const raw = String(value ?? "").trim();
  if (raw === "") throw new Error(`${label} is empty`);
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (seconds <= 0) throw new Error(`${label} must be positive`);
    return seconds;
  }
  const pattern = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
  let total = 0;
  let matched = "";
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    matched += match[0];
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const multiplier =
      unit === "ms" ? 1 / 1000 : unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
    total += amount * multiplier;
  }
  if (matched === "" || matched.replace(/\s+/g, "") !== raw.replace(/\s+/g, "")) {
    throw new Error(
      `${label} must be seconds or a duration such as 30s, 5m, 24h; got ${JSON.stringify(raw)}`,
    );
  }
  if (total <= 0) throw new Error(`${label} must be positive`);
  return Math.round(total);
}

export function loadConfig(env = process.env) {
  const mode = envString(env, "SOAK_MODE", "soak").toLowerCase();
  if (mode !== "soak" && mode !== "smoke") {
    throw new Error(`SOAK_MODE must be "soak" or "smoke", got ${JSON.stringify(mode)}`);
  }
  const smoke = mode === "smoke";

  // Full run: 24 h, four concurrent listeners, one sample a minute.
  // Smoke: three minutes, two listeners, ten-second samples.
  const durationSec = parseDurationSeconds(
    envString(env, "SOAK_DURATION", smoke ? "3m" : "24h"),
    "SOAK_DURATION",
  );
  const intervalSec = parseDurationSeconds(
    envString(env, "SOAK_INTERVAL", smoke ? "10s" : "60s"),
    "SOAK_INTERVAL",
  );
  if (durationSec < 30) {
    throw new Error("SOAK_DURATION must be at least 30s");
  }
  if (intervalSec < 1) {
    throw new Error("SOAK_INTERVAL must be at least 1s");
  }

  const listeners = envInt(env, "SOAK_LISTENERS", smoke ? 2 : 4, { min: 1, max: 4 });
  const streamHoldSec = parseDurationSeconds(
    envString(env, "SOAK_STREAM_HOLD", smoke ? "20s" : "120s"),
    "SOAK_STREAM_HOLD",
  );
  const streamGapSec = parseDurationSeconds(
    envString(env, "SOAK_STREAM_GAP", smoke ? "3s" : "5s"),
    "SOAK_STREAM_GAP",
  );
  const discoveryIntervalSec = parseDurationSeconds(
    envString(env, "SOAK_DISCOVERY_INTERVAL", smoke ? "30s" : "90s"),
    "SOAK_DISCOVERY_INTERVAL",
  );
  const mutationIntervalSec = parseDurationSeconds(
    envString(env, "SOAK_MUTATION_INTERVAL", smoke ? "12s" : "30s"),
    "SOAK_MUTATION_INTERVAL",
  );
  const runScenarios = envBool(env, "SOAK_SCENARIOS", true);
  const interactive = envBool(env, "SOAK_INTERACTIVE", false);

  const resultsDir = path.resolve(
    envString(
      env,
      "SOAK_RESULTS_DIR",
      path.join(REPO_ROOT, "tests", "soak", "results"),
    ),
  );

  const config = {
    mode,
    smoke,
    durationSec,
    intervalSec,
    listeners,
    streamHoldSec,
    streamGapSec,
    discoveryIntervalSec,
    mutationIntervalSec,
    runScenarios,
    interactive,
    resultsDir,
    // Image from this worktree; the wrapper prints the build command. Kept
    // distinct from the live remote-audio-control:dev tag on purpose.
    image: envString(env, "SOAK_IMAGE", "remote-audio-control:soak"),
    rebuild: envBool(env, "SOAK_REBUILD", false),
    skipBuild: envBool(env, "SOAK_SKIP_BUILD", false),
    keepContainer: envBool(env, "SOAK_KEEP", false),
    // Optional fixed port; otherwise an unused loopback port is chosen.
    port: envInt(env, "SOAK_PORT", 0, { min: 0, max: 65535 }),
    token: envString(env, "SOAK_TOKEN", crypto.randomBytes(32).toString("hex")),
    // Long enough that a 24 h run does not expire its sessions mid-flight;
    // session-TTL expiry is a separate, explicit test.
    sessionTtl: envString(env, "SOAK_SESSION_TTL", "48h"),
    containerName: envString(
      env,
      "SOAK_CONTAINER",
      `rac-soak-${crypto.randomBytes(4).toString("hex")}`,
    ),
    // Mock mode is development-only in the service; never run this image
    // configuration under APP_ENV=production.
    container: {
      env: "development",
      memory: envString(env, "SOAK_MEMORY", "256m"),
      cpus: envString(env, "SOAK_CPUS", "1.0"),
      pidsLimit: envInt(env, "SOAK_PIDS_LIMIT", 192, { min: 16, max: 4096 }),
      tmpfsSize: envString(env, "SOAK_TMPFS_SIZE", "32m"),
    },
    // When recovery scenarios run (fraction of the total duration, bounded).
    scenariosAtSec: Math.min(
      Math.max(45, Math.round(durationSec * 0.35)),
      Math.max(45, durationSec - 45),
    ),
    // Idle simulation: one window per hour of soak, one in a smoke run.
    idleEverySec: smoke ? 0 : 3600,
    idleForSec: smoke ? 10 : 90,
    idleFirstAtSec: Math.round(durationSec * 0.6),
    // Visibility cycle: the UI polls every 1 s visible and every 5 s hidden.
    hiddenEverySec: smoke ? 45 : 540,
    hiddenForSec: smoke ? 15 : 60,
    // Default envelope thresholds evaluated by the summary; measured values are
    // never rewritten to fit.
    envelopes: {
      stateOkRatio: 0.995,
      stateP95Ms: 2000,
      healthOkRatio: 1.0,
      maxMemGrowthBytes: 32 * 1024 * 1024,
      maxMemGrowthRatio: 0.15,
      maxMemPeakBytes: 240 * 1024 * 1024,
      maxTmpBytes: 16 * 1024 * 1024,
      maxCpuMeanPct: 70,
      maxLogBytesPerHour: 120 * 1024 * 1024,
      maxRestartHealthMs: 30000,
      maxKillHealthMs: 60000,
      minSampleCompleteness: 0.95,
    },
  };

  if (config.token.length < 16 || /\s/.test(config.token)) {
    throw new Error("SOAK_TOKEN must be at least 16 characters without whitespace");
  }
  // The harness removes its container by name. Refuse an arbitrary name so a
  // typo can never stop or delete a live control/spike container.
  if (!/^rac-soak-[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.containerName)) {
    throw new Error(
      `SOAK_CONTAINER must start with "rac-soak-" (got ${JSON.stringify(config.containerName)}); ` +
        "this prevents the harness from touching a live container",
    );
  }
  if (config.runScenarios && config.durationSec < 90) {
    throw new Error(
      "SOAK_DURATION must be at least 90s when recovery scenarios are enabled (or set SOAK_SCENARIOS=false)",
    );
  }
  if (config.port && RESERVED_PORTS.has(config.port)) {
    throw new Error(
      `SOAK_PORT=${config.port} is reserved for another documented stack; choose a free high port`,
    );
  }
  if (config.intervalSec > durationSec) {
    throw new Error("SOAK_INTERVAL must not exceed SOAK_DURATION");
  }

  return config;
}

export function assertPortIsolation(port) {
  if (!port || port < 1 || port > 65535) {
    throw new Error(`invalid port ${port}`);
  }
  if (RESERVED_PORTS.has(port)) {
    throw new Error(`refusing to use reserved port ${port}`);
  }
}

export function describeConfig(config) {
  return {
    mode: config.mode,
    durationSeconds: config.durationSec,
    sampleIntervalSeconds: config.intervalSec,
    listeners: config.listeners,
    streamHoldSeconds: config.streamHoldSec,
    streamGapSeconds: config.streamGapSec,
    discoveryIntervalSeconds: config.discoveryIntervalSec,
    mutationIntervalSeconds: config.mutationIntervalSec,
    recoveryScenarios: config.runScenarios,
    image: config.image,
    containerName: config.containerName,
    resultsDir: config.resultsDir,
    port: config.port || "auto",
    tokenFingerprint: crypto
      .createHash("sha256")
      .update(config.token)
      .digest("hex")
      .slice(0, 12),
  };
}
