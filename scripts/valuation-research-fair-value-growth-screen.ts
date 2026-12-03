import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import { readVerifiedFiveYear } from "./valuation-research-fair-value-verified-history.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import type { FairValueHorizon, FairValueObservation } from "./valuation-research-future-fair-value.ts";

type Window = { formation: string; through: string; horizon: FairValueHorizon; observations: FairValueObservation[] };
type Range = { from: number; through: number; step: number };
type Setting = { annualPriceGrowthBps: number; companyGrowthWeightBps: number };

const range = ({ from, through, step }: Range) => {
  assert.ok([from, through, step].every(Number.isSafeInteger) && step > 0 && from <= through);
  return Array.from({ length: Math.floor((through - from) / step) + 1 }, (_, index) => from + index * step);
};
const average = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;
const valid = (price: number | null | undefined): price is number =>
  typeof price === "number" && Number.isFinite(price) && price >= 0;

export function screenGrowth(windows: Window[], minimumCap: number, fixedGrowth: number[], grid: {
  annualPriceGrowthBps: Range; companyGrowthWeightBps: Range;
}) {
  assert.ok(windows.length >= 2, "A formation comparison requires at least two cohorts.");
  const samples = windows.map(({ formation, through, horizon, observations }) => {
    const eligible = observations.filter((row) => row.profitableOperator && row.marketCap >= minimumCap);
    const paired = eligible.flatMap((row) => {
      const actual = row.observed[horizon], anchored = row.candidate[horizon], incumbent = row.incumbent[horizon];
      if (!valid(actual) || !valid(anchored) || !valid(incumbent)) return [];
      assert.ok(row.formationClose > 0 && row.marketCap > 0);
      return [{ actual: 100 * actual / row.formationClose, anchored: 100 * anchored / row.formationClose,
        incumbent: 100 * incumbent / row.formationClose, cap: row.marketCap }];
    });
    const matchedCap = paired.reduce((sum, row) => sum + row.cap, 0);
    assert.ok(matchedCap > 0, `No matched development prices in ${formation}.`);
    return { formation, through, horizon, eligible, paired, matchedCap };
  });
  const evaluate = ({ annualPriceGrowthBps, companyGrowthWeightBps }: Setting) => samples.map(({ horizon, paired, matchedCap }) => {
    const price = 100 * (1 + annualPriceGrowthBps / 10_000) ** horizon;
    const weight = companyGrowthWeightBps / 10_000;
    return paired.reduce((sum, row) => sum + Math.abs(price * (1 - weight) + row.anchored * weight - row.actual) * row.cap, 0) / matchedCap;
  });
  const anchored = evaluate({ annualPriceGrowthBps: 0, companyGrowthWeightBps: 10_000 });
  const growth = fixedGrowth.map((annualPriceGrowthBps) => ({ annualPriceGrowthBps,
    errors: evaluate({ annualPriceGrowthBps, companyGrowthWeightBps: 0 }) }));

  const settings = range(grid.annualPriceGrowthBps).flatMap((annualPriceGrowthBps) =>
    range(grid.companyGrowthWeightBps).map((companyGrowthWeightBps) => ({ annualPriceGrowthBps, companyGrowthWeightBps })));
  const candidates = settings.map((setting) => ({ ...setting, errors: evaluate(setting) }));
  const winAll = candidates.filter(({ errors }) => errors.every((error, index) => error < anchored[index] - 1e-10));
  const best = (indexes: number[]) => candidates.reduce((winning, candidate) => {
    const difference = average(indexes.map((index) => candidate.errors[index] - winning.errors[index]));
    return difference < -1e-10 ? candidate : winning;
  });
  const indexes = samples.map((_, index) => index);
  return {
    formations: samples.map(({ formation, through, horizon, eligible, paired, matchedCap }, index) => ({
      formation, through, horizon, eligibleIssuers: eligible.length, matchedIssuers: paired.length,
      matchedCapShare: matchedCap / eligible.reduce((sum, row) => sum + row.marketCap, 0),
      incumbentMaePp: paired.reduce((sum, row) => sum + Math.abs(row.incumbent - row.actual) * row.cap, 0) / matchedCap,
      anchoredMaePp: anchored[index],
      fixedGrowth: growth.map(({ annualPriceGrowthBps, errors }) => {
        const growthFactor = (1 + annualPriceGrowthBps / 10_000) ** horizon;
        const bounds = boundFairValueErrorDifferences(eligible.map((row) => ({ ...row, incumbent: {
          ...row.incumbent, [horizon]: valid(row.incumbent[horizon]) ? row.formationClose * growthFactor : null,
        } })), horizon);
        return { annualPriceGrowthBps, maePp: errors[index], anchoredMinusControlBoundsPp: bounds.anchoredMinusIncumbentPp };
      }),
    })),
    testedSettings: settings.length,
    improvingEveryFormation: winAll.length,
    equalFormationBest: best(indexes),
    bestWhenLeavingOutFormation: indexes.map((heldOut) => {
      const { errors, ...setting } = best(indexes.filter((index) => index !== heldOut));
      return { formation: samples[heldOut].formation, ...setting, heldOutMaePp: errors[heldOut],
        heldOutDifferenceFromAnchoredPp: errors[heldOut] - anchored[heldOut] };
    }),
  };
}

