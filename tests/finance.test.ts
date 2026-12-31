import { SCENARIO_INPUT_RANGES } from "../src/lib/valuation-presets.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeAnnualMetrics,
  formatCurrencyCompact,
  computeEnterpriseValue,
  computeFinancialSectorMetrics,
  computeFiveYearScenario,
  computeGroundedDefaultDcf,
  computeNetDilutionCagr,
  computeRevenueCagr,
  isFinancialInstitution,
  reverseDcfTargetMargin,
  solveReverseDcf,
  type AnnualFinancials,
  type CompanySnapshot,
} from "../src/lib/finance.ts";

describe("Amber finance engine", () => {
  const sampleAnnuals: AnnualFinancials[] = [
    {
      fiscalYear: "FY21",
      revenue: 10000,
      operatingCashFlow: 3500,
      capex: 500,
      sbc: 400,
      buybacks: 1000,
      dilutedShares: 1000,
    },
    {
      fiscalYear: "FY22",
      revenue: 12000,
      operatingCashFlow: 4200,
      capex: 600,
      sbc: 450,
      buybacks: 1200,
      dilutedShares: 980,
    },
    {
      fiscalYear: "FY23",
      revenue: 14500,
      operatingCashFlow: 5100,
      capex: 700,
      sbc: 500,
      buybacks: 1500,
      dilutedShares: 960,
    },
    {
      fiscalYear: "FY24",
      revenue: 17000,
      operatingCashFlow: 6200,
      capex: 800,
      sbc: 550,
      buybacks: 1800,
      dilutedShares: 940,
    },
    {
      fiscalYear: "TTM",
      revenue: 18000,
      operatingCashFlow: 6600,
      capex: 850,
      sbc: 560,
      buybacks: 1900,
      dilutedShares: 935,
    },
  ];

  it("computes True FCF and guards zero revenue / zero SBC on negative FCF", () => {
    const metrics = computeAnnualMetrics([
      {
        fiscalYear: "FY24",
        revenue: 1000,
        operatingCashFlow: 50,
        capex: 200,
        sbc: 0,
        buybacks: 0,
        dilutedShares: 100,
      },
      {
        fiscalYear: "FY25",
        revenue: 0,
        operatingCashFlow: 0,
        capex: 0,
        sbc: 0,
        buybacks: 0,
        dilutedShares: 100,
      },
    ]);

    assert.equal(metrics[0].reportedFcf, -150);
    assert.equal(metrics[0].trueFcf, -150);
    assert.equal(metrics[0].sbcPctReportedFcf, null);
    assert.equal(metrics[1].trueFcfMargin, 0);
    assert.equal(Number.isFinite(metrics[1].sbcPctRevenue), true);
  });

  it("excludes TTM from computeNetDilutionCagr so annualization is not understated", () => {
    const fiveYears = [{ ...sampleAnnuals[0], fiscalYear: "FY20", dilutedShares: 1020 }, ...sampleAnnuals];
    const withTtm = computeNetDilutionCagr(fiveYears);
    const fyOnly = computeNetDilutionCagr(fiveYears.filter((a) => a.fiscalYear !== "TTM"));
    assert.equal(withTtm, fyOnly);
    assert.ok(withTtm !== null && withTtm < -1.9 && withTtm > -2.2);
    assert.equal(computeAnnualMetrics(sampleAnnuals).at(-1)?.yoyShareChangePct, null);
  });

  it("measures the share trend over exactly four fiscal years", () => {
    const row = (fiscalYear: string, dilutedShares: number) => ({ ...sampleAnnuals[0], fiscalYear, dilutedShares });
    assert.equal(computeNetDilutionCagr([row("FY23", 100), row("FY24", 90), row("FY25", 81)]), null);
    assert.equal(computeNetDilutionCagr([row("FY20", 0), row("FY21", 0), row("FY25", 81)]), null);
    const trend = computeNetDilutionCagr([row("FY20", 500), row("FY21", 10000), row("FY23", 8000), row("FY25", 6561)]);
    assert.ok(trend !== null && Math.abs(trend + 10) < 1e-10);
  });

  it("withholds a share trend the latest filing contradicts, in either direction", () => {
    const history = [100, 100, 100, 100, 80].map((dilutedShares, i) =>
      ({ ...sampleAnnuals[0], fiscalYear: `FY${21 + i}`, dilutedShares }));
    const withLatest = (dilutedShares: number) =>
      computeNetDilutionCagr([...history, { ...sampleAnnuals[0], fiscalYear: "TTM", dilutedShares }]);
    assert.notEqual(withLatest(100), null);
    assert.equal(withLatest(101), null);
    assert.notEqual(withLatest(60), null);
    assert.equal(withLatest(59), null);
    assert.equal(withLatest(0), null);
  });

  it("annualizes changes across missing fiscal years", () => {
    const annuals = [
      { ...sampleAnnuals[0], fiscalYear: "FY2021", revenue: 100, dilutedShares: 100 },
      { ...sampleAnnuals[3], fiscalYear: "FY24", revenue: 133.1, dilutedShares: 72.9 },
      sampleAnnuals[4],
    ];
    assert.ok(Math.abs(computeRevenueCagr(annuals) - 10) < 1e-10);
    assert.equal(computeAnnualMetrics(annuals)[1].yoyShareChangePct, null);
  });

  it("displays the same minimum target margin that Reverse DCF models", () => {
    const targetTrueFcfMarginPct = reverseDcfTargetMargin(2, 0.5);
    const result = solveReverseDcf({
      enterpriseValue: 100,
      baseRevenue: 100,
      waccPct: 9.5,
      terminalMultiple: 15,
      targetTrueFcfMarginPct,
      currentTrueFcfMarginPct: 5,
    });
    assert.equal(targetTrueFcfMarginPct, 2);
    assert.ok(Math.abs(result.year10TrueFcf / result.year10Revenue * 100 - targetTrueFcfMarginPct) < 1e-10);
  });

  it("reports a growth clamp only when enterprise value falls outside the solved range", () => {
    const inputs = {
      baseRevenue: 100,
      waccPct: 10,
      terminalMultiple: 20,
      targetTrueFcfMarginPct: 15,
      currentTrueFcfMarginPct: 15,
      horizonYears: 1,
    };
    const high = 100 * 1.8495 * 0.15 * 21 / 1.1;
    assert.equal(solveReverseDcf({ ...inputs, enterpriseValue: high }).clamped, null);
    assert.equal(solveReverseDcf({ ...inputs, enterpriseValue: high + 1 }).clamped, "high");
  });

  it("handles negative EV cleanly in solveReverseDcf without crashing or clamping to -25%", () => {
    const res = solveReverseDcf({
      enterpriseValue: -500,
      baseRevenue: 1000,
      waccPct: 10,
      terminalMultiple: 18,
      targetTrueFcfMarginPct: 20,
      currentTrueFcfMarginPct: 15,
    });
    assert.equal(res.clamped, "negative-ev");
    assert.equal(res.impliedRevenueCagrPct, 0);
  });

  it("flags high/low clamps in solveReverseDcf and solves accurately within bounds", () => {
    const normal = solveReverseDcf({
      enterpriseValue: 100_000,
      baseRevenue: 17_000,
      waccPct: 9.5,
      terminalMultiple: 20,
      targetTrueFcfMarginPct: 28,
      currentTrueFcfMarginPct: 25,
    });
    assert.equal(normal.clamped, null);
    assert.ok(normal.impliedRevenueCagrPct > 0 && normal.impliedRevenueCagrPct < 20);

    const extremeHigh = solveReverseDcf({
      enterpriseValue: 50_000_000,
      baseRevenue: 100,
      waccPct: 12,
      terminalMultiple: 15,
      targetTrueFcfMarginPct: 10,
      currentTrueFcfMarginPct: 5,
    });
    assert.equal(extremeHigh.clamped, "high");
  });

  it("produces smooth grounded default DCF assumptions and valid 5-year scenarios", () => {
    const dcf = computeGroundedDefaultDcf(sampleAnnuals);
    assert.ok(dcf.terminalMultiple >= 13 && dcf.terminalMultiple <= 22);
    assert.ok(dcf.targetFcfMargin > 10 && dcf.targetFcfMargin <= 55);

    const ev = computeEnterpriseValue({
      marketCap: 150_000,
      totalDebt: 5_000,
      cashAndEquiv: 20_000,
    } as CompanySnapshot);
    assert.equal(ev, 135_000);

    const scenario = computeFiveYearScenario({
      currentPrice: 150,
      dilutedShares: 940,
      baseRevenue: 17_000,
      currentTrueFcfMarginPct: 28,
      netCash: 15_000,
      revGrowthPct: 12,
      targetTrueFcfMarginPct: 30,
      exitMultiple: 20,
    });
    assert.ok(scenario.fairValueToday > 0);
    assert.ok(Number.isFinite(scenario.irrPct));
  });

  it("uses the same cash-flow schedule for fair value and expected return", () => {
    const inputs = {
      currentPrice: 20,
      dilutedShares: 100,
      baseRevenue: 1000,
      currentTrueFcfMarginPct: 20,
      targetTrueFcfMarginPct: 20,
      netCash: 0,
      revGrowthPct: 0,
      exitMultiple: 10,
      hurdleRatePct: 10,
    };
    for (const netCash of [0, 500, -500]) {
      const value = computeFiveYearScenario({ ...inputs, netCash });
      assert.ok(Math.abs(value.fairValueToday - (20 + netCash / 100)) < 1e-10);
      const atFairValue = computeFiveYearScenario({ ...inputs, netCash, currentPrice: value.fairValueToday });
      assert.ok(atFairValue.irrPct !== null && Math.abs(atFairValue.irrPct - 10) < 1e-10);
      assert.equal(value.yr5TargetPrice, 20 + netCash / inputs.dilutedShares);
    }
    assert.equal(computeFiveYearScenario({ ...inputs, netCash: -2500 }).yr5TargetPrice, 0);
    assert.equal(computeFiveYearScenario({ ...inputs, netCash: 2500 }).irrPct, null);
  });

  it("exposes the modeled recurring cash and constant interest at each forecast horizon", () => {
    const inputs = {
      currentPrice: 20,
      dilutedShares: 100,
      baseRevenue: 1_000,
      currentTrueFcfMarginPct: 10,
      targetTrueFcfMarginPct: 20,
      netCash: -100,
      revGrowthPct: 10,
      terminalGrowthPct: 3,
      exitMultiple: 15,
      annualAfterTaxInterest: 12,
      interimCashFlow: (metric: number) => metric - 2,
    };
    const result = computeFiveYearScenario(inputs);
    const steps = result.annualForecasts!;
    assert.deepEqual(steps.map(({ year, afterTaxInterest }) => [year, afterTaxInterest]), [
      [1, 12], [2, 12], [3, 12], [4, 12], [5, 12],
    ]);
    assert.equal(steps[0].revenueBase, 1_100);
    assert.equal(steps[2].dilutedShares, 100);
    assert.equal(steps[4].revenueBase, result.yr5Rev);
    assert.equal(steps[4].recurringCashFlow, result.yr5RecurringCashFlow);
    assert.equal(computeFiveYearScenario({ ...inputs, annualAfterTaxInterest: undefined }).annualForecasts?.[4].afterTaxInterest, null);
  });

  it("computes Financials & REIT valuation metrics (P/B, ROE, P/E, Book Value/Share)", () => {
    assert.equal(isFinancialInstitution({ sic: 6021, sector: "Fintech & Data" }), true);
    assert.equal(isFinancialInstitution({ sic: 6798, sector: "Industrials" }), true);
    assert.equal(isFinancialInstitution({ sic: 3674, sector: "Semiconductors" }), false);

    const metrics = computeFinancialSectorMetrics({
      sector: "Financials",
      marketCap: 200_000,
      annuals: [
        { ...sampleAnnuals[0], stockholdersEquity: 80_000, netIncome: 12_000, dilutedShares: 1_000 },
        { ...sampleAnnuals[2], stockholdersEquity: 100_000, netIncome: 16_000, dilutedShares: 1_000 },
      ],
    });
    assert.equal(metrics.priceToBook, 2);
    assert.equal(metrics.roePct, 16);
    assert.equal(metrics.peRatio, 12.5);
    assert.equal(metrics.bookValuePerShare, 100);
    assert.ok(metrics.equityCagrPct !== null && metrics.equityCagrPct > 0);
  });
});

