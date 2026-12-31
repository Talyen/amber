import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { after, mock, test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { tempDir } from "./helpers/temp-dir.ts";
import { join } from "node:path";
import { writeCompanyData } from "../scripts/write-company-data.ts";
import { extractSingleQuarterMap, hasNewCoverageInputs, ingestCandidate, ingestCoverage, normalizeShareCountToMillions, selectCoverageCandidates } from "../scripts/ingest-edgar.ts";
import { selectFinancialSnapshots } from "../scripts/seed-neon.ts";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";

// Keep the same monotonic clock for the lifetime of the shared SEC request queue.
// Only advance it when ingestion actually requests a delay.
let elapsed = 0;
mock.method(performance, "now", () => elapsed);
mock.method(timers, "setTimeout", async (ms: number) => { elapsed += ms; });
syncBuiltinESMExports();
after(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
});

const candidate = { ticker: "EXAMPLE", name: "Example", cik: "0000000100", exchange: "NYSE" } as const;
const priorQuarterAccession = "0000000100-25-000001";
const quarterAccession = "0000000100-26-000002";
const annualAccession = "0000000100-26-000001";

function fact(start: string | undefined, end: string, value: number, form: string, filed: string, accn: string) {
  return { start, end, val: value * 1e6, form, filed, accn };
}

function annual(value: number) {
  return [2023, 2024, 2025].map((year) => fact(
    `${year}-01-01`,
    `${year}-12-31`,
    value,
    "10-K",
    `${year + 1}-02-15`,
    year === 2025 ? annualAccession : `annual-${year}`
  ));
}

function ytd(prior: number, current: number, monthDay = "06-30") {
  return [
    fact("2025-01-01", `2025-${monthDay}`, prior, "10-Q", "2025-08-01", priorQuarterAccession),
    fact("2026-01-01", `2026-${monthDay}`, current, "10-Q", "2026-08-01", quarterAccession),
  ];
}

const usd = (...facts: ReturnType<typeof fact>[]) => ({ units: { USD: facts } });

function mockSec(t: TestContext, gaap: Record<string, { units: Record<string, ReturnType<typeof fact>[]> }>,
  ciks: string[] = [candidate.cik]) {
  const unexpected: string[] = [];
  const reportsShares = Object.values(gaap).some(({ units }) => units.shares);
  const facts = { "us-gaap": gaap, ...(reportsShares ? {} : { dei: { EntityCommonStockSharesOutstanding: { units: {
    shares: [...annual(100), fact(undefined, "2026-07-20", 100, "10-Q", "2026-08-01", quarterAccession)]
      .map((entry) => ({ ...entry, start: undefined })),
  } } } }) };
  t.after(() => assert.deepEqual(unexpected, [], "Unexpected SEC requests"));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (ciks.some(cik => url === `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`)) {
      return Response.json({ entityName: candidate.name, facts });
    }
    if (!ciks.some(cik => url === `https://data.sec.gov/submissions/CIK${cik}.json`)) {
      unexpected.push(url);
      return new Response(null, { status: 404 });
    }
    return Response.json({
      filings: {
        recent: {
          form: ["8-K", "10-Q", "10-K"],
          filingDate: ["2026-08-03", "2026-08-01", "2026-02-15"],
          reportDate: ["2026-08-03", "2026-06-30", "2025-12-31"],
          accessionNumber: ["0000000100-26-000003", quarterAccession, annualAccession],
        },
      },
    });
  });
}

