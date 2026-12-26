"use strict";

// Temporary noVNC viewer. The server authorizes this page with the control
// session, then issues a separate short-lived HttpOnly cookie for the proxied
// noVNC assets and websockify. The VNC password is returned only in the start
// response, kept in memory, handed to RFB, and never written to the DOM, URL or
// browser storage.

const CSRF_COOKIE = "ra_control_csrf";
const STOP_TIMEOUT_MS = 2500;
const CONNECT_TIMEOUT_MS = 12000;

const el = {
  back: document.getElementById("desktop-back"),
  close: document.getElementById("desktop-close"),
  expiry: document.getElementById("desktop-expiry"),
  status: document.getElementById("desktop-status"),
  screen: document.getElementById("desktop-screen"),
  error: document.getElementById("desktop-error"),
  errorText: document.getElementById("desktop-error-text"),
  retry: document.getElementById("desktop-retry"),
};

const state = {
  rfb: null,
  expiresAt: 0,
  expiryTimer: null,
  connectTimer: null,
  stopping: false,
  starting: false,
  connected: false,
  stopSent: true,
};

function readCookie(name) {
  const prefix = name + "=";
  for (const raw of document.cookie.split(";")) {
    const part = raw.trim();
    if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length));
  }
  return "";
}

function csrfToken() {
  return readCookie(CSRF_COOKIE);
}

function setText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}

function setStatus(value) {
  setText(el.status, value);
  if (el.status) el.status.hidden = value === "";
}

function showError(message) {
  setText(el.errorText, message);
  if (el.error) el.error.hidden = false;
}

function hideError() {
  if (el.error) el.error.hidden = true;
}

