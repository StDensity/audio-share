import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { ControlStore } from "./store/ControlStore";
import { SettingsView } from "./views/SettingsView";
import { UpdateDialog } from "./components/UpdateDialog";
import { InstallProgress } from "./components/InstallProgress";
import { TopBar } from "./components/TopBar";
import {
  RELEASE_COMPOSE_COMMAND,
  SOURCE_CHECKOUT_COMMAND,
  formatVersionLabel,
  sanitizeUpdateStatus,
  updateAvailable,
  updateCommandDetails,
  updateStatusText,
} from "./services/updates";
import { installProgressInfo, parseInstallState } from "./services/installProgress";
import type { StatePayload, UpdateStatus } from "./types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: { title: "Test", artist: "Artist", durationMs: 180_000, trackId: "spotify:track:1" },
    positionMs: 0,
    volume: 0.8,
    repeat: "none",
    capabilities: caps,
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready" },
    ...overrides,
  };
}

function response(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === "content-type") return "application/json";
        const match = Object.keys(headers).find((key) => key.toLowerCase() === lower);
        return match ? headers[match] : null;
      },
    },
    json: async () => data,
  } as unknown as Response;
}

const updatePayload: UpdateStatus = {
  enabled: true,
  state: "update_available",
  currentVersion: "v1.2.3",
  latestVersion: "v1.2.4",
  releaseUrl: "https://github.com/StDensity/audio-share/releases/tag/v1.2.4",
  apkName: "Audio-Share-v1.2.4.apk",
  apkUrl: "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk",
  checkedAt: "2026-12-28T12:00:00Z",
  installMethod: "release-compose",
  updateCommand: RELEASE_COMPOSE_COMMAND,
  updateHint: "Run this in the folder containing your release Compose file.",
};

const stores: ControlStore[] = [];
function newStore(): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("update helpers", () => {
  test("sanitises update payloads and rejects untrusted release or APK URLs", () => {
    expect(sanitizeUpdateStatus({ state: "update_available" })).toMatchObject({ state: "error" });
    expect(sanitizeUpdateStatus({ state: "made_up" })).toBeNull();
    const valid = sanitizeUpdateStatus(updatePayload);
    expect(valid).toMatchObject({
      state: "update_available",
      latestVersion: "v1.2.4",
      releaseUrl: updatePayload.releaseUrl,
      apkUrl: updatePayload.apkUrl,
    });

    const untrusted = sanitizeUpdateStatus({
      ...updatePayload,
      releaseUrl: "https://evil.example/releases/tag/v1.2.4",
      apkUrl: "https://evil.example/Audio-Share-v1.2.4.apk",
    });
    expect(untrusted?.releaseUrl).toBeUndefined();
    expect(untrusted?.apkUrl).toBeUndefined();
    expect(untrusted?.apkName).toBeUndefined();
    expect(updateAvailable(untrusted)).toBe(true);

    const wrongAsset = sanitizeUpdateStatus({
      ...updatePayload,
      apkName: "Audio-Share-v1.2.4-arm64.apk",
      apkUrl: "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4-arm64.apk",
    });
    expect(wrongAsset?.apkUrl).toBeUndefined();
  });

  test("formats versions and selects update guidance per install method", () => {
    expect(formatVersionLabel("1.2.3")).toBe("v1.2.3");
    expect(formatVersionLabel("v1.2.3")).toBe("v1.2.3");
    expect(formatVersionLabel("prod")).toBe("prod");
    expect(updateStatusText(null)).toContain("not available");
    expect(updateStatusText({ enabled: true, state: "unknown" })).toContain("stable release version");
    expect(updateStatusText({ enabled: false, state: "disabled" })).toContain("turned off");
    expect(updateCommandDetails(updatePayload).command).toBe(RELEASE_COMPOSE_COMMAND);
    expect(updateCommandDetails(updatePayload).method).toBe("release-compose");
    const source = updateCommandDetails({
      enabled: true,
      state: "unknown",
      currentVersion: "prod",
      installMethod: "source-checkout",
    });
    expect(source.command).toBe(SOURCE_CHECKOUT_COMMAND);
    expect(source.method).toBe("source-checkout");
  });
});

