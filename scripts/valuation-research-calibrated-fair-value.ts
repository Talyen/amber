import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import { fairValueHorizons, type FairValueHorizon, type FairValueObservation, type FutureFairValues } from "./valuation-research-future-fair-value.ts";

const minimumCap = 100_000_000_000;
const model = { annualGrowth: 0.10, valuationWeight: 0.10, growthWeight: 0, earlyGrowthWeight: 0 };
const positive = (value: number | null | undefined): value is number =>
  value != null && Number.isFinite(value) && value > 0;
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

type Settings = typeof model;
type Row = Pick<FairValueObservation, "issuerId" | "marketCap" | "formationClose" | "incumbent" | "candidate">;
type Signal = { cap: number; annualGrowth: number; earlyGrowth: number; intrinsicPremium: number };

function buildSignals(roster: Row[], horizon: FairValueHorizon) {
  const entries = roster.flatMap((row): [string, Signal][] => {
    const atHorizon = row.candidate[horizon];
    const atThree = row.candidate[3];
    const intrinsic = row.incumbent[3];
    if (row.marketCap < minimumCap || !positive(row.marketCap) || !positive(row.formationClose) ||
        !positive(atHorizon) || !positive(atThree) || !positive(intrinsic)) return [];
    return [[row.issuerId, { cap: row.marketCap, annualGrowth: Math.log(atHorizon / row.formationClose) / horizon,
      earlyGrowth: Math.log(atThree / row.formationClose) / 3, intrinsicPremium: Math.log(intrinsic / atThree) }]];
  });
  const cap = entries.reduce((sum, [, row]) => sum + row.cap, 0);
  assert.ok(cap > 0 && new Set(entries.map(([id]) => id)).size === entries.length);
  const center = (key: Exclude<keyof Signal, "cap">) => entries.reduce((sum, [, row]) => sum + row.cap * row[key], 0) / cap;
  const annualGrowth = center("annualGrowth");
  const earlyGrowth = center("earlyGrowth");
  const intrinsicPremium = center("intrinsicPremium");
  return new Map(entries.map(([id, row]) => [id, { cap: row.cap, annualGrowth: row.annualGrowth - annualGrowth,
    earlyGrowth: row.earlyGrowth - earlyGrowth, intrinsicPremium: row.intrinsicPremium - intrinsicPremium }]));
}

function priceFactor(signal: Signal, horizon: FairValueHorizon, settings: Settings) {
  const { annualGrowth, valuationWeight, growthWeight, earlyGrowthWeight } = settings;
  const companyGrowth = (1 - earlyGrowthWeight) * signal.annualGrowth + earlyGrowthWeight * signal.earlyGrowth;
  return (1 + annualGrowth) ** horizon * Math.exp(valuationWeight * signal.intrinsicPremium + growthWeight * horizon * companyGrowth);
}

function freeze(path: string) {
  const bytes = readFileSync(path);
  const receipt = JSON.parse(readFileSync(new URL("../research/valuation/fair-value-september-2023-price-freeze.json", import.meta.url), "utf8"));
  const input = JSON.parse(bytes.toString()) as {
    formation: string; roster: Omit<Row, "incumbent" | "candidate">[];
    variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: (number | null)[][] }[];
    marketAnchoredEstimates: (number | null)[][];
  };
  assert.equal(sha256(bytes), receipt.forecastSha256);
  const [base] = input.variants;
  assert.deepEqual([base.growthOffsetPp, base.marginOffsetPp], [0, 0]);
  const values = ([three, five, seven]: (number | null)[]): FutureFairValues => ({ 3: three, 5: five, 7: seven });
  const roster = input.roster.map((row, i) => ({
    ...row, incumbent: values(base.estimates[i]), candidate: values(input.marketAnchoredEstimates[i]),
  }));
  const byHorizon = fairValueHorizons.map((horizon) => ({ horizon, signals: buildSignals(roster, horizon) }));
  const forecasts = roster.filter(({ marketCap }) => marketCap >= minimumCap).map((row) => {
    const prices = byHorizon.map(({ horizon, signals }) => {
      const signal = signals.get(row.issuerId);
      return signal ? row.formationClose * priceFactor(signal, horizon, model) : null;
    });
    return { issuerId: row.issuerId, formationClose: row.formationClose, marketCap: row.marketCap, fairValue: values(prices) };
  });
  assert.equal(forecasts.length, receipt.atLeast100B);
  assert.ok(forecasts.every(({ fairValue }) => fairValueHorizons.every((horizon) => positive(fairValue[horizon]))));
  return { role: "development-calibrated-model-forecasts", formation: input.formation,
    formationForecastSha256: sha256(bytes), model, forecasts };
}

