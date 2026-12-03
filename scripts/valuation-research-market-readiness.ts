import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

const research = "research/valuation";
const objects = ".valuation-backtest/snapshots/objects";
const pilot = "spy-2020q2";
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");

type Cohort = { id: string; decisionAt: string; scheduledEntryAt: string; forecastExitAt: string;
  portfolioExitAt: string; decisionRowsSha256: string; formationFreezeSha256: string };
type Weighted = Cohort & { intendedWeightsSha256: string; eligibleEqualWeightSecurities: number };
type Period = { from: string; through: string };
type Reservation = Period & { status: "sealed" | "claimed-unresolved" | "spent" };
type Portfolio = { intended: { securityId: string; weight: number }[] };
type Gate = { decisionManifestSha256: string; publicReferenceReceiptSha256: string; qualificationRegistrationSha256: string;
  qualifiedForHistoricalExpansion: boolean; materialAnnualizedDifferencePctPoints: number;
  cases: { reconstructed: boolean }[];
  portfolios: Record<string, { documentedAnnualizedWidthPctPoints: number | null }> };
type Scope = { historyManifestSha256: string; formations: Cohort[] };
type MarketPortfolios = { marketScopeSha256: string; formations: Weighted[] };
const portfolioKey = "eligible-equal-weight";

function evidence<T>(file: string) {
  const bytes = readFileSync(join(research, file));
  return { sha256: digest(bytes), data: JSON.parse(bytes.toString("utf8")) as T };
}

function checked(file: string, expected: string) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(file);
  assert.equal(digest(bytes), expected, `Changed formation evidence: ${file}`);
  return bytes.toString("utf8");
}

const overlaps = (left: Period, right: Period) => left.from <= right.through && right.from <= left.through;

function disjoint(formations: Cohort[], starts: "decisionAt" | "scheduledEntryAt", ends: "forecastExitAt" | "portfolioExitAt") {
  const selected: Cohort[] = [];
  // Earliest-finish interval scheduling maximizes the number of disjoint windows.
  for (const cohort of formations.toSorted((a, b) => Date.parse(a[ends]) - Date.parse(b[ends]))) {
    if (!selected.length || Date.parse(cohort[starts]) > Date.parse(selected.at(-1)![ends])) selected.push(cohort);
  }
  return selected.map(({ id }) => id);
}

function eligibleIssuers(cohort: Weighted) {
  const fromPilot = cohort.id === pilot;
  const file = (name: string, sha: string) => fromPilot
    ? join(research, "pilots", pilot, "decision-v2", name) : join(objects, sha);
  const decisions = checked(file("decisions.jsonl", cohort.decisionRowsSha256), cohort.decisionRowsSha256);
  const roster = new Map(decisions.trimEnd().split("\n").map((line) => {
    const row = JSON.parse(line) as { securityId: string; issuerId: string | null };
    return [row.securityId, row.issuerId];
  }));
  const weights = JSON.parse(checked(file("portfolios.json", cohort.intendedWeightsSha256),
    cohort.intendedWeightsSha256)) as Record<string, Portfolio>;
  const holdings = weights[portfolioKey].intended;
  assert.equal(holdings.length, cohort.eligibleEqualWeightSecurities);
  return new Set(holdings.map(({ securityId }) => {
    const cik = roster.get(securityId);
    assert.ok(cik && /^\d{10}$/.test(cik), securityId);
    return cik;
  }));
}

