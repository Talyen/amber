import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { cashConversionRegistration, publicCashConversionPin } from "../scripts/valuation-research-cash-conversion.ts";
import { profitabilityRegistration, publicProfitabilityPolicy } from "../scripts/valuation-research-public-profitability.ts";
import { publicActualCoveragePolicy, publicEqualWeightPolicy, publicIncumbentRankingPolicy,
  publicRankWeightPolicy } from "../scripts/valuation-research-public-portfolio-controls.ts";
import { readProspectiveCalendar, prospectiveQuarter } from "../scripts/valuation-research-prospective-clock.ts";
import { retainPublicPreparation, selectPublicPreparation } from "../scripts/valuation-research-public-shadow-preparation.ts";

const repo = resolve(".");
const cli = resolve("scripts/valuation-research-public-shadow.ts");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const quarter = prospectiveQuarter(calendar, "2026q4");

function frozen(archive: string, paths: "root" | "step", extraPins: Record<string, string> = {}) {
  const decisionRoot = join(archive, "decision");
  const location = paths === "root" ? decisionRoot : join(decisionRoot, "steps", "forecast");
  mkdirSync(location, { recursive: true });
  const policy = {
    equalWeightRegistrationSha256: publicEqualWeightPolicy(quarter.decision.closeAt),
    incumbentRankingRegistrationSha256: publicIncumbentRankingPolicy(quarter.decision.closeAt).registrationSha256,
    actualCoverageRegistrationSha256: publicActualCoveragePolicy(quarter.decision.closeAt).registrationSha256,
    rankWeightRegistrationSha256: publicRankWeightPolicy(quarter.decision.closeAt).registrationSha256,
  };
  const pins = { [cashConversionRegistration]: publicCashConversionPin(quarter.decision)!,
    [profitabilityRegistration]: publicProfitabilityPolicy(quarter.decision)!.sha256, ...extraPins };
  const freeze = { ...policy, receiptSha256: pins, frozenAt: "2027-01-01T01:00:00.000Z",
    shadowRegistrationSha256: sha256(readFileSync("research/valuation/prospective-public-shadow-registration-2026q4.json")) };
  const ledger = Buffer.from(encode({ freeze }));
  const receipt = Buffer.from(encode({ ...freeze, forecastLedgerSha256: sha256(ledger) }));
  writeFileSync(join(location, "decision-forecast-ledger.json"), ledger);
  writeFileSync(join(location, "decision-forecast-intake.json"), receipt);
  return { ledger, receipt };
}

function run(archive: string, mode: "status" | "capture" | "prepare-registered", clock: string, cwd = repo, python = "/usr/bin/false") {
  const preload = join(archive, "clock.mjs");
  writeFileSync(preload, `Date.now = () => Date.parse(${JSON.stringify(clock)});\n`);
  return spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "--import", preload, cli, mode, archive, join(archive, "fund-sources")], {
    cwd, encoding: "utf8", env: { ...process.env, AMBER_SHADOW_PYTHON: python },
  });
}

test("an explicitly preparation-only tick cannot capture a decision or entry if it starts late", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-preparation-window-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const decision = run(root, "prepare-registered", "2026-12-31T21:00:00.001Z");
  assert.equal(decision.status, 0, decision.stderr);
  assert.equal(JSON.parse(decision.stdout).status, "decision");
  assert.equal(existsSync(join(root, "decision")), false);

  frozen(root, "step");
  const entry = run(root, "prepare-registered", "2027-01-04T21:00:00.001Z");
  assert.equal(entry.status, 0, entry.stderr);
  assert.equal(JSON.parse(entry.stdout).status, "entry");
  assert.equal(existsSync(join(root, "entry")), false);
});