it("compact amounts below one thousand preserve dollars and cents", () => {
  assert.equal(formatCurrencyCompact(0.0003), "$300");
  assert.equal(formatCurrencyCompact(-0.00000049), "−$0.49");
  assert.equal(formatCurrencyCompact(0.001), "$1K");
  assert.equal(formatCurrencyCompact(0.9996), "$1M");
  assert.equal(formatCurrencyCompact(999.4), "$999M");
  assert.equal(formatCurrencyCompact(-999.6), "−$1.0B");
  assert.equal(formatCurrencyCompact(999_499), "$999B");
  assert.equal(formatCurrencyCompact(999_500), "$1.00T");
});

it("the scenario margin slider changes the result across its whole range", () => {
  const value = (targetTrueFcfMarginPct: number) => computeFiveYearScenario({
    baseRevenue: 1000, currentTrueFcfMarginPct: 50, targetTrueFcfMarginPct, revGrowthPct: 10,
    exitMultiple: 20, dilutedShares: 100, currentPrice: 50, netCash: 0,
  }).fairValueToday;
  assert.ok(value(SCENARIO_INPUT_RANGES.margin.max) > value(65));
});

import { test } from "node:test";
import { resolveLiveValuationInput } from "../src/data/live-valuation-inputs.ts";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { buildSearchIndexEntry } from "../src/data/search-index.ts";
import {
  buildScenarioBasis,
  computeBalanceSheetHealth,
  computeBaseCaseValuation,
  computeCapitalAllocationMix,
  computeCompanyValuation,
  computeQuarterlyMomentum,
  computeScenarioProjection,
  computeShareholderYieldMetrics,
  evaluateValuationSnapshot,
  scenarioIrrLabel,
} from "../src/lib/finance.ts";
import { annualGrowth, financialSummary, fiscalTrends } from "../src/lib/financial-trends.ts";
import { isFreshPriceDate } from "../src/lib/market-price.ts";
import { indexPriceAndFundamentals } from "../src/lib/price-fundamentals.ts";
import { computePresetExpectedReturn, evaluateValuationTriggers, type SavedValuationPreset } from "../src/lib/valuation-presets.ts";

