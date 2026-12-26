import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createAgent } from "@ui-sdk/react/agent";
import { expect, test } from "vitest";
import { App } from "./App";
import { ControlStore } from "./store/ControlStore";

const agent = createAgent();

test("an agent can find named controls and switch the primary section", async () => {
  const store = new ControlStore();
  store.activeView = "search";
  store.applyState({
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: { title: "Mock Track One", artist: "Mock Artist", album: "Mock Album", durationMs: 200_000, trackId: "1" },
    positionMs: 42_000,
    volume: 0.8,
    repeat: "none",
    capabilities: { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true },
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready", idleTimeoutMs: 1_800_000 },
  });
  store.activeView = "home";
  store.viewTitle = "Home";
  store.notify();

  render(<App store={store} autoStart={false} />);

  const components = agent
    .snapshot()
    .filter(
      (entry) =>
        !entry.offPage && entry.component !== "more" && entry.component !== "closed",
    );
  expect(components.length).toBeGreaterThan(0);
  for (const entry of components) {
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  }
  const labels = components.map((entry) => entry.label);
  expect(labels).toEqual(expect.arrayContaining(["More options", "Primary navigation"]));
  const sections = components.find(
    (entry) => entry.component === "tabs" && entry.label === "Primary navigation",
  );
  const items = (sections?.items || []).map((item) => item.label);
  expect(items).toEqual(["Home", "Search", "Library"]);

  const result = await agent.act({
    steps: [{ ref: "Primary navigation", action: "setValue", args: ["Search"] }],
  });
  expect(result.ok, result.error?.message).toBe(true);
  expect(store.activeView).toBe("search");
  fireEvent.click(document.querySelector("#menu")!);
  await waitFor(() => expect(document.querySelector("#menu-signout")).not.toBeNull());
  expect(document.querySelector("#menu-panel")?.textContent).toContain("Sign out");
  expect(document.querySelector("#view-search")?.hasAttribute("hidden")).toBe(false);
});
