import { describe, expect, test } from "vitest";
import {
  INTENT_VERSION_KEY,
  LEASE_SESSION_KEY,
  LISTENER_ID_KEY,
  PENDING_PAUSE_KEY,
  loadListenerId,
  persistIntentVersion,
  persistLease,
  persistPendingPause,
  readIntentVersion,
  readLocalVolume,
  readPendingPause,
  readTransportPreference,
  readWebRtcPreferred,
  restoreLease,
  storageGet,
  storageRemove,
  TRANSPORT_PREFERENCE_KEY,
  WEBRTC_PREFERENCE_KEY,
  writeLocalVolume,
  writeTransportPreference,
  writeWebRtcPreferred,
} from "./storage";

describe("storage parity", () => {
  test("listener id is stable per profile and distinct per tab", () => {
    const first = loadListenerId();
    expect(first.listenerId).toMatch(/^[A-Za-z0-9_-]{16,40}$/);
    expect(loadListenerId().listenerId).toBe(first.listenerId);
    expect(storageGet("localStorage", LISTENER_ID_KEY)).toBeTruthy();
    expect(storageGet("sessionStorage", "ra_listener_tab")).toMatch(/^[A-Za-z0-9]{4,12}$/);

    sessionStorage.clear();
    const otherTab = loadListenerId();
    expect(otherTab.devicePrefix).toBe(first.devicePrefix);
    expect(otherTab.listenerId).not.toBe(first.listenerId);
  });

  test("lease persistence round trips and clears", () => {
    expect(restoreLease()).toEqual({ lease: null, state: "none" });
    persistLease({
      leaseId: "lease-1",
      generation: 3,
      streamPath: "/stream?lease=lease-1&generation=3",
      state: "active",
      recovery: { windowMs: 30000 },
    });
    const restored = restoreLease();
    expect(restored.lease).toMatchObject({ leaseId: "lease-1", generation: 3, state: "active" });
    expect(restored.state).toBe("active");
    persistLease(null);
    expect(sessionStorage.getItem(LEASE_SESSION_KEY)).toBeNull();
    expect(restoreLease().lease).toBeNull();
  });

  test("malformed lease storage is discarded safely", () => {
    sessionStorage.setItem(LEASE_SESSION_KEY, "{broken");
    expect(restoreLease()).toEqual({ lease: null, state: "none" });
    expect(sessionStorage.getItem(LEASE_SESSION_KEY)).toBeNull();
  });

  test("intent version and pending pause use the documented keys", () => {
    expect(readIntentVersion()).toBe(0);
    persistIntentVersion(7);
    expect(storageGet("localStorage", INTENT_VERSION_KEY)).toBe("7");
    expect(readIntentVersion()).toBe(7);

    expect(readPendingPause()).toBeNull();
    persistPendingPause({ version: 4, at: 1234 });
    expect(storageGet("localStorage", PENDING_PAUSE_KEY)).toContain('"version":4');
    expect(readPendingPause()).toEqual({ version: 4, at: 1234 });
    persistPendingPause(null);
    expect(readPendingPause()).toBeNull();
  });

  test("local volume defaults to 100 and round trips", () => {
    expect(readLocalVolume()).toBe("100");
    writeLocalVolume("35");
    expect(readLocalVolume()).toBe("35");
  });

  test("transport preference defaults to Auto and persists three distinct choices", () => {
    expect(readTransportPreference()).toBe("auto");
    expect(readWebRtcPreferred()).toBe(false);

    writeTransportPreference("http");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBeNull();
    expect(readTransportPreference()).toBe("http");
    expect(readWebRtcPreferred()).toBe(false);

    writeTransportPreference("webrtc");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("webrtc");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBe("1");
    expect(readTransportPreference()).toBe("webrtc");
    expect(readWebRtcPreferred()).toBe(true);

    writeTransportPreference("auto");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("auto");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBeNull();
    expect(readTransportPreference()).toBe("auto");
  });

  test("legacy WebRTC boolean true migrates to explicit WebRTC; absent maps to Auto", () => {
    localStorage.setItem(WEBRTC_PREFERENCE_KEY, "1");
    expect(readTransportPreference()).toBe("webrtc");
    expect(readWebRtcPreferred()).toBe(true);
    localStorage.setItem(WEBRTC_PREFERENCE_KEY, "true");
    expect(readTransportPreference()).toBe("webrtc");
    storageRemove("localStorage", WEBRTC_PREFERENCE_KEY);
    expect(readTransportPreference()).toBe("auto");

    // A new explicit HTTP-only choice wins over the legacy boolean and clears
    // the old key, since legacy readers only understand "1" as enabled.
    localStorage.setItem(WEBRTC_PREFERENCE_KEY, "1");
    writeTransportPreference("http");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBeNull();
    expect(readTransportPreference()).toBe("http");
    // Values written to the old key by the earlier intermediate build remain readable.
    storageRemove("localStorage", TRANSPORT_PREFERENCE_KEY);
    expect(readTransportPreference()).toBe("auto");
    localStorage.setItem(WEBRTC_PREFERENCE_KEY, "http");
    expect(readTransportPreference()).toBe("http");
  });

  test("legacy boolean helpers map true to explicit WebRTC and false to HTTP only", () => {
    writeWebRtcPreferred(true);
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("webrtc");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBe("1");
    expect(readWebRtcPreferred()).toBe(true);
    writeWebRtcPreferred(false);
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(storageGet("localStorage", WEBRTC_PREFERENCE_KEY)).toBeNull();
    expect(readTransportPreference()).toBe("http");
  });
});