function readiness() {
  const scope = evidence<Scope>("market-expansion-scope-receipt.json");
  const weights = evidence<MarketPortfolios>("market-expansion-portfolio-receipt.json");
  const history = evidence<{ reservations: Record<string, Reservation>; development: Period[] }>("history.json");
  const rehearsal = evidence<Gate>(`pilots/${pilot}/market-delivery-rehearsal.json`);
  const checkedPolicy = evidence<unknown>(`pilots/${pilot}/market-source-registration.json`);
  const publicReference = evidence<unknown>(`pilots/${pilot}/alphabet-classes-wealth-receipt.json`);
  const registration = evidence<{
    schedule: { firstFormationClose: string; firstScheduledEntryClose: string; primaryPortfolioHorizonYears: number };
    baselineReview: { minimumMaturedCohortsPerTarget: number };
  }>("prospective-registration.json");
  const calendar = evidence<Parameters<typeof readProspectiveCalendar>[0]>("prospective-calendar.json");
  assert.equal(scope.data.historyManifestSha256, history.sha256);
  assert.equal(weights.data.marketScopeSha256, scope.sha256);
  assert.equal(rehearsal.data.qualificationRegistrationSha256, checkedPolicy.sha256);
  assert.equal(rehearsal.data.publicReferenceReceiptSha256, publicReference.sha256);
  assert.equal(rehearsal.data.decisionManifestSha256, scope.data.formations.find(({ id }) => id === pilot)?.formationFreezeSha256);
  assert.equal(rehearsal.data.qualifiedForHistoricalExpansion, false);

  const cohorts = scope.data.formations.map((cohort, index) => {
    const weighted = weights.data.formations[index];
    for (const key of ["id", "decisionAt", "scheduledEntryAt", "portfolioExitAt", "decisionRowsSha256", "formationFreezeSha256"] as const) {
      assert.equal(weighted[key], cohort[key]);
    }
    const span = { from: cohort.decisionAt.slice(0, 10),
      through: [cohort.forecastExitAt, cohort.portfolioExitAt].sort().at(-1)!.slice(0, 10) };
    const reservations = Object.entries(history.data.reservations).flatMap(([id, window]) =>
      overlaps(span, window) ? [{ id, status: window.status }] : []);
    const stillProtected = reservations.some(({ status }) => status !== "spent");
    const previouslyStudied = history.data.development.some((period) => overlaps(span, period));
    return { ...cohort, eligibleIssuers: eligibleIssuers(weighted).size, reservations,
      status: stillProtected ? "requires-protected-window-review-before-outcome-intake" :
        cohort.id === pilot ? "existing-bounded-development-pilot" : previouslyStudied || reservations.length
          ? "explored-era-development-after-source-qualification" : "unreviewed-era" };
  });
  const distinctWindows = {
    forecast: disjoint(cohorts, "decisionAt", "forecastExitAt"),
    execution: disjoint(cohorts, "scheduledEntryAt", "portfolioExitAt"),
  };
  const disjointExecutionIssuers = distinctWindows.execution.map((id) =>
    eligibleIssuers(weights.data.formations.find((cohort) => cohort.id === id)!));
  const sharedIssuers = disjointExecutionIssuers[0] ? Array.from(disjointExecutionIssuers[0])
    .filter((cik) => disjointExecutionIssuers.every((issuers) => issuers.has(cik))).length : 0;
  assert.equal(cohorts.length, 8);

  const exchange = readProspectiveCalendar(calendar.data);
  const { firstFormationClose, firstScheduledEntryClose, primaryPortfolioHorizonYears } = registration.data.schedule;
  const { minimumMaturedCohortsPerTarget } = registration.data.baselineReview;
  const firstDate = new Date(firstFormationClose);
  const firstQuarter = firstDate.getUTCFullYear() * 4 + Math.floor(firstDate.getUTCMonth() / 3);
  const projection = Array.from({ length: minimumMaturedCohortsPerTarget }, (_, index) => {
    const quarter = firstQuarter + index;
    const { id, decision, entry } = prospectiveQuarter(exchange, `${Math.floor(quarter / 4)}q${quarter % 4 + 1}`);
    const anniversary = (date: string) => `${Number(date.slice(0, 4)) + primaryPortfolioHorizonYears}${date.slice(4)}`;
    return { id, decisionAt: decision.closeAt, entryAt: entry.closeAt,
      forecastAnniversary: anniversary(decision.date), portfolioAnniversary: anniversary(entry.date) };
  });
  assert.equal(Date.parse(projection[0].decisionAt), Date.parse(firstFormationClose));
  assert.equal(Date.parse(projection[0].entryAt), Date.parse(firstScheduledEntryClose));

  const materiality = rehearsal.data.materialAnnualizedDifferencePctPoints;
  assert.ok(materiality > 0);
  const alphaQuantile = 1.6448536269514722;
  const powerQuantile = 0.8416212335729143;
  const multiplier = alphaQuantile + powerQuantile;
  const potentialPeriods = distinctWindows.execution.length;
  const scenarios = [0.5, 1, 2].map((sd) => ({ assumedIndependentPeriodSdPctPoints: sd,
    detectableAnnualizedImprovementWithAvailableCalendarWindowsPctPoints: multiplier * sd / Math.sqrt(potentialPeriods),
    independentPeriodsForMateriality: Math.ceil((multiplier * sd / materiality) ** 2) }));

  return { schemaVersion: 1, mode: "aggregate-historical-and-prospective-return-readiness",
    sourceSha256: digest(readFileSync(new URL(import.meta.url))),
    inputs: { history: history.sha256, scope: scope.sha256, weights: weights.sha256, rehearsal: rehearsal.sha256,
      prospectiveRegistration: registration.sha256, calendar: calendar.sha256 },
    historical: { cohorts, maximumCalendarDisjointWindows: distinctWindows,
      eligibleIssuerOverlapAcrossDisjointExecutionWindows: sharedIssuers,
      boundedOutcomeCohorts: cohorts.filter(({ id }) => id === pilot).length,
      qualifyingDeliveryVerified: false,
      publicPilotCasesReconstructed: rehearsal.data.cases.filter(({ reconstructed }) => reconstructed).length,
      publicPilotCasesRegistered: rehearsal.data.cases.length,
      publicPilotEqualWeightIntervalPctPoints: rehearsal.data.portfolios[portfolioKey].documentedAnnualizedWidthPctPoints,
      nextExploredEraFormationAfterQualifiedDelivery: cohorts.find(({ status }) =>
        status === "explored-era-development-after-source-qualification")?.id ?? null },
    prospective: { reviewMinimumCohorts: minimumMaturedCohortsPerTarget, firstReviewCohorts: projection,
      policy: "Anniversaries provide lower bounds. Official sessions and verified outcomes are required to mature a checkpoint." },
    detectableImprovement: { alphaOneSided: 0.05, targetPower: 0.80, materialityPctPoints: materiality,
      periodSdMeasured: false, scenarios,
      assumptions: "Illustrative normal calculation with independent paired period differences and a known standard deviation. Calendar-disjoint periods can still share issuers and regimes. The available evidence has one bounded period, so the variance and empirical power are unmeasured.",
      source: "https://www.itl.nist.gov/div898/handbook/prc/section2/prc222.htm" },
  };
}

if (process.argv.length !== 3) throw new Error("Usage: valuation-research-market-readiness.ts OUTPUT_JSON");
writeFileSync(process.argv[2], JSON.stringify(readiness(), null, 2) + "\n", { flag: "wx" });