describe("install progress helpers", () => {
  test("accepts only the bounded runtime enum", () => {
    expect(parseInstallState("spotify")).toBe("spotify");
    expect(parseInstallState("ready\n")).toBe("ready");
    expect(parseInstallState("unknown")).toBe("");
    expect(parseInstallState("<script>")).toBe("");
    expect(installProgressInfo("marketplace")).toMatchObject({
      state: "marketplace",
      step: 4,
      total: 6,
      active: true,
      failed: false,
    });
    expect(installProgressInfo("failed")).toMatchObject({ failed: true, active: false });
    expect(installProgressInfo("ready")).toMatchObject({ active: false });
    expect(installProgressInfo("")).toBeNull();
  });
});

describe("update store", () => {
  test("loads update status and reports manual refresh throttling", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/update") return response(updatePayload);
      if (url === "/api/update/check") {
        return response(
          { error: "Update check was run recently. Try again in 60 seconds." },
          429,
          { "Retry-After": "60" },
        );
      }
      if (url === "/api/install-status") return response({ state: "", known: false });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    await store.loadUpdateStatus();
    expect(store.updateAvailable).toBe(true);
    expect(store.updateStatus?.state).toBe("update_available");
    expect(store.updateStatus?.latestVersion).toBe("v1.2.4");

    await store.checkForUpdates();
    expect(store.updateNotice).toContain("Try again in 60 seconds");
    expect(
      fetchMock.mock.calls.some(
        ([url, options]) => String(url) === "/api/update/check" && options?.method === "POST",
      ),
    ).toBe(true);
  });

  test("handles older servers without update or install-status endpoints", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/update" || url === "/api/install-status") return response({ error: "not found" }, 404);
        return response(fixture());
      }),
    );
    const store = newStore();
    await store.loadUpdateStatus();
    await store.loadInstallStatus();
    expect(store.updateUnsupported).toBe(true);
    expect(store.updateError).toBe("");
    expect(store.installStatus).toBe("");
    expect(store.installProgressVisible).toBe(false);
  });

  test("polls first-run status and hides once ready", async () => {
    let state = "preparing";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/install-status") return response({ state, known: true });
        return response(fixture());
      }),
    );
    const store = newStore();
    await store.loadInstallStatus();
    expect(store.installStatus).toBe("preparing");
    expect(store.installProgressVisible).toBe(true);
    state = "ready";
    await store.loadInstallStatus();
    expect(store.installStatus).toBe("ready");
    expect(store.installProgressVisible).toBe(false);
  });
});

