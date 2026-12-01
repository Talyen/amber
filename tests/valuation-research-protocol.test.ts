import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareForecasts, panelWindow, readObservations } from "../scripts/valuation-backtest-metrics.ts";
import { validationInventoryCoverage, type DecisionRule } from "../scripts/valuation-research-gate.ts";
import { ResearchCalendar, type ExchangeSession } from "../scripts/valuation-research-time.ts";
import * as engine from "../src/lib/finance.ts";

const from = "2018-01-01";
const through = "2035-01-01";
const sessions: ExchangeSession[] = [];
for (const day = new Date(from); day.toISOString().slice(0, 10) < through; day.setUTCDate(day.getUTCDate() + 1)) {
  if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
  const date = day.toISOString().slice(0, 10);
  sessions.push({ date, closeAt: `${date}T21:00:00.000Z` });
}
// All market, issuer and filing data below is generated for these tests.
const source = { source: "Synthetic fixture", sha256: "a".repeat(64), vintage: "fixture" };
const calendar = new ResearchCalendar(sessions, from, through);

function fixture(quarters: readonly (readonly [number, 1 | 2 | 3 | 4])[], rosterSize = 31) {
  const formations = quarters.map(([year, quarter]) => {
    const { date } = calendar.quarterClose(year, quarter);
    const holdings = {
      fund: "FIXTURE", date, accession: "fixture-roster", publishedAt: `${date}T23:00:00.000Z`,
      rule: "archival-quarter-close-basket", rosterSize,
    };
    return { date, holdings };
  });
  return {
    schemaVersion: 2, formations, calendar: { from, through, sessions, source },
    sources: { financials: source, closingQuotes: source, corporateActions: source, benchmarks: source, holdings: source },
    panel: formations.flatMap(({ date }) => {
      const year = Number(date.slice(0, 4));
      const soFar = `${year}-02-01`;
      return Array.from({ length: rosterSize }, (_, index) => ({
        securityId: `fixture-security-${index}`, issuerId: String(index + 1).padStart(10, "0"), ticker: "REUSED",
        decisionDate: date, decisionPrice: 20, entryDate: calendar.nextSession(date).date, entryPrice: null as number | null,
        entryStatus: "unresolved", sizeBucket: index % 2 ? "mid" : "large", withholding: null,
        snapshot: {
          sic: 7372, cashAndEquiv: 10, totalDebt: 4, marketCap: 200,
          lastFiling: { date: soFar, periodEnd: `${year - 1}-12-31` },
          inputSources: { balanceFiledAt: soFar, sicFiledAt: soFar, shareBasisAsOf: date },
          annuals: Array.from({ length: 3 }, (_, ago) => ({
            fiscalYear: `FY${year - 3 + ago}`, periodEndDate: `${year - 3 + ago}-12-31`, filedAt: `${year - 2 + ago}-02-01`,
            revenue: 100 + ago * 10, dilutedShares: 10, operatingCashFlow: 30, capex: 3, sbc: 1, buybacks: 0,
            operatingIncome: 20, netIncome: 16,
          })),
          filedFundamentals: { sic: "7372", reportedAt: `${year - 1}-12-31`, filedAt: soFar, source: "Synthetic fixture" },
        },
        results: {} as Record<string, unknown>,
      }));
    }),
  };
}

test("version 2 panel uses issuer and security IDs and enforces the close, filings and next session independently", () => {
  const data = fixture([[2020, 2]], 3);
  data.panel[1].issuerId = data.panel[0].issuerId;
  assert.equal(compareForecasts(readObservations(data), engine, engine, "revenue-growth").issuers, 2);
  const keyed: typeof engine = {
    ...engine,
    buildScenarioBasis(...args) {
      const basis = engine.buildScenarioBasis(...args);
      const flagged = /^000000000[12]$/.test(args[0].cik ?? "");
      return flagged && basis.model ? { ...basis, model: { ...basis.model, growth: 15 } } : basis;
    },
  };
  assert.ok(compareForecasts(readObservations(data), engine, keyed, "revenue-growth").issuerIndependence.newlyIssuerSensitive > 0);
  const row = data.panel[0];
  row.snapshot.annuals[2].filedAt = row.decisionDate;
  assert.throws(() => readObservations(data), /filed annuals/);
  row.snapshot.annuals[2].filedAt = row.decisionDate + "T20:00:00.000Z";
  assert.equal(readObservations(data).length, 3);
  row.snapshot.filedFundamentals.filedAt = row.decisionDate + "T21:00:00.000Z";
  assert.throws(() => readObservations(data), /supplemental filing clock/);
  row.snapshot.filedFundamentals.filedAt = "2020-02-01";
  data.formations[0].holdings.rule = "prior-public-holdings";
  assert.throws(() => readObservations(data), /holdings availability/);
  data.formations[0].holdings.rule = "archival-quarter-close-basket";
  row.entryDate = row.decisionDate;
  assert.throws(() => readObservations(data), /execution row/);
  row.entryDate = calendar.nextSession(row.decisionDate).date;
  data.panel[1].securityId = row.securityId;
  assert.throws(() => readObservations(data), /Duplicate security and formation/);
});

