import assert from "node:assert/strict";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import type { ProductQuoteSnapshot } from "./valuation-research-live-source.ts";
import { recordProspectiveEntries } from "./valuation-research-product-entry.ts";
import { mergePublicEntryAttempts, type PublicEntryAttempt } from "./valuation-research-public-shadow-entry-merge.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";

type Forecasts = Parameters<typeof recordProspectiveEntries>[1];
type Portfolios = Parameters<typeof recordProspectiveEntries>[2];
type Unfilled = NonNullable<Parameters<typeof recordProspectiveEntries>[4]>;
type EntryResult = ReturnType<typeof recordProspectiveEntries>;
type EntryAttempt = EntryResult & {
  schemaVersion: 1;
  quarter: string;
  recordedAt: string;
  decisionManifestSha256: string;
  quoteEvidenceSha256: string;
  unfilledEvidenceSha256: string | null;
};
const digestPattern = /^[a-f0-9]{64}$/;

/** Reconcile immutable product entry attempts against the original frozen decision. */
export function reconcileProductEntryAttempts(input: {
  quarter: ProspectiveQuarter;
  decisionManifestSha256: string;
  decisionManifest: Buffer;
  originalEntrySha256: string;
  frozenForecasts: Buffer;
  frozenPortfolios: Buffer;
  original: Buffer;
  attempts: readonly Buffer[];
  readObject: (digest: string) => Buffer;
  observedBy: number;
}) {
  const { quarter, decisionManifestSha256, observedBy } = input;
  assert.match(quarter.id, /^\d{4}q[1-4]$/);
  assert.match(decisionManifestSha256, digestPattern);
  assert.ok(Buffer.isBuffer(input.decisionManifest) && sha256(input.decisionManifest) === decisionManifestSha256,
    "The frozen product decision manifest changed.");
  const decision = JSON.parse(input.decisionManifest.toString("utf8")) as {
    schemaVersion: number; quarter: ProspectiveQuarter; rosterSize: number;
    artifacts: { forecasts: string; portfolios: string };
  };
  assert.equal(decision.schemaVersion, 1);
  assert.deepEqual(decision.quarter, quarter, "Product entry session does not match its frozen decision.");
  assert.ok(Buffer.isBuffer(input.frozenForecasts) && Buffer.isBuffer(input.frozenPortfolios) &&
    sha256(input.frozenForecasts) === decision.artifacts?.forecasts &&
    sha256(input.frozenPortfolios) === decision.artifacts?.portfolios, "Frozen product forecasts or portfolios changed.");
  const forecasts = input.frozenForecasts.toString("utf8").trim().split("\n").map((line) => JSON.parse(line)) as Forecasts;
  const portfolios = JSON.parse(input.frozenPortfolios.toString("utf8")) as Portfolios;
  assert.ok(forecasts.length > 0 && forecasts.length === decision.rosterSize);
  assert.match(input.originalEntrySha256, digestPattern);
  assert.ok(Number.isFinite(observedBy));
  assert.equal(sha256(input.original), input.originalEntrySha256, "The original product entry changed.");
  assert.equal(new Set(forecasts.map(({ securityId }) => securityId)).size, forecasts.length,
    "The frozen forecast roster repeats a security.");

  const object = (digest: string) => {
    assert.match(digest, digestPattern);
    const bytes = input.readObject(digest);
    assert.ok(Buffer.isBuffer(bytes) && sha256(bytes) === digest, "A product entry source object changed.");
    return bytes;
  };
  const sources = [input.original, ...input.attempts].map((bytes, index) => {
    assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 32 * 1024 * 1024);
    const attempt = JSON.parse(bytes.toString("utf8")) as EntryAttempt;
    assert.equal(attempt.schemaVersion, 1);
    assert.equal(attempt.quarter, quarter.id, "Product entry attempt belongs to another quarter.");
    assert.equal(attempt.decisionManifestSha256, decisionManifestSha256, "Product entry attempt belongs to another decision.");
    const recordedAt = Date.parse(attempt.recordedAt);
    assert.ok(Number.isFinite(recordedAt) && new Date(recordedAt).toISOString() === attempt.recordedAt &&
      recordedAt >= Date.parse(quarter.entry.closeAt) && recordedAt <= observedBy,
    "Product entry attempt is outside its registered clock.");
    const quotes = JSON.parse(object(attempt.quoteEvidenceSha256).toString("utf8")) as ProductQuoteSnapshot;
    const quotedAt = Date.parse(quotes.observedAt);
    assert.ok(Number.isFinite(quotedAt) && quotedAt >= Date.parse(quarter.entry.closeAt) && quotedAt <= recordedAt,
      "Product entry quote evidence is outside its registered clock.");
    const isOriginal = index === 0 || sha256(bytes) === input.originalEntrySha256;
    if (!isOriginal) assert.ok(quotes.listingDirectory, "A new product entry attempt requires SEC listing evidence.");
    if (quotes.listingDirectory) {
      assert.ok(Date.parse(quotes.listingDirectory.observedAt) <= recordedAt,
        "Product entry listing evidence postdates its attempt.");
    }
    const unfilled: Unfilled = attempt.unfilledEvidenceSha256 === null ? []
      : JSON.parse(object(attempt.unfilledEvidenceSha256).toString("utf8")) as Unfilled;
    const replay = recordProspectiveEntries(quarter, forecasts, portfolios, quotes, unfilled);
    if (!isOriginal) {
      const quoteByTicker = new Map(quotes.quotes.map((quote) => [quote.ticker, quote]));
      for (const row of replay.rows.filter(({ status }) => status === "filled")) {
        const quote = quoteByTicker.get(row.ticker);
        assert.ok(quote && typeof quote.volume === "number" && Number.isFinite(quote.volume) && quote.volume > 0,
          "A new product entry fill requires positive reported session volume.");
      }
    }
    assert.deepEqual(attempt.rows, replay.rows, "Product entry rows do not replay from their source evidence.");
    assert.deepEqual(attempt.coverage, replay.coverage, "Product entry coverage does not match frozen portfolio weights.");
    const evidence: PublicEntryAttempt = { decision: quarter.decision, entry: quarter.entry,
      decisionLedgerSha256: decisionManifestSha256, entries: replay.rows, portfolios };
    return { sha256: sha256(bytes), evidence, recordedAt: attempt.recordedAt };
  });
  const merged = mergePublicEntryAttempts(sources);
  const receipt = {
    schemaVersion: 1 as const,
    mode: "product-entry-reconciliation" as const,
    quarter: quarter.id,
    decision: quarter.decision,
    entry: quarter.entry,
    decisionManifestSha256,
    originalEntrySha256: input.originalEntrySha256,
    recordedAt: sources.map(({ recordedAt }) => recordedAt).sort().at(-1)!,
    sourceAttemptSha256: merged.sourceAttemptSha256,
    portfolios: merged.portfolios,
    rows: merged.entries,
    coverage: merged.coverage,
    conflicts: merged.conflicts,
    entryStates: merged.entryStates,
  };
  const bytes = Buffer.from(encode(receipt));
  return { receipt, bytes, sha256: sha256(bytes) };
}
