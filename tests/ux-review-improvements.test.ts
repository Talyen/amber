import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildSearchIndexEntry, toPortfolioEntry, toSearchIndexEntry } from "../src/data/search-index.ts";
import { selectFeaturedSignals } from "../src/lib/featured-signals.ts";
import { computeCompanyValuation, computeScenarioProjection, getScenarioDefaults, type CompanySnapshot } from "../src/lib/finance.ts";
import { formatInsiderName, formatInsiderTitle } from "../src/lib/insider-format.ts";
import { buildCompanyBriefing } from "../src/lib/insights.ts";
import { computePortfolioStress } from "../src/lib/portfolio-stress.ts";

test("formatInsiderName reorders SEC Last First names and preserves corporate entities", () => {
  assert.equal(formatInsiderName("Thiel Peter"), "Peter Thiel");
  assert.equal(formatInsiderName("THIEL PETER"), "Peter Thiel");
  assert.equal(formatInsiderName("COOK TIMOTHY D"), "Timothy D Cook");
  assert.equal(formatInsiderName("Smith John Jr."), "John Smith Jr.");
  assert.equal(formatInsiderName("Doe, Jane"), "Jane Doe");
  assert.equal(formatInsiderName("BERKSHIRE HATHAWAY INC"), "Berkshire Hathaway Inc");
  assert.equal(formatInsiderName("Sequoia Capital Fund, L.P."), "Sequoia Capital Fund, L.P.");
  assert.equal(formatInsiderName("Smith &amp; Partners LLC"), "Smith & Partners LLC");
  assert.equal(formatInsiderTitle("Dir"), "Director");
  assert.equal(formatInsiderTitle("See Remarks below."), "Executive Officer");
});

test("selectFeaturedSignals demotes boilerplate 8-Ks and avoids duplicate headlines", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const entries = [
    { ticker: "V", marketCap: 600_000 },
    { ticker: "NVDA", marketCap: 3_600_000 },
    { ticker: "MSFT", marketCap: 3_640_000 },
    { ticker: "AAPL", marketCap: 5_170_000 },
  ];

  const { featuredDiffs } = selectFeaturedSignals({
    entries,
    trendingTickers: ["NVDA", "V", "MSFT", "AAPL"],
    insiders: [],
    now,
    diffs: [
      {
        id: "v-8k",
        ticker: "V",
        companyName: "Visa Inc.",
        sector: "Financials",
        filingType: "8-K",
        filingDate: "2026-11-23",
        section: "Item 5.02",
        category: "Executive Comp",
        materiality: "High",
        headline: "Executive or Board Change (Item 5.02)",
        summary: "Visa Inc. filed SEC Form 8-K on 2026-11-23 disclosing Executive or Board Change (Item 5.02).",
        priorExcerpt: "",
        currentExcerpt: "",
        signalNote: "",
        source: "edgar",
        accessionNumber: "0001",
      },
      {
        id: "nvda-8k",
        ticker: "NVDA",
        companyName: "NVIDIA Corporation",
        sector: "Technology",
        filingType: "8-K",
        filingDate: "2026-11-23",
        section: "Item 5.02",
        category: "Executive Comp",
        materiality: "High",
        headline: "Executive or Board Change (Item 5.02)",
        summary: "NVIDIA Corporation filed SEC Form 8-K on 2026-11-23 disclosing Executive or Board Change (Item 5.02).",
        priorExcerpt: "",
        currentExcerpt: "",
        signalNote: "",
        source: "edgar",
        accessionNumber: "0002",
      },
      {
        id: "msft-10q",
        ticker: "MSFT",
        companyName: "Microsoft Corporation",
        sector: "Technology",
        filingType: "10-Q",
        filingDate: "2026-11-20",
        section: "MD&A",
        category: "CapEx",
        materiality: "High",
        headline: "Cloud AI infrastructure commitments expanded by $18B",
        summary: "Microsoft disclosed new multi-year data center lease commitments driven by Azure AI demand.",
        priorExcerpt: "",
        currentExcerpt: "",
        signalNote: "",
        source: "edgar",
        accessionNumber: "0003",
      },
      {
        id: "aapl-10k",
        ticker: "AAPL",
        companyName: "Apple Inc.",
        sector: "Technology",
        filingType: "10-K",
        filingDate: "2026-11-18",
        section: "Risk Factors",
        category: "Supply Chain",
        materiality: "High",
        headline: "Added tariff exposure language for Asia-Pacific assembly",
        summary: "Apple updated Item 1A to flag potential margin compression from reciprocal tariffs.",
        priorExcerpt: "",
        currentExcerpt: "",
        signalNote: "",
        source: "edgar",
        accessionNumber: "0004",
      },
    ],
  });

  assert.equal(featuredDiffs[0].id, "msft-10q");
  assert.equal(featuredDiffs[1].id, "aapl-10k");
});

