import { productQuoteListingCheck, type ProductQuote, type ProductQuoteSnapshot } from "./valuation-research-live-source.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";

export type VerifiedUnfilled = { securityId: string; date: string; source: string; reason: string };

export function subject(input: Pick<ProductQuote, "ticker" | "exchange" | "cik">) {
  const issuerId = /^\d{1,10}$/.test(input.cik) && Number(input.cik) > 0 ? input.cik.padStart(10, "0") : null;
  return { issuerId, securityId: `${input.exchange}:${input.ticker}:${issuerId ?? input.cik}` };
}

export function indexedQuotes(source: ProductQuoteSnapshot) {
  const confirmListing = productQuoteListingCheck(source);
  const rows = new Map(source.quotes.map((row) => [row.ticker, { ...row, listingConfirmed: confirmListing(row) }]));
  if (rows.size !== source.quotes.length) throw new Error("The quote snapshot repeats a ticker.");
  return rows;
}

export function recordProspectiveEntries(
  quarter: ProspectiveQuarter, forecasts: { ticker: string; securityId: string }[],
  portfolios: Readonly<Record<string, { intended: readonly { securityId: string; weight: number }[] }>>,
  quotes: ProductQuoteSnapshot, unfilled: VerifiedUnfilled[] = [],
) {
  if (!(Date.parse(quotes.observedAt) >= Date.parse(quarter.entry.closeAt))) throw new Error("The scheduled entry session has not closed.");
  const prices = indexedQuotes(quotes);
  const listed = new Set(forecasts.map(({ securityId }) => securityId));
  const exceptions = new Map(unfilled.map((row) => [row.securityId, row]));
  if (exceptions.size !== unfilled.length || unfilled.some(({ securityId, date, source, reason }) =>
    !listed.has(securityId) || date !== quarter.entry.date || !source.trim() || !reason.trim())) {
    throw new Error("Verified unfilled orders require dated evidence for the frozen security.");
  }
  const rows = forecasts.map(({ ticker, securityId }) => {
    const quote = prices.get(ticker);
    const match = quote && quote.listingConfirmed && subject(quote).securityId === securityId;
    const observed = match && quote.priceAsOf === quarter.entry.date && Number.isFinite(quote.price) && quote.price > 0;
    const explanation = exceptions.get(securityId);
    if (observed && explanation) throw new Error(`The entry has conflicting fill evidence: ${securityId}.`);
    return { securityId, ticker, entryDate: quarter.entry.date,
      status: observed ? "filled" : explanation ? "verified-unfilled" : "unresolved",
      price: observed ? quote.price : null, quoteDate: match ? quote.priceAsOf : null,
      reason: observed ? null : explanation?.reason ?? (quote && !match ? "unmatched-identity" : "missing-scheduled-close"),
      source: explanation?.source ?? (observed ? quote.source ?? quotes.provenance : null),
    };
  });
  const indexed = new Map(rows.map(({ securityId, status }) => [securityId, status]));
  const coverage = Object.fromEntries(Object.entries(portfolios).map(([id, { intended }]) => {
    const summary = { filledWeight: 0, cashWeight: 0, unresolvedWeight: 0 };
    for (const { securityId, weight } of intended) {
      const status = indexed.get(securityId);
      if (!status) throw new Error(`The portfolio selected a security outside the frozen roster: ${securityId}.`);
      if (status === "filled") summary.filledWeight += weight;
      else if (status === "verified-unfilled") summary.cashWeight += weight;
      else summary.unresolvedWeight += weight;
    }
    return [id, summary];
  }));
  return { rows, coverage };
}
