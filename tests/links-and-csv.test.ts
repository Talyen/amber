import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { buildSearchIndexEntry } from "../src/data/search-index.ts";
import type { PublicCompanyPayload } from "../src/lib/agentic-data.ts";
import { buildCompareCompanyHistory, indexCompareHistory } from "../src/lib/compare-history.ts";
import { canonicalComparisonSlug, resolveComparisonTickers, toComparisonEntry } from "../src/lib/compare.ts";
import { COMPANY_CSV_FIELDS, formatCompanyCsv, getCompanyCsvField } from "../src/lib/company-csv.ts";
import { csvCell } from "../src/lib/csv.ts";
import { readExploreLink, writeExploreLink } from "../src/lib/explore-link.ts";
import { downloadCsv, exportComparisonCsv } from "../src/lib/export-csv.ts";
import { arenaPortfolioAnalysisHref, parsePortfolioHoldings, serializePortfolioHoldings } from "../src/lib/portfolio-link.ts";
import { valuationModelFromUrl } from "../src/lib/valuation-link.ts";

const knownTickers = new Map([["AAPL", true], ["MSFT", true], ["NVDA", true]]);

test("portfolio links retain fractional, zero, and Arena sub-tenth allocations", () => {
  const weights = new Map([["AAPL", 0.9975], ["MSFT", 0.0025], ["NVDA", 0]]);
  const restored = parsePortfolioHoldings(serializePortfolioHoldings(weights), knownTickers);
  assert.deepEqual([...restored], [["AAPL", 99.75], ["MSFT", 0.25], ["NVDA", 0]]);

  const legacy = parsePortfolioHoldings("aapl:25,BOGUS:50,MSFT,AAPL:5,NVDA:-10", knownTickers);
  assert.deepEqual([...legacy], [["AAPL", 25], ["MSFT", 10], ["NVDA", 10]]);
  assert.equal(parsePortfolioHoldings("", knownTickers).size, 0);

  const href = arenaPortfolioAnalysisHref([
    { ticker: "AAPL", weightPct: 99.975 },
    { ticker: "MSFT", weightPct: 0.025 },
  ]);
  const url = new URL(href, "https://amber.example");
  assert.equal(url.pathname, "/portfolio");
  assert.deepEqual(
    [...parsePortfolioHoldings(url.searchParams.get("h")!, knownTickers)],
    [["AAPL", 99.975], ["MSFT", 0.025]]
  );
});

const buybacks = { id: "buyback-cannibals", defaultSortKey: "netDilutionCagr", defaultSortDir: "asc" } as const;
const exploreSortKeys = () => ["marketCap", "netDilutionCagr", "trueFcf", "trueFcfMargin", "sbcPctRevenue", "impliedCagr"] as const;

test("Explore links round-trip lens, sort, market cap, and sector-native filters while validating invalid inputs", () => {
  const params = new URLSearchParams("source=shared");
  writeExploreLink(params, {
    sector: "Semiconductors",
    market: "Global",
    sortKey: "marketCap",
    sortDir: "desc",
    fcf: " 20 ",
    sbc: "8",
    imp: "12",
    dil: "0",
    cap: "25",
    shy: "4",
    ptbv: "2.5",
    rotce: "15",
    pffo: "16",
    irr: "12",
  }, buybacks, null);
  assert.deepEqual(readExploreLink(params, null, [buybacks], ["Semiconductors"], exploreSortKeys), {
    lensId: buybacks.id,
    groupBySector: false,
    sector: "Semiconductors",
    market: "Global",
    sortKey: "marketCap",
    sortDir: "desc",
    fcf: "20",
    sbc: "8",
    imp: "12",
    dil: "0",
    cap: "25",
    shy: "4",
    ptbv: "2.5",
    rotce: "15",
    pffo: "16",
    irr: "12",
  });
  assert.equal(params.get("source"), "shared");

  const legacy = new URLSearchParams("sort=trueFcf&sector=Missing&market=Mars&fcf=garbage");
  const state = readExploreLink(legacy, buybacks, [buybacks], ["Semiconductors"], exploreSortKeys);
  assert.equal(state.sortKey, "trueFcf");
  assert.equal(state.sortDir, "desc");
  assert.equal(state.sector, "All");
  assert.equal(state.market, "All");
  assert.equal(state.fcf, "");

  writeExploreLink(legacy, { ...state, sortKey: "marketCap" }, null, buybacks);
  assert.equal(readExploreLink(legacy, buybacks, [buybacks], [], exploreSortKeys).lensId, null);
});

test("valuation URLs resolve legacy tab params and explicit model selections", () => {
  assert.equal(valuationModelFromUrl(new URLSearchParams("tab=dcf&wacc=12&margin=1.5")), "reverse");
  assert.equal(valuationModelFromUrl(new URLSearchParams("tab=dcf&rev=15&exit=22")), "scenario");
  assert.equal(valuationModelFromUrl(new URLSearchParams("tab=dcf")), null);
  assert.equal(valuationModelFromUrl(new URLSearchParams("model=reverse&rev=15&wacc=12")), "reverse");
  assert.equal(valuationModelFromUrl(new URLSearchParams("model=scenario&rev=15&wacc=12")), "scenario");
});

