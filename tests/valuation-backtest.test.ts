import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareForecasts, readObservations } from "../scripts/valuation-backtest-metrics.ts";
import * as valuation from "../src/lib/finance.ts";

function panel(year: number) {
  const observation = {
    formation: `${year}-06-30`,
    snapshot: {
      ticker: "SAMPLE", price: 20, priceAsOf: `${year}-06-30`, sector: "Cloud & Software",
      cashAndEquiv: 10, totalDebt: 4,
      annuals: Array.from({ length: 3 }, (_, index) => ({
        fiscalYear: `FY${year - 3 + index}`, periodEndDate: `${year - 3 + index}-12-31`,
        revenue: 100 + index * 10, operatingCashFlow: 30, capex: 3, sbc: 1, buybacks: 0, dilutedShares: 10,
        operatingIncome: 20, netIncome: 16, stockholdersEquity: 40, totalDebt: 4, cashAndEquiv: 10,
      })),
      filedFundamentals: { sic: "7372", reportedAt: `${year}-03-31`, source: "Example annual report", netRevenueRetentionPct: 105 },
    },
    results: {
      5: {
        date: `${year + 5}-06-30`, totalGrowth: 1.5, benchmarkTotalGrowth: 1.4,
        fundamentals: { growth: 6, revenue: 160, fcfMargin: 22, shares: 10 },
      },
    },
  };
  return { panel: [observation] };
}

test("valuation panel rejects lookahead filings and duplicate observations", () => {
  const data = panel(2018);
  assert.equal(readObservations(data).length, 1);
  assert.throws(() => readObservations({ panel: [...data.panel, ...data.panel] }), /Duplicate/);
  data.panel[0].snapshot.filedFundamentals.reportedAt = "2018-06-30";
  assert.throws(() => readObservations(data), /Invalid supplemental fundamentals/);
  const stale = panel(2018);
  Object.assign(stale.panel[0].snapshot.annuals[0], { filedAt: "2018-07-01" });
  assert.throws(() => readObservations(stale), /Invalid point-in-time observation/);
});

test("valuation backtest compares archived margins to earnings forecasts and excludes earnings from sales forecasts", () => {
  const data = panel(2018);
  data.panel[0].snapshot.sector = "Financials";
  data.panel[0].snapshot.filedFundamentals.sic = "6021";
  Object.assign(data.panel[0].results[5].fundamentals, { netMargin: 15 });
  const engine = {
    computeGroundedDefaultDcf: valuation.computeGroundedDefaultDcf,
    buildScenarioBasis: valuation.buildScenarioBasis,
    getScenarioDefaults: valuation.getScenarioDefaults,
    computeScenarioProjection: valuation.computeScenarioProjection,
  };
  const report = compareForecasts(readObservations(data), engine, engine, "earnings-per-share");
  assert.equal(report.primary.paired, 1);
  assert.equal(report.fundamentals5.revenueGrowth.paired, 0);
});

test("valuation backtests compare with a size index only when the cohort has a consistent series", () => {
  const rows = Array.from({ length: 5 }, (_, index) => {
    const row = panel(2018).panel[0];
    row.snapshot.ticker = `SAMPLE${index}`;
    Object.assign(row.results[5], { sizeTotalGrowth: 1.2 });
    return row;
  });
  const score = () => compareForecasts(readObservations({ panel: rows }), valuation, valuation, "return-error")
    .horizonChecks[5].portfolios.baseline;
  const result = score();
  assert.ok(result.vsSizeIndex !== null && result.vsSizeIndex > result.vsIndex!);
  Object.assign(rows[0].results[5], { sizeTotalGrowth: null });
  assert.equal(score().vsSizeIndex, null);
});

