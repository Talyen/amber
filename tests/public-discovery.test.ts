import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, test } from "node:test";
import { searchIndexHealthErrors } from "../scripts/smoke-prod.ts";
import { buildWeeklySnapshotMarkdown } from "../scripts/update-weekly-snapshot.ts";
import { sanitizeGeneratedCompany } from "../src/data/generated-company-sanitize.ts";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { applyOperatingCompanyValuation, buildSearchIndexEntry, toExploreEntry } from "../src/data/search-index.ts";
import { buildPublicCompanyPayload, formatCompanyMarkdown, screenCompaniesForAgent } from "../src/lib/agentic-data.ts";
import { getCompanyCsvField, toCompanyCsvRecord } from "../src/lib/company-csv.ts";
import { searchCompanies } from "../src/lib/company-search.ts";
import { summarizeSearchIndexCoverage } from "../src/lib/coverage-health.ts";
import { shortDate } from "../src/lib/display-date.ts";
import { computeUpcomingFilings } from "../src/lib/filing-calendar.ts";
import { computeCompanyValuation, reverseDcfTargetMargin, type CompanySnapshot } from "../src/lib/finance.ts";
import { buildIndexNowPayload, INDEXNOW_KEY } from "../src/lib/indexnow.ts";
import { formatInsiderName, formatInsiderTitle } from "../src/lib/insider-format.ts";
import { buildCompanyBriefing, DISCOVERY_LENSES } from "../src/lib/insights.ts";
import { normalizeSavedScreenFilters, normalizeSavedScreenName } from "../src/lib/saved-screens.ts";
import { buildWeeklyRecaps, weekStartMonday } from "../src/lib/weekly-recap.ts";

test("company search prioritizes exact tickers and normalizes typographic apostrophes", () => {
  const dell = { ticker: "DELL", name: "Dell Technologies", sector: "Technology", marketCap: 250 };
  const deere = { ticker: "DE", name: "Deere", sector: "Industrials", marketCap: 100 };
  const entries = [dell, deere];
  assert.deepEqual(searchCompanies(entries, " de ", 1), [deere]);
  assert.deepEqual(searchCompanies(entries, "", 2), [dell, deere]);
  assert.deepEqual(searchCompanies(entries, "industrials", 2), [deere]);
  assert.deepEqual(entries, [dell, deere]);

  const oreilly = { ticker: "ORLY", name: "O'Reilly Automotive Inc.", sector: "Retail" };
  assert.deepEqual(searchCompanies([oreilly], "O’Reilly", 1), [oreilly]);
});

test("shortDate uses UTC year boundaries and rejects impossible calendar dates", (t) => {
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const boundary = new Date("2027-01-01T02:00:00Z");
  assert.equal(boundary.getFullYear(), 2026);
  assert.equal(shortDate("2026-12-31", boundary), "Dec 31, 2026");
  assert.equal(shortDate("2027-01-01", boundary), "Jan 1");

  const now = new Date(2026, 11, 14);
  for (const date of ["2026-13-01", "2026-02-29", "2026-04-31", "2026-12-00"]) {
    assert.equal(shortDate(date, now), date);
  }
  assert.equal(shortDate("2024-02-29T12:00:00Z", now), "Feb 29, 2024");
});

test("generated company snapshots strip legacy $undefined markers without mutating inputs", () => {
  const legacy = {
    ticker: "GSK",
    marketCap: 100000,
    quarterlyFinancials: "$undefined",
    valuationInputs: { valuationShares: 2000, earningsShares: "$undefined", reportedFfo: "$undefined" },
    businessFacts: { reitTaxStatus: "$undefined", other: null },
    annuals: [{ dilutedShares: 2000, fiscalYear: "FY25" }],
  };
  const clean = sanitizeGeneratedCompany(legacy);
  assert.deepEqual(clean, {
    ticker: "GSK",
    marketCap: 100000,
    valuationInputs: { valuationShares: 2000 },
    businessFacts: { other: null },
    annuals: [{ dilutedShares: 2000, fiscalYear: "FY25" }],
  });
  assert.equal(legacy.quarterlyFinancials, "$undefined");
  assert.deepEqual(sanitizeGeneratedCompany(clean), clean);
});

