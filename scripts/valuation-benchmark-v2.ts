/**
 * Head-to-head benchmark harness comparing operating-nuanced-v2 against
 * operating-peer-universe-v1 (and fixed 10% control) on any dated formation
 * and realized outcome panel (such as the December 31, 2026 maturing cohorts).
 *
 * Usage:
 *   node --experimental-strip-types scripts/valuation-benchmark-v2.ts <panel.json> [--output <receipt.json>]
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  valueNuancedOperatingUniverse,
  type NuancedOperatingInput,
} from "../src/lib/operating-valuation/nuanced-operating-model.ts";

export type BenchmarkObservation = NuancedOperatingInput & {
  ticker: string;
  v1FiveYearTarget: number;
  realizedFiveYearPriceUsd: number;
  realizedDividendsUsd?: number;
};

export type BenchmarkPanel = {
  cohort: string;
  formationDate: string;
  maturityDate: string;
  observations: BenchmarkObservation[];
};

export type ModelScore = {
  matched: number;
  capWeightedMaePp: number;
  equalWeightedMaePp: number;
  capWeightedRmsePp: number;
  capWeightedSignedErrorPp: number;
};

function scoreErrors(errorsPp: Array<{ err: number; weight: number }>): ModelScore {
  const totalWeight = errorsPp.reduce((sum, item) => sum + item.weight, 0);
  assert.ok(errorsPp.length > 0 && totalWeight > 0, "At least one positive-weight matched observation is required.");
  const capWeightedMaePp = errorsPp.reduce((sum, item) => sum + item.weight * Math.abs(item.err), 0) / totalWeight;
  const equalWeightedMaePp = errorsPp.reduce((sum, item) => sum + Math.abs(item.err), 0) / errorsPp.length;
  const capWeightedRmsePp = Math.sqrt(
    errorsPp.reduce((sum, item) => sum + item.weight * item.err ** 2, 0) / totalWeight,
  );
  const capWeightedSignedErrorPp = errorsPp.reduce((sum, item) => sum + item.weight * item.err, 0) / totalWeight;
  return {
    matched: errorsPp.length,
    capWeightedMaePp,
    equalWeightedMaePp,
    capWeightedRmsePp,
    capWeightedSignedErrorPp,
  };
}

export function scoreBenchmarkPanel(panel: BenchmarkPanel) {
  const v2Map = valueNuancedOperatingUniverse(panel.observations);
  const fixed10Errors: Array<{ err: number; weight: number }> = [];
  const v1Errors: Array<{ err: number; weight: number }> = [];
  const v2PriceErrors: Array<{ err: number; weight: number }> = [];
  const v2TotalReturnErrors: Array<{ err: number; weight: number }> = [];
  const rows = [];

  for (const obs of panel.observations) {
    const v2 = v2Map.get(obs.securityId);
    if (!v2 || !(obs.priceUsdPerShare > 0) || !(obs.realizedFiveYearPriceUsd > 0)) continue;
    const scale = 100 / obs.priceUsdPerShare;
    const realizedPriceNorm = obs.realizedFiveYearPriceUsd * scale;
    const realizedTotalNorm = (obs.realizedFiveYearPriceUsd + (obs.realizedDividendsUsd ?? 0)) * scale;

    const fixed10Target = obs.priceUsdPerShare * 1.1 ** 5;
    const v2TotalTarget = v2.fiveYearTarget + v2.presentValueOfDistributions * 1.1 ** 5;

    fixed10Errors.push({ err: fixed10Target * scale - realizedPriceNorm, weight: obs.capitalizationUsd });
    v1Errors.push({ err: obs.v1FiveYearTarget * scale - realizedPriceNorm, weight: obs.capitalizationUsd });
    v2PriceErrors.push({ err: v2.fiveYearTarget * scale - realizedPriceNorm, weight: obs.capitalizationUsd });
    v2TotalReturnErrors.push({ err: v2TotalTarget * scale - realizedTotalNorm, weight: obs.capitalizationUsd });

    rows.push({
      ticker: obs.ticker,
      securityId: obs.securityId,
      formationPriceUsd: obs.priceUsdPerShare,
      realizedFiveYearPriceUsd: obs.realizedFiveYearPriceUsd,
      v1FiveYearTarget: obs.v1FiveYearTarget,
      v2FiveYearTarget: v2.fiveYearTarget,
      v2FairValue: v2.fairValue,
      v2ImpliedIrr: v2.impliedFiveYearIrr,
    });
  }

  return {
    cohort: panel.cohort,
    formationDate: panel.formationDate,
    maturityDate: panel.maturityDate,
    scores: {
      fixed10PriceOnly: scoreErrors(fixed10Errors),
      v1PriceOnly: scoreErrors(v1Errors),
      v2PriceOnly: scoreErrors(v2PriceErrors),
      v2TotalReturn: scoreErrors(v2TotalReturnErrors),
    },
    rows,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { output: { type: "string" } },
  });
  assert.ok(positionals.length === 1, "Usage: valuation-benchmark-v2 <panel.json> [--output <receipt.json>]");
  const panel = JSON.parse(readFileSync(resolve(positionals[0]), "utf8")) as BenchmarkPanel;
  const receipt = scoreBenchmarkPanel(panel);
  const serialized = JSON.stringify(receipt, null, 2) + "\n";
  if (values.output) {
    writeFileSync(resolve(values.output), serialized);
    console.log(`Wrote benchmark receipt for ${panel.cohort} (${receipt.rows.length} matched) to ${values.output}.`);
  } else {
    process.stdout.write(serialized);
  }
}
