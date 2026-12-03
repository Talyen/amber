import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expectedFundamentalPeriodEnd, findOriginalTarget } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { deriveFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { checkpointCatalogShards, checkpointFilings, earliestCheckpointPeriod } from "./valuation-research-sec-checkpoints.ts";

const [archive] = process.argv.slice(2);
assert.ok(archive, "Supply the private valuation archive path.");

const metadata = "research/valuation";
const get = <T>(file: string) => {
  const bytes = readFileSync(file);
  return { data: JSON.parse(bytes.toString("utf8")) as T, digest: sha256(bytes) };
};
type Forecast = ReturnType<typeof deriveFundamentalForecasts>;
type Score = { forecastReceiptSha256: string; collectionPins: { 3: string }; sourcePins: Record<string, string> };
type Receipt = { observedAt: string; results: Record<string, { status: string }> };
const funds = { large: "SPY", mid: "MDY", small: "IJR" } as const;
type Size = keyof typeof funds;
const forecastPairs = {
  "incumbent-minus-persistence": ["forecastCash", "persistenceCash"],
  "incumbent-minus-normalized": ["forecastCash", "normalizedCash"],
  "persistence-minus-normalized": ["persistenceCash", "normalizedCash"],
} as const;
type Coverage = { groups: { date: string; years: number; bySize: Record<Size,
  { withheldReasons: Record<string, number> }>; pooled: { forecasts: number; documentedScopeBreaks: number;
    comparisons: Record<keyof typeof forecastPairs, { fullSampleMaeDifferenceBoundsPctPoints: { lower: number; upper: number } }> } }[] };
type Registration = { formationCutoff: { date: string; closeAt: string }; thirdYearAvailabilityThrough: string };
const baseline = get<Coverage>(join(metadata, "operating-size-cash-filing-coverage.json"));
const june = "operating-size-horizons-2020q2";
const expanded = "operating-size-horizons-2023q3-expanded";
const septemberLarge = "largecap-operating-2023q3";
const registration = (name: string) => get<Registration>(join(metadata, `${name}-registration.json`)).data;
const earlier = registration(june);
const later = registration(expanded);
const graceThrough = new Date(Date.parse(later.formationCutoff.closeAt) - 1).toISOString();
assert.ok(earlier.thirdYearAvailabilityThrough < graceThrough.slice(0, 10) && Date.parse(graceThrough) < Date.parse(later.formationCutoff.closeAt));
const fundScore = (study: string) => get<{ cohortScores: Record<string, { scoreSha256: string }> }>(join(metadata, `${study}-score.json`));
const earlierScores = fundScore(june);
const laterScores = fundScore(expanded);
const laterLarge = get<{ offlineReplayScoreSha256: string }>(join(metadata, `${septemberLarge}-score.json`));

function checkSize(studyRoot: string, freeze: string, outcomes: string, scoreSha256: string, date: string, size: Size, grace?: string) {
  const score = get<Score>(join(studyRoot, outcomes, "score.json"));
  assert.equal(score.digest, scoreSha256);
  const receipt = get<Receipt>(join(studyRoot, outcomes, "year-3", "receipts.json"));
  assert.equal(receipt.digest, score.data.collectionPins[3]);
  const forecastReceipt = get<{ forecastSha256: string }>(join(studyRoot, freeze, "receipt.json"));
  assert.equal(forecastReceipt.digest, score.data.forecastReceiptSha256);
  const forecast = get<Forecast>(join(studyRoot, freeze, "fundamental-forecasts.json"));
  assert.equal(forecast.digest, forecastReceipt.data.forecastSha256);
  assert.equal(forecast.data.decisionDate, date);
  const waiting = forecast.data.rows.filter(({ issuerId, anchor, paths }) => {
    const path = paths.find(({ horizon }) => horizon === 3);
    return issuerId && (anchor?.revenuePerShare ?? 0) > 0 && path &&
      [path.forecastCash, path.persistenceCash, path.normalizedCash].every(Number.isFinite) &&
      receipt.data.results[issuerId]?.status === "waiting-filing";
  });
  const recorded = baseline.data.groups.find((group) => group.date === date && group.years === 3)?.bySize[size];
  assert.ok(recorded);
  assert.equal(waiting.length, recorded.withheldReasons["waiting-filing"] ?? 0);
  const source = (name: string) => {
    const endpoint = `/submissions/${name}`;
    const expected = score.data.sourcePins[endpoint];
    if (!expected) return null;
    const bytes = gunzipSync(readFileSync(join(studyRoot, outcomes, "outcome-objects", `${sha256(endpoint)}.gz`)));
    assert.equal(sha256(bytes), expected);
    return { name, bytes };
  };
  const catalogStatus = (row: Forecast["rows"][number], cutoff: string) => {
    assert.ok(row.issuerId && row.anchor);
    const issuer = row.issuerId;
    const earliest = earliestCheckpointPeriod(row.anchor.periodEnd, 3);
    const root = source(`CIK${issuer}.json`);
    assert.ok(root);
    const shards = checkpointCatalogShards(issuer, root.bytes, earliest, cutoff).map(source);
    if (!shards.every((shard) => shard !== null)) return null;
    const filings = checkpointFilings(issuer, [root, ...shards], earliest, cutoff);
    const expectedEnd = expectedFundamentalPeriodEnd(row.anchor.periodEnd, 3);
    const target = findOriginalTarget(filings, date, expectedEnd, row.anchor.fiscalPeriod);
    const near = filings.some(({ periodEnd }) => Math.abs(Date.parse(periodEnd) - Date.parse(expectedEnd)) <= 90 * 86_400_000);
    return { target, near };
  };
  const original = waiting.map((row) => catalogStatus(row, receipt.data.observedAt));
  assert.ok(original.every((result) => result && !result.target));
  const extension = grace ? waiting.map((row) => catalogStatus(row, grace)) : null;
  const neighbors = waiting.filter((_, index) => original[index]?.near || (extension?.[index]?.near ?? false));
  const nearbyForecastGap = Object.fromEntries(Object.entries(forecastPairs).map(([pair, [first, second]]) => [pair,
    neighbors.reduce((sum, { anchor, paths }) => {
      const path = paths.find(({ horizon }) => horizon === 3)!;
      return sum + 100 * Math.abs(path[first]! - path[second]!) / anchor!.revenuePerShare!;
    }, 0)]));
  return { size, forecastSha256: forecast.digest, collectionSha256: receipt.digest, waiting: waiting.length,
    nearbyPeriodicReport: neighbors.length, nearbyForecastGap,
    ...(extension ? { graceSourceGaps: extension.filter((result) => !result).length,
      targetsFoundDuringGrace: extension.filter((result) => result?.target).length } : {}) };
}

function maximumEffect(date: string, groups: ReturnType<typeof checkSize>[]) {
  const recorded = baseline.data.groups.find((group) => group.date === date && group.years === 3)!.pooled;
  const sampleSize = recorded.forecasts - recorded.documentedScopeBreaks;
  return Object.fromEntries(Object.entries(recorded.comparisons).map(([pair, { fullSampleMaeDifferenceBoundsPctPoints: bounds }]) => {
    // Resolving a missing outcome can at most remove twice its forecast gap from one endpoint.
    const movement = 2 * groups.reduce((sum, group) => sum + group.nearbyForecastGap[pair], 0) / sampleSize;
    return [pair, { maximumEndpointMovementPctPoints: movement, wouldAllowDeterminateDirection:
      bounds.lower + movement > 0 || bounds.upper - movement < 0 }];
  }));
}

const june2020 = (["large", "mid", "small"] as const).map((size) => {
  const fund = funds[size];
  return checkSize(join(archive, june), `${fund}-freeze`, `${fund}-outcomes`,
    earlierScores.data.cohortScores[fund].scoreSha256, earlier.formationCutoff.date, size, graceThrough);
});
const september2023 = [checkSize(join(archive, "fundamentals-spy-2023q3"), "retro-freeze", "outcomes",
  laterLarge.data.offlineReplayScoreSha256, later.formationCutoff.date, "large"), ...(["mid", "small"] as const).map((size) => {
  const fund = funds[size];
  return checkSize(join(archive, expanded), `${fund}-freeze`, `${fund}-outcomes`, laterScores.data.cohortScores[fund].scoreSha256,
    later.formationCutoff.date, size);
})];
console.log(JSON.stringify({ schemaVersion: 1, filingCoverageSha256: baseline.digest,
  scope: "Original SEC submission metadata only. Nearby periodic reports have period ends within 90 days of the target; their form and reporting context may differ.",
  formationDates: [earlier.formationCutoff.date, later.formationCutoff.date],
  originalAvailabilityThrough: [earlier.thirdYearAvailabilityThrough, later.thirdYearAvailabilityThrough],
  juneGraceThrough: graceThrough, nextFormationClose: later.formationCutoff.closeAt,
  june2020, september2023,
  hypotheticalNearbyReports: { june2020: maximumEffect(earlier.formationCutoff.date, june2020),
    september2023: maximumEffect(later.formationCutoff.date, september2023) } }, null, 2));