test("a failed refresh retains the last saved snapshot and skips replacing persisted financials", async (t) => {
  const pilot = PILOT_TICKERS[0];
  const saved = {
    ...pilot,
    lastFiling: { ...pilot.lastFiling, date: "2026-10-30", accessionNumber: "0000000100-26-000004" },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const result = await ingestCandidate(pilot, new Map([[pilot.ticker, pilot]]), new Map([[pilot.ticker, saved]]));

  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(result, { ...saved, edgarFallback: true });
  assert.deepEqual(selectFinancialSnapshots([result!], new Set([pilot.ticker])), []);
  assert.deepEqual(selectFinancialSnapshots([result!], new Set()), [result]);
  assert.deepEqual(selectFinancialSnapshots([saved], new Set([pilot.ticker])), [saved]);
});

test("TTM uses identical current and prior YTD windows across adjustments", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(1000), ...ytd(500, 550)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200), ...ytd(90, 100)),
    PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100), ...ytd(10, 50, "03-31")),
    ShareBasedCompensation: usd(...annual(40), ...ytd(20, 25)),
    OperatingIncomeLoss: usd(
      ...annual(180),
      fact("2025-04-01", "2025-06-30", 60, "10-Q", "2025-08-01", priorQuarterAccession),
      fact("2026-04-01", "2026-06-30", 80, "10-Q", "2026-08-01", quarterAccession)
    ),
    NetIncomeLoss: usd(
      ...annual(150),
      ...ytd(60, 75),
      fact("2025-01-05", "2025-06-30", 80, "10-Q/A", "2026-08-05", "wrong-prior-window")
    ),
  });
  const result = await ingestCandidate(candidate, new Map(), new Map());
  const row = result?.annuals.at(-1);

  assert.equal(row?.fiscalYear, "TTM");
  assert.equal(row.periodEndDate, "2026-06-30");
  assert.equal(row.revenue, 1050);
  assert.equal(row.operatingCashFlow, 210);
  assert.equal(row.capex, 100);
  assert.equal(row.sbc, 45);
  assert.equal(row.operatingIncome, null);
  assert.equal(row.netIncome, 165);
});

test("a reorganized company keeps its history before the new CIK has company facts", async (t) => {
  const sysco = { ...candidate, ticker: "SYY", cik: "0002134688", name: "Sysco Corp" };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    if (url.endsWith("/companyfacts/CIK0000096021.json")) {
      return Response.json({ entityName: sysco.name, facts: { "us-gaap": {
        Revenues: usd(...annual(1000)),
        NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
        PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100)),
        WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: annual(100) } },
      } } });
    }
    return new Response(null, { status: 404 });
  });
  const result = await ingestCandidate(sysco, new Map(), new Map());

  assert.equal(result?.cik, sysco.cik);
  assert.equal(result.annuals.at(-1)?.revenue, 1000);
  assert.equal(result.lastFiling.accessionNumber, annualAccession);
  // A missing record is not retried.
  assert.equal(requests.filter((url) => url.includes("/companyfacts/CIK0002134688")).length, 1);
});

test("the latest periodic filing advances before XBRL can produce TTM", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(1000)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
    PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100)),
  });
  const result = await ingestCandidate(candidate, new Map(), new Map());

  assert.deepEqual(result?.lastFiling, {
    type: "10-Q",
    date: "2026-08-01",
    periodEnd: "2026-06-30",
    accessionNumber: quarterAccession,
  });
  assert.equal(result.annuals.at(-1)?.fiscalYear, "FY25");
  assert.equal(result.filingDiffs[0]?.accessionNumber, annualAccession);
});

test("SEC requests overlap with paced starts including retries, and snapshot order stays stable", { timeout: 5_000 }, async (t) => {
  const next = { ...candidate, ticker: "NEXT", cik: "0000000101" };
  const firstCanFinish = Promise.withResolvers<void>();
  const starts: { url: string; at: number }[] = [];
  let retryNext = true;
  const facts = {
    entityName: candidate.name,
    facts: { "us-gaap": {
      Revenues: usd(...annual(1000)),
      NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
      PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100)),
      WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: annual(100) } },
      CommonStockSharesOutstanding: { units: { shares: annual(100).map((entry) => ({ ...entry, start: undefined })) } },
    } },
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    starts.push({ url, at: performance.now() });
    if (url.includes("/companyfacts/")) {
      if (url.endsWith(`${candidate.cik}.json`)) await firstCanFinish.promise;
      else if (retryNext) {
        retryNext = false;
        return new Response(null, { status: 429 });
      }
      return Response.json(facts);
    }
    if (url.endsWith(`${next.cik}.json`)) firstCanFinish.resolve();
    return Response.json({});
  });
  const tracked = new Map([candidate, next].map((company) => [company.ticker, { ...PILOT_TICKERS[0], ...company }]));

  const { companies, incompleteNewCoverage } = await ingestCoverage([candidate, next], new Map(), tracked);

  assert.equal(starts.length, 5);
  assert.ok(starts[1].url.endsWith(`${next.cik}.json`));
  assert.ok(starts.slice(1).every(({ at }, index) => at - starts[index].at >= 140));
  assert.equal(starts[2].url, starts[1].url);
  assert.ok(starts[2].at - starts[1].at >= 600, "429 retry must back off");
  assert.deepEqual(companies.map(({ ticker }) => ticker), [candidate.ticker, next.ticker]);
  assert.equal(companies.some(({ edgarFallback }) => edgarFallback), false);
  assert.equal(incompleteNewCoverage, 0);
});

