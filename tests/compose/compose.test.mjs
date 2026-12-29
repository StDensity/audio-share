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

test("both stacks expose primary SESSION_TTL without changing paired controls", () => {
  const prod = read("compose.yaml");
  assert.match(prod, /^\s*SESSION_TTL: \$\{SESSION_TTL:-720h\}$/m);
  assert.match(prod, /^\s*CONTROL_PAIRED_TTL: \$\{CONTROL_PAIRED_TTL:-720h\}$/m);
  assert.match(read(".env.example"), /^SESSION_TTL=720h$/m);

  const dev = read("compose.dev.yaml");
  assert.match(dev, /^\s*SESSION_TTL: \$\{DEV_SESSION_TTL:-720h\}$/m);
  assert.match(dev, /^\s*CONTROL_PAIRED_TTL: \$\{DEV_CONTROL_PAIRED_TTL:-720h\}$/m);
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

test("runtime image stays clean and installs upstream packages at startup", () => {
  const dockerfile = read("deploy/spicetify/Dockerfile");
  assert.doesNotMatch(dockerfile, /https?:\/\//);
  assert.doesNotMatch(dockerfile, /repository\.spotify\.com|github\.com\/spicetify/i);
  assert.doesNotMatch(dockerfile, /spotify-client_|marketplace\.zip|spicetify-[0-9].*linux-amd64/i);
  assert.doesNotMatch(dockerfile, /ARG\s+(SPOTIFY|SPICETIFY|MARKETPLACE)_[A-Z0-9_]+/);
  assert.doesNotMatch(dockerfile, /curl\s+(-|https?:)|wget\s+/);
  assert.doesNotMatch(dockerfile, /apt-get[^\n]*spotify|dpkg\s+-i/);
  assert.match(dockerfile, /COPY deploy\/spike\/install-runtime\.sh \/opt\/spike\/install-runtime\.sh/);
  assert.match(dockerfile, /COPY deploy\/spike\/set-install-status\.sh \/opt\/spike\/set-install-status\.sh/);
  assert.match(dockerfile, /COPY deploy\/spike\/runtime-packages\.env \/opt\/spike\/runtime-packages\.env/);
  assert.match(dockerfile, /COPY deploy\/spicetify\/remote-bridge\.js \/opt\/spike\/remote-bridge\.template\.js/);
  assert.match(dockerfile, /USER spike/);
  assert.match(dockerfile, /HEALTHCHECK/);
  assert.doesNotMatch(dockerfile, /\/usr\/share\/spotify|\/opt\/spicetify/);
});

test("runtime installer pins, verifies, caches and rolls back releases", () => {
  const pins = read("deploy/spike/runtime-packages.env");
  for (const [name, version] of [
    ["SPOTIFY", "1.3.4.258.gc60b10b0946a"],
    ["SPICETIFY", "2.46.7"],
    ["MARKETPLACE", "1.0.12"],
  ]) {
    assert.match(pins, new RegExp(`^${name}_VERSION=${version.replaceAll(".", "\\.")}$`, "m"));
    assert.match(pins, new RegExp(`^${name}_URL=https://\\S+$`, "m"));
    assert.match(pins, new RegExp(`^${name}_SHA256=[0-9a-f]{64}$`, "m"));
  }
  const installer = read("deploy/spike/install-runtime.sh");
  assert.match(installer, /sha256sum/);
  assert.match(installer, /dpkg-deb -x/);
  assert.match(installer, /unzip -q/);
  assert.match(installer, /backup apply --no-restart/);
  assert.match(installer, /release_valid\(\)/);
  assert.match(installer, /flock -n/);
  assert.match(installer, /mv -Tf "\$CURRENT_TMP" "\$CURRENT"/);
  assert.match(installer, /staging/);
  assert.match(installer, /\.complete/);
  assert.match(installer, /set_status failed/);
  assert.doesNotMatch(installer, /\b(sudo|apt-get|apt)\b|chown root/);
  assert.doesNotMatch(installer, /echo[^\n]*(BRIDGE_TOKEN|\$token)/i);
});

test("installation progress uses only the documented shared-volume enum", () => {
  const helper = read("deploy/spike/set-install-status.sh");
  const enumMatch = /case "\$status" in\s+([a-z|]+)\)/.exec(helper);
  assert.ok(enumMatch, "status enum case statement is missing");
  const statuses = enumMatch[1].split("|").sort();
  assert.deepEqual(statuses, [
    "configuring",
    "failed",
    "marketplace",
    "preparing",
    "ready",
    "spicetify",
    "spotify",
  ]);
  assert.match(helper, /chmod 0640/);
  assert.match(helper, /mv -f "\$tmp" "\$SHARED\/install-status"/);
  assert.match(read("deploy/spike/start.sh"), /set-install-status\.sh preparing/);
  const installer = read("deploy/spike/install-runtime.sh");
  for (const status of statuses) {
    assert.match(installer, new RegExp(`set_status ${status}\\b`), status);
  }
  assert.match(read("deploy/spike/session.sh"), /^plan_line runtime-install oneshot /m);
  assert.match(read("deploy/spike/supervise.sh"), /required\|optional\|oneshot/);
});

test("dedicated runtime volume is mounted only by the Spotify runtime", () => {
  for (const file of ["compose.yaml", "compose.dev.yaml"]) {
    const compose = read(file);
    const mounts = compose.match(/spotify-runtime:\/var\/lib\/spotify-runtime/g) ?? [];
    assert.equal(mounts.length, 1, `${file} runtime mount count`);
    assert.match(compose, /^  spotify-runtime:$/m);
    const control = compose.slice(compose.indexOf("  control:"), compose.indexOf("\nvolumes:"));
    assert.doesNotMatch(control, /spotify-runtime|\/var\/lib\/spotify-runtime/);
    assert.doesNotMatch(compose, /docker\.sock/);
  }
  assert.match(read("compose.yaml"), /^  spotify-runtime:\n    name: spotify-runtime$/m);
  const session = read("deploy/spike/session.sh");
  assert.match(session, /SPOTIFY_BIN="\$\{SPOTIFY_BIN:-\$RUNTIME_DIR\/current\/spotify-root\/usr\/share\/spotify\/spotify\}"/);
  assert.match(session, /SPI_EXT="\$RUNTIME_DIR\/current\/spotify-root\/usr\/share\/spotify\/Apps\/xpui\/extensions\/remote-bridge\.js"/);
});