describe("Financial trends, momentum, shareholder yield, and price-vs-fundamentals", () => {
  it("computes 4-interval fiscal growth, leaves gaps visible, and avoids misleading loss growth", () => {
    const row = {
      revenue: 200, operatingCashFlow: 45, capex: 5, sbc: 10, buybacks: 0, dilutedShares: 10,
      operatingIncome: 20, netIncome: 10, stockholdersEquity: 90, cashAndEquiv: 20, totalDebt: 30,
    };
    const history = ["FY20", "FY2021", "FY23", "FY24", "FY25", "TTM"].map((fiscalYear, i) =>
      ({ ...row, fiscalYear, revenue: i === 1 ? 100 : 200 }));
    const points = fiscalTrends(history);
    assert.deepEqual(points.map(p => p.revenue), [100, null, 200, 200, 200]);
    assert.equal(points[2].eps, 1);
    assert.equal(points[2].fcf, 4);
    assert.equal(points[2].trueMargin, 15);
    assert.equal(financialSummary(history, "NVDA", false).salesGrowth, 18.9);
    assert.equal(financialSummary(history, "NVDA", false).roic, 15.8);
    assert.equal(financialSummary(history, "ZION", true).roic, null);
    for (const series of [[0, 1], [-1, 2], [1, -1], [1], [null, 5]]) assert.equal(annualGrowth(series), null);
    assert.equal(fiscalTrends([{ ...history[0], dilutedShares: 0 }])[0].eps, null);
    assert.equal(fiscalTrends([{ ...history[0], netIncome: null }])[0].eps, null);
  });

  it("computes quarterly momentum, capital allocation, balance sheet health, and shareholder yield", () => {
    const quarter = (fiscalYear: string, revenue = 100, dilutedShares = 100): AnnualFinancials => ({
      fiscalYear, revenue, operatingCashFlow: 40, capex: 5, sbc: 5, buybacks: 0, dilutedShares,
    });
    const gap = computeQuarterlyMomentum(["24Q2", "24Q4", "25Q1", "25Q3"].map((l) => quarter(l)));
    assert.equal(gap.ttmTrueFcfMarginPct, null);
    assert.equal(gap.qoqShareChangePct, null);

    const contiguous = computeQuarterlyMomentum([
      quarter("2024Q3"), quarter("24Q4"), quarter("25Q1"), quarter("2025Q2", 100, 98),
    ]);
    assert.equal(contiguous.ttmTrueFcfMarginPct, 30);
    assert.equal(contiguous.qoqShareChangePct, -2);

    const yoy = computeQuarterlyMomentum([
      quarter("24Q1", 100, 100), quarter("24Q4", 100, 108), quarter("25Q1", 100, 110), quarter("25Q2", 100, 115),
    ]);
    assert.deepEqual(yoy.quarters.map((r) => r.yoyShareChangePct), [null, null, 10, null]);

    const mix = computeCapitalAllocationMix([
      { fiscalYear: "FY24", revenue: 1000, operatingCashFlow: 400, capex: 100, rdExpense: 150, sbc: 30, buybacks: 200, dividendsPaid: 50, dilutedShares: 100 },
      { fiscalYear: "FY25", revenue: 1200, operatingCashFlow: 500, capex: 100, rdExpense: 150, sbc: 30, buybacks: 200, dividendsPaid: 50, dilutedShares: 98 },
      { fiscalYear: "TTM", revenue: 1250, operatingCashFlow: 520, capex: 110, rdExpense: 160, sbc: 30, buybacks: 210, dividendsPaid: 50, dilutedShares: 97 },
    ]);
    assert.equal(mix?.years, 2);
    assert.equal(mix?.total, 1000);

    const [latest] = computeAnnualMetrics([{
      fiscalYear: "FY25", revenue: 2000, operatingCashFlow: 600, capex: 100, sbc: 50, buybacks: 100,
      dilutedShares: 100, operatingIncome: 500, depreciationAmortization: 100,
    }]);
    const health = computeBalanceSheetHealth({ cashAndEquiv: 200, totalDebt: 1400 }, latest, 22, 10);
    assert.equal(health.netDebtToEbitda, 2);
    assert.equal(health.roicSpreadPct, 12);
    assert.equal(health.cashConversionPct, 90);

    const [noDa] = computeAnnualMetrics([{
      fiscalYear: "FY25", revenue: 100, operatingIncome: 25, operatingCashFlow: 20, capex: 2, sbc: 1, buybacks: 0, dilutedShares: 10,
    }]);
    assert.equal(computeBalanceSheetHealth({ totalDebt: 75, cashAndEquiv: 25 }, noDa, null, 10).netDebtToEbitda, null);

    const yieldMetrics = computeShareholderYieldMetrics({
      sector: "Industrials & Materials", marketCap: 100_000,
      annuals: [{ fiscalYear: "FY25", revenue: 25_000, operatingCashFlow: 9_000, capex: 1_000, sbc: 500, buybacks: 2_500, dividendsPaid: 3_000, dilutedShares: 1_000, netIncome: 4_000, depreciationAmortization: 2_000 }],
    });
    assert.equal(yieldMetrics.totalShareholderYieldPct, 5);
    assert.equal(yieldMetrics.dividendPayoutTrueFcfPct, 40);
  });

  it("indexes price vs fundamentals cleanly across negative FCF, TTM refresh, and short/long year labels", () => {
    const company = { price: 125, priceHistory: [{ fiscalYear: "FY22", price: 50 }, { fiscalYear: "FY23", price: 100 }] };
    const rev = indexPriceAndFundamentals(company, [
      { fiscalYear: "FY22", revenue: 0, dilutedShares: 10, trueFcf: -5 },
      { fiscalYear: "FY23", revenue: 10, dilutedShares: 10, trueFcf: -3 },
      { fiscalYear: "FY24", revenue: 30, dilutedShares: 20, trueFcf: 5 },
    ]);
    assert.equal(rev?.fundLabel, "Revenue / Share");
    assert.deepEqual(rev?.indexed.map(p => [p.fiscalYear, p.priceIdx, p.fundIdx]), [["FY23", 100, 100], ["FY24", 125, 150]]);

    const fcf = indexPriceAndFundamentals(company, [
      { fiscalYear: "FY22", revenue: 10, dilutedShares: 10, trueFcf: 10 },
      { fiscalYear: "FY23", revenue: 20, dilutedShares: 10, trueFcf: -20 },
      { fiscalYear: "FY24", revenue: 30, dilutedShares: 10, trueFcf: 20 },
    ]);
    assert.deepEqual(fcf?.indexed.map(({ fundIdx }) => fundIdx), [100, -200, 200]);

    assert.equal(indexPriceAndFundamentals(company, [
      { fiscalYear: "FY23", revenue: 0, dilutedShares: 10, trueFcf: -10 },
      { fiscalYear: "FY24", revenue: 20, dilutedShares: 10, trueFcf: 20 },
    ]), null);

    const ttm = indexPriceAndFundamentals(
      { ...company, priceHistory: [...company.priceHistory, { fiscalYear: "TTM", price: 90 }] },
      ["FY22", "FY23", "TTM"].map(fiscalYear => ({ fiscalYear, revenue: 20, dilutedShares: 10, trueFcf: 5 }))
    );
    assert.deepEqual(ttm?.indexed.map(p => p.price), [50, 100, 125]);
    assert.deepEqual(
      indexPriceAndFundamentals(company, ["FY2022", "FY2023"].map(fiscalYear => ({ fiscalYear, dilutedShares: 10, trueFcf: 50, revenue: 100 })))?.indexed.map(p => p.price),
      [50, 100]
    );
  });
});

