import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { closeAtPeriodEnd, completedDailyCloses, quoteShareBasis, selectQuoteSession, usePriorMarketCapForQuote } from "../scripts/sync-prices.ts";

const seconds = (iso: string) => Date.parse(iso) / 1000;

test("only uses completed trading sessions and matches fiscal dates without looking ahead", () => {
  const chart = {
    meta: {
      currency: "USD",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "America/New_York",
      currentTradingPeriod: { regular: {
        start: seconds("2026-11-27T14:30:00Z"),
        end: seconds("2026-11-27T18:00:00Z"), // Day after Thanksgiving closes early.
      } },
    },
    timestamp: ["2026-11-24", "2026-11-25", "2026-11-27"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [102, 103, 108.126], volume: [1200, 0, 2000] }] },
  };

  const intraday = completedDailyCloses(chart, seconds("2026-11-27T17:00:00Z"));
  assert.deepEqual(intraday.at(-1), { date: "2026-11-25", price: 103, volume: 0 });
  const afterClose = completedDailyCloses(chart, seconds("2026-11-27T18:05:00Z"));
  assert.deepEqual(afterClose.at(-1), { date: "2026-11-27", price: 108.13, volume: 2000 });
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-26"), 103);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-28"), 108.13);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-23"), undefined);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-12-05"), undefined);
});

test("retains historical closes when today's regular session cannot be verified", () => {
  const chart = {
    meta: { currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York" },
    timestamp: ["2026-11-23", "2026-11-24", "2026-11-25"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [0.004, 12.123, 15] }] },
  };
  const now = seconds("2026-11-25T22:00:00Z");
  const validHistory = [{ date: "2026-11-24", price: 12.12 }];
  assert.deepEqual(completedDailyCloses(chart, now), validHistory);
  assert.deepEqual(completedDailyCloses({ ...chart, meta: {
    ...chart.meta,
    currentTradingPeriod: { regular: { start: seconds("2026-11-25T14:30:00Z"), end: NaN } },
  } }, now), validHistory);
  assert.deepEqual(completedDailyCloses({ ...chart, meta: {
    ...chart.meta,
    currentTradingPeriod: { regular: {
      start: seconds("2026-11-24T14:30:00Z"),
      end: seconds("2026-11-24T21:00:00Z"),
    } },
  } }, seconds("2026-11-25T20:00:00Z")), validHistory);
});

test("keeps today's close after Yahoo rolls currentTradingPeriod to the next session", () => {
  const chart = {
    meta: {
      currency: "USD",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "America/New_York",
      currentTradingPeriod: { regular: {
        start: seconds("2026-12-02T14:30:00Z"),
        end: seconds("2026-12-02T21:00:00Z"),
      } },
    },
    timestamp: ["2026-11-30", "2026-12-01"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [349.08, 351.19], volume: [41000000, 38431177] }] },
  };

  // 20:13 EST on 2026-12-01 (01:13 UTC on 2026-12-02): post-market ended and Yahoo rolled to Dec 2.
  const eveningAfterRollover = completedDailyCloses(chart, seconds("2026-12-02T01:13:00Z"));
  assert.deepEqual(eveningAfterRollover.at(-1), { date: "2026-12-01", price: 351.19, volume: 38431177 });

  // Intraday on 2026-12-02 still excludes the in-progress Dec 2 bar.
  const nextDayIntraday = completedDailyCloses({
    ...chart,
    timestamp: ["2026-11-30", "2026-12-01", "2026-12-02"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [349.08, 351.19, 355.0], volume: [41000000, 38431177, 1000000] }] },
  }, seconds("2026-12-02T15:00:00Z"));
  assert.deepEqual(nextDayIntraday.at(-1), { date: "2026-12-01", price: 351.19, volume: 38431177 });
});

