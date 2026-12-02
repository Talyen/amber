import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import type { ProductQuoteSnapshot } from "../scripts/valuation-research-live-source.ts";
import { reconcileProductEntryAttempts } from "../scripts/valuation-research-product-entry-reconciliation.ts";
import { buildProductHoldingRoster } from "../scripts/valuation-research-product-holding-roster.ts";
import { recordProspectiveEntries } from "../scripts/valuation-research-prospective.ts";

const quarter = { id: "2026q4", decision: { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" },
  entry: { date: "2027-01-04", closeAt: "2027-01-04T21:00:00.000Z" } };
const issuers = Array.from({ length: 10 }, (_, index) => ({ ticker: `T${index}`, exchange: "NASDAQ" as const,
  cik: String(index + 1), price: 100 + index, priceAsOf: quarter.entry.date, marketCap: 1000, volume: 100 }));
const forecasts = issuers.map(({ ticker, exchange, cik }) => ({ ticker, exchange,
  issuerId: cik.padStart(10, "0"), securityId: `NASDAQ:${ticker}:${cik.padStart(10, "0")}`,
  size: "mid", quote: { status: "stale" } }));
const portfolios = { selected: { intended: [{ securityId: forecasts[9].securityId, weight: 0.75 },
  { securityId: forecasts[0].securityId, weight: 0.25 }] } };
const frozenForecasts = Buffer.from(forecasts.map(encode).join(""));
const frozenPortfolios = Buffer.from(encode(portfolios));
const decisionManifest = Buffer.from(encode({ schemaVersion: 1, mode: "prospective", quarter,
  frozenAt: "2026-12-31T21:30:00.000Z", rosterSize: forecasts.length,
  artifacts: { forecasts: sha256(frozenForecasts), portfolios: sha256(frozenPortfolios) } }));
const decisionManifestSha256 = sha256(decisionManifest);
const listing = JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"],
  data: issuers.map(({ cik, ticker }) => [Number(cik), "Fixture", ticker, "Nasdaq"]) });
const objectStore = new Map<string, Buffer>();
const retain = (bytes: Buffer) => { const hash = sha256(bytes); objectStore.set(hash, bytes); return hash; };
const readObject = (digest: string) => {
  const bytes = objectStore.get(digest);
  assert.ok(bytes, "Missing fixture object.");
  return bytes;
};

function attempt(quoted: typeof issuers, time: string, unfilled: NonNullable<Parameters<typeof recordProspectiveEntries>[4]> = []) {
  const quotes: ProductQuoteSnapshot = { provenance: "Fixture exchange closes", observedAt: time, quotes: quoted,
    listingDirectory: { source: "https://www.sec.gov/files/company_tickers_exchange.json",
      observedAt: time, sha256: sha256(listing), payload: listing } };
  const quoteEvidenceSha256 = retain(Buffer.from(encode(quotes)));
  const unfilledEvidenceSha256 = unfilled.length ? retain(Buffer.from(encode(unfilled))) : null;
  const entries = recordProspectiveEntries(quarter, forecasts, portfolios, quotes, unfilled);
  return Buffer.from(JSON.stringify({ schemaVersion: 1, quarter: quarter.id, recordedAt: time,
    decisionManifestSha256, quoteEvidenceSha256, unfilledEvidenceSha256, ...entries }, null, 2) + "\n");
}

const baselineTime = "2027-01-04T21:30:00.000Z";
const retryTime = "2027-01-05T10:00:00.000Z";
const observedBy = Date.parse("2027-01-06T10:00:00Z");
const original = attempt(issuers.slice(0, 9), baselineTime);
const retry = attempt(issuers.slice(9), retryTime);
const input = { quarter, decisionManifestSha256, decisionManifest, originalEntrySha256: sha256(original),
  frozenForecasts, frozenPortfolios, original, attempts: [retry], readObject, observedBy };

