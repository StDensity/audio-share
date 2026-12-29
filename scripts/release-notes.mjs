#!/usr/bin/env node
// Generate deterministic release notes for a stable vX.Y.Z release.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describeReleaseTag } from "./release-meta.mjs";

function usage() {
  console.error(
    "Usage: node scripts/release-notes.mjs --tag vX.Y.Z [--apk NAME] [--commit SHA] [--output FILE]",
  );
}

let tag;
let apk;
let commit;
let output = "dist/release-notes.md";
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--tag") tag = process.argv[++i];
  else if (arg === "--apk") apk = process.argv[++i];
  else if (arg === "--commit") commit = process.argv[++i];
  else if (arg === "--output") output = process.argv[++i];
  else if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
}

let meta;
try {
  meta = describeReleaseTag(tag);
  if (!meta.stable) throw new Error("release notes are only generated for stable vX.Y.Z releases");
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (!apk) apk = `Audio-Share-${tag}.apk`;
if (commit && !/^[0-9a-f]{40}$/i.test(commit)) {
  console.error("--commit must be a 40-character git commit SHA");
  process.exit(2);
}

const lines = [
  `# Remote Audio ${tag}`,
  "",
  "Signed Android release and portable Docker Compose stack for Remote Audio.",
  "",
  "## Docker",
  "",
  "Published Linux AMD64 images:",
  "",
  `- \`ghcr.io/stdensity/audio-share-control:${tag}\``,
  `- \`ghcr.io/stdensity/audio-share-runtime:${tag}\``,
  "",
  "Download `compose.yaml` from this release, place it in an empty directory, and run:",
  "",
  "```sh",
  "docker compose up -d --pull always",
  "```",
  "",
  "The release Compose file defaults both images to `latest`. To pin this release,",
  "add this line to `.env` next to the downloaded `compose.yaml`:",
  "",
  "```dotenv",
  `AUDIO_SHARE_VERSION=${tag}`,
  "```",
  "",
  "## Android",
  "",
  `Download \`${apk}\` (signed release build, versionName \`${meta.versionName}\`, versionCode \`${meta.versionCode}\`).`,
  "",
  "## Checksums",
  "",
  "`SHA256SUMS` contains SHA-256 checksums for the APK and `compose.yaml`. Verify with:",
  "",
  "```sh",
  "sha256sum -c SHA256SUMS",
  "```",
  "",
  "## Notes",
  "",
  "- Release images do not contain third-party Spotify or Spicetify payloads.",
  "- Keep tokens, signing keys, backups and Spotify profile data private.",
];
if (commit) {
  lines.push("", "## Source", "", `Commit: \`${commit}\``);
}
lines.push("");

mkdirSync(dirname(resolve(output)), { recursive: true });
writeFileSync(resolve(output), `${lines.join("\n")}`);
console.log(`Wrote ${output}`);
