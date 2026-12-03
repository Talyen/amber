import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Outcome } from "./valuation-research-company-terminal-funds.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

export const outcomeCohorts = ["december-2023", "june-2022", "december-2021", "june-2021", "march-2020", "january-2020"];

export const outcomeRehearsals: Readonly<Record<string, string>> = {
  "january-2020": "five-year",
  "june-2021": "five-year",
  "june-2022": "three-year",
};

export type OutcomeIdentity = { formation: string; terminal: string; horizon: number; formationRegistrationSha256: string };
type Registration = { formation: string; terminal: string; terminalCloseUtc: string; scoreHorizon: number; pastAnchor?: object;
  priorIdentity?: { file: string; sha256: string }; formationActionSplits?: unknown[];
  comparisons: { outcomes: string | Record<string, Outcome> } };
type Rehearsal = { formationRegistrationSha256: string; horizon: number; outcome: Outcome & { closeAtUtc?: string } };
const research = fileURLToPath(new URL("../research/valuation/", import.meta.url));

export function outcomeResearchFile(name: string) {
  return join(research, `fair-value-${name}.json`);
}

export function outcomeScope(cohort: string, rehearsal: boolean) {
  assert.ok(outcomeCohorts.includes(cohort), "Unknown company outcome cohort.");
  const registrationFile = outcomeResearchFile(`broad-${cohort}-registration`);
  const registrationBytes = readFileSync(registrationFile);
  const registration = JSON.parse(registrationBytes.toString("utf8")) as Registration;
  const formationRegistrationSha256 = sha256(registrationBytes);
  let rehearsalFile: string | undefined;
  let trial: Rehearsal | undefined;
  if (rehearsal) {
    assert.ok(outcomeRehearsals[cohort], "No registered rehearsal for this cohort.");
    rehearsalFile = outcomeResearchFile(`broad-${cohort}-${outcomeRehearsals[cohort]}-rehearsal-registration`);
    trial = JSON.parse(readFileSync(rehearsalFile, "utf8")) as Rehearsal;
    assert.equal(trial.formationRegistrationSha256, formationRegistrationSha256);
  }
  const original = registration.comparisons.outcomes;
  const outcomes = typeof original === "string"
    ? (JSON.parse(readFileSync(outcomeResearchFile("december-2021-forward-review-registration"), "utf8")) as {
      outcomes: Record<string, Outcome> }).outcomes
    : original;
  const horizon = trial?.horizon ?? registration.scoreHorizon;
  const outcome = trial?.outcome ?? outcomes[String(horizon)];
  const closeAt = trial ? (trial.outcome.closeAtUtc ?? `${outcome.close}T21:00:00Z`) : registration.terminalCloseUtc;
  const identity: OutcomeIdentity = { formation: registration.formation, terminal: outcome.close, horizon, formationRegistrationSha256 };
  assert.ok(Date.parse(closeAt) > Date.parse(identity.formation) && closeAt.startsWith(identity.terminal), "Invalid outcome close.");
  return { identity, closeAt, outcome, registration, rehearsalFile, registrationFile,
    priorIdentity: registration.pastAnchor ? registration.priorIdentity : undefined };
}
