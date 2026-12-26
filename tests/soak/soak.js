#!/usr/bin/env node
// Local reliability soak harness for the remote-audio control service.
//
// Safeguards:
//   * mock provider + synthetic audio only (development APP_ENV)
//   * a fresh random loopback port, never 8090/6080 or the UI-test port
//   * a unique container name, removed on exit unless SOAK_KEEP=1
//   * no application code, compose file, deploy script or live stack is touched
//
// Usage (see README.md):
//   SOAK_MODE=smoke node tests/soak/soak.js
//   SOAK_MODE=soak SOAK_DURATION=24h SOAK_LISTENERS=4 node tests/soak/soak.js

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  REPO_ROOT,
  assertPortIsolation,
  describeConfig,
  loadConfig,
} from "./lib/config.js";
import {
  DockerUnavailableError,
  assertDockerAvailable,
  buildImage,
  containerLogTail,
  imageExists,
  imageId,
  removeContainer,
  runContainer,
} from "./lib/docker.js";
import { ControlClient, sleep, waitForHealth } from "./lib/client.js";
import { Sampler } from "./lib/sampler.js";
import { Traffic, createRunState } from "./lib/traffic.js";
import { runRecoveryScenarios } from "./lib/recovery.js";

const execFileAsync = promisify(execFile);

function timestampId() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "Z");
}

function log(message) {
  process.stdout.write(`[soak ${new Date().toISOString()}] ${message}\n`);
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (!port) reject(new Error("could not allocate a loopback port"));
        else resolve(port);
      });
    });
  });
}

async function gitInfo() {
  try {
    const { stdout: commit } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      windowsHide: true,
    });
    const { stdout: status } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: REPO_ROOT,
      windowsHide: true,
    });
    return {
      commit: commit.trim(),
      dirty: status.trim().length > 0,
    };
  } catch {
    return { commit: null, dirty: null };
  }
}

