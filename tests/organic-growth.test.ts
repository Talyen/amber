import assert from "node:assert/strict";
import test from "node:test";
import { applyOperatingCompanyValuation, buildSearchIndexEntry, toExploreEntry } from "../src/data/search-index.ts";
import {
  buildPublicCompanyPayload,
  formatCompanyMarkdown,
  screenCompaniesForAgent,
  sectorSlug,
} from "../src/lib/agentic-data.ts";
import { computeCompanyValuation, reverseDcfTargetMargin, type CompanySnapshot } from "../src/lib/finance.ts";
import { buildCompanyBriefing, DISCOVERY_LENSES } from "../src/lib/insights.ts";
import { getCompanyCsvField, toCompanyCsvRecord } from "../src/lib/company-csv.ts";
import { extractSiteHost } from "../src/lib/site.ts";

test("extractSiteHost cleanly derives bare host for watermarks and embeds", () => {
  assert.equal(extractSiteHost("https://amber.finance"), "amber.finance");
  assert.equal(extractSiteHost("https://amber.finance/"), "amber.finance");
  assert.equal(
    extractSiteHost("https://amber-theta-three.vercel.app"),
    "amber-theta-three.vercel.app"
  );
  assert.equal(extractSiteHost("http://localhost:3000/t/NVDA"), "localhost:3000");
});

test("sectorSlug normalizes sector names cleanly", () => {
  assert.equal(sectorSlug("Technology"), "technology");
  assert.equal(sectorSlug("Consumer Discretionary"), "consumer-discretionary");
  assert.equal(sectorSlug("Energy & Materials"), "energy-and-materials");
});