function setBusy(busy) {
  for (const button of [el.back, el.close, el.retry]) {
    if (button) button.disabled = busy;
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers: {
      ...(options.headers || {}),
      "X-Control-CSRF": csrfToken(),
    },
  });
  let data = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function stopExpiryTimer() {
  if (state.expiryTimer !== null) {
    clearInterval(state.expiryTimer);
    state.expiryTimer = null;
  }
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function startExpiryTimer() {
  stopExpiryTimer();
  const tick = () => {
    const remaining = state.expiresAt - Date.now();
    if (remaining <= 0) {
      stopExpiryTimer();
      expire();
      return;
    }
    setText(el.expiry, `Session ends in ${formatRemaining(remaining)}`);
  };
  tick();
  state.expiryTimer = setInterval(tick, 1000);
}

function clearConnectTimer() {
  if (state.connectTimer !== null) {
    clearTimeout(state.connectTimer);
    state.connectTimer = null;
  }
}

function disconnectLocal() {
  clearConnectTimer();
  stopExpiryTimer();
  const rfb = state.rfb;
  state.rfb = null;
  state.connected = false;
  if (!rfb) return;
  try {
    rfb.disconnect();
  } catch {
    // The socket may already be closed.
  }
}

async function stopSession(navigate) {
  if (state.stopping) return;
  state.stopping = true;
  setBusy(true);
  disconnectLocal();
  setStatus("Closing the desktop session\u2026");
  try {
    if (state.stopSent) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STOP_TIMEOUT_MS);
    try {
      await request("/api/desktop/stop", {
        method: "POST",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // The authorization and the agent session both expire independently; a
    // failed close must not trap the operator on this page.
  } finally {
    state.stopping = false;
    state.stopSent = true;
    setBusy(false);
    if (navigate) {
      if (location.hash === "#viewer") window.close();
      else location.assign("/");
    }
  }
}

function sendStopBeacon() {
  if (state.stopSent) return;
  state.stopSent = true;
  // pagehide cannot wait for an async request. keepalive lets the browser send
  // the small CSRF-authenticated POST while the document is being discarded.
  try {
    fetch("/api/desktop/stop", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      keepalive: true,
      headers: { "X-Control-CSRF": csrfToken() },
    }).catch(() => {});
  } catch {
    // Best effort only.
  }
}

async function startSession() {
  if (state.starting || state.stopping) return;
  state.starting = true;
  // Cookies are shared across tabs. A viewer rejected as busy must never
  // close the desktop that another tab owns.
  state.stopSent = true;
  let sessionStarted = false;
  disconnectLocal();
  setBusy(true);
  hideError();
  setStatus("Starting a secure desktop session\u2026");
  setText(el.expiry, "");
  if (el.screen) el.screen.replaceChildren();

  try {
    const data = await request("/api/desktop/start", { method: "POST" });
    sessionStarted = true;
    state.stopSent = false;
    let password = data && typeof data.password === "string" ? data.password : "";
    const expiresAt = data ? Date.parse(data.expiresAt) : NaN;
    if (!password || !Number.isFinite(expiresAt)) {
      password = "";
      throw new Error("The desktop session response was incomplete.");
    }
    if (expiresAt <= Date.now()) {
      password = "";
      throw new Error("The desktop session already expired.");
    }

    let RFB;
    try {
      const module = await import("/desktop/vnc/core/rfb.js");
      RFB = module.default || module.RFB;
    } catch {
      password = "";
      throw new Error("The desktop viewer could not be loaded.");
    }
    if (typeof RFB !== "function") {
      password = "";
      throw new Error("The desktop viewer could not be loaded.");
    }

    const target = el.screen;
    if (!target) throw new Error("The desktop viewer is unavailable.");
    target.replaceChildren();

    const wsUrl = new URL("/desktop/vnc/websockify", location.href);
    wsUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";

    const rfb = new RFB(target, wsUrl.href, {
      credentials: { password },
      shared: true,
    });
    password = "";
    state.rfb = rfb;
    state.expiresAt = expiresAt;
    rfb.scaleViewport = true;
    rfb.resizeSession = true;
    rfb.focusOnClick = true;
    rfb.clipViewport = false;

    rfb.addEventListener("connect", () => {
      if (state.rfb !== rfb) return;
      clearConnectTimer();
      state.connected = true;
      hideError();
      setStatus("Connected. Use the Spotify desktop to manage extensions.");
      startExpiryTimer();
    });
    rfb.addEventListener("disconnect", () => {
      if (state.rfb !== rfb || state.stopping) return;
      clearConnectTimer();
      const wasConnected = state.connected;
      state.connected = false;
      stopExpiryTimer();
      setStatus("Desktop disconnected.");
      showError(
        wasConnected
          ? "The desktop connection ended. Start a new temporary session or go back to the player."
          : "The desktop viewer could not connect. Start a new temporary session or go back to the player.",
      );
      sendStopBeacon();
    });
    rfb.addEventListener("credentialsrequired", () => {
      if (state.rfb !== rfb) return;
      setStatus("The desktop password was rejected.");
      showError("The desktop password was rejected. Start a new temporary session.");
      disconnectLocal();
      sendStopBeacon();
    });
    rfb.addEventListener("securityfailure", () => {
      if (state.rfb !== rfb) return;
      setStatus("The desktop security check failed.");
      showError("The desktop security check failed. Start a new temporary session.");
      disconnectLocal();
      sendStopBeacon();
    });

    setStatus("Connecting to the Spotify desktop\u2026");
    startExpiryTimer();
    state.connectTimer = setTimeout(() => {
      if (state.rfb !== rfb || state.connected) return;
      failConnect();
    }, CONNECT_TIMEOUT_MS);
  } catch (error) {
    if (sessionStarted) {
      try {
        await request("/api/desktop/stop", { method: "POST" });
        state.stopSent = true;
      } catch {
        // The agent expiry is authoritative even if this best-effort close fails.
      }
    }
    const message =
      error && error.status === 503
        ? "The desktop is unavailable. Start Spotify first, then try again."
        : error && error.status === 409
          ? "A desktop session is already open in another tab. Close that tab, or wait a few seconds and try again."
          : error && error.status === 429
            ? "Too many desktop requests. Wait a moment and try again."
            : (error && error.message) || "The desktop could not be started.";
    setStatus("");
    showError(message);
  } finally {
    state.starting = false;
    setBusy(false);
  }
}

// A WebSocket handshake can stall without ever firing error or close. Release
// the server-side session after a bounded wait so the user can retry instead of
// being locked out until the full temporary-desktop TTL.
async function failConnect() {
  if (state.stopping) return;
  state.stopping = true;
  disconnectLocal();
  stopExpiryTimer();
  setStatus("");
  setBusy(true);
  showError("The desktop viewer could not connect. Start a new temporary session or go back to the player.");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STOP_TIMEOUT_MS);
    try {
      await request("/api/desktop/stop", { method: "POST", signal: controller.signal });
      state.stopSent = true;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    sendStopBeacon();
  } finally {
    state.stopping = false;
    setBusy(false);
  }
}

async function expire() {
  if (state.stopping) return;
  disconnectLocal();
  setStatus("This desktop session expired.");
  showError("This temporary desktop session expired. Start a new one or go back to the player.");
  state.stopSent = true;
  try {
    await request("/api/desktop/stop", { method: "POST" });
  } catch {
    // Agent-side expiry is authoritative too.
  }
}

if (el.back) el.back.addEventListener("click", () => stopSession(true));
if (el.close) el.close.addEventListener("click", () => stopSession(true));
if (el.retry) el.retry.addEventListener("click", startSession);

window.addEventListener("pagehide", (event) => {
  if (event && event.persisted) return;
  sendStopBeacon();
});
window.addEventListener("beforeunload", sendStopBeacon);

startSession();
