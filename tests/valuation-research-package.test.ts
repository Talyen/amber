import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { prepareFrozenStudy, resolveStudyPaths } from "../scripts/valuation-research-study.mts";

test("frozen model exports use the caller's destination and preserve existing files after a collision", t => {
  const root = mkdtempSync(join(tmpdir(), "amber-package-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = join(root, "package"), source = join(root, "original");
  mkdirSync(join(packageDir, "cache"), { recursive: true });
  mkdirSync(join(source, "scripts"), { recursive: true });
  writeFileSync(join(source, "scripts/valuation-research-verify-models.ts"), `
    import assert from "node:assert/strict";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    assert.equal(process.env.AMBER_RESEARCH_ARCHIVE_MODE, "offline");
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(readFileSync("marker", "utf8"), "frozen\\n");
    const [operation, destination] = process.argv.slice(2);
    if (!operation) {
      assert.equal(readFileSync("src/lib/arena-weights.ts", "utf8"), process.env.EXPECTED_MODEL_SOURCE);
      process.exit(0);
    }
    assert.equal(operation, "--export-cache");
    mkdirSync(destination);
    for (const name of ["first", "second", "manifest.json"]) writeFileSync(join(destination, name), name);
  `);
  const driver = "scripts/valuation-research-company-outcomes.ts";
  writeFileSync(join(source, driver), "// Historical study driver\n");
  mkdirSync(join(source, "research/valuation"), { recursive: true });
  writeFileSync(join(source, "research/valuation/history.json"), "{}");
  execFileSync("tar", ["-czf", join(packageDir, "source-base.tar.gz"), "-C", source, "scripts", "research"]);
  const patch = "diff --git a/marker b/marker\nnew file mode 100644\n--- /dev/null\n+++ b/marker\n@@ -0,0 +1 @@\n+frozen\n";
  writeFileSync(join(packageDir, "operating-model.patch.gz"), gzipSync(patch));
  const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const archiveSha256 = hash("handoff");
  writeFileSync(join(packageDir, "cache", archiveSha256), "handoff");
  writeFileSync(join(packageDir, "handoff.json"), JSON.stringify({ archiveSha256, ledgerSha256: hash("ledger") }));
  const files = ["source-base.tar.gz", "operating-model.patch.gz", "handoff.json", `cache/${archiveSha256}`];
  const manifest = files.map(name => `${hash(readFileSync(join(packageDir, name)))}  ${name}\n`).join("");
  writeFileSync(join(packageDir, "SHA256SUMS"), manifest);

  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const sourceOnly = join(root, "source-only");
  mkdirSync(sourceOnly);
  for (const name of ["SHA256SUMS", "source-base.tar.gz", "operating-model.patch.gz"]) {
    writeFileSync(join(sourceOnly, name), readFileSync(join(packageDir, name)));
  }
  prepareFrozenStudy(checkout, sourceOnly, hash(manifest));
  assert.equal(readFileSync(join(checkout, driver), "utf8"), readFileSync(join(source, driver), "utf8"));
  const implementation = "scripts/valuation-research-current-stock-screen.py";
  assert.deepEqual(readFileSync(join(checkout, implementation)), readFileSync(implementation));
  const history = "research/valuation/history.json";
  assert.equal(realpathSync(join(checkout, history)), realpathSync(history));

  const cli = resolve("scripts/valuation-research-verify-models.ts");
  const run = (args = ["--export-cache", "export"]) => spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", cli,
    "--package", packageDir, "--manifest-sha256", hash(manifest), ...args],
  { cwd: root, encoding: "utf8", env: { ...process.env, DATABASE_URL: "fixture",
    EXPECTED_MODEL_SOURCE: readFileSync("src/lib/arena-weights.ts", "utf8") } });

  const incomplete = run(["--package", sourceOnly]);
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /handoff.json/);

  const replay = run([]);
  assert.equal(replay.status, 0, replay.stderr);

  const destination = join(root, "export");
  mkdirSync(destination);
  writeFileSync(join(destination, "second"), "existing");
  const collision = run();
  assert.notEqual(collision.status, 0);
  assert.match(collision.stderr, /Conflicting cache file: second/);
  assert.deepEqual(readdirSync(destination), ["second"]);
  assert.equal(readFileSync(join(destination, "second"), "utf8"), "existing");

  rmSync(join(destination, "second"));
  const success = run();
  assert.equal(success.status, 0, success.stderr);
  assert.equal(readFileSync(join(destination, "manifest.json"), "utf8"), "manifest.json");

  rmSync(join(destination, "first"));
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(readFileSync(join(destination, "first"), "utf8"), "first");

  writeFileSync(join(packageDir, "operating-model.patch.gz"), "damaged");
  const corrupt = run();
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /Package digest mismatch for operating-model.patch/);
});

test("historical review resolves only directory arguments before changing checkout", () => {
  assert.deepEqual(resolveStudyPaths(["--market", "--rehearsal", "--collect="]), ["--market", "--rehearsal", "--collect="]);
  assert.deepEqual(resolveStudyPaths(["--checkpoint", "cohort=digest", "--collect", "my captures",
    "--market=prior=run", "--", "--market=literal"]), [
    "--checkpoint", "cohort=digest", "--collect", resolve("my captures"),
    `--market=${resolve("prior=run")}`, "--", "--market=literal",
  ]);
});
