import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pairedAbsoluteErrorBounds } from "./valuation-research-calibration.ts";

const [archiveArgument, ...extra] = process.argv.slice(2);
assert.ok(archiveArgument && !extra.length, "Supply the private valuation research archive.");
const archive = resolve(archiveArgument);
const metadata = "research/valuation";
const fundBySize = { large: "SPY", mid: "MDY", small: "IJR" };
const models = ["incumbent", "persistence", "normalized"];
const horizons = { oneYear: 1, threeYears: 3 };

function read(path) {
  const bytes = readFileSync(path);
  return { data: JSON.parse(bytes), sha256: createHash("sha256").update(bytes).digest("hex") };
}

function summarize(rows) {
  assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length, "An issuer appears twice in a formation.");
  for (const row of rows) {
    assert.match(row.issuerId, /^\d{10}$/);
    assert.ok(models.every((name) => Number.isFinite(row[name])));
    assert.ok(row.actual === null || Number.isFinite(row.actual));
    assert.ok(!row.scopeBreak || row.actual === null, "A scope break cannot be a comparable outcome.");
  }
  const comparable = rows.filter(({ scopeBreak }) => !scopeBreak);
  const observed = comparable.filter(({ actual }) => actual !== null);
  const unresolved = comparable.filter(({ actual }) => actual === null);
  const comparison = (first, second) => pairedAbsoluteErrorBounds(comparable.map((row) =>
    ({ first: row[first], second: row[second], actual: row.actual })));
  const comparisons = Object.fromEntries(models.flatMap((first, index) => models.slice(index + 1)
    .map((second) => [`${first}-minus-${second}`, comparison(first, second)])));
  const observedMae = Object.fromEntries(models.map((name) => [name, observed.length
    ? observed.reduce((sum, row) => sum + Math.abs(row[name] - row.actual), 0) / observed.length : null]));
  const robustWinner = models.find((model) => models.every((reference) => reference === model ||
    comparison(model, reference).fullSampleMaeDifferenceBoundsPctPoints?.upper < 0)) ?? null;
  return {
    forecasts: rows.length, documentedScopeBreaks: rows.length - comparable.length, observed: observed.length,
    unresolved: unresolved.length,
    withheldReasons: Object.fromEntries([...Map.groupBy(unresolved, ({ withholding }) => withholding)]
      .sort(([left], [right]) => String(left) < String(right) ? -1 : String(left) > String(right) ? 1 : 0)
      .map(([reason, items]) => [reason, items.length])),
    observedMae, comparisons, robustWinner,
  };
}

const workspace = mkdtempSync(join(tmpdir(), "amber-cash-coverage-overlap-"));
try {
  const cohorts = ["2020q3", "2021q1"].map((quarter) => {
    const prefix = join(metadata, `operating-size-horizons-${quarter}`);
    const reference = read(prefix + "-score.json");
    const registration = read(prefix + "-registration.json");
    assert.equal(reference.data.registrationSha256, registration.sha256);
    assert.deepEqual(reference.data.formation, registration.data.formationCutoff);
    const study = join(archive, `operating-size-horizons-${quarter}`);
    const rowsBySize = Object.fromEntries(Object.entries(fundBySize).map(([size, fund]) => {
      const frozen = join(study, fund + "-freeze");
      const engine = readFileSync(join(frozen, "engine.json.gz"));
      assert.equal(createHash("sha256").update(engine).digest("hex"), reference.data.engineSha256);
      const output = join(workspace, `${quarter}-${fund}`);
      execFileSync(process.execPath, [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
        "scripts/valuation-research-largecap-2023-outcomes.ts", frozen, output,
        join(study, fund + "-outcomes"), prefix + "-registration.json", "--cash-filing-coverage",
      ], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      const score = read(join(output, "score.json"));
      assert.equal(score.sha256, reference.data.cohortScores[fund].scoreSha256);
      const exported = read(join(output, "issuer-errors.json")).data;
      assert.equal(exported.oneYear.length, reference.data.cohortScores[fund].commonCashIssuers);
      assert.equal(exported.threeYears.length, reference.data.cohortScores[fund].commonCashIssuers);
      return [size, exported.filingCoverage];
    }));
    const groups = Object.fromEntries(Object.entries(horizons).map(([label, years]) => {
      const bySize = Object.fromEntries(Object.keys(fundBySize).map((size) => [size, summarize(rowsBySize[size][label])]));
      const pooled = Object.values(rowsBySize).flatMap((rows) => rows[label]);
      return [label, { years, outcomeAvailableThrough: years === 1
        ? registration.data.firstYearAvailabilityThrough : registration.data.thirdYearAvailabilityThrough,
        pooled: summarize(pooled), bySize }];
    }));
    const comparableByHorizon = Object.fromEntries(Object.keys(horizons).map((label) => [label,
      new Map(Object.entries(rowsBySize).flatMap(([size, rows]) =>
        rows[label].filter(({ scopeBreak, actual }) => !scopeBreak && actual !== null).map(({ issuerId }) => [issuerId, size])))]));
    return { quarter, formation: reference.data.formation, referenceSha256: reference.sha256,
      registrationSha256: registration.sha256, engineSha256: reference.data.engineSha256,
      matchedBothHorizonsBySize: Object.fromEntries(Object.entries(fundBySize)
        .map(([size, fund]) => [size, reference.data.cohortScores[fund].commonCashIssuers])),
      groups, comparableByHorizon };
  });
  assert.equal(cohorts[0].engineSha256, cohorts[1].engineSha256);
  for (const label of Object.keys(horizons)) {
    assert.ok(cohorts[1].formation.date <= cohorts[0].groups[label].outcomeAvailableThrough,
      "The registered reporting windows are no longer overlapping.");
  }
  const repeatedIssuers = Object.fromEntries(Object.keys(horizons).map((label) => {
    const earlier = cohorts[0].comparableByHorizon[label];
    const later = cohorts[1].comparableByHorizon[label];
    const repeated = [...earlier.keys()].filter((issuer) => later.has(issuer));
    return [label, { issuers: repeated.length, sameSizeBand: repeated.filter((issuer) => earlier.get(issuer) === later.get(issuer)).length }];
  }));
  const report = {
    schemaVersion: 1,
    scope: "Historical development sensitivity on previously scored public filing cohorts.",
    measure: "mean-absolute-error-pct-of-formation-revenue-per-share",
    interpretation: "Positive differences mean the first forecast has higher absolute error. The bounds retain the frozen denominator and allow any unresolved comparable outcome.",
    dependence: "The two formation windows overlap at both horizons and reuse issuers. These are descriptive development results.",
    repeatedIssuers,
    cohorts: cohorts.map(({ comparableByHorizon: _rows, ...cohort }) => cohort),
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
