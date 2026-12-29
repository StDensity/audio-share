import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  describeReleaseTag,
  versionCodeForStableTag,
  versionNameFromStableTag,
} from "../../scripts/release-meta.mjs";

const root = resolve(import.meta.dirname, "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

test("release metadata derives stable versionName, monotonic versionCode and tags", () => {
  const meta = describeReleaseTag("v0.5.11");
  assert.equal(meta.channel, "stable");
  assert.equal(meta.version, "v0.5.11");
  assert.equal(meta.versionName, "0.5.11");
  assert.equal(meta.versionCode, 5011);
  assert.equal(meta.imageTag, "v0.5.11");
  assert.equal(meta.publishLatest, true);
  assert.equal(meta.stable, true);

  assert.equal(versionNameFromStableTag("v1.2.3"), "1.2.3");
  assert.equal(versionCodeForStableTag("v0.5.10"), 5010);
  assert.ok(versionCodeForStableTag("v0.5.11") > versionCodeForStableTag("v0.5.10"));
  assert.ok(versionCodeForStableTag("v0.6.0") > versionCodeForStableTag("v0.5.99"));
  assert.ok(versionCodeForStableTag("v1.0.0") > versionCodeForStableTag("v0.999.999"));
  // Must be install-upgradable over the existing versionCode 19 APK.
  assert.ok(versionCodeForStableTag("v0.5.11") > 19);
});

test("release metadata fails closed for malformed or legacy-lower versions", () => {
  for (const bad of ["1.2.3", "v1.2", "v1.2.3-rc.1", "v01.2.3", "latest", "v0.0.0", "v0.0.19", ""]) {
    assert.throws(() => describeReleaseTag(bad), undefined, `expected ${JSON.stringify(bad)} to fail`);
  }
  assert.throws(() => versionCodeForStableTag("v0.1.1000"));
  assert.throws(() => versionCodeForStableTag("v9999.0.0"));
});

test("dev tag requires explicit opt-in and never publishes latest", () => {
  assert.throws(() => describeReleaseTag("dev"), /explicit opt-in/);
  const meta = describeReleaseTag("dev", { devOptIn: true });
  assert.equal(meta.channel, "dev");
  assert.equal(meta.imageTag, "dev");
  assert.equal(meta.publishLatest, false);
  assert.equal(meta.stable, false);
});

test("release metadata CLI emits GitHub Actions outputs without secret values", () => {
  const dir = mkdtempSync(join(tmpdir(), "audio-share-meta-"));
  try {
    const output = join(dir, "github-output");
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts", "release-meta.mjs"), "--tag", "v0.5.11", "--github-output", output],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(output, "utf8");
    assert.match(lines, /^tag=v0\.5\.11$/m);
    assert.match(lines, /^channel=stable$/m);
    assert.match(lines, /^versionName=0\.5\.11$/m);
    assert.match(lines, /^versionCode=5011$/m);
    assert.match(lines, /^publishLatest=true$/m);

    const field = spawnSync(
      process.execPath,
      [join(root, "scripts", "release-meta.mjs"), "--tag", "v0.5.11", "--field", "versionCode"],
      { encoding: "utf8" },
    );
    assert.equal(field.status, 0, field.stderr);
    assert.equal(field.stdout.trim(), "5011");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release notes describe images, compose usage, pinning, APK and checksums", () => {
  const dir = mkdtempSync(join(tmpdir(), "audio-share-notes-"));
  try {
    const output = join(dir, "notes.md");
    const result = spawnSync(
      process.execPath,
      [
        join(root, "scripts", "release-notes.mjs"),
        "--tag",
        "v0.5.11",
        "--commit",
        "0123456789abcdef0123456789abcdef01234567",
        "--output",
        output,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const notes = readFileSync(output, "utf8");
    assert.match(notes, /Audio-Share-v0\.5\.11\.apk/);
    assert.match(notes, /ghcr\.io\/stdensity\/audio-share-control:v0\.5\.11/);
    assert.match(notes, /ghcr\.io\/stdensity\/audio-share-runtime:v0\.5\.11/);
    assert.match(notes, /docker compose up -d --pull always/);
    assert.match(notes, /AUDIO_SHARE_VERSION=v0\.5\.11/);
    assert.match(notes, /SHA256SUMS/);
    assert.match(notes, /versionName `0\.5\.11`, versionCode `5011`/);
    assert.match(notes, /third-party Spotify or Spicetify payloads/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release workflow is tag-only, gated by CI, and never publishes main automatically", () => {
  const workflow = read(".github/workflows/release.yml");
  const ci = read(".github/workflows/ci.yml");

  // Tags only; no branch/main push trigger in the publishing workflow.
  assert.match(workflow, /^\s*push:\s*\n\s*tags:\s*\[/m);
  assert.doesNotMatch(workflow, /^\s*branches:/m);
  assert.doesNotMatch(workflow, /^\s*push:\s*\n\s*branches:/m);
  // Explicit manual dispatch with dev opt-in input.
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /publish_dev:/);
  // CI gates are reused rather than skipped.
  assert.match(ci, /workflow_call:/);
  assert.match(workflow, /uses:\s*\.\/\.github\/workflows\/ci\.yml/);
  assert.match(workflow, /needs:\s*\[[^\]]*ci[^\]]*\]/);

  // Stable release validation and tag existence.
  assert.match(workflow, /scripts\/release-meta\.mjs/);
  assert.match(workflow, /AUDIO_SHARE_PUBLISH_DEV_TAG/);
  assert.match(workflow, /explicit opt-in/i);

  // Linux AMD64 builds from both Dockerfiles with exact version, fresh local
  // staging tags, and the version/payload guard before any GHCR push.
  assert.match(workflow, /--platform\s+linux\/amd64/);
  assert.match(workflow, /-f\s+Dockerfile/);
  assert.match(workflow, /--target\s+control/);
  assert.match(workflow, /-f\s+deploy\/spicetify\/Dockerfile/);
  assert.match(workflow, /--build-arg\s+"?VERSION=\$VERSION"?/);
  assert.match(workflow, /scripts\/check-release-image\.mjs/);
  assert.match(workflow, /--role\s+control/);
  assert.match(workflow, /--role\s+runtime/);
  assert.match(workflow, /docker image rm/);
  assert.doesNotMatch(workflow, /built-after/);
  assert.match(read("Dockerfile"), /org\.opencontainers\.image\.version="\$\{VERSION\}"/);
  assert.match(read("deploy/spicetify/Dockerfile"), /org\.opencontainers\.image\.version="\$\{VERSION\}"/);

  // GHCR package names exactly as specified.
  assert.match(workflow, /ghcr\.io\/stdensity\/audio-share-control/);
  assert.match(workflow, /ghcr\.io\/stdensity\/audio-share-runtime/);
  assert.match(workflow, /docker login ghcr\.io/);
  assert.match(workflow, /--password-stdin/);
  assert.doesNotMatch(workflow, /--password(?!-stdin)/);

  // Signing secrets fail closed, never logged, and signing uses apksigner check.
  for (const name of [
    "AUDIO_SHARE_RELEASE_KEYSTORE_BASE64",
    "AUDIO_SHARE_RELEASE_STORE_PASSWORD",
    "AUDIO_SHARE_RELEASE_KEY_ALIAS",
    "AUDIO_SHARE_RELEASE_KEY_PASSWORD",
  ]) {
    assert.match(workflow, new RegExp(name));
  }
  assert.match(workflow, /Missing required release secret/);
  assert.match(workflow, /apksigner/);
  assert.match(workflow, /Audio-Share-\$\{?TAG\}?\.apk|Audio-Share-v|Audio-Share-/);
  assert.doesNotMatch(workflow, /echo\s+.*secrets\./i);
  assert.doesNotMatch(workflow, /set\s+-x/);

  // Draft release upload -> versioned push -> latest promotion -> publish;
  // failure cleanup deletes an unpublished draft.
  assert.ok(workflow.includes('ref: ${{ needs.validate.outputs.commit }}'));
  assert.ok(workflow.includes('release_id="$(gh api --method POST'));
  assert.doesNotMatch(workflow, /releases\/tags\//);
  const draftIndex = workflow.indexOf("-F draft=true");
  const latestIndex = workflow.indexOf('docker push "${CONTROL_IMAGE}:latest"');
  const publishIndex = workflow.indexOf("draft=false");
  assert.ok(draftIndex !== -1, "draft release step missing");
  assert.ok(latestIndex !== -1, "latest promotion missing");
  assert.ok(publishIndex !== -1, "publish step missing");
  assert.ok(draftIndex < latestIndex, "draft assets should exist before promoting latest");
  assert.ok(latestIndex < publishIndex, "latest should be promoted before publishing the public release");
  assert.match(workflow, /if:\s*failure\(\)/);
  assert.match(workflow, /releases\/\$\{?RELEASE_ID\}?/);
  assert.match(workflow, /SHA256SUMS/);
  assert.match(workflow, /sha256sum/);
  assert.match(workflow, /scripts\/render-portable-compose\.mjs/);
  assert.match(workflow, /scripts\/release-notes\.mjs/);
  assert.match(workflow, /docker compose -f .*compose\.yaml config --quiet/);
  assert.match(workflow, /docker compose up -d --pull always/);

  // Dev channel never promotes latest and has no automatic main trigger.
  assert.match(workflow, /channel == 'dev'/);
  assert.match(workflow, /imageTag=dev|:\$\{?DEV_TAG\}?|:dev/);
});

test("CI validates rendered release Compose and workflow tests", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /scripts\/render-portable-compose\.mjs/);
  assert.match(ci, /tests\/compose\/\*\.test\.mjs|release-pipeline\.test\.mjs/);
  assert.match(ci, /ghcr\.io\/stdensity\/audio-share-control/);
  assert.match(ci, /ghcr\.io\/stdensity\/audio-share-runtime/);
  assert.match(ci, /AUDIO_SHARE_VERSION=v0\.0\.0/);
  assert.doesNotMatch(ci, /docker (login|push)/);
});

test("Android Gradle derives version and fails closed on missing release signing", () => {
  const gradle = read("android/app/build.gradle.kts");
  assert.match(gradle, /AUDIO_SHARE_VERSION/);
  assert.match(gradle, /1_000_000/);
  assert.match(gradle, /1_000/);
  assert.match(gradle, /legacyVersionCode\s*=\s*19/);
  assert.match(gradle, /AUDIO_SHARE_RELEASE_STORE_FILE/);
  assert.match(gradle, /AUDIO_SHARE_RELEASE_STORE_PASSWORD/);
  assert.match(gradle, /AUDIO_SHARE_RELEASE_KEY_ALIAS/);
  assert.match(gradle, /AUDIO_SHARE_RELEASE_KEY_PASSWORD/);
  assert.match(gradle, /Release signing credentials are required/);
  assert.match(gradle, /signingConfig\s*=\s*signingConfigs\.findByName\("release"\)/);
});
