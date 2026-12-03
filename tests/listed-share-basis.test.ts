import test from "node:test";
import assert from "node:assert/strict";

import { normalizeStoredListedShares, ordinaryPerListedShare, verifiedOutstandingListedMillions } from "../src/data/listed-share-basis.ts";
import { reconcileFilingInputs } from "../src/data/filing-supplements.ts";

const period = (fiscalYear: string, dilutedShares: number, periodEndDate?: string) => ({
  fiscalYear, periodEndDate, dilutedShares, revenue: 10_000, operatingCashFlow: 2_000,
  capex: 200, sbc: 100, buybacks: 200,
});

test("reported ADR financials, cached valuation shares and company cap use one share basis", () => {
  const old = {
    ticker: "GSK", cik: "0001131399", price: 50.60, priceAsOf: "2026-12-02",
    marketCap: 218362, marketCapShares: undefined as number | undefined,
    marketCapSharesAsOf: undefined as string | undefined, cashAndEquiv: 0, totalDebt: 0,
    annuals: [period("FY24", 4142, "2024-12-31"), period("FY25", 4117, "2025-12-31")],
    quarterlyFinancials: [period("25Q4", 4117, "2025-12-31")],
    valuationInputs: { valuationShares: 4117, earningsShares: 4117 },
  };
  const corrected = normalizeStoredListedShares(old);
  assert.deepEqual(corrected.annuals.map(row => row.dilutedShares), [2071, 2058.5]);
  assert.equal(corrected.quarterlyFinancials[0].dilutedShares, 2058.5);
  assert.equal(corrected.valuationInputs.valuationShares, 2058.5);
  assert.equal(corrected.valuationInputs.earningsShares, 2058.5);
  assert.equal(corrected.marketCapShares, 2033.725533);
  assert.equal(corrected.marketCapSharesAsOf, "2026-11-30");
  assert.equal(corrected.marketCap, 102907);
  assert.notEqual(corrected.marketCapShares, corrected.annuals.at(-1)?.dilutedShares);
  assert.deepEqual(normalizeStoredListedShares(corrected), corrected);
  assert.deepEqual(old.annuals.map(row => row.dilutedShares), [4142, 4117]);
});

test("dated outstanding evidence honors quote date, issuer identity and newer share counts", () => {
  assert.equal(verifiedOutstandingListedMillions("GSK", "1131399", "2026-11-30"), undefined);
  assert.equal(verifiedOutstandingListedMillions("GSK", "1131399", "2026-12-01"), 2033.725533);
  assert.equal(verifiedOutstandingListedMillions("GSK", "1131399", "2026-12-02", "2026-12-01"), undefined);
  assert.equal(verifiedOutstandingListedMillions("GSK", "0000000001", "2026-12-02"), undefined);
  assert.equal(ordinaryPerListedShare("GSK", "0000000001"), undefined);
  const wrong = { ticker: "GSK", cik: "0000000001", price: 50.6, priceAsOf: "2026-12-02",
    marketCap: 218362, annuals: [period("FY25", 4117, "2025-12-31")] };
  assert.deepEqual(normalizeStoredListedShares(wrong), wrong);
  const before = { ...wrong, cik: "0001131399", priceAsOf: "2026-11-30" };
  const historical = normalizeStoredListedShares(before);
  assert.equal(historical.marketCap, 109181);
  assert.equal(historical.annuals[0].dilutedShares, 2058.5);
  assert.equal(ordinaryPerListedShare("MFG"), 0.2);
  assert.equal(ordinaryPerListedShare("ONC"), 13);
});

test("existing correctly converted ADR financials stay unchanged", () => {
  const correct = { ticker: "JD", cik: "0001549802", price: 25.57, priceAsOf: "2026-12-02",
    marketCap: 34404, marketCapShares: 1345.5, annuals: [period("FY25", 1489, "2025-12-31")] };
  assert.deepEqual(normalizeStoredListedShares(correct), correct);
  const ordinary = { ...correct, marketCap: 76147, marketCapShares: 2978,
    annuals: [period("FY25", 2978, "2025-12-31")] };
  const result = normalizeStoredListedShares(ordinary);
  assert.equal(result.annuals[0].dilutedShares, 1489);
  assert.equal(result.marketCapShares, 1345.5);
  assert.equal(result.marketCap, 34404);
});