test("IndexNow normalizes relative paths, deduplicates URLs, and rejects foreign hosts", () => {
  const payload = buildIndexNowPayload(
    ["/", "/feed", "https://amberstocks.com/feed", "rankings/highest-true-fcf-margin", "https://example.com/evil", ""],
    "https://amberstocks.com",
    INDEXNOW_KEY
  );
  assert.equal(payload.host, "amberstocks.com");
  assert.equal(payload.keyLocation, `https://amberstocks.com/${INDEXNOW_KEY}.txt`);
  assert.deepEqual(payload.urlList, [
    "https://amberstocks.com/",
    "https://amberstocks.com/feed",
    "https://amberstocks.com/rankings/highest-true-fcf-margin",
  ]);
});

test("saved screen normalization validates names, numeric filter keys, and view query limits", () => {
  assert.equal(normalizeSavedScreenName("  Quality   Banks  "), "Quality Banks");
  assert.equal(normalizeSavedScreenName("a"), null);

  assert.deepEqual(
    normalizeSavedScreenFilters({
      sector: "Financials",
      minRotce: "14",
      maxPtbv: "2.5",
      minShareholderYield: "not-a-number",
      unknownKey: "ignored",
    }),
    { sector: "Financials", minRotce: "14", maxPtbv: "2.5" }
  );
  assert.deepEqual(normalizeSavedScreenFilters({ market: "Global" }), { market: "Global" });
  assert.deepEqual(normalizeSavedScreenFilters({ market: "Mars" }), {});
  const view = { lens: "all", sort: "marketCap", dir: "desc", watchlist: false } as const;
  assert.deepEqual(normalizeSavedScreenFilters({ view: { ...view, query: "nvda" } }).view, { ...view, query: "nvda" });
  assert.equal(normalizeSavedScreenFilters({ view: { ...view, query: "x".repeat(121) } }).view, undefined);
});

test("formatInsiderName reorders SEC names, preserves entities and suffixes, and normalizes titles", () => {
  assert.equal(formatInsiderName("THIEL PETER"), "Peter Thiel");
  assert.equal(formatInsiderName("COOK TIMOTHY D"), "Timothy D Cook");
  assert.equal(formatInsiderName("Ferguson III Mark E"), "Mark E Ferguson III");
  assert.equal(formatInsiderName("Ferguson, Mark E, III"), "Mark E Ferguson III");
  assert.equal(formatInsiderName("BERKSHIRE HATHAWAY INC"), "Berkshire Hathaway Inc");
  assert.equal(formatInsiderName("Silver Lake Technology Investors V, L.P."), "Silver Lake Technology Investors V, L.P.");
  assert.equal(formatInsiderName("Smith &amp; Partners LLC"), "Smith & Partners LLC");
  assert.equal(formatInsiderTitle("Dir"), "Director");
  assert.equal(formatInsiderTitle("See Remarks below."), "Executive Officer");
});

test("company briefing uses fiscal years rather than TTM and retains insider buy standouts", () => {
  const companies: CompanySnapshot[] = JSON.parse(readFileSync(
    new URL("../src/data/generated/companies.json", import.meta.url), "utf8"
  ));
  const base = { ...companies[0], sector: "Cloud & Software", sic: 7372, businessFacts: undefined, valuationBusiness: undefined };
  const annuals = [
    ...[[51.2, 100], [64, 104], [80, 108], [100, 112], [125, 116]].map(([revenue, dilutedShares], i) =>
      ({ ...base.annuals[0], fiscalYear: `FY${20 + i}`, revenue, dilutedShares, operatingCashFlow: 30, capex: 5, sbc: 20 })),
    { ...base.annuals[0], fiscalYear: "TTM", revenue: 200, dilutedShares: 118, operatingCashFlow: 60, capex: 20, sbc: 30 },
  ];
  const company = { ...base, annuals, filingDiffs: [] };
  const series = computeCompanyValuation(company).series;

  const briefing = buildCompanyBriefing(company, series, []);
  assert.equal(briefing.revenueCagr, 25);
  assert.match(briefing.standouts.find(({ id }) => id === "dilution-headwind")!.detail, /116M/);

  const withBuy = buildCompanyBriefing(company, series, [{
    id: "1", ticker: company.ticker, insiderName: "Doe Jane", insiderTitle: "CEO", transactionType: "Buy",
    shares: 1000, pricePerShare: 100, totalValue: 0.1, transactionDate: "2026-11-20", filingDate: "2026-11-21",
  } as unknown as Parameters<typeof buildCompanyBriefing>[2][number]]);
  assert.deepEqual(withBuy.standouts.map(({ id }) => id), ["sbc-drag", "dilution-headwind", "capex-surge", "insider-buy"]);
});

