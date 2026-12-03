/** Bind the independent ranking diagnostic to the existing locked operating-company roster. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { companyBreadthRegistration, type IssuerOutcome } from "./valuation-research-company-breadth.ts";
import { compareCompanyConcordance } from "./valuation-research-company-concordance.ts";
import { outcomeResearchFile, type OutcomeIdentity } from "./valuation-research-company-outcome-cohorts.ts";
import type { Formation } from "./valuation-research-company-sweep.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Methods = Parameters<typeof compareCompanyConcordance>[1];
type RankingRules = { registeredAtUtc: string; rankingRulesSha256: string; rosterRegistrationSha256: string; minimumDiscount: number };
type Roster = { cutoffUsd: number; forecastSha256: string; cohorts: Record<string, {
  formationRegistrationSha256: string; recoveredHealthCompanies: number; terminal: string; horizon: number; closeAt: string;
}> };
type Handoff = Omit<Formation, "indexRatio" | "rows"> & { indexRatio: number | null;
  rows: (Formation["rows"][number] & { issuerId: string })[];
  rosterRegistrationSha256: string; healthForecastSha256: string };
export type RankingProof = { registrationSha256: string; rosterRegistrationSha256: string; healthForecastSha256: string;
  cutoffUsd: number; eligible: number; minimumDiscount: number; methods: Methods };
export type RankingReadout = RankingProof & { comparison?: ReturnType<typeof compareCompanyConcordance> };

function pinned<T>(name: string, digest: string) {
  const bytes = readFileSync(outcomeResearchFile(name));
  assert.equal(sha256(bytes), digest, `Unexpected ranking input digest for ${name}.`);
  return JSON.parse(bytes.toString("utf8")) as T;
}

export function companyRankingProof(identity: OutcomeIdentity) {
  const bytes = readFileSync(outcomeResearchFile("forward-ranking-concordance-registration"));
  const rules = JSON.parse(bytes.toString("utf8")) as RankingRules;
  const ranking = pinned<{ methods: Methods }>("company-ranking-concordance-registration", rules.rankingRulesSha256);
  const roster = pinned<Roster>("recover-balance-forward-registration", rules.rosterRegistrationSha256);
  const cohort = roster.cohorts[identity.formation];
  assert.ok(cohort);
  assert.equal(cohort.formationRegistrationSha256, identity.formationRegistrationSha256);
  assert.ok(Date.parse(rules.registeredAtUtc) < Date.parse(cohort.closeAt), "The ranking rule must precede its independent outcome.");
  return { registrationSha256: sha256(bytes), rosterRegistrationSha256: rules.rosterRegistrationSha256,
    healthForecastSha256: roster.forecastSha256, cutoffUsd: roster.cutoffUsd,
    eligible: cohort.recoveredHealthCompanies, minimumDiscount: rules.minimumDiscount, methods: ranking.methods };
}

export function buildCompanyRankingReadouts(file: string, identity: OutcomeIdentity): {
  companyRanking: RankingReadout; matchedIssuerErrors?: IssuerOutcome[];
} {
  const proof = companyRankingProof(identity);
  const inputs = JSON.parse(readFileSync(file, "utf8")) as Handoff;
  assert.deepEqual([inputs.formation, inputs.terminal], [identity.formation, identity.terminal]);
  assert.equal(inputs.rosterRegistrationSha256, proof.rosterRegistrationSha256);
  assert.equal(inputs.healthForecastSha256, proof.healthForecastSha256);
  assert.equal(inputs.rows.length, proof.eligible);
  assert.equal(new Set(inputs.rows.map(row => row.id)).size, proof.eligible);
  assert.equal(new Set(inputs.rows.map(row => row.issuerId)).size, proof.eligible);
  for (const row of inputs.rows) {
    assert.ok(row.issuerId);
    assert.ok(row.weight >= proof.cutoffUsd);
    assert.ok(row.actual === null || (Number.isFinite(row.actual) && row.actual >= 0));
    for (const method of proof.methods) {
      if (method !== "marketCapitalization") assert.ok(Number.isFinite(row.forecasts[method]) && row.forecasts[method] > 0);
    }
  }
  const { indexRatio } = inputs;
  if (indexRatio === null) {
    assert.ok(inputs.rows.every(row => row.actual === null));
    return { companyRanking: proof };
  }
  assert.ok(Number.isFinite(indexRatio) && indexRatio > 0);
  const { methods } = companyBreadthRegistration();
  const matchedIssuerErrors = inputs.rows.flatMap(({ issuerId, weight, actual, forecasts }) => {
    if (actual === null) return [];
    const errorsPp = Object.fromEntries(methods.map(method => [method, 100 * (forecasts[method] - actual)]));
    assert.ok(Object.values(errorsPp).every(Number.isFinite));
    return [{ issuerId, weight, errorsPp }];
  });
  return { companyRanking: { ...proof, comparison: compareCompanyConcordance([{ ...inputs, indexRatio }], proof.methods,
    proof.minimumDiscount) }, matchedIssuerErrors };
}
