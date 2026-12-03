import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const frozenManifest = "d1e333b7256dfce29caa02438ec3be267b5c6f6575d47e2afc4d4c4a182a3b54";
const [input, flag, suppliedDigest, ...extra] = process.argv.slice(2);
assert.ok(input && extra.length === 0 && (!flag || (flag === "--manifest-sha256" && suppliedDigest)),
  "Use pnpm valuation:offline-review <private-package> [--manifest-sha256 <trusted-digest>].");
const expectedManifest = suppliedDigest ?? frozenManifest;
assert.match(expectedManifest, /^[a-f0-9]{64}$/);
const packageDir = resolve(input);
const manifest = readFileSync(join(packageDir, "SHA256SUMS"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
assert.equal(hash(manifest), expectedManifest, "The package manifest does not match the trusted digest.");

const files = new Set();
for (const line of manifest.toString("utf8").trimEnd().split("\n")) {
  const match = /^([a-f0-9]{64})  ((?:[a-z0-9-]+\.(?:tar\.gz|patch\.gz|json))|(?:cache\/(?:[a-f0-9]{64}|manifest\.json)))$/.exec(line);
  assert.ok(match, "Invalid package manifest entry.");
  const [, expected, name] = match;
  assert.ok(!files.has(name), `Duplicate package entry ${name}.`);
  assert.equal(hash(readFileSync(join(packageDir, name))), expected, `Package digest mismatch for ${name}.`);
  files.add(name);
}
for (const name of ["source-base.tar.gz", "operating-model.patch.gz", "handoff.json"]) {
  assert.ok(files.has(name), `Missing package entry ${name}.`);
}
const handoff = JSON.parse(readFileSync(join(packageDir, "handoff.json"), "utf8"));
for (const value of [handoff.archiveSha256, handoff.ledgerSha256]) assert.match(value, /^[a-f0-9]{64}$/);
assert.ok(files.has(`cache/${handoff.archiveSha256}`), "Missing the handoff object in the checked cache.");

const python = process.env.VALUATION_PYTHON ?? "python3";
const pythonCheck = spawnSync(python, ["-c", "import numpy, lxml, xlrd"], { stdio: "ignore" });
assert.equal(pythonCheck.status, 0,
  "Set VALUATION_PYTHON to a Python environment with scripts/valuation-research-replay-requirements.txt installed.");

const checkout = mkdtempSync(join(tmpdir(), "amber-offline-review-"));
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env, AMBER_RESEARCH_ARCHIVE_MODE: "offline",
  AMBER_RESEARCH_ARCHIVE_CACHE: join(packageDir, "cache") };
delete env.DATABASE_URL;
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: checkout, env, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} failed with status ${result.status}.`);
}
try {
  run("tar", ["-xzf", join(packageDir, "source-base.tar.gz"), "-C", checkout]);
  run("git", ["init", "--quiet"]);
  run("git", ["apply", "-"], { input: gunzipSync(readFileSync(join(packageDir, "operating-model.patch.gz"))),
    stdio: ["pipe", "inherit", "inherit"] });
  symlinkSync(join(projectRoot, "node_modules"), join(checkout, "node_modules"), "dir");
  const nodeArgs = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types"];
  const runDir = join(checkout, ".valuation-review");
  run(process.execPath, [...nodeArgs, "scripts/valuation-research-company-review-handoff.ts", "restore",
    handoff.archiveSha256, handoff.ledgerSha256, runDir]);
  env.AMBER_RESEARCH_AUTHORITATIVE_STORE = join(runDir, "authoritative");
  run(process.execPath, [...nodeArgs, "scripts/valuation-research-company-outcome-review.ts", "--verify-forecasts", "--summary"]);
} finally {
  rmSync(checkout, { recursive: true, force: true });
}