test("the coverage selector keeps ordinary symbols ending in W, U and R", () => {
  const selected = selectCoverageCandidates([
    [1, "Snowflake", "SNOW", "NYSE"],
    [2, "Micron", "MU", "Nasdaq"],
    [3, "Palantir", "PLTR", "Nasdaq"],
    [4, "Example Inc.", "ABCD", "Nasdaq"],
    [4, "Example Inc.", "ABCDW", "Nasdaq"],
    [4, "Example Inc.", "ABCDU", "Nasdaq"],
    [4, "Example Inc.", "ABCDR", "Nasdaq"],
    [5, "Example Bank", "BANK", "NYSE"],
    [6, "Example ETF Trust", "ETF", "NYSE"],
    [7, "Other Inc.", "OTHER", "NYSE"],
  ], 4, ["ABCD"]);

  assert.deepEqual(selected.map(({ ticker }) => ticker), ["PLTR", "SNOW", "MU", "ABCD"]);
});

test("expansion requires a recent annual report and avoids guessed valuation inputs", () => {
  const pilot = PILOT_TICKERS[0];
  const financials = { ...pilot.annuals[0], periodEndDate: "2025-12-31" };
  const snapshot = { ...pilot, annuals: [financials], marketCapShares: 123, sic: 7372 };
  const now = Date.parse("2026-08-01");

  assert.equal(hasNewCoverageInputs(snapshot, now), true);
  assert.equal(hasNewCoverageInputs({ ...snapshot, marketCapShares: undefined }, now), false);
  assert.equal(hasNewCoverageInputs({ ...snapshot, edgarFallback: true }, now), false);
  assert.equal(hasNewCoverageInputs({ ...snapshot, sic: 6798, annuals: [{ ...financials, stockholdersEquity: null, netIncome: null }] }, now), false);
  assert.equal(hasNewCoverageInputs({ ...snapshot, sic: 6798, annuals: [{ ...financials, capex: 0, stockholdersEquity: 12000, netIncome: 1500 }] }, now), true);
  assert.equal(hasNewCoverageInputs({ ...snapshot, sic: 1311, annuals: [{ ...financials, operatingCashFlow: 5000, capex: 2000 }] }, now), true);
  assert.equal(hasNewCoverageInputs({ ...snapshot, sic: 1311, annuals: [{ ...financials, operatingCashFlow: 0, capex: 2000 }] }, now), false);
  assert.equal(hasNewCoverageInputs({ ...snapshot, annuals: [{ ...financials, capex: 0 }] }, now), false);
  assert.equal(hasNewCoverageInputs(snapshot, Date.parse("2027-10-01")), false);
});

test("cash and debt use facts from the same period and count commercial paper once", async (t) => {
  const instant = (end: string, val: number) =>
    fact(undefined, end, val, "10-Q", "2026-08-01", quarterAccession);
  const yearEnd = "2025-12-31";
  const quarterEnd = "2026-06-30";
  mockSec(t, {
    Revenues: usd(...annual(1000), ...ytd(500, 550)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200), ...ytd(90, 100)),
    CashAndCashEquivalentsAtCarryingValue: usd(instant(yearEnd, 30), instant(quarterEnd, 20)),
    CashCashEquivalentsAndShortTermInvestments: usd(instant(yearEnd, 130)),
    MarketableSecuritiesCurrent: usd(instant(yearEnd, 100)),
    ShortTermInvestments: usd(instant(quarterEnd, 10)),
    LongTermDebt: usd(instant(quarterEnd, 50)),
    LongTermDebtNoncurrent: usd(instant(quarterEnd, 40)),
    LongTermNotesPayable: usd(instant(yearEnd, 120), instant(quarterEnd, 40)),
    LongTermDebtCurrent: usd(instant(yearEnd, 5), instant(quarterEnd, 10)),
    DebtCurrent: usd(instant(quarterEnd, 15)),
    CommercialPaper: usd(instant(quarterEnd, 5)),
    CommonStockSharesOutstanding: { units: { shares: [instant(quarterEnd, 40.125)] } },
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: annual(50) } },
  });

  const snapshot = await ingestCandidate(candidate, new Map(), new Map());
  assert.equal(snapshot?.cashAndEquiv, 30);
  assert.equal(snapshot.totalDebt, 55);
  assert.equal(snapshot.marketCapShares, 40.125);
  assert.equal(snapshot.annuals.at(-2)?.cashAndEquiv, 130);
  assert.equal(snapshot.annuals.at(-2)?.totalDebt, 125);
  assert.equal(snapshot.annuals.at(-2)?.dilutedShares, 50);
});