test("uses verified listed outstanding shares for a quote without overriding newer reported shares", () => {
  const company = {
    ...PILOT_TICKERS[0],
    ticker: "GSK",
    cik: "0001131399",
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], periodEndDate: "2025-12-31", dilutedShares: 4117 }],
  };
  const verified = quoteShareBasis(company, "2026-12-02");
  assert.equal(verified.verified, true);
  assert.ok(Math.abs(verified.shares - 2033.725533) < 0.001);
  const fallback = { ...company, edgarFallback: true as const };
  assert.equal(usePriorMarketCapForQuote(fallback, "2026-12-02"), false);
  assert.equal(usePriorMarketCapForQuote({ ...fallback, cik: "0000000001" }, "2026-12-02"), true);

  const newer = { ...company, marketCapShares: 2050, marketCapSharesAsOf: "2026-12-03" };
  assert.deepEqual(quoteShareBasis(newer, "2026-12-04"), { shares: 2050, verified: false });
  assert.deepEqual(quoteShareBasis({ ...company, cik: "0000000001" }, "2026-12-02"), {
    shares: 4117, verified: false,
  });
  assert.equal(quoteShareBasis(company, "2026-11-29").verified, false);
});

test("uses the actual filing date of outstanding shares when adjusting splits", () => {
  const company = {
    ...PILOT_TICKERS[0],
    ticker: "SNDK",
    cik: "0002023554",
    marketCapShares: 1200,
    marketCapSharesAsOf: "2026-11-23",
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], periodEndDate: "2026-10-02", dilutedShares: 154 }],
  };
  assert.equal(quoteShareBasis(company, "2026-12-02").shares, 1200);
  assert.equal(quoteShareBasis({ ...company, marketCapShares: 150, marketCapSharesAsOf: "2026-10-02" },
    "2026-12-02").shares, 1200);
});

test("a retained Sandisk cap uses outstanding shares across its split", () => {
  const company = {
    ...PILOT_TICKERS[0], ticker: "SNDK", cik: "0002023554", edgarFallback: true as const,
    price: 90.07, priceAsOf: "2026-12-02", marketCap: 102528, marketCapShares: undefined,
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], fiscalYear: "TTM", dilutedShares: 1232 }],
  };
  assert.equal(quoteShareBasis(company, "2026-12-03").shares, 102528 / 90.07);
  const beforeSplit = { ...company, price: 800, marketCap: 112000, priceAsOf: "2026-11-10" };
  assert.equal(quoteShareBasis(beforeSplit, "2026-12-03").shares, 1120);
});

