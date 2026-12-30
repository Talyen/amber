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
  computeLatestRevenueGrowth,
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
    assert.equal(computeLatestRevenueGrowth(annuals), null);
    assert.equal(computeAnnualMetrics(annuals)[1].yoyShareChangePct, null);
    assert.equal(computeLatestRevenueGrowth(sampleAnnuals), (2500 / 14500) * 100);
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