test("return-window error averages predetermined exits and reports a separate median outcome", () => {
  const complete = (year: number, [three, five, seven] = [1.03, 1.20, 1.09]) => {
    const row = panel(year).panel[0];
    Object.assign(row.results, {
      3: { date: `${year + 3}-06-30`, totalGrowth: three ** 3, benchmarkTotalGrowth: 1.05 ** 3 },
      5: { date: `${year + 5}-06-30`, totalGrowth: five ** 5, benchmarkTotalGrowth: 1.05 ** 5 },
      7: { date: `${year + 7}-06-30`, totalGrowth: seven ** 7, benchmarkTotalGrowth: 1.05 ** 7 },
    });
    return row;
  };
  const incomplete = panel(2023).panel[0];
  const highReturn = complete(2018, [1.30, 1.30, 1.30]);
  highReturn.snapshot.ticker = "HIGHRETURN";
  const rows = [complete(2018), highReturn, complete(2019), incomplete, complete(2026)];
  const projection = valuation.computeFiveYearScenario({
    currentPrice: 20, dilutedShares: 10, baseRevenue: 120, netCash: 6,
    currentTrueFcfMarginPct: 20, targetTrueFcfMarginPct: 20, revGrowthPct: 3, exitMultiple: 14.7,
  });
  const engine = { ...valuation, computeScenarioProjection: () => ({ ...projection, shareholderIrrPct: 10 }) };
  const result = compareForecasts(readObservations({ panel: rows }), engine, engine, "return-window-error");
  const window = result.returnWindow;
  assert.equal(window.averageHorizonError.paired, 4);
  assert.equal(result.primary.outcomeAvailable, 4);
  assert.equal(result.horizonChecks[5].returnError.paired, 5);
  assert.equal(window.issuerCount, 2);
  assert.equal(window.formationCount, 3);
  assert.deepEqual(window.nonOverlapping.formations, ["2018-06-30", "2026-06-30"]);
  assert.equal(window.nonOverlapping.averageHorizonError.paired, 3);
  assert.ok(Math.abs(window.medianOutcomeError.baselineMae! - 5.75) < 1e-10);
  assert.ok(Math.abs(window.byHorizon[5].baselineMae! - 12.5) < 1e-10);
  assert.ok(Math.abs(result.primary.baselineMae! - 9.5) < 1e-10);
  assert.ok(Math.abs(window.formationWeightedMae.baselineMae! - 25 / 3) < 1e-10);
  assert.ok(Math.abs(window.averageHorizonError.baselineBias! + 5.5) < 1e-10);
  assert.ok(Math.abs(window.averageHorizonError.baselineMedianBias! + 2 / 3) < 1e-10);
});

test("return-window portfolios average aligned size and sector spreads on one cohort", () => {
  const years = [3, 5, 7] as const;
  const rows = Array.from({ length: 6 }, (_, index) => {
    const row = panel(2018).panel[0];
    row.snapshot.ticker = `SAMPLE${index}`;
    row.snapshot.price = index === 5 ? 5 : index === 0 ? 10 : 20;
    for (const h of years) {
      if (index === 5 && h !== 5) continue;
      Object.assign(row.results, { [h]: {
        date: `${2018 + h}-06-30`, totalGrowth: (index === 0 ? 1.10 + h * 0.01 : 1.05) ** h,
        benchmarkTotalGrowth: 1.04 ** h, sizeTotalGrowth: 1.02 ** h,
      } });
    }
    return row;
  });
  const score = () => compareForecasts(readObservations({ panel: rows }), valuation, valuation, "return-window-error");
  const initial = score();
  const ranking = initial.operatingCashYieldWindowPortfolios;
  assert.equal(initial.horizonChecks[5].operatingCashYieldPortfolios.paired, 6);
  assert.equal(ranking.paired, 5);
  assert.equal(ranking.sizeMatchedFormations, 1);
  assert.ok(Math.abs(ranking.cashYield!.vsSizeIndex! - 13) < 1e-10);
  assert.equal(ranking.cashYield!.sectorNeutralVsPeers, ranking.baseline.sectorNeutralVsPeers);
  const seventh = readObservations({ panel: rows })[1].results[7]!;
  Object.assign(seventh, { benchmarkTotalGrowth: 1.04 ** 7 + 0.0000001, sizeTotalGrowth: 1.02 ** 7 + 0.0000001 });
  assert.equal(score().operatingCashYieldWindowPortfolios.sizeMatchedFormations, 1);
  seventh.sizeTotalGrowth = 1.4;
  assert.equal(score().operatingCashYieldWindowPortfolios.cashYield!.vsSizeIndex, null);
  seventh.date = "2025-06-29";
  assert.equal(score().returnWindowPortfolios.paired, 0);
});