describe("Upcoming filings, coverage health, and lens ordering", () => {
  it("projects 91-day domestic cadences, excludes foreign annuals, and rejects impossible dates", () => {
    const now = Date.parse("2026-11-26T12:00:00Z");
    const company = PILOT_TICKERS[0];
    const entries = (["20-F", "40-F", "10-Q", "10-K"] as const).map((type, index) =>
      buildSearchIndexEntry({
        ...company,
        ticker: type,
        lastFiling: { ...company.lastFiling, type, date: index === 3 ? "2026-09-09" : "2026-08-30" },
      }, now)
    );
    const upcoming = computeUpcomingFilings(entries, now, 30);
    assert.deepEqual(upcoming.map((item) => [item.ticker, item.bucket, item.daysUntil]), [
      ["10-Q", "imminent", 3],
      ["10-K", "two-weeks", 13],
    ]);

    const impossible = {
      ticker: "EX", name: "Example", sector: "Industrials", marketCap: 5000,
      trueFcfMargin: 10, impliedCagr: 3, lastFilingDate: "2025-02-29",
    };
    const mayNow = Date.parse("2025-05-25T12:00:00Z");
    assert.deepEqual(computeUpcomingFilings([impossible], mayNow), []);
    assert.equal(summarizeSearchIndexCoverage([impossible], mayNow).recentFilings90d, 0);
  });

  it("summarizes sector-native coverage and inclusive 90-day filing boundaries", () => {
    const now = Date.parse("2026-11-26T12:00:00Z");
    assert.deepEqual(
      summarizeSearchIndexCoverage([
        { ticker: "JPM", sector: "Financials", priceAsOf: "2026-11-25", dividendYieldPct: 2.3, priceToTbv: 2.4, lastFilingDate: "2026-11-01" },
        { ticker: "O", sector: "Real Estate & REITs", priceAsOf: "2026-11-25", dividendYieldPct: 5.5, priceToTbv: 1.5, priceToFfo: 14.2, lastFilingDate: "2026-11-05" },
        { ticker: "NVDA", sector: "Semiconductors", priceAsOf: "2026-11-25", dividendYieldPct: 0.03, lastFilingDate: "2026-06-01" },
      ], now),
      { totalCompanies: 3, freshQuotes: 3, dividendPayers: 3, banksWithTbv: 1, reitsWithFfo: 1, recentFilings90d: 2 }
    );
    const count = (lastFilingDate: string) =>
      summarizeSearchIndexCoverage([{ ticker: "EX", sector: "Industrials", lastFilingDate }], now).recentFilings90d;
    assert.deepEqual(["2026-08-27", "2026-08-28", "2026-11-26", "2026-11-27"].map(count), [0, 1, 1, 0]);
  });

  it("dated lens rankings match filing dates and tie breaks", () => {
    const base = buildSearchIndexEntry(PILOT_TICKERS[0], Date.parse("2026-12-01T00:00:00Z"));
    const rows = [
      { ...base, ticker: "OLD", marketCap: 1000 },
      { ...base, ticker: "SMALL", marketCap: 10 },
      { ...base, ticker: "LARGE", marketCap: 100 },
    ];
    const summaries = rows.map(row => ({
      ticker: row.ticker, latestDate: row.ticker === "OLD" ? "2026-10-01" : "2026-11-02",
      totalBuyValue: row.ticker === "SMALL" ? 500 : 100, latestBuyer: "Fixture", latestTitle: "Director", buyCount: 1,
    }));
    const context = {
      insiderBuySummaries: Object.fromEntries(summaries.map(item => [item.ticker, item])),
      materialEventSummaries: Object.fromEntries(summaries.map(item => [item.ticker, {
        ticker: item.ticker, filingDate: item.latestDate, section: "8-K", eventCount: 1, headline: "", category: "",
      }])),
    };
    const ranking = (id: string) => {
      const lens = DISCOVERY_LENSES.find(item => item.id === id)!;
      return [...rows].sort((a, b) => lens.sort(a, b, context)).map(row => row.ticker);
    };
    assert.deepEqual(ranking("insider-buys"), ["SMALL", "LARGE", "OLD"]);
    assert.deepEqual(ranking("material-events"), ["LARGE", "SMALL", "OLD"]);
  });
});

