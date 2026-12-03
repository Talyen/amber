import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
const privateFixtureAvailable = existsSync(new URL("../research/valuation/company-decisions-2026-12-01-expanded.json", import.meta.url));

const snapshot = new URL("../research/valuation/company-decisions-2026-12-01-expanded.json", import.meta.url);
const script = new URL("../scripts/valuation-research-company.ts", import.meta.url);
const entryCheck = new URL("../research/valuation/company-entry-crossings-2026-12-02.json", import.meta.url);

function runDefault(...args: string[]) {
  const result = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    fileURLToPath(script), ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

function run(...args: string[]) {
  return runDefault("--snapshot", fileURLToPath(snapshot), ...args);
}

test("shortlist JSON uses the same forecasts and order as the frozen human report", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, () => {
  const result = run("--shortlist", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.snapshotSha256, sha256(readFileSync(snapshot)));
  assert.equal(output.coverage.fiveYearShortlist, 11);
  const markdown = run("--shortlist");
  assert.equal(markdown.status, 0, markdown.stderr);
  const orderedTickers = [...markdown.stdout.matchAll(/^\| ([A-Z][A-Z.-]*)(?:\*)? \| \$/gm)].map(([, ticker]) => ticker);
  assert.deepEqual(output.companies.map(({ ticker }: { ticker: string }) => ticker), orderedTickers);
  const [first] = output.companies;
  assert.equal(first.ticker, "NVDA");
  assert.equal(first.filing.basis, "provisional-earnings-release");
  assert.ok(first.onFiveYearShortlist);
  assert.ok(first.clearsBothFiveYearChecks);
  assert.deepEqual(first.horizons.map(({ years, method }: { years: number; method: string }) => [years, method]),
    [[3, "upsideProtected"], [5, "equalBlendCappedAt40Pct"], [7, "equalBlendCappedAt40Pct"]]);
  const source = JSON.parse(readFileSync(snapshot, "utf8")).companies.find((row: { ticker: string }) => row.ticker === first.ticker);
  for (const forecast of first.horizons) {
    assert.equal(forecast.evidenceStatus, forecast.years === 7 ? "exploratory" : "developmentCandidate");
    const frozenPaths = source.horizons[forecast.years].fixedQuotePaths;
    for (const [key, rate] of [["fixed8", "0.08"], ["fixed10", "0.1"]]) {
      assert.ok(Math.abs(forecast.fixedGrowthBenchmarksUsdPerShare[key] - frozenPaths[rate]) < 1e-10);
    }
    assert.equal(forecast.currentEquivalentUsdPerShare, forecast.targetUsdPerShare / (1 + output.annualReferenceRate) ** forecast.years);
    assert.equal(forecast.entryCeilingUsdPerShare, forecast.targetUsdPerShare * (1 - output.minimumDiscount) /
      (1 + output.annualReferenceRate) ** forecast.years);
  }
});

test("batch JSON preserves the requested order and distinguishes withheld and absent companies", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, () => {
  const result = run("--json", "brk.b", "ZZZZ-UNKNOWN", "mu");
  assert.equal(result.status, 1);
  const { companies } = JSON.parse(result.stdout);
  assert.equal(companies[0].ticker, "BRK-B");
  assert.equal(companies[0].status, "withheld");
  assert.equal(companies[0].reason, "outside-operating-scope");
  assert.deepEqual(companies[1], { status: "absent", ticker: "ZZZZ-UNKNOWN" });
  assert.equal(companies[2].ticker, "MU");
  assert.equal(companies[2].status, "valued");
  assert.equal(companies[2].filing.basis, "periodic-filing");
});

test("the dated entry review changes the shortlist while preserving the valuation inputs", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, () => {
  const options = ["--entry-check", fileURLToPath(entryCheck), "--entry-check-sha256", sha256(readFileSync(entryCheck))];
  const live = runDefault(...options, "--shortlist", "--json");
  assert.equal(live.status, 0, live.stderr);
  const report = JSON.parse(live.stdout);
  assert.equal(report.formation, "2026-12-01");
  assert.equal(report.entryCheck.quoteSession, "2026-12-02");
  assert.equal(report.coverage.fiveYearShortlist, 16);
  assert.equal(report.entryCheck.formationFiveYearShortlist, 14);
  assert.equal(report.companies.length, 16);
  assert.ok(report.companies.every((company: { onFiveYearShortlist: boolean }) => company.onFiveYearShortlist));
  const txn = report.companies.find((company: { ticker: string }) => company.ticker === "TXN");
  assert.equal(txn.formationFiveYearShortlist, false);
  assert.equal(txn.quoteUsdPerShare, 295);
  assert.equal(txn.laterEntry.quoteUsdPerShare, 284.85);
  assert.equal(txn.laterEntry.status, "entered");
  assert.equal(txn.laterEntry.clearsBothFiveYearChecks, false);
  for (const [index, horizon] of txn.horizons.entries()) {
    assert.equal(txn.laterEntry.horizons[index].discountAtQuote, 1 - 284.85 / horizon.currentEquivalentUsdPerShare);
  }
});

test("the later entry review withholds missing closes and rejects a mismatched snapshot or pinned digest", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, t => {
  const raw = readFileSync(entryCheck);
  const stagedReport = JSON.parse(raw.toString("utf8"));
  const txn = stagedReport.rows.find((row: { ticker: string }) => row.ticker === "TXN");
  Object.assign(txn, { newClose: null, quoteStatus: "source-unavailable", status: "unresolved" });
  const directory = mkdtempSync(join(tmpdir(), "amber-entry-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "entry.json");
  writeFileSync(path, JSON.stringify(stagedReport));
  const options = ["--entry-check", path, "--json"];
  const unresolved = runDefault(...options, "TXN");
  assert.equal(unresolved.status, 0, unresolved.stderr);
  const company = JSON.parse(unresolved.stdout).companies[0];
  assert.equal(company.onFiveYearShortlist, false);
  assert.equal(company.laterEntry.quoteUsdPerShare, null);
  assert.equal(company.laterEntry.status, "unresolved");
  assert.deepEqual(company.laterEntry.horizons.map((h: { clearsEntryCeiling: boolean | null }) => h.clearsEntryCeiling),
    [null, null, null]);
  const mismatched = run("--entry-check", path, "--json");
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /different valuation snapshot/);
  const tampered = runDefault(...options, "--entry-check-sha256", sha256(raw));
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /does not match the pinned digest/);
});
