import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreProspectiveCheckpoint, type CheckpointEvidence } from "../scripts/valuation-research-checkpoint.ts";
import type { Evaluation, ForecastRow } from "../scripts/valuation-research-prospective.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

test("prospective wealth scores T and T+1 independently and retains priced cash, missing weights and matched benchmarks", () => {
  const close = (date: string) => ({ date, closeAt: date + "T21:00:00Z" });
  const decision = close("2026-12-31");
  const entry = close("2027-01-04");
  const distributed = "2028-06-30";
  const forecastEnd = "2029-12-31";
  const portfolioEnd = "2030-01-04";
  const calendar = new ResearchCalendar([decision, entry, close(distributed), close(forecastEnd), close(portfolioEnd)],
    decision.date, portfolioEnd);
  const quarter = { id: "2026q4", decision, entry };
  const quote = (session: string, value: number) => ({ session, close: value, source: "Synthetic verified market receipt" });
  const evaluation: Evaluation = {
    route: "operating", lens: "fcf", earningsFallback: false, assumptions: null, fairValue: 120, fairValueUpsidePct: 20,
    irrPct: 20, shareholderIrrPct: 10, rankShareholderIrrPct: 10,
    publishedReturnField: "irrPct", publishedReturnBasis: "Enterprise IRR", annualForecasts: null, withholding: null,
  };
  const forecasts: ForecastRow[] = ["parent", "unfilled", "cash"].map((securityId, index) => ({
    securityId, issuerId: String(index + 1).padStart(10, "0"), ticker: securityId, exchange: "NYSE",
    quote: { status: "fresh", price: 100, quoteDate: decision.date, listedShares: 50 },
    lastFiling: { type: "10-K", date: "2026-01-20", periodEnd: "2025-12-31", accessionNumber: "fixture" },
    latestPeriodEnd: "2025-12-31", marketCap: 5000, size: "mid", broadBenchmark: "SPY", sizeBenchmark: "MDY", datedSic: 7372,
    costs: { entryBps: 10, exitBps: 10, reinvestmentBps: 5 },
    legacy: evaluation, incumbent: evaluation, checkout: evaluation, fundamentalAnchor: null, resolvedShares: 50,
    controls: { revenue: 1000, shares: 50, revenuePerShare: 20, persistenceCash: 5, normalizedCash: 4,
      normalizedRevenueGrowth: 0.02, returnPct: 8 },
  }));
  const entries = forecasts.map(({ securityId, ticker }, index) => ({
    securityId, ticker, entryDate: entry.date, status: index === 1 ? "verified-unfilled" : "filled",
    price: index === 1 ? null : index === 0 ? 50 : 100, quoteDate: index === 1 ? null : entry.date,
    reason: index === 1 ? "halt" : null, source: "Synthetic verified execution evidence",
  }));
  const paths = (from: string, through: string) => ({
    from, through, verifiedBy: "Synthetic event inventory",
    endQuotes: [{ securityId: "parent", quote: quote(through, 70) }, { securityId: "child", quote: quote(through, 20) }],
  });
  const distribution = { type: "distribution", session: distributed, securityId: "parent", childId: "child",
    sharesPerParent: 0.5, source: "Synthetic declared spin-off" } as const;
  const evidence: CheckpointEvidence = {
    schemaVersion: 1, quarter: quarter.id, horizon: 3, observedAt: "2030-01-04T22:00:00Z",
    decisionManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64),
    sources: { wealth: { source: "Synthetic holdings", method: "raw-closes-with-reconciled-actions",
      vintage: portfolioEnd, usage: "Test fixture" } },
    benchmarks: ["SPY", "MDY"].map((id) => ({
      id, convention: "total-return-index", source: "Synthetic total-return level",
      levels: [quote(entry.date, 100), quote(portfolioEnd, id === "SPY" ? 140 : 150)],
    })),
    rows: [{
      securityId: "parent",
      decisionWealth: { ...paths(decision.date, forecastEnd), actions: [
        { type: "split", session: entry.date, securityId: "parent", newPerOld: 2, source: "Synthetic split" },
        { type: "dividend", session: entry.date, securityId: "parent", amount: 1, reinvestAt: quote(entry.date, 50), source: "Synthetic dividend" },
        distribution,
      ] },
      executionWealth: { ...paths(entry.date, portfolioEnd), actions: [distribution] },
    }, { securityId: "cash", netBounds: { lower: 0.1, upper: 0.2, source: "Synthetic documented recovery range" } }],
  };
  const weights = [{ securityId: "parent", weight: 0.5 }, { securityId: "unfilled", weight: 0.3 }, { securityId: "cash", weight: 0.2 }];
  const score = () => scoreProspectiveCheckpoint({
    quarter, calendar, decisionManifestSha256: evidence.decisionManifestSha256, entrySha256: evidence.entrySha256,
    forecasts, portfolios: { frozen: { intended: weights } }, entries, evidence, directory: ".",
    now: Date.parse(evidence.observedAt), retainRaw() { throw new Error("No filing attachment in this test."); },
  });
  const same = (a: number | null | undefined, b: number) => { assert.ok(a != null && Math.abs(a - b) <= 1e-9); };
  const incomplete = score();
  same(incomplete.rows[0].fromDecision?.gross, 1.632);
  same(incomplete.rows[0].fromExecution?.gross, 1.6);
  assert.equal(incomplete.shareholderReturns?.unscoredEnterprise.checkout, 3);
  assert.equal(incomplete.shareholderReturns?.publishedEquity.checkout, null);
  assert.equal(incomplete.shareholderReturns?.modeledShareholder.paired, 1);
  const unsettled = incomplete.portfolio!.frozen;
  assert.equal(unsettled.net, null);
  same(unsettled.unfilledWeight, 0.3);
  same(unsettled.unresolvedWeight, 0.2);
  same(unsettled.broad, 1.4);
  same(unsettled.size, 1.5);
  same(unsettled.documentedNetBounds?.lower, unsettled.knownNetContribution + 0.02);
  same(unsettled.documentedNetBounds?.upper, unsettled.knownNetContribution + 0.04);
  evidence.rows[1].executionWealth = {
    from: entry.date, through: portfolioEnd, verifiedBy: "Synthetic cash settlement",
    actions: [{ type: "exit", session: portfolioEnd, securityId: "cash", cash: { dollarsPerOld: 15, receivedDate: portfolioEnd },
      source: "Synthetic legal closing and same-day receipt" }],
    endQuotes: [],
  };
  const settled = score();
  same(settled.rows[2].fromExecution?.gross, 0.15);
  same(settled.portfolio?.frozen.net, unsettled.knownNetContribution + 0.2 * 0.15 / 1.001);
  same(settled.portfolio?.frozen.unresolvedWeight, 0);
});
