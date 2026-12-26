// Auth and recovery scenarios. These are deliberately real container operations
// on the isolated soak container, never on the live 8090 stack.

import crypto from "node:crypto";
import {
  killContainer,
  removeContainer,
  restartContainer,
  runContainer,
  startContainer,
  stopContainer,
} from "./docker.js";
import { sleep, waitForHealth } from "./client.js";
import { reauthenticateAll } from "./traffic.js";

async function statusOfState(client) {
  try {
    const result = await client.state({ timeoutMs: 5000 });
    return { status: result.status, ok: result.status === 200 };
  } catch (error) {
    return { status: error?.status ?? 0, ok: false, error: error?.message };
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return Date.now() - started;
    await sleep(intervalMs);
  }
  return null;
}

export async function runRecoveryScenarios({
  config,
  port,
  image,
  clients,
  state,
  baseUrl,
  initialToken,
  auth,
}) {
  const recovery = [];
  let token = initialToken;
  const primary = clients[0];

  const setPhase = (phase) => {
    state.phase = phase;
  };

  // 1. Same token, container restart. The session cookie must remain valid
  //    because the HMAC key is derived from CONTROL_TOKEN, not process memory.
  {
    setPhase("recovery:same-token-restart");
    const started = Date.now();
    let dockerMs = null;
    let health = { ok: false, ms: null };
    let authState = { status: 0, ok: false };
    let mutationStatus = 0;
    try {
      dockerMs = await restartContainer(config.containerName);
      health = await waitForHealth(baseUrl, 45000, 250);
      const total = Date.now() - started;
      authState = await statusOfState(primary);
      if (authState.ok) {
        try {
          const mutation = await primary.request("POST", "/api/pause", {
            timeoutMs: 8000,
          });
          mutationStatus = mutation.status;
        } catch (error) {
          mutationStatus = error?.status ?? 0;
        }
      }
      recovery.push({
        name: "same-token-restart",
        ok: health.ok && authState.ok === true,
        healthMs: health.ok ? total : null,
        dockerCommandMs: dockerMs,
        authPersisted: authState.ok,
        stateStatus: authState.status,
        csrfMutationStatus: mutationStatus,
        attempts: health.attempts,
      });
      auth.sameTokenRestart = {
        authPersisted: authState.ok,
        stateStatus: authState.status,
        csrfMutationStatus: mutationStatus,
        healthMs: health.ok ? total : null,
      };
    } catch (error) {
      recovery.push({
        name: "same-token-restart",
        ok: false,
        healthMs: null,
        error: error?.message || String(error),
      });
    }
  }

  // 2. Token rotation by recreating the container with a new token. The old
  //    cookie must be rejected (new HMAC key); a fresh login must work.
  {
    setPhase("recovery:token-rotation");
    const oldClient = primary;
    const rotatedToken = crypto.randomBytes(32).toString("hex");
    const started = Date.now();
    let health = { ok: false, ms: null };
    try {
      await stopContainer(config.containerName);
      await removeContainer(config.containerName);
      await runContainer({
        config,
        port,
        token: rotatedToken,
        image,
      });
      health = await waitForHealth(baseUrl, 45000, 250);
      const total = Date.now() - started;
      token = rotatedToken;

      const oldAfter = await statusOfState(oldClient);
      const loginResults = await reauthenticateAll(clients, token, state);
      const newTokenLoginOk = loginResults.every((result) => result.ok);
      recovery.push({
        name: "token-rotation",
        ok: health.ok && oldAfter.status === 401 && newTokenLoginOk,
        healthMs: health.ok ? total : null,
        oldCookieRejected: oldAfter.status === 401,
        oldCookieStatus: oldAfter.status,
        newTokenLoginOk,
        relogin: loginResults,
        attempts: health.attempts,
      });
      auth.tokenRotation = {
        oldCookieRejected: oldAfter.status === 401,
        oldCookieStatus: oldAfter.status,
        newTokenLoginOk,
        relogin: loginResults,
      };
    } catch (error) {
      recovery.push({
        name: "token-rotation",
        ok: false,
        healthMs: null,
        error: error?.message || String(error),
      });
    }
  }

  // 3. Hard kill (SIGKILL) then start. Measures time-to-health and confirms the
  //    session (same token) and the traffic loops recover.
  {
    setPhase("recovery:kill-restart");
    const connectionsBefore = state.counters.streamConnections;
    const started = Date.now();
    let health = { ok: false, ms: null };
    try {
      await killContainer(config.containerName);
      await startContainer(config.containerName);
      health = await waitForHealth(baseUrl, 60000, 250);
      const total = Date.now() - started;
      const authState = await statusOfState(primary);
      const streamsRecoveredMs = await waitFor(
        () =>
          state.counters.streamConnections > connectionsBefore &&
          state.counters.activeStreams > 0,
        15000,
      );
      recovery.push({
        name: "kill-restart",
        ok: health.ok && authState.ok === true && streamsRecoveredMs !== null,
        healthMs: health.ok ? total : null,
        authPersisted: authState.ok,
        stateStatus: authState.status,
        streamsRecoveredMs,
        attempts: health.attempts,
      });
      auth.killRestart = {
        authPersisted: authState.ok,
        stateStatus: authState.status,
        streamsRecoveredMs,
        healthMs: health.ok ? total : null,
      };
    } catch (error) {
      recovery.push({
        name: "kill-restart",
        ok: false,
        healthMs: null,
        error: error?.message || String(error),
      });
    }
  }

  setPhase("steady");
  auth.finalTokenFingerprint = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex")
    .slice(0, 12);
  return { recovery, token, auth };
}