test("comparison slugs reject invalid inputs and canonicalize curated before alphabetical pairs", () => {
  const available = new Set(["NVDA", "AMD", "MSFT", "AAPL", "COST", "META"]);
  assert.deepEqual(resolveComparisonTickers("nvda-vs-amd", available), ["NVDA", "AMD"]);
  assert.deepEqual(resolveComparisonTickers("NVDA-vs-AMD-vs-MSFT-vs-AAPL-vs-COST", available), [
    "NVDA", "AMD", "MSFT", "AAPL", "COST",
  ]);
  for (const slug of [
    "NVDA",
    "NVDA-vs-NOTREAL",
    "NVDA-vs-nvda",
    "NVDA-vs--vs-AMD",
    "NVDA-vs-AMD-vs-MSFT-vs-AAPL-vs-COST-vs-META",
  ]) {
    assert.deepEqual(resolveComparisonTickers(slug, available), [], slug);
  }

  assert.equal(canonicalComparisonSlug(["MSFT", "AAPL"]), "AAPL-vs-MSFT");
  assert.equal(canonicalComparisonSlug(["AMD", "NVDA"]), "NVDA-vs-AMD");
  assert.equal(canonicalComparisonSlug(["AMZN", "AAPL"]), "AAPL-vs-AMZN");
  assert.equal(canonicalComparisonSlug(["AMAT", "AMD"]), "AMD-vs-AMAT");
  assert.equal(canonicalComparisonSlug(["ZZZ", "AAA"]), "AAA-vs-ZZZ");
  assert.equal(canonicalComparisonSlug(["NVDA", "MSFT", "AAPL"]), "NVDA-vs-MSFT-vs-AAPL");
});

describe("Compare history builder", () => {
  it("keeps the latest five fiscal years and withholds misleading margin comparisons", () => {
    const annuals = ["FY20", "FY21", "FY22", "FY23", "FY24", "FY25", "TTM"].map(fiscalYear => ({
      fiscalYear, revenue: fiscalYear === "FY24" ? 0 : 300, dilutedShares: 10,
      operatingCashFlow: 100, capex: 20, sbc: 10, buybacks: 0,
    }));
    const company = { ticker: "TEST", name: "Example", sector: "Technology", annuals };
    const { points } = buildCompareCompanyHistory(company);
    assert.deepEqual(points.map(p => p.fiscalYear), ["FY21", "FY22", "FY23", "FY24", "FY25"]);
    assert.equal(points[3].trueFcfMargin, null);
    assert.equal(points[3].sbcPctRevenue, null);
    assert.equal(points[4].trueFcfMargin, 23.3);
    assert.equal(points[4].sbcPctRevenue, 3.3);
    const bank = buildCompareCompanyHistory({ ...company, sic: 6021 });
    assert.ok(bank.points.every(p => p.trueFcfMargin === null));
    assert.equal(bank.points.at(-1)?.sbcPctRevenue, 3.3);
  });

  it("indexes each series from its first positive value and skips missing share counts", () => {
    const points = [
      { fiscalYear: "FY22", revenue: 0, dilutedShares: 10 },
      { fiscalYear: "FY23", revenue: 50, dilutedShares: 0 },
      { fiscalYear: "FY24", revenue: 125, dilutedShares: 8 },
    ].map((point) => ({ ...point, trueFcfMargin: 0, sbcPctRevenue: 0 }));

    assert.deepEqual(indexCompareHistory(points, "revenue"), [
      { fiscalYear: "FY23", value: 100 },
      { fiscalYear: "FY24", value: 250 },
    ]);
    assert.deepEqual(indexCompareHistory(points, "dilutedShares"), [
      { fiscalYear: "FY22", value: 100 },
      { fiscalYear: "FY24", value: 80 },
    ]);
    assert.deepEqual(indexCompareHistory(points.slice(0, 1), "revenue"), []);
  });
});

