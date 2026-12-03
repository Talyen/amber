/** Verify the two registered challenger forecasts against dated Python outputs. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { operatingChallengerForecasts, type ChallengerCompany, type ChallengerSettings } from "../src/lib/operating-valuation/valuation-research-operating-challengers.ts";
import type { FormationPriceInputs, OperatingPriceSettings } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

const digest = (raw: Buffer) => createHash("sha256").update(raw).digest("hex");
const research = new URL("../research/valuation/", import.meta.url);
const methods = ["equalBlendCappedAt40Pct", "issuerGrowthScenarios", "incrementalMarginCapped"] as const;
const cuts = [50e9, 100e9];
type Targets = Record<(typeof methods)[number], { horizonPrice: number; entryCeiling: number } | null>;
type PeerEvidence = { salesScenarios: number; incrementalMargins: number };
type CallSummary = {
  healthyGrowers: number; comparablePrices: number; cappedBlendCalls: string[];
  challengers: Record<"issuerGrowthScenarios" | "incrementalMarginCapped", { calls: string[]; added: string[]; removed: string[] }>;
};
type ChallengerFrozen = {
  formation: string; snapshotSha256: string; referenceRate: number; discount: number;
  growthScenarioRegistrationSha256: string; incrementalMarginRegistrationSha256: string;
  regularPeerEvidence: PeerEvidence; provisionalPeerEvidence: PeerEvidence;
  companies: { securityId: string; ticker: string; formationPrice: number; marketCapUsd: number;
    salesScenarioEvidence: { accessions: string[] } | null;
    incrementalMarginEvidence: { annualAccessions: string[] } | null;
    salesScenarioHalfSpread: number; relativeLogGrowthAdjustment: number; horizons: Record<string, Targets> }[];
  summary: Record<string, Record<string, CallSummary>>;
};
type CheckedCompany = ChallengerCompany & { ticker: string; health: { pass: boolean } };
type Formation = FormationPriceInputs<CheckedCompany> & { formation: string; snapshotSha256: string };

function registeredRules<T>(file: string, expectedSha: string) {
  const raw = readFileSync(new URL(file, research));
  assert.equal(digest(raw), expectedSha, `Challenger registration changed: ${file}.`);
  const rules = JSON.parse(raw.toString("utf8")) as T & { inputs: Record<string, string> };
  for (const [name, expected] of Object.entries(rules.inputs)) {
    assert.equal(digest(readFileSync(new URL(name, research))), expected, `Challenger input changed: ${name}.`);
  }
  return rules;
}

export function registeredChallengerSettings(operating: OperatingPriceSettings,
  growthScenarioRegistrationSha256: string, incrementalMarginRegistrationSha256: string): ChallengerSettings {
  return {
    operating,
    growthScenarios: registeredRules<ChallengerSettings["growthScenarios"]>("fair-value-growth-scenarios-registration.json",
      growthScenarioRegistrationSha256),
    incrementalMargin: registeredRules<ChallengerSettings["incrementalMargin"]>("fair-value-incremental-margin-registration.json",
      incrementalMarginRegistrationSha256),
  };
}

export function verifyOperatingChallengers(path: string, input: Formation, horizons: readonly number[],
  settings: OperatingPriceSettings, rate: number, discount: number) {
  const raw = readFileSync(path);
  const frozen = JSON.parse(raw.toString("utf8")) as ChallengerFrozen;
  assert.deepEqual([frozen.formation, frozen.snapshotSha256, frozen.referenceRate, frozen.discount],
    [input.formation, input.snapshotSha256, rate, discount], "Challenger sensitivity refers to a different snapshot or entry hurdle.");
  const challengerSettings = registeredChallengerSettings(settings, frozen.growthScenarioRegistrationSha256,
    frozen.incrementalMarginRegistrationSha256);
  const results = operatingChallengerForecasts(input, input.formation, horizons, challengerSettings);
  const contextCounts = Object.fromEntries(results.map(({ context, peerEvidence }) => [context, peerEvidence]));
  assert.deepEqual(contextCounts, { periodic: frozen.regularPeerEvidence, includingProvisional: frozen.provisionalPeerEvidence });
  const forecasts = new Map(results.flatMap(({ selected }) => selected.map(row => [row.securityId, row] as const)));
  const expected = new Map(frozen.companies.map(row => [row.securityId, row]));
  const eligible = input.companies.filter(row => row.health.pass && (row.signals?.revenueGrowth ?? 0) > 0)
    .sort((left, right) => right.capitalizationUsd - left.capitalizationUsd || left.securityId.localeCompare(right.securityId));
  assert.equal(eligible.length, frozen.companies.length);
  assert.equal(expected.size, eligible.length);

  const totals = { numericTargets: 0, unavailableTargets: 0, maxAbsoluteTargetDifferenceUsd: 0 };
  const entries = eligible.map(company => {
    const prediction = forecasts.get(company.securityId), recorded = expected.get(company.securityId);
    assert.ok(prediction && recorded, `Missing eligible challenger record for ${company.ticker}.`);
    assert.deepEqual([recorded.ticker, recorded.formationPrice, recorded.marketCapUsd],
      [company.ticker, company.priceUsdPerShare, company.capitalizationUsd], "Challenger company identity or quote differs.");
    const change = prediction.incrementalMargin.relativeLogGrowthAdjustment;
    const spread = prediction.growthScenarios.salesScenarioHalfSpread;
    assert.deepEqual(prediction.growthScenarios.salesScenarioEvidence?.accessions, recorded.salesScenarioEvidence?.accessions,
      `Sales scenario filing evidence differs for ${company.ticker}.`);
    assert.deepEqual(prediction.incrementalMargin.incrementalMarginEvidence?.annualAccessions, recorded.incrementalMarginEvidence?.annualAccessions,
      `Incremental-margin filing evidence differs for ${company.ticker}.`);
    assert.ok(Math.abs(recorded.relativeLogGrowthAdjustment - change) <= 1e-12, `Margin adjustment differs for ${company.ticker}.`);
    assert.ok(Math.abs(recorded.salesScenarioHalfSpread - spread) <= 1e-12, `Sales scenario spread differs for ${company.ticker}.`);
    const ceilings = horizons.map((years, index) => {
      const prices = [prediction.capped[index], prediction.growthScenarios.prices[index], prediction.incrementalMargin.prices[index]];
      return methods.map((method, methodIndex) => {
        const price = prices[methodIndex], previous = recorded.horizons[years][method];
        const label = `${company.ticker} ${method} at year ${years}`;
        if (price === null || previous === null) {
          assert.equal(price, previous, `${label} availability differs.`);
          totals.unavailableTargets++;
          return null;
        }
        const gap = Math.abs(price - previous.horizonPrice);
        assert.ok(gap <= 1e-12 * Math.max(1, Math.abs(previous.horizonPrice)), `${label} target differs.`);
        const ceiling = price * (1 - discount) / (1 + rate) ** years;
        assert.ok(Math.abs(ceiling - previous.entryCeiling) <= 1e-12 * Math.max(1, Math.abs(previous.entryCeiling)),
          `${label} entry ceiling differs.`);
        totals.numericTargets++;
        totals.maxAbsoluteTargetDifferenceUsd = Math.max(totals.maxAbsoluteTargetDifferenceUsd, gap);
        return ceiling;
      });
    });
    return { company, ceilings };
  });
  for (const cap of cuts) {
    const covered = entries.filter(({ company }) => company.capitalizationUsd >= cap);
    for (const [index, years] of horizons.entries()) {
      const summary = frozen.summary[cap][years];
      assert.equal(covered.length, summary.healthyGrowers);
      const comparable = covered.filter(({ ceilings }) => ceilings[index][0] !== null);
      assert.equal(comparable.length, summary.comparablePrices);
      const calls = (method: number) => comparable.flatMap(({ company, ceilings }) => {
        const price = ceilings[index][method];
        return price !== null && company.priceUsdPerShare <= price ? [company.ticker] : [];
      });
      const control = calls(0);
      assert.deepEqual(control, summary.cappedBlendCalls);
      for (const [methodIndex, method] of methods.entries()) {
        if (method === "equalBlendCappedAt40Pct") continue;
        const names = calls(methodIndex), record = summary.challengers[method];
        assert.deepEqual(names, record.calls, `${method} shortlist differs at year ${years}.`);
        assert.deepEqual(names.filter(ticker => !control.includes(ticker)), record.added);
        assert.deepEqual(control.filter(ticker => !names.includes(ticker)), record.removed);
      }
    }
  }
  const fiveYear = frozen.summary[100e9][5];
  return { sensitivitySha256: digest(raw), eligibleCompanies: eligible.length, peerEvidence: contextCounts, ...totals,
    fiveYearCallsAt100B: {
      capped: fiveYear.cappedBlendCalls.length,
      growthScenarios: fiveYear.challengers.issuerGrowthScenarios.calls.length,
      incrementalMargin: fiveYear.challengers.incrementalMarginCapped.calls.length,
    } };
}