test("a restored freeze accepts byte-identical files and rejects mismatched or incomplete evidence", (t) => {
  const root = mkdtempSync(join("/tmp", "amber-public-portability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const complete = join(root, "complete");
  const { ledger, receipt } = frozen(complete, "step");
  writeFileSync(join(complete, "decision", "decision-forecast-ledger.json"), ledger);
  writeFileSync(join(complete, "decision", "decision-forecast-intake.json"), receipt);
  const matched = run(complete, "status", "2027-01-01T02:00:00Z");
  assert.equal(matched.status, 0, matched.stderr);
  assert.equal(JSON.parse(matched.stdout).status, "waiting-for-entry-close");

  const restored = join(root, "restored");
  frozen(restored, "root");
  const fromRoot = run(restored, "status", "2027-01-01T02:00:00Z");
  assert.equal(fromRoot.status, 0, fromRoot.stderr);
  assert.equal(JSON.parse(fromRoot.stdout).frozen, true);
  assert.ok(existsSync(join(restored, "decision", "steps", "forecast", "decision-forecast-ledger.json")));

  const linked = join(root, "linked");
  frozen(linked, "step");
  const fromStep = run(linked, "status", "2027-01-01T02:00:00Z");
  assert.equal(fromStep.status, 0, fromStep.stderr);
  assert.ok(!readlinkSync(join(linked, "decision", "decision-forecast-ledger.json")).startsWith("/"));

  writeFileSync(join(complete, "decision", "decision-forecast-ledger.json"), "changed");
  assert.notEqual(run(complete, "status", "2027-01-01T02:00:00Z").status, 0);
  rmSync(join(restored, "decision", "steps"), { recursive: true });
  rmSync(join(restored, "decision", "decision-forecast-ledger.json"));
  assert.match(run(restored, "status", "2027-01-01T02:00:00Z").stderr, /restored forecast is incomplete/);
});

test("entry preparation resumes with restored attempt directories and retains their evidence", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-entry-portability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "archive");
  const preparation = join(archive, "decision-backup");
  mkdirSync(preparation, { recursive: true });
  const write = (name: string, value: unknown) => {
    const bytes = Buffer.from(encode(value));
    writeFileSync(join(preparation, name), bytes);
    return sha256(bytes);
  };
  const sourceDelivery = write("identity-source-capture.json", { fixture: true });
  const ledgerSha256 = write("equity-ledger.json", [{ fixture: true }]);
  const identitySha256 = write("identity-intake.json", { observedAt: "2026-12-31T14:00:00.000Z",
    decisionClose: quarter.decision.closeAt, sourceDeliverySha256: sourceDelivery, ledgerSha256 });
  const catalogHash = write("cat-ledger.json", []);
  write("catalog-intake.json", { intakeSha256: identitySha256, outputLedgerSha256: catalogHash });
  const financialHash = write("financial-ledger.json", [{ fixture: "financials" }]);
  write("financial-report.json", { outputLedgerSha256: financialHash });
  const shareHash = write("share-ledger.json", [{ fixture: "shares" }]);
  write("share-intake.json", { outputLedgerSha256: shareHash });
  mkdirSync(join(archive, "decision"), { recursive: true });
  const selected = selectPublicPreparation(archive, quarter.decision, Date.parse("2027-01-01T01:00:00Z"));
  assert.ok(selected);
  retainPublicPreparation(selected);
  const selectionSha256 = sha256(readFileSync(join(archive, "decision", "public-preparation-selection.json")));
  frozen(archive, "root", { "public-preparation-selection.json": selectionSha256 });
  const attempt = join(archive, "entry", "price-attempts", "attempt-previous");
  mkdirSync(attempt, { recursive: true });
  writeFileSync(join(attempt, "retained"), "original evidence");

  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  symlinkSync(join(repo, "research"), join(root, "research"));
  writeFileSync(join(scripts, "valuation-research-prospective-public-entry.ts"), `
    import { copyFileSync, mkdirSync } from "node:fs";
    import { join } from "node:path";
    const [mode, , , input, output] = process.argv.slice(2);
    if (mode !== "prepare") process.exit(1);
    mkdirSync(output);
    for (const file of ["share-ledger.json", "share-intake.json"]) copyFileSync(join(input, file), join(output, file));
  `);

  const decision = join(root, "decision-archive");
  mkdirSync(decision, { recursive: true });
  const restoredPreparation = join(decision, "decision-backup");
  symlinkSync(preparation, restoredPreparation);
  const retryDecision = run(decision, "capture", "2027-01-01T01:00:00Z", root);
  assert.notEqual(retryDecision.status, 0);
  assert.match(retryDecision.stderr, /cta-download.py stopped before publishing/);
  assert.ok(existsSync(join(restoredPreparation, "steps", "financials", "financial-ledger.json")));
  assert.ok(existsSync(join(restoredPreparation, "steps", "shares", "share-ledger.json")));

  const first = run(archive, "capture", "2027-01-04T21:30:00Z", root);
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /cta-download.py stopped before publishing/);
  assert.deepEqual(readFileSync(join(archive, "entry", "share-ledger.json")), readFileSync(join(preparation, "share-ledger.json")));
  assert.equal(readFileSync(join(attempt, "retained"), "utf8"), "original evidence");
  assert.ok(existsSync(join(archive, "entry", "share-intake.json")));

  const second = run(archive, "capture", "2027-01-04T21:35:00Z", root);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /cta-download.py stopped before publishing/);
  assert.equal(readFileSync(join(attempt, "retained"), "utf8"), "original evidence");

  writeFileSync(join(scripts, "valuation-research-cta-download.py"), "pass\n");
  writeFileSync(join(scripts, "valuation-research-prospective-cta-intake.py"), `
from pathlib import Path
from sys import argv
Path(argv[2]).write_text("{}")
print("{}")
`);
  writeFileSync(join(scripts, "valuation-research-prospective-nasdaq-intake.py"), `
from pathlib import Path
from sys import argv
retained = Path(argv[1]) / "retained"
assert retained.read_text() == "original evidence"
retained.with_name("resumed").write_text("reused")
raise SystemExit(1)
`);
  const resumed = run(archive, "capture", "2027-01-04T21:38:00Z", root, "python3");
  assert.match(resumed.stderr, /nasdaq-intake.py stopped before publishing/);
  assert.equal(readFileSync(join(attempt, "resumed"), "utf8"), "reused");

  rmSync(join(archive, "entry", "share-ledger.json"));
  writeFileSync(join(archive, "entry", "share-intake.json"), "conflicting receipt");
  const conflict = run(archive, "capture", "2027-01-04T21:40:00Z", root);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /restored entry source differs/);
  assert.ok(!existsSync(join(archive, "entry", "share-ledger.json")));
  assert.equal(readFileSync(join(archive, "entry", "share-intake.json"), "utf8"), "conflicting receipt");
});