test("the operating cash return benchmark pairs on available filing years and preserves DCF output", () => {
  const data = panel(2018);
  const score = () => compareForecasts(readObservations(data), valuation, valuation, "return-error");
  const result = score();
  const benchmark = result.horizonChecks[5].operatingCashReturn;
  const expectedReturn = (26 / 110) * 120 / 10 / 20 * 103 + 3;
  const actualReturn = (1.5 ** (1 / 5) - 1) * 100;
  assert.equal(benchmark.paired, 1);
  assert.ok(Math.abs(benchmark.benchmarkMae! - Math.abs(expectedReturn - actualReturn)) < 1e-10);
  assert.equal(benchmark.baselineMae, result.primary.baselineMae);
  assert.equal(result.priceIndependence.candidateViolations, 0);
  assert.equal(result.changedForecasts.observations, 0);

  data.panel[0].snapshot.annuals[0].periodEndDate = "2015-06-30";
  assert.equal(score().horizonChecks[5].operatingCashReturn.paired, 0);
});

test("expected-return and fair-value rankings share the same investment universe", () => {
  const rows = Array.from({ length: 5 }, (_, index) => {
    const row = panel(2018).panel[0];
    row.snapshot.ticker = `RANK${index}`;
    row.snapshot.price = index === 0 ? 10 : 20;
    if (index === 1) row.snapshot.annuals.at(-1)!.revenue = 130;
    for (const horizon of [3, 5, 7]) {
      Object.assign(row.results, { [horizon]: {
        date: `${2018 + horizon}-06-30`, totalGrowth: (index === 1 ? 1.2 : 1.05) ** horizon,
        benchmarkTotalGrowth: 1.08 ** horizon, sizeTotalGrowth: 1.08 ** horizon,
      } });
    }
    return row;
  });
  const engine = { ...valuation, computeScenarioProjection: (...args: Parameters<typeof valuation.computeScenarioProjection>) => {
    const result = valuation.computeScenarioProjection(...args);
    return result && { ...result, fairValueToday: 25, shareholderIrrPct: args[0].revenue === 130 ? 20 : 5 };
  } };
  const rankings = compareForecasts(readObservations({ panel: rows }), engine, engine, "return-window-error")
    .matchedOperatingWindowRankings;
  assert.equal(rankings.byFairValueGap.paired, 5);
  assert.equal(rankings.byExpectedReturn.paired, 5);
  assert.ok(Math.abs(rankings.byFairValueGap.candidate.vsSizeIndex! + 3) < 1e-10);
  assert.ok(Math.abs(rankings.byExpectedReturn.candidate.vsSizeIndex! - 12) < 1e-10);
});

test("a tie at the top-fifth boundary splits portfolio weight without using the ticker", () => {
  const rows = Array.from({ length: 5 }, (_, index) => {
    const row = panel(2018).panel[0];
    row.snapshot.ticker = `TIE${index}`;
    row.snapshot.price = index < 2 ? 10 : 20;
    Object.assign(row.results[5], { totalGrowth: index === 0 ? 2 : 1, sizeTotalGrowth: 1.1 });
    return row;
  });
  const ranks = () => compareForecasts(readObservations({ panel: rows }), valuation, valuation, "return-error")
    .horizonChecks[5].matchedOperatingRankings.byFairValueGap.baseline;
  const expectedSizeSpread = (1.5 ** (1 / 5) - 1.1 ** (1 / 5)) * 100;
  const expectedSectorSpread = (1.5 ** (1 / 5) - 1.2 ** (1 / 5)) * 100;
  assert.ok(Math.abs(ranks().vsSizeIndex! - expectedSizeSpread) < 1e-10);
  assert.ok(Math.abs(ranks().sectorNeutralVsPeers! - expectedSectorSpread) < 1e-10);
  rows[0].snapshot.ticker = "ZETA";
  assert.ok(Math.abs(ranks().vsSizeIndex! - expectedSizeSpread) < 1e-10);
});

