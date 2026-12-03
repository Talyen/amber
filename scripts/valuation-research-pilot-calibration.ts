import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { pairedAbsoluteErrorBounds } from "./valuation-research-calibration.ts";
import { annualizePilotWealth, summarizeErrors } from "./valuation-research-outcomes.ts";
import { readPilotReturnArchive } from "./valuation-research-pilot-return-archive.ts";

type CalibrationCase = {
  issuerId: string;
  actual: number | null;
  shareholder: number;
  cashYield: number;
  flat: number;
};
const methods = ["shareholder", "cashYield", "flat"] as const;
const pairs = [["shareholder", "cashYield"], ["shareholder", "flat"], ["cashYield", "flat"]] as const;

export function summarizePilotCalibration(rows: readonly CalibrationCase[]) {
  const observed = rows.filter((row) => row.actual !== null);
  const scores = Object.fromEntries(methods.map((method) => [method, summarizeErrors(
    observed.map((row) => ({ forecast: row[method], actual: row.actual! })),
  )]));
  const comparisons = pairs.map(([first, second]) => ({ first, second,
    ...pairedAbsoluteErrorBounds(rows.map((row) => ({ first: row[first], second: row[second], actual: row.actual }))),
  }));
  return { eligibleSecurities: rows.length, eligibleDistinctIssuers: new Set(rows.map(({ issuerId }) => issuerId)).size,
    observedSecurities: observed.length, observedDistinctIssuers: new Set(observed.map(({ issuerId }) => issuerId)).size,
    unresolvedSecurities: rows.length - observed.length, scores, comparisons };
}

function replayPilotCalibration(root: string, store: string) {
  const { decisions, score, results, originalHoldings, pins } = readPilotReturnArchive(root, store);
  assert.ok(Date.parse(score.forecastExitAt) > Date.parse(score.decisionAt));

  const cases = decisions.flatMap((row) => {
    const result = results.get(row.securityId)!;
    const shareholder = row.forecast?.shareholderIrrPct;
    const cashYield = row.normalizedCashYield?.expectedReturnPct;
    if (shareholder == null || cashYield == null) return [];
    const flat = row.flatTypicalReturnPct;
    assert.ok(row.issuerId && [shareholder, cashYield, flat].every(Number.isFinite));
    const path = result.fromDecision;
    const actual = path.status === "observed" ? annualizePilotWealth(path.gross, score.decisionAt, score.forecastExitAt) : null;
    assert.ok(actual === null || Number.isFinite(actual));
    return [{ issuerId: row.issuerId, lens: row.lens ?? "unclassified", actual, shareholder, cashYield, flat }];
  });
  const commonSample = summarizePilotCalibration(cases);
  for (const method of methods) assert.deepEqual(commonSample.scores[method], score.forecastAccuracy[method]);
  return { schemaVersion: 1, scope: "June 2020 large-cap development pilot.", target: score.forecastAccuracy.target,
    decisionAt: score.decisionAt, forecastExitAt: score.forecastExitAt, originalHoldings, pins,
    method: "Use the frozen common forecast sample. For unresolved wealth, bound the difference between two absolute errors by the gap between those forecasts on that security. Positive differences favor the second forecast.",
    commonSample,
    byFrozenLens: Object.fromEntries([...Map.groupBy(cases, ({ lens }) => lens)].sort(([a], [b]) => a.localeCompare(b))
      .map(([lens, rows]) => [lens, summarizePilotCalibration(rows)])),
  };
}

if (import.meta.main) {
  const [pilot, store, output, ...rest] = process.argv.slice(2);
  assert.ok(pilot && store && output && !rest.length, "Supply the pilot directory, archive object directory, and a new report path.");
  writeFileSync(output, JSON.stringify(replayPilotCalibration(pilot, store), null, 2) + "\n", { flag: "wx" });
}
