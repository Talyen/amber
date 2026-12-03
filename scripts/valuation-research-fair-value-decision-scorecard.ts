import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { scoreSignal } from "./valuation-research-fair-value-signal-score.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import { scoreFutureFairValue } from "./valuation-research-future-fair-value.ts";

const [earlier, june2022, option, ...extra] = process.argv.slice(2);
assert.ok(earlier && june2022 && !extra.length && (!option || option === "--expanded-june-2022"),
  "Supply the restored earlier and June 2022 evidence directories.");
const prior = ["june-forecast.json", "actions", "2020q3-forecast.json", "2020q3-marks.json", "2021q1-forecast.json",
  "2021q1-marks.json", "objects"].map((name) => join(earlier, name));
const marks = join(june2022, "marks.json");
const windows = [...readDevelopmentPriceWindows(prior), { ...readQualifiedThreeYear(
  join(june2022, "forecast.json"), join(june2022, "actions"), marks, sha256(readFileSync(marks)), join(june2022, "market"),
  option === "--expanded-june-2022"), horizon: 3 as const }];

function scores(window: (typeof windows)[number], observations: typeof window.observations) {
  const { horizon } = window;
  const price = scoreFutureFairValue(observations).find((row) => row.horizon === horizon);
  assert.ok(price);
  const fixed = scoreSignal({ ...window, observations }, observations.map((row) => {
    const candidate = row.candidate[horizon];
    return candidate === null || row.incumbent[horizon] === null ? null : { anchor4: candidate, anchor8: candidate };
  }));
  const maePp = { intrinsic: price.incumbentMaePp, flat: price.unchangedPriceMaePp, anchored: price.candidateMaePp,
    fixed4: fixed[0].overall.fixedGrowthMaePp, fixed8: fixed[1].overall.fixedGrowthMaePp };
  const { paired, matchedMarketCap, eligibleMarketCap } = price.formations[0];
  return { matchedIssuers: paired, matchedCapShare: matchedMarketCap / eligibleMarketCap, maePp,
    anchoredMinusFixedBoundsPp: { fixed4: fixed[0].overall.adjustedMinusFixedBoundsPp, fixed8: fixed[1].overall.adjustedMinusFixedBoundsPp } };
}

const formations = windows.map((window) => {
  const eligible = window.observations.filter((row) => row.marketCap >= 100_000_000_000);
  const largest = eligible.reduce((a, b) => a.marketCap >= b.marketCap ? a : b);
  const { formation, through, horizon } = window;
  return { formation, through, horizon, eligibleIssuers: eligible.length,
    largestEligibleIssuerCapShare: largest.marketCap / eligible.reduce((sum, row) => sum + row.marketCap, 0),
    primary: scores(window, eligible), largestIssuerSensitivity: scores(window, eligible.filter((row) => row.issuerId !== largest.issuerId)) };
});

function average(sample: typeof formations, group: "primary" | "largestIssuerSensitivity") {
  const methods = ["intrinsic", "flat", "anchored", "fixed4", "fixed8"] as const;
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const maePp = Object.fromEntries(methods.map((method) => [method, mean(sample.map((row) => {
    const error = row[group].maePp[method];
    assert.ok(error !== null);
    return error;
  }))]));
  const anchoredMinusFixedBoundsPp = Object.fromEntries((["fixed4", "fixed8"] as const).map((method) => {
    const bounds = sample.map((row) => {
      const value = row[group].anchoredMinusFixedBoundsPp[method];
      assert.ok(value);
      return value;
    });
    return [method, { lower: mean(bounds.map((row) => row.lower)), upper: mean(bounds.map((row) => row.upper)) }];
  }));
  return { formations: sample.length, maePp, anchoredMinusFixedBoundsPp };
}

console.log(JSON.stringify({ schemaVersion: 1, role: "development-fair-value-decision-scorecard", formationMinimumCapUsd: 100_000_000_000,
  allQualifiedFormations: average(formations, "primary"),
  largestIssuerSensitivity: average(formations, "largestIssuerSensitivity"),
  byHorizon: Object.fromEntries([3, 5].map((horizon) => [horizon, average(formations.filter((row) => row.horizon === horizon), "primary")])),
  verifiedSevenYearFormations: 0, formations,
  limitation: "The four windows overlap and have different issuer coverage. The largest-issuer sensitivity preserves the main capitalization-weighted comparison. These are development results. A published model still needs separately qualified and independent evidence." }, null, 2));