test("cash-yield rankings use the same eligible companies and size index as both valuation models", () => {
  const rows = Array.from({ length: 6 }, (_, index) => {
    const row = panel(2018).panel[0];
    row.snapshot.ticker = `SAMPLE${index}`;
    row.snapshot.price = index === 0 ? 10 : 20;
    Object.assign(row.results[5], { totalGrowth: index === 0 ? 2 : 1.5, sizeTotalGrowth: 1.2 });
    return row;
  });
  // The sixth quote would rank first by yield if its filing periods qualified.
  rows[5].snapshot.price = 5;
  rows[5].snapshot.annuals[0].periodEndDate = "2015-06-30";
  const checks = compareForecasts(readObservations({ panel: rows }), valuation, valuation, "return-error")
    .horizonChecks[5];
  assert.equal(checks.operatingCompanyPortfolios.paired, 6);
  const matched = checks.operatingCashYieldPortfolios;
  assert.equal(matched.paired, 5);
  assert.equal(matched.cohorts[0].paired, 5);
  const expected = (2 ** (1 / 5) - 1.2 ** (1 / 5)) * 100;
  assert.ok(Math.abs(matched.cashYield!.vsSizeIndex! - expected) < 1e-10);
  assert.equal(matched.cashYield!.vsSizeIndex, matched.baseline.vsSizeIndex);
  assert.equal(matched.cashYield!.vsSizeIndex, matched.candidate.vsSizeIndex);
});

test("the return scorer uses equity proceeds and never substitutes enterprise IRR", () => {
  const projection = valuation.computeFiveYearScenario({
    currentPrice: 10, dilutedShares: 10, baseRevenue: 100, netCash: -30,
    currentTrueFcfMarginPct: 10, targetTrueFcfMarginPct: 10, revGrowthPct: 0, exitMultiple: 13,
    annualAfterTaxInterest: 3,
  });
  // Equity costs 100 and earns 7 annually, with 100 in equity proceeds at exit.
  assert.ok(Math.abs(projection.shareholderIrrPct! - 7) < 1e-10);
  assert.ok(Math.abs(projection.irrPct! - 100 / 13) < 1e-10);

  const observations = readObservations(panel(2018));
  const engine = { ...valuation, computeScenarioProjection: () => projection };
  const report = compareForecasts(observations, engine, engine, "return-error");
  const actual = (1.5 ** (1 / 5) - 1) * 100;
  assert.ok(Math.abs(report.primary.baselineMae! - Math.abs(7 - actual)) < 1e-10);
  const legacy = { ...engine, computeScenarioProjection: () => ({ ...projection, shareholderIrrPct: undefined }) };
  const legacyReport = compareForecasts(observations, legacy, engine, "return-error");
  assert.equal(legacyReport.primary.baselineAvailable, 0);
  assert.equal(legacyReport.primary.candidateAvailable, 1);
  assert.equal(legacyReport.primary.paired, 0);
  assert.equal(legacyReport.coverage.both, 1);
});

test("return-only changes count toward the return gate and are checked for ticker dependence", () => {
  const row = panel(2018).panel[0];
  Object.assign(row.results, {
    3: { date: "2021-06-30", totalGrowth: 1.3, benchmarkTotalGrowth: 1.2 },
    7: { date: "2025-06-30", totalGrowth: 1.7, benchmarkTotalGrowth: 1.6 },
  });
  const observations = readObservations({ panel: [row] });
  const candidate = {
    ...valuation,
    computeScenarioProjection(...args: Parameters<typeof valuation.computeScenarioProjection>) {
      const result = valuation.computeScenarioProjection(...args);
      return result && { ...result, shareholderIrrPct: 100 / args[0].price };
    },
  };
  const report = compareForecasts(observations, valuation, candidate, "return-window-error");
  assert.equal(report.changedForecasts.observations, 1);
  assert.equal(report.changedOperatingReturns.window.averageHorizonError.paired, 1);
  assert.equal(report.changedOperatingReturns.fiveYear.paired, 1);
  assert.equal(report.priceIndependence.candidateViolations, 0);
  assert.equal(report.issuerIndependence.newlyIssuerSensitive, 0);

  const tickerDependent = {
    ...candidate,
    buildScenarioBasis(...args: Parameters<typeof valuation.buildScenarioBasis>) {
      return { ...valuation.buildScenarioBasis(...args), testTicker: args[0].ticker };
    },
    computeScenarioProjection(...args: Parameters<typeof valuation.computeScenarioProjection>) {
      const result = candidate.computeScenarioProjection(...args);
      const { testTicker } = args[0] as ReturnType<typeof tickerDependent.buildScenarioBasis>;
      return result && { ...result, shareholderIrrPct: result.shareholderIrrPct + (testTicker === "SAMPLE" ? 1 : 0) };
    },
  };
  const issuerCheck = compareForecasts(observations, candidate, tickerDependent, "return-window-error");
  assert.equal(issuerCheck.priceIndependence.candidateViolations, 0);
  assert.equal(issuerCheck.issuerIndependence.newlyIssuerSensitive, 1);
});

