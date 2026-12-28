import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { Onboarding } from "./components/Onboarding";
import { LoginOverlay } from "./components/Overlays";
import { PairingDialog } from "./components/PairingDialog";
import { SettingsView } from "./views/SettingsView";
import { ControlStore } from "./store/ControlStore";
import { ONBOARDING_DISMISSED_KEY } from "./services/storage";
import type { PairingGrant, SessionInfo, StatePayload } from "./types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function state(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: {},
    positionMs: 0,
    volume: 0.8,
    repeat: "none",
    capabilities: caps,
    lifecycle: { state: "ready" },
    sessionAuthenticated: false,
    ...overrides,
  };
}

function primarySession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "primary-session",
    role: "primary",
    label: "Browser session",
    current: true,
    capabilities: {
      playback: true,
      pairing: true,
      sessions: true,
      desktop: true,
      loginQr: true,
      lifecycleStart: true,
      lifecycleStop: true,
    },
    ...overrides,
  };
}

function response(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? "application/json" : null,
    },
    json: async () => data,
  } as unknown as Response;
}

const stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function newStore(): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  return store;
}

function setupOnboarding(overrides: {
  state?: StatePayload;
  session?: SessionInfo | null;
  health?: { status?: string; ffmpeg?: string } | null;
  sessions?: SessionInfo[];
} = {}): ControlStore {
  const store = newStore();
  store.sessionInfo = overrides.session === undefined ? primarySession() : overrides.session;
  store.sessionLoaded = true;
  store.sessions = overrides.sessions || [
    { ...primarySession(), current: true },
  ];
  store.health = overrides.health === undefined ? { status: "ok", ffmpeg: "ok" } : overrides.health;
  store.homeCache = { available: true };
  store.applyState(state(overrides.state));
  store.activeView = "home";
  store.notify();
  return store;
}

