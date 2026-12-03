import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scoreFrozenPilot } from "../scripts/valuation-research-outcomes.ts";
import { summarizePilotCalibration } from "../scripts/valuation-research-pilot-calibration.ts";
import { pairwiseRankAgreement } from "../scripts/valuation-research-pilot-rank-agreement.ts";

test("rank agreement preserves score ties and compares methods on the same unresolved payoff order", () => {
  const rows = [
    { issuerId: "a", sicGroup: 32, scores: [3, 3, 2] as const, lower: 2, upper: 2, observed: true },
    { issuerId: "b", sicGroup: 32, scores: [1, 3, 4] as const, lower: 1, upper: 1, observed: true },
    { issuerId: "c", sicGroup: 33, scores: [2, 2, 2] as const, lower: 0.5, upper: 1.5, observed: false },
  ];
  const within = pairwiseRankAgreement(rows, true);
  assert.equal(within.pairCount, 1);
  assert.equal(within.agreementPercent["incumbent-fair-value-gap"].observed, 100);
  assert.equal(within.agreementPercent["incumbent-shareholder-return"].observed, 50);
  assert.equal(within.agreementPercent["normalized-cash-yield"].observed, 0);
  const all = pairwiseRankAgreement(rows, false);
  assert.equal(all.pairCount, 3);
  assert.equal(all.orderedPayoffPairs, 2);
  assert.equal(all.observedPairs, 1);
  assert.equal(all.pairedDifferencesPctPoints[0].observed, 50);
  assert.deepEqual(all.pairedDifferencesPctPoints[0].bounds, { lower: -50 / 3, upper: 50 });
});

test("paired calibration bounds retain unresolved holdings at their original sample weights", () => {
  const report = summarizePilotCalibration([
    { issuerId: "a", actual: 20, shareholder: 8, cashYield: 12, flat: 10 },
    { issuerId: "b", actual: null, shareholder: 18, cashYield: 12, flat: 10 },
  ]);
  assert.equal(report.eligibleDistinctIssuers, 2);
  assert.equal(report.observedDistinctIssuers, 1);
  assert.equal(report.scores.shareholder?.signedMedianPctPoints, -12);
  assert.deepEqual(report.comparisons[0], {
    first: "shareholder", second: "cashYield", observedMaeDifferencePctPoints: 4,
    fullSampleMaeDifferenceBoundsPctPoints: { lower: -1, upper: 5 },
  });
});

test("the outcome reader rejects another freeze and preserves every order when a selected payoff is missing", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-frozen-outcomes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
  const put = (name: string, bytes: string) => {
    const path = join(directory, name);
    writeFileSync(path, bytes);
    return path;
  };
  const registration = JSON.stringify({
    decisionAt: "2020-06-30T20:00:00Z", scheduledEntryAt: "2020-07-01T20:00:00Z",
    forecastExitAt: "2025-06-30T20:00:00Z", portfolioExitAt: "2025-07-01T20:00:00Z",
  });
  const reg = put("registration.json", registration);
  const policy = JSON.stringify({ wealth: { entryBps: 10, exitBps: 10, reinvestmentBps: 5 } });
  const rules = put("policy.json", policy);
  const decisions = ["A", "B"].map((securityId) => JSON.stringify({
    securityId, issuerId: securityId, route: "operating", lens: "fcf", forecast: null,
    normalizedCashYield: null, flatTypicalReturnPct: 10,
  })).join("\n");
  put("decisions.jsonl", decisions);
  const intended = [{ securityId: "A", weight: 0.4 }, { securityId: "B", weight: 0.6 }];
  const portfolios = JSON.stringify({ fair: { intended } });
  put("portfolios.json", portfolios);
  const manifest = JSON.stringify({
    schemaVersion: 2, originalHoldings: 2, registrationSha256: sha(registration), policySha256: sha(policy),
    artifacts: { "decisions.jsonl": sha(decisions), "portfolios.json": sha(portfolios) },
  });
  put("manifest.json", manifest);
  const success = (securityId: string) => ({
    securityId, benchmarkGrowthFromExecution: 1.8,
    fromExecution: {
      status: "filled", actions: [], entry: { session: "2020-07-01", close: 20, source: "fixture" },
      endQuotes: { [securityId]: { session: "2025-07-01", close: 40, source: "fixture" } },
    },
  });
  const outcomes = (ids: string[], hash = sha(manifest)) => JSON.stringify({
    schemaVersion: 2, decisionManifestSha256: hash, rows: ids.map(success),
  });
  const complete = scoreFrozenPilot(directory, reg, rules, put("complete.json", outcomes(["A", "B"])));
  const partial = scoreFrozenPilot(directory, reg, rules, put("partial.json", outcomes(["B"])));
  assert.deepEqual(complete.strategies.fair.intended, intended);
  assert.deepEqual(partial.strategies.fair.intended, intended);
  assert.equal(partial.strategies.fair.unresolvedWeight, 0.4);
  assert.equal(partial.strategies.fair.net, null);
  assert.equal(partial.strategies.fair.benchmarkGrowth, null);
  assert.throws(() => scoreFrozenPilot(directory, reg, rules, put("wrong.json", outcomes(["A"], "wrong"))),
    /exact v2 decision manifest/);

  const sessions = ["2020-06-30", "2020-07-01", "2025-06-30", "2025-07-01"]
    .map((date) => ({ date, closeAt: `${date}T20:00:00.000Z` }));
  const exchangeSchedule = { from: sessions[0].date, through: sessions[3].date, sessions, source: "clock fixture" };
  const scheduled = (hash: string) => JSON.stringify({ ...JSON.parse(outcomes(["A", "B"], hash)), exchangeSchedule });
  assert.deepEqual(scoreFrozenPilot(directory, reg, rules, put("schedule.json", scheduled(sha(manifest)))).rows,
    complete.rows);
  const premature = JSON.stringify({ ...JSON.parse(registration), portfolioExitAt: "2025-06-30T20:00:00Z" });
  const falseManifest = JSON.stringify({ ...JSON.parse(manifest), registrationSha256: sha(premature) });
  put("manifest.json", falseManifest);
  assert.throws(() => scoreFrozenPilot(directory, put("early.json", premature), rules,
    put("early-outcomes.json", scheduled(sha(falseManifest)))), /Registered return clocks disagree/);
});
