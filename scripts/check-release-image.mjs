#!/usr/bin/env node
// Guard a locally built release image before any tag is pushed to GHCR.
//
// Checks:
//   - the local image exists;
//   - its required OCI version label matches the exact release version;
//   - the runtime image does not contain baked third-party Spotify/Spicetify
//     payloads.
import { execFileSync, spawnSync } from "node:child_process";

function usage() {
  console.error(
    "Usage: node scripts/check-release-image.mjs --role control|runtime --image REF --version VERSION",
  );
}

let role;
let image;
let version;
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--role") role = process.argv[++i];
  else if (arg === "--image") image = process.argv[++i];
  else if (arg === "--version") version = process.argv[++i];
  else if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
}

function fail(message) {
  console.error(`release image guard: ${message}`);
  process.exit(1);
}

if (role !== "control" && role !== "runtime") {
  console.error("--role must be control or runtime");
  process.exit(2);
}
if (!image) {
  console.error("--image is required");
  process.exit(2);
}
if (!version) {
  console.error("--version is required");
  process.exit(2);
}

let inspectRaw;
try {
  inspectRaw = execFileSync(
    "docker",
    ["image", "inspect", "--format", "{{json .}}", image],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
} catch (error) {
  fail(`docker image inspect failed for ${image}: ${error.stderr?.toString().trim() || error.message}`);
}
let info;
try {
  info = JSON.parse(inspectRaw);
} catch (error) {
  fail(`could not parse docker image inspect output: ${error.message}`);
}
if (!info.Id) fail(`image ${image} has no Docker image ID`);

const labels = info.Config?.Labels || {};
const versionLabel = labels["org.opencontainers.image.version"];
if (versionLabel !== version) {
  fail(
    `image ${image} version label ${JSON.stringify(versionLabel)} does not match expected ${JSON.stringify(version)}`,
  );
}

if (role === "runtime") {
  const check = `
set -eu
for p in \\
  /usr/share/spotify/spotify \\
  /opt/spicetify/spicetify \\
  /usr/local/bin/spicetify \\
  /home/spike/.config/spicetify/CustomApps/marketplace/manifest.json
do
  if [ -e "$p" ]; then
    echo "forbidden third-party payload present: $p" >&2
    exit 1
  fi
done
if command -v dpkg-query >/dev/null 2>&1; then
  if dpkg-query -W -f='\${Status}' spotify-client 2>/dev/null | grep -q 'install ok installed'; then
    echo "forbidden third-party package present: spotify-client" >&2
    exit 1
  fi
fi
`;
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network=none",
      "--user=0:0",
      "--entrypoint",
      "/bin/sh",
      image,
      "-c",
      check,
    ],
    { encoding: "utf8" },
  );
  if (result.error) fail(`could not inspect runtime image: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      `runtime image ${image} failed third-party payload guard:\n${(result.stderr || result.stdout || "").trim()}`,
    );
  }
}

console.log(`release image guard passed: ${role} ${image} (${info.Id.slice(0, 19)})`);