test("public payloads, underpriced lens, bounded Reverse DCF statuses, and Explore business rules stay aligned", () => {
  const company: CompanySnapshot = {
    ticker: "NVDA", name: "NVIDIA Corporation", tagline: "Accelerated computing", cik: "0001045810",
    exchange: "NASDAQ", sector: "Technology", price: 140, marketCap: 3_400_000, cashAndEquiv: 38_000, totalDebt: 10_000,
    defaultDcf: { wacc: 10, terminalMultiple: 22, targetFcfMargin: 42, sbcDragPct: 4 },
    lastFiling: { type: "10-K", date: "2026-02-26", periodEnd: "2026-01-26", accessionNumber: "0001045810-26-000010" },
    annuals: [
      { fiscalYear: "FY24", revenue: 60_922, operatingIncome: 32_972, netIncome: 29_760, operatingCashFlow: 28_090, capex: 1_069, sbc: 3_549, buybacks: 9_533, dilutedShares: 24_940 },
      { fiscalYear: "FY25", revenue: 130_497, operatingIncome: 81_453, netIncome: 72_880, operatingCashFlow: 64_089, capex: 3_236, sbc: 4_737, buybacks: 33_706, dilutedShares: 24_650 },
    ],
    filingDiffs: [],
  };

  const payload = buildPublicCompanyPayload(company, []);
  const { defaultDcf, reverseDcf } = computeCompanyValuation(company);
  const now = Date.parse("2026-12-01T21:00:00Z");
  assert.equal(buildSearchIndexEntry(company, now).impliedCagr, Number(reverseDcf!.impliedRevenueCagrPct.toFixed(1)));
  assert.deepEqual(payload.metrics.reverse_dcf, {
    status: "solved",
    implied_revenue_cagr_pct: reverseDcf!.impliedRevenueCagrPct,
    wacc_pct: defaultDcf.wacc,
    terminal_ev_to_true_fcf: defaultDcf.terminalMultiple,
    year_10_reported_fcf_margin_pct: defaultDcf.targetFcfMargin,
    sbc_drag_pct: defaultDcf.sbcDragPct,
    year_10_true_fcf_margin_pct: reverseDcfTargetMargin(defaultDcf.targetFcfMargin, defaultDcf.sbcDragPct),
  });
  assert.equal(Object.hasOwn(payload, "operatingValuationShadow"), false);

  const shadow = {
    ticker: company.ticker, issuerId: company.cik, securityId: "ISIN:US67066G1040", name: company.name,
    status: "valued" as const, formationSession: "2026-12-01", cutoffUtc: "2026-12-01T21:00:00Z",
    benchmarkRate: 0.1, minimumDiscount: 0.2, formationPriceUsdPerShare: 140, capitalizationUsd: 3_400_000_000_000,
    filingAcceptedAt: "2026-11-27T21:00:00Z", filingPeriodEnd: "2026-10-25", provisional: true,
    onFiveYearShortlist: false, fiveYearOperatingCheck: null,
    targets: [
      { years: 3 as const, method: "operatingLead" as const, evidenceStatus: "developmentCandidate" as const, futureUsdPerShare: 200, currentEquivalentUsdPerShare: 150, discountAtSnapshot: 1 / 15, entryCeilingUsdPerShare: 120, fixedGrowthBenchmarksUsdPerShare: { fixed8: 176.36, fixed10: 186.34 } },
      { years: 5 as const, method: "cappedBlend" as const, evidenceStatus: "developmentCandidate" as const, futureUsdPerShare: 322.102, currentEquivalentUsdPerShare: 200, discountAtSnapshot: 0.3, entryCeilingUsdPerShare: 160, fixedGrowthBenchmarksUsdPerShare: { fixed8: 205.71, fixed10: 225.47 } },
    ],
  };
  const entry = buildSearchIndexEntry({ ...company, priceAsOf: shadow.formationSession }, now);
  const matched = applyOperatingCompanyValuation(entry, shadow);
  assert.equal(matched.fairValue, 200);
  const laterClose = applyOperatingCompanyValuation({ ...entry, priceAsOf: "2026-12-02" }, shadow);
  assert.equal(laterClose.fairValueUpsidePct, undefined);
  assert.match(laterClose.fairValueIssue!, /2026-12-01/);
  assert.equal(applyOperatingCompanyValuation({ ...entry, price: 70 }, shadow).fairValueUpsidePct, undefined);

  const underpriced = DISCOVERY_LENSES.find((lens) => lens.id === "underpriced")!;
  assert.equal(underpriced.filter(laterClose), true);
  assert.equal(underpriced.filter(toExploreEntry(laterClose)), true);
  assert.equal(underpriced.filter({ ...laterClose, revenueCagr: -1 }), false);
  const screened = screenCompaniesForAgent([laterClose], { lens: "underpriced" });
  assert.equal(screened.total_matches, 1);
  assert.equal(screened.companies[0].fair_value_upside_pct, null);
  assert.deepEqual(screened.companies[0].underpriced_valuation_basis, {
    as_of: shadow.formationSession, price_usd: 140, upside_pct: (200 / 140 - 1) * 100,
  });

  const aboveRange = buildPublicCompanyPayload({ ...company, marketCap: 1_000_000_000 });
  const belowRange = buildPublicCompanyPayload({ ...company, marketCap: 1, cashAndEquiv: 0, totalDebt: 0 });
  const negativeEv = buildPublicCompanyPayload({ ...company, marketCap: 1 });
  assert.equal(aboveRange.metrics.reverse_dcf?.status, "high");
  assert.equal(belowRange.metrics.reverse_dcf?.status, "low");
  assert.equal(negativeEv.metrics.reverse_dcf?.status, "negative-ev");
  assert.equal(negativeEv.metrics.implied_10y_revenue_cagr_pct, null);
  for (const bounded of [aboveRange, belowRange]) {
    assert.equal(toCompanyCsvRecord(bounded).implied_10y_revenue_cagr_pct, "");
    assert.deepEqual(getCompanyCsvField(bounded, "implied_10y_revenue_cagr_pct"), { ok: true, value: "\n" });
  }
  assert.match(formatCompanyMarkdown(aboveRange), />85\.0%\/yr/);
  assert.match(formatCompanyMarkdown(belowRange), /<-25\.0%\/yr/);

  const gs = buildSearchIndexEntry({
    ticker: "GS", cik: "0000886982", sector: "Fintech & Data", name: "Goldman Sachs", exchange: "NYSE",
    marketCap: 10000, cashAndEquiv: 100, totalDebt: 200, price: 120,
    annuals: [{ fiscalYear: "FY25", revenue: 1000, operatingCashFlow: 450, capex: 50, sbc: 20, buybacks: 50, dilutedShares: 100 }],
    defaultDcf: { wacc: 10, terminalMultiple: 20, targetFcfMargin: 20, sbcDragPct: 2 },
    lastFiling: { date: "2026-01-30" }, sic: 6211,
  }, now);
  const cashMachines = DISCOVERY_LENSES.find(lens => lens.id === "cash-machines")!;
  assert.equal(cashMachines.filter(gs), false);
  assert.equal(cashMachines.filter(toExploreEntry(gs)), false);
});