test("the terminal-value diagnostic uses enterprise value and preserves negative interim cash flows", () => {
  const observations = readObservations(panel(2018));
  const projection = valuation.computeFiveYearScenario({
    currentPrice: 20, dilutedShares: 10, baseRevenue: 120, netCash: 6,
    currentTrueFcfMarginPct: 20, targetTrueFcfMarginPct: 20, revGrowthPct: 3, exitMultiple: 14.7,
  });
  const engine = { ...valuation, computeScenarioProjection: () => projection };
  const overrides = (equityValueBeforeFloor: number) => ({
    ...engine, computeScenarioProjection: () => ({ ...projection, terminalValuePv: 100, equityValueBeforeFloor }),
  });
  const report = compareForecasts(observations, overrides(106), overrides(86), "return-error");
  assert.deepEqual(report.operatingTerminalValue, { paired: 1, baselineMedianPct: 100, candidateMedianPct: 125 });
  const unavailable = compareForecasts(observations, overrides(106), overrides(6), "return-error");
  assert.deepEqual(unavailable.operatingTerminalValue, { paired: 0, baselineMedianPct: null, candidateMedianPct: null });
});

test("the cash-flow forecast compares against carrying per-share cash flow forward on paired rows", () => {
  const observations = readObservations(panel(2018));
  const report = compareForecasts(observations, valuation, valuation, "cash-flow-per-share");
  const current = (30 - 3 - 1) / 120 * 100;
  const realized = 160 * 0.22 / 120 * 100;
  assert.equal(report.primary.paired, 1);
  assert.ok(Math.abs(report.primary.cashFlowPersistenceMae! - Math.abs(current - realized)) < 1e-10);
  const missing = { ...valuation, computeScenarioProjection: () => null };
  const unpaired = compareForecasts(observations, missing, valuation, "cash-flow-per-share");
  assert.equal(unpaired.primary.cashFlowPersistenceMae, null);
});

test("the mature-growth cash-flow benchmark compares all forecasts on the same filing-complete rows", () => {
  const [eligible] = panel(2018).panel;
  const ineligible = structuredClone(eligible);
  ineligible.snapshot.ticker = "INCOMPLETE";
  ineligible.snapshot.annuals[0].periodEndDate = "2015-06-30";
  const score = (rows: typeof eligible[]) => compareForecasts(readObservations({ panel: rows }), valuation, valuation,
    "cash-flow-per-share").primary;
  const report = score([eligible, ineligible]);
  const matched = report.normalizedCashFlowBenchmark!;
  assert.equal(report.paired, 2);
  assert.equal(matched.paired, 1);
  const expected = Math.abs(26 / 110 * 100 * 1.03 ** 5 - 160 * 0.22 / 120 * 100);
  assert.ok(Math.abs(matched.benchmarkMae! - expected) < 1e-10);
  assert.equal(matched.baselineMae, score([eligible]).baselineMae);
  assert.equal(matched.candidateMae, matched.baselineMae);
  assert.equal(matched.persistenceMae, score([eligible]).cashFlowPersistenceMae);
  assert.equal(score([ineligible]).normalizedCashFlowBenchmark!.benchmarkMae, null);
});

