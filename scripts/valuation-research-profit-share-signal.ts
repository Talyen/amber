import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

const horizons = [3, 5, 7] as const;
type Cohort = "2020q2" | "2020q3" | "2021q1";
type RosterRow = { issuerId: string; securityId: string; ticker: string; formationClose: number; marketCap: number };
type Forecast = { role: string; formation: string; formationSha256: string; roster: RosterRow[] };
type Decision = { issuerId: string | null; securityId: string; ticker: string | null; route: string | null; decisionPrice: number | null };
type Evidence = { securityId: string; annuals: AnnualFinancials[]; marketCapShares: { value: number } | null };
type Manifest = { decisionAt: string; evidenceSha256: string; artifacts: Record<string, string> };
type Registration = { schemaVersion: number; cohorts: Record<Cohort, { formationDate: string; forecastSha256: string }>;
  fixedAnnualPriceGrowthBps: number[]; companyGrowthExposure: number; annualLogGrowthBound: number; operatingMarginFloor: number };
export type ProfitSignal = { reason: string; firstProfitPerFormationShare: number | null; lastProfitPerFormationShare: number | null;
  fiscalYears: string[]; boundedLogAnnualGrowth: number | null };
type ProfitRow = RosterRow & ProfitSignal;
const valid = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
function checked(path: string | URL, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Changed frozen formation input: ${path}.`);
  return bytes;
}
function lines<T>(bytes: Buffer) { return bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T); }

/** Fixed-share historical operating profit; no historical share-count restatement is assumed. */
export function profitSignal(annuals: AnnualFinancials[], marginFloor = 0.01, growthBound = 0.1): ProfitSignal {
  const none = (reason: string): ProfitSignal => ({ reason, firstProfitPerFormationShare: null,
    lastProfitPerFormationShare: null, fiscalYears: [], boundedLogAnnualGrowth: null });
  if (!(marginFloor > 0 && marginFloor <= 1 && growthBound > 0)) throw new Error("Invalid fixed profit controls.");
  const shares = annuals.at(-1)?.dilutedShares;
  if (!valid(shares)) return none("missing-formation-diluted-shares");
  const fiscal = annuals.filter((row) => row.fiscalYear !== "TTM").slice(-3);
  if (fiscal.length !== 3) return none("missing-three-fiscal-years");
  if (fiscal.some((row) => !valid(row.revenue) || !valid(row.operatingIncome))) return none("missing-positive-fiscal-profit-or-revenue");
  const dates = fiscal.map((row) => {
    const s = row.periodEndDate;
    if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
    const parsed = Date.parse(`${s}T00:00:00Z`);
    return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === s ? parsed : NaN;
  });
  const days = dates.slice(1).map((value, index) => (value - dates[index]) / 86_400_000);
  if (dates.some((value) => !Number.isFinite(value)) || days.some((value) => value < 300 || value > 430)) {
    return none("nonconsecutive-fiscal-periods");
  }
  const normalized = (row: AnnualFinancials) => Math.max(row.operatingIncome!, marginFloor * row.revenue) / shares;
  const first = normalized(fiscal[0]), last = normalized(fiscal[2]);
  const years = (dates[2] - dates[0]) / (86_400_000 * 365.2425);
  const growth = Math.log(last / first) / years;
  if (!Number.isFinite(growth)) return none("invalid-profit-growth");
  return { reason: "available", firstProfitPerFormationShare: first, lastProfitPerFormationShare: last,
    fiscalYears: fiscal.map((row) => row.periodEndDate!), boundedLogAnnualGrowth: Math.max(-growthBound, Math.min(growthBound, growth)) };
}

/** Center across the unchanged full formation roster, retaining unavailable rows. */
export function centerAndPrice(rows: ProfitRow[], exposure = 0.5) {
  const eligible = rows.filter((row) => row.boundedLogAnnualGrowth !== null && valid(row.marketCap));
  const cap = eligible.reduce((sum, row) => sum + row.marketCap, 0);
  const allCap = rows.reduce((sum, row) => sum + row.marketCap, 0);
  const center = cap > 0 ? eligible.reduce((sum, row) => sum + row.marketCap * row.boundedLogAnnualGrowth!, 0) / cap : null;
  return horizons.map((horizon) => ({ horizon, centerLogAnnualGrowth: center, signalIssuerCount: eligible.length,
    signalMarketCap: cap, formationMarketCap: allCap, estimates: rows.map((row) => {
      if (row.boundedLogAnnualGrowth === null || center === null) return null;
      const centeredLogAnnualGrowth = row.boundedLogAnnualGrowth - center;
      const factor = Math.exp(exposure * horizon * centeredLogAnnualGrowth);
      return { centeredLogAnnualGrowth, anchor4: row.formationClose * 1.04 ** horizon * factor,
        anchor8: row.formationClose * 1.08 ** horizon * factor };
    }) }));
}

function main() {
  const [formationPath, forecastPath, output, cohortArg, ...extra] = process.argv.slice(2);
  assert.ok(formationPath && forecastPath && output && ["2020q2", "2020q3", "2021q1"].includes(cohortArg) && !extra.length,
    "Supply the frozen SPY formation, original forecast packet, new private output file, and cohort.");
  const cohort = cohortArg as Cohort;
  const registrationBytes = readFileSync(new URL("../research/valuation/fair-value-profit-share-registration.json", import.meta.url));
  const registration = JSON.parse(registrationBytes.toString("utf8")) as Registration;
  assert.equal(registration.schemaVersion, 1);
  assert.deepEqual(registration.fixedAnnualPriceGrowthBps, [400, 800]);
  assert.equal(registration.companyGrowthExposure, 0.5);
  assert.equal(registration.annualLogGrowthBound, 0.1);
  assert.equal(registration.operatingMarginFloor, 0.01);
  const cohortSpec = registration.cohorts[cohort];
  const forecast = JSON.parse(checked(forecastPath, cohortSpec.forecastSha256).toString("utf8")) as Forecast;
  assert.equal(forecast.role, "development-fair-value-forecast-freeze");
  assert.equal(forecast.formation.slice(0, 10), cohortSpec.formationDate);
  const registryBytes = readFileSync(new URL(`../research/valuation/operating-size-horizons-${cohort}-freeze.json`, import.meta.url));
  const registry = JSON.parse(registryBytes.toString("utf8")) as { formations: { SPY: { manifestSha256: string } } };
  const manifestDigest = registry.formations.SPY.manifestSha256;
  assert.equal(forecast.formationSha256, manifestDigest);
  const manifest = JSON.parse(checked(join(formationPath, "manifest.json"), manifestDigest).toString("utf8")) as Manifest;
  assert.equal(manifest.decisionAt.slice(0, 10), cohortSpec.formationDate);
  const decisions = lines<Decision>(checked(join(formationPath, "decisions.jsonl"), manifest.artifacts["decisions.jsonl"]));
  const inputs = lines<Evidence>(checked(join(formationPath, "evidence.jsonl"), manifest.evidenceSha256));
  const byDecision = new Map(decisions.map((row) => [row.securityId, row]));
  const byEvidence = new Map(inputs.map((row) => [row.securityId, row]));
  assert.equal(byDecision.size, decisions.length);
  assert.equal(byEvidence.size, inputs.length);
  assert.equal(new Set(forecast.roster.map(({ issuerId }) => issuerId)).size, forecast.roster.length);
  assert.equal(new Set(forecast.roster.map(({ securityId }) => securityId)).size, forecast.roster.length);
  const rows: ProfitRow[] = forecast.roster.map((row) => {
    const decision = byDecision.get(row.securityId), evidence = byEvidence.get(row.securityId);
    assert.ok(decision && evidence && decision.route === "operating" && decision.issuerId === row.issuerId &&
      decision.ticker === row.ticker && decision.decisionPrice === row.formationClose && valid(row.marketCap) &&
      Math.abs(row.marketCap - row.formationClose * (evidence.marketCapShares?.value ?? 0)) < 0.01,
    "Frozen cohort identity, quote, or capitalization changed.");
    return { ...row, ...profitSignal(evidence.annuals, registration.operatingMarginFloor, registration.annualLogGrowthBound) };
  });
  const centered = centerAndPrice(rows, registration.companyGrowthExposure);
  const bytes = Buffer.from(encode({ schemaVersion: 1, role: "development-outcome-blind-profit-share-predictor",
    formation: manifest.decisionAt, formationSha256: manifestDigest, forecastSha256: cohortSpec.forecastSha256,
    registrationSha256: sha256(registrationBytes), predictorSha256: sha256(readFileSync(new URL("./valuation-research-profit-share-signal.ts", import.meta.url))),
    specification: { anchors: [0.04, 0.08], exposure: registration.companyGrowthExposure,
      annualLogGrowthBound: registration.annualLogGrowthBound, operatingMarginFloor: registration.operatingMarginFloor,
      shareBasis: "same formation-period diluted shares for both historical endpoints; no buyback or dilution model" }, rows, centered }));
  writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  const atLeast100B = rows.filter((row) => row.marketCap >= 100_000_000_000);
  console.log(JSON.stringify({ cohort, issuers: rows.length, available: rows.filter((row) => row.reason === "available").length,
    capFraction: centered[0].signalMarketCap / centered[0].formationMarketCap,
    atLeast100B: { issuers: atLeast100B.length, available: atLeast100B.filter((row) => row.reason === "available").length,
      capFraction: atLeast100B.filter((row) => row.reason === "available").reduce((sum, row) => sum + row.marketCap, 0) /
        atLeast100B.reduce((sum, row) => sum + row.marketCap, 0) }, sha256: sha256(bytes) }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
