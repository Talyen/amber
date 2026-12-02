import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { collectTargetedResearchQuotes } from "../scripts/valuation-research-close-fallback.ts";
import { researchCloseFromChart, researchCloseUrl, type QuoteSecurity } from "../scripts/valuation-research-close-chart.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import type { ProductQuoteSnapshot } from "../scripts/valuation-research-live-source.ts";
import { reconcileProductEntryAttempts } from "../scripts/valuation-research-product-entry-reconciliation.ts";
import { createTargetedProductEntryAttempt, unresolvedProductEntryTickers } from "../scripts/valuation-research-product-entry-targeted.ts";
import { recordProspectiveEntries } from "../scripts/valuation-research-prospective.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const quarter = { id: "2026q4", decision: { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" },
  entry: { date: "2027-01-04", closeAt: "2027-01-04T21:00:00.000Z" } };
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const roster: QuoteSecurity[] = Array.from({ length: 10 }, (_, index) => ({
  ticker: `T${index}`, exchange: "NASDAQ", cik: String(index + 1), price: 20,
  priceAsOf: "2026-12-31", marketCap: 200,
}));
const forecasts = roster.map(({ ticker, cik }) => ({ ticker, securityId: `NASDAQ:${ticker}:${cik.padStart(10, "0")}` }));
const portfolios = { candidate: { intended: [{ securityId: forecasts[9].securityId, weight: 0.75 },
  { securityId: forecasts[0].securityId, weight: 0.25 }] } };
const listing = JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"],
  data: roster.map(({ cik, ticker }) => [Number(cik), "Fixture", ticker, "Nasdaq"]) });
const now = Date.parse("2027-01-04T21:30:00.000Z");
const quoted = roster.map((issuer) => ({ ...issuer, priceAsOf: quarter.entry.date, volume: 100, source: "Fixture" }));
const originalSnapshot: ProductQuoteSnapshot = { provenance: "Fixture", observedAt: new Date(now).toISOString(), quotes: quoted.slice(0, 9),
  listingDirectory: { source: "https://www.sec.gov/files/company_tickers_exchange.json", observedAt: new Date(now).toISOString(),
    sha256: sha256(listing), payload: listing } };
const frozenForecasts = Buffer.from(forecasts.map(encode).join(""));
const frozenPortfolios = Buffer.from(encode(portfolios));
const decisionManifest = Buffer.from(encode({ schemaVersion: 1, quarter, rosterSize: forecasts.length,
  artifacts: { forecasts: sha256(frozenForecasts), portfolios: sha256(frozenPortfolios) } }));
const decisionManifestSha256 = sha256(decisionManifest);
const originalQuoteBytes = Buffer.from(encode(originalSnapshot));
const original = Buffer.from(encode({ schemaVersion: 1, quarter: quarter.id, recordedAt: new Date(now).toISOString(),
  decisionManifestSha256, quoteEvidenceSha256: sha256(originalQuoteBytes), unfilledEvidenceSha256: null,
  ...recordProspectiveEntries(quarter, forecasts, portfolios, originalSnapshot) }));

function chartEvidence(issuer: QuoteSecurity) {
  const stamp = Date.parse(quarter.entry.date + "T14:30:00Z") / 1000;
  const chart = { meta: { symbol: issuer.ticker, exchangeName: "NMS", exchangeTimezoneName: "America/New_York",
    currency: "USD", instrumentType: "EQUITY", currentTradingPeriod: { regular: { start: stamp, end: stamp + 23400 } } },
  timestamp: [stamp], indicators: { quote: [{ close: [20], volume: [100] }] } };
  const bytes = Buffer.from(JSON.stringify({ chart: { result: [chart] } }));
  const quote = researchCloseFromChart(issuer, quarter.entry, now, chart);
  assert.ok(quote);
  const time = new Date(now).toISOString();
  return { quote, url: researchCloseUrl(issuer, now), cutoffAt: time, requestedAt: time, receivedAt: time,
    responseSha256: sha256(bytes), responseBase64: bytes.toString("base64") };
}