test("default earnings valuations normalize established profits using full fiscal periods", () => {
  const { snapshot, formation } = panel(2018).panel[0];
  snapshot.sector = "Financials";
  const trailing = { ...snapshot.annuals.at(-1)!, fiscalYear: "TTM", revenue: 200, netIncome: 60 };
  snapshot.annuals.push(trailing);

  const basis = valuation.buildScenarioBasis(snapshot, Date.parse(`${formation}T20:00:00Z`));
  assert.equal(basis.netMargin, 30);
  assert.equal(basis.model?.sustainableNetMargin, 16 / 110 * 100);

  trailing.netIncome = -60;
  const lossBasis = valuation.buildScenarioBasis(snapshot, Date.parse(`${formation}T20:00:00Z`));
  assert.ok(lossBasis.model && lossBasis.model.sustainableNetMargin < 0);
});

test("earnings valuations include repurchases in shareholder cash flow after required retention", () => {
  const { snapshot, formation } = panel(2018).panel[0];
  const annuals = snapshot.annuals.map(row => ({ ...row, netIncome: 20, stockholdersEquity: 100, dividendsPaid: 2, buybacks: 6 }));
  const project = (buybacks: number) => {
    const basis = valuation.buildScenarioBasis({
      ...snapshot, sector: "Financials", annuals: annuals.map(row => ({ ...row, buybacks })),
    }, Date.parse(`${formation}T20:00:00Z`));
    return valuation.computeScenarioProjection(basis, { lens: "pe", revGrowth: 2.5, targetMargin: 20, exitMultiple: 10 })!;
  };
  const dividends = project(0);
  const distributions = project(6);
  const excessRepurchases = project(100);
  assert.ok(distributions.fairValueToday > dividends.fairValueToday);
  assert.equal(distributions.yr5TargetPrice, dividends.yr5TargetPrice);
  assert.ok(Math.abs(distributions.yr5RecurringCashFlow / distributions.yr5TrueFcf - 0.4) < 1e-10);
  assert.ok(Math.abs(excessRepurchases.yr5RecurringCashFlow / excessRepurchases.yr5TrueFcf - 0.875) < 1e-10);
});

test("legacy valuation trials pin inputs and never authorize a sealed panel", (t) => {
  const store = mkdtempSync(join(tmpdir(), "amber-valuation-test-"));
  t.after(() => rmSync(store, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("../scripts/valuation-backtest.ts", import.meta.url));
  function invoke(...args: string[]) {
    return spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      cli, "--store", store, ...args], { encoding: "utf8" });
  }
  function succeed(...args: string[]) {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
  }
  function reject(pattern: RegExp, ...args: string[]) {
    const result = invoke(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, pattern);
  }
  const development = join(store, "development.json");
  const sealed = join(store, "sealed.json");
  const contents = JSON.stringify(panel(2027));
  const hash = createHash("sha256").update(contents).digest("hex");
  writeFileSync(development, JSON.stringify(panel(2020)));
  writeFileSync(sealed, contents);
  const trial = ["--baseline", "baseline", "--change", "Unchanged control"];
  const reserved = ["--reservation", "holdout", "--panel", sealed];
  succeed("pin", "baseline");
  reject(/previously explored/, "reserve", "overlap", "--sha256", hash, "--from", "2018-06-30", "--through", "2023-06-30");
  succeed("run", "too-early", ...trial, "--panel", development);
  succeed("reserve", "holdout", "--sha256", hash, "--from", "2027-06-30", "--through", "2032-06-30");
  reject(/requires a preregistered bundle/, "validate", "too-early", ...reserved);
  reject(/matches a registered validation set/, "run", "overlap", ...trial, "--panel", sealed);
  succeed("run", "control", ...trial, "--panel", development);
  const report = JSON.parse(readFileSync(join(store, "reports", "control.json"), "utf8"));
  assert.equal(report.role, "development");
  assert.deepEqual(report.changedFiles, []);
  assert.equal(report.metrics.primary.paired, 1);
  assert.equal(report.metrics.primary.deltaMae, 0);
  assert.equal(report.metrics.byIndustry[7372].observations, 1);
  assert.equal(report.metrics.inputCoverage.netRevenueRetentionPct, 1);
  assert.equal(report.metrics.issuerIndependence.newlyIssuerSensitive, 0);
  const frozenSource = join(store, "models", report.baseline.digest);
  const biasedSource = join(store, "biased-source");
  cpSync(frozenSource, biasedSource, { recursive: true });
  const finance = join(biasedSource, "lib", "finance.ts");
  const original = readFileSync(finance, "utf8");
  const biased = original.replace("const sustainableFcfMargin = historicalCashMargin", "const sustainableFcfMargin = company.price + historicalCashMargin");
  assert.notEqual(biased, original);
  writeFileSync(finance, biased);
  succeed("run", "quote-sensitive", ...trial, "--panel", development, "--source", biasedSource);
  assert.ok(JSON.parse(readFileSync(join(store, "reports", "quote-sensitive.json"), "utf8")).metrics.priceIndependence.candidateViolations > 0);
  reject(/requires a preregistered bundle/, "validate", "quote-sensitive", ...reserved);
  reject(/requires a preregistered bundle/, "validate", "control", ...reserved);
  writeFileSync(join(frozenSource, "lib", "finance.ts"), "// changed");
  reject(/Frozen source was modified/, "run", "tampered", ...trial, "--panel", development);
});