test("quote sync persists split-day shares once and rejects an older close", () => {
  const directory = mkdtempSync(join(tmpdir(), "amber-split-quote-"));
  const output = join(directory, "src/data/generated");
  mkdirSync(output, { recursive: true });
  const path = join(output, "companies.json");
  const annual = { ...PILOT_TICKERS[0].annuals[0], fiscalYear: "TTM", dilutedShares: 154, periodEndDate: null };
  const sndk = {
    ...PILOT_TICKERS[0], ticker: "SNDK", cik: "0002023554", price: 720, priceAsOf: "2026-11-19",
    marketCap: 102240, marketCapShares: 142, marketCapSharesAsOf: "2026-10-02",
    lastFiling: { ...PILOT_TICKERS[0].lastFiling, periodEnd: "2026-10-02" },
    annuals: [annual], quarterlyFinancials: [{ ...annual, fiscalYear: "26Q3", periodEndDate: "2026-10-02" }],
    valuationInputs: { valuationShares: 154, earningsShares: 154 },
  };
  writeFileSync(path, JSON.stringify([sndk]));
  const cli = fileURLToPath(new URL("../scripts/sync-prices.ts", import.meta.url));

  function run(day: string) {
    const stub = `data:text/javascript,${encodeURIComponent(`
      Date.now = () => Date.parse("${day}T22:00:00Z");
      globalThis.fetch = async () => Response.json({chart:{result:[{
        meta:{currency:"USD",instrumentType:"EQUITY",exchangeTimezoneName:"America/New_York",
          currentTradingPeriod:{regular:{start:Date.parse("${day}T14:30:00Z")/1000,
            end:Date.parse("${day}T21:00:00Z")/1000}}},
        timestamp:[Date.parse("${day}T14:30:00Z")/1000],
        indicators:{quote:[{close:[90.07],volume:[1000]}]}
      }]}});
    `)}`;
    const result = spawnSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "--import", stub, cli,
    ], { cwd: directory, encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
    return result;
  }

  try {
    const first = run("2026-11-20");
    assert.equal(first.status, 0, first.stderr);
    const [saved] = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.priceAsOf, "2026-11-20");
    assert.equal(saved.marketCapShares, 1136);
    assert.equal(saved.marketCapSharesAsOf, "2026-10-02");
    assert.equal(saved.marketCap, Math.round(90.07 * 1136));
    assert.equal(saved.annuals[0].dilutedShares, 1232);
    assert.equal(saved.quarterlyFinancials[0].dilutedShares, 1232);
    assert.equal(saved.valuationInputs.valuationShares, 1232);
    assert.equal(saved.valuationInputs.earningsShares, 1232);

    const repeat = run("2026-11-20");
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))[0], saved);
    const older = run("2026-11-19");
    assert.notEqual(older.status, 0);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))[0], saved);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("quote sync normalizes an Embraer snapshot when the quote crosses its ADS change", () => {
  const directory = mkdtempSync(join(tmpdir(), "amber-ads-quote-"));
  const output = join(directory, "src/data/generated");
  mkdirSync(output, { recursive: true });
  const path = join(output, "companies.json");
  const company = {
    ...PILOT_TICKERS[0], ticker: "EMBJ", cik: "0001355444",
    price: 80, priceAsOf: "2026-11-13", marketCap: 14640,
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], fiscalYear: "FY25",
      periodEndDate: "2025-12-31", dilutedShares: 183 }],
  };
  writeFileSync(path, JSON.stringify([company]));
  const day = "2026-11-16";
  const stub = `data:text/javascript,${encodeURIComponent(`
    Date.now = () => Date.parse("${day}T22:00:00Z");
    globalThis.fetch = async () => Response.json({chart:{result:[{
      meta:{currency:"USD",instrumentType:"EQUITY",exchangeTimezoneName:"America/New_York",
        currentTradingPeriod:{regular:{start:Date.parse("${day}T14:30:00Z")/1000,
          end:Date.parse("${day}T21:00:00Z")/1000}}},
      timestamp:[Date.parse("${day}T14:30:00Z")/1000], indicators:{quote:[{close:[20],volume:[1000]}]}
    }]}});
  `)}`;
  try {
    const result = spawnSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "--import", stub, fileURLToPath(new URL("../scripts/sync-prices.ts", import.meta.url)),
    ], { cwd: directory, encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
    assert.equal(result.status, 0, result.stderr);
    const [saved] = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.priceAsOf, day);
    assert.equal(saved.annuals[0].dilutedShares, 732);
    assert.equal(saved.marketCapShares, 722.766139);
    assert.equal(saved.marketCapSharesAsOf, "2025-12-31");
    assert.equal(saved.marketCap, Math.round(20 * 722.766139));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("selectQuoteSession falls back to the latest complete session when an upstream feed has sparse quotes on the newest date", () => {
  const now = Date.parse("2026-12-23T07:22:00Z");
  const makeCompany = (ticker: string, priceAsOf = "2026-12-21") => ({
    ...PILOT_TICKERS[0],
    ticker,
    priceAsOf,
  });

  // 10 companies: all 10 have 2026-12-21, only 1 has 2026-12-22 (upstream gap on Dec 22).
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    company: makeCompany(`T${index}`),
    closes: index === 0
      ? [{ date: "2026-12-21", price: 100 }, { date: "2026-12-22", price: 102 }]
      : [{ date: "2026-12-21", price: 100 + index }],
  }));

  const selected = selectQuoteSession(candidates, 10, now);
  assert.ok(selected);
  assert.equal(selected.date, "2026-12-21");
  assert.equal(selected.refreshed.length, 10);
  assert.equal(selected.refreshed[0].last.date, "2026-12-21");
  assert.equal(selected.refreshed[0].last.price, 100);
  assert.deepEqual(selected.skippedNewerDate, { date: "2026-12-22", count: 1 });

  // Regression protection: if companies already recorded 2026-12-22, never fall back to 2026-12-21.
  const alreadyUpdated = candidates.map((entry) => ({
    ...entry,
    company: makeCompany(entry.company.ticker, "2026-12-22"),
  }));
  assert.equal(selectQuoteSession(alreadyUpdated, 10, now), null);
});