describe("web onboarding", () => {
  test("loads session identity before showing first-run onboarding", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/session") {
        return response(primarySession({ label: "Browser" }));
      }
      throw new Error("unexpected fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    expect(store.onboardingVisible).toBe(false);
    await act(async () => {
      await store.loadSessionInfo();
    });
    expect(store.sessionInfo?.role).toBe("primary");
    expect(store.onboardingVisible).toBe(true);

    const paired = newStore();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ id: "p1", role: "paired", label: "Pixel", capabilities: { playback: true } })),
    );
    await act(async () => {
      await paired.loadSessionInfo();
    });
    expect(paired.sessionInfo?.role).toBe("paired");
    expect(paired.isPairedSession).toBe(true);
    expect(paired.onboardingVisible).toBe(false);
  });

  test("shows live readiness, dismisses to local storage and stays hidden until reopened", () => {
    const fetchMock = vi.fn(async () => response({}));
    vi.stubGlobal("fetch", fetchMock);
    const store = setupOnboarding();
    const view = render(
      <ControlContext.Provider value={store}>
        <Onboarding />
      </ControlContext.Provider>,
    );
    const root = view.container;
    expect(root.querySelector("#onboarding")).not.toBeNull();
    expect(root.querySelector("#onboarding-spotify")?.getAttribute("data-state")).toBe("ready");
    expect(root.querySelector("#onboarding-spotify")?.textContent).not.toContain("signed in");
    expect(root.querySelector("#onboarding-marketplace")?.getAttribute("data-state")).toBe("ready");
    expect(root.querySelector("#onboarding-android")?.getAttribute("data-state")).toBe("action");
    expect(root.querySelector("#onboarding-playback")?.getAttribute("data-state")).toBe("action");
    expect(root.querySelector("#onboarding-playback")?.textContent).not.toContain(
      "Audio playing in this browser",
    );
    // Health and sessions were already known, so mounting caused no network calls.
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(root.querySelector("#onboarding-dismiss")!);
    expect(root.querySelector("#onboarding")).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe("1");

    const reopened = newStore();
    expect(reopened.onboardingVisible).toBe(false);
    reopened.sessionInfo = primarySession();
    reopened.notify();
    expect(reopened.onboardingVisible).toBe(false);
    act(() => reopened.showOnboarding());
    expect(reopened.onboardingVisible).toBe(true);
    expect(localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBeNull();
  });

  test("reports playback ready only after real local audio is live", () => {
    const store = setupOnboarding();
    const view = render(
      <ControlContext.Provider value={store}>
        <Onboarding />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector("#onboarding-playback")?.getAttribute("data-state")).toBe("action");
    (store as unknown as { audioLive: boolean }).audioLive = true;
    act(() => store.notify());
    expect(view.container.querySelector("#onboarding-playback")?.getAttribute("data-state")).toBe("ready");
    expect(view.container.querySelector("#onboarding-playback")?.textContent).toContain(
      "Audio playing in this browser",
    );
  });

  test("wires each action to the real control path", () => {
    const store = setupOnboarding({
      state: state({ lifecycle: { state: "stopped" }, playback: "stopped", available: false, connection: "disconnected" }),
    });
    const start = vi.spyOn(store, "startSpotify").mockResolvedValue();
    const desktop = vi.spyOn(store, "openDesktop");
    const pairing = vi.spyOn(store, "openPairing");
    const health = vi.spyOn(store, "checkHealth").mockResolvedValue();
    const toggle = vi.spyOn(store, "togglePlay").mockResolvedValue();
    store.state = state({
      lifecycle: { state: "stopped" },
      playback: "stopped",
      available: false,
      connection: "disconnected",
    });
    store.health = { status: "degraded", ffmpeg: "unavailable" };
    store.notify();
    const view = render(
      <ControlContext.Provider value={store}>
        <Onboarding />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#onboarding-spotify-action")!);
    expect(start).toHaveBeenCalledTimes(1);
    fireEvent.click(view.container.querySelector("#onboarding-android-action")!);
    expect(pairing).toHaveBeenCalledTimes(1);
    fireEvent.click(view.container.querySelector("#onboarding-playback-action")!);
    expect(health).toHaveBeenCalledTimes(1);
    expect(toggle).not.toHaveBeenCalled();

    // Marketplace becomes actionable only when Spotify is running; then it
    // opens the existing temporary viewer.
    act(() => {
      store.applyState(state({ lifecycle: { state: "ready" }, playback: "idle" }));
      store.health = { status: "ok", ffmpeg: "ok" };
      store.notify();
    });
    fireEvent.click(view.container.querySelector("#onboarding-marketplace-action")!);
    expect(desktop).toHaveBeenCalledTimes(1);
    fireEvent.click(view.container.querySelector("#onboarding-playback-action")!);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  test.each([200, 409, 503])("closes Spotify login after approval when the QR disappears (%i)", async (status) => {
    let approved = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/login/qr") return approved
        ? response({ image: "" }, status)
        : response({ image: "fixture" });
      if (url === "/api/state") return response(state({ sessionAuthenticated: true }));
      return response({});
    }));
    const store = setupOnboarding({ state: state({ playback: "login_required" }) });
    render(<ControlContext.Provider value={store}><LoginOverlay /></ControlContext.Provider>);
    await waitFor(() => expect(store.loginQR.image).toContain("fixture"));
    approved = true;
    await act(async () => { await store.loadLoginQR(); });
    expect(store.loginRequired).toBe(false);
    expect(document.querySelector("#login-overlay")?.hasAttribute("hidden")).toBe(true);
    expect(store.loginQR.retryVisible).toBe(false);
  });

  test("checks for delayed approval after a displayed QR disappears without retrying the image", async () => {
    let codes = 0;
    let checks = 0;
    const pending = state({ playback: "login_required" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/login/qr") return ++codes === 1
        ? response({ image: "fixture", loginUrl: "https://spotify.com/pair" })
        : response({}, 503);
      if (url === "/api/state") return response(++checks === 1 ? pending : state({ sessionAuthenticated: true }));
      return response({});
    }));
    const store = setupOnboarding({ state: pending });
    await waitFor(() => expect(store.loginQR.image).toContain("fixture"));
    vi.useFakeTimers();
    try {
      await store.loadLoginQR();
      expect(store.loginQR.loginUrl).toBe("");
      expect(store.loginQR.status).toContain("Checking");
      expect(store.loginQR.retryVisible).toBe(false);
      await vi.advanceTimersByTimeAsync(1100);
      expect(store.loginRequired).toBe(false);
      expect(codes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps the retry action when Spotify still requires login", async () => {
    const pending = state({ playback: "login_required" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/api/state" ? response(pending) : response({}, 503),
    ));
    const store = setupOnboarding({ state: pending });
    await waitFor(() => expect(store.loginQR.retryVisible).toBe(true));
    expect(store.loginRequired).toBe(true);
  });

  test("a delayed QR failure cannot reopen login after a signed-in event", async () => {
    let finish!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/api/login/qr" ? delayed : response({}),
    ));
    const store = setupOnboarding({ state: state({ playback: "login_required" }) });
    store.applyState(state({ sessionAuthenticated: true }));
    await act(async () => { finish(response({}, 503)); });
    expect(store.loginRequired).toBe(false);
    expect(store.loginQR.retryVisible).toBe(false);
  });

  test("renders inside the Spotify login overlay with sign-in guidance", () => {
    const store = setupOnboarding({
      state: state({ playback: "login_required", playing: false, sessionAuthenticated: false }),
    });
    vi.stubGlobal("fetch", vi.fn(async () => response({ image: "", loginUrl: "" })));
    const retry = vi.spyOn(store, "retryLoginQR");
    render(
      <ControlContext.Provider value={store}>
        <LoginOverlay />
      </ControlContext.Provider>,
    );
    expect(document.querySelector("#login-overlay")?.hasAttribute("hidden")).toBe(false);
    const onboarding = document.querySelector("#onboarding");
    expect(onboarding).not.toBeNull();
    expect(document.querySelector("#onboarding-spotify")?.textContent).toContain("Sign in to Spotify");
    fireEvent.click(document.querySelector("#onboarding-spotify-action")!);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test("does not render for paired sessions or before session identity is known", () => {
    const paired = setupOnboarding({ session: primarySession({ role: "paired" }) });
    const first = render(
      <ControlContext.Provider value={paired}>
        <Onboarding />
      </ControlContext.Provider>,
    );
    expect(first.container.querySelector("#onboarding")).toBeNull();
    first.unmount();

    const unknown = setupOnboarding({ session: null });
    const second = render(
      <ControlContext.Provider value={unknown}>
        <Onboarding />
      </ControlContext.Provider>,
    );
    expect(second.container.querySelector("#onboarding")).toBeNull();
  });
});

