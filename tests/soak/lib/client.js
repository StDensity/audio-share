// Minimal authenticated HTTP client for the control service plus an Ogg/Opus
// stream reader. Node's fetch has no cookie jar, so this file provides the small
// amount of state the harness needs (session + CSRF cookies).

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function jitter(baseMs, fraction = 0.2) {
  const delta = baseMs * fraction;
  return Math.max(50, Math.round(baseMs - delta + Math.random() * 2 * delta));
}

export function percentile(values, p) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function parseSetCookie(raw) {
  const [pair, ...attributes] = raw.split(";");
  const eq = pair.indexOf("=");
  if (eq < 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;
  const attrs = {};
  for (const attribute of attributes) {
    const [key, ...rest] = attribute.split("=");
    attrs[key.trim().toLowerCase()] = rest.join("=").trim();
  }
  return { name, value, attrs, raw };
}

export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  update(headers) {
    const setCookies =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")]
          : [];
    for (const raw of setCookies) {
      const cookie = parseSetCookie(raw);
      if (!cookie) continue;
      if (cookie.value === "" || cookie.attrs["max-age"] === "-1") {
        this.cookies.delete(cookie.name);
      } else {
        this.cookies.set(cookie.name, cookie);
      }
    }
  }

  get(name) {
    return this.cookies.get(name)?.value ?? null;
  }

  attributes(name) {
    return this.cookies.get(name)?.attrs ?? null;
  }

  header() {
    return [...this.cookies.values()]
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  cloneHeader() {
    return this.header();
  }
}

export class ApiError extends Error {
  constructor(message, { status = 0, body = "", path = "", cause } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.path = path;
    this.cause = cause;
  }
}

export class ControlClient {
  constructor(baseUrl, token, label) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.label = label;
    this.jar = new CookieJar();
    this.loginInfo = null;
  }

  headers(extra = {}) {
    const headers = {
      Origin: this.baseUrl,
      "Sec-Fetch-Site": "same-origin",
      ...extra,
    };
    const cookie = this.jar.header();
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  async request(method, path, { body, form, timeoutMs = 10000, signal, allowStatuses = [] } = {}) {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort(signal.reason);
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    const headers = this.headers();
    let payload;
    if (form) {
      payload = form.toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    const csrf = this.jar.get("ra_control_csrf");
    if (csrf && method !== "GET" && method !== "HEAD") {
      headers["X-Control-CSRF"] = csrf;
    }

    const started = Date.now();
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        redirect: "manual",
        signal: controller.signal,
      });
      this.jar.update(response.headers);
      const text = await response.text();
      const durationMs = Date.now() - started;
      if (
        !response.ok &&
        response.status !== 303 &&
        response.status !== 302 &&
        !allowStatuses.includes(response.status)
      ) {
        throw new ApiError(`${method} ${path} -> ${response.status}`, {
          status: response.status,
          body: text.slice(0, 500),
          path,
        });
      }
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text.slice(0, 500);
        }
      }
      return {
        status: response.status,
        data,
        text,
        durationMs,
        headers: response.headers,
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        `${method} ${path} failed: ${error?.message || error}`,
        { path, cause: error },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async login(token = this.token) {
    this.token = token;
    this.jar = new CookieJar();
    const result = await this.request("POST", "/api/session", {
      form: new URLSearchParams({ token }),
      timeoutMs: 15000,
    });
    const session = this.jar.get("ra_control_session");
    if (!session) {
      const location = result.headers.get("location") || "";
      throw new ApiError(
        `login ${this.label} did not issue a session cookie (${result.status} ${location})`,
        { status: result.status, path: "/api/session" },
      );
    }
    this.loginInfo = {
      status: result.status,
      sessionCookiePresent: true,
      sessionCookieAttributes: this.jar.attributes("ra_control_session"),
      csrfCookiePresent: Boolean(this.jar.get("ra_control_csrf")),
      csrfCookieAttributes: this.jar.attributes("ra_control_csrf"),
      tookMs: result.durationMs,
    };
    return this.loginInfo;
  }

  async state(options = {}) {
    const result = await this.request("GET", "/api/state", options);
    return result;
  }

  async home(options = {}) {
    return this.request("GET", "/api/home", options);
  }

  async search(query, options = {}) {
    return this.request("GET", `/api/search?q=${encodeURIComponent(query)}`, options);
  }

  async library(options = {}) {
    return this.request("GET", "/api/library", options);
  }

  async queue(options = {}) {
    return this.request("GET", "/api/queue", options);
  }

  async queueAdd(uri, options = {}) {
    return this.request("POST", "/api/queue", { ...options, body: { uri } });
  }

  async queueRemove(uri, options = {}) {
    return this.request("DELETE", "/api/queue", { ...options, body: { uri } });
  }

  async playURI(uri, options = {}) {
    return this.request("POST", "/api/play-uri", { ...options, body: { uri } });
  }

  async status(options = {}) {
    return this.request("GET", "/api/status", options);
  }

  async bridge(options = {}) {
    return this.request("GET", "/api/bridge", options);
  }

  // Reads an audio stream for the supplied AbortSignal. Returns bytes read.
  // A non-200 response is an ApiError so the caller can distinguish auth (401)
  // from capacity (503) and transport failures.
  async stream({ signal, onBytes, timeoutMs = 15000 } = {}) {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort(signal.reason);
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error(`stream open timeout after ${timeoutMs}ms`)),
      timeoutMs,
    );

    let response;
    try {
      response = await fetch(`${this.baseUrl}/stream?ts=${Date.now()}`, {
        headers: this.headers({ Accept: "audio/ogg" }),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      throw new ApiError(`stream connect failed: ${error?.message || error}`, {
        path: "/stream",
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status !== 200) {
      const text = await response.text().catch(() => "");
      throw new ApiError(`stream -> ${response.status}`, {
        status: response.status,
        body: text.slice(0, 200),
        path: "/stream",
      });
    }

    const reader = response.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          bytes += value.byteLength;
          onBytes?.(value.byteLength);
        }
      }
    } catch (error) {
      if (signal?.aborted || controller.signal.aborted) {
        return bytes;
      }
      throw new ApiError(`stream read failed: ${error?.message || error}`, {
        path: "/stream",
        cause: error,
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Do not await cancel(): after an aborted read, some runtimes never
      // settle the cancel promise, which would hang harness shutdown.
      try {
        reader.cancel().catch(() => {});
      } catch {
        // Reader may already be closed.
      }
    }
    return bytes;
  }
}

export async function waitForHealth(baseUrl, timeoutMs = 60000, intervalMs = 250) {
  const started = Date.now();
  let attempts = 0;
  let lastError = "";
  while (Date.now() - started < timeoutMs) {
    attempts += 1;
    try {
      const response = await fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(Math.min(2000, timeoutMs)),
      });
      const body = await response.text();
      if (response.ok) {
        return {
          ok: true,
          ms: Date.now() - started,
          attempts,
          status: response.status,
          body,
        };
      }
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error?.message || String(error);
    }
    await sleep(intervalMs);
  }
  return {
    ok: false,
    ms: Date.now() - started,
    attempts,
    status: 0,
    error: lastError,
  };
}
