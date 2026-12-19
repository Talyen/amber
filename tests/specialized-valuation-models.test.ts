import assert from "node:assert/strict";
import { test } from "node:test";
import { valueReit } from "../src/lib/valuation-models/reit-model.ts";
import { valueInsurer } from "../src/lib/valuation-models/insurer-model.ts";
import { valueGrowthBridge } from "../src/lib/valuation-models/growth-bridge-model.ts";

test("REIT FFO model reconciles dividend PV and terminal value and penalizes excess leverage", () => {
  const conservative = valueReit({
    ffoPerShare: 4.25,
    ffoGrowthRate: 0.05,
    dividendPayoutRatio: 0.75,
    netDebtToFfo: 5.0,
    currentPricePerShare: 58,
  });
  const levered = valueReit({
    ffoPerShare: 4.25,
    ffoGrowthRate: 0.05,
    dividendPayoutRatio: 0.75,
    netDebtToFfo: 9.0,
    currentPricePerShare: 58,
  });
  assert.ok(conservative && levered);
  assert.ok(Math.abs(conservative.fairValue - conservative.presentValueOfDistributions - conservative.presentValueOfTerminalPrice) < 1e-10);
  assert.ok(conservative.presentValueOfDistributions > 0);
  assert.ok(conservative.terminalFfoMultiple > levered.terminalFfoMultiple);
  assert.ok(conservative.fairValue > levered.fairValue);
  assert.ok(conservative.impliedFiveYearIrr !== null && Number.isFinite(conservative.impliedFiveYearIrr));
});

test("Insurer ROE model rewards disciplined combined ratios and franchise ROE persistence", () => {
  const disciplined = valueInsurer({
    bookValuePerShare: 60,
    normalizedReturnOnEquity: 0.15,
    payoutRatio: 0.30,
    averageCombinedRatio: 0.92,
    currentPricePerShare: 85,
  });
  const weakUnderwriting = valueInsurer({
    bookValuePerShare: 60,
    normalizedReturnOnEquity: 0.15,
    payoutRatio: 0.30,
    averageCombinedRatio: 1.03,
    currentPricePerShare: 85,
  });
  assert.ok(disciplined && weakUnderwriting);
  assert.ok(disciplined.fairValue > weakUnderwriting.fairValue);
  assert.ok(disciplined.terminalReturnOnEquity > weakUnderwriting.terminalReturnOnEquity);
  assert.ok(Math.abs(disciplined.fairValue - disciplined.presentValueOfDistributions - disciplined.presentValueOfTerminalPrice) < 1e-10);
});

test("Growth-bridge model values unprofitable high-gross-margin growers with explicit uncertainty bands", () => {
  const highMarginSaas = valueGrowthBridge({
    revenueUsd: 4_000_000_000,
    revenueGrowthRate: 0.30,
    grossMargin: 0.76,
    currentOperatingMargin: -0.05,
    dilutedShares: 250_000_000,
    netDebtUsd: -3_000_000_000,
    annualDilutionRate: 0.03,
    currentPricePerShare: 200,
  });
  assert.ok(highMarginSaas);
  assert.ok(highMarginSaas.targetYearFiveOperatingMargin > 0.10);
  assert.ok(highMarginSaas.uncertaintyRange.bear < highMarginSaas.uncertaintyRange.base);
  assert.ok(highMarginSaas.uncertaintyRange.base < highMarginSaas.uncertaintyRange.bull);
  assert.ok(highMarginSaas.entryCeiling === highMarginSaas.fairValue * 0.75);
  assert.ok(highMarginSaas.impliedFiveYearIrr !== null && Number.isFinite(highMarginSaas.impliedFiveYearIrr));

  // Rejects low-gross-margin unprofitable companies without a credible operating-leverage bridge.
  const lowGrossMargin = valueGrowthBridge({
    revenueUsd: 1_000_000_000,
    revenueGrowthRate: 0.25,
    grossMargin: 0.18,
    currentOperatingMargin: -0.10,
    dilutedShares: 100_000_000,
  });
  assert.equal(lowGrossMargin, null);
});