export function readDevelopmentPriceWindows(args: string[]) {
  const [june, action, september, septemberMarks, march, marchMarks, sources, ...extra] = args;
  assert.ok(june && action && september && septemberMarks && march && marchMarks && sources && !extra.length,
    "Supply June 2020 forecasts, action object, September 2020 forecasts and marks, March 2021 forecasts and marks, and source objects.");
  const receipt = JSON.parse(readFileSync(new URL("../research/valuation/fair-value-cross-formation-score.json", import.meta.url), "utf8")) as {
    cohorts: Record<string, { score: { marksSha256: string } }>;
  };
  const juneEvidence = readVerifiedFiveYear(june, action);
  const septemberEvidence = readQualifiedThreeYear(september, action, septemberMarks,
    receipt.cohorts["2020q3"].score.marksSha256, sources);
  const marchEvidence = readQualifiedThreeYear(march, action, marchMarks,
    receipt.cohorts["2021q1"].score.marksSha256, sources);
  return [{ ...juneEvidence, horizon: 5 as const }, { ...septemberEvidence, horizon: 3 as const }, { ...marchEvidence, horizon: 3 as const }];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const registrationBytes = readFileSync(new URL("../research/valuation/fair-value-growth-screen-registration.json", import.meta.url));
  const registration = JSON.parse(registrationBytes.toString("utf8")) as {
    schemaVersion: number;
    windows: Pick<Window, "formation" | "through" | "horizon">[];
    primarySliceMinimumCap: number; fixedAnnualPriceGrowthBps: number[];
    grid: Parameters<typeof screenGrowth>[3];
  };
  assert.equal(registration.schemaVersion, 1);
  const start = performance.now();
  const windows = readDevelopmentPriceWindows(process.argv.slice(2));
  assert.deepEqual(windows.map(({ formation, through, horizon }) => ({ formation, through, horizon })), registration.windows);
  const loaded = performance.now();
  const overall = screenGrowth(windows, 0, registration.fixedAnnualPriceGrowthBps, registration.grid);
  const atLeast100B = screenGrowth(windows, registration.primarySliceMinimumCap, registration.fixedAnnualPriceGrowthBps, registration.grid);
  console.error(`Qualified data loaded in ${Math.round(loaded - start)}ms. Both grids scored in ${Math.round(performance.now() - loaded)}ms.`);
  console.log(JSON.stringify({ role: "development-growth-screen", registrationSha256: sha256(registrationBytes), overall, atLeast100B }, null, 2));
}
