import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export const frozenManifest = "d1e333b7256dfce29caa02438ec3be267b5c6f6575d47e2afc4d4c4a182a3b54";
const digest = /^[a-f0-9]{64}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Keep each historical driver with its private registrations when overlaying today's implementations.
const packagedDrivers = new Set([
  "scripts/valuation-research-additional-five-year.py",
  "scripts/valuation-research-broad-december-2021-score.py",
  "scripts/valuation-research-broad-five-year.py",
  "scripts/valuation-research-called-target-accuracy.py",
  "scripts/valuation-research-challenger-error-attribution.py",
  "scripts/valuation-research-company-earnings.py",
  "scripts/valuation-research-company-industry-errors.py",
  "scripts/valuation-research-company-outcome-market.py",
  "scripts/valuation-research-company-outcome-review.ts",
  "scripts/valuation-research-company-outcomes.ts",
  "scripts/valuation-research-dcf-earnings-base.py",
  "scripts/valuation-research-era-calibration.py",
  "scripts/valuation-research-forward-decision.py",
  "scripts/valuation-research-forward-style.py",
  "scripts/valuation-research-largest-company.py",
  "scripts/valuation-research-market-cape-transfer.py",
  "scripts/valuation-research-market-cape.py",
  "scripts/valuation-research-method-coverage.py",
  "scripts/valuation-research-range-dispersion.py",
  "scripts/valuation-research-reinvestment-forecast.py",
  "scripts/valuation-research-shortlist-stress.py",
  "scripts/valuation-research-valuation-family.py",
  "scripts/valuation-research-verify-models.ts",
]);

export function researchPackage(explicit?: string) {
  const selected = explicit ?? process.env.AMBER_RESEARCH_PACKAGE;
  if (selected !== undefined) {
    assert.ok(selected, "Expected a research package directory.");
    return resolve(selected);
  }
  const base = resolve(import.meta.dirname, "../.valuation-backtest");
  const matches = existsSync(base) ? readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("portable-company-research-")) : [];
  assert.equal(matches.length, 1, "Set AMBER_RESEARCH_PACKAGE to the portable company research directory.");
  return join(base, matches[0].name);
}

export function installMaintainedSources(directory: string) {
  const root = resolve(import.meta.dirname, "..");
  const sources = globSync(["scripts/**/*.{ts,mts,mjs,py}", "src/**/*.{ts,tsx,json}"], { cwd: root, withFileTypes: true });
  for (const file of sources) {
    if (!file.isFile()) continue;
    const source = join(file.parentPath, file.name);
    const path = relative(root, source);
    if (!packagedDrivers.has(path.split(sep).join("/"))) cpSync(source, join(directory, path));
  }
}

function readResearchPackage(directory: string, trustedDigest: string) {
  assert.match(trustedDigest, digest);
  const manifest = readFileSync(join(directory, "SHA256SUMS"));
  assert.equal(sha256(manifest), trustedDigest, "The package manifest does not match the trusted digest.");

  const files = new Map<string, string>();
  for (const line of manifest.toString("utf8").trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64})  ((?:[a-z0-9-]+\.(?:tar\.gz|patch\.gz|json))|(?:cache\/(?:[a-f0-9]{64}|manifest\.json)))$/.exec(line);
    assert.ok(match, "Invalid package manifest entry.");
    const [, expected, name] = match;
    assert.ok(!files.has(name), `Duplicate package entry ${name}.`);
    files.set(name, expected);
  }
  function read(name: string) {
    const expected = files.get(name);
    assert.ok(expected, `Missing package entry ${name}.`);
    const bytes = readFileSync(join(directory, name));
    assert.equal(sha256(bytes), expected, `Package digest mismatch for ${name}.`);
    return bytes;
  }
  const source = read("source-base.tar.gz");
  const patch = read("operating-model.patch.gz");
  function verifyArchive() {
    const handoff = JSON.parse(read("handoff.json").toString("utf8")) as Checkout["handoff"];
    assert.match(handoff.archiveSha256, digest);
    assert.match(handoff.ledgerSha256, digest);
    assert.ok(files.has(`cache/${handoff.archiveSha256}`), "Missing the handoff object in the checked cache.");
    for (const name of files.keys()) {
      if (!["source-base.tar.gz", "operating-model.patch.gz", "handoff.json"].includes(name)) read(name);
    }
    return handoff;
  }
  return { source, patch, verifyArchive };
}

type Checkout = {
  directory: string;
  handoff: { archiveSha256: string; ledgerSha256: string };
  runScript: (file: string, args: string[], environment?: NodeJS.ProcessEnv) => void;
};

function run(command: string, args: string[], directory: string, env: NodeJS.ProcessEnv, input?: Buffer) {
  const result = spawnSync(command, args, { cwd: directory, env, input,
    stdio: [input ? "pipe" : "ignore", "inherit", "inherit"] });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} failed (${result.signal ?? result.status}).`);
}

// The caller owns the empty destination and its lifetime.
function installSource(directory: string, { source, patch }: ReturnType<typeof readResearchPackage>) {
  assert.equal(readdirSync(directory).length, 0, "Research checkout destination must be empty.");
  run("tar", ["-xzf", "-", "-C", directory], directory, process.env, source);
  run("git", ["init", "--quiet"], directory, process.env);
  run("git", ["apply", "--whitespace=nowarn", "-"], directory, process.env, gunzipSync(patch));
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(directory, "node_modules"), "dir");
}

export function unpackStudySource(packageDir: string, trustedDigest: string, directory: string) {
  installSource(directory, readResearchPackage(resolve(packageDir), trustedDigest));
}

export function withResearchCheckout(packagePath: string, trustedDigest: string, replay: (checkout: Checkout) => void) {
  const packageDir = resolve(packagePath);
  const directory = mkdtempSync(join(tmpdir(), "amber-offline-review-"));
  const env: NodeJS.ProcessEnv = { ...process.env, AMBER_RESEARCH_ARCHIVE_MODE: "offline",
    AMBER_RESEARCH_ARCHIVE_CACHE: join(packageDir, "cache") };
  delete env.DATABASE_URL;
  if (env.VALUATION_PYTHON?.includes("/")) env.VALUATION_PYTHON = resolve(env.VALUATION_PYTHON);
  try {
    const research = readResearchPackage(packageDir, trustedDigest);
    const handoff = research.verifyArchive();
    installSource(directory, research);
    replay({ directory, handoff, runScript(file, args, environment) {
      run(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
        join("scripts", file), ...args], directory, { ...env, ...environment });
    } });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
