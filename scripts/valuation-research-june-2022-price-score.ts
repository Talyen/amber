import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import { scoreSignal } from "./valuation-research-fair-value-signal-score.ts";
import { scoreFutureFairValue } from "./valuation-research-future-fair-value.ts";

const [forecast, action, marks, marksSha, sources, option, ...extra] = process.argv.slice(2);
assert.ok(forecast && action && marks && marksSha && sources && !extra.length && (!option || option === "--expanded-june-2022"),
  "Supply the frozen June 2022 forecast, action archive, verified marks, marks digest and source directory.");
const expanded = option === "--expanded-june-2022";
const enrollmentPath = expanded ? "fair-value-june-2022-expanded-forecast-freeze.json" : "fair-value-june-2022-forecast-freeze.json";
const enrollment = readFileSync(new URL(`../research/valuation/${enrollmentPath}`, import.meta.url));
const freeze = JSON.parse(enrollment.toString()) as { forecastSha256: string; selectedIssuers: number; atLeast100B: number };
assert.equal(sha256(readFileSync(forecast)), freeze.forecastSha256);
const qualified = readQualifiedThreeYear(forecast, action, marks, marksSha, sources, expanded);
assert.equal(qualified.formation, "2022-06-30");
assert.equal(qualified.through, "2025-06-30");
assert.equal(qualified.observations.length, freeze.selectedIssuers);

const summarize = (observations: typeof qualified.observations) => {
  const threeYear = scoreFutureFairValue(observations).find(({ horizon }) => horizon === 3)!;
  const [coverage] = threeYear.formations;
  assert.ok(coverage);
  return { eligibleIssuers: coverage.eligible, matchedIssuers: coverage.paired,
    eligibleCapUsd: coverage.eligibleMarketCap, matchedCapShare: coverage.matchedMarketCap / coverage.eligibleMarketCap,
    intrinsicMaePp: threeYear.incumbentMaePp, flatMaePp: threeYear.unchangedPriceMaePp, marketAnchorMaePp: threeYear.candidateMaePp,
    missingPriceBounds: boundFairValueErrorDifferences(observations, 3) };
};
const largestCompanies = qualified.observations.filter(({ marketCap }) => marketCap >= 100_000_000_000);
assert.equal(largestCompanies.length, freeze.atLeast100B);
const largest = largestCompanies.reduce((a, b) => a.marketCap >= b.marketCap ? a : b);
const fixedGrowth = (observations: typeof qualified.observations) => scoreSignal({ ...qualified, observations, horizon: 3 },
  observations.map((row) => row.candidate[3] === null || row.incumbent[3] === null ? null :
    { anchor4: row.candidate[3], anchor8: row.candidate[3] })).map(({ annualPriceGrowthBps, overall }) => ({
  annualPriceGrowthBps, fixedGrowthMaePp: overall.fixedGrowthMaePp, marketAnchorMaePp: overall.adjustedGrowthMaePp,
  marketAnchorMinusFixedBoundsPp: overall.adjustedMinusFixedBoundsPp,
}));
const { observations, ...evidence } = qualified;
const primary = { ...summarize(largestCompanies), fixedGrowth: fixedGrowth(largestCompanies) };
const excludeLargest = largestCompanies.filter((row) => row.issuerId !== largest.issuerId);
console.log(JSON.stringify({ role: "development-selected-three-year-price-comparison", forecastFreezeSha256: sha256(enrollment), ...evidence,
  overall: { ...summarize(observations), fixedGrowth: fixedGrowth(observations) },
  atLeast100B: primary,
  concentration: { largestIssuerShareOfAtLeast100BCap: largest.marketCap / primary.eligibleCapUsd,
    remainingAtLeast100B: { ...summarize(excludeLargest), fixedGrowth: fixedGrowth(excludeLargest) } },
  limitation: "Selected historical development forecasts and overlapping dates. The matched sample does not establish expected accuracy across the market or independent validation." }, null, 2));