const pilotNvda = PILOT_TICKERS.find(({ ticker }) => ticker === "NVDA")!;
const pilotAsOf = Date.parse(`${pilotNvda.priceAsOf ?? "2026-11-25"}T21:00:00Z`);

test("quote freshness, scenario parity, bank/REIT lenses, and filing repairs stay consistent", () => {
  assert.equal(isFreshPriceDate("2026-11-22", Date.parse("2026-11-30T04:59:59Z")), true);
  assert.equal(isFreshPriceDate("2026-11-22", Date.parse("2026-11-30T05:00:00Z")), false);
  assert.equal(isFreshPriceDate("2026-06-30", Date.parse("2026-06-30T03:59:59Z")), false);
  assert.equal(isFreshPriceDate("2026-06-30", Date.parse("2026-06-30T04:00:00Z")), true);

  const snapshot = { ...pilotNvda, priceAsOf: "2026-11-22" };
  for (const instant of ["2026-11-30T04:59:59Z", "2026-11-30T05:00:00Z"]) {
    const now = Date.parse(instant);
    assert.deepEqual(evaluateValuationSnapshot(snapshot, { hasFreshQuote: isFreshPriceDate(snapshot.priceAsOf, now) }), evaluateValuationSnapshot(snapshot, now));
  }

  const annual = { ...pilotNvda.annuals.at(-1)!, fiscalYear: "FY25", revenue: 1000, operatingIncome: 150, operatingCashFlow: 180, sbc: 20, capex: 30, dilutedShares: 100 };
  const paritySnap = { ...pilotNvda, price: 50, marketCap: 4000, cashAndEquiv: 300, totalDebt: 100, annuals: [annual, { ...annual, fiscalYear: "TTM", revenue: 1200, operatingIncome: 360 }] };
  const preset: SavedValuationPreset = { ticker: paritySnap.ticker, lens: "ebit", revGrowth: 10, targetMargin: 25, exitMultiple: 20, updatedAt: "2026-11-25" };
  const basis = buildScenarioBasis(paritySnap, pilotAsOf);
  const studio = computeScenarioProjection(basis, preset)!;
  const entry = buildSearchIndexEntry(paritySnap, pilotAsOf);
  assert.equal(computePresetExpectedReturn(preset, entry)?.irrPct, studio.irrPct);
  assert.equal(evaluateValuationTriggers([{ ...preset, id: "test" }], new Map([[entry.ticker, entry]]), studio.irrPct!)[0]?.irrPct, studio.irrPct);

  const bank = { ...pilotNvda, ticker: "SYNTHETIC", cik: "9999999999", sector: "Fintech & Data", sic: 6021, annuals: pilotNvda.annuals.map((a) => ({ ...a, netIncome: a.revenue * 0.2 })) };
  const bankEntry = buildSearchIndexEntry(bank, pilotAsOf);
  assert.equal(bankEntry.impliedCagr, null);
  assert.equal(computeBaseCaseValuation(bank, pilotAsOf)?.lens, "pe");
  assert.equal(computeScenarioProjection(bankEntry.scenarioBasis, { lens: "fcf", revGrowth: 10, targetMargin: 20, exitMultiple: 15 }), null);

  const baseline = resolveLiveValuationInput(pilotNvda);
  const alternate = { ...baseline, defaultDcf: { wacc: 15, terminalMultiple: 39, targetFcfMargin: 54, sbcDragPct: 1 } };
  assert.deepEqual(computeCompanyValuation(baseline), computeCompanyValuation(alternate));
  assert.deepEqual([scenarioIrrLabel("fcf"), scenarioIrrLabel("ebit"), scenarioIrrLabel("pe"), scenarioIrrLabel("ffo")],
    ["Enterprise IRR", "Enterprise IRR", "Equity IRR", "Equity IRR"]);
});