function grantFixture(overrides: Partial<PairingGrant> = {}): PairingGrant {
  return {
    id: "aabbccddeeff001122334455",
    grant: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
    origin: "https://control.example",
    payload: "remoteaudio-pair:v1:eyJvcmlnaW4iOiJodHRwczovL2NvbnRyb2wuZXhhbXBsZSIsImdyYW50IjoiQUJCQyJ9",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ttlSeconds: 120,
    ...overrides,
  };
}

describe("pairing dialog and store", () => {
  test("creates a local QR grant, polls for exchange, and renders QR without external requests", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pair/grants") {
        return response(grantFixture());
      }
      if (url === "/api/pair/grants/aabbccddeeff001122334455") {
        return response({
          id: "aabbccddeeff001122334455",
          state: "exchanged",
          pairedSession: { id: "paired-1", label: "Android device" },
        });
      }
      if (url === "/api/sessions") {
        return response({
          sessions: [
            primarySession(),
            { id: "paired-1", role: "paired", label: "Android device", current: false },
          ],
        });
      }
      if (url === "/api/pair/grants/revoke") {
        return response(null, 204);
      }
      throw new Error(`unexpected fetch ${url} ${init?.method || "GET"}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = setupOnboarding();
    const view = render(
      <ControlContext.Provider value={store}>
        <PairingDialog />
      </ControlContext.Provider>,
    );
    await act(async () => {
      void store.openPairing();
    });
    await waitFor(() => expect(store.pairing.status).toBe("pending"));
    expect(store.pairing.grant?.grant).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
    const createCall = fetchMock.mock.calls.find(([input]) => String(input) === "/api/pair/grants");
    expect(createCall).toBeTruthy();
    const createInit = createCall?.[1] as RequestInit;
    expect(createInit.method).toBe("POST");
    expect(createInit.body).toBe("{}");
    // The grant secret never appears in a URL.
    for (const [input] of fetchMock.mock.calls) {
      expect(String(input)).not.toContain(store.pairing.grant!.grant);
      expect(String(input)).not.toContain("remoteaudio-pair");
    }

    await waitFor(() => expect(view.container.querySelector("#pairing-qr")).not.toBeNull());
    const qr = view.container.querySelector<HTMLImageElement>("#pairing-qr")!;
    expect(qr.getAttribute("src")).toMatch(/^data:image\/(gif|png|svg\+xml);/);
    expect(view.container.querySelector("#pairing-origin")?.textContent).toBe("https://control.example");
    expect(view.container.querySelector("#pairing-host")?.textContent).toBe("control.example");
    expect(view.container.querySelector<HTMLInputElement>("#pairing-code")?.value).toBe(
      "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567",
    );
    expect(view.container.querySelector("#pairing-code")?.getAttribute("data-agent-secret")).not.toBeNull();

    await act(async () => {
      await store.pollPairingGrant();
    });
    expect(store.pairing.status).toBe("exchanged");
    expect(store.pairedSession?.label).toBe("Android device");
    await waitFor(() =>
      expect(view.container.querySelector("#pairing-exchanged")?.textContent).toContain(
        "Android device connected",
      ),
    );
    expect(view.container.querySelector("#pairing-qr")).toBeNull();
  });

  test("expires a code, supports retry and revokes on close", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pair/grants" && init?.method === "POST") {
        calls += 1;
        return response(
          grantFixture({
            id: calls === 1 ? "111111111111111111111111" : "222222222222222222222222",
            expiresAt: new Date(Date.now() + (calls === 1 ? -1000 : 60_000)).toISOString(),
          }),
        );
      }
      if (url === "/api/pair/grants/revoke") {
        return response(null, 204);
      }
      if (url === "/api/sessions") {
        return response({ sessions: [primarySession()] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = setupOnboarding();
    await act(async () => {
      await store.createPairingGrant();
    });
    expect(store.pairing.status).toBe("pending");
    await act(async () => {
      await store.pollPairingGrant();
    });
    expect(store.pairing.status).toBe("expired");

    render(
      <ControlContext.Provider value={store}>
        <PairingDialog />
      </ControlContext.Provider>,
    );
    fireEvent.click(document.querySelector("#pairing-new")!);
    await waitFor(() => expect(store.pairing.grant?.id).toBe("222222222222222222222222"));
    expect(store.pairing.status).toBe("pending");

    fireEvent.click(document.querySelector("#pairing-close")!);
    await waitFor(() => expect(store.pairing.open).toBe(false));
    const revokeCall = fetchMock.mock.calls.find(([input]) => String(input) === "/api/pair/grants/revoke");
    expect(revokeCall).toBeTruthy();
    expect(JSON.parse(String((revokeCall?.[1] as RequestInit).body))).toEqual({
      id: "222222222222222222222222",
    });
  });

  test("does not fake pairing success when the server errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ error: "pairing requires an HTTPS origin" }, 409)),
    );
    const store = setupOnboarding();
    await act(async () => {
      await store.createPairingGrant();
    });
    expect(store.pairing.status).toBe("error");
    expect(store.pairing.grant).toBeNull();
    expect(store.pairing.error).toContain("HTTPS");
    render(
      <ControlContext.Provider value={store}>
        <PairingDialog />
      </ControlContext.Provider>,
    );
    expect(document.querySelector("#pairing-status")?.textContent).toContain("HTTPS");
    expect(document.querySelector("#pairing-qr")).toBeNull();
  });
});

describe("session management in Settings", () => {
  test("lists sessions and revokes a session through the server", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/healthz") return response({ status: "ok", version: "1.2.3", ffmpeg: "ok" });
      if (url === "/api/sessions") {
        return response({
          sessions: [
            primarySession(),
            {
              id: "paired-1",
              role: "paired",
              label: "Pixel",
              createdAt: "2026-01-01T00:00:00Z",
              expiresAt: "2026-02-01T00:00:00Z",
            },
          ],
        });
      }
      if (url === "/api/sessions/revoke" && init?.method === "POST") {
        return response({ revoked: true, current: false });
      }
      if (url.startsWith("/api/webrtc/status")) return response({ enabled: false });
      return response(state());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = setupOnboarding();
    store.sessions = [];
    store.activeView = "settings";
    store.contentView;
    store.notify();
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    await waitFor(() => expect(view.container.querySelector("#session-row-1")).not.toBeNull());
    expect(view.container.querySelector("#session-row-1")?.textContent).toContain("Paired \u00b7 playback only");
    expect(view.container.querySelector("#session-row-1")?.textContent).toContain("Pixel");
    expect(view.container.querySelector("#session-current-0")?.textContent).toBe("Current");

    await act(async () => {
      fireEvent.click(view.container.querySelector("#session-revoke-1")!);
    });
    await waitFor(() => {
      const revoke = fetchMock.mock.calls.find(([input]) => String(input) === "/api/sessions/revoke");
      expect(revoke).toBeTruthy();
      expect(JSON.parse(String((revoke?.[1] as RequestInit).body))).toEqual({ id: "paired-1" });
    });
  });

  test("paired web sessions do not offer desktop access or session administration", () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ status: "ok", ffmpeg: "ok", enabled: false })));
    const store = setupOnboarding({
      session: primarySession({
        role: "paired",
        label: "Paired browser",
        capabilities: { playback: true },
      }),
    });
    store.activeView = "settings";
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector("#settings-devices")).toBeNull();
    expect(view.container.querySelector("#desktop-open")).toBeNull();
    expect(view.container.querySelector("#desktop-paired-unavailable")).not.toBeNull();
    expect(view.container.querySelector("#settings-account-text")?.textContent).toContain("paired device");
  });
});
