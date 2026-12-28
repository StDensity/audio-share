#!/usr/bin/env node
// Release metadata for Remote Audio tags.
//
// Interface:
//   stable release tag: vX.Y.Z (three decimal components, no leading zeros)
//     versionName = X.Y.Z
//     versionCode = X * 1_000_000 + Y * 1_000 + Z
//       - monotonic for semantic versions with Y,Z <= 999
//       - must be greater than the legacy Android versionCode 19
//       - must fit Android's maximum 2_100_000_000
//   dev tag: dev (images only; requires explicit --dev-opt-in true)
//     image tag "dev", never promotes latest and never creates a release.
//
// CLI prints JSON by default. --field prints one value; --github-output FILE
// appends key=value lines for GitHub Actions.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const LEGACY_VERSION_CODE = 19;
const MAX_VERSION_CODE = 2_100_000_000;
const STABLE_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function versionNameFromStableTag(tag) {
  const match = STABLE_RE.exec(tag);
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function versionCodeForStableTag(tag) {
  const match = STABLE_RE.exec(tag);
  if (!match) {
    throw new Error(`invalid stable release tag: ${tag}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (minor > 999 || patch > 999) {
    throw new Error(
      `release tag ${tag} cannot be encoded: minor and patch must be <= 999`,
    );
  }
  const code = major * 1_000_000 + minor * 1_000 + patch;
  if (!Number.isSafeInteger(code) || code > MAX_VERSION_CODE) {
    throw new Error(
      `release tag ${tag} versionCode ${code} exceeds Android maximum ${MAX_VERSION_CODE}`,
    );
  }
  if (code <= LEGACY_VERSION_CODE) {
    throw new Error(
      `release tag ${tag} versionCode ${code} must be greater than existing versionCode ${LEGACY_VERSION_CODE}`,
    );
  }
  return code;
}

export function describeReleaseTag(tag, { devOptIn = false } = {}) {
  if (typeof tag !== "string" || tag === "") {
    throw new Error("release tag is required (stable vX.Y.Z or dev)");
  }
  if (tag !== tag.trim() || /[\r\n]/.test(tag)) {
    throw new Error("release tag must not contain whitespace or newlines");
  }
  if (tag === "dev") {
    if (devOptIn !== true) {
      throw new Error(
        "dev tag publishing is disabled: explicit opt-in is required (workflow_dispatch publish_dev=true or repository variable AUDIO_SHARE_PUBLISH_DEV_TAG=true)",
      );
    }
    return {
      tag: "dev",
      channel: "dev",
      version: "dev",
      versionName: "dev",
      versionCode: 0,
      imageTag: "dev",
      publishLatest: false,
      stable: false,
    };
  }
  const name = versionNameFromStableTag(tag);
  if (!name) {
    throw new Error(
      `invalid release tag ${JSON.stringify(tag)}: expected stable vX.Y.Z (for example v1.2.3) or dev with explicit opt-in`,
    );
  }
  return {
    tag,
    channel: "stable",
    version: tag,
    versionName: name,
    versionCode: versionCodeForStableTag(tag),
    imageTag: tag,
    publishLatest: true,
    stable: true,
  };
}

function usage() {
  console.error(
    "Usage: node scripts/release-meta.mjs --tag TAG [--dev-opt-in true|false] [--field NAME] [--github-output FILE] [--json]",
  );
}

function main(argv) {
  let tag;
  let devOptIn = false;
  let field = null;
  let githubOutput = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") tag = argv[++i];
    else if (arg === "--dev-opt-in") {
      const value = argv[++i];
      if (value !== "true" && value !== "false") {
        console.error("--dev-opt-in must be true or false");
        process.exit(2);
      }
      devOptIn = value === "true";
    } else if (arg === "--field") field = argv[++i];
    else if (arg === "--github-output") githubOutput = argv[++i];
    else if (arg === "--json") json = true;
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
    meta = describeReleaseTag(tag, { devOptIn });
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (githubOutput) {
    const lines = [
      `tag=${meta.tag}`,
      `channel=${meta.channel}`,
      `version=${meta.version}`,
      `versionName=${meta.versionName}`,
      `versionCode=${meta.versionCode}`,
      `imageTag=${meta.imageTag}`,
      `publishLatest=${meta.publishLatest}`,
      `stable=${meta.stable}`,
    ];
    appendFileSync(githubOutput, `${lines.join("\n")}\n`);
  }
  if (field) {
    if (!(field in meta)) {
      console.error(`Unknown field: ${field}`);
      process.exit(2);
    }
    console.log(String(meta[field]));
  } else if (json || !githubOutput) {
    console.log(JSON.stringify(meta, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
