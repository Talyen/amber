import assert from "node:assert/strict";
import { test } from "node:test";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { buildSearchIndexEntry } from "../src/data/search-index.ts";
import { toComparisonEntry } from "../src/lib/compare.ts";
import { normalizeCompanyName } from "../src/lib/company-name.ts";
import { computeAnnualMetrics } from "../src/lib/finance.ts";
import { buildRankingRows, getRankingDefinition, RANKING_DEFINITIONS } from "../src/lib/rankings.ts";
import { loadAppSource } from "./helpers/app-source.ts";

loadAppSource({});

test("normalizeCompanyName handles entities, connectors, brands, possessives, and legal suffixes", () => {
  assert.equal(normalizeCompanyName(""), "");
  assert.equal(normalizeCompanyName("NVIDIA CORP"), "NVIDIA Corp.");
  assert.equal(normalizeCompanyName("Bank OF America CORP"), "Bank of America Corp.");
  assert.equal(normalizeCompanyName("O Reilly Automotive INC"), "O'Reilly Automotive Inc.");
  assert.equal(normalizeCompanyName("Dick'S Sporting Goods INC"), "Dick's Sporting Goods Inc.");
  assert.equal(normalizeCompanyName("AT&amp;T INC"), "AT&T Inc.");
  assert.equal(normalizeCompanyName("EBAY INC"), "eBay Inc.");
  assert.equal(normalizeCompanyName("JPMORGAN CHASE &amp; CO"), "JPMorgan Chase & Co.");
  assert.equal(normalizeCompanyName("ASML HOLDING N.V."), "ASML Holding N.V.");
});

