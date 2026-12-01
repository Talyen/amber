import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { matchingResearchQuotes, requireResearchQuoteCoverage } from "../scripts/valuation-research-close-fallback.ts";

test("research close coverage counts each frozen listing with a matching issuer and share basis", () => {
  const session = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" };
  const roster = Array.from({ length: 10 }, (_, index) => ({
    ticker: `T${index}`, exchange: "NASDAQ" as const, cik: String(index + 1), price: 20,
    priceAsOf: "2026-12-30", marketCap: 200,
  }));
  const payload = JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"],
    data: roster.map((item) => [Number(item.cik), "Fixture", item.ticker, "Nasdaq"]) });
  const quotes = roster.map((item) => ({ ...item, priceAsOf: session.date, volume: 100 }));
  const batch = { provenance: "Fixture", observedAt: "2026-12-31T21:20:00.000Z", quotes,
    listingDirectory: { source: "https://www.sec.gov/files/company_tickers_exchange.json",
      observedAt: "2026-12-31T21:20:01.000Z", sha256: createHash("sha256").update(payload).digest("hex"), payload } };
  assert.equal(requireResearchQuoteCoverage(batch, roster, session).size, 10);
  const unmatched = structuredClone(batch);
  unmatched.quotes[0].cik = "999";
  unmatched.quotes[1].marketCap = 1;
  assert.equal(matchingResearchQuotes(unmatched, roster, session).size, 8);
  assert.throws(() => requireResearchQuoteCoverage(unmatched, roster, session), /verified 8\/10 closes/);
  unmatched.quotes[1] = batch.quotes[1];
  assert.equal(requireResearchQuoteCoverage(unmatched, roster, session).size, 9);
  assert.throws(() => matchingResearchQuotes(batch, [...roster, roster[0]], session), /unique securities/);
});