test("a later original-session close improves the selected weights while retaining the original entry", () => {
  const before = reconcileProductEntryAttempts({ ...input, attempts: [] });
  assert.deepEqual(before.receipt.coverage.selected, { filledWeight: 0.25, cashWeight: 0, unresolvedWeight: 0.75 });
  const after = reconcileProductEntryAttempts(input);
  assert.deepEqual(after.receipt.coverage.selected, { filledWeight: 1, cashWeight: 0, unresolvedWeight: 0 });
  assert.equal(after.receipt.rows[9].price, issuers[9].price);
  assert.equal(after.receipt.originalEntrySha256, sha256(original));
  assert.deepEqual(after.receipt.portfolios, portfolios);
  assert.deepEqual(after.receipt.sourceAttemptSha256, [sha256(original), sha256(retry)].sort());
  assert.notEqual(after.sha256, before.sha256);
  assert.equal(after.sha256, sha256(after.bytes));
  assert.equal(reconcileProductEntryAttempts({ ...input, attempts: [retry, original, retry] }).sha256, after.sha256);
  const files = { manifest: decisionManifest, entry: original, forecasts: frozenForecasts, portfolios: frozenPortfolios };
  const oldRoster = buildProductHoldingRoster(quarter, files);
  const newRoster = buildProductHoldingRoster(quarter, files, after);
  assert.deepEqual(oldRoster.selected, newRoster.selected);
  assert.deepEqual(oldRoster.portfolios, newRoster.portfolios);
  assert.equal(oldRoster.entrySha256, sha256(original));
  assert.deepEqual(oldRoster.entryAttemptSha256, [sha256(original)]);
  assert.equal(oldRoster.entryStatuses?.[forecasts[9].securityId], "unresolved");
  assert.equal(newRoster.entrySha256, after.sha256);
  assert.deepEqual(newRoster.entryAttemptSha256, after.receipt.sourceAttemptSha256);
  assert.equal(newRoster.entryStatuses?.[forecasts[9].securityId], "filled");
  assert.throws(() => buildProductHoldingRoster(quarter, files, { ...after, bytes: Buffer.from("modified") }));
});

test("conflicting fills and verified unfilled orders retain unresolved weight", () => {
  const conflicting = attempt([{ ...issuers[9], price: 300 }], "2027-01-05T11:00:00.000Z");
  const priceConflict = reconcileProductEntryAttempts({ ...input, attempts: [retry, conflicting] }).receipt;
  assert.deepEqual(priceConflict.conflicts, [forecasts[9].securityId]);
  assert.equal(priceConflict.rows[9].reason, "conflicting-entry-evidence");
  assert.equal(priceConflict.coverage.selected.unresolvedWeight, 0.75);
  const unfilled = attempt([], "2027-01-05T12:00:00.000Z", [{ securityId: forecasts[9].securityId,
    date: quarter.entry.date, reason: "No print", source: "Exchange notice" }]);
  const unfilledOnly = reconcileProductEntryAttempts({ ...input, attempts: [unfilled] }).receipt;
  assert.equal(unfilledOnly.rows[9].status, "verified-unfilled");
  assert.equal(unfilledOnly.coverage.selected.cashWeight, 0.75);
  const contradictory = reconcileProductEntryAttempts({ ...input, attempts: [retry, unfilled] }).receipt;
  assert.equal(contradictory.rows[9].status, "unresolved");
  assert.equal(contradictory.coverage.selected.unresolvedWeight, 0.75);
});

test("every attempt replays against the frozen decision, session and evidence hashes", () => {
  const altered = JSON.parse(retry.toString("utf8"));
  altered.decisionManifestSha256 = "b".repeat(64);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, attempts: [Buffer.from(encode(altered))] }), /another decision/);
  altered.decisionManifestSha256 = decisionManifestSha256;
  altered.quarter = "2027q1";
  assert.throws(() => reconcileProductEntryAttempts({ ...input, attempts: [Buffer.from(encode(altered))] }), /another quarter/);
  altered.quarter = quarter.id;
  altered.rows[9].entryDate = "2027-01-05";
  assert.throws(() => reconcileProductEntryAttempts({ ...input, attempts: [Buffer.from(encode(altered))] }), /do not replay/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, originalEntrySha256: "c".repeat(64) }), /original product entry changed/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, decisionManifest: Buffer.from("modified") }), /manifest changed/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, frozenPortfolios: Buffer.from("{}") }), /portfolios changed/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, frozenForecasts: Buffer.from("{}") }), /forecasts or portfolios changed/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, quarter: { ...quarter, entry: { ...quarter.entry,
    date: "2027-01-05" } } }), /session does not match/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, readObject: () => Buffer.from("modified") }), /source object changed/);
  assert.throws(() => reconcileProductEntryAttempts({ ...input, observedBy: Date.parse("2027-01-05T09:00:00Z") }), /registered clock/);
  const volumeAttempt = JSON.parse(retry.toString("utf8"));
  const volumeEvidence = JSON.parse(readObject(volumeAttempt.quoteEvidenceSha256).toString("utf8"));
  delete volumeEvidence.quotes[0].volume;
  volumeAttempt.quoteEvidenceSha256 = retain(Buffer.from(encode(volumeEvidence)));
  assert.throws(() => reconcileProductEntryAttempts({ ...input, attempts: [Buffer.from(encode(volumeAttempt))] }),
    /positive reported session volume/);
});
