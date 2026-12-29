import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlStore } from "./ControlStore";
import type { StatePayload } from "../types";

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: {
      title: "Track",
      artist: "Artist",
      album: "Album",
      artworkUrl: "",
      durationMs: 180_000,
      trackId: "spotify:track:one",
      uri: "spotify:track:one",
    },
    positionMs: 0,
    volume: 0.8,
    repeat: "none",
    capabilities: { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true },
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready", idleTimeoutMs: 1_800_000 },
    ...overrides,
  };
}

function response(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
    },
    json: async () => data,
  } as unknown as Response;
}

const stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  document.cookie = "ra_control_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sliding web session renewal", () => {
  test("renews once when due on user activity and follows the server schedule", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "/api/session/refresh") {
        return response({
          renewed: true,
          expiresAt: "2027-01-01T00:00:00Z",
          renewAfterSeconds: 86_400,
        });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    document.cookie = "ra_control_csrf=csrf-value; path=/";
    const store = new ControlStore();
    stores.push(store);
    store.sessionInfo = {
      id: "primary-1",
      role: "primary",
      label: "Browser",
      expiresAt: "2026-12-30T00:00:00Z",
    };

    // Passive state updates only record the schedule; they never renew.
    store.applyState(fixture({ sessionRenewAfterSeconds: 0 }));
    store.applyState(fixture({ sessionRenewAfterSeconds: 0 }));
    await Promise.resolve();
    expect(calls.filter((call) => call.url === "/api/session/refresh")).toHaveLength(0);

    store.noteUserActivity();
    await vi.waitFor(() =>
      expect(store.sessionInfo?.expiresAt).toBe("2027-01-01T00:00:00Z"),
    );
    const refreshCalls = calls.filter((call) => call.url === "/api/session/refresh");
    expect(refreshCalls).toHaveLength(1);
    const refresh = refreshCalls[0];
    expect(refresh.init?.method).toBe("POST");
    expect(refresh.init?.body).toBe("{}");
    expect((refresh.init?.headers as Record<string, string>)["X-Control-CSRF"]).toBe("csrf-value");

    // The returned daily schedule throttles further activity without another call.
    store.noteUserActivity();
    await Promise.resolve();
    expect(calls.filter((call) => call.url === "/api/session/refresh")).toHaveLength(1);

    // A shorter server-provided schedule can make a later state due immediately.
    store.applyState(fixture({ sessionRenewAfterSeconds: 0 }));
    store.noteUserActivity();
    await vi.waitFor(() =>
      expect(calls.filter((call) => call.url === "/api/session/refresh")).toHaveLength(2),
    );
  });

  test("loads the initial renewal schedule from session info", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/session") {
        return response({
          id: "paired-1",
          role: "paired",
          label: "Phone",
          renewAfterSeconds: 30,
          capabilities: { playback: true },
        });
      }
      if (url === "/api/session/refresh") {
        return response({ renewed: true, renewAfterSeconds: 30 });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    document.cookie = "ra_control_csrf=csrf-value; path=/";
    const store = new ControlStore();
    stores.push(store);
    await store.loadSessionInfo();
    expect(calls).toContain("/api/session");

    // Not due yet according to server-provided seconds.
    store.noteUserActivity();
    await Promise.resolve();
    expect(calls.filter((url) => url === "/api/session/refresh")).toHaveLength(0);

    // A due state schedule (for example after the shorter TTL window passes)
    // lets the next user activity renew.
    store.applyState(fixture({ sessionRenewAfterSeconds: 0 }));
    store.noteUserActivity();
    await vi.waitFor(() => expect(calls).toContain("/api/session/refresh"));
  });

  test("web input events invoke renewal only after the app initializes", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "/api/session") {
          return response({
            id: "primary-1",
            role: "primary",
            label: "Browser",
            renewAfterSeconds: 0,
            capabilities: { playback: true },
          });
        }
        if (url === "/api/session/refresh") {
          return response({ renewed: true, renewAfterSeconds: 86_400 });
        }
        if (url === "/api/state") {
          return response(fixture({ sessionRenewAfterSeconds: 0 }));
        }
        if (url === "/api/webrtc/status") return response({ enabled: false });
        if (url === "/healthz") return response({ status: "ok", version: "test" });
        return response({});
      }),
    );
    document.cookie = "ra_control_csrf=csrf-value; path=/";
    const store = new ControlStore();
    stores.push(store);
    store.init();
    await vi.waitFor(() => expect(store.state).not.toBeNull());
    expect(calls.filter((url) => url === "/api/session/refresh")).toHaveLength(0);

    window.dispatchEvent(new Event("pointerdown"));
    await vi.waitFor(() =>
      expect(calls.filter((url) => url === "/api/session/refresh")).toHaveLength(1),
    );
    // Background intervals/timers created by init must not trigger another renewal.
    window.dispatchEvent(new Event("keydown"));
    await Promise.resolve();
    expect(calls.filter((url) => url === "/api/session/refresh")).toHaveLength(1);
  });

  test("disables renewal cleanly when a legacy server has no refresh route", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "/api/session/refresh") return response({ error: "not found" }, 404);
        return response(fixture());
      }),
    );
    document.cookie = "ra_control_csrf=csrf-value; path=/";
    const store = new ControlStore();
    stores.push(store);
    store.applyState(fixture({ sessionRenewAfterSeconds: 0 }));
    store.noteUserActivity();
    await vi.waitFor(() => expect(calls).toContain("/api/session/refresh"));
    store.noteUserActivity();
    await Promise.resolve();
    expect(calls.filter((url) => url === "/api/session/refresh")).toHaveLength(1);
  });
});