test("legacy company rows use verified listed shares and correct independently reported outstanding counts", () => {
  const cases = [
    { ticker: "BEKE", cik: "0001809587", price: 18.82, marketCap: 65343,
      ordinary: 3472, expectedDiluted: 3472 / 3, expectedListed: 1100.000873, expectedCap: 20702 },
    { ticker: "TIMB", cik: "0001826168", price: 19.71, marketCap: 47149,
      ordinary: 2414, expectedDiluted: 482.8, expectedListed: 478.4251778, expectedCap: 9430 },
    { ticker: "LI", cik: "0001791706", price: 11.77, marketCap: 23866,
      ordinary: 2143, expectedDiluted: 1071.5, expectedListed: 1068.255503, expectedCap: 12573 },
    { ticker: "TS", cik: "0001190723", price: 58.37, marketCap: 62572,
      ordinary: 1056, expectedDiluted: 528, expectedListed: 504.819878, expectedCap: 29466 },
    { ticker: "HLN", cik: "0001900304", price: 9.54, marketCap: 85405,
      ordinary: 9026, expectedDiluted: 4513, expectedListed: 4374.2164925, expectedCap: 41730 },
  ];
  for (const entry of cases) {
    const input = { ticker: entry.ticker, cik: entry.cik, price: entry.price, marketCap: entry.marketCap,
      priceAsOf: "2026-12-02", marketCapShares: undefined as number | undefined,
      annuals: [period("FY25", entry.ordinary, "2025-12-31")] };
    const normalized = normalizeStoredListedShares(input);
    assert.equal(normalized.annuals[0].dilutedShares, entry.expectedDiluted, entry.ticker);
    assert.notEqual(normalized.marketCapShares, undefined, entry.ticker);
    assert.ok(Math.abs(normalized.marketCapShares! - entry.expectedListed) < 1e-9, entry.ticker);
    assert.equal(normalized.marketCap, entry.expectedCap, entry.ticker);
    assert.deepEqual(normalizeStoredListedShares(normalized), normalized, entry.ticker);
  }
});

test("Rio Tinto capitalization counts both equal economic share classes", () => {
  const rio = { ticker: "RIO", cik: "0000863064", price: 78.62, priceAsOf: "2026-12-02",
    marketCap: 98748, marketCapShares: undefined as number | undefined,
    annuals: [period("FY25", 1638, "2025-12-31")] };
  const result = normalizeStoredListedShares(rio);
  assert.equal(result.marketCapShares, 1627.226528);
  assert.equal(result.marketCap, 127933);
  assert.equal(result.annuals[0].dilutedShares, 1638);
  assert.deepEqual(normalizeStoredListedShares(result), result);
});

test("Sandisk pre-split TTM and quarter shares use the current split basis", () => {
  const old = {
    ticker: "SNDK", cik: "0002023554", price: 90.07, priceAsOf: "2026-12-02",
    marketCap: 102528, cashAndEquiv: 0, totalDebt: 0,
    lastFiling: { periodEnd: "2026-10-02" },
    annuals: [period("FY26", 155, "2026-07-03"), period("TTM", 154)],
    quarterlyFinancials: [period("26Q1", 156), period("26Q2", 157), period("26Q4", 154)],
    valuationInputs: { valuationShares: 154, earningsShares: 154 },
  };
  const result = reconcileFilingInputs(old);
  assert.deepEqual(result.annuals.map(row => row.dilutedShares), [1240, 1232]);
  assert.deepEqual(result.quarterlyFinancials.map(row => row.dilutedShares), [1248, 1256, 1232]);
  assert.equal(result.valuationInputs.valuationShares, 1232);
  assert.equal(result.valuationInputs.earningsShares, 1232);
  assert.equal(result.marketCap, 102528);
  assert.deepEqual(reconcileFilingInputs(result), result);
  const beforeSplit = reconcileFilingInputs({ ...old, priceAsOf: "2026-11-19" });
  assert.equal(beforeSplit.annuals.at(-1)?.dilutedShares, 154);
  assert.equal(beforeSplit.quarterlyFinancials[0].dilutedShares, 156);
});

test("Embraer uses the 2026 depositary split only on or after its effective date", () => {
  assert.equal(ordinaryPerListedShare("EMBJ", "0001355444", "2026-11-15"), 4);
  assert.equal(ordinaryPerListedShare("EMBJ", "0001355444", "2026-11-16"), 1);
  assert.equal(verifiedOutstandingListedMillions("EMBJ", "0001355444", "2026-11-15"), 180.69153475);
  assert.equal(verifiedOutstandingListedMillions("EMBJ", "0001355444", "2026-11-16"), 722.766139);
  const prior = { ticker: "EMBJ", cik: "0001355444", price: 79.16, priceAsOf: "2026-11-15",
    marketCap: 14486, marketCapShares: 183, annuals: [period("FY25", 183, "2025-12-31")] };
  assert.deepEqual(normalizeStoredListedShares(prior), prior);
  const old = { ...prior, price: 19.79, priceAsOf: "2026-12-02", marketCap: 3622,
    valuationInputs: { valuationShares: 183, earningsShares: 183 } };
  const result = normalizeStoredListedShares(old);
  assert.equal(result.annuals[0].dilutedShares, 732);
  assert.equal(result.valuationInputs.valuationShares, 732);
  assert.equal(result.valuationInputs.earningsShares, 732);
  assert.equal(result.marketCapShares, 722.766139);
  assert.equal(result.marketCap, 14304);
  assert.deepEqual(normalizeStoredListedShares(result), result);
});