test("version 2 portfolios retain selected missing weights and match both benchmarks to those positions", () => {
  const data = fixture([[2020, 2]], 50);
  data.panel.forEach((row, index) => {
    row.entryStatus = "filled";
    row.entryPrice = 20;
    row.results[5] = {
      forecast: { date: calendar.anniversaryClose(row.decisionDate, 5).date, growth: 1.5 },
      execution: { date: calendar.anniversaryClose(row.entryDate, 5).date, grossGrowth: 1.5, growth: 1.49,
        benchmarkGrowth: index % 2 ? 1.6 : 1.4, sizeGrowth: index % 2 ? 1.7 : 1.5 },
    };
  });
  const score = () => compareForecasts(readObservations(data), engine, engine, "return-error").research!.operating.portfolios[0];
  const start = score();
  const byGap = (report: ReturnType<typeof score>) => report.evaluation.find(({ horizon }) => horizon === 5)!.strategies[0];
  assert.ok(Math.abs(byGap(start).candidate.broadWealth! - 1.5) < 1e-9);
  assert.ok(Math.abs(byGap(start).candidate.sizeWealth! - 1.6) < 1e-9);
  const row = data.panel[0];
  const payoff = row.results[5] as { execution: { grossGrowth: number | null; growth: number | null } };
  row.entryPrice = null;
  row.entryStatus = "unresolved";
  payoff.execution.growth = null;
  payoff.execution.grossGrowth = null;
  const incomplete = score();
  assert.deepEqual(incomplete.selected, start.selected);
  assert.equal(byGap(incomplete).candidate.afterCostWealth, null);
  assert.ok(Math.abs(byGap(incomplete).candidate.unresolvedWeight - 1 / 50) < 1e-9);
  assert.equal(byGap(incomplete).candidate.broadWealth, byGap(start).candidate.broadWealth);
  assert.deepEqual(byGap(incomplete).terminalNetWealthDifferences.candidateMinusIncumbent, {
    lower: 0, upper: 0, sharedUnresolvedWeight: 1 / 50, unboundedCandidateWeight: 0, unboundedReferenceWeight: 0,
  });
});

test("validation preflight requires dated coverage and a comparison that can meet its registered margin", () => {
  const data = fixture([[2018, 1], [2018, 2], [2018, 3], [2018, 4], [2025, 1], [2025, 2], [2025, 3], [2025, 4]], 50);
  const observations = readObservations(data);
  const report = compareForecasts(observations, engine, engine, "return-error");
  const ranking: DecisionRule = { route: "operating", metric: "stock-ranking", horizon: 5,
    strategy: "fair-value-gap", minimumAnnualizedSpread: 0.25 };
  const admitted = validationInventoryCoverage(ranking, report, calendar, "2031-01-01");
  assert.deepEqual(admitted.failed, ["paired-changed-portfolio-weights", "live-changed-portfolio-weights"]);
  assert.equal(Object.keys(admitted.coverage.eligibleIssuersByFormation as object).length, 8);
  assert.equal((admitted.coverage.disjoint as string[]).length, 2);

  const shortened = validationInventoryCoverage(ranking, report, calendar, "2027-01-01");
  assert.ok(shortened.failed.includes("formation-count"));
  assert.ok(shortened.failed.includes("disjoint-windows"));

  const fundamental: DecisionRule = { route: "operating", metric: "revenue-growth", horizon: 1,
    minimumMaeImprovement: 0.1, maximumTailDeterioration: 0, maximumMedianBiasDeterioration: 0 };
  const bound = validationInventoryCoverage(fundamental, report, calendar, "2031-01-01");
  assert.deepEqual(bound.failed, ["possible-mae-improvement"]);
  assert.equal(bound.coverage.maximumPossibleMaeImprovement, 0);

  const returns: DecisionRule = { route: "operating", metric: "return-error", horizon: 5, sizeBuckets: ["large", "mid", "small"],
    minimumMaeImprovement: 0.1, maximumTailDeterioration: 0, maximumMedianBiasDeterioration: 0 };
  const market = validationInventoryCoverage(returns, report, calendar, "2024-01-01");
  for (const requirement of ["fixed-history-window", "changed-forecasts", "dated-industry-breadth", "small-5-year-ranking"]) {
    assert.ok(market.failed.includes(requirement), requirement);
  }
});