function screen(earlier: string, june2022: string) {
  const prior = ["june-forecast.json", "actions", "2020q3-forecast.json", "2020q3-marks.json", "2021q1-forecast.json",
    "2021q1-marks.json", "objects"].map((name) => join(earlier, name));
  const marks = join(june2022, "marks.json");
  const windows = [...readDevelopmentPriceWindows(prior), { ...readQualifiedThreeYear(
    join(june2022, "forecast.json"), join(june2022, "actions"), marks, sha256(readFileSync(marks)), join(june2022, "market"), true),
  horizon: 3 as const }];
  const samples = windows.map(({ horizon, formation, through, observations }) => {
    const eligible = observations.filter(({ profitableOperator, marketCap }) => profitableOperator && marketCap >= minimumCap);
    const signals = buildSignals(eligible, horizon);
    const paired = eligible.flatMap((row) => {
      const actual = row.observed[horizon];
      const signal = signals.get(row.issuerId);
      const intrinsic = row.incumbent[horizon];
      const anchored = row.candidate[horizon];
      if (actual == null || !signal || intrinsic == null || anchored == null) return [];
      return [{ ...signal, actual: actual / row.formationClose, intrinsic: intrinsic / row.formationClose, anchored: anchored / row.formationClose }];
    });
    const largest = eligible.reduce((a, b) => a.marketCap >= b.marketCap ? a : b).marketCap;
    assert.ok(paired.length > 1);
    return { formation, through, horizon, paired, withoutLargest: paired.filter(({ cap }) => cap !== largest),
      eligibleIssuers: eligible.length, matchedCapShare: paired.reduce((sum, row) => sum + row.cap, 0) /
        eligible.reduce((sum, row) => sum + row.marketCap, 0) };
  });
  type Price = (row: (typeof samples)[number]["paired"][number], horizon: FairValueHorizon) => number;
  const capAverage = (rows: (typeof samples)[number]["paired"], value: (row: (typeof rows)[number]) => number) =>
    rows.reduce((sum, row) => sum + row.cap * value(row), 0) / rows.reduce((sum, row) => sum + row.cap, 0);
  const error = (price: Price) => samples.map(({ horizon, paired, withoutLargest }) => {
    const residual = (row: (typeof paired)[number]) => 100 * (price(row, horizon) - row.actual);
    return { mae: capAverage(paired, (row) => Math.abs(residual(row))),
      withoutLargestMae: capAverage(withoutLargest, (row) => Math.abs(residual(row))),
      signedMeanError: capAverage(paired, residual),
      rmse: Math.sqrt(capAverage(paired, (row) => residual(row) ** 2)) };
  });
  const forSettings = (settings: Settings): Price => (row, horizon) => priceFactor(row, horizon, settings);
  const methods = { intrinsic: error((row) => row.intrinsic), marketAnchored: error((row) => row.anchored),
    fixed8: error((_row, h) => 1.08 ** h), fixed10: error((_row, h) => 1.10 ** h), calibrated: error(forSettings(model)) };

  type GridResult = { settings: Settings; mae: number[]; meanMae: number };
  const grid: GridResult[] = [];
  for (let base = 400; base <= 1600; base += 25) {
    for (let valuation = -25; valuation <= 25; valuation += 5) {
      for (let growth = 0; growth <= 100; growth += 25) {
        for (const earlyGrowthWeight of growth === 0 ? [0] : [0, 0.5, 1]) {
          const settings = { annualGrowth: base / 10_000, valuationWeight: valuation / 100, growthWeight: growth / 100, earlyGrowthWeight };
          const mae = error(forSettings(settings)).map((row) => row.mae);
          grid.push({ settings, mae, meanMae: mean(mae) });
        }
      }
    }
  }
  const best = (keep: (row: GridResult) => boolean) =>
    grid.filter(keep).reduce((best, row) => row.meanMae < best.meanMae ? row : best);
  const equalDate = Object.fromEntries(Object.entries(methods).map(([key, scores]) => [key, {
    mae: mean(scores.map((row) => row.mae)), withoutLargestMae: mean(scores.map((row) => row.withoutLargestMae)),
    signedMeanError: mean(scores.map((row) => row.signedMeanError)), rmse: mean(scores.map((row) => row.rmse)),
  }]));
  return { role: "development-calibrated-fair-value-screen", minimumCap, model, testedSettings: grid.length, equalDate,
    bestInSample: best(() => true), bestFixedGrowthInSample: best(({ settings }) => !settings.valuationWeight && !settings.growthWeight),
    formations: samples.map(({ formation, through, horizon, eligibleIssuers, matchedCapShare, paired }, i) => ({
      formation, through, horizon, eligibleIssuers, matchedCapShare, matchedIssuers: paired.length,
      scores: Object.fromEntries(Object.entries(methods).map(([key, scores]) => [key, scores[i]])),
    })),
    limitation: "The model was chosen using overlapping development windows. Forecast growth is nominal and excludes intervening dividends. Errors use realized split-adjusted prices as a proxy. No verified seven-year result." };
}

const [first, second, ...extra] = process.argv.slice(2);
assert.ok(first && second && !extra.length, "Supply the earlier and June 2022 evidence directories, or --freeze and the September 2023 formation forecast.");
console.log(JSON.stringify(first === "--freeze" ? freeze(second) : screen(first, second), null, 2));
