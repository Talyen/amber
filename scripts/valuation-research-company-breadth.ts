/** Report calendar and issuer overlap in the registered operating-company comparisons. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { outcomeCohorts, outcomeResearchFile, outcomeScope } from "./valuation-research-company-outcome-cohorts.ts";
import type { Formation } from "./valuation-research-company-sweep.ts";
import { disjointAverageRange } from "./valuation-research-disjoint.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Issuer = { issuerId: string; weight: number };
type Window = { cohort: string; horizon: number; fromAt: string; throughAt: string; issuers: Issuer[] };
type ForecastMethod = keyof Formation["rows"][number]["forecasts"];
type Registration = { registeredAtUtc: string; rosterRegistrationSha256: string; methods: ForecastMethod[] };
export type IssuerOutcome = Issuer & { errorsPp: Record<string, number> };

function average(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function companyBreadthRegistration() {
  const bytes = readFileSync(outcomeResearchFile("forward-company-breadth-registration"));
  const rules = JSON.parse(bytes.toString("utf8")) as Registration;
  return { ...rules, registrationSha256: sha256(bytes) };
}

function describe(windows: Window[]) {
  const appearances = Map.groupBy(windows.flatMap(window => window.issuers), row => row.issuerId);
  const repeated = new Set([...appearances].flatMap(([id, rows]) => rows.length > 1 ? [id] : []));
  const repeatShares = windows.map(window => {
    const capital = window.issuers.reduce((sum, row) => sum + row.weight, 0);
    const repeatedCapital = window.issuers.reduce((sum, row) => sum + (repeated.has(row.issuerId) ? row.weight : 0), 0);
    assert.ok(capital > 0);
    return repeatedCapital / capital;
  });
  const fromAt = windows.map(window => window.fromAt).sort().at(-1)!;
  const throughAt = windows.map(window => window.throughAt).sort()[0];
  return {
    formations: windows.length, companyObservations: windows.reduce((sum, window) => sum + window.issuers.length, 0),
    distinctIssuers: appearances.size, repeatedIssuers: repeated.size, repeatCapitalShare: average(repeatShares),
    maximumDisjointWindows: disjointAverageRange(windows, () => 0).cohorts,
    commonInterval: windows.length > 1 && fromAt <= throughAt ? { fromAt, throughAt } : null,
  };
}

export function describeRegisteredCompanyBreadth(forecastPath: string) {
  const rules = companyBreadthRegistration();
  const rosterBytes = readFileSync(outcomeResearchFile("recover-balance-forward-registration"));
  assert.equal(sha256(rosterBytes), rules.rosterRegistrationSha256);
  const roster = JSON.parse(rosterBytes.toString("utf8")) as { forecastSha256: string; cutoffUsd: number;
    cohorts: Record<string, { recoveredHealthCompanies: number }> };
  const archive = readFileSync(forecastPath);
  assert.equal(sha256(archive), roster.forecastSha256);
  const { cohorts } = JSON.parse(archive.toString("utf8")) as { cohorts: Record<string, {
    formation: string; rows: (Issuer & { healthy: boolean })[];
  }> };
  const windows = outcomeCohorts.map(cohort => {
    const { identity, closeAt } = outcomeScope(cohort, false);
    assert.ok(Date.parse(rules.registeredAtUtc) < Date.parse(closeAt));
    assert.equal(cohorts[cohort].formation, identity.formation);
    const issuers = cohorts[cohort].rows.filter(row => row.healthy).map(({ issuerId, weight }) => ({ issuerId, weight }));
    assert.equal(issuers.length, roster.cohorts[identity.formation].recoveredHealthCompanies);
    assert.equal(new Set(issuers.map(row => row.issuerId)).size, issuers.length);
    assert.ok(issuers.every(row => row.issuerId && row.weight >= roster.cutoffUsd));
    return { cohort, horizon: identity.horizon, fromAt: identity.formation, throughAt: identity.terminal, issuers };
  });
  const horizons = Object.fromEntries([...Map.groupBy(windows, row => row.horizon)].map(
    ([horizon, rows]) => [horizon, describe(rows)]
  ));
  return { registrationSha256: rules.registrationSha256, rosterRegistrationSha256: rules.rosterRegistrationSha256,
    healthForecastSha256: roster.forecastSha256, cutoffUsd: roster.cutoffUsd, all: describe(windows), horizons,
    formations: windows.map(({ issuers, ...window }) => ({ ...window, eligible: issuers.length })) };
}

export function summarizeIssuerAccuracy(rows: IssuerOutcome[][], methods: string[]) {
  const observations = rows.flat();
  if (!observations.length) return undefined;
  const issuers = [...Map.groupBy(observations, row => row.issuerId).values()].map(appearances => ({
    weight: average(appearances.map(row => row.weight)),
    mae: Object.fromEntries(methods.map(method => [method, average(appearances.map(row => Math.abs(row.errorsPp[method])))])),
    repeated: appearances.length > 1,
  }));
  const capital = issuers.reduce((sum, row) => sum + row.weight, 0);
  const maePp = Object.fromEntries(methods.map(method => [method,
    issuers.reduce((sum, row) => sum + row.weight * row.mae[method], 0) / capital]));
  return { matchedObservations: observations.length, matchedIssuers: issuers.length,
    repeatedMatchedIssuers: issuers.filter(row => row.repeated).length, maePp };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [forecastPath] = process.argv.slice(2);
  assert.ok(process.argv.length === 3 && forecastPath, "Supply the archived recovered-health forecast file.");
  console.log(JSON.stringify(describeRegisteredCompanyBreadth(forecastPath), null, 2));
}