async function main() {
  if (process.argv.includes("--help") || process.env.SOAK_HELP) {
    printHelp();
    return 0;
  }

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(`[soak] configuration error: ${error.message}\n`);
    return 2;
  }

  const runId = `${config.mode}-${timestampId()}-${Math.random().toString(16).slice(2, 6)}`;
  config.resultsDir = path.join(config.resultsDir, runId);
  const state = createRunState();
  const auth = { initialLogins: [], sameTokenRestart: null, tokenRotation: null, killRestart: null };

  let dockerVersion = null;
  let resolvedImageId = null;
  let containerId = null;
  let sampler = null;
  let traffic = null;
  let cleanupDone = false;

  const cleanup = async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    if (config.keepContainer) {
      log(`keeping container ${config.containerName} (SOAK_KEEP=1)`);
      return;
    }
    const removed = await removeContainer(config.containerName);
    log(removed ? `removed container ${config.containerName}` : `no container ${config.containerName} to remove`);
  };

  const stopEverything = () => {
    state.stopped = true;
  };
  process.on("SIGINT", () => {
    log("SIGINT received; finishing the current sample and writing evidence");
    stopEverything();
  });
  process.on("SIGTERM", () => {
    log("SIGTERM received; finishing the current sample and writing evidence");
    stopEverything();
  });

  try {
    log(`mode=${config.mode} duration=${config.durationSec}s interval=${config.intervalSec}s listeners=${config.listeners}`);
    log(`repository ${REPO_ROOT}`);
    try {
      dockerVersion = await assertDockerAvailable();
    } catch (error) {
      if (error instanceof DockerUnavailableError) {
        process.stderr.write(`\n[soak] BLOCKED: ${error.message}\n\n`);
        return 3;
      }
      throw error;
    }
    log(`docker server ${dockerVersion}`);

    let haveImage = await imageExists(config.image);
    if (config.rebuild || !haveImage) {
      if (config.skipBuild) {
        throw new Error(
          `image ${config.image} is missing and SOAK_SKIP_BUILD=1 was set`,
        );
      }
      resolvedImageId = await buildImage({
        image: config.image,
        repoRoot: REPO_ROOT,
      });
    } else {
      resolvedImageId = await imageId(config.image);
    }
    log(`image ${config.image} (${resolvedImageId})`);

    if (config.port) assertPortIsolation(config.port);
    if (!config.port) {
      config.port = await findFreePort();
      assertPortIsolation(config.port);
    }
    const base = `http://127.0.0.1:${config.port}`;
    log(`isolated loopback port ${config.port} (live 8090/6080 are never used)`);

    containerId = await runContainer({
      config,
      port: config.port,
      token: config.token,
      image: config.image,
    });
    log(`started container ${config.containerName} (${containerId.slice(0, 12)})`);

    const startup = await waitForHealth(base, 60000, 250);
    if (!startup.ok) {
      const tail = await containerLogTail(config.containerName, 120);
      throw new Error(
        `control service did not become healthy: ${startup.error || "timeout"}\n${tail}`,
      );
    }
    log(`healthy after ${startup.ms} ms on ${base}`);

    fs.mkdirSync(config.resultsDir, { recursive: true });
    const runStartedAt = Date.now();
    state.startedAt = runStartedAt;

    const clients = Array.from(
      { length: config.listeners },
      (_, index) => new ControlClient(base, config.token, `listener-${index}`),
    );

    for (const client of clients) {
      try {
        const info = await client.login();
        state.counters.loginOk += 1;
        auth.initialLogins.push({ label: client.label, ok: true, ...info });
      } catch (error) {
        state.counters.loginFail += 1;
        auth.initialLogins.push({
          label: client.label,
          ok: false,
          error: error?.message || String(error),
        });
        throw new Error(`login failed for ${client.label}: ${error?.message || error}`);
      }
      await sleep(60);
    }
    const firstClient = clients[0];
    auth.loginCookieAttributes = firstClient.loginInfo?.sessionCookieAttributes ?? null;
    auth.csrfCookieAttributes = firstClient.loginInfo?.csrfCookieAttributes ?? null;
    auth.initialLogins.forEach((entry) => {
      delete entry.sessionCookieAttributes;
      delete entry.csrfCookieAttributes;
    });
    log(`signed in ${clients.length} listener sessions`);

    const git = await gitInfo();
    fs.writeFileSync(
      path.join(config.resultsDir, "environment.json"),
      `${JSON.stringify(
        {
          runId,
          generatedAt: new Date().toISOString(),
          harnessRepoRoot: REPO_ROOT,
          git,
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          dockerServer: dockerVersion,
          image: config.image,
          imageId: resolvedImageId,
          container: {
            name: config.containerName,
            id: containerId,
            baseUrl: base,
            mode: config.container.env,
            provider: "mock",
            audioSource: "synthetic",
            limits: config.container,
          },
          config: describeConfig(config),
          note: "The control token is intentionally not written to evidence files. Only a SHA-256 prefix is recorded.",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    state.phase = "steady";
    sampler = new Sampler({ config, state, baseUrl: base });
    sampler.init();
    await sampler.take("startup");

    traffic = new Traffic({ config, clients, state, baseUrl: base });
    traffic.start();

    const visibilityLoop = async () => {
      while (!state.stopped) {
        await sleep(Math.max(5000, config.hiddenEverySec * 1000)).catch(() => {});
        if (state.stopped) return;
        state.hidden = true;
        await sleep(config.hiddenForSec * 1000).catch(() => {});
        state.hidden = false;
      }
    };
    const idleLoop = async () => {
      await sleep((config.idleFirstAtSec + 45) * 1000).catch(() => {});
      while (!state.stopped) {
        if (state.phase === "steady" && !state.idle) {
          state.idle = true;
          state.phase = "idle";
          log("simulating an idle period (no clients, no streams)");
          await sleep(config.idleForSec * 1000).catch(() => {});
          state.idle = false;
          state.phase = "steady";
          log("idle period over");
        }
        if (!config.idleEverySec) return;
        await sleep(config.idleEverySec * 1000).catch(() => {});
      }
    };
    sampler.start();
    const background = [visibilityLoop(), idleLoop()];

    let currentToken = config.token;
    if (config.runScenarios) {
      const scenarioAt = runStartedAt + config.scenariosAtSec * 1000;
      log(`recovery scenarios scheduled at +${config.scenariosAtSec}s`);
      while (Date.now() < scenarioAt && !state.stopped) {
        await sleep(500);
      }
      if (!state.stopped) {
        log("running auth/recovery scenarios (same-token restart, token rotation, kill/restart)");
        const result = await runRecoveryScenarios({
          config,
          port: config.port,
          image: config.image,
          clients,
          state,
          baseUrl: base,
          initialToken: currentToken,
          auth,
        });
        currentToken = result.token;
        state.recovery = result.recovery;
        for (const item of result.recovery) {
          log(
            `${item.name}: ${item.ok ? "PASS" : "FAIL"}${
              item.healthMs !== null && item.healthMs !== undefined
                ? `, time-to-health ${item.healthMs} ms`
                : ""
            }`,
          );
        }
      }
    } else {
      log("recovery scenarios disabled (SOAK_SCENARIOS=false)");
    }

    const finishAt = runStartedAt + config.durationSec * 1000;
    while (Date.now() < finishAt && !state.stopped) {
      await sleep(Math.min(1000, Math.max(100, finishAt - Date.now())));
    }

    state.phase = "finishing";
    state.idle = true;
    state.hidden = false;
    log("stopping traffic");
    await traffic.stop();
    traffic = null;
    // Background schedulers may be in a long hidden/idle sleep; they only flip
    // flags and are safe to abandon once traffic has stopped.
    await Promise.race([Promise.allSettled(background), sleep(1000)]);
    await sampler.take("finishing");
    await sampler.stop();
    const finishedAt = Date.now();

    const { summary, jsonPath, mdPath } = sampler.summarize({
      environment: {
        git,
        dockerServer: dockerVersion,
        image: config.image,
        imageId: resolvedImageId,
        node: process.version,
        platform: process.platform,
      },
      recovery: state.recovery,
      auth,
      startedAt: runStartedAt,
      finishedAt,
    });

    log(`verdict ${summary.verdict}`);
    log(
      `state polls ${summary.traffic.statePolls} (steady ok ${(
        summary.traffic.stateSteadyOkRatio * 100
      ).toFixed(2)}%), RSS growth ${(summary.resources.memGrowthBytes / (1024 * 1024)).toFixed(
        2,
      )} MiB, peak ${(summary.resources.memPeakBytes / (1024 * 1024)).toFixed(2)} MiB, CPU mean ${
        summary.resources.cpuMeanPctOneCore?.toFixed?.(2) ?? "n/a"
      }%`,
    );
    log(`samples: ${sampler.csvPath}`);
    log(`summary: ${jsonPath}`);
    log(`summary: ${mdPath}`);

    if (summary.verdict !== "PASS") {
      log("failed checks:");
      for (const check of summary.checks.filter((entry) => entry.required && !entry.ok)) {
        log(`  - ${check.name}: ${JSON.stringify(check.actual)} (${check.threshold})`);
      }
    }

    return summary.verdict === "PASS" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`\n[soak] ERROR: ${error?.stack || error}\n\n`);
    if (config.containerName) {
      const tail = await containerLogTail(config.containerName, 40);
      if (tail) process.stderr.write(`last container logs:\n${tail}\n`);
    }
    return 2;
  } finally {
    if (traffic) {
      state.stopped = true;
      await traffic.stop().catch(() => {});
    }
    if (sampler) {
      await sampler.stop().catch(() => {});
    }
    await cleanup();
  }
}

function printHelp() {
  process.stdout.write(`Local reliability soak harness (mock provider, synthetic audio)

Environment:
  SOAK_MODE                 soak (default, 24h/4 listeners) or smoke (3m/2)
  SOAK_DURATION             e.g. 24h, 5m, 180 (seconds)
  SOAK_INTERVAL             sample interval, default 60s soak / 10s smoke
  SOAK_LISTENERS            1-4, default 4 soak / 2 smoke
  SOAK_STREAM_HOLD          audio stream hold before reconnect (120s/20s)
  SOAK_STREAM_GAP           reconnect gap (5s/3s)
  SOAK_DISCOVERY_INTERVAL   per-listener discovery cadence (90s/30s)
  SOAK_MUTATION_INTERVAL    transport mutation cadence (30s/12s)
  SOAK_SCENARIOS            true/false: auth restart, rotation, kill/restart
  SOAK_IMAGE                default remote-audio-control:soak
  SOAK_REBUILD              true to force docker build
  SOAK_SKIP_BUILD           true to require an existing image
  SOAK_PORT                 optional fixed free loopback port
  SOAK_TOKEN                optional test token (never live tokens)
  SOAK_CONTAINER            optional container name (must start with rac-soak-)
  SOAK_RESULTS_DIR          default tests/soak/results
  SOAK_KEEP                 true to leave the container for inspection

Never run this against the live stack. The harness always uses its own port,
container name and mock/synthetic configuration.
`);
}

main()
  .then((code) => {
    // All evidence is written and the container removed by now. Exit
    // explicitly so abandoned sockets/timers cannot keep the process alive.
    process.exitCode = code;
    setTimeout(() => process.exit(code), 150).unref();
  })
  .catch((error) => {
    process.stderr.write(`[soak] unhandled error: ${error?.stack || error}\n`);
    process.exitCode = 2;
    setTimeout(() => process.exit(2), 150).unref();
  });
