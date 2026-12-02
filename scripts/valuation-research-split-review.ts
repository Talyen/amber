import assert from "node:assert/strict";
import { exchangeDate } from "../src/lib/market-price.ts";
import type { CheckpointReceipt } from "./valuation-research-checkpoint.ts";
import type { latestHostedMarketSplitSnapshot } from "./valuation-research-market-split-archive.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import { isSplitBasisSignal } from "./valuation-research-split-csv.ts";

export type SplitReviewHorizon = 1 | 3 | 5;
type Snapshot = Awaited<ReturnType<typeof latestHostedMarketSplitSnapshot>>;
type ReviewCheckpoint = Pick<CheckpointReceipt, "quarter" | "recordedAt" | "decisionManifestSha256" |
  "entrySha256" | "evidenceSha256"> & {
  result: Pick<CheckpointReceipt["result"], "horizon" | "observedAt" | "rows">;
};

/** Locate remaining filing-to-formation share reviews. Market rows are class-unverified leads. */
export function buildSplitReview(quarter: ProspectiveQuarter, horizon: SplitReviewHorizon, forecasts: readonly ForecastRow[],
  checkpoint: ReviewCheckpoint | undefined, now: number, market: Snapshot) {
  const scope = { quarter: quarter.id, horizon, formation: quarter.decision, observedAt: new Date(now).toISOString() };
  if (!checkpoint) return { ...scope, status: "awaiting-first-reported-checkpoint" as const, rows: [] };
  assert.equal(checkpoint.quarter, quarter.id);
  assert.equal(checkpoint.result.horizon, horizon);
  assert.ok(Date.parse(checkpoint.result.observedAt) <= now && Date.parse(checkpoint.recordedAt) <= now);
  const tickerSignals = Map.groupBy((market?.splitRows ?? []).filter(isSplitBasisSignal), ({ act_symbol }) => act_symbol);
  const bySecurity = new Map(forecasts.map((row) => [row.securityId, row]));
  const pending = checkpoint.result.rows.flatMap(({ securityId, issuerId, actual }) => {
    const forecast = bySecurity.get(securityId);
    if (!forecast || !issuerId || !actual || actual.scopeChange || actual.source.splitCoverage ||
        !forecast.fundamentalAnchor?.shares || actual.reported.scopeChanged || actual.reported.cashFlowPerFormationShare !== null) return [];
    assert.equal(forecast.issuerId, issuerId);
    const { target, facts } = actual.reported;
    if (!target || !facts.operatingCashFlow?.length || !facts.capex?.length || !facts.stockCompensation?.length) return [];
    const from = quarter.decision.date;
    const through = exchangeDate(Date.parse(target.acceptedAt));
    if (through < from || Date.parse(target.acceptedAt) > now) throw new Error("The first reported filing falls outside the review clock.");
    const marketSignals = (tickerSignals.get(forecast.ticker) ?? []).filter(({ ex_date }) => ex_date > from && ex_date <= through)
      .map(({ ex_date, to_factor, for_factor }) => ({ date: ex_date, toFactor: Number(to_factor), forFactor: Number(for_factor),
        newPerOld: Number(to_factor) > 0 && Number(for_factor) > 0 ? Number(to_factor) / Number(for_factor) : null }));
    return [{ securityId, issuerId, ticker: forecast.ticker, exchange: forecast.exchange, size: forecast.size,
      accession: target.accession, acceptedAt: target.acceptedAt, from, through, marketSignals,
      shareWithholding: actual.reported.shareWithholding, companyFactsSha256: actual.source.companyFacts.sha256 }];
  });
  return { ...scope, status: "split-review" as const, decisionSha256: checkpoint.decisionManifestSha256,
    entrySha256: checkpoint.entrySha256, basedOnEvidenceSha256: checkpoint.evidenceSha256,
    source: market && { ...market.snapshot, snapshotSha256: market.snapshotSha256 },
    counts: { rows: pending.length, withMarketSignals: pending.filter(({ marketSignals }) => marketSignals.length).length,
      bySize: Object.fromEntries([...Map.groupBy(pending, ({ size }) => size ?? "unclassified")].map(([size, rows]) => [size, rows.length])) },
    purpose: "Review the original security class and the complete split window before submitting reviewed coverage.",
    rows: pending };
}
