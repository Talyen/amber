import assert from "node:assert/strict";
import { test } from "node:test";
import { fundamentalRange, impliedFiveYearIrr, valuationRange } from "../src/lib/valuation-explanation.ts";
import { valueBank } from "../src/lib/bank-valuation/model.ts";
import type { OfficialValuation } from "../src/lib/official-valuation.ts";

type Valued = Extract<OfficialValuation, { status: "valued" }>;

const operatingSample: Valued = {
  ticker: "ACME",
  issuerId: "0000000001",
  securityId: "NYSE:ACME",
  status: "valued",
  method: "cappedBlend",
  modelVersion: "operating-peer-universe-v1",
  currency: "USD",
  valuationDate: "2026-12-02",
  fiveYearTarget: 100 * 1.15 ** 5,
  fairValue: (100 * 1.15 ** 5) / 1.10 ** 5,
  entryCeiling: ((100 * 1.15 ** 5) / 1.10 ** 5) * 0.8,
  hurdleRate: 0.10,
  comparison: { price: 100, date: "2026-12-02", discount: 0.2, upside: 0.25 },
  filingPeriodEnd: "2026-09-30",
  filingAcceptedAt: "2026-11-01T20:00:00Z",
  provisional: false,
};

test("impliedFiveYearIrr computes exact operating IRR and distribution-inclusive bank IRR", () => {
  const opIrr = impliedFiveYearIrr(operatingSample);
  assert.ok(opIrr !== null && Math.abs(opIrr - 0.15) < 1e-6);

  const bankCalc = valueBank({
    tangibleBookPerShare: 40,
    normalizedReturnOnTangibleEquity: 0.15,
    payoutRatio: 0.45,
  })!;
  const bankSample: Valued = {
    ...operatingSample,
    method: "bank-tangible-equity",
    fiveYearTarget: bankCalc.fiveYearTarget,
    fairValue: bankCalc.fairValue,
    comparison: { price: bankCalc.fairValue, date: "2026-12-02", discount: 0, upside: 0 },
    bank: { ...bankCalc, tangibleBookPerShare: 40 },
  };
  // At fair value, a bank's implied 5-year IRR (including distributions) equals the 10% hurdle rate.
  const bankIrr = impliedFiveYearIrr(bankSample);
  assert.ok(bankIrr !== null && Math.abs(bankIrr - 0.10) < 1e-5);
});

test("fundamentalRange uses business shocks and excludes market-price circularity", () => {
  const range = fundamentalRange(operatingSample, [
    { assumption: "10% lower closing price", changeUsdPerShare: -14.0 },
    { assumption: "Flat sales per day", changeUsdPerShare: -12.0 },
    { assumption: "Flat operating margin", changeUsdPerShare: 9.0 },
  ]);
  assert.ok(range);
  assert.equal(range.driverCount, 2);
  // RSS of 12 and 9 is 15.
  assert.ok(Math.abs(range.high - range.base - 15) < 1e-9);
  assert.ok(Math.abs(range.base - range.low - 15) < 1e-9);

  // Price-only shock produces no fundamental range.
  assert.equal(
    fundamentalRange(operatingSample, [{ assumption: "10% lower closing price", changeUsdPerShare: -10 }]),
    null,
  );
  assert.ok(valuationRange(operatingSample));
});
