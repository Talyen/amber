import assert from "node:assert/strict";
import { test } from "node:test";
import {
  solveFiveYearIrr,
  valueNuancedOperatingUniverse,
  type NuancedOperatingInput,
} from "../src/lib/operating-valuation/nuanced-operating-model.ts";

function makePeer(id: string, overrides: Partial<NuancedOperatingInput> = {}): NuancedOperatingInput {
  return {
    securityId: `NYSE:${id}`,
    sector: "Technology",
    priceUsdPerShare: 100,
    capitalizationUsd: 100_000_000_000,
    netDebtUsd: 0,
    operatingIncomeUsd: 5_000_000_000,
    revenueUsd: 20_000_000_000,
    dilutedShares: 1_000_000_000,
    revenueLogGrowth: 0.10,
    marginLogGrowth: 0.0,
    dilutedShareLogGrowth: 0.0,
    ...overrides,
  };
}

test("nuanced operating model rewards net cash over heavy net debt at identical Market Cap / EBIT", () => {
  const peers = [
    makePeer("NETCASH", { netDebtUsd: -30_000_000_000 }),
    makePeer("LEVERED", { netDebtUsd: 40_000_000_000 }),
    makePeer("BASE1"),
    makePeer("BASE2"),
    makePeer("BASE3"),
  ];
  const estimates = valueNuancedOperatingUniverse(peers);
  const netCash = estimates.get("NYSE:NETCASH")!;
  const levered = estimates.get("NYSE:LEVERED")!;
  assert.ok(netCash.diagnostics.evToNormalizedEbit < levered.diagnostics.evToNormalizedEbit);
  assert.ok(netCash.fairValue > levered.fairValue);
});

test("nuanced operating model adds dividend present value and rewards higher cash conversion", () => {
  const peers = [
    makePeer("DIVPAYER", { dividendPerShareUsd: 4, freeCashFlowUsd: 5_500_000_000 }),
    makePeer("NODIV", { dividendPerShareUsd: 0, freeCashFlowUsd: 5_500_000_000 }),
    makePeer("LOWFCF", { revenueLogGrowth: 0.22, freeCashFlowUsd: 1_500_000_000 }),
    makePeer("HIGHFCF", { revenueLogGrowth: 0.22, freeCashFlowUsd: 6_000_000_000 }),
  ];
  const estimates = valueNuancedOperatingUniverse(peers);
  assert.ok(estimates.get("NYSE:DIVPAYER")!.presentValueOfDistributions > 14);
  assert.ok(estimates.get("NYSE:DIVPAYER")!.fairValue > estimates.get("NYSE:NODIV")!.fairValue);
  assert.ok(estimates.get("NYSE:HIGHFCF")!.fairValue > estimates.get("NYSE:LOWFCF")!.fairValue);
});

test("nuanced operating model normalizes cyclical peak margins and benchmarks against sector peers", () => {
  const techPeers = Array.from({ length: 8 }, (_, i) =>
    makePeer(`TECH${i}`, { sector: "Technology", operatingIncomeUsd: 4_000_000_000 }),
  );
  const retailPeers = Array.from({ length: 8 }, (_, i) =>
    makePeer(`RET${i}`, { sector: "Consumer", operatingIncomeUsd: 10_000_000_000 }),
  );
  const cyclical = makePeer("CYC", {
    sector: "Technology",
    operatingIncomeUsd: 8_000_000_000, // 40% current margin
    historicalOperatingMargins: [0.18, 0.20, 0.22], // 20% historical median
  });
  const estimates = valueNuancedOperatingUniverse([...techPeers, ...retailPeers, cyclical]);
  const tech0 = estimates.get("NYSE:TECH0")!;
  const ret0 = estimates.get("NYSE:RET0")!;
  const cyc = estimates.get("NYSE:CYC")!;

  // Technology peer EV/EBIT (~25x) should exceed Consumer peer EV/EBIT (~10x).
  assert.ok(tech0.diagnostics.peerEvToEbit > ret0.diagnostics.peerEvToEbit);
  // Cyclical margin (40%) should shrink halfway toward historical median (20%) -> ~30%.
  assert.ok(Math.abs(cyc.diagnostics.normalizedOperatingMargin - 0.30) < 1e-6);
  // Fundamental uncertainty range should be ordered bear < base < bull.
  assert.ok(cyc.fundamentalRange.bear < cyc.fundamentalRange.base);
  assert.ok(cyc.fundamentalRange.base < cyc.fundamentalRange.bull);
});

test("solveFiveYearIrr handles both ex-dividend and dividend-paying paths accurately", () => {
  const noDiv = solveFiveYearIrr(100, [0, 0, 0, 0, 0], 100 * 1.12 ** 5);
  assert.ok(Math.abs(noDiv - 0.12) < 1e-6);

  const withDiv = solveFiveYearIrr(100, [4, 4, 4, 4, 4], 100 * 1.10 ** 5);
  assert.ok(withDiv > 0.12 && withDiv < 0.15);
});
