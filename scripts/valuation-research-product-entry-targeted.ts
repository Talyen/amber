import assert from "node:assert/strict";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { recordProspectiveEntries } from "./valuation-research-product-entry.ts";
import type { ProductQuoteSnapshot } from "./valuation-research-live-source.ts";
import type { reconcileProductEntryAttempts } from "./valuation-research-product-entry-reconciliation.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";

type Forecasts = Parameters<typeof recordProspectiveEntries>[1];
type Portfolios = Parameters<typeof recordProspectiveEntries>[2];
type Receipt = ReturnType<typeof reconcileProductEntryAttempts>["receipt"];

/** Select unresolved frozen portfolio holdings, leaving disputed entries for review. */
export function unresolvedProductEntryTickers(receipt: Receipt, forecasts: Forecasts, portfolios: Portfolios) {
  const selected = new Set(Object.values(portfolios).flatMap(({ intended }) => intended.map(({ securityId }) => securityId)));
  const frozen = new Map(forecasts.map(({ securityId, ticker }) => [securityId, ticker]));
  assert.equal(frozen.size, forecasts.length, "The frozen product roster repeats a security.");
  const rows = new Map(receipt.rows.map((row) => [row.securityId, row]));
  assert.equal(rows.size, receipt.rows.length, "The reconciled product entry repeats a security.");
  const conflicts = new Set(receipt.conflicts);
  const tickers: string[] = [];
  for (const securityId of selected) {
    const row = rows.get(securityId);
    const ticker = frozen.get(securityId);
    assert.ok(row && ticker && row.ticker === ticker, "A selected position differs from its frozen entry roster.");
    if (row.status === "unresolved" && !conflicts.has(securityId)) tickers.push(ticker);
  }
  return tickers.sort();
}

/** Build an immutable attempt and its quote object from an independently verified snapshot. */
export function createTargetedProductEntryAttempt(input: {
  quarter: ProspectiveQuarter; decisionManifestSha256: string; forecasts: Forecasts; portfolios: Portfolios;
  snapshot: ProductQuoteSnapshot; targetTickers: readonly string[]; recordedAt: number;
}) {
  const { quarter, snapshot, recordedAt } = input;
  assert.match(input.decisionManifestSha256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(recordedAt) && recordedAt >= Date.parse(snapshot.observedAt) &&
    Date.parse(snapshot.observedAt) >= Date.parse(quarter.entry.closeAt));
  assert.ok(snapshot.listingDirectory && Date.parse(snapshot.listingDirectory.observedAt) <= recordedAt,
    "A targeted entry attempt requires timely listing evidence.");
  const targets = new Set(input.targetTickers);
  assert.ok(targets.size > 0 && targets.size === input.targetTickers.length);
  assert.ok(snapshot.quotes.length > 0 && snapshot.quotes.every(({ ticker, priceAsOf, volume }) =>
    targets.has(ticker) && priceAsOf === quarter.entry.date && typeof volume === "number" && Number.isFinite(volume) && volume > 0),
  "A targeted entry quote must name a selected target and have positive entry-session volume.");
  const entries = recordProspectiveEntries(quarter, input.forecasts, input.portfolios, snapshot);
  assert.ok(entries.rows.some(({ status }) => status === "filled"), "The targeted attempt did not verify any entry fills.");
  const quoteBytes = Buffer.from(encode(snapshot));
  const quoteSha256 = sha256(quoteBytes);
  const attempt = { schemaVersion: 1 as const, quarter: quarter.id, recordedAt: new Date(recordedAt).toISOString(),
    decisionManifestSha256: input.decisionManifestSha256, quoteEvidenceSha256: quoteSha256, unfilledEvidenceSha256: null,
    ...entries };
  const bytes = Buffer.from(encode(attempt));
  return { bytes, sha256: sha256(bytes), quoteBytes, quoteSha256, coverage: entries.coverage };
}