const samplePayload: PublicCompanyPayload = {
  ticker: "NVDA",
  name: "NVIDIA, Inc.",
  exchange: "NASDAQ",
  sector: "Semiconductors",
  sector_slug: "semiconductors",
  cik: "0001045810",
  price_usd: 140.5,
  price_as_of: "2026-12-12",
  market_cap_m: 3400000,
  enterprise_value_m: 3380000,
  cash_and_equiv_m: 35000,
  total_debt_m: 15000,
  net_cash_m: 20000,
  latest_period: "TTM Q3 FY27",
  last_filing: { type: "10-Q", date: "2026-11-20", accession_number: "0001045810-26-000100" },
  metrics: {
    revenue_m: 130000,
    reported_fcf_m: 65000,
    sbc_m: 4500,
    sbc_pct_revenue: 3.46,
    true_fcf_m: 60500,
    true_fcf_margin_pct: 46.54,
    diluted_shares_m: 24500,
    net_dilution_4y_cagr_pct: -0.8,
    implied_10y_revenue_cagr_pct: 14.2,
    reverse_dcf: null,
  },
  recent_filing_diffs: [],
  recent_insider_buys: [],
  urls: {
    overview: "https://amberstocks.com/t/NVDA",
    sbc_and_true_fcf: "https://amberstocks.com/t/NVDA/sbc",
    valuation: "https://amberstocks.com/t/NVDA/valuation",
    filings: "https://amberstocks.com/t/NVDA/filings",
    rss: "https://amberstocks.com/t/NVDA/feed.xml",
    embed_sankey: null,
    embed_true_fcf: null,
  },
  attribution: "Source: Amber",
  officialValuation: {
    status: "valued",
    ticker: "NVDA",
    issuerId: "0001045810",
    securityId: "NVDA",
    valuationDate: "2026-12-01",
    filingPeriodEnd: "2026-10-25",
    method: "cappedBlend",
    modelVersion: "operating-v1",
    currency: "USD",
    fairValue: 152.25,
    entryCeiling: 129.41,
    fiveYearTarget: 245.1,
    hurdleRate: 0.1,
    comparison: { price: 140.5, date: "2026-12-12", discount: 0.0772, upside: 0.0836 },
  } as PublicCompanyPayload["officialValuation"],
};

test("company CSV formats escaped rows and scalar IMPORTDATA fields", () => {
  const csv = formatCompanyCsv(samplePayload);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], COMPANY_CSV_FIELDS.join(","));
  assert.ok(lines[1].startsWith('NVDA,"NVIDIA, Inc.",Semiconductors,140.5,2026-12-12,'));
  assert.ok(lines[1].includes(",152.25,245.1,2026-12-01,"));

  assert.deepEqual(getCompanyCsvField(samplePayload, "fair_value_usd"), { ok: true, value: "152.25\n" });
  assert.deepEqual(getCompanyCsvField(samplePayload, "not_a_real_field"), { ok: false });

  const recentListing = { ...samplePayload, metrics: { ...samplePayload.metrics, net_dilution_4y_cagr_pct: null } };
  assert.deepEqual(getCompanyCsvField(recentListing, "net_dilution_4y_cagr_pct"), { ok: true, value: "\n" });
  assert.deepEqual(getCompanyCsvField(samplePayload, "name"), { ok: true, value: "NVIDIA, Inc.\n" });
  assert.deepEqual(getCompanyCsvField(samplePayload, "name", { quoted: true }), { ok: true, value: '"NVIDIA, Inc."\n' });
});

test("CSV downloads keep blob URLs alive, quote control characters, and neutralize formula payloads", async (t) => {
  const events: string[] = [];
  const files: Blob[] = [];
  const link = {
    href: "", download: "",
    click() { events.push("click"); },
    remove() { events.push("remove"); },
  };
  const document = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: () => link, body: { appendChild: () => events.push("append") } },
  });
  t.after(() => {
    if (document) Object.defineProperty(globalThis, "document", document);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(URL, "createObjectURL", (blob: Blob) => {
    files.push(blob);
    return "blob:fixture";
  });
  t.mock.method(URL, "revokeObjectURL", () => events.push("revoke"));

  downloadCsv("fixture.csv", ["A"], [[1]]);
  assert.deepEqual(events, ["append", "click", "remove"]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(events, ["append", "click", "remove", "revoke"]);

  const pilot = PILOT_TICKERS[0];
  const company = toComparisonEntry(buildSearchIndexEntry(pilot, Date.parse(`${pilot.priceAsOf ?? "2026-11-25"}T21:00:00Z`)));
  exportComparisonCsv([{ ...company, name: "First\rSecond", sector: 'Cloud, "Software"\nServices' }]);
  assert.ok((await files[1].text()).includes(`${company.ticker},"First\rSecond","Cloud, ""Software""\nServices",`));
  assert.equal(link.download, `amber-compare-${company.ticker.toLowerCase()}.csv`);

  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("+SUM(A1:A2)"), "'+SUM(A1:A2)");
  assert.equal(csvCell("-1+1"), "'-1+1");
  assert.equal(csvCell("@Home, Inc."), '"\'@Home, Inc."');
  assert.equal(csvCell("\tcmd"), "'\tcmd");
  assert.equal(csvCell("\rcmd"), '"\'\rcmd"');
  assert.equal(csvCell(-12.5), "-12.5");
  assert.equal(csvCell(null), "");
});

test("comparisons preserve cash amounts and leave ratios unavailable without positive revenue", () => {
  const company = buildSearchIndexEntry(PILOT_TICKERS[0], Date.parse("2026-12-01T21:00:00Z"));
  for (const revenue of [0, -1]) {
    const entry = toComparisonEntry({ ...company, revenue, sbcPctRevenue: 0, trueFcfMargin: 0 });
    assert.equal(entry.sbcPctRevenue, null);
    assert.equal(entry.trueFcfMargin, null);
    assert.equal(entry.sbc, company.sbc);
  }
});
