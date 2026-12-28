#!/usr/bin/env node
// Render a portable single-file Compose stack from the tracked compose.yaml.
//
// The tracked compose.yaml builds local checkout images with the `prod` tag.
// The release asset must instead pull published GHCR images on Linux AMD64:
//   - how the release is started: docker compose up -d --pull always
//   - image default: latest
//   - optional pin in .env: AUDIO_SHARE_VERSION=vX.Y.Z
//
// This transform is deliberately line-based so every unrelated part of the
// template (services, install volumes, readiness/healthchecks, comments and
// future additions) is preserved verbatim. Only service build blocks,
// pull_policy entries and the two internal image references are rewritten.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const IMAGE_TAG = "${AUDIO_SHARE_VERSION:-latest}";
const CONTROL_IMAGE = `ghcr.io/stdensity/audio-share-control:${IMAGE_TAG}`;
const RUNTIME_IMAGE = `ghcr.io/stdensity/audio-share-runtime:${IMAGE_TAG}`;

function usage() {
  console.error(
    "Usage: node scripts/render-portable-compose.mjs [--input FILE] [--output FILE] [--ref vX.Y.Z]",
  );
}

const args = process.argv.slice(2);
let ref = null;
let input = "compose.yaml";
let output = "dist/compose.yaml";

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--ref") {
    const next = args[++i];
    ref = next === undefined ? "" : next;
  } else if (arg === "--input") input = args[++i] || "";
  else if (arg === "--output") output = args[++i] || "";
  else if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

if (ref !== null && !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ref)) {
  fail("--ref must be a GitHub release tag in vX.Y.Z form (for example v1.2.3)", 2);
}
if (!input) fail("--input requires a file path", 2);
if (!output) fail("--output requires a file path", 2);

const source = readFileSync(resolve(input), "utf8");
const newline = source.includes("\r\n") ? "\r\n" : "\n";
const lines = source.replace(/\r\n/g, "\n").split("\n");

function indentOf(line) {
  const match = /^( *)/.exec(line);
  return match ? match[1].length : 0;
}

