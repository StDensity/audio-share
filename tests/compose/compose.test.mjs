import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

test("tracked Compose files are limited to production and development stacks", () => {
  assert.ok(existsSync(join(root, "compose.yaml")));
  assert.ok(existsSync(join(root, "compose.dev.yaml")));
  for (const obsolete of [
    "compose.spike.yaml",
    "compose.prod.yaml",
    "compose.control.yaml",
    "compose.webrtc.yaml",
  ]) {
    assert.equal(existsSync(join(root, obsolete)), false, obsolete);
  }
});

test("both stacks connect to the supervised Spotify bridge", () => {
  for (const file of ["compose.yaml", "compose.dev.yaml"]) {
    const stack = read(file);
    assert.ok(stack.includes("BRIDGE_SOCKET: /run/audiocontrol/bridge.sock"));
    assert.ok(stack.includes("BRIDGE_TOKEN_FILE: /run/audiocontrol/bridge.token"));
  }
  assert.match(read("deploy/spike/session.sh"), /^plan_line spotify-bridge optional /m);
  assert.match(read("deploy/spike/supervise.sh"), /^spotify-bridge[|]optional[|]/m);
});

test("compose.yaml builds local prod images with loopback-only control", () => {
  const compose = read("compose.yaml");
  assert.match(compose, /^name: audio-share$/m);
  assert.match(compose, /^\s*image: (spotify-spicetify|audio-share-runtime):prod$/m);
  assert.match(compose, /^\s*image: (remote-audio-control|audio-share-control):prod$/m);
  assert.match(compose, /^\s*VERSION: prod$/m);
  assert.match(compose, /dockerfile: deploy\/spicetify\/Dockerfile/);
  assert.match(compose, /target: control/);
  assert.match(compose, /audiocontrol-state:/);
  assert.match(compose, /name: \$\{CONTROL_STATE_VOLUME:-audiocontrol-state\}/);
  assert.match(compose, /127\.0\.0\.1:\$\{CONTROL_PORT:-18090\}:8090/);
  assert.match(compose, /spotify-spike-config:\/home\/spike\/\.config\/spotify/);
  assert.match(compose, /stop_grace_period: 45s/);
  assert.doesNotMatch(compose, /network_mode:\s*["']?host/);
  assert.match(compose, /WEBRTC_ENABLED: \$\{WEBRTC_ENABLED:-auto\}/);
  assert.match(compose, /WEBRTC_HOST_IP: \$\{WEBRTC_HOST_IP:-\}/);
  assert.match(compose, /host_ip: "\$\{WEBRTC_HOST_IP:-127\.0\.0\.1\}"/);
  assert.match(compose, /published: "\$\{WEBRTC_HOST_IP:\+50123\}"/);
  assert.match(compose, /target: 50123/);
  assert.match(compose, /protocol: udp/);
  assert.doesNotMatch(compose, /published:\s*["']?50123\b/);
  assert.doesNotMatch(compose, /0\.0\.0\.0:.*50123/);
  assert.match(compose, /CONTROL_COOKIE_SECURE: \$\{CONTROL_COOKIE_SECURE:-\}/);
  assert.match(compose, /CONTROL_TOKEN_FILE: \/var\/lib\/audiocontrol\/control-token/);
  assert.doesNotMatch(compose, /docker\.sock/);
  assert.doesNotMatch(compose, /^\s*external:\s*true/m);
});

test("compose WebRTC Auto publishes UDP only on the scoped host IP", () => {
  const compose = read("compose.yaml");
  // Fixed host UDP 50123 is only selected when WEBRTC_HOST_IP is set; the
  // host IP defaults to loopback so an unset value yields a random loopback
  // port instead of a fixed or wildcard mapping.
  assert.match(
    compose,
    /host_ip:\s*"\$\{WEBRTC_HOST_IP:-127\.0\.0\.1\}"\s*\n\s*published:\s*"\$\{WEBRTC_HOST_IP:\+50123\}"\s*\n\s*protocol:\s*udp/,
  );
  assert.doesNotMatch(compose, /\$\{WEBRTC_HOST_IP:-0\.0\.0\.0\}/);
  assert.doesNotMatch(compose, /network_mode:\s*["']?host/);
});

test("compose.dev.yaml stays isolated and loopback-only", () => {
  const compose = read("compose.dev.yaml");
  assert.match(compose, /^name: audio-share-dev$/m);
  assert.doesNotMatch(compose, /^\s*external:\s*true/m);
  assert.match(compose, /^\s*image: (spotify-spicetify|audio-share-runtime):dev$/m);
  assert.match(compose, /^\s*image: (remote-audio-control|audio-share-control):dev$/m);
  assert.match(compose, /^\s*VERSION: dev$/m);
  assert.match(compose, /target: control/);
  assert.match(compose, /dockerfile: deploy\/spicetify\/Dockerfile/);
  assert.match(compose, /127\.0\.0\.1:\$\{DEV_CONTROL_PORT:-18091\}:8090/);
  assert.match(compose, /CONTROL_COOKIE_SECURE: "false"/);
  assert.doesNotMatch(compose, /network_mode:\s*["']?host/);
});

test("systemd units run the Compose stack directly", () => {
  for (const unit of [
    "deploy/systemd/remote-audio.service",
    "deploy/systemd/remote-audio.user.service",
  ]) {
    const text = read(unit);
    assert.match(text, /ExecStart=\/usr\/bin\/docker compose -f compose\.yaml up -d --no-build/);
    assert.match(text, /ExecStop=\/usr\/bin\/docker compose -f compose\.yaml down/);
  }
});