test("weekly recaps, weekly snapshot markdown, and smoke health checks enforce data contracts", () => {
  assert.equal(weekStartMonday("2026-12-18"), "2026-12-14");
  assert.equal(weekStartMonday("2026-12-20"), "2026-12-14");
  assert.equal(weekStartMonday("invalid"), null);

  const recaps = buildWeeklyRecaps(
    [
      { id: "d1", ticker: "NVDA", companyName: "NVIDIA", sector: "Semiconductors", filingType: "10-Q", filingDate: "2026-12-16", accessionNumber: "0001", section: "Risk Factors", category: "Supply", materiality: "High", headline: "Export rules", summary: "Updated", signalNote: "Supply", source: "edgar-llm", priorExcerpt: "", currentExcerpt: "" },
      { id: "d2", ticker: "AAPL", companyName: "Apple", sector: "Technology", filingType: "10-K", filingDate: "2026-12-09", accessionNumber: "0002", section: "MD&A", category: "Margins", materiality: "Watch", headline: "Minor", summary: "Ignored", signalNote: "Minor", source: "edgar-llm", priorExcerpt: "", currentExcerpt: "" },
    ],
    [
      { id: "i1", ticker: "MSFT", insiderName: "Jane Doe", insiderTitle: "Director", transactionType: "Buy", shares: 1000, pricePerShare: 400, totalValue: 0.4, filingDate: "2026-12-17", accessionNumber: "0003" },
      { id: "i2", ticker: "MSFT", insiderName: "John Doe", insiderTitle: "CFO", transactionType: "Sell", shares: 1000, pricePerShare: 400, totalValue: 0.4, filingDate: "2026-12-17", accessionNumber: "0004" },
    ]
  );
  assert.equal(recaps.length, 1);
  assert.equal(recaps[0].diffs.length, 1);
  assert.equal(recaps[0].insiderBuys.length, 1);

  const snapEntry = { exchange: "NASDAQ", priceAsOf: "2026-12-17", reportedFcf: 1000, sbc: 600, revenue: 2800, scenarioBasis: { equityLensOnly: false } };
  const md = buildWeeklySnapshotMarkdown(
    [
      { ...snapEntry, ticker: "PLTR", name: "Palantir", sector: "Software", marketCap: 150000, sbcPctRevenue: 21.5, trueFcfMargin: 19.2, netDilutionCagr: 3.1, impliedCagr: 26.4 },
      { ...snapEntry, ticker: "AAPL", name: "Apple Inc.", sector: "Hardware", marketCap: 3500000, sbcPctRevenue: 2.9, trueFcfMargin: 24.8, netDilutionCagr: -2.7, impliedCagr: 10.5 },
    ] as unknown as Parameters<typeof buildWeeklySnapshotMarkdown>[0],
    [
      { ticker: "AAPL", filing_date: "2026-12-12", insider_name: "Jane Doe", insider_title: "Director", total_value_m: 1.25 },
      { ticker: "AAPL", filing_date: "2026-12-12", insider_name: "Jane Doe", insider_title: "Director", total_value_m: 0.064 },
    ],
    "2026-12-18"
  );
  assert.ok(md.indexOf("[PLTR](https://amberstocks.com/t/PLTR/sbc)") < md.indexOf("[AAPL](https://amberstocks.com/t/AAPL/sbc)"));
  assert.ok(md.includes("$1.25M") && md.includes("$64K"));

  const now = Date.parse("2026-11-25T21:00:00Z");
  const nvda = { ticker: "NVDA", sector: "Semiconductors", price: 100, marketCap: 100_000, priceAsOf: "2026-11-24",
    fairValue: 120, officialValuation: { ticker: "NVDA", status: "valued", fairValue: 120, fiveYearTarget: 180,
      comparison: { price: 100 }, valuationDate: "2026-11-24", modelVersion: "v1", securityId: "nvda-common" } };
  const jpm = { ...nvda, ticker: "JPM", sector: "Fintech & Data", impliedCagr: null, valuationBusiness: "financial" as const,
    fairValue: undefined, officialValuation: { ticker: "JPM", status: "unavailable", reason: "Incomplete filing history" } };
  assert.deepEqual(searchIndexHealthErrors([nvda, jpm], now), []);
  const errors = searchIndexHealthErrors([
    { ...nvda, priceToFfo: 19, fairValue: 99 },
    { ...jpm, priceAsOf: "2026-11-01", impliedCagr: 52.4, fairValue: 99 },
  ], now);
  assert.ok(errors.some((error) => error.includes("Reverse DCF") && error.includes("JPM")));
  assert.ok(errors.some((error) => error.includes("Price / FFO") && error.includes("NVDA")));
  assert.ok(errors.some((error) => error.includes("official valuation for NVDA")));
});