test("filing repairs, Up-C share corrections, broken-input withholding, and REIT FFO enforce valuation bounds", () => {
  const now = Date.parse("2026-11-27");
  const annual = { ...pilotNvda.annuals.at(-1)!, fiscalYear: "FY26", revenue: 30000, dilutedShares: 154 };
  const sandisk = { ...pilotNvda, ticker: "SNDK", cik: "0002023554", price: 95, marketCap: 13518, priceAsOf: "2026-11-25", annuals: [{ ...annual, periodEndDate: "2026-10-02", totalDebt: null }] };
  assert.equal(buildSearchIndexEntry(sandisk, now).scenarioBasis.dilutedShares, 1232);
  assert.equal(buildSearchIndexEntry({ ...sandisk, ticker: "GIS", cik: "0000040704", annuals: [{ ...annual, periodEndDate: "2024-05-26", revenue: 2038 }] }, now).revenue, 19857.2);
  assert.equal(buildSearchIndexEntry({ ...sandisk, ticker: "ORCL", cik: "0001341439", cashAndEquiv: 37077, totalDebt: 0, annuals: [{ ...annual, periodEndDate: "2026-08-31", totalDebt: null }] }, now).scenarioBasis.netCash, 37077 - 125337);
  const gme = buildSearchIndexEntry({ ...sandisk, ticker: "GME", cik: "0001326380", cashAndEquiv: 5060, totalDebt: 0, annuals: [{ ...annual, periodEndDate: "2026-08-01", dilutedShares: 592.6, totalDebt: null }] }, now).scenarioBasis;
  assert.equal(gme.dilutedShares, 449.1);

  const goodAnnual = { ...pilotNvda.annuals.at(-1)!, fiscalYear: "FY26", periodEndDate: "2026-09-30", revenue: 2000, operatingCashFlow: 600, capex: 50, sbc: 40, dilutedShares: 100, totalDebt: 0, cashAndEquiv: 50 };
  const goodSnap = { ...pilotNvda, ticker: "GOOD", cik: "8800000", annuals: [goodAnnual], marketCap: 100, price: 1, priceAsOf: "2026-11-25", cashAndEquiv: 50, totalDebt: 0, lastFiling: { ...pilotNvda.lastFiling, periodEnd: "2026-09-30" } };
  assert.ok(buildSearchIndexEntry(goodSnap, now).fairValueUpsidePct! > 300);
  assert.match(buildSearchIndexEntry({ ...goodSnap, marketCap: 1000 }, now).fairValueIssue!, /share count/);
  assert.match(buildSearchIndexEntry({ ...goodSnap, annuals: [{ ...goodAnnual, totalDebt: null }] }, now).fairValueIssue!, /debt/);
  assert.match(buildSearchIndexEntry({ ...goodSnap, totalDebt: 20000, annuals: [{ ...goodAnnual, totalDebt: 20000 }] }, now).fairValueIssue!, /common equity/);

  const upcSnap = { ...pilotNvda, ticker: "RENAMED", cik: "0001837240", annuals: [{ ...pilotNvda.annuals.at(-1)!, periodEndDate: "2026-09-26", dilutedShares: 132, netIncome: 28 }], lastFiling: { ...pilotNvda.lastFiling, periodEnd: "2026-09-26" } };
  const upcBasis = buildScenarioBasis(resolveLiveValuationInput(upcSnap), pilotAsOf);
  assert.equal(upcBasis.dilutedShares, 605.70344);
  assert.equal(upcBasis.earningsShares, 132);

  const regAnnual = { ...pilotNvda.annuals.at(-1)!, fiscalYear: "FY25", periodEndDate: "2025-12-31", revenue: 1554, dilutedShares: 2, dividendsPaid: 480 };
  const reg = buildSearchIndexEntry({ ...pilotNvda, ticker: "REG", cik: "0000910606", sector: "Industrials & Materials", price: 75.52, marketCap: 13830, priceAsOf: "2026-11-25", annuals: [regAnnual], lastFiling: { ...pilotNvda.lastFiling, periodEnd: "2025-12-31" } }, now);
  assert.equal(reg.baseScenario?.lens, "ffo");
  assert.equal(computePresetExpectedReturn({ ...reg.baseScenario!, ticker: "REG", updatedAt: "2026-11-27" }, reg)?.fairValueToday, reg.fairValue);
  assert.match(buildSearchIndexEntry({ ...pilotNvda, ticker: "NOFFO", cik: "0000000001", sector: "Real Estate & REITs", price: 75.52, marketCap: 13830, priceAsOf: "2026-11-25", annuals: [{ ...regAnnual, dilutedShares: 182.234 }], lastFiling: { ...pilotNvda.lastFiling, periodEnd: "2025-12-31" } }, now).fairValueIssue!, /funds from operations/);
});