test("TTM uses newer YTD revenue when the company changes tags", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(1000), ...ytd(200, 240, "03-31")),
    RevenueFromContractWithCustomerExcludingAssessedTax: usd(...ytd(500, 550)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200), ...ytd(90, 100)),
    PaymentsToAcquireOtherProductiveAssets: usd(...annual(100), ...ytd(40, 55)),
  });
  const snapshot = await ingestCandidate(candidate, new Map(), new Map());
  const row = snapshot?.annuals.at(-1);
  assert.equal(row?.periodEndDate, "2026-06-30");
  assert.equal(row.revenue, 1050);
  assert.equal(row.capex, 115);
});

test("the ledger retains reported operating cash flow for banks", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(180_000)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(-148_000)),
    NetIncomeLoss: usd(...annual(57_000)),
    ShareBasedCompensation: usd(...annual(3600)),
  });
  const snapshot = await ingestCandidate({ ...candidate, ticker: "JPM" }, new Map(), new Map());
  assert.equal(snapshot?.annuals.at(-1)?.operatingCashFlow, -148_000);
});


test("converts the issuer's common shares into current U.S. listing units", async (t) => {
  const listedIssuers: Record<string, string> = { TSM: "0001046179", GSK: "0001131399", HLN: "0001900304" };
  mockSec(t, {
    Revenues: usd(...annual(1000)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
    CommonStockSharesOutstanding: {
      units: { shares: [fact(undefined, "2025-12-31", 1000, "20-F", "2026-02-15", annualAccession)] },
    },
  }, [candidate.cik, ...Object.values(listedIssuers)]);
  for (const [ticker, expectedShares] of [["SNY", 2000], ["AZN", 1000], ["TSM", 200], ["GSK", 500], ["HLN", 500]] as const) {
    const cik = listedIssuers[ticker] ?? candidate.cik;
    const listing = { ...candidate, ticker, cik };
    const previous = { ...PILOT_TICKERS[0], ...listing, price: 50 };
    const result = await ingestCandidate(listing, new Map(), new Map([[ticker, previous]]));
    assert.equal(normalizeShareCountToMillions(1e9, ticker), expectedShares);
    assert.equal(result?.lastFiling.accessionNumber, quarterAccession, ticker);
    assert.equal(result.marketCapShares, expectedShares);
    assert.equal(result?.marketCap, 50 * expectedShares);
  }
});

test("persists freshly ingested Sandisk financial and outstanding shares on the dated quote basis", async (t) => {
  const shares = [...annual(145), ...ytd(150, 154)];
  const singleQuarters = [
    fact("2025-01-01", "2025-03-31", 150, "10-Q", "2025-05-01", "old-q1"),
    fact("2025-04-01", "2025-06-30", 150, "10-Q", "2025-08-01", priorQuarterAccession),
    fact("2026-01-01", "2026-03-31", 153, "10-Q", "2026-05-01", "new-q1"),
    fact("2026-04-01", "2026-06-30", 154, "10-Q", "2026-08-01", quarterAccession),
  ];
  const filing = {
    Revenues: usd(...annual(1000), ...ytd(500, 550), ...singleQuarters),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200), ...ytd(90, 100), ...singleQuarters),
    PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100)),
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: [...shares, ...singleQuarters] } },
    CommonStockSharesOutstanding: { units: { shares: [
      fact(undefined, "2026-06-30", 142.289, "10-Q", "2026-08-01", quarterAccession),
    ] } },
  };
  mockSec(t, filing, ["0002023554"]);
  const listing = { ...candidate, ticker: "SNDK", cik: "0002023554" };
  const prior = { ...PILOT_TICKERS[0], ...listing, price: 90.07, priceAsOf: "2026-12-02" };
  const snapshot = await ingestCandidate(listing, new Map(), new Map([["SNDK", prior]]));
  assert.ok(snapshot);
  assert.equal(snapshot.priceAsOf, "2026-12-02");
  assert.equal(snapshot.annuals.at(-1)?.fiscalYear, "TTM");
  assert.equal(snapshot.annuals.at(-1)?.dilutedShares, 1232);
  assert.ok(snapshot.quarterlyFinancials?.length);
  assert.ok(snapshot.quarterlyFinancials.every(row => row.dilutedShares >= 1200));
  assert.equal(snapshot.marketCapShares, 1138.312);
  assert.equal(snapshot.marketCapSharesAsOf, "2026-06-30");
  assert.equal(snapshot.marketCap, Math.round(90.07 * 1138.312));

  Reflect.deleteProperty(filing, "CommonStockSharesOutstanding");
  const withoutOutstanding = await ingestCandidate(listing, new Map(), new Map([["SNDK", prior]]));
  assert.ok(withoutOutstanding);
  assert.equal(withoutOutstanding.marketCapShares, undefined);
  assert.equal(withoutOutstanding.marketCap, Math.round(90.07 * 1232));

  const output = tempDir(t, "amber-sndk-persist-");
  writeCompanyData(output, [snapshot]);
  const [saved] = JSON.parse(readFileSync(join(output, "companies.json"), "utf8"));
  assert.equal(saved.priceAsOf, "2026-12-02");
  assert.equal(saved.marketCapShares, 1138.312);
  assert.equal(saved.marketCapSharesAsOf, "2026-06-30");
  assert.equal(saved.annuals.at(-1).dilutedShares, 1232);
  assert.ok(saved.quarterlyFinancials.every((row: { dilutedShares: number }) => row.dilutedShares >= 1200));
});