test("fundamental outcome windows remain open through the original filing date", () => {
  const data = fixture([[2020, 1], [2021, 2]], 1);
  const addActual = (row: (typeof data.panel)[number], fiscalEnd: string, filedAt: string) => {
    row.results[1] = {
      forecast: { date: calendar.anniversaryClose(row.decisionDate, 1).date, growth: null },
      execution: { date: calendar.anniversaryClose(row.entryDate, 1).date, growth: null, grossGrowth: null,
        benchmarkGrowth: null, sizeGrowth: null },
      fundamentals: { periodEnd: fiscalEnd, filedAt, accession: "synthetic-original", sharesBasis: "decision-units",
        growth: 0, revenue: 125, shares: 10, fcfMargin: 20 },
    };
  };
  const score = () => compareForecasts(readObservations(data), engine, engine, "revenue-growth")
    .research!.operating.fundamentals[1]["revenue-growth"];
  addActual(data.panel[0], "2020-12-31", "2021-02-01");
  addActual(data.panel[1], "2021-12-31", "2022-02-01");
  assert.equal(score().disjoint.length, 2);
  addActual(data.panel[0], "2020-12-31", "2021-07-01");
  assert.equal(score().paired, 2);
  assert.equal(score().disjoint.length, 1);
});

test("the preregistered bundle records all decisions before it opens and retires the outcome file", (t) => {
  const store = mkdtempSync(join(tmpdir(), "amber-preregistered-"));
  t.after(() => rmSync(store, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("../scripts/valuation-backtest.ts", import.meta.url));
  const invokeAt = (root: string, ...args: string[]) => spawnSync(process.execPath, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", cli, "--store", root, ...args,
  ], { encoding: "utf8" });
  const invoke = (...args: string[]) => invokeAt(store, ...args);
  function pass(...args: string[]) {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function reject(reason: RegExp, ...args: string[]) {
    const result = invoke(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
  }
  function save(name: string, value: unknown) {
    const file = join(store, name);
    const bytes = JSON.stringify(value);
    writeFileSync(file, bytes);
    return { file, hash: createHash("sha256").update(bytes).digest("hex") };
  }

  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const history = JSON.parse(readFileSync(new URL("../research/valuation/history.json", import.meta.url), "utf8"));
  for (const digest of [...Object.keys(history.recordedDevelopmentPanels), ...Object.keys(history.consumedOutcomePanels)]) {
    reject(/outcome digest was already used in research/, "reserve", "reused-panel", "--sha256", digest,
      "--from", "2034-01-02", "--through", "2035-01-02");
  }
  pass("pin", "baseline");
  const ledger = () => JSON.parse(readFileSync(join(store, "ledger.json"), "utf8"));
  const candidate = join(store, "candidate");
  cpSync(join(store, "models", ledger().baselines.baseline.digest), candidate, { recursive: true });
  const modelFile = join(candidate, "lib", "finance.ts");
  const original = readFileSync(modelFile, "utf8");
  const improved = original.replace("rev += revenueIncrease;", "rev += revenueIncrease + 100;");
  assert.notEqual(improved, original);
  writeFileSync(modelFile, improved);
  const limitedCandidate = join(store, "limited-candidate");
  cpSync(candidate, limitedCandidate, { recursive: true });
  const limited = original.replace("rev += revenueIncrease;", "rev += revenueIncrease + (inputs.baseRevenue < 150 ? 100 : 0);");
  writeFileSync(join(limitedCandidate, "lib", "finance.ts"), limited);

  const development = fixture([[2020, 1], [2020, 2], [2020, 3], [2020, 4], [2021, 1], [2021, 2], [2021, 3], [2021, 4]]);
  const inventory = fixture([[2027, 1], [2027, 2], [2027, 3], [2027, 4], [2028, 1], [2028, 2], [2028, 3], [2028, 4]]);
  for (const row of inventory.panel) {
    for (const fiscal of row.snapshot.annuals) fiscal.revenue += 100;
  }
  function attachActuals(data: typeof development, schedule = calendar) {
    const reference = compareForecasts(readObservations(data), engine, engine, "revenue-growth").research!;
    for (const [index, row] of data.panel.entries()) {
      const referenceYear = reference.rows[index].baseline?.annual?.find(({ year }) => year === 1);
      assert.ok(referenceYear, JSON.stringify(reference.rows[index]));
      const year = Number(row.decisionDate.slice(0, 4));
      row.entryPrice = 20;
      row.entryStatus = "filled";
      row.results[1] = {
        forecast: { date: schedule.anniversaryClose(row.decisionDate, 1).date, growth: null },
        execution: { date: schedule.anniversaryClose(row.entryDate, 1).date,
          growth: null, grossGrowth: null, benchmarkGrowth: null, sizeGrowth: null },
        fundamentals: { periodEnd: `${year}-12-31`, filedAt: `${year + 1}-02-01`, accession: "synthetic-original", sharesBasis: "decision-units",
          growth: 0, revenue: referenceYear.revenueBase + 100, shares: 10, fcfMargin: 20 },
      };
    }
  }
  const sealed = structuredClone(inventory);
  attachActuals(development);
  attachActuals(sealed);
  const dev = save("development.json", development);
  const blinded = save("inventory.json", inventory);
  const holdout = save("sealed.json", sealed);
  const date = inventory.formations[0].date;
  const last = panelWindow(readObservations(sealed)).through;
  pass("reserve", "holdout", "--sha256", holdout.hash, "--from", date, "--through", last, "--inventory", blinded.file);
  const rule = { route: "operating", metric: "revenue-growth", horizon: 1,
    minimumMaeImprovement: 0.01, maximumTailDeterioration: 0, maximumMedianBiasDeterioration: 0 };
  const plan = save("plan.json", { schemaVersion: 2, developmentSha256: dev.hash, candidates: [
    { id: "limited", change: "Synthetic improvement below the test revenue threshold", source: limitedCandidate, rule },
    { id: "improved", change: "Synthetic higher annual revenue path", source: candidate, rule },
    { id: "unchanged", change: "Synthetic identical reference", source: root, rule },
  ] });
  pass("register", "bundle", "--reservation", "holdout", "--baseline", "baseline", "--plan", plan.file);
  const validation = ["validate", "bundle", "--reservation", "holdout", "--panel"];
  for (const protectedReservation of ["midcap", "earlier-large-cap"]) {
    reject(/Use the preserved historical reservation record/, "validate", "bundle", "--reservation", protectedReservation,
      "--panel", join(store, "never-open.json"));
  }
  reject(/Complete the preregistered development gate/, ...validation, join(store, "never-open.json"));
  assert.equal(ledger().reservations.holdout.status, undefined);
  assert.match(pass("qualify", "bundle", "--panel", dev.file), /2 of 3 candidates passed development/);
  const qualification = join(store, "qualifications", "bundle.json");
  const receipt = readFileSync(qualification, "utf8");
  writeFileSync(qualification, receipt + "\n");
  reject(/recorded development decision was modified/, ...validation, join(store, "never-open.json"));
  writeFileSync(qualification, receipt);
  assert.ok(!existsSync(join(store, "validation-forecasts", "holdout.json")));
  pass(...validation, holdout.file);
  const report = JSON.parse(readFileSync(join(store, "validation", "holdout.json"), "utf8"));
  assert.equal(report.role, "sealed-validation");
  assert.deepEqual(report.results.map(({ id }: { id: string }) => id), ["improved"]);
  assert.equal(report.excludedBeforeOpen[0].member, "limited");
  assert.deepEqual(report.excludedBeforeOpen[0].preflight.failed, ["possible-mae-improvement"]);
  assert.equal(ledger().reservations.holdout.status, "spent");
  assert.ok(report.forecastSha256);
  const storedCalendar = ledger().reservations.holdout.inventory.calendarSha256;
  assert.match(storedCalendar, /^[a-f0-9]{64}$/);
  const freeze = JSON.parse(readFileSync(join(store, "validation-forecasts", "holdout.json"), "utf8"));
  assert.equal(freeze.input.calendarSha256, storedCalendar);
  assert.equal(report.results[0].decision.passed, true);
  reject(/already been scored or opened/, ...validation, join(store, "never-open.json"));

  const secondInventory = fixture([[2031, 2]]);
  const secondDate = secondInventory.formations[0].date;
  const secondEnd = calendar.anniversaryClose(secondInventory.panel[0].entryDate, 1).date;
  const second = save("second-inventory.json", secondInventory);
  pass("reserve", "second", "--sha256", "b".repeat(64), "--from", secondDate, "--through", secondEnd, "--inventory", second.file);
  const failure = save("failure.json", { schemaVersion: 2, developmentSha256: dev.hash,
    candidates: [{ id: "unchanged", change: "Identical reference", source: root, rule }] });
  pass("register", "failing", "--reservation", "second", "--baseline", "baseline", "--plan", failure.file);
  assert.match(pass("qualify", "failing", "--panel", dev.file), /0 of 1 candidates passed development/);
  reject(/No candidate passed the complete development gate/, "validate", "failing",
    "--reservation", "second", "--panel", join(store, "never-open.json"));
  assert.equal(ledger().reservations.second.status, undefined);
  assert.ok(!existsSync(join(store, "validation-forecasts", "second.json")));

  const thirdInventory = fixture([[2033, 2]]);
  const thirdDate = thirdInventory.formations[0].date;
  const thirdEnd = calendar.anniversaryClose(thirdInventory.panel[0].entryDate, 1).date;
  const thin = save("thin-inventory.json", thirdInventory);
  pass("reserve", "thin", "--sha256", "c".repeat(64), "--from", thirdDate, "--through", thirdEnd, "--inventory", thin.file);
  pass("register", "thin-bundle", "--reservation", "thin", "--baseline", "baseline", "--plan", plan.file);
  assert.match(pass("qualify", "thin-bundle", "--panel", dev.file), /2 of 3 candidates passed development/);
  reject(/Validation inventory cannot meet.*formation-count, disjoint-windows/, "validate", "thin-bundle",
    "--reservation", "thin", "--panel", join(store, "never-open.json"));
  assert.equal(ledger().reservations.thin.status, undefined);
  const preflight = JSON.parse(readFileSync(join(store, "validation-forecasts", "thin.json"), "utf8")).candidates[0].preflight;
  assert.equal(preflight.coverage.issuers, 31);
  assert.deepEqual(preflight.failed, ["formation-count", "disjoint-windows"]);

  const revisited = structuredClone(inventory);
  const decision = revisited.formations.find(({ date }) => date.startsWith("2028-06"))!.date;
  const removed = calendar.anniversaryClose(decision, 1).date;
  revisited.calendar.sessions = revisited.calendar.sessions.filter(({ date }) => date !== removed);
  const revisedCalendar = new ResearchCalendar(revisited.calendar.sessions, from, through);
  assert.notEqual(revisedCalendar.anniversaryClose(decision, 1).date, removed);
  attachActuals(revisited, revisedCalendar);
  assert.equal(panelWindow(readObservations(revisited)).through, last);
  const amended = save("sealed-amended-calendar.json", revisited);
  const alternate = join(store, "calendar-mismatch");
  for (const args of [
    ["pin", "baseline"],
    ["reserve", "holdout", "--sha256", amended.hash, "--from", date, "--through", last, "--inventory", blinded.file],
    ["register", "bundle", "--reservation", "holdout", "--baseline", "baseline", "--plan", plan.file],
    ["qualify", "bundle", "--panel", dev.file],
  ]) {
    const result = invokeAt(alternate, ...args);
    assert.equal(result.status, 0, result.stderr);
  }
  const mismatch = invokeAt(alternate, ...validation, amended.file);
  assert.equal(mismatch.status, 1, mismatch.stdout);
  assert.match(mismatch.stderr, /disagrees with the exchange schedule pinned in the reserved inventory/);
  assert.ok(!existsSync(join(alternate, "validation", "holdout.json")));
  const retired = JSON.parse(readFileSync(join(alternate, "ledger.json"), "utf8"));
  assert.equal(retired.reservations.holdout.status, "spent");
});
