import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "scripts", "render-portable-compose.mjs");

function render(args) {
  const dir = mkdtempSync(join(tmpdir(), "audio-share-render-"));
  try {
    const output = join(dir, "compose.yaml");
    const result = spawnSync(
      process.execPath,
      [script, "--input", join(root, "compose.yaml"), "--output", output, ...args],
      { encoding: "utf8" },
    );
    const rendered = result.status === 0 ? readFileSync(output, "utf8") : "";
    return { ...result, rendered };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("derives release image tags and binary version from vX.Y.Z", () => {
  const result = render(["--ref", "v1.2.3"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 build context\(s\), 2 image tag\(s\), 2 version arg\(s\)/);
  assert.match(result.rendered, /context: https:\/\/github\.com\/StDensity\/audio-share\.git#v1\.2\.3/);
  assert.match(result.rendered, /image: spotify-spicetify:v1\.2\.3/);
  assert.match(result.rendered, /image: remote-audio-control:v1\.2\.3/);
  assert.match(result.rendered, /VERSION: v1\.2\.3/);
  assert.doesNotMatch(result.rendered, /:prod\b|VERSION: prod\b/);
});

test("rejects non-release refs instead of inventing a version", () => {
  for (const ref of ["ci", "1.2.3", "v1.2", "latest", ""]) {
    const result = render(["--ref", ref]);
    assert.notEqual(result.status, 0, `expected ${JSON.stringify(ref)} to be rejected`);
    assert.match(result.stderr, /vX\.Y\.Z/);
  }
});
