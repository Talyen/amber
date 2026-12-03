import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import { scoreFutureFairValue, type FutureFairValues } from "./valuation-research-future-fair-value.ts";

export const signalCohorts = ["2020q2", "2020q3", "2021q1"] as const;
export type SignalCohort = typeof signalCohorts[number];
export const signalPriceGrowthBps = [400, 800] as const;
type SignalEstimate = { anchor4: number; anchor8: number } | null;
type SignalPacket = {
  role: string; formation: string; specification: { anchors: number[]; exposure: number };
  rows: { issuerId: string; securityId: string; marketCap: number; formationClose: number }[];
  centered: { horizon: number; estimates: SignalEstimate[] }[];
};
export type SignalRegistration = { packetRole: string; exposure: number; packetSha256: Record<SignalCohort, string> };
type DevelopmentWindow = ReturnType<typeof readDevelopmentPriceWindows>[number];
const noEstimates: FutureFairValues = { 3: null, 5: null, 7: null };

export function loadSignalPackets(packetDirectory: string, registration: SignalRegistration) {
  return signalCohorts.map((cohort) => {
    const bytes = readFileSync(join(packetDirectory, `${cohort}.json`));
    assert.equal(sha256(bytes), registration.packetSha256[cohort], `Changed predictor packet for ${cohort}.`);
    const packet = JSON.parse(bytes.toString()) as SignalPacket;
    assert.equal(packet.role, registration.packetRole);
    assert.deepEqual(packet.specification.anchors, signalPriceGrowthBps.map((bps) => bps / 10_000));
    assert.equal(packet.specification.exposure, registration.exposure);
    return packet;
  });
}

export function joinSignal(window: DevelopmentWindow, packet: SignalPacket) {
  const signal = packet.centered.find((row) => row.horizon === window.horizon);
  assert.ok(signal);
  assert.equal(packet.formation.slice(0, 10), window.formation);
  assert.equal(packet.rows.length, window.observations.length);
  assert.equal(signal.estimates.length, window.observations.length);
  for (const [i, { securityId, issuerId, formationClose, marketCap }] of window.observations.entries()) {
    assert.equal(packet.rows[i].securityId, securityId);
    assert.equal(packet.rows[i].issuerId, issuerId);
    assert.equal(packet.rows[i].marketCap, marketCap);
    assert.equal(packet.rows[i].formationClose, formationClose);
    const estimate = signal.estimates[i];
    assert.ok(estimate === null || [estimate.anchor4, estimate.anchor8].every((price) => Number.isFinite(price) && price > 0));
  }
  return signal.estimates;
}

/** Use the same verified outcomes and cap weights for a signal and its corresponding fixed-growth control. */
export function scoreSignal(window: DevelopmentWindow, estimates: readonly SignalEstimate[]) {
  const { horizon, observations } = window;
  assert.equal(estimates.length, observations.length);
  return signalPriceGrowthBps.map((annualPriceGrowthBps) => {
    const field = annualPriceGrowthBps === 400 ? "anchor4" : "anchor8";
    const matched = observations.map((row, i) => ({ ...row,
      candidate: { ...noEstimates, [horizon]: estimates[i]?.[field] ?? null },
      incumbent: { ...noEstimates, [horizon]: row.formationClose * (1 + annualPriceGrowthBps / 10_000) ** horizon },
    }));
    const summarize = (sample: typeof matched) => {
      const result = scoreFutureFairValue(sample).find((item) => item.horizon === horizon)!;
      const [coverage] = result.formations;
      const bounds = boundFairValueErrorDifferences(sample, horizon);
      return { matchedIssuers: coverage?.paired ?? 0,
        matchedCapShare: coverage ? coverage.matchedMarketCap / coverage.eligibleMarketCap : null,
        forecastableCapShare: bounds.forecastableShareOfEligibleCap,
        fixedGrowthMaePp: result.incumbentMaePp, adjustedGrowthMaePp: result.candidateMaePp,
        adjustedMinusFixedBoundsPp: bounds.anchoredMinusIncumbentPp };
    };
    return { annualPriceGrowthBps, overall: summarize(matched),
      atLeast100B: summarize(matched.filter((row) => row.marketCap >= 100_000_000_000)) };
  });
}