describe("web update UI", () => {
  test("Settings lists versions, dot marks update, dialog has trusted links and copyable command", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/healthz") return response({ status: "ok", version: "v1.2.3", ffmpeg: "ok" });
        if (url === "/api/update") return response(updatePayload);
        if (url === "/api/install-status") return response({ state: "", known: false });
        return response(fixture());
      }),
    );
    const store = newStore();
    store.applyState(fixture());
    store.health = { status: "ok", version: "v1.2.3", ffmpeg: "ok" };
    store.updateStatus = updatePayload;
    store.activeView = "settings";
    store.menuOpen = true;

    const view = render(
      <ControlContext.Provider value={store}>
        <TopBar />
        <SettingsView />
        <UpdateDialog />
      </ControlContext.Provider>,
    );
    const root = view.container;

    await waitFor(() => expect(document.querySelector("#menu-settings-dot")).not.toBeNull());
    expect(root.querySelector("#settings-server-version")?.textContent).toBe("v1.2.3");
    expect(root.querySelector("#settings-update-status")?.textContent).toContain("Update available: v1.2.4");
    expect(root.querySelector("#settings-version")?.textContent).toContain("server v1.2.3");
    expect(root.querySelector("#settings-update-details")?.textContent).toContain("View update");

    fireEvent.click(root.querySelector("#settings-update-details")!);
    await waitFor(() => expect(document.querySelector("#update-dialog")).not.toBeNull());
    const dialog = document.querySelector("#update-dialog")!;
    expect(dialog.querySelector("#update-release-notes")?.getAttribute("href")).toBe(
      "https://github.com/StDensity/audio-share/releases/tag/v1.2.4",
    );
    expect(dialog.querySelector("#update-apk")?.getAttribute("href")).toBe(
      "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk",
    );
    expect(dialog.querySelector("#update-apk")?.textContent).toContain("Audio-Share-v1.2.4.apk");
    expect(dialog.querySelector("#update-command-text")?.textContent).toBe(RELEASE_COMPOSE_COMMAND);

    fireEvent.click(dialog.querySelector("#update-copy-command")!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(RELEASE_COMPOSE_COMMAND));
    await waitFor(() => expect(dialog.querySelector("#update-copy-status")?.textContent).toContain("copied"));
    expect(dialog.querySelector("#update-release-notes")?.getAttribute("target")).toBe("_blank");
    expect(dialog.querySelector("#update-release-notes")?.getAttribute("rel")).toContain("noopener");
  });

  test("source checkout update dialog shows source guidance without release links", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/healthz") return response({ status: "ok", version: "prod", ffmpeg: "ok" });
        if (url === "/api/update") {
          return response({
            enabled: true,
            state: "unknown",
            currentVersion: "prod",
            installMethod: "source-checkout",
            updateCommand: SOURCE_CHECKOUT_COMMAND,
            updateHint: "Pull the latest source and rebuild.",
          });
        }
        if (url === "/api/install-status") return response({ state: "", known: false });
        return response(fixture());
      }),
    );
    const store = newStore();
    store.applyState(fixture());
    store.health = { status: "ok", version: "prod", ffmpeg: "ok" };
    store.updateStatus = {
      enabled: true,
      state: "unknown",
      currentVersion: "prod",
      installMethod: "source-checkout",
      updateCommand: SOURCE_CHECKOUT_COMMAND,
      updateHint: "Pull the latest source and rebuild.",
    };
    store.activeView = "settings";

    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
        <UpdateDialog />
      </ControlContext.Provider>,
    );
    const root = view.container;
    expect(root.querySelector("#settings-server-version")?.textContent).toBe("prod");
    expect(root.querySelector("#settings-update-status")?.textContent).toContain("stable release version");
    fireEvent.click(root.querySelector("#settings-update-details")!);
    await waitFor(() => expect(document.querySelector("#update-dialog")).not.toBeNull());
    const dialog = document.querySelector("#update-dialog")!;
    expect(dialog.querySelector("#update-command-text")?.textContent).toBe(SOURCE_CHECKOUT_COMMAND);
    expect(dialog.querySelector("#update-release-notes")).toBeNull();
    expect(dialog.querySelector("#update-apk")).toBeNull();
    expect(dialog.querySelector("#update-command-hint")?.textContent).toContain("Pull the latest source");
  });

  test("InstallProgress renders active setup steps in the main app and hides when unknown", () => {
    const store = newStore();
    const view = render(
      <ControlContext.Provider value={store}>
        <InstallProgress />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector("#install-progress")).toBeNull();
    store.installStatus = "spotify";
    view.rerender(
      <ControlContext.Provider value={store}>
        <InstallProgress />
      </ControlContext.Provider>,
    );
    const panel = view.container.querySelector("#install-progress");
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-state")).toBe("spotify");
    expect(view.container.querySelector("#install-progress-status")?.textContent).toBe("Starting Spotify");
    expect(view.container.querySelector<HTMLProgressElement>("#install-progress-bar")?.value).toBe(2);
    store.installStatus = "ready";
    view.rerender(
      <ControlContext.Provider value={store}>
        <InstallProgress />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector("#install-progress")).toBeNull();
  });
});
