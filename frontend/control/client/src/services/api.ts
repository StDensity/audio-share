import type { StatePayload, LifecycleStatus, ListenerInfo } from "../types";

const CSRF_COOKIE = "ra_control_csrf";

export function readCookie(name: string): string {
  const prefix = `${name}=`;
  for (const raw of document.cookie.split(";")) {
    const part = raw.trim();
    if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length));
  }
  return "";
}

export function csrfToken(): string {
  return readCookie(CSRF_COOKIE);
}

export class ApiError extends Error {
  status = 0;
  code?: string;
  state?: StatePayload;
  lifecycle?: LifecycleStatus;
  listener?: ListenerInfo;
  intentVersion?: number;
  retryAfter?: number | string;
  unsupported?: boolean;
  listenerBusy?: boolean;

  constructor(message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  getLeaseHeaders: () => Record<string, string> | null;
  onUnauthorized: () => void;
  onListenerSuperseded: () => void;
  onError: (message: string) => void;
}

export class ApiClient {
  private options: ApiClientOptions;

  constructor(options: ApiClientOptions) {
    this.options = options;
  }

  async request<T = StatePayload>(path: string, requestOptions: ApiRequestOptions = {}): Promise<T> {
    const { timeoutMs: rawTimeout, signal: externalSignal, ...rest } = requestOptions;
    const opts: RequestInit = {
      credentials: "same-origin",
      cache: "no-store",
      ...rest,
    };
    opts.headers = { ...((opts.headers as Record<string, string>) || {}) };
    const headers = opts.headers as Record<string, string>;
    const leaseHeaders = this.options.getLeaseHeaders();
    if (leaseHeaders) Object.assign(headers, leaseHeaders);
    if (opts.method && opts.method !== "GET") {
      headers["X-Control-CSRF"] = csrfToken();
      if (rest.body !== undefined && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
    }
    const controller = new AbortController();
    const timeoutMs = Number.isFinite(rawTimeout) ? Number(rawTimeout) : 6500;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    opts.signal = controller.signal;
    try {
      const response = await fetch(path, opts);
      if (response.status === 401) {
        this.options.onUnauthorized();
        const error = new ApiError("authentication required");
        error.status = 401;
        throw error;
      }
      const type = response.headers.get("content-type") || "";
      const data = type.includes("application/json") ? await response.json() : null;
      if (!response.ok) {
        const error = new ApiError((data && data.error) || `request failed (${response.status})`);
        error.status = response.status;
        error.code = data && data.error;
        error.state = data && data.state;
        error.lifecycle = data && data.lifecycle;
        error.listener = data && data.listener;
        if (data && data.intentVersion !== undefined) {
          error.intentVersion = data.intentVersion;
        }
        this.options.onError(String(error.message || "request failed").slice(0, 180));
        if (
          response.status === 409 &&
          error.code === "listener superseded" &&
          !String(path).startsWith("/api/listener/claim")
        ) {
          this.options.onListenerSuperseded();
        }
        const retryAfter = response.headers.get("Retry-After");
        if (retryAfter) error.retryAfter = Number(retryAfter) || retryAfter;
        throw error;
      }
      return data as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
