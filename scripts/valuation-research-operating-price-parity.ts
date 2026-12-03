/** Compare forecasts rebuilt from dated inputs with the archived Python book and the company lookup. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyOperatingChallengers } from "./valuation-research-operating-challenger-parity.ts";
import { loadDatedOperatingBook } from "./valuation-research-dated-operating-book.ts";
import { operatingPriceForecasts, type OperatingPriceForecast } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

type ReportedCompany = {
  status: "valued"; securityId: string; onFiveYearShortlist: boolean;
  horizons: { years: number; method: string; targetUsdPerShare: number | null; entryCeilingUsdPerShare: number | null }[];
};
type CompanyReport = {
  snapshotSha256: string; coverage: { fiveYearShortlist: number };
  companies: (ReportedCompany | { status: "withheld" })[];
};

type Check = { compared: number; unavailable: number; maxAbsoluteDifferenceUsd: number };
const counter = (): Check => ({ compared: 0, unavailable: 0, maxAbsoluteDifferenceUsd: 0 });

function compare(check: Check, actual: number | null, expected: number | null, label: string) {
  if (actual === null || expected === null) {
    assert.equal(actual, expected, `${label} availability differs.`);
    check.unavailable++;
    return;
  }
  const difference = Math.abs(actual - expected);
  assert.ok(difference <= 1e-12 * Math.max(1, Math.abs(expected)), `${label}: received ${actual}, expected ${expected}.`);
  check.compared++;
  check.maxAbsoluteDifferenceUsd = Math.max(check.maxAbsoluteDifferenceUsd, difference);
}

const [inputFile, snapshotFile, sensitivityFile, ...extra] = process.argv.slice(2);
assert.ok(inputFile && snapshotFile && extra.length === 0,
  "Provide the formation-input export, matching forecast snapshot, and optionally the Python challenger sensitivity.");
const { inputs, book, settings, inputSha256 } = loadDatedOperatingBook(inputFile, snapshotFile);
const horizons = [3, 5, 7];
const forecasts = operatingPriceForecasts(inputs, horizons, settings);
const report = JSON.parse(execFileSync(process.execPath, [
  "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
  fileURLToPath(new URL("./valuation-research-company.ts", import.meta.url)), "--snapshot", snapshotFile, "--json",
], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })) as CompanyReport;
assert.equal(report.snapshotSha256, inputs.snapshotSha256);
const view = new Map(report.companies.flatMap(row => row.status === "valued" ? [[row.securityId, row] as const] : []));
assert.equal(forecasts.size, book.companies.length);
assert.equal(view.size, forecasts.size);
const checks = Object.fromEntries(horizons.map(years => [years, {
  lead: counter(), growth: counter(), workingTarget: counter(), workingEntryCeiling: counter(),
}]));
let shortlisted = 0;
for (const company of book.companies) {
  const predicted = forecasts.get(company.securityId);
  const shown = view.get(company.securityId);
  assert.ok(predicted && shown, `${company.ticker} is missing in the replay.`);
  let onFiveYearShortlist = false;
  for (const [index, years] of horizons.entries()) {
    const prefix = `${company.ticker} at year ${years}`;
    const archive = company.horizons[years].forecasts;
    const forecast: OperatingPriceForecast = predicted[index];
    compare(checks[years].lead, forecast.lead, archive.upsideProtected.horizonPrice, `${prefix} operating lead`);
    compare(checks[years].growth, forecast.growth, archive.growthAtReasonablePrice.horizonPrice, `${prefix} growth valuation`);
    const blend = years > 3 && company.healthyGrowth ? forecast.capped : null;
    const working = blend ?? forecast.lead;
    const shownValue: ReportedCompany["horizons"][number] = shown.horizons[index];
    assert.equal(shownValue.years, years);
    assert.equal(shownValue.method, blend !== null ? "equalBlendCappedAt40Pct" : "upsideProtected");
    const ceiling = working * (1 - book.discount) / (1 + book.benchmarkRates[0]) ** years;
    compare(checks[years].workingTarget, working, shownValue.targetUsdPerShare, `${prefix} lookup target`);
    compare(checks[years].workingEntryCeiling, ceiling, shownValue.entryCeilingUsdPerShare, `${prefix} lookup entry ceiling`);
    if (years === 5) onFiveYearShortlist = blend !== null && company.formationPrice <= ceiling;
  }
  assert.equal(onFiveYearShortlist, shown.onFiveYearShortlist, `${company.ticker} shortlist status differs.`);
  shortlisted += Number(onFiveYearShortlist);
}
assert.equal(shortlisted, report.coverage.fiveYearShortlist);
const challengers = sensitivityFile
  ? verifyOperatingChallengers(sensitivityFile, inputs, horizons, settings, book.benchmarkRates[0], book.discount) : undefined;
console.log(JSON.stringify({
  formation: inputs.formation, inputSha256, snapshotSha256: inputs.snapshotSha256,
  screenedIssuers: book.coveredUniverse, pricedIssuers: forecasts.size, fiveYearShortlist: shortlisted,
  byHorizon: checks, ...(challengers ? { challengers } : {}),
}, null, 2));