test("valuation batches freeze the complete plan, resume missing reports and reject holdout paths", (t) => {
  const store = mkdtempSync(join(tmpdir(), "amber-valuation-batch-"));
  t.after(() => rmSync(store, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("../scripts/valuation-backtest.ts", import.meta.url));
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const planPath = join(store, "plan.json");
  const invoke = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--experimental-strip-types", cli, "--store", store, ...args], { encoding: "utf8" });
  const run = (...args: string[]) => {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  writeFileSync(join(store, "a.json"), JSON.stringify(panel(2020)));
  writeFileSync(join(store, "b.json"), JSON.stringify(panel(2021)));
  const plan = {
    candidates: [{ id: "first", source, change: "First replay control" }, { id: "second", source, change: "Second replay control" }],
    panels: [{ id: "a", path: "a.json" }, { id: "b", path: "b.json" }],
  };
  writeFileSync(planPath, JSON.stringify(plan));
  run("pin", "incumbent");
  const batch = ["batch", "controls", "--baseline", "incumbent", "--plan", planPath, "--metric", "return-error"];
  assert.match(run(...batch), /4 scored, 0 already complete/);
  const ledger = JSON.parse(readFileSync(join(store, "ledger.json"), "utf8"));
  assert.deepEqual(ledger.batches.controls.trials, ["controls-first-a", "controls-first-b", "controls-second-a", "controls-second-b"]);
  const report = join(store, "reports", "controls-second-b.json");
  const original = readFileSync(report, "utf8");
  rmSync(report);
  assert.match(run(...batch), /1 scored, 3 already complete/);
  assert.equal(readFileSync(report, "utf8"), original);
  writeFileSync(join(store, "b.json"), JSON.stringify(panel(2022)));
  assert.match(invoke(...batch).stderr, /batch inputs have changed/);

  const window = panel(2020);
  Object.assign(window.panel[0].results, {
    3: { date: "2023-06-30", totalGrowth: 1.3, benchmarkTotalGrowth: 1.25 },
    7: { date: "2027-06-30", totalGrowth: 1.7, benchmarkTotalGrowth: 1.6 },
  });
  writeFileSync(join(store, "a.json"), JSON.stringify(window));
  writeFileSync(planPath, JSON.stringify({ ...plan, panels: [plan.panels[0]] }));
  const windowOutput = run("batch", "window", "--baseline", "incumbent", "--plan", planPath, "--metric", "return-window-error");
  assert.match(windowOutput, /operating 3\/5\/7 MAE .*\(1 paired\)\. Cash yield .*flat 10%/);

  mkdirSync(join(store, "holdouts"));
  writeFileSync(join(store, "holdouts", "sealed.json"), "the scorer must reject this path before parsing");
  writeFileSync(planPath, JSON.stringify({ ...plan, panels: [{ id: "sealed", path: "holdouts/sealed.json" }] }));
  assert.match(invoke(...batch).stderr, /only development panels/);
});