import { computeScenarioReturn, measureShareTrend } from "../src/lib/finance.ts";

test("measureShareTrend enforces 4-year span and withholds structural breaks", () => {
  const row = (fiscalYear: string, dilutedShares: number): AnnualFinancials => ({
    fiscalYear, revenue: 1000, operatingCashFlow: 200, capex: 20, sbc: 10, buybacks: 0, dilutedShares,
  });
  const steady = [row("FY21", 100), row("FY22", 102), row("FY23", 104), row("FY24", 106), row("FY25", 108)];
  assert.ok(measureShareTrend(steady) !== null);
  // Fewer than 4 fiscal intervals -> withheld
  assert.equal(measureShareTrend(steady.slice(1)), null);
  // TTM diverging > 25% from latest fiscal year -> withheld
  assert.equal(measureShareTrend([...steady, row("TTM", 140)]), null);
  // Single-year > 25% drop (spin-off / redemption) -> withheld
  assert.equal(measureShareTrend([row("FY21", 100), row("FY22", 70), row("FY23", 72), row("FY24", 74), row("FY25", 76)]), null);
  // Single-year > 75% jump (IPO conversion / merger) -> withheld
  assert.equal(measureShareTrend([row("FY21", 100), row("FY22", 180), row("FY23", 182), row("FY24", 184), row("FY25", 186)]), null);
  // Zero share count on boundary year -> withheld
  assert.equal(measureShareTrend([row("FY21", 0), row("FY22", 100), row("FY23", 100), row("FY24", 100), row("FY25", 100)]), null);
});

test("computeScenarioReturn floors negative equity values at zero without returning negative prices", () => {
  const result = computeScenarioReturn(
    { price: 10, dilutedShares: 100, netCash: -10_000, revenue: 500, trueFcfMargin: 5, operatingMargin: 5, netMargin: 5, equityLensOnly: false },
    { lens: "fcf", revGrowth: 0, targetMargin: 5, exitMultiple: 10 }
  );
  assert.ok(result !== null);
  assert.equal(result.fairValueToday, 0);
  assert.equal(result.yr5TargetPrice, 0);
  assert.equal(result.upsidePct, -100);
});
