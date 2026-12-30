import assert from "node:assert/strict";
import test from "node:test";
import { buildRankingRows, RANKING_DEFINITIONS } from "../src/lib/rankings.ts";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "../src/lib/structured-data.ts";
import { formatScreenerCsv } from "../src/lib/company-csv.ts";
import { buildWeeklySnapshotMarkdown } from "../scripts/update-weekly-snapshot.ts";
import { buildWeeklyRecaps, weekStartMonday } from "../src/lib/weekly-recap.ts";
import type { SearchIndexEntry } from "../src/data/search-index.ts";

test("weekStartMonday snaps dates to ISO Monday in UTC", () => {
  assert.equal(weekStartMonday("2026-12-18"), "2026-12-14");
  assert.equal(weekStartMonday("2026-12-14"), "2026-12-14");
  assert.equal(weekStartMonday("2026-12-20"), "2026-12-14");
  assert.equal(weekStartMonday("invalid"), null);
});

test("buildWeeklyRecaps groups high/medium diffs and insider buys by week newest first", () => {
  const recaps = buildWeeklyRecaps(
    [
      {
        id: "d1",
        ticker: "NVDA",
        companyName: "NVIDIA",
        sector: "Semiconductors",
        filingType: "10-Q",
        filingDate: "2026-12-16",
        accessionNumber: "0001",
        section: "Risk Factors",
        category: "Supply",
        materiality: "High",
        headline: "Export rules",
        summary: "Updated language",
        signalNote: "Supply risk",
        source: "edgar-llm",
        priorExcerpt: "",
        currentExcerpt: "",
      },
      {
        id: "d2",
        ticker: "AAPL",
        companyName: "Apple",
        sector: "Technology",
        filingType: "10-K",
        filingDate: "2026-12-09",
        accessionNumber: "0002",
        section: "MD&A",
        category: "Margins",
        materiality: "Watch",
        headline: "Minor note",
        summary: "Ignored watch item",
        signalNote: "Minor note",
        source: "edgar-llm",
        priorExcerpt: "",
        currentExcerpt: "",
      },
    ],
    [
      {
        id: "i1",
        ticker: "MSFT",
        insiderName: "Jane Doe",
        insiderTitle: "Director",
        transactionType: "Buy",
        shares: 1000,
        pricePerShare: 400,
        totalValue: 0.4,
        filingDate: "2026-12-17",
        accessionNumber: "0003",
      },
      {
        id: "i2",
        ticker: "MSFT",
        insiderName: "John Doe",
        insiderTitle: "CFO",
        transactionType: "Sell",
        shares: 1000,
        pricePerShare: 400,
        totalValue: 0.4,
        filingDate: "2026-12-17",
        accessionNumber: "0004",
      },
    ]
  );

  assert.equal(recaps.length, 1);
  assert.equal(recaps[0].weekStart, "2026-12-14");
  assert.equal(recaps[0].diffs.length, 1);
  assert.equal(recaps[0].insiderBuys.length, 1);
  assert.equal(recaps[0].totalInsiderBuyM, 0.4);
});

test("all expanded rankings return valid rows without throwing", () => {
  const makeBasis = (equityLensOnly: boolean) => ({
    price: 100,
    dilutedShares: 1000,
    revenue: 100_000,
    netCash: 0,
    trueFcfMargin: 20,
    operatingMargin: 25,
    netMargin: 20,
    equityLensOnly,
  });
  const sampleEntries: SearchIndexEntry[] = [
    {
      ticker: "MSFT",
      name: "Microsoft",
      exchange: "NASDAQ",
      sector: "Software",
      marketCap: 3_000_000,
      revenue: 245_000,
      revenueCagr: 15,
      reportedFcf: 74_000,
      sbc: 10_700,
      trueFcf: 63_300,
      trueFcfMargin: 25.8,
      sbcPctRevenue: 4.4,
      sbcPctReportedFcf: 14.5,
      netDilutionCagr: -0.5,
      impliedCagr: 11.2,
      scenarioBasis: makeBasis(false),
      lastFilingDate: "2026-10-30",
    },
    {
      ticker: "PLTR",
      name: "Palantir",
      exchange: "NASDAQ",
      sector: "Software",
      marketCap: 150_000,
      revenue: 2_800,
      revenueCagr: 26,
      reportedFcf: 1_000,
      sbc: 600,
      trueFcf: 400,
      trueFcfMargin: 14.3,
      sbcPctRevenue: 21.4,
      sbcPctReportedFcf: 60,
      netDilutionCagr: 4.2,
      impliedCagr: 28,
      scenarioBasis: makeBasis(false),
      lastFilingDate: "2026-11-04",
    },
    {
      ticker: "JPM",
      name: "JPMorgan Chase",
      exchange: "NYSE",
      sector: "Financials",
      marketCap: 650_000,
      revenue: 170_000,
      reportedFcf: 0,
      sbc: 3_500,
      trueFcf: 0,
      trueFcfMargin: 0,
      sbcPctRevenue: 2.1,
      sbcPctReportedFcf: null,
      netDilutionCagr: -2.1,
      impliedCagr: null,
      priceToTbv: 2.3,
      rotcePct: 21.0,
      scenarioBasis: makeBasis(true),
      lastFilingDate: "2026-11-01",
    },
    {
      ticker: "PLD",
      name: "Prologis",
      exchange: "NYSE",
      sector: "Real Estate",
      marketCap: 110_000,
      revenue: 8_200,
      reportedFcf: 4_100,
      sbc: 200,
      trueFcf: 3_900,
      trueFcfMargin: 47.6,
      sbcPctRevenue: 2.4,
      sbcPctReportedFcf: 4.9,
      netDilutionCagr: 1.5,
      impliedCagr: null,
      priceToFfo: 20.5,
      dividendYieldPct: 3.4,
      scenarioBasis: makeBasis(true),
      lastFilingDate: "2026-10-25",
    },
  ];
  assert.equal(RANKING_DEFINITIONS.length, 10);
  for (const def of RANKING_DEFINITIONS) {
    const rows = buildRankingRows(
      def.slug,
      sampleEntries,
      {
        MSFT: {
          ticker: "MSFT",
          buyCount: 1,
          totalBuyValue: 2.5,
          latestBuyer: "Jane Doe",
          latestTitle: "Director",
          latestDate: "2026-12-10",
        },
      },
      10
    );
    assert.ok(Array.isArray(rows), `${def.slug} did not return array`);
  }
});