test("does not borrow a curated quote date for an undated saved price", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(1000)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: annual(145) } },
  }, ["0002023554"]);
  const listing = { ...candidate, ticker: "SNDK", cik: "0002023554" };
  const prior = { ...PILOT_TICKERS[0], ...listing, price: 90.07, priceAsOf: undefined };
  const curated = { ...prior, priceAsOf: "2026-12-02" };
  const snapshot = await ingestCandidate(listing, new Map([["SNDK", curated]]), new Map([["SNDK", prior]]));
  assert.ok(snapshot);
  assert.equal(snapshot.priceAsOf, undefined);
  assert.equal(snapshot.annuals.at(-1)?.dilutedShares, 145);
});

function quarterFact(start: string, end: string, val: number, filed: string, form = "10-Q") {
  return { start, end, val, filed, form, accn: filed };
}

test("fills quarters from adjacent YTD facts even with years of standalone facts", () => {
  const historical = [2020, 2021, 2022, 2023, 2024].map((year) =>
    quarterFact(`${year}-01-01`, `${year}-03-31`, 30, `${year}-05-01`)
  );
  const primary = [
    ...historical,
    quarterFact("2025-01-01", "2025-03-31", 40, "2025-05-01"),
    quarterFact("2025-01-01", "2025-06-30", 110, "2025-09-01", "10-Q/A"),
    quarterFact("2025-01-01", "2025-06-30", 90, "2025-08-01"),
    quarterFact("2025-01-01", "2025-09-30", 160, "2025-11-01"),
    quarterFact("2025-01-01", "2025-12-31", 245, "2026-02-01", "10-K"),
    quarterFact("2026-01-01", "2026-03-31", 80, "2026-05-01"),
    quarterFact("2026-01-01", "2026-09-30", 300, "2026-11-01"),
  ];
  const facts = {
    entityName: "Example",
    facts: { "us-gaap": {
      Preferred: { units: { USD: primary } },
      Fallback: { units: { USD: [
        quarterFact("2025-04-01", "2025-06-30", 999, "2025-10-01"),
        quarterFact("2026-04-01", "2026-06-30", 100, "2026-08-01"),
      ] } },
    } },
  };
  const quarters = extractSingleQuarterMap(facts, ["Preferred", "Fallback"], "USD");

  assert.equal(quarters.get("2025-06-30"), 70);
  assert.equal(quarters.get("2025-09-30"), 50);
  assert.equal(quarters.get("2025-12-31"), 85);
  assert.equal(quarters.get("2026-06-30"), 100);
  assert.equal(quarters.has("2026-09-30"), false);
});