function isIgnorable(line) {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

function unquoteScalar(value) {
  let result = value.trim();
  // Strip an unquoted inline comment (quoted scalars are simple here).
  if (!result.startsWith("\"") && !result.startsWith("'")) {
    result = result.replace(/\s+#.*$/, "").trim();
  }
  if (
    result.length >= 2 &&
    ((result.startsWith("\"") && result.endsWith("\"")) ||
      (result.startsWith("'") && result.endsWith("'")))
  ) {
    result = result.slice(1, -1);
  }
  return result;
}

const servicesLine = lines.findIndex((line) => /^services:\s*(?:#.*)?$/.test(line));
if (servicesLine === -1) fail("compose input has no top-level services mapping");

let servicesEnd = lines.length;
for (let i = servicesLine + 1; i < lines.length; i += 1) {
  const line = lines[i];
  if (isIgnorable(line)) continue;
  if (indentOf(line) === 0) {
    servicesEnd = i;
    break;
  }
}

let serviceIndent = null;
for (let i = servicesLine + 1; i < servicesEnd; i += 1) {
  if (!isIgnorable(lines[i])) {
    serviceIndent = indentOf(lines[i]);
    break;
  }
}
if (serviceIndent === null || serviceIndent === 0) {
  fail("compose input services mapping is empty");
}

// Split the services region into a prefix, per-service chunks, and suffix.
const chunks = [];
let prefixEnd = servicesLine + 1;
let current = null;
for (let i = servicesLine + 1; i < servicesEnd; i += 1) {
  const line = lines[i];
  const indent = indentOf(line);
  const isServiceHeader =
    !isIgnorable(line) &&
    indent === serviceIndent &&
    /^[A-Za-z0-9_.-]+:\s*(?:#.*)?$/.test(line.trim());
  if (isServiceHeader) {
    current = { header: line, lines: [] };
    chunks.push(current);
  } else if (current) {
    current.lines.push(line);
  } else {
    prefixEnd = i + 1;
  }
}
if (chunks.length === 0) fail("compose input has no services");

const outsidePrefix = lines.slice(0, prefixEnd);
const outsideSuffix = lines.slice(servicesEnd);

function classifyImage(image, serviceName, buildText) {
  const name = image.split("@")[0].split(":")[0].toLowerCase();
  const last = name.split("/").pop();
  if (
    last === "audio-share-control" ||
    last === "remote-audio-control" ||
    serviceName.toLowerCase().includes("control")
  ) {
    return "control";
  }
  if (
    last === "audio-share-runtime" ||
    last === "spotify-spicetify" ||
    serviceName.toLowerCase().includes("spotify") ||
    serviceName.toLowerCase().includes("runtime") ||
    (buildText && buildText.includes("deploy/spicetify/Dockerfile"))
  ) {
    return "runtime";
  }
  if (buildText && buildText.includes("target: control")) return "control";
  return null;
}

let buildCount = 0;
let pullPolicyCount = 0;
let controlCount = 0;
let runtimeCount = 0;
const transformed = [];

for (const chunk of chunks) {
  const serviceName = chunk.header.trim().replace(/:.*$/, "");
  // Determine the direct property indentation for this service.
  let propertyIndent = null;
  for (const line of chunk.lines) {
    if (!isIgnorable(line)) {
      propertyIndent = indentOf(line);
      break;
    }
  }
  if (propertyIndent === null || propertyIndent <= serviceIndent) {
    fail(`service ${serviceName} has no properties`);
  }

  // Remove the build block (block mapping or scalar) and pull_policy entries.
  const kept = [];
  let buildText = "";
  let hasBuild = false;
  let imageLineIndex = -1;
  for (let i = 0; i < chunk.lines.length; i += 1) {
    const line = chunk.lines[i];
    if (isIgnorable(line)) {
      kept.push(line);
      continue;
    }
    const indent = indentOf(line);
    if (indent === propertyIndent && /^build:\s*(?:#.*)?$/.test(line.trim())) {
      hasBuild = true;
      buildCount += 1;
      buildText += "build: .\n";
      // Remove nested block lines (anything more indented, including blanks).
      let j = i + 1;
      for (; j < chunk.lines.length; j += 1) {
        const next = chunk.lines[j];
        if (isIgnorable(next)) {
          // Blank/comment lines inside the block are removed; stop only at a
          // real property at or above the build indentation.
          if (next.trim() === "") continue;
          if (indentOf(next) > propertyIndent) continue;
          break;
        }
        if (indentOf(next) <= propertyIndent) break;
        buildText += `${next}\n`;
      }
      i = j - 1;
      continue;
    }
    if (indent === propertyIndent && /^build:\s+\S/.test(line.trim())) {
      hasBuild = true;
      buildCount += 1;
      buildText += `${line}\n`;
      continue;
    }
    if (indent === propertyIndent && /^pull_policy:\s*/.test(line.trim())) {
      pullPolicyCount += 1;
      continue;
    }
    if (line.trim().startsWith("image:") && indent === propertyIndent) {
      imageLineIndex = kept.length;
      kept.push(line);
      continue;
    }
    kept.push(line);
  }

  if (imageLineIndex !== -1) {
    const imageLine = kept[imageLineIndex];
    const indent = " ".repeat(indentOf(imageLine));
    const imageValue = unquoteScalar(imageLine.trim().slice("image:".length));
    const kind = classifyImage(imageValue, serviceName, buildText);
    if (kind === "control") {
      if (hasBuild || /(^|\/)(remote-audio-control|audio-share-control)(:|@|$)/.test(imageValue)) {
        kept[imageLineIndex] = `${indent}image: ${CONTROL_IMAGE}`;
        controlCount += 1;
      }
    } else if (kind === "runtime") {
      if (
        hasBuild ||
        /(^|\/)(spotify-spicetify|audio-share-runtime)(:|@|$)/.test(imageValue)
      ) {
        kept[imageLineIndex] = `${indent}image: ${RUNTIME_IMAGE}`;
        runtimeCount += 1;
      }
    } else if (hasBuild) {
      fail(
        `Cannot map build service ${serviceName} (image ${imageValue || "<missing>"}) to a GHCR release image`,
      );
    }
  } else if (hasBuild) {
    fail(`Build service ${serviceName} has no image entry to rewrite`);
  }

  transformed.push(chunk.header, ...kept);
}

if (controlCount === 0) fail("No control service image was found to rewrite to GHCR");
if (runtimeCount === 0) fail("No runtime service image was found to rewrite to GHCR");

const header = [
  `# Generated by scripts/render-portable-compose.mjs${ref ? ` for ${ref}` : ""}.`,
  "# Portable release stack: pulls published GHCR images on Linux AMD64.",
  "# Pin both images by setting AUDIO_SHARE_VERSION=vX.Y.Z in .env (default: latest).",
  "# Start or upgrade with: docker compose up -d --pull always",
  "",
];

const resultLines = [...header, ...outsidePrefix, ...transformed, ...outsideSuffix];
const result = resultLines.join("\n");

// Fail closed if any local build material or local image name survived.
const postcheck = result.split("\n");
for (const [index, line] of postcheck.entries()) {
  if (isIgnorable(line)) continue;
  if (/^\s*build:\s*/.test(line)) {
    fail(`Rendered compose still contains a build section at line ${index + 1}`);
  }
  if (/^\s*pull_policy:\s*/.test(line)) {
    fail(`Rendered compose still contains a pull_policy at line ${index + 1}`);
  }
}
if (
  !result.includes(`image: ${CONTROL_IMAGE}`) ||
  !result.includes(`image: ${RUNTIME_IMAGE}`)
) {
  fail("Rendered compose is missing one of the GHCR release image references");
}
if (/^\s*image:\s*(spotify-spicetify|remote-audio-control|audio-share-runtime|audio-share-control)(:|@|$)/m.test(result)) {
  fail("Rendered compose still contains a local/internal image reference");
}

const finalText = result.replace(/\n/g, newline);
mkdirSync(dirname(resolve(output)), { recursive: true });
writeFileSync(resolve(output), finalText);
console.log(
  `Wrote ${output} (${buildCount} build section(s) removed, ${pullPolicyCount} pull_policy entr${pullPolicyCount === 1 ? "y" : "ies"} removed, control image and runtime image rewritten to GHCR; ${IMAGE_TAG})`,
);