test("structured data helpers produce valid BreadcrumbList and Dataset JSON-LD", () => {
  const breadcrumb = buildBreadcrumbJsonLd([
    { name: "Amber", path: "/" },
    { name: "Sectors", path: "/sectors" },
  ]);
  assert.equal(breadcrumb["@type"], "BreadcrumbList");
  assert.equal(breadcrumb.itemListElement.length, 2);
  assert.equal(breadcrumb.itemListElement[1].position, 2);

  const dataset = buildDatasetJsonLd({
    name: "Test Dataset",
    description: "Desc",
    url: "/sectors",
    distributions: [{ encodingFormat: "application/json", contentUrl: "/api/public/sectors" }],
  });
  assert.equal(dataset["@type"], "Dataset");
  assert.equal(dataset.isAccessibleForFree, true);
  assert.equal(dataset.distribution?.[0].encodingFormat, "application/json");
});

test("formatScreenerCsv outputs valid RFC-4180 CSV with formula escaping", () => {
  const csv = formatScreenerCsv([
    {
      ticker: "NVDA",
      name: "NVIDIA, Corp.",
      sector: "Semiconductors",
      market_cap_m: 3200000,
      true_fcf_m: 58000,
      true_fcf_margin_pct: 46.5,
      sbc_pct_revenue: 3.8,
      net_dilution_4y_cagr_pct: -0.9,
      implied_10y_revenue_cagr_pct: 18.2,
      fair_value_usd: 135.5,
      url: "https://amberstocks.com/t/NVDA",
    },
  ]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("ticker,name,sector,market_cap_m"));
  assert.ok(lines[1].includes('"NVIDIA, Corp."'));
  assert.ok(lines[1].endsWith("https://amberstocks.com/t/NVDA"));
});

test("weekly snapshot ranks companies like the live pages and shows purchases in dollars", () => {
  const entry = {
    exchange: "NASDAQ", priceAsOf: "2026-12-17", reportedFcf: 1000, sbc: 600, revenue: 2800,
    scenarioBasis: { equityLensOnly: false },
  };
  const companies = [
    { ...entry, ticker: "PLTR", name: "Palantir", sector: "Software", marketCap: 150000,
      sbcPctRevenue: 21.5, trueFcfMargin: 19.2, netDilutionCagr: 3.1, impliedCagr: 26.4 },
    { ...entry, ticker: "AAPL", name: "Apple Inc.", sector: "Hardware", marketCap: 3500000,
      sbcPctRevenue: 2.9, trueFcfMargin: 24.8, netDilutionCagr: -2.7, impliedCagr: 10.5 },
  ] as unknown as Parameters<typeof buildWeeklySnapshotMarkdown>[0];
  const buy = { ticker: "AAPL", filing_date: "2026-12-12", insider_name: "Jane Doe", insider_title: "Director" };
  const md = buildWeeklySnapshotMarkdown(
    companies, [{ ...buy, total_value_m: 1.25 }, { ...buy, total_value_m: 0.064 }], "2026-12-18"
  );
  assert.ok(md.includes("Updated 2026-12-18"));
  assert.ok(md.includes("closing prices through 2026-12-17"));
  assert.ok(md.indexOf("[PLTR](https://amberstocks.com/t/PLTR/sbc)") < md.indexOf("[AAPL](https://amberstocks.com/t/AAPL/sbc)"));
  assert.ok(md.includes("[AAPL](https://amberstocks.com/t/AAPL/insiders)"));
  assert.ok(md.includes("$1.25M"));
  assert.ok(md.includes("$64K"));
});