test("buildPublicCompanyPayload and formatCompanyMarkdown produce citation-ready agent output", () => {
  const company: CompanySnapshot = {
    ticker: "NVDA",
    name: "NVIDIA Corporation",
    tagline: "Accelerated computing & AI infrastructure",
    cik: "0001045810",
    exchange: "NASDAQ",
    sector: "Technology",
    price: 140,
    marketCap: 3_400_000,
    cashAndEquiv: 38_000,
    totalDebt: 10_000,
    defaultDcf: {
      wacc: 10,
      terminalMultiple: 22,
      targetFcfMargin: 42,
      sbcDragPct: 4,
    },
    lastFiling: {
      type: "10-K",
      date: "2026-02-26",
      periodEnd: "2026-01-26",
      accessionNumber: "0001045810-26-000010",
    },
    annuals: [
      {
        fiscalYear: "FY24",
        revenue: 60_922,
        operatingIncome: 32_972,
        netIncome: 29_760,
        operatingCashFlow: 28_090,
        capex: 1_069,
        sbc: 3_549,
        buybacks: 9_533,
        dilutedShares: 24_940,
      },
      {
        fiscalYear: "FY25",
        revenue: 130_497,
        operatingIncome: 81_453,
        netIncome: 72_880,
        operatingCashFlow: 64_089,
        capex: 3_236,
        sbc: 4_737,
        buybacks: 33_706,
        dilutedShares: 24_650,
      },
    ],
    filingDiffs: [],
  };

  const payload = buildPublicCompanyPayload(company, []);
  assert.equal(payload.ticker, "NVDA");
  assert.equal(payload.sector_slug, "technology");
  assert.ok(payload.urls.overview.endsWith("/t/NVDA"));
  assert.ok(payload.urls.sbc_and_true_fcf.endsWith("/t/NVDA/sbc"));
  assert.ok(payload.urls.valuation.endsWith("/t/NVDA/valuation"));
  assert.ok(payload.urls.rss.endsWith("/t/NVDA/feed.xml"));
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
  assert.doesNotMatch(formatCompanyMarkdown(payload), /Five-year operating valuation/);
  const shadow = {
    ticker: company.ticker,
    issuerId: company.cik,
    securityId: "ISIN:US67066G1040",
    name: company.name,
    status: "valued" as const,
    formationSession: "2026-12-01",
    cutoffUtc: "2026-12-01T21:00:00Z",
    benchmarkRate: 0.1,
    minimumDiscount: 0.2,
    formationPriceUsdPerShare: 140,
    capitalizationUsd: 3_400_000_000_000,
    filingAcceptedAt: "2026-11-27T21:00:00Z",
    filingPeriodEnd: "2026-10-25",
    provisional: true,
    onFiveYearShortlist: false,
    fiveYearOperatingCheck: null,
    targets: [
      { years: 3 as const, method: "operatingLead" as const, evidenceStatus: "developmentCandidate" as const, futureUsdPerShare: 200, currentEquivalentUsdPerShare: 150, discountAtSnapshot: 1 / 15, entryCeilingUsdPerShare: 120, fixedGrowthBenchmarksUsdPerShare: { fixed8: 176.36, fixed10: 186.34 } },
      { years: 5 as const, method: "cappedBlend" as const, evidenceStatus: "developmentCandidate" as const, futureUsdPerShare: 322.102, currentEquivalentUsdPerShare: 200, discountAtSnapshot: 0.3, entryCeilingUsdPerShare: 160, fixedGrowthBenchmarksUsdPerShare: { fixed8: 205.71, fixed10: 225.47 } },
      { years: 7 as const, method: "cappedBlend" as const, evidenceStatus: "exploratory" as const, futureUsdPerShare: 380, currentEquivalentUsdPerShare: 195, discountAtSnapshot: 11 / 39, entryCeilingUsdPerShare: 156, fixedGrowthBenchmarksUsdPerShare: { fixed8: 239.94, fixed10: 272.82 } },
    ],
  };
  const withShadow = buildPublicCompanyPayload(company, [], shadow);
  assert.deepEqual(withShadow.operatingValuation, shadow);
  assert.deepEqual(withShadow.operatingValuationShadow, shadow);
  assert.match(formatCompanyMarkdown(withShadow), /Five-year operating valuation/);
  const entry = buildSearchIndexEntry({ ...company, priceAsOf: shadow.formationSession }, now);
  const matched = applyOperatingCompanyValuation(entry, shadow);
  assert.equal(matched.fairValue, 200);
  assert.ok(Math.abs(matched.fairValueUpsidePct! - (200 / 140 - 1) * 100) < 1e-10);
  const laterClose = applyOperatingCompanyValuation({ ...entry, priceAsOf: "2026-12-02" }, shadow);
  assert.equal(laterClose.fairValue, 200);
  assert.equal(laterClose.fairValueUpsidePct, undefined);
  assert.match(laterClose.fairValueIssue!, /2026-12-01/);
  const differentPrice = applyOperatingCompanyValuation({ ...entry, price: 70 }, shadow);
  assert.equal(differentPrice.fairValueUpsidePct, undefined);
  const underpriced = DISCOVERY_LENSES.find((lens) => lens.id === "underpriced")!;
  assert.ok(laterClose.revenueCagr! > 0);
  assert.equal(underpriced.filter(laterClose), true);
  const explore = toExploreEntry(laterClose);
  assert.equal(Object.hasOwn(explore, "operatingValuation"), false);
  assert.equal(Object.hasOwn(explore, "operatingValuationShadow"), false);
  assert.equal(underpriced.filter(explore), true);
  assert.equal(underpriced.filter({ ...laterClose, revenueCagr: -1 }), false);
  assert.ok(laterClose.officialValuation?.status === "valued");
  assert.equal(underpriced.filter({ ...laterClose, officialValuation: { ...laterClose.officialValuation, formationMarketCapUsd: 99_000_000_000 } }), false);
  const narrowDiscount = { ...laterClose.officialValuation, comparison: { ...laterClose.officialValuation.comparison, discount: 0.19 } };
  assert.equal(underpriced.filter({ ...laterClose, officialValuation: narrowDiscount }), false);
  const legacy = { ...entry, operatingValuation: undefined, fairValueUpsidePct: 20, trueFcfMargin: 15 };
  assert.equal(underpriced.filter(legacy), false);
  const screened = screenCompaniesForAgent([laterClose], { lens: "underpriced" });
  assert.equal(screened.total_matches, 1);
  assert.deepEqual(screened.companies[0].operatingValuation, shadow);
  assert.deepEqual(screened.companies[0].operatingValuationShadow, shadow);
  assert.equal(screened.companies[0].fair_value_upside_pct, null);
  assert.deepEqual(screened.companies[0].underpriced_valuation_basis, {
    as_of: shadow.formationSession, price_usd: 140, upside_pct: (200 / 140 - 1) * 100,
  });
  assert.match(formatCompanyMarkdown(withShadow), /3 years \| \$200.00 \| \$120.00/);
  assert.match(formatCompanyMarkdown(withShadow), /provisional earnings-release data/);
  assert.match(formatCompanyMarkdown(withShadow), /Five-year estimate of value at the formation close: \$200.00 per share/);
  assert.match(formatCompanyMarkdown(withShadow), /formation price is 30.0% below that estimate/);
  assert.match(formatCompanyMarkdown(withShadow), /5 years \| \$322.10 \| \$160.00/);
  const premium = { ...shadow, formationPriceUsdPerShare: 230, targets: shadow.targets.map(target => target.years === 5 ? { ...target, discountAtSnapshot: -0.15 } : target) };
  assert.match(formatCompanyMarkdown(buildPublicCompanyPayload(company, [], premium)), /formation price is 15.0% above that estimate/);
  assert.match(formatCompanyMarkdown(withShadow), /7 years \(exploratory\) \| \$380.00/);
  assert.match(formatCompanyMarkdown(withShadow), /8% and 10% annual growth are \$239.94 and \$272.82/);
  assert.match(formatCompanyMarkdown(withShadow), /filing history does not support/);
  const scenario = { filedSalesGrowth: 0.15, requiredSalesGrowth: 0.2, requiredTerminalRevenueUsd: 2e10,
    exitOperatingEarningsMultiple: 15, entryCeilingUsdPerShare: 115, clearsOperatingHurdle: false };
  const scenarioText = formatCompanyMarkdown(buildPublicCompanyPayload(company, [], { ...shadow, fiveYearOperatingCheck: scenario }));
  assert.match(scenarioText, /year-five revenue of \$20B, equivalent to 20% annual growth/);
  assert.match(scenarioText, /recorded close was above that ceiling/);

  const md = formatCompanyMarkdown(payload);
  assert.ok(md.includes("# NVIDIA Corporation (NVDA)"));
  assert.ok(md.includes("True FCF (FCF − SBC)"));
  assert.ok(md.includes("/t/NVDA/valuation"));
  const high = { ...company, marketCap: 1_000_000_000 };
  const aboveRange = buildPublicCompanyPayload(high);
  assert.equal(aboveRange.metrics.implied_10y_revenue_cagr_pct, 85);
  assert.equal(aboveRange.metrics.reverse_dcf?.status, "high");
  assert.equal(buildSearchIndexEntry(high, now).impliedCagr, null);
  assert.match(formatCompanyMarkdown(aboveRange), /Reverse DCF Priced-In 10Y Growth \| >85\.0%\/yr/);
  const low = { ...company, marketCap: 1, cashAndEquiv: 0, totalDebt: 0 };
  const belowRange = buildPublicCompanyPayload(low);
  assert.equal(belowRange.metrics.reverse_dcf?.status, "low");
  assert.equal(buildSearchIndexEntry(low, now).impliedCagr, null);
  assert.match(formatCompanyMarkdown(belowRange), /Reverse DCF Priced-In 10Y Growth \| <-25\.0%\/yr/);
  for (const bounded of [aboveRange, belowRange]) {
    assert.equal(toCompanyCsvRecord(bounded).implied_10y_revenue_cagr_pct, "");
    assert.deepEqual(getCompanyCsvField(bounded, "implied_10y_revenue_cagr_pct"), { ok: true, value: "\n" });
  }
  const unresolved = { ...company, marketCap: 1 };
  const noEnterpriseValue = buildPublicCompanyPayload(unresolved);
  assert.equal(noEnterpriseValue.metrics.reverse_dcf?.status, "negative-ev");
  assert.equal(noEnterpriseValue.metrics.reverse_dcf?.implied_revenue_cagr_pct, null);
  assert.equal(noEnterpriseValue.metrics.implied_10y_revenue_cagr_pct, null);
  assert.equal(buildSearchIndexEntry(unresolved, now).impliedCagr, null);
  assert.match(formatCompanyMarkdown(noEnterpriseValue), /Reverse DCF Priced-In 10Y Growth \| N\/A/);
  const briefing = buildCompanyBriefing(low, computeCompanyValuation(low).series, null, []);
  assert.equal(briefing.pillars.find(({ id }) => id === "expectations")?.verdict, "Priced-in growth unavailable");
  assert.ok(briefing.pillars.some(({ id }) => id === "cash"));
  const roundingBoundary = buildPublicCompanyPayload({ ...company, marketCap: 3_224_000 });
  assert.equal(roundingBoundary.metrics.implied_10y_revenue_cagr_pct, 15.85);
  assert.equal(toCompanyCsvRecord(roundingBoundary).implied_10y_revenue_cagr_pct, 15.85);
  assert.match(formatCompanyMarkdown(roundingBoundary), /Reverse DCF Priced-In 10Y Growth \| 15\.9%\/yr/);
});

test("Explore applies the same business classification as the full index in discovery lenses", () => {
  const entry = buildSearchIndexEntry({
    ticker: "GS", cik: "0000886982", sector: "Fintech & Data", name: "Goldman Sachs", exchange: "NYSE",
    marketCap: 10000, cashAndEquiv: 100, totalDebt: 200, price: 120,
    annuals: [{ fiscalYear: "FY25", revenue: 1000, operatingCashFlow: 450, capex: 50, sbc: 20, buybacks: 50, dilutedShares: 100 }],
    defaultDcf: { wacc: 10, terminalMultiple: 20, targetFcfMargin: 20, sbcDragPct: 2 },
    lastFiling: { date: "2026-01-30" }, sic: 6211,
  }, Date.now());
  const lens = DISCOVERY_LENSES.find(lens => lens.id === "cash-machines")!;
  assert.equal(lens.filter(entry), false);
  assert.equal(lens.filter(toExploreEntry(entry)), false);
});
