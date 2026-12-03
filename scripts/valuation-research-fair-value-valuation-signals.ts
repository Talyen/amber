import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { joinSignal, loadSignalPackets, scoreSignal, type SignalRegistration } from "./valuation-research-fair-value-signal-score.ts";

const [cashDirectory, profitDirectory, ...priceInputs] = process.argv.slice(2);
assert.ok(cashDirectory && profitDirectory, "Supply cash-yield and profit-growth packet directories followed by the seven price-window inputs.");
const registrationBytes = readFileSync(new URL("../research/valuation/fair-value-valuation-signals-registration.json", import.meta.url));
const registration = JSON.parse(registrationBytes.toString()) as {
  schemaVersion: number;
  cashYield: SignalRegistration;
  profitGrowth: SignalRegistration;
};
assert.equal(registration.schemaVersion, 1);
const cashPackets = loadSignalPackets(cashDirectory, registration.cashYield);
const profitPackets = loadSignalPackets(profitDirectory, registration.profitGrowth);
const windows = readDevelopmentPriceWindows(priceInputs);

const formations = windows.map((window, index) => {
  const cash = joinSignal(window, cashPackets[index]);
  const profit = joinSignal(window, profitPackets[index]);
  const both = cash.map((estimate, i) => {
    const other = profit[i];
    return estimate === null || other === null ? null :
      { anchor4: (estimate.anchor4 + other.anchor4) / 2, anchor8: (estimate.anchor8 + other.anchor8) / 2 };
  });
  const { formation, through, horizon } = window;
  return { formation, through, horizon,
    standalone: { cashYield: scoreSignal(window, cash), profitGrowth: scoreSignal(window, profit) },
    common: {
      cashYield: scoreSignal(window, cash.map((estimate, i) => both[i] ? estimate : null)),
      profitGrowth: scoreSignal(window, profit.map((estimate, i) => both[i] ? estimate : null)),
      equalBlend: scoreSignal(window, both),
    } };
});

const equalFormationSummary = Object.fromEntries((["cashYield", "profitGrowth", "equalBlend"] as const).map((signal) => {
  const summary = [400, 800].map((annualPriceGrowthBps) => {
    const values = formations.map((formation) => {
      const { fixedGrowthMaePp, adjustedGrowthMaePp, adjustedMinusFixedBoundsPp } =
        formation.common[signal].find((item) => item.annualPriceGrowthBps === annualPriceGrowthBps)!.atLeast100B;
      assert.ok(fixedGrowthMaePp !== null && adjustedGrowthMaePp !== null && adjustedMinusFixedBoundsPp,
        "Every selected development window requires forecast and price comparisons.");
      return { difference: adjustedGrowthMaePp - fixedGrowthMaePp, ...adjustedMinusFixedBoundsPp };
    });
    const average = (key: "difference" | "lower" | "upper") => values.reduce((sum, item) => sum + item[key], 0) / values.length;
    return { annualPriceGrowthBps, formations: values.length, improvedFormations: values.filter((item) => item.difference < 0).length,
      equalFormationMeanDifferencePp: average("difference"),
      equalFormationBoundsPp: { lower: average("lower"), upper: average("upper") } };
  });
  return [signal, summary];
}));
console.log(JSON.stringify({ role: "development-valuation-signal-comparison", registrationSha256: sha256(registrationBytes),
  primary: { formationMinimumCapUsd: 100_000_000_000, sample: "common cash and profit signal forecasts", equalFormationSummary },
  formations }, null, 2));
