import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveLiveValuationInput } from "../src/data/live-valuation-inputs.ts";
import {
  computeFinancialSectorMetrics,
  isFinancialInstitution,
  isReit,
  matchesReitPriceToFfo,
} from "../src/lib/finance.ts";

describe("Sector-specific financial metrics", () => {
  it("computes P/TBV and ROTCE for banks when goodwill and intangibles are present", () => {
    const bank = {
      ticker: "JPM",
      sector: "Financials",
      marketCap: 600_000,
      annuals: [
        {
          fiscalYear: "FY25",
          revenue: 170_000,
          operatingCashFlow: 50_000,
          capex: 2_000,
          sbc: 3_000,
          buybacks: 15_000,
          dilutedShares: 2_800,
          netIncome: 55_000,
          stockholdersEquity: 350_000,
          goodwillIntangibles: 50_000,
          preferredEquity: 20_000,
          preferredDividends: 1_000,
        },
      ],
    };

    assert.equal(isFinancialInstitution(bank), true);
    assert.equal(isReit(bank), false);

    const m = computeFinancialSectorMetrics(bank);
    assert.equal(m.tangibleBookValue, 280_000);
    assert.equal(Number(m.priceToTbv?.toFixed(2)), 2.14);
    assert.equal(Number(m.rotcePct?.toFixed(1)), 19.3);
    assert.equal(Number(m.priceToBook?.toFixed(2)), 1.82);
    assert.equal(Number(m.roePct?.toFixed(1)), 16.4);
    // A per-share value uses the shares behind the market value.
    const priced = computeFinancialSectorMetrics({ ...bank, price: 240 });
    assert.equal(priced.tangibleBookPerShare, 112);
    assert.equal((priced.priceToTbv! * priced.tangibleBookPerShare!).toFixed(6), "240.000000");
    // Without an established preferred balance, only the ordinary book multiple is shown.
    const unknown = computeFinancialSectorMetrics({ ...bank, annuals: [{ ...bank.annuals[0], preferredEquity: null }] });
    assert.equal(unknown.priceToTbv, null);
    assert.equal(unknown.rotcePct, null);
    assert.equal(Number(unknown.priceToBook?.toFixed(2)), 1.71);
  });

  it("uses issuer-reported FFO from the matching annual period and excludes non-REITs", () => {
    const reit = {
      ticker: "O",
      cik: "0000726728",
      sector: "Real Estate & REITs",
      price: 63.75,
      marketCap: 58_000,
      cashAndEquiv: 0,
      totalDebt: 0,
      annuals: [
        {
          fiscalYear: "FY25",
          periodEndDate: "2025-12-31",
          revenue: 8_500,
          operatingCashFlow: 5_000,
          capex: 1_200,
          sbc: 120,
          buybacks: 0,
          dilutedShares: 925,
          netIncome: 3_200,
          depreciationAmortization: 2_300,
          stockholdersEquity: 54_000,
        },
      ],
    };

    assert.equal(isFinancialInstitution(reit), true);
    assert.equal(isReit(reit), true);

    const m = computeFinancialSectorMetrics(resolveLiveValuationInput(reit));
    assert.equal(m.ffo, 3860.323);
    assert.equal(m.ffoPerShare, 4.25);
    assert.equal(m.priceToFfo, 15);
    assert.equal(m.ffoFiscalYear, "FY25");
    assert.equal(m.tangibleBookValue, null);
    assert.equal(matchesReitPriceToFfo({ ...reit, priceToFfo: m.priceToFfo }, 15), true);
    assert.equal(matchesReitPriceToFfo({ sector: "Semiconductors", priceToFfo: 9 }, 15), false);
    assert.equal(matchesReitPriceToFfo({ ...reit, priceToFfo: null }, 15), false);
    assert.equal(computeFinancialSectorMetrics(resolveLiveValuationInput({ ...reit, cik: "12345" })).priceToFfo, null);
    assert.equal(computeFinancialSectorMetrics({ ...reit, sector: "Semiconductors" }).priceToFfo, null);
    assert.equal(computeFinancialSectorMetrics(resolveLiveValuationInput({
      ...reit,
      annuals: [...reit.annuals, { ...reit.annuals[0], fiscalYear: "FY26", periodEndDate: "2026-12-31" }],
    })).priceToFfo, null);
  });
});

it("uses the latest reported equity even after equity turns negative", () => {
  const financials = { revenue: 200, operatingCashFlow: 20, capex: 2, sbc: 1, buybacks: 3, dilutedShares: 10, netIncome: 12 };
  const metrics = computeFinancialSectorMetrics({
    sector: "Financials", marketCap: 500, annuals: [
      { ...financials, fiscalYear: "FY22", stockholdersEquity: 80 },
      { ...financials, fiscalYear: "FY23", stockholdersEquity: 100 },
      { ...financials, fiscalYear: "FY24", stockholdersEquity: -20 },
      { ...financials, fiscalYear: "TTM" },
    ],
  });
  assert.equal(metrics.stockholdersEquity, -20);
  assert.equal(metrics.priceToBook, null);
  assert.equal(metrics.roePct, null);
  assert.equal(metrics.equityCagrPct, null);
});
