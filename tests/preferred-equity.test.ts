import assert from "node:assert/strict";
import { test } from "node:test";
import { preferredEquityAt, verifiedOtherIntangibles } from "../scripts/preferred-equity.ts";

const end = "2026-09-30";
const instant = (val: number, date = end) => ({ end: date, val, accn: "a", form: "10-Q", filed: "2026-11-01" });
const paid = (val: number) => ({ ...instant(val), start: "2026-07-01" });
const tags = (values: Record<string, ReturnType<typeof instant>[]>) =>
  Object.fromEntries(Object.entries(values).map(([tag, rows]) => [tag, { units: { USD: rows } }]));
const at = (values: Record<string, ReturnType<typeof instant>[]>) =>
  preferredEquityAt(tags({ StockholdersEquity: [instant(1_000)], ...values }), "USD", end);

test("reads a tagged preferred balance and treats issuers without preferred stock as zero", () => {
  assert.equal(at({ PreferredStockValue: [instant(100)], DividendsPreferredStock: [paid(2)] }), 100);
  assert.equal(at({}), 0);
  assert.equal(preferredEquityAt(undefined, "USD", end), null);
});

test("a par value beside preferred dividends does not count as the balance", () => {
  const par = { PreferredStockValue: [instant(0)], DividendsPreferredStock: [paid(2)] };
  assert.equal(at(par), null);
  assert.equal(at({ ...par, PreferredStockLiquidationPreferenceValue: [instant(62)] }), 62);
  // The same tag held the full balance before the issue was redeemed.
  assert.equal(at({ ...par, PreferredStockValue: [instant(79, "2025-12-31"), instant(0)] }), 0);
});

test("an untagged balance comes from the common equity lines only when they are complete", () => {
  const lines = {
    DividendsPreferredStock: [paid(2)], CommonStockValue: [instant(10)], AdditionalPaidInCapital: [instant(500)],
    RetainedEarningsAccumulatedDeficit: [instant(600)], AccumulatedOtherComprehensiveIncomeLossNetOfTax: [instant(-60)],
    TreasuryStockCommonValue: [instant(147)],
  };
  assert.equal(at(lines), 97);
  assert.equal(at({ ...lines, UnearnedESOPShares: [instant(5)] }), null);
  assert.equal(at({ ...lines, RetainedEarningsAccumulatedDeficit: [] }), null);
});

test("adjustments unrelated to preferred stock do not imply an issue exists", () => {
  assert.equal(at({ PreferredStockDividendsAndOtherAdjustments: [paid(131)] }), 0);
});

test("reviewed intangibles need a matching period and goodwill", () => {
  assert.equal(verifiedOtherIntangibles("19617", end, 52_717_000_000), 2_378_000_000);
  assert.equal(verifiedOtherIntangibles("0000019617", "2026-12-31", 52_717_000_000), null);
  assert.equal(verifiedOtherIntangibles("0000019617", end, 1), null);
  assert.equal(verifiedOtherIntangibles("0000109380", end, 1), undefined);
});