test("markdown, plain-text, and AI context exports handle industrials, banks, and zero-revenue periods", async () => {
  const {
    buildComparisonMarkdown,
    buildTickerAiContext,
    buildTickerMarkdown,
    buildTickerPlainText,
  } = await import("../src/lib/export-markdown.ts");

  const nvda = PILOT_TICKERS.find((company) => company.ticker === "NVDA")!;
  const nvdaSeries = computeAnnualMetrics(nvda.annuals);
  const md = buildTickerMarkdown(nvda, nvdaSeries, 12.4, "https://amber.test");
  assert.match(md, /^### NVIDIA Corporation \(NVDA\): Fundamental Snapshot/);
  assert.match(md, /True Free Cash Flow/);
  assert.match(md, /12\.4%\/yr/);
  assert.match(md, /https:\/\/amber\.test\/t\/NVDA/);

  const plain = buildTickerPlainText(nvda, nvdaSeries, null, "https://amber.test");
  assert.match(plain, /Implied 10Y Revenue Growth: Unavailable/);
  assert.doesNotMatch(plain, /[\u2014\u00b7]/);

  const ai = buildTickerAiContext(nvda, nvdaSeries, 12.4, "https://amber.test");
  assert.match(ai, /Analyze NVIDIA Corporation \(NVDA\)/);
  assert.match(ai, /Financial History \(\$M\):/);

  // Zero-revenue period must format margins as N/A rather than Infinity/NaN.
  const zeroRev = { ...nvda, annuals: [{ ...nvda.annuals[0], fiscalYear: "FY22", revenue: 0 }] };
  const zeroMd = buildTickerMarkdown(zeroRev, computeAnnualMetrics(zeroRev.annuals), null);
  assert.doesNotMatch(zeroMd, /NaN|Infinity/);
  assert.match(zeroMd, /\| FY22 \| \$0M \|/);

  // Financial institutions omit FCF metrics in favor of N/A.
  const bank = { ...nvda, ticker: "JPM", name: "JPMorgan Chase", sector: "Financials" };
  const bankMd = buildTickerMarkdown(bank, computeAnnualMetrics(bank.annuals), null);
  assert.match(bankMd, /True Free Cash Flow:\*\* Unavailable for this sector/);
  assert.match(bankMd, /\| N\/A \|/);

  // Comparison markdown uses canonical pair URL for 2 tickers and query URL for 3+.
  assert.equal(buildComparisonMarkdown([]), "");
  const entryA = toComparisonEntry(buildSearchIndexEntry(nvda, 0));
  const entryB = toComparisonEntry(buildSearchIndexEntry({ ...nvda, ticker: "AAPL", name: "Apple" }, 0));
  const pairMd = buildComparisonMarkdown([entryA, entryB], "https://amber.test");
  assert.match(pairMd, /https:\/\/amber\.test\/compare\/AAPL-vs-NVDA/);
});

test("rankings resolve definitions, apply sector/outlier filters, and sort deterministically", () => {
  assert.equal(getRankingDefinition("unknown-slug"), null);
  for (const def of RANKING_DEFINITIONS) {
    assert.equal(getRankingDefinition(def.slug), def);
  }

  const base = buildSearchIndexEntry(PILOT_TICKERS.find((company) => company.ticker === "NVDA")!, 0);
  const entries = [
    { ...base, ticker: "HIGH", sector: "Cloud & Software", revenue: 2000, marketCap: 20000, sbc: 400, sbcPctRevenue: 20, trueFcf: 800, trueFcfMargin: 40, reportedFcf: 1200, revenueCagr: 25, netDilutionCagr: 3.2, impliedCagr: 8 },
    { ...base, ticker: "CANB", sector: "Consumer & Retail", revenue: 5000, marketCap: 50000, sbc: 50, sbcPctRevenue: 1, trueFcf: 1500, trueFcfMargin: 30, reportedFcf: 1550, revenueCagr: 6, netDilutionCagr: -4.5, impliedCagr: 4 },
    { ...base, ticker: "TINY", sector: "Cloud & Software", revenue: 100, marketCap: 1000, sbc: 40, sbcPctRevenue: 40, trueFcf: 50, trueFcfMargin: 50, reportedFcf: 90, revenueCagr: 40, netDilutionCagr: 5, impliedCagr: 1 },
    { ...base, ticker: "BANK", sector: "Financials", revenue: 10000, marketCap: 100000, priceToTbv: 1.4, scenarioBasis: { ...base.scenarioBasis, equityLensOnly: true } },
    { ...base, ticker: "REIT", sector: "Real Estate & REITs", revenue: 3000, marketCap: 30000, priceToFfo: 14.2, scenarioBasis: { ...base.scenarioBasis, equityLensOnly: true } },
  ];

  assert.deepEqual(buildRankingRows("highest-stock-based-compensation", entries, {}).map((r) => r.entry.ticker), ["HIGH", "CANB"]);
  assert.deepEqual(buildRankingRows("biggest-share-buybacks", entries, {}).map((r) => r.entry.ticker), ["CANB"]);
  assert.deepEqual(buildRankingRows("lowest-implied-growth", entries, {}).map((r) => r.entry.ticker), ["CANB", "HIGH"]);
  assert.deepEqual(buildRankingRows("highest-true-fcf-margin", entries, {}).map((r) => r.entry.ticker), ["HIGH", "CANB"]);
  assert.deepEqual(buildRankingRows("highest-rule-of-40", entries, {}).map((r) => r.entry.ticker), ["HIGH", "CANB"]);
  assert.deepEqual(buildRankingRows("highest-true-fcf-yield", entries, {}).map((r) => r.entry.ticker), ["HIGH", "CANB"]);
  assert.deepEqual(buildRankingRows("cheapest-banks-by-ptbv", entries, {}).map((r) => r.entry.ticker), ["BANK"]);
  assert.deepEqual(buildRankingRows("cheapest-reits-by-pffo", entries, {}).map((r) => r.entry.ticker), ["REIT"]);
  assert.deepEqual(buildRankingRows("most-diluted-tech-stocks", entries, {}).map((r) => r.entry.ticker), ["HIGH"]);
  assert.deepEqual(
    buildRankingRows("largest-insider-buys", entries, {
      CANB: { ticker: "CANB", buyCount: 2, totalBuyValue: 5.5, latestBuyer: "CEO", latestTitle: "CEO", latestDate: "2026-12-01" },
      HIGH: { ticker: "HIGH", buyCount: 1, totalBuyValue: 1.2, latestBuyer: "CFO", latestTitle: "CFO", latestDate: "2026-12-01" },
    }).map((r) => r.entry.ticker),
    ["CANB", "HIGH"],
  );
});
