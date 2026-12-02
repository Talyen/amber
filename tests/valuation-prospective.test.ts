import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { isProspectiveQuoteSession, prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { packResearchArchive, unpackResearchArchive } from "../scripts/valuation-research-archive-store.ts";
import { checkpointSessions, reviewMaturedCohorts } from "../scripts/valuation-research-checkpoint.ts";

const originalCalendar = readFileSync(new URL("../research/valuation/prospective-calendar.json", import.meta.url));
const originalCalendarSha256 = createHash("sha256").update(originalCalendar).digest("hex");
const calendarData = JSON.parse(originalCalendar.toString("utf8"));
const calendar = readProspectiveCalendar(calendarData);
const quarter = prospectiveQuarter(calendar, "2026q4");

test("prospective schedule handles New York DST, the holiday entry and the exchange early close", () => {
  assert.equal(quarter.decision.closeAt, "2026-12-31T21:00:00.000Z");
  assert.equal(quarter.entry.closeAt, "2027-01-04T21:00:00.000Z");
  assert.equal(calendar.session("2026-11-27").closeAt, "2026-11-27T18:00:00.000Z");
  assert.equal(calendar.session("2027-06-30").closeAt, "2027-06-30T20:00:00.000Z");
  assert.throws(() => calendar.session("2027-01-01"), /No scheduled session/);
  assert.throws(() => prospectiveQuarter(calendar, "2028q4"), /coverage|cover|No scheduled session/);
  assert.equal(isProspectiveQuoteSession(calendar, "2026-12-31", "2026-12-31"), true);
  assert.equal(isProspectiveQuoteSession(calendar, "2027-01-04", "2026-12-31"), true);
  assert.equal(isProspectiveQuoteSession(calendar, "2027-01-05", "2026-12-31"), false);
  assert.equal(isProspectiveQuoteSession(calendar, "2028-12-29", "2026-12-31"), true);
});

test("prospective capture freezes the roster and rankings before entry and preserves unfilled and unresolved weights", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-prospective-capture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../scripts/valuation-research-prospective.ts", import.meta.url));
  const store = join(directory, "store");
  const ledger = join(directory, "ledger");
  const cohort = join(ledger, "2026q4");
  const fixture = join(directory, "fixture.mjs");
  const companies = Array.from({ length: 54 }, (_, index) => ({
    ticker: `FIXTURE${index}`, cik: String(index + 1), name: `Fixture ${index}`, exchange: "NASDAQ",
    sector: "Industrials & Materials", tagline: "", price: 20, price_as_of: "2026-12-30", market_cap: 200,
    cash_and_equiv: 10, total_debt: 4, last_filing_type: "10-K", last_filing_date: "2026-02-01",
    last_filing_period_end: "2025-12-31", last_filing_accession: "fixture", default_dcf: {},
    business_facts: { sic: index % 2 === 0 ? 3841 : 7372 },
    updated_at: "2026-12-31T01:00:00.000Z",
  }));
  const annuals = [2023, 2024, 2025].map((year, index) => ({
    fiscal_year: `FY${year}`, period_end_date: `${year}-12-31`, revenue: 100 + index * 10,
    operating_cash_flow: 35, capex: 3, sbc: 1, buybacks: 0, diluted_shares: 10,
    operating_income: 22, net_income: 18, cash_and_equiv: 10, total_debt: 4,
  }));
  const formationFilings = {
    2: { accession: "0000000003-26-000099", acceptedAt: "2026-12-31T19:30:00.000Z" },
    6: { accession: "0000000007-26-000099", acceptedAt: "2026-12-31T21:01:00.000Z" },
    7: { accession: "0000000008-26-000099", acceptedAt: null },
    8: { accession: "0000000009-26-000099", acceptedAt: "2026-12-31T20:55:00.000Z" },
    9: { accession: "0000000010-26-000099", acceptedAt: "2026-12-31" },
  };
  writeFileSync(fixture, `
    import fs, { readFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    if (process.env.AMBER_FIXTURE_CALENDAR) {
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => read(file === ${JSON.stringify(fileURLToPath(
        new URL("../research/valuation/prospective-calendar.json", import.meta.url)
      ))} ? process.env.AMBER_FIXTURE_CALENDAR : file, ...args);
      syncBuiltinESMExports();
    }
    const quote = ${JSON.stringify(companies)};
    const financials = ${JSON.stringify(annuals)};
    const formationFilings = ${JSON.stringify(formationFilings)};
    const now = new Date(process.env.AMBER_FIXTURE_CLOCK);
    const postgresTimestamp = now.toISOString().replace("T", " ").replace("Z", "+00");
    Date.now = () => now.getTime();
    const archiveFetch = globalThis.fetch;
    globalThis.fetch = async (resource, options) => {
      const request = new URL(String(resource));
      if (request.href === "https://www.sec.gov/files/company_tickers_exchange.json") {
        const entry = now.toISOString().startsWith("2027-01-04");
        const reused = process.env.AMBER_FIXTURE_REUSED_LISTING ? (entry ? 11 : 10) : -1;
        return Response.json({ fields: ["cik", "name", "ticker", "exchange"], data: quote.map((row, index) =>
          [index === reused ? 1803696 : Number(row.cik), row.name, row.ticker, row.exchange]) });
      }
      if (request.hostname === "data.sec.gov") {
        if (process.env.AMBER_FIXTURE_NEW_FILING) {
          const cik = Number(request.pathname.split("/").at(-1).slice(3, 13));
          const filing = formationFilings[cik - 1];
          if (!filing || !request.pathname.startsWith("/submissions/")) throw new Error("Unexpected formation filing request.");
          if (!filing.acceptedAt) return new Response(null, { status: 404 });
          return Response.json({ cik, filings: { recent: {
            accessionNumber: [filing.accession], form: ["10-K"], reportDate: ["2025-12-31"],
            filingDate: ["2026-12-31"], acceptanceDateTime: [filing.acceptedAt],
          } } });
        }
        if (!process.env.AMBER_FIXTURE_SEC_ISSUER) throw new Error("Unexpected SEC access.");
        const requested = request.pathname.split("/").at(-1);
        if (requested === "CIK" + process.env.AMBER_FIXTURE_SEC_ISSUER + ".json") {
          const local = request.pathname.startsWith("/submissions/") ? process.env.AMBER_FIXTURE_SEC_CATALOG
            : process.env.AMBER_FIXTURE_SEC_FACTS;
          return new Response(readFileSync(local));
        }
        return Response.json({ cik: Number(requested.slice(3, 13)), filings: { recent: { accessionNumber: [] } } });
      }
      const directQuotes = process.env.AMBER_FIXTURE_DIRECT_QUOTES;
      if (request.hostname === "query1.finance.yahoo.com") {
        if (!directQuotes || !request.pathname.startsWith("/v8/finance/chart/FIXTURE") ||
            request.searchParams.get("events") !== "splits" ||
            Number(request.searchParams.get("period2")) !== now.getTime() / 1000) {
          throw new Error("Unexpected direct closing quote request.");
        }
        const symbol = request.pathname.split("/").at(-1);
        const index = Number(symbol.slice("FIXTURE".length));
        const entry = now.toISOString().startsWith("2027-01-04");
        const date = entry ? "2027-01-04" : "2026-12-31";
        const stamp = Date.parse(date + "T14:30:00Z") / 1000;
        const chart = {
          meta: { symbol, exchangeName: index === 1 ? "NYQ" : "NMS", currency: "USD", instrumentType: "EQUITY",
            exchangeTimezoneName: "America/New_York", currentTradingPeriod: { regular: { start: stamp, end: stamp + 23400 } } },
          timestamp: [stamp], indicators: { quote: [{
            close: [entry ? 21 : 20], volume: [index === 0 || directQuotes === "thin" && index < 12 ? 0 : 1000],
          }] },
          events: index === 53 ? { splits: { reported: { date: stamp, splitRatio: "2:1" } } } : {},
        };
        return Response.json({ chart: { result: [chart] } });
      }
      if (String(resource) !== "https://api.amber-test.invalid/sql") throw new Error("Unexpected fixture request.");
      const { query, params } = JSON.parse(options.body);
      if (query.includes("valuation_research_archives") || query.includes("valuation_research_source_objects")) {
        if (!process.env.AMBER_BROWSER_TEST_DATABASE_URL) throw new Error("Unexpected prospective archive access.");
        if (process.env.AMBER_FIXTURE_INTERRUPT_STAGE && query.startsWith("insert into") && params[1] === process.env.AMBER_FIXTURE_INTERRUPT_STAGE) {
          throw new Error("Simulated archive outage.");
        }
        return archiveFetch(resource, options);
      }
      if (query.includes("FROM annual_financials")) {
        return Response.json({ fields: [
          { name: "observed_at", dataTypeID: 1184 }, { name: "company", dataTypeID: 3802 }, { name: "annuals", dataTypeID: 3802 }
        ], rows: quote.map((company, index) => {
          const filing = process.env.AMBER_FIXTURE_NEW_FILING && formationFilings[index];
          const input = filing ? { ...company, last_filing_date: "2026-12-31", last_filing_accession: filing.accession } : company;
          return [postgresTimestamp, JSON.stringify(input), JSON.stringify(financials)];
        }),
        rowCount: quote.length, command: "SELECT" });
      }
      if (!query.includes("valuation_research_quote_batches")) throw new Error("Unexpected prospective filing or payoff access.");
      if (process.env.AMBER_FIXTURE_ARCHIVE_ONLY) throw new Error("Recovery must use the archived entry evidence.");
      if (params[0] !== "2027-01-04" && params[0] !== "2026-12-31") throw new Error("Unexpected quote session.");
      if (directQuotes) {
        const response = await archiveFetch(resource, options);
        if (!response.ok || query.trimStart().toLowerCase().startsWith("insert into")) return response;
        const result = await response.json();
        result.rows[0][0] = postgresTimestamp;
        return Response.json(result);
      }
      const entry = params[0] === "2027-01-04";
      const rows = quote.map((company, index) => {
        const missing = entry ? index === 2 || index === 3 : index === 0;
        const reused = entry ? index === 4 : index === 1;
        const date = missing ? "2026-12-30" : entry ? "2027-01-04" : "2026-12-31";
        const large = process.env.AMBER_FIXTURE_LARGE_PROFIT === "1" && index === 52;
        return { ticker: company.ticker, exchange: company.exchange, cik: reused ? "55555" : company.cik,
          price: large ? (entry ? 2100 : 2000) : (entry ? 21 : 20), priceAsOf: date,
          marketCap: large ? (entry ? 21000 : 20000) : (entry ? 210 : 200),
          volume: now.toISOString().includes("2026-12-31T21:10") || entry && index === 53 ? 0 : 1000 };
      });
      return Response.json({
        fields: [{ name: "observed_at", dataTypeID: 1184 }, { name: "quotes", dataTypeID: 3802 }],
        rows: [[postgresTimestamp, JSON.stringify(rows)]],
        rowCount: 1, command: "SELECT",
      });
    };
  `);
  function invoke(stage: string, clock: string, ...flags: string[]) {
    return spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import", fixture, cli, stage, "2026q4", "--store", store, "--ledger", ledger, ...flags], {
      encoding: "utf8", env: { ...process.env, DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
        AMBER_FIXTURE_CLOCK: clock },
    });
  }
  function success(stage: string, clock: string, ...flags: string[]) {
    const run = invoke(stage, clock, ...flags);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  function reject(stage: string, clock: string, reason: RegExp) {
    const run = invoke(stage, clock);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, reason);
  }
  const fileHash = (name: string) => createHash("sha256").update(readFileSync(join(cohort, name))).digest("hex");
  reject("prepare", "2026-12-30T20:30:00Z", /final hour/);
  reject("prepare", "2026-12-31T21:00:00Z", /final hour/);
  success("prepare", "2026-12-31T20:30:00Z");
  // Emulate a versionless prepared record from before the forward-price feature.
  const preparedPath = join(store, "prepared", "2026q4.json");
  const legacyPrepared = JSON.parse(readFileSync(preparedPath, "utf8"));
  assert.equal(legacyPrepared.futureFairValueVersion, 1);
  delete legacyPrepared.futureFairValueVersion;
  writeFileSync(preparedPath, JSON.stringify(legacyPrepared) + "\n");
  reject("freeze", "2026-12-31T20:40:00Z", /Freeze after/);
  reject("freeze", "2026-12-31T21:10:00Z", /no verified decision-session closes/);
  assert.ok(!existsSync(cohort));
  success("freeze", "2026-12-31T21:20:00Z");
  const fallbackManifest = JSON.parse(readFileSync(join(cohort, "manifest.json"), "utf8"));
  assert.equal(fallbackManifest.preparationStage, "prepared");
  assert.equal(fallbackManifest.inputsObservedAt, "2026-12-31T20:30:00.000Z");
  const hashes = ["forecasts.jsonl", "portfolios.json", "manifest.json"].map(fileHash);
  const rows = readFileSync(join(cohort, "forecasts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 54);
  assert.equal(rows[0].checkout.withholding, "decision-quote-stale");
  assert.equal(rows[1].checkout.withholding, "decision-quote-unmatched-identity");
  assert.equal(fallbackManifest.futureFairValueVersion, undefined);
  assert.ok(rows.every((row) => row.futureFairValue === undefined), "Legacy prepared records must reproduce versionless rows.");

  // Use a separate product decision so the existing test's frozen orders stay unchanged.
  const forwardStore = join(directory, "forward-store"), forwardLedger = join(directory, "forward-ledger");
  const forwardInvoke = (stage: string, clock: string) => spawnSync(process.execPath,
    ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", fixture, cli,
      stage, "2026q4", "--store", forwardStore, "--ledger", forwardLedger],
    { encoding: "utf8", env: { ...process.env, DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
      AMBER_FIXTURE_CLOCK: clock, AMBER_FIXTURE_LARGE_PROFIT: "1" } });
  for (const [stage, clock] of [["prepare", "2026-12-31T20:30:00Z"], ["freeze", "2026-12-31T21:20:00Z"]]) {
    const run = forwardInvoke(stage, clock);
    assert.equal(run.status, 0, run.stderr);
  }
  const forwardPrepared = JSON.parse(readFileSync(join(forwardStore, "prepared", "2026q4.json"), "utf8"));
  const forwardFolder = join(forwardLedger, "2026q4");
  const forwardManifestBytes = readFileSync(join(forwardFolder, "manifest.json"));
  const forwardForecastBytes = readFileSync(join(forwardFolder, "forecasts.jsonl"));
  const forwardPortfolioBytes = readFileSync(join(forwardFolder, "portfolios.json"));
  const forwardManifest = JSON.parse(forwardManifestBytes.toString());
  assert.equal(forwardPrepared.futureFairValueVersion, 1);
  assert.equal(forwardManifest.futureFairValueVersion, 1);
  assert.equal(createHash("sha256").update(forwardForecastBytes).digest("hex"), forwardManifest.artifacts.forecasts);
  const forwardRows = forwardForecastBytes.toString().trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(forwardRows[0].futureFairValue.status, "formation-input-unavailable");
  assert.equal(forwardRows[5].futureFairValue.status, "outside-large-cap");
  assert.equal(forwardRows[52].futureFairValue.status, "eligible");
  for (const side of ["incumbent", "checkout"]) {
    for (const method of ["intrinsic", "marketAnchored"]) {
      for (const horizon of [3, 5, 7]) {
        assert.ok(Number.isFinite(forwardRows[52].futureFairValue[side][method][horizon]), `${side} ${method} year ${horizon}`);
      }
    }
  }
  const strategies = JSON.parse(readFileSync(join(cohort, "portfolios.json"), "utf8"));
  assert.equal(strategies["checkout-fair-value-gap"].eligible.length, 52);
  const neutral = strategies["checkout-fair-value-gap-neutral"];
  assert.equal(neutral.eligible.length, 52);
  assert.equal(new Set(neutral.eligible.map(({ group }: { group: string }) => group)).size, 2);
  assert.ok(Math.abs(neutral.intended.reduce((weight: number, r: { weight: number }) => weight + r.weight, 0) - 1) < 1e-9);
  assert.ok(strategies["checkout-fair-value-gap"].intended.some(({ securityId }: { securityId: string }) => securityId === rows[2].securityId));
  reject("entry", "2027-01-04T20:00:00Z", /entry session has not closed/);
  const unfilled = join(directory, "unfilled.json");
  writeFileSync(unfilled, JSON.stringify([{ securityId: rows[2].securityId, date: "2027-01-04", reason: "no-print", source: "fixture exchange notice" }]));
  success("entry", "2027-01-04T21:30:00Z", "--unfilled-evidence", unfilled);
  const entry = JSON.parse(readFileSync(join(cohort, "entry.json"), "utf8"));
  assert.equal(entry.decisionManifestSha256, hashes[2]);
  assert.equal(entry.rows[2].status, "verified-unfilled");
  assert.equal(entry.rows[3].status, "unresolved");
  assert.equal(entry.rows[4].status, "unresolved");
  assert.equal(entry.rows[5].price, 21);
  assert.equal(entry.rows[53].status, "unresolved");
  assert.equal(entry.rows[53].price, null);
  assert.deepEqual(["forecasts.jsonl", "portfolios.json", "manifest.json"].map(fileHash), hashes);
  const review = success("review", "2027-01-05T12:00:00Z");
  assert.equal(review.roster, 54);
  assert.equal(review.reviewDeadline, "2027-01-15T21:00:00.000Z");
  assert.equal(review.reviewTimeliness, "on-time");
  assert.ok(review.entry["checkout-fair-value-gap"].cashWeight > 0);
  assert.ok(review.entry["checkout-fair-value-gap"].unresolvedWeight > 0);
  reject("freeze", "2027-01-04T20:00:00Z", /already has frozen forecasts/);
  reject("entry", "2027-01-05T19:00:00Z", /already has an immutable entry/);

  const issuer = rows[2].issuerId;
  const original = "0000000003-27-000001";
  const later = "0000000003-27-000002";
  const catalogName = `CIK${issuer}.json`;
  const factsName = `CIK${issuer}.json.gz`;
  const pin = (name: string, content: string | Buffer) => {
    writeFileSync(join(directory, name), content);
    return { name, sha256: createHash("sha256").update(content).digest("hex") };
  };
  const catalog = pin(catalogName, JSON.stringify({ cik: Number(issuer), filings: { recent: {
    accessionNumber: [later, original], form: ["10-K", "10-K"], reportDate: ["2026-12-31", "2026-12-31"],
    filingDate: ["2027-04-01", "2027-02-10"], acceptanceDateTime: ["2027-04-01T13:00:00Z", "2027-02-10T13:00:00Z"],
    primaryDocument: ["later.htm", "first.htm"],
  } } }));
  const fact = (val: number, accn = original) => ({ accn, start: "2026-01-01", end: "2026-12-31", val });
  const facts = pin(factsName, gzipSync(JSON.stringify({ cik: Number(issuer), facts: { "us-gaap": {
    Revenues: { units: { USD: [fact(140e6), fact(900e6, later)] } },
    NetCashProvidedByUsedInOperatingActivities: { units: { USD: [fact(30e6)] } },
    PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [fact(3e6)] } },
    ShareBasedCompensation: { units: { USD: [fact(2e6)] } },
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: [fact(10e6)] } },
  } } })));
  const clock = "2027-12-31T22:00:00Z";
  const evidence = {
    schemaVersion: 1, quarter: quarter.id, horizon: 1, observedAt: clock, decisionManifestSha256: hashes[2],
    entrySha256: fileHash("entry.json"), sources: { fundamentals: { source: "Synthetic EDGAR receipts", vintage: clock } },
    benchmarks: [], rows: [{ securityId: rows[2].securityId, actuals: { filings: [catalog], companyFacts: facts,
      splitCoverage: { through: "2027-12-31", source: "Synthetic action coverage inventory", changes: [] },
    } }],
  };
  const evidencePath = join(directory, "outcomes.json");
  writeFileSync(evidencePath, JSON.stringify(evidence));
  const premature = invoke("checkpoint", "2027-12-31T20:00:00Z", "--evidence", evidencePath);
  assert.equal(premature.status, 1);
  assert.match(premature.stderr, /after the registered checkpoint close/);
  const firstVersion = success("checkpoint", clock, "--evidence", evidencePath);
  const firstPath = join(cohort, "checkpoints", firstVersion.stage + ".json");
  const firstBytes = readFileSync(firstPath);
  const firstScore = JSON.parse(firstBytes.toString("utf8"));
  assert.equal(firstScore.result.fundamentals.revenue.paired, 1);
  assert.equal(firstScore.result.fundamentals.cashFlowPerShare.paired, 1);
  const firstDrivers = firstScore.result.fundamentals.cashFlowErrorDrivers;
  assert.equal(firstDrivers.pairedCashForecasts, 1);
  assert.equal(firstDrivers.observations, 1);
  for (const model of ["incumbent", "checkout"] as const) {
    const measure = firstDrivers[model];
    const signedContribution = (driver: string) => measure.byDriver[driver].contribution.signedMean;
    const actualError = firstScore.result.fundamentals.cashFlowPerShare[model].signedMean;
    assert.equal(signedContribution("dilutedShares"), 0);
    assert.ok(Math.abs(signedContribution("revenue") + signedContribution("netCashMargin") - actualError) < 1e-10);
    assert.ok(Math.abs(measure.byDriver.dilutedShares.errorAtRealizedDriver.signedMean - actualError) < 1e-10);
    assert.ok(Math.abs(measure.forecastError.signedMean - actualError) < 1e-10);
  }
  const actual = firstScore.result.rows.find((row: { securityId: string }) => row.securityId === rows[2].securityId).actual.reported;
  assert.equal(actual.target.accession, original);
  assert.equal(actual.revenue, 140);
  assert.equal(actual.cashFlowPerFormationShare, 2.5);
  assert.equal(firstScore.result.fundamentals.revenue.latestPairedAvailableAt, new Date(actual.target.acceptedAt).toISOString());
  const firstRevenue = firstScore.result.fundamentals.revenue;
  assert.deepEqual(firstRevenue.issuerErrors, [{ issuerId: rows[2].issuerId, observations: 1,
    incumbent: firstRevenue.incumbent.mae, checkout: firstRevenue.checkout.mae,
    primary: firstRevenue.controls.primary.mae, normalized: firstRevenue.controls.normalized.mae }]);
  assert.deepEqual(["forecasts.jsonl", "portfolios.json", "manifest.json"].map(fileHash), hashes);
  const reviewCalendar = readProspectiveCalendar({ ...calendarData, through: "2030-04-01" });
  const secondQuarter = prospectiveQuarter(reviewCalendar, "2028q1");
  const monitoredCohort = (formation: typeof quarter, filingAt: string) => {
    const receipt = structuredClone(firstScore);
    receipt.quarter = formation.id;
    receipt.result.dates = checkpointSessions(formation, reviewCalendar, 1);
    receipt.result.fundamentals.revenue.latestPairedAvailableAt = filingAt;
    const revenue = receipt.result.fundamentals.revenue;
    delete revenue.issuerErrors;
    if (formation.id === quarter.id) {
      revenue.incumbent.mae = 8;
      revenue.checkout.mae = 6;
      revenue.controls.primary.mae = 10;
      revenue.controls.normalized = null;
    } else {
      revenue.incumbent.mae = 6;
      revenue.checkout.mae = 9;
      revenue.controls.primary.mae = 8;
      revenue.controls.normalized.mae = 7;
    }
    receipt.result.observedAt = filingAt;
    receipt.recordedAt = filingAt;
    return { quarter: formation, digest: receipt.decisionManifestSha256, prior: "incumbent", model: "checkout",
      checkpoints: [receipt], investigateDrift: false };
  };
  const laterCohort = monitoredCohort(secondQuarter, "2029-04-16T21:00:00Z");
  const compareCohorts = (filingAt: string) => reviewMaturedCohorts({
    cohorts: [monitoredCohort(quarter, filingAt), laterCohort], calendar: reviewCalendar,
    now: Date.parse("2029-04-17T21:00:00Z"), minimumMaturedCohorts: 2,
  }).pairedEvidence.find(({ horizon }) => horizon === 1)!.targets[0];
  const secondClose = Date.parse(secondQuarter.decision.closeAt);
  const nonoverlap = compareCohorts(new Date(secondClose - 60_000).toISOString());
  assert.deepEqual(nonoverlap.disjointCohorts, [quarter.id, secondQuarter.id]);
  assert.equal(nonoverlap.controls.persistence.disjointCheckoutMinusControl, -1.5);
  const overlap = compareCohorts(new Date(secondClose + 60_000).toISOString());
  assert.deepEqual(overlap.disjointCohorts, [quarter.id]);
  assert.equal(overlap.checkoutMinusIncumbent, 0.5);
  assert.equal(overlap.measure, "mae-pct-of-formation-scale");
  assert.deepEqual(overlap.controls.persistence, {
    cohorts: 2, status: "descriptive-cohort-comparison", incumbentMinusControl: -2, checkoutMinusControl: -1.5,
    disjointIncumbentMinusControl: -2, disjointCheckoutMinusControl: -4, disjointCohorts: [quarter.id],
  });
  assert.deepEqual(overlap.controls["normalized-fundamental"], {
    cohorts: 1, status: "below-monitoring-floor", incumbentMinusControl: -1, checkoutMinusControl: 2,
    disjointIncumbentMinusControl: -1, disjointCheckoutMinusControl: 2, disjointCohorts: [secondQuarter.id],
  });
  assert.equal(overlap.issuerSensitivity, null);
  const issuerCohorts = [monitoredCohort(quarter, new Date(secondClose - 60_000).toISOString()), structuredClone(laterCohort)];
  const revenueOf = (cohort: typeof laterCohort) => cohort.checkpoints[0].result.fundamentals.revenue;
  Object.assign(revenueOf(issuerCohorts[0]), { paired: 4, issuerErrors: [
    { issuerId: "0000000001", observations: 1, incumbent: 8, checkout: 6, primary: 10, normalized: 7 },
    { issuerId: "0000000002", observations: 2, incumbent: 4, checkout: 0, primary: 5, normalized: 3 },
  ] });
  Object.assign(revenueOf(issuerCohorts[1]), { paired: 2, issuerErrors: [
    { issuerId: "0000000001", observations: 1, incumbent: 6, checkout: 9, primary: 8, normalized: 7 },
    { issuerId: "0000000003", observations: 1, incumbent: 1, checkout: 2, primary: 3, normalized: 1 },
  ] });
  delete issuerCohorts[1].checkpoints[0].result.fundamentals.cashFlowErrorDrivers;
  const driverReview = reviewMaturedCohorts({ cohorts: issuerCohorts, calendar: reviewCalendar,
    now: Date.parse("2029-04-17T21:00:00Z"), minimumMaturedCohorts: 2,
  }).pairedEvidence.find(({ horizon }) => horizon === 1)!.targets.find(({ target }) => target === "cash-flow-per-share")!;
  assert.deepEqual(driverReview.errorDrivers, [{ quarter: quarter.id, ...firstDrivers }]);

  const issuerReview = () => reviewMaturedCohorts({ cohorts: issuerCohorts, calendar: reviewCalendar,
    now: Date.parse("2029-04-17T21:00:00Z"), minimumMaturedCohorts: 2,
  }).pairedEvidence.find(({ horizon }) => horizon === 1)!.targets[0];
  assert.deepEqual(issuerReview().issuerSensitivity, {
    cohortsWithIssuerEvidence: 2, issuers: 3, repeatedIssuers: 1,
    identifiedPairedObservations: 5, unidentifiedPairedObservations: 1,
    checkoutMinusIncumbent: -2.5 / 3, leaveOneIssuerOut: { lower: -1.75, upper: 0.75 },
    controls: {
      primary: { incumbentMinusControl: -5 / 3, checkoutMinusControl: -2.5 },
      normalized: { incumbentMinusControl: 1 / 3, checkoutMinusControl: -0.5 },
    },
  });
  delete revenueOf(issuerCohorts[0]).issuerErrors;
  assert.equal(issuerReview().cohorts, 2);
  assert.equal(issuerReview().issuerSensitivity?.cohortsWithIssuerEvidence, 1);

  const revisionPath = join(directory, "revision.json");
  writeFileSync(revisionPath, JSON.stringify({ ...evidence, supersedes: { sha256: "0".repeat(64), reason: "Correct source inventory" } }));
  assert.match(invoke("checkpoint", clock, "--evidence", revisionPath).stderr, /must cite the current checkpoint/);
  writeFileSync(revisionPath, JSON.stringify({ ...evidence, supersedes: {
    sha256: firstScore.evidenceSha256, reason: "Reconcile later completeness report",
  } }));
  const updated = success("checkpoint", clock, "--evidence", revisionPath);
  assert.deepEqual(readFileSync(firstPath), firstBytes);
  const monitor = success("monitor", clock);
  assert.equal(monitor.cohortStatus[0].horizons[0].receipt, updated.stage.slice("checkpoint-1-".length));
  assert.equal(monitor.pairedEvidence[0].targets[0].status, "below-monitoring-floor");
  const cashReview = monitor.pairedEvidence[0].targets.find(({ target }: { target: string }) => target === "cash-flow-per-share");
  const rawCashScore = firstScore.result.fundamentals.cashFlowPerShare;
  assert.equal(cashReview.cohortDifferences[0].pairedObservations, 1);
  assert.equal(cashReview.controls.persistence.incumbentMinusControl, rawCashScore.incumbent.mae - rawCashScore.controls.primary.mae);

  const recovered = { store: join(directory, "recovered-objects"), ledger: join(directory, "recovered-ledger") };
  const create = (path: string, bytes: Buffer) => {
    if (existsSync(path)) {
      assert.deepEqual(readFileSync(path), bytes);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx" });
  };
  for (const stage of ["prepared", "decision", "entry", firstVersion.stage, updated.stage] as const) {
    const archived = packResearchArchive({ store, ledger }, "2026q4", stage);
    const digest = createHash("sha256").update(archived).digest("hex");
    assert.throws(() => unpackResearchArchive(recovered, "2026q4", stage, archived, "a".repeat(64), create), /digest/);
    unpackResearchArchive(recovered, "2026q4", stage, archived, digest, create);
    unpackResearchArchive(recovered, "2026q4", stage, archived, digest, create);
  }
  const forwardArchive = packResearchArchive({ store: forwardStore, ledger: forwardLedger }, "2026q4", "decision");
  const forwardDigest = createHash("sha256").update(forwardArchive).digest("hex");
  const forwardRecovered = { store: join(directory, "forward-restored-store"), ledger: join(directory, "forward-restored-ledger") };
  unpackResearchArchive(forwardRecovered, "2026q4", "decision", forwardArchive, forwardDigest, create);
  unpackResearchArchive(forwardRecovered, "2026q4", "decision", forwardArchive, forwardDigest, create);
  assert.deepEqual(readFileSync(join(forwardRecovered.ledger, "2026q4", "manifest.json")), forwardManifestBytes);
  assert.deepEqual(readFileSync(join(forwardRecovered.ledger, "2026q4", "forecasts.jsonl")), forwardForecastBytes);
  assert.deepEqual(readFileSync(join(forwardRecovered.ledger, "2026q4", "portfolios.json")), forwardPortfolioBytes);
  for (const file of ["forecasts.jsonl", "portfolios.json", "manifest.json", "entry.json"]) {
    assert.deepEqual(readFileSync(join(recovered.ledger, "2026q4", file)), readFileSync(join(ledger, "2026q4", file)));
  }
  assert.deepEqual(readFileSync(join(recovered.ledger, "2026q4", "checkpoints", firstVersion.stage + ".json")), firstBytes);
  assert.equal(fallbackManifest.calendarObjectSha256, originalCalendarSha256);
  assert.equal(entry.calendarObjectSha256, originalCalendarSha256);
  assert.equal(firstScore.calendarObjectSha256, originalCalendarSha256);
  assert.deepEqual(readFileSync(join(recovered.store, "objects", originalCalendarSha256)), originalCalendar);
  const recoveredEntry = join(recovered.ledger, "2026q4", "entry.json");
  writeFileSync(recoveredEntry, JSON.stringify({ ...entry, calendarObjectSha256: "f".repeat(64) }));
  assert.throws(() => packResearchArchive(recovered, "2026q4", "entry"), /archived exchange calendar.*digest/);
  writeFileSync(recoveredEntry, JSON.stringify({ ...entry, calendarObjectSha256: undefined }));
  assert.ok(packResearchArchive(recovered, "2026q4", "entry").length > 0);

  const postgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
  await t.test("fresh runners recover a late review from immutable Postgres stages", {
    skip: !postgresUrl && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server",
  }, async (archiveTest) => {
    const database = new URL(postgresUrl!);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname));
    const name = `amber_browser_${randomUUID().replaceAll("-", "")}`;
    const admin = new Client({ connectionString: database.href });
    await admin.connect();
    archiveTest.after(() => admin.end());
    await admin.query(`CREATE DATABASE ${name}`);
    database.pathname = `/${name}`;
    const connection = new Client({ connectionString: database.href });
    try {
      await connection.connect();
      const migrations = ["0020_valuation_research_archives.sql", "0021_valuation_research_checkpoint_stages.sql",
        "0022_valuation_research_quote_batches.sql", "0023_valuation_research_source_objects.sql",
        "0025_valuation_research_close_preparation.sql", "0036_valuation_research_partial_quotes.sql",
        "0032_valuation_research_split_snapshots.sql", "0037_valuation_research_product_entries.sql", "0039_valuation_research_product_reviews.sql"]
        .map((file) => readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8"));
      for (let pass = 0; pass < 2; pass++) {
        for (const schema of migrations) await connection.query(schema);
      }
      const preload = fileURLToPath(new URL("./browser/postgres-preload.mjs", import.meta.url));
      await archiveTest.test("only publishes a completed quote batch and retains the original close", async () => {
        await connection.query(`
          CREATE TABLE companies (
            ticker text PRIMARY KEY, exchange text NOT NULL, cik text NOT NULL, price double precision CHECK (price > 0),
            price_as_of date, market_cap double precision, price_history jsonb, updated_at timestamptz,
            is_active boolean NOT NULL DEFAULT true
          );
          CREATE TABLE annual_financials (ticker text NOT NULL, sort_order integer NOT NULL);
          INSERT INTO companies (ticker, exchange, cik, price, price_as_of, market_cap, price_history) VALUES
            ('A', 'NYSE', '12345', 10, '2026-12-30', 30, '[{"fiscalYear":"2025","price":9}]'),
            ('B', 'NYSE', '56789', 10, '2026-12-30', 30, NULL),
            ('HALTED', 'NYSE', '77777', 10, '2026-12-30', 30, NULL),
            ('NO-VOLUME', 'NYSE', '66666', 10, '2026-12-30', 30, NULL),
            ('REUSED', 'NYSE', '22222', 10, '2026-12-30', 30, NULL),
            ('NEWER', 'NYSE', '33333', 40, '2027-01-05', 120, NULL);
        `);
        const program = `
          import { neon } from "@neondatabase/serverless";
          import { loadProductQuotes, publishProductQuoteBatch } from ${JSON.stringify(new URL(
            "../scripts/valuation-research-live-source.ts", import.meta.url,
          ).href)};
          const [date, raw, archive] = process.argv.slice(1);
          if (raw) await publishProductQuoteBatch(neon(process.env.DATABASE_URL), date, JSON.parse(raw), archive === "true");
          console.log(JSON.stringify(await loadProductQuotes(date)));
        `;
        const row = (ticker: string, cik: string, price: number, fallback = false, volume: number | null = 1000) => ({
          ticker, cik, exchange: "NYSE", price, marketCap: price * 2, volume,
          usePriorMarketCap: fallback, retainPriorPriceHistory: fallback, priceHistory: null,
        });
        function quoteRun(date: string, prices?: ReturnType<typeof row>[], archive = true) {
          return spawnSync(process.execPath, [
            "--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", preload,
            "--input-type=module", "--eval", program, date, prices === undefined ? "" : JSON.stringify(prices), String(archive),
          ], {
            encoding: "utf8", env: { ...process.env, DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
              AMBER_BROWSER_TEST_DATABASE_URL: database.href },
          });
        }
        const rejected = quoteRun("2026-12-31", [row("A", "0000012345", 18), row("B", "56789", -1)]);
        assert.notEqual(rejected.status, 0);
        const [before] = (await connection.query("SELECT price FROM companies WHERE ticker = 'A'")).rows;
        assert.equal(before.price, 10);
        const pending = quoteRun("2026-12-31", [
          row("HALTED", "77777", 12, false, 0), row("NO-VOLUME", "66666", 13, false, null),
        ]);
        assert.equal(pending.status, 0, pending.stderr);
        assert.deepEqual(JSON.parse(pending.stdout).quotes, []);
        const pendingPrices = (await connection.query("SELECT price FROM companies WHERE ticker IN ('HALTED', 'NO-VOLUME') ORDER BY ticker")).rows;
        assert.deepEqual(pendingPrices.map(({ price }) => price), [12, 13]);

        const published = quoteRun("2026-12-31", [
          row("A", "0000012345", 20, true), row("B", "56789", 21), row("REUSED", "11111", 22),
          row("NEWER", "33333", 23), row("HALTED", "77777", 12, false, 0),
        ]);
        assert.equal(published.status, 0, published.stderr);
        const firstBatch = JSON.parse(published.stdout);
        assert.deepEqual(firstBatch.quotes.map(({ ticker, price, marketCap, priceAsOf, volume }: {
          ticker: string; price: number; marketCap: number; priceAsOf: string; volume: number;
        }) => [ticker, price, marketCap, priceAsOf, volume]),
        [["A", 20, 60, "2026-12-31", 1000], ["B", 21, 42, "2026-12-31", 1000]]);
        const [fallback] = (await connection.query("SELECT price_history FROM companies WHERE ticker = 'A'")).rows;
        assert.deepEqual(fallback.price_history, [{ fiscalYear: "2025", price: 9 }]);

        const repeated = quoteRun("2026-12-31", [row("A", "12345", 22)]);
        assert.equal(repeated.status, 0, repeated.stderr);
        assert.deepEqual(JSON.parse(repeated.stdout), firstBatch);
        const dayAfter = quoteRun("2027-01-05", [row("A", "12345", 24)], false);
        assert.equal(dayAfter.status, 0, dayAfter.stderr);
        assert.deepEqual(JSON.parse(dayAfter.stdout).quotes, []);
        const oldClose = quoteRun("2026-12-31");
        assert.equal(oldClose.status, 0, oldClose.stderr);
        assert.deepEqual(JSON.parse(oldClose.stdout), firstBatch);
      });
      function scheduled(clock: string, label: string, options: Record<string, string> = {}, command = "scheduled", flags: string[] = []) {
        const root = join(directory, label);
        const run = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--import", preload, "--import", fixture, cli, command, "2026q4", "--store", join(root, "store"),
          "--ledger", join(root, "ledger"), ...flags], {
          encoding: "utf8", env: { ...process.env, DATABASE_URL: database.href,
            AMBER_FIXTURE_CLOCK: clock, AMBER_BROWSER_TEST_DATABASE_URL: database.href, ...options },
        });
        return { ...run, root };
      }
      function hostedReview(clock: string, mode = "tick") {
        const review = new URL("../scripts/valuation-research-hosted-product-review.ts", import.meta.url);
        // The rehearsal uses its checked-out test commit as an independent
        // trust root. The hosted CLI uses the protected main history.
        const program = `import { runHostedProductQuarterlyReview } from ${JSON.stringify(review.href)};
          console.log(JSON.stringify(await runHostedProductQuarterlyReview(${mode === "verify"}, Date.now(), "HEAD")));`;
        return spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--import", preload, "--import", fixture, "--input-type=module", "--eval", program], {
          encoding: "utf8", env: { ...process.env, DATABASE_URL: database.href,
            AMBER_FIXTURE_CLOCK: clock, AMBER_BROWSER_TEST_DATABASE_URL: database.href, AMBER_FIXTURE_ARCHIVE_ONLY: "1" },
        });
      }
      function hostedSplit(clock: string, batchPath?: string) {
        const product = new URL("../scripts/valuation-research-prospective.ts", import.meta.url);
        const command = batchPath === undefined ? 'hostedProductSplitReview("2026q4", 1, Date.now(), null, "HEAD")' :
          `reconcileHostedProductSplitBatch("2026q4", ${JSON.stringify(batchPath)}, false, "HEAD")`;
        const program = `import { hostedProductSplitReview, reconcileHostedProductSplitBatch } from ${JSON.stringify(product.href)};
          console.log(JSON.stringify(await ${command}));`;
        return spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--import", preload, "--import", fixture, "--input-type=module", "--eval", program], {
          encoding: "utf8", env: { ...process.env, DATABASE_URL: database.href,
            AMBER_FIXTURE_CLOCK: clock, AMBER_BROWSER_TEST_DATABASE_URL: database.href, AMBER_FIXTURE_ARCHIVE_ONLY: "1" },
        });
      }
      async function archiveDigests() {
        const { rows } = await connection.query<{ stage: string; payload_sha256: string }>(
          "SELECT stage, payload_sha256 FROM valuation_research_archives ORDER BY stage");
        return Object.fromEntries(rows.map(({ stage, payload_sha256 }) => [stage, payload_sha256]));
      }
      const readiness = spawnSync(process.execPath, [
        "--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import", preload, cli, "verify", "2026q4",
      ], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: database.href,
          AMBER_BROWSER_TEST_DATABASE_URL: database.href },
      });
      assert.equal(readiness.status, 0, readiness.stderr);
      assert.equal(JSON.parse(readiness.stdout).status, "ready");
      assert.deepEqual(await archiveDigests(), {});
      const reviewReadiness = hostedReview("2026-12-01T18:00:00Z", "verify");
      assert.equal(reviewReadiness.status, 0, reviewReadiness.stderr);
      assert.deepEqual(JSON.parse(reviewReadiness.stdout), { status: "verified", quarter: null });
      assert.equal(Number((await connection.query("SELECT count(*) FROM valuation_research_product_reviews")).rows[0].count), 0);
      const earlyReview = hostedReview("2027-01-05T22:00:00Z");
      assert.equal(earlyReview.status, 0, earlyReview.stderr);
      assert.equal(JSON.parse(earlyReview.stdout).status, "waiting-for-quarterly-review");
      const prepare = scheduled("2026-12-31T20:30:00Z", "scheduled-prepare");
      assert.equal(prepare.status, 0, prepare.stderr);
      const early = await archiveDigests();
      const nearClose = scheduled("2026-12-31T20:53:00Z", "scheduled-prepare-close", { AMBER_FIXTURE_NEW_FILING: "1" });
      assert.equal(nearClose.status, 0, nearClose.stderr);
      assert.equal((await archiveDigests()).prepared, early.prepared);
      await connection.query("DELETE FROM valuation_research_quote_batches WHERE session_date = '2026-12-31'");
      const productBefore = (await connection.query("SELECT ticker, price, price_as_of FROM companies ORDER BY ticker")).rows;
      const thin = scheduled("2026-12-31T21:20:00Z", "scheduled-thin-quotes", { AMBER_FIXTURE_DIRECT_QUOTES: "thin" });
      assert.equal(thin.status, 1, thin.stdout);
      assert.match(thin.stderr, /Research quote fallback verified 41\/54 closes/);
      assert.equal((await connection.query("SELECT count(*) FROM valuation_research_quote_batches")).rows[0].count, "0");
      assert.ok(Number((await connection.query("SELECT count(*) FROM valuation_research_partial_quotes")).rows[0].count) > 0);
      const partial = [{ ticker: "FIXTURE0", exchange: "NASDAQ", cik: "1", price: 20,
        priceAsOf: "2026-12-31", marketCap: 200, volume: 1000, source: "Original partial batch" }];
      await connection.query(
        "INSERT INTO valuation_research_quote_batches (session_date, observed_at, quotes) VALUES ($1, $2, $3::jsonb)",
        ["2026-12-31", "2026-12-31T21:19:00Z", JSON.stringify(partial)],
      );
      const thinExisting = scheduled("2026-12-31T21:20:00Z", "scheduled-partial-batch",
        { AMBER_FIXTURE_DIRECT_QUOTES: "thin" });
      assert.equal(thinExisting.status, 1, thinExisting.stdout);
      assert.match(thinExisting.stderr, /Research quote fallback verified 42\/54 closes/);
      assert.equal((await archiveDigests()).decision, undefined);
      const supplemental = scheduled("2026-12-31T21:20:00Z", "scheduled-supplemented-batch",
        { AMBER_FIXTURE_DIRECT_QUOTES: "1" });
      assert.equal(supplemental.status, 0, supplemental.stderr);
      const supplemented = JSON.parse(readFileSync(join(supplemental.root, "ledger", "2026q4", "manifest.json"), "utf8"));
      const supplementalEvidence = JSON.parse(readFileSync(join(supplemental.root, "store", "objects", supplemented.quotesSha256), "utf8"));
      assert.ok(supplementalEvidence.quotes.length >= 49);
      const [unchangedPartial] = (await connection.query("SELECT quotes FROM valuation_research_quote_batches WHERE session_date = '2026-12-31'")).rows;
      assert.deepEqual(unchangedPartial.quotes, partial);
      await connection.query("DELETE FROM valuation_research_archives WHERE stage = 'decision'");
      await connection.query("DELETE FROM valuation_research_quote_batches WHERE session_date = '2026-12-31'");
      const retainedAfterWindow = scheduled("2027-01-04T15:00:00Z", "scheduled-retained-quotes",
        { AMBER_FIXTURE_DIRECT_QUOTES: "1" });
      assert.equal(retainedAfterWindow.status, 0, retainedAfterWindow.stderr);
      const retainedManifest = JSON.parse(readFileSync(join(retainedAfterWindow.root, "ledger", "2026q4", "manifest.json"), "utf8"));
      const retainedEvidence = JSON.parse(readFileSync(join(retainedAfterWindow.root, "store", "objects", retainedManifest.quotesSha256), "utf8"));
      assert.ok(retainedEvidence.partialResearchQuotes.attempts.length > 0);
      assert.equal((await connection.query("SELECT count(*) FROM valuation_research_quote_batches")).rows[0].count, "0");
      await connection.query("DELETE FROM valuation_research_archives WHERE stage = 'decision'");
      await connection.query("DELETE FROM valuation_research_partial_quotes WHERE session_date = '2026-12-31'");
      const lateQuotes = scheduled("2027-01-04T15:00:00Z", "scheduled-late-quotes", { AMBER_FIXTURE_DIRECT_QUOTES: "1" });
      assert.equal(lateQuotes.status, 1, lateQuotes.stdout);
      assert.match(lateQuotes.stderr, /Research quote fallback verified 0\/54 closes/);
      assert.equal((await connection.query("SELECT count(*) FROM valuation_research_quote_batches")).rows[0].count, "0");
      const freeze = scheduled("2026-12-31T21:20:00Z", "scheduled-freeze",
        { AMBER_FIXTURE_DIRECT_QUOTES: "1", AMBER_FIXTURE_REUSED_LISTING: "1" });
      assert.equal(freeze.status, 0, freeze.stderr);
      const [archivedBatch] = (await connection.query("SELECT quotes FROM valuation_research_quote_batches WHERE session_date = '2026-12-31'")).rows;
      assert.equal(archivedBatch.quotes.length, 51);
      assert.ok(archivedBatch.quotes.every(({ source }: { source: string }) => source.includes("captured directly")));
      assert.deepEqual((await connection.query("SELECT ticker, price, price_as_of FROM companies ORDER BY ticker")).rows, productBefore);
      const manifest = JSON.parse(readFileSync(join(freeze.root, "ledger", "2026q4", "manifest.json"), "utf8"));
      assert.equal(manifest.preparationStage, "prepared-close");
      assert.equal(manifest.inputsObservedAt, "2026-12-31T20:53:00.000Z");
      const frozenInputs = JSON.parse(readFileSync(join(freeze.root, "store", "objects", manifest.inputsSha256), "utf8"));
      assert.equal(frozenInputs.companies[2].lastFiling.accessionNumber, formationFilings[2].accession);
      const frozenForecasts = readFileSync(join(freeze.root, "ledger", "2026q4", "forecasts.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line));
      const decisionEvidence = JSON.parse(readFileSync(join(freeze.root, "store", "objects", manifest.quotesSha256), "utf8"));
      const observedDirectory = decisionEvidence.listingDirectory;
      assert.equal(createHash("sha256").update(observedDirectory.payload).digest("hex"), observedDirectory.sha256);
      assert.equal(observedDirectory.observedAt, "2026-12-31T21:20:00.000Z");
      assert.equal(frozenForecasts[10].checkout.withholding, "decision-quote-unmatched-identity");
      assert.equal(frozenForecasts[10].quote.price, null);
      assert.equal(frozenForecasts[11].quote.status, "fresh");
      const verifiedCatalog = frozenInputs.formationFilingCatalogs["0000000003"];
      const originalCatalog = Buffer.from(verifiedCatalog.payloadBase64, "base64");
      assert.equal(createHash("sha256").update(originalCatalog).digest("hex"), verifiedCatalog.sha256);
      assert.equal(JSON.parse(originalCatalog.toString()).filings.recent.accessionNumber[0], formationFilings[2].accession);
      assert.deepEqual(frozenForecasts[2].filingEvidence, {
        acceptedAt: formationFilings[2].acceptedAt, observedAt: "2026-12-31T20:53:00.000Z",
        catalogSha256: verifiedCatalog.sha256, source: "https://data.sec.gov/submissions/CIK0000000003.json",
      });
      assert.equal(frozenForecasts[2].checkout.withholding, null);
      for (const index of [6, 7, 8, 9]) {
        assert.equal(frozenForecasts[index].checkout.withholding, "unverified-formation-day-filing");
      }
      const noEntry = scheduled("2027-01-16T12:00:00Z", "scheduled-missing-entry", { AMBER_FIXTURE_ARCHIVE_ONLY: "1" });
      assert.equal(noEntry.status, 1, noEntry.stdout);
      assert.match(noEntry.stderr, /Late review.*requires an archived entry receipt/);
      assert.deepEqual(Object.keys(await archiveDigests()), ["decision", "prepared", "prepared-close"]);
      const partialEntry = [{ ticker: "FIXTURE0", exchange: "NASDAQ", cik: "1", price: 21,
        priceAsOf: "2027-01-04", marketCap: 210, volume: 1000, source: "Original partial entry" }];
      await connection.query(
        "INSERT INTO valuation_research_quote_batches (session_date, observed_at, quotes) VALUES ($1, $2, $3::jsonb)",
        ["2027-01-04", "2027-01-04T21:29:00Z", JSON.stringify(partialEntry)],
      );
      const partialEntryRun = scheduled("2027-01-04T21:30:00Z", "scheduled-partial-entry",
        { AMBER_FIXTURE_DIRECT_QUOTES: "thin" });
      assert.equal(partialEntryRun.status, 1, partialEntryRun.stdout);
      assert.match(partialEntryRun.stderr, /Research quote fallback verified 42\/54 closes/);
      assert.equal((await archiveDigests()).entry, undefined);
      const interruption = scheduled("2027-01-04T21:30:00Z", "scheduled-entry",
        { AMBER_FIXTURE_INTERRUPT_STAGE: "review", AMBER_FIXTURE_DIRECT_QUOTES: "1", AMBER_FIXTURE_REUSED_LISTING: "1" });
      assert.equal(interruption.status, 1, interruption.stdout);
      assert.match(interruption.stderr, /Could not write the private review valuation archive/);
      assert.doesNotMatch(interruption.stderr, /Simulated archive outage/);
      const recorded = await archiveDigests();
      assert.deepEqual(Object.keys(recorded), ["decision", "entry", "prepared", "prepared-close"]);
      const fallbackEntry = JSON.parse(readFileSync(join(interruption.root, "ledger", "2026q4", "entry.json"), "utf8"));
      assert.equal(fallbackEntry.rows[0].source, "Original partial entry");
      assert.equal(fallbackEntry.rows[5].price, 21);
      assert.match(fallbackEntry.rows[5].source, /captured directly/);
      assert.equal(fallbackEntry.rows[11].reason, "unmatched-identity");
      assert.equal(fallbackEntry.rows[11].price, null);
      assert.equal(fallbackEntry.rows[53].status, "unresolved");
      const [unchangedEntry] = (await connection.query("SELECT quotes FROM valuation_research_quote_batches WHERE session_date = '2027-01-04'")).rows;
      assert.deepEqual(unchangedEntry.quotes, partialEntry);

      const recoveredRun = scheduled("2027-01-16T12:00:00Z", "scheduled-recovery", { AMBER_FIXTURE_ARCHIVE_ONLY: "1" });
      assert.equal(recoveredRun.status, 0, recoveredRun.stderr);
      const recoveredQuarter = join(recoveredRun.root, "ledger", "2026q4");
      const lateReview = JSON.parse(readFileSync(join(recoveredQuarter, "review.json"), "utf8"));
      assert.equal(lateReview.reviewTimeliness, "late");
      assert.equal(lateReview.reviewedAt, "2027-01-16T12:00:00.000Z");
      assert.equal(lateReview.reviewDeadline, review.reviewDeadline);
      assert.deepEqual(readFileSync(join(recoveredQuarter, "entry.json")),
        readFileSync(join(interruption.root, "ledger", "2026q4", "entry.json")));
      const complete = await archiveDigests();
      assert.deepEqual(Object.keys(complete), ["decision", "entry", "monitor", "prepared", "prepared-close", "review"]);
      for (const [stage, digest] of Object.entries(recorded)) assert.equal(complete[stage], digest);
      const repeat = scheduled("2027-01-17T12:00:00Z", "scheduled-repeat", { AMBER_FIXTURE_ARCHIVE_ONLY: "1" });
      assert.equal(repeat.status, 0, repeat.stderr);
      assert.deepEqual(await archiveDigests(), complete);
      const restore = scheduled("2027-01-17T12:00:00Z", "scheduled-restore", { AMBER_FIXTURE_ARCHIVE_ONLY: "1" }, "restore");
      assert.equal(restore.status, 0, restore.stderr);
      for (const file of ["2026q4.json", "2026q4-close.json"]) {
        assert.ok(existsSync(join(restore.root, "store", "prepared", file)));
      }
      for (const file of ["manifest.json", "forecasts.jsonl", "portfolios.json", "entry.json", "review.json", "monitor.json"]) {
        assert.deepEqual(readFileSync(join(restore.root, "ledger", "2026q4", file)),
          readFileSync(join(recoveredQuarter, file)));
      }
      const firstHostedReview = hostedReview("2027-01-12T22:00:00Z");
      assert.equal(firstHostedReview.status, 0, firstHostedReview.stderr);
      const firstHostedResult = JSON.parse(firstHostedReview.stdout);
      assert.equal(firstHostedResult.status, "quarterly-review-archived");
      assert.equal(firstHostedResult.quarter, "2026q4");
      assert.equal(firstHostedResult.formations, 1);
      const firstHostedBytes = (await connection.query<{ payload: Buffer }>(
        "SELECT payload FROM valuation_research_product_reviews WHERE payload_sha256=$1", [firstHostedResult.reviewSha256])).rows[0].payload;
      const firstHostedReceipt = JSON.parse(firstHostedBytes.toString());
      assert.equal(firstHostedReceipt.afterDeadline, false);
      assert.deepEqual(firstHostedReceipt.formations[0].entryCoverage, fallbackEntry.coverage);
      assert.deepEqual(Buffer.from(firstHostedReceipt.calendar, "base64"), originalCalendar);
      const sameHostedReview = hostedReview("2027-01-13T22:00:00Z");
      assert.equal(sameHostedReview.status, 0, sameHostedReview.stderr);
      assert.equal(JSON.parse(sameHostedReview.stdout).reviewSha256, firstHostedResult.reviewSha256);
      assert.equal(JSON.parse(sameHostedReview.stdout).status, "quarterly-review-current");
      const beforeOutcomes = hostedReview(clock);
      assert.equal(beforeOutcomes.status, 0, beforeOutcomes.stderr);
      const beforeOutcomesReview = JSON.parse(beforeOutcomes.stdout);
      assert.equal(beforeOutcomesReview.quarter, "2027q3");
      assert.deepEqual(beforeOutcomesReview.archiveIssues.map(({ quarter }: { quarter: string }) => quarter),
        ["2027q1", "2027q2", "2027q3"]);

      const rawCatalogPath = join(directory, "raw-submissions.json");
      const rawFactsPath = join(directory, "raw-company-facts.json");
      const rawCatalog = readFileSync(join(directory, catalogName));
      const rawFacts = gunzipSync(readFileSync(join(directory, factsName)));
      writeFileSync(rawCatalogPath, rawCatalog);
      writeFileSync(rawFactsPath, rawFacts);
      const collected = scheduled(clock, "scheduled-collect", { AMBER_FIXTURE_SEC_ISSUER: issuer,
        AMBER_FIXTURE_SEC_CATALOG: rawCatalogPath, AMBER_FIXTURE_SEC_FACTS: rawFactsPath },
      "collect-fundamentals", ["--horizon", "1", "--archive"]);
      assert.equal(collected.status, 0, collected.stderr);
      const lines = collected.stdout.trim().split("\n").map((line) => JSON.parse(line));
      const archivedStage = lines.at(-1).stage;
      assert.match(archivedStage, /^checkpoint-1-/);
      const restoredRun = scheduled(clock, "read-original-sec", {}, "restore");
      assert.equal(restoredRun.status, 0, restoredRun.stderr);
      const objectDir = join(restoredRun.root, "store", "objects");
      const readObject = (digest: string) => readFileSync(join(objectDir, digest));
      const stored = JSON.parse(readFileSync(join(restoredRun.root, "ledger", quarter.id, "checkpoints", archivedStage + ".json"), "utf8"));
      assert.equal(stored.result.fundamentals.revenue.paired, 1);
      assert.equal(stored.result.fundamentals.cashFlowPerShare.paired, 0);
      assert.equal(stored.result.fundamentals.cashFlowErrorDrivers, undefined);
      assert.match(stored.scorerObjectSha256, /^[a-f0-9]{64}$/);
      const frozenScorer = readObject(stored.scorerObjectSha256);
      assert.equal(createHash("sha256").update(frozenScorer).digest("hex"), stored.scorerObjectSha256);
      const automaticEvidence = JSON.parse(readObject(stored.evidenceSha256).toString());
      const initial = automaticEvidence.rows[0].actuals;
      assert.deepEqual(readObject(initial.originalSecResponses.filings[0].sha256), rawCatalog);
      assert.deepEqual(readObject(initial.originalSecResponses.companyFacts.sha256), rawFacts);

      const revisedAt = "2028-01-02T22:00:00Z";
      const revised = { ...automaticEvidence, observedAt: revisedAt,
        supersedes: { sha256: stored.evidenceSha256, reason: "Reconcile share actions and validate stored SEC originals." } };
      const revisionEvidence = join(directory, "automatic-revision.json");
      const forged = pin("changed-company-facts.json.gz", gzipSync(Buffer.from("{}")));
      const sourceProof = pin("class-split-proof.json", JSON.stringify({ source: "Fixture exchange action coverage", changes: [] }));
      automaticEvidence.rows[0].actuals = { ...initial, companyFacts: { name: factsName, sha256: forged.sha256 },
        splitCoverage: { through: "2027-12-31", source: "Fixture exchange action coverage", changes: [] }, supportingFiles: [sourceProof] };
      // Filename stays bound to the issuer. The new artifact differs from the SEC response.
      writeFileSync(join(directory, factsName), readFileSync(join(directory, forged.name)));
      writeFileSync(revisionEvidence, JSON.stringify(revised));
      const inconsistent = scheduled(revisedAt, "reject-mutated-copy", {}, "checkpoint", ["--archive", "--evidence", revisionEvidence]);
      assert.equal(inconsistent.status, 1);
      assert.match(inconsistent.stderr, /Compact filing inputs differ from their original SEC responses/);
      rmSync(join(directory, factsName));
      const splitCoveragePath = join(directory, "split-coverage.json");
      const reviewedRow = { securityId: rows[2].securityId, issuerId: issuer, accession: original,
        from: quarter.decision.date, through: "2027-12-31", changes: [] };
      const classWindowReview = pin("class-window-review.json", JSON.stringify({ schemaVersion: 1, mode: "reviewed-class-split-window",
        complete: true, reviewedAt: revisedAt, ...reviewedRow,
        authority: [{ sha256: sourceProof.sha256, publisher: "sec", coverage: "both",
          url: `https://www.sec.gov/Archives/edgar/data/${Number(issuer)}/synthetic/fixture.htm` }] }));
      const splitCoverage = {
        schemaVersion: 1, quarter: quarter.id, horizon: 1, observedAt: revisedAt, basedOnEvidenceSha256: stored.evidenceSha256,
        source: "Fixture exchange action coverage", supportingFiles: [sourceProof, classWindowReview],
        rows: [{ ...reviewedRow, reviewSha256: classWindowReview.sha256 }],
      };
      const queuedSplit = hostedSplit(revisedAt);
      assert.equal(queuedSplit.status, 0, queuedSplit.stderr);
      const productQueue = JSON.parse(queuedSplit.stdout);
      assert.equal(productQueue.basedOnEvidenceSha256, stored.evidenceSha256);
      assert.equal(productQueue.counts.rows, 1);
      assert.equal(productQueue.rows[0].accession, original);
      const importSplits = (label: string) => scheduled(revisedAt, label, {}, "reconcile-splits",
        ["--archive", "--evidence", splitCoveragePath]);
      writeFileSync(splitCoveragePath, JSON.stringify({ ...splitCoverage, rows: [{ ...splitCoverage.rows[0], accession: later }] }));
      const wrongAccession = importSplits("wrong-split-filing");
      assert.equal(wrongAccession.status, 1, wrongAccession.stdout);
      assert.match(wrongAccession.stderr, /matching security, issuer and original accession/);
      writeFileSync(splitCoveragePath, JSON.stringify({ ...splitCoverage, rows: [{ ...splitCoverage.rows[0], through: "2027-02-09" }] }));
      const shortCoverage = importSplits("short-split-coverage");
      assert.equal(shortCoverage.status, 1, shortCoverage.stdout);
      assert.match(shortCoverage.stderr, /through the original filing/);
      writeFileSync(splitCoveragePath, JSON.stringify({ ...splitCoverage, basedOnEvidenceSha256: "0".repeat(64) }));
      const staleCoverage = importSplits("stale-split-coverage");
      assert.equal(staleCoverage.status, 1, staleCoverage.stdout);
      assert.match(staleCoverage.stderr, /cite the current checkpoint/);
      writeFileSync(splitCoveragePath, JSON.stringify(splitCoverage));
      const splitBatchBytes = readFileSync(splitCoveragePath);
      const splitBatchDigest = createHash("sha256").update(splitBatchBytes).digest("hex");
      const originalSourceProof = readFileSync(join(directory, sourceProof.name));
      writeFileSync(join(directory, sourceProof.name), "Changed fixture data");
      const changedSource = importSplits("changed-split-source");
      assert.equal(changedSource.status, 1, changedSource.stdout);
      assert.match(changedSource.stderr, /Market attachment changed/);
      writeFileSync(join(directory, sourceProof.name), originalSourceProof);
      const beforeVerifiedSplit = await archiveDigests();
      const verifiedSplit = hostedSplit(revisedAt, splitCoveragePath);
      assert.equal(verifiedSplit.status, 0, verifiedSplit.stderr);
      assert.equal(JSON.parse(verifiedSplit.stdout).cashFlowPairs, 1);
      assert.deepEqual(await archiveDigests(), beforeVerifiedSplit);
      const supplement = importSplits("append-share-proof");
      assert.equal(supplement.status, 0, supplement.stderr);
      rmSync(join(directory, sourceProof.name));
      const repeatedSupplement = importSplits("retry-share-proof");
      assert.equal(repeatedSupplement.status, 0, repeatedSupplement.stderr);
      assert.equal(JSON.parse(repeatedSupplement.stdout).unchanged, true);
      const final = scheduled(revisedAt, "restore-share-proof", {}, "restore");
      assert.equal(final.status, 0, final.stderr);
      const finalStage = JSON.parse(supplement.stdout).stage;
      const finalReceipt = JSON.parse(readFileSync(join(final.root, "ledger", quarter.id, "checkpoints", finalStage + ".json"), "utf8"));
      assert.equal(finalReceipt.result.fundamentals.cashFlowPerShare.paired, 1);
      assert.equal(finalReceipt.result.rows.find((item: { securityId: string }) => item.securityId === rows[2].securityId).actual.reported.cashFlowPerFormationShare, 2.5);
      assert.equal(finalReceipt.supersedes.sha256, stored.evidenceSha256);
      assert.deepEqual(readFileSync(join(final.root, "store", "objects", sourceProof.sha256)),
        originalSourceProof);
      assert.deepEqual(readFileSync(join(final.root, "store", "objects", splitBatchDigest)), splitBatchBytes);
      const publishedOutcomes = hostedReview(revisedAt);
      assert.equal(publishedOutcomes.status, 0, publishedOutcomes.stderr);
      const updatedReview = JSON.parse(publishedOutcomes.stdout);
      assert.equal(updatedReview.status, "quarterly-review-revised");
      const updatedBytes = (await connection.query<{ payload: Buffer; parent_sha256: string }>(
        "SELECT payload,parent_sha256 FROM valuation_research_product_reviews WHERE payload_sha256=$1",
        [updatedReview.reviewSha256])).rows[0];
      assert.equal(updatedBytes.parent_sha256, beforeOutcomesReview.reviewSha256);
      const updatedReceipt = JSON.parse(updatedBytes.payload.toString());
      assert.equal(updatedReceipt.cohortStatus[0].horizons[0].status, "measured");
      assert.equal(updatedReceipt.cohortStatus[0].horizons[0].receipt, finalReceipt.evidenceSha256);
      const stageFile = join(final.root, "ledger", quarter.id, "checkpoints", finalStage + ".json");
      const archivedRow = (await connection.query<{ payload_sha256: string; payload_base64: string }>(
        "SELECT payload_sha256,payload_base64 FROM valuation_research_archives WHERE cohort_key=$1 AND stage=$2",
        [quarter.id, finalStage])).rows[0];
      const altered = structuredClone(finalReceipt);
      altered.result.fundamentals.revenue.paired = 100;
      writeFileSync(stageFile, JSON.stringify(altered));
      const forgedOutcome = packResearchArchive({ store: join(final.root, "store"), ledger: join(final.root, "ledger") },
        quarter.id, finalStage);
      async function replaceCheckpoint(payload: string, digest: string) {
        await connection.query("UPDATE valuation_research_archives SET payload_base64=$3,payload_sha256=$4 WHERE cohort_key=$1 AND stage=$2",
          [quarter.id, finalStage, payload, digest]);
      }
      try {
        await replaceCheckpoint(forgedOutcome.toString("base64"), createHash("sha256").update(forgedOutcome).digest("hex"));
        const tampered = hostedReview(revisedAt);
        assert.equal(tampered.status, 1, tampered.stdout);
        assert.match(tampered.stderr, /archived product checkpoint result does not replay/);
        const savedRevisions = await connection.query("SELECT count(*) FROM valuation_research_product_reviews WHERE quarter='2027q3'");
        assert.equal(Number(savedRevisions.rows[0].count), 2);
      } finally {
        await replaceCheckpoint(archivedRow.payload_base64, archivedRow.payload_sha256);
      }

      const marketCalendar = join(directory, "synthetic-market-calendar.json");
      const calendarFixture = JSON.parse(readFileSync(new URL("../research/valuation/prospective-calendar.json", import.meta.url), "utf8"));
      writeFileSync(marketCalendar, JSON.stringify({ ...calendarFixture, through: "2030-01-31" }));
      const marketOptions = { AMBER_FIXTURE_CALENDAR: marketCalendar };
      const marketClock = "2030-01-04T22:00:00Z";
      const securityId = rows[5].securityId;
      const sourcePackage = pin("market-delivery.json", JSON.stringify({
        securityId, terminalCloses: { "2029-12-31": 40, "2030-01-04": 42 }, actions: [],
      }));
      const usageTerms = pin("market-usage.txt", "Fixture delivery may be retained for internal research and replay.");
      const marketPath = (from: string, through: string, close: number) => ({
        from, through, verifiedBy: "Fixture source delivery", actions: [],
        endQuotes: [{ securityId, quote: { session: through, close, source: sourcePackage.name } }],
      });
      const archivedHash = (file: string) => createHash("sha256").update(readFileSync(
        join(final.root, "ledger", quarter.id, file),
      )).digest("hex");
      const marketEvidence = {
        schemaVersion: 1, horizon: 3, quarter: quarter.id, observedAt: marketClock,
        decisionManifestSha256: archivedHash("manifest.json"), entrySha256: archivedHash("entry.json"),
        sources: { wealth: { source: "Fixture market provider", vintage: marketClock, usage: "Internal research",
          method: "raw-closes-with-reconciled-actions", supportingFiles: [sourcePackage, usageTerms] } },
        benchmarks: [], rows: [{ securityId, decisionWealth: marketPath(quarter.decision.date, "2029-12-31", 40),
          executionWealth: marketPath(quarter.entry.date, "2030-01-04", 42) }],
      };
      const marketEvidencePath = join(directory, "market-checkpoint.json");
      writeFileSync(marketEvidencePath, JSON.stringify(marketEvidence));
      const addedMarket = scheduled(marketClock, "store-market-files", marketOptions, "checkpoint",
        ["--archive", "--evidence", marketEvidencePath]);
      assert.equal(addedMarket.status, 0, addedMarket.stderr);
      const marketStage = JSON.parse(addedMarket.stdout).stage;
      const evidenceDigest = marketStage.slice("checkpoint-3-".length);
      for (const file of [sourcePackage, usageTerms]) rmSync(join(directory, file.name));
      const revisionTime = "2030-01-05T22:00:00Z";
      writeFileSync(marketEvidencePath, JSON.stringify({ ...marketEvidence, observedAt: revisionTime,
        supersedes: { sha256: evidenceDigest, reason: "Reconcile prior source files from the private archive." } }));
      const revisedMarket = scheduled(revisionTime, "revise-market-from-archive", marketOptions, "checkpoint",
        ["--archive", "--evidence", marketEvidencePath]);
      assert.equal(revisedMarket.status, 0, revisedMarket.stderr);
      const restoredMarket = scheduled(revisionTime, "restore-market-files", marketOptions, "restore");
      assert.equal(restoredMarket.status, 0, restoredMarket.stderr);
      const marketObjects = join(restoredMarket.root, "store", "objects");
      assert.deepEqual(readFileSync(join(marketObjects, sourcePackage.sha256)), Buffer.from(JSON.stringify({
        securityId, terminalCloses: { "2029-12-31": 40, "2030-01-04": 42 }, actions: [],
      })));
      assert.equal(readFileSync(join(marketObjects, usageTerms.sha256), "utf8"),
        "Fixture delivery may be retained for internal research and replay.");
      const revisedMarketStage = JSON.parse(revisedMarket.stdout).stage;
      const marketReceipt = JSON.parse(readFileSync(join(restoredMarket.root, "ledger", quarter.id, "checkpoints",
        revisedMarketStage + ".json"), "utf8"));
      const extendedCalendar = readFileSync(marketCalendar);
      const extendedCalendarSha256 = createHash("sha256").update(extendedCalendar).digest("hex");
      assert.notEqual(extendedCalendarSha256, originalCalendarSha256);
      assert.equal(marketReceipt.calendarObjectSha256, extendedCalendarSha256);
      assert.deepEqual(readFileSync(join(marketObjects, extendedCalendarSha256)), extendedCalendar);
      assert.deepEqual(readFileSync(join(marketObjects, originalCalendarSha256)), originalCalendar);
      assert.deepEqual(marketReceipt.sourceObjectSha256s, [sourcePackage.sha256, usageTerms.sha256].sort());
      const holding = marketReceipt.result.rows.find((item: { securityId: string }) => item.securityId === securityId);
      assert.equal(holding.fromDecision.gross, 2);
      assert.equal(holding.fromExecution.gross, 2);

      const threeYearAccession = "0000000003-29-000001";
      const threeYearFiling = { accessionNumber: [threeYearAccession], form: ["10-K"], reportDate: ["2028-12-31"],
        filingDate: ["2029-02-13"], acceptanceDateTime: ["2029-02-13T15:00:00Z"], primaryDocument: ["third-fy.htm"] };
      writeFileSync(rawCatalogPath, JSON.stringify({ cik: Number(issuer), filings: { recent: threeYearFiling } }));
      const thirdYearFacts = JSON.parse(rawFacts.toString("utf8"));
      for (const { units } of Object.values(thirdYearFacts.facts["us-gaap"]) as { units: Record<string, Array<ReturnType<typeof fact>>> }[]) {
        for (const items of Object.values(units)) items.splice(0, items.length,
          { ...items[0], accn: threeYearAccession, start: "2028-01-01", end: "2028-12-31" });
      }
      writeFileSync(rawFactsPath, JSON.stringify(thirdYearFacts));
      const threeYearSec = scheduled(revisionTime, "collect-three-year-with-wealth", {
        ...marketOptions, AMBER_FIXTURE_SEC_ISSUER: issuer,
        AMBER_FIXTURE_SEC_CATALOG: rawCatalogPath, AMBER_FIXTURE_SEC_FACTS: rawFactsPath,
      }, "collect-fundamentals", ["--horizon", "3", "--archive"]);
      assert.equal(threeYearSec.status, 0, threeYearSec.stderr);
      const threeYearBase = JSON.parse(threeYearSec.stdout.trim().split("\n").at(-1)!);
      const change = { date: "2028-12-29", newPerOld: 2, source: "Fixture split notice" };
      const thirdYearProof = pin("third-year-split.json", JSON.stringify(change));
      writeFileSync(splitCoveragePath, JSON.stringify({
        ...splitCoverage, horizon: 3, observedAt: revisionTime, basedOnEvidenceSha256: threeYearBase.stage.slice("checkpoint-3-".length),
        supportingFiles: [thirdYearProof], rows: [{ ...splitCoverage.rows[0], accession: threeYearAccession,
          through: "2029-02-13", changes: [change] }],
      }));
      const threeYearUpdate = scheduled(revisionTime, "reconcile-three-year-with-wealth", marketOptions, "reconcile-splits",
        ["--archive", "--evidence", splitCoveragePath]);
      assert.equal(threeYearUpdate.status, 0, threeYearUpdate.stderr);
      const threeYearStage = JSON.parse(threeYearUpdate.stdout).stage;
      const threeYearResult = JSON.parse(readFileSync(
        join(threeYearUpdate.root, "ledger", quarter.id, "checkpoints", threeYearStage + ".json"), "utf8",
      )).result;
      assert.equal(threeYearResult.fundamentals.cashFlowPerShare.paired, 1);
      const threeYearActual = threeYearResult.rows.find((item: { securityId: string }) => item.securityId === rows[2].securityId).actual.reported;
      assert.equal(threeYearActual.target.accession, threeYearAccession);
      assert.equal(threeYearActual.actualSharesInFormationUnits, 5);
      assert.equal(threeYearActual.cashFlowPerFormationShare, 5);
      const threeYearDrivers = threeYearResult.fundamentals.cashFlowErrorDrivers.checkout;
      const threeYearCashError = threeYearResult.fundamentals.cashFlowPerShare.checkout.signedMean;
      assert.ok(threeYearDrivers.byDriver.dilutedShares.contribution.signedMean < 0);
      assert.ok(Math.abs(threeYearDrivers.byDriver.dilutedShares.errorAtRealizedDriver.signedMean - threeYearCashError) > 0.1);
      assert.ok(Math.abs(threeYearDrivers.forecastError.signedMean - threeYearCashError) < 1e-10);
      assert.equal(threeYearResult.rows.find((item: { securityId: string }) => item.securityId === securityId).fromExecution.gross, 2);
    } finally {
      await connection.end();
      await admin.query(`DROP DATABASE ${name}`);
    }
  });
});
