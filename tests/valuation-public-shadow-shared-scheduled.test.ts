import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("opt-in scheduler mirrors shared entry and late review without changing the default route", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "amber-shared-scheduler-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = resolve(".");
  const scripts = join(scratch, "scripts");
  mkdirSync(scripts);
  symlinkSync(join(repo, "research"), join(scratch, "research"));
  writeFileSync(join(scripts, "valuation-research-public-hosted-capture.ts"), `
    import { createHash } from "node:crypto";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const [, archive] = process.argv.slice(2);
    if (process.env.AMBER_STUB_BUSY) {
      console.log(JSON.stringify({ status: "capture-running-elsewhere" }));
      process.exit(0);
    }
    const funds = join(archive, "decision-backup", "fund-sources");
    mkdirSync(funds, { recursive: true });
    const receipt = Buffer.from("authoritative roster");
    writeFileSync(join(funds, "receipt.json"), receipt);
    const digest = createHash("sha256").update(receipt).digest("hex");
    writeFileSync(join(archive, "quarter-registration.json"), JSON.stringify({ primary: { fundRosterReceiptSha256: digest } }));
    writeFileSync(join(archive, ".shared-public-capture.json"), JSON.stringify({ sha256: "a".repeat(64) }));
    console.log(JSON.stringify({ status: "local-capture-mirror-synchronized" }));
  `);
  writeFileSync(join(scripts, "valuation-research-public-shadow.ts"), `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    const [mode, archive, funds] = process.argv.slice(2);
    if (mode === "prepare-registered") {
      writeFileSync(join(archive, "used-safe-prepare"), "yes");
      console.log(JSON.stringify({ status: "waiting-for-preparation" }));
      process.exit(0);
    }
    if (mode !== "status" || funds !== join(archive, "decision-backup", "fund-sources")) {
      throw new Error("Expected the mirrored fund receipt");
    }
    writeFileSync(join(archive, "status-used-mirrored-roster"), funds);
    console.log(JSON.stringify({ status: "entry-complete" }));
  `);
  const preload = join(scratch, "clock.mjs");
  writeFileSync(preload, "Date.now = () => Date.parse(process.env.AMBER_TEST_CLOCK);\n");
  const scheduler = join(repo, "scripts/valuation-research-public-shadow-scheduled.ts");
  function run(root: string, clock: string, shared: boolean, busy = false) {
    return spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "--import", preload, scheduler, "tick", root, ...(shared ? ["--shared-archive"] : [])], {
      cwd: scratch, encoding: "utf8",
      env: { ...process.env, AMBER_TEST_CLOCK: clock, AMBER_STUB_BUSY: busy ? "1" : "" },
    });
  }
  const entryRoot = join(scratch, "entry");
  const prepareRoot = join(scratch, "prepare");
  const prepareArchive = join(prepareRoot, "prospective-quarterly-live-2027q1");
  mkdirSync(prepareArchive, { recursive: true });
  writeFileSync(join(prepareArchive, "quarter-registration.json"), "{}");
  const preparation = run(prepareRoot, "2027-03-31T16:00:00Z", true);
  assert.equal(preparation.status, 0, preparation.stderr);
  assert.ok(existsSync(join(prepareArchive, "used-safe-prepare")));
  const entry = run(entryRoot, "2027-04-01T21:00:00Z", true);
  assert.equal(entry.status, 0, entry.stderr);
  const cohort = join(entryRoot, "prospective-quarterly-live-2027q1");
  assert.equal(readFileSync(join(cohort, "status-used-mirrored-roster"), "utf8"),
    join(cohort, "decision-backup", "fund-sources"));
  assert.ok(existsSync(join(cohort, "scheduler", "entry-complete.json")));

  const priorRoot = join(scratch, "prior-local-entry");
  const priorReports = join(priorRoot, "prospective-quarterly-live-2027q1", "scheduler");
  mkdirSync(priorReports, { recursive: true });
  writeFileSync(join(priorReports, "entry-complete.json"), "prior local receipt");
  writeFileSync(join(priorReports, "entry-0.json"), "prior local attempt");
  const prior = run(priorRoot, "2027-04-01T21:00:00Z", true);
  assert.equal(prior.status, 0, prior.stderr);
  assert.ok(existsSync(join(priorRoot, "prospective-quarterly-live-2027q1", "status-used-mirrored-roster")));
  assert.equal(readFileSync(join(priorReports, "entry-complete.json"), "utf8"), "prior local receipt");

  const lateRoot = join(scratch, "late");
  const late = run(lateRoot, "2027-04-16T14:00:00Z", true);
  assert.equal(late.status, 0, late.stderr);
  assert.ok(existsSync(join(lateRoot, "prospective-quarterly-live-2027q1", "scheduler", "review.json")));

  const busyRoot = join(scratch, "busy");
  const busy = run(busyRoot, "2027-04-01T21:00:00Z", true, true);
  assert.equal(busy.status, 0, busy.stderr);
  assert.ok(!existsSync(join(busyRoot, "prospective-quarterly-live-2027q1", "scheduler", "entry-complete.json")));
  assert.ok(!existsSync(join(busyRoot, "prospective-quarterly-live-2027q1", "scheduler", "shared-entry-0.json")));

  const defaultRoot = join(scratch, "default");
  const baseline = run(defaultRoot, "2027-04-01T21:00:00Z", false);
  assert.equal(baseline.status, 0, baseline.stderr);
  const original = join(defaultRoot, "prospective-quarterly-live-2027q1");
  assert.ok(existsSync(join(original, "scheduler", "missed.json")));
  assert.ok(!existsSync(join(original, "status-used-mirrored-roster")));
});