test("Portfolio Stress uses the same Base Case as Studio and applies the top holding shock to IRR", () => {
  const companies = JSON.parse(readFileSync(
    new URL("../src/data/generated/companies.json", import.meta.url), "utf8",
  )) as CompanySnapshot[];
  for (const ticker of ["MSFT", "JPM"]) {
    const company = companies.find((entry) => entry.ticker === ticker);
    assert.ok(company);
    const indexEntry = buildSearchIndexEntry(company, Date.parse(`${company.priceAsOf}T21:00:00Z`));
    const holding = toPortfolioEntry(indexEntry);
    assert.equal("lastFilingDate" in holding, false);
    assert.equal("baseScenario" in toSearchIndexEntry(indexEntry), false);
    const { defaultLens: lens, revGrowth, byLens } = getScenarioDefaults(company, holding.scenarioBasis);
    const studio = computeScenarioProjection(holding.scenarioBasis, {
      lens, revGrowth, targetMargin: byLens[lens].margin, exitMultiple: byLens[lens].multiple,
    });
    assert.ok(studio?.irrPct != null);

    const weights = new Map([[ticker, 1]]);
    const neutral = { multipleCompressionPct: 0, growthHaircutPts: 0, topPositionDrawdownPct: 0 };
    const base = computePortfolioStress([holding], weights, {}, neutral);
    assert.equal(base.irrSource, "base");
    assert.equal(base.stressedThesisIrrPct, null);
    assert.equal(base.stressedModelIrrPct, Number(studio.irrPct.toFixed(1)));
    assert.equal(base.modelIrrDeltaPct, 0);

    const shocked = computePortfolioStress([holding], weights, {}, { ...neutral, topPositionDrawdownPct: -20 });
    assert.equal(shocked.estimatedDrawdownPct, -20);
    assert.ok(shocked.modelIrrDeltaPct != null && shocked.modelIrrDeltaPct < 0);
  }
});

test("dotted legal suffixes preserve organizational owner names", () => {
  assert.equal(formatInsiderName("Silver Lake Technology Investors V, L.P."), "Silver Lake Technology Investors V, L.P.");
});

test("suffixes filed directly after a surname follow the full display name", () => {
  assert.equal(formatInsiderName("Ferguson III Mark E"), "Mark E Ferguson III");
  assert.equal(formatInsiderName("Ferguson, Mark E, III"), "Mark E Ferguson III");
});

function briefingCompany(): CompanySnapshot {
  const companies: CompanySnapshot[] = JSON.parse(readFileSync(
    new URL("../src/data/generated/companies.json", import.meta.url), "utf8",
  ));
  const company = { ...companies[0], sector: "Cloud & Software", sic: 7372, businessFacts: undefined, valuationBusiness: undefined };
  const annuals = [
    ...[[51.2, 100], [64, 104], [80, 108], [100, 112], [125, 116]].map(([revenue, dilutedShares], i) =>
      ({ ...company.annuals[0], fiscalYear: `FY${20 + i}`, revenue, dilutedShares, operatingCashFlow: 30, capex: 5, sbc: 20 })),
    { ...company.annuals[0], fiscalYear: "TTM", revenue: 200, dilutedShares: 118, operatingCashFlow: 60, capex: 20, sbc: 30 },
  ];
  return { ...company, annuals, filingDiffs: [] };
}

test("the briefing measures growth and dilution between fiscal years, not the trailing period", () => {
  const company = briefingCompany();
  const briefing = buildCompanyBriefing(company, computeCompanyValuation(company).series, []);
  assert.equal(briefing.revenueCagr, 25);
  assert.match(briefing.standouts.find(({ id }) => id === "dilution-headwind")!.detail, /116M/);
});

test("the briefing keeps an insider purchase when several other signals apply", () => {
  const company = briefingCompany();
  const briefing = buildCompanyBriefing(company, computeCompanyValuation(company).series, [{
    id: "1", ticker: company.ticker, insiderName: "Doe Jane", insiderTitle: "CEO", transactionType: "Buy",
    shares: 1000, pricePerShare: 100, totalValue: 0.1, transactionDate: "2026-11-20", filingDate: "2026-11-21",
  } as unknown as Parameters<typeof buildCompanyBriefing>[2][number]]);
  assert.deepEqual(briefing.standouts.map(({ id }) => id),
    ["sbc-drag", "dilution-headwind", "capex-surge", "insider-buy"]);
});