test("uses reported quarterly share averages and ignores cumulative averages", () => {
  const facts = {
    entityName: "Example",
    facts: { "us-gaap": {
      Shares: { units: { shares: [
        quarterFact("2025-01-01", "2025-03-31", 100, "2025-05-01"),
        quarterFact("2025-01-01", "2025-06-30", 105, "2025-08-01"),
        quarterFact("2025-01-01", "2025-09-30", 110, "2025-11-01"),
        quarterFact("2025-07-01", "2025-09-30", 115, "2025-11-01"),
      ] } },
    } },
  };
  assert.deepEqual(
    extractSingleQuarterMap(facts, ["Shares"], "shares"),
    new Map([["2025-03-31", 100], ["2025-09-30", 115]])
  );
});

test("Embraer SEC shares are converted to the unit quoted on the requested date", () => {
  const shares = 732_412_025;
  const cik = "0001355444";
  assert.equal(normalizeShareCountToMillions(shares, "EMBJ", 0, cik, "2026-11-15"), 183.1);
  assert.equal(normalizeShareCountToMillions(shares, "EMBJ", 0, cik, "2026-11-16"), 732.4);
});

test("years without a reported share count stay missing instead of copying the latest count", async (t) => {
  mockSec(t, {
    Revenues: usd(...annual(1000)),
    NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
    PaymentsToAcquirePropertyPlantAndEquipment: usd(...annual(100)),
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: annual(810).slice(-1) } },
  });
  const snapshot = await ingestCandidate(candidate, new Map(), new Map());
  assert.deepEqual(snapshot?.annuals.map((row) => row.dilutedShares), [0, 0, 810]);
});

test("a company with no reported share count is not ingested with a guessed one", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => url.includes("/companyfacts/")
    ? Response.json({ entityName: candidate.name, facts: { "us-gaap": {
      Revenues: usd(...annual(1000)),
      NetCashProvidedByUsedInOperatingActivities: usd(...annual(200)),
    } } }) : Response.json({}));
  assert.equal(await ingestCandidate(candidate, new Map(), new Map()), null);
});

test("a 52/53-week year ending in early January keeps its own fiscal year", async (t) => {
  // Johnson & Johnson closed fiscal 2022 on January 1, 2023 and fiscal 2023 on December 31, 2023.
  const years = [
    ["2021-01-04", "2022-01-02"], ["2022-01-03", "2023-01-01"], ["2023-01-02", "2023-12-31"],
    ["2024-01-01", "2024-12-29"], ["2024-12-30", "2026-01-02"],
  ];
  const series = (scale: number) => usd(...years.map(([start, end], i) =>
    fact(start, end, scale * (i + 1), "10-K", `${end.slice(0, 4)}-02-20`, i === 4 ? annualAccession : `annual-${i}`)));
  mockSec(t, {
    Revenues: series(1000),
    NetCashProvidedByUsedInOperatingActivities: series(200),
    PaymentsToAcquirePropertyPlantAndEquipment: series(50),
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: series(100).units.USD } },
  });
  const result = await ingestCandidate(candidate, new Map(), new Map());

  assert.deepEqual(result?.annuals.map(({ fiscalYear, revenue }) => [fiscalYear, revenue]), [
    ["FY21", 1000], ["FY22", 2000], ["FY23", 3000], ["FY24", 4000], ["FY25", 5000],
  ]);
});

import { extractProxyCompHighlights, stripHtmlToText } from "../scripts/ingest-proxy.ts";

test("DEF 14A proxy extraction flags equity plan share-pool dilution without confusing buybacks or charters", () => {
  const html = `
    <html><body>
      <h1>Proposal 3: Amendment to the 2020 Equity Incentive Plan</h1>
      <p>We are asking stockholders to approve an amendment to our 2020 Equity Incentive Plan
      to increase the number of shares reserved for issuance by 25,000,000 additional shares of common stock
      to support ongoing employee stock-based compensation grants over the next three years.
      Our Compensation Committee reviews burn rate and overhang annually.</p>
    </body></html>
  `;
  const result = extractProxyCompHighlights(stripHtmlToText(html.repeat(3)), "ACME");
  assert.ok(result);
  assert.equal(result.materiality, "High");
  assert.match(result.headline, /25,000,000/);

  const plan = "For additional details on the 2020 Equity Incentive Plan, see page 40. ";
  const padding = "The advisory vote to approve executive compensation appears on the ballot. ".repeat(6);
  for (const request of [
    "The board voted to authorize the repurchase of up to 50 million shares.",
    "We ask holders to amend our certificate of incorporation to increase authorized common stock from 500,000,000 shares.",
  ]) {
    assert.equal(extractProxyCompHighlights(plan + request + padding, "ACME")?.materiality, "Medium", request);
  }
});