test("targeted recovery queries only unresolved selected positions and retains original source evidence", async (t) => {
  t.mock.method(Date, "now", () => now);
  const objects = new Map<string, Buffer>([[sha256(originalQuoteBytes), originalQuoteBytes]]);
  const initial = reconcileProductEntryAttempts({ quarter, decisionManifestSha256, decisionManifest,
    originalEntrySha256: sha256(original), frozenForecasts, frozenPortfolios, original, attempts: [],
    readObject: (hash) => { const bytes = objects.get(hash); assert.ok(bytes); return bytes; }, observedBy: now });
  assert.deepEqual(unresolvedProductEntryTickers(initial.receipt, forecasts, portfolios), ["T9"]);
  const fetched: string[] = [];
  const attempts: Awaited<ReturnType<typeof import("../scripts/valuation-research-partial-quotes.ts").loadPartialResearchQuotes>> = [];
  const result = await collectTargetedResearchQuotes(calendar, quarter.entry, roster, ["T9"], {
    loadQuotes: async () => originalSnapshot,
    loadAttempts: async () => attempts,
    fetchClose: async (issuer) => { fetched.push(issuer.ticker); return chartEvidence(issuer); },
    saveAttempt: async (session, rosterSha256, _roster, evidence) => {
      const item = { schemaVersion: 1 as const, session: session.date, rosterSha256, observedAt: new Date(now).toISOString(), evidence };
      const payloadSha256 = sha256(Buffer.from(encode(item)));
      attempts.push({ ...item, quotes: evidence.map(({ quote }) => quote), payloadSha256 });
    },
    corroborate: async (snapshot) => ({ ...snapshot, listingDirectory: originalSnapshot.listingDirectory }),
  });
  assert.deepEqual(fetched, ["T9"]);
  assert.equal(result.status, "targeted-entry-quotes");
  if (result.status !== "targeted-entry-quotes") return;
  assert.deepEqual(result.snapshot.quotes.map(({ ticker }) => ticker), ["T9"]);
  const entry = createTargetedProductEntryAttempt({ quarter, decisionManifestSha256, forecasts, portfolios,
    snapshot: result.snapshot, targetTickers: ["T9"], recordedAt: now });
  objects.set(entry.quoteSha256, entry.quoteBytes);
  for (const [hash, bytes] of result.objects) objects.set(hash, bytes);
  const after = reconcileProductEntryAttempts({ quarter, decisionManifestSha256, decisionManifest,
    originalEntrySha256: sha256(original), frozenForecasts, frozenPortfolios, original, attempts: [entry.bytes],
    readObject: (hash) => { const bytes = objects.get(hash); assert.ok(bytes); return bytes; }, observedBy: now });
  assert.equal(after.receipt.coverage.candidate.unresolvedWeight, 0);
  assert.deepEqual(unresolvedProductEntryTickers(after.receipt, forecasts, portfolios), []);
  assert.equal(result.snapshot.partialResearchQuotes?.attempts.length, 1);
  assert.equal(result.objects.size, 1);
});

test("late targeted recovery reads a completed original-session batch without new source requests", async (t) => {
  const later = Date.parse("2027-01-05T17:00:00.000Z");
  t.mock.method(Date, "now", () => later);
  const snapshot: ProductQuoteSnapshot = { provenance: "Completed session batch", observedAt: new Date(later).toISOString(),
    quotes: [quoted[9]] };
  const result = await collectTargetedResearchQuotes(calendar, quarter.entry, roster, ["T9"], {
    loadQuotes: async () => snapshot, loadAttempts: async () => [],
    fetchClose: async () => { throw new Error("Unexpected direct source request"); },
    corroborate: async (input) => ({ ...input, listingDirectory: { ...originalSnapshot.listingDirectory!, observedAt: new Date(later).toISOString() } }),
  });
  assert.equal(result.status, "targeted-entry-quotes");
});

test("conflicting closes do not become entry evidence", async (t) => {
  t.mock.method(Date, "now", () => now);
  const item = chartEvidence(roster[9]);
  const evidence = { schemaVersion: 1 as const, session: quarter.entry.date, rosterSha256: "c".repeat(64),
    observedAt: new Date(now).toISOString(), evidence: [item], quotes: [item.quote], payloadSha256: "d".repeat(64) };
  const product: ProductQuoteSnapshot = { provenance: "Completed session batch", observedAt: new Date(now).toISOString(),
    quotes: [{ ...quoted[9], price: 21 }] };
  const result = await collectTargetedResearchQuotes(calendar, quarter.entry, roster, ["T9"], {
    loadQuotes: async () => product,
    loadAttempts: async () => [evidence],
    fetchClose: async () => { throw new Error("A conflict must not be retried as missing"); },
    corroborate: async () => { throw new Error("A conflict must not be presented as a fill"); },
  });
  assert.equal(result.status, "no-targeted-entry-quotes");
  assert.deepEqual(result.conflicts, ["T9"]);
});

test("an entry attempt rejects a wrong session and missing volume", () => {
  const snapshot: ProductQuoteSnapshot = { ...originalSnapshot, quotes: [quoted[9]] };
  const base = { quarter, decisionManifestSha256, forecasts, portfolios, snapshot, targetTickers: ["T9"], recordedAt: now };
  assert.throws(() => createTargetedProductEntryAttempt({ ...base,
    snapshot: { ...snapshot, quotes: [{ ...quoted[9], priceAsOf: "2027-01-05" }] } }), /positive entry-session volume/);
  assert.throws(() => createTargetedProductEntryAttempt({ ...base,
    snapshot: { ...snapshot, quotes: [{ ...quoted[9], volume: 0 }] } }), /positive entry-session volume/);
});
