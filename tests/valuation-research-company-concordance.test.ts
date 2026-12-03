import assert from "node:assert/strict";
import { test } from "node:test";
import { compareCompanyConcordance, measureCompanyConcordance } from "../scripts/valuation-research-company-concordance.ts";

const methods = ["upsideProtected", "marketCapitalization"] as const;
const estimates = [1.32, 1.12, 1.32, 1.22, 1.12];
const formation = { formation: "2020-09-30", terminal: "2023-09-29", indexRatio: 1,
  rows: [1.4, 1.25, null, null, null].map((actual, i) => ({ id: String(i), weight: 100 - 10 * i, actual,
    forecasts: { upsideProtected: estimates[i], growthAtReasonablePrice: 1,
      equalBlendCappedAt40Pct: 1, fixed8: 1, fixed10: 1 } })) };

test("paired ranking bounds match every possible completion of unresolved prices, including ties", () => {
  const score = measureCompanyConcordance(formation, methods, 0.20);
  const measured = score.methods.upsideProtected;
  assert.equal(score.winners, 1); // Exactly 125% of the index path is a nonwinner.
  assert.equal(measured.pairAgreement, 1);
  const resolved = Array.from({ length: 8 }, (_, mask) => {
    const complete = { ...formation, rows: formation.rows.map((row, i) =>
      row.actual === null ? { ...row, actual: mask & (1 << (i - 2)) ? 1.4 : 1 } : row) };
    return measureCompanyConcordance(complete, methods, 0.20).methods.upsideProtected.pairedGapVsSize!;
  });
  const actual = measured.allOutcomeGapBoundsVsSize!;
  assert.ok(Math.abs(actual[0] - Math.min(...resolved)) < 1e-12);
  assert.ok(Math.abs(actual[1] - Math.max(...resolved)) < 1e-12);
  assert.deepEqual(score.methods.marketCapitalization.allOutcomeGapBoundsVsSize, [0, 0]);
});

test("a formation without an observed winner/nonwinner pair leaves the pooled rank undefined", () => {
  const withoutWinners = { ...formation, rows: formation.rows.slice(1) };
  const score = compareCompanyConcordance([withoutWinners], methods, 0.20);
  assert.equal(score.informativeDates, 0);
  assert.equal(score.methods.upsideProtected.pairAgreement, null);
  assert.equal(score.methods.upsideProtected.allOutcomeGapBoundsVsSize, null);
  assert.notEqual(score.dates[0].methods.upsideProtected.allOutcomeGapBoundsVsSize, null);
});
