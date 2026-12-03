/** Rebuild a cross-cohort decision report from registered market checkpoints. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { reviewCompanyFiveYearChallengers } from "./valuation-research-challenger-gates.ts";
import { companyBreadthRegistration, summarizeIssuerAccuracy, type describeRegisteredCompanyBreadth, type IssuerOutcome }
  from "./valuation-research-company-breadth.ts";
import { collectOutcomeCheckpoint } from "./valuation-research-company-close.ts";
import { companyConfirmationOpening, firstCompanyConfirmationScore, recordFirstCompanyConfirmationScore }
  from "./valuation-research-company-confirmation.ts";
import { poolCompanyConcordance } from "./valuation-research-company-concordance.ts";
import { exactShortlistSizeBounds, summarizeHorizonEvidence, verifyHorizonEvidenceRegistration }
  from "./valuation-research-company-horizon-evidence.ts";
import { companyRankingProof, type RankingReadout } from "./valuation-research-company-ranking-readout.ts";
import { restoreMarketCheckpoint, resumeMarketCheckpoint } from "./valuation-research-company-market-checkpoint.ts";
import { companyMaeDifferenceBounds, describeCompanyWindows, shortlistEffects, type CompanyWindow } from "./valuation-research-disjoint.ts";
import { outcomeCohorts, outcomeRehearsals, outcomeResearchFile, outcomeScope, type OutcomeIdentity }
  from "./valuation-research-company-outcome-cohorts.ts";
import { companyHorizonModel, formatCompanyOutcomeReview, type CalledTargetAccuracy } from "./valuation-research-company-outcome-summary.ts";
import { loadCompanyScore, retainCompanyScoreReceipt, saveCompanyScore } from "./valuation-research-company-score-archive.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { custody } from "./valuation-research-seven-year-readiness.ts";

type CustodyLedger = Parameters<typeof custody>[1];
type ErrorMetrics = { maePp: number; rmsePp: number; signedErrorPp: number };
type Calls = { hits: number; resolved: number; unresolved: number };
type Bounds = { maePp: [number, number]; msePp2: [number | null, number | null] };
type ThresholdDifference = { extraKnownWinners: number; extraWinnerBounds: [number, number] };
type Group = { eligible: number; matched: number; matchedEligibleWeightShare?: number; majorIndexWinners?: number;
  metrics: Record<string, ErrorMetrics>; withoutLargest?: Record<string, ErrorMetrics>; calls?: Record<string, Calls>;
  thresholdCallDifferenceVersusPrior?: ThresholdDifference;
  unresolvedOutcomeBounds?: { methods: Record<string, { unresolvedCalls: number;
    pairedLossDifferenceVsControls: Record<string, Bounds> }> } };
type Shortlists = { picksPerMethod: number;
  methods: Record<string, { hits: number; unresolved: number; extraHitBounds: [number, number];
    winnerDifferenceBoundsVsSize?: [number, number] }> };
type Comparison = { methods: string[]; comparisons: Record<string, Group> };
type GainCapture = { registrationSha256: string; observedEligibleGainsPp: number;
  observedSelectedGainsPp: Record<string, number>; unresolvedEligibleCapitalShare: number | null;
  unresolvedSelectionCapitalShare: Record<string, number> };
type HealthComparison = Comparison & { equalSizeShortlist: Shortlists; majorOutperformanceGainCapture?: GainCapture };
const healthViews = ["originalHealth", "recoveredHealth"] as const;
type HealthView = typeof healthViews[number];
type HealthScore = { registrationSha256: string; forecastSha256: string; capitalizationCutUsd: number;
  views: Record<HealthView, HealthComparison> };
type TrialCoverage = { eligibleCompanies: number; changedForecasts: number };
type GrowthScenarioProof = TrialCoverage & { growthScenarioForecastSha256: string; growthScenarioRegistrationSha256: string };
type IncrementalMarginProof = TrialCoverage & { incrementalMarginForecastSha256: string; incrementalMarginRegistrationSha256: string };
type WiderComparison = { views: Pick<HealthScore["views"], "recoveredHealth"> };
type ErrorAttributionPanel = { matched: number; models: Record<string, { levelMsePp2: number; centeredMsePp2: number }> };
type CompanyErrorAttribution = { registrationSha256: string; challengerRegistrationSha256: string;
  allMatched: ErrorAttributionPanel | null; withoutLargestEachFormation: ErrorAttributionPanel | null };
type IndustryErrorProof = { registrationSha256: string; classificationSha256: string; healthForecastSha256: string;
  classifiedCompanies: number };
type IndustryErrors = IndustryErrorProof & { eligible: number; matched: number; classified: number; comparableIndustryPeers: number;
  classifiedCapitalShare: number | null; models: Record<string, Record<string, number | null>> };
type EarningsReadout = { registrationSha256: string; earningsForecastSha256: string; sourceManifestSha256: string;
  capitalizationCuts: Record<string, { eligible: number; matched: number; matchedCapitalShare: number | null;
    withheld: Record<string, number> }> };
type EraCalibrationProof = { registrationSha256: string; forecastSha256: string; eligibleCompanies: number };
type EraCalibrationScore = EraCalibrationProof & { eligible: number; matched: number; winners: number;
  matchedCapitalShare: number; models: Record<string, { brier: number | null; brierDifferenceBoundsVsFixed: [number, number] }> };
type LargestCompanyProof = { registrationSha256: string; healthForecastSha256: string; selectedSecurityIds: string[] };
type LargestCompanyScore = LargestCompanyProof & Pick<Group, "eligible" | "matched" | "metrics" | "thresholdCallDifferenceVersusPrior"> & {
  sameSizeShortlist: Shortlists; cappedMaeDifferenceBoundsPp: Record<string, [number, number]>;
  companies: { issuerId: string; securityId: string; name: string; weight: number; price: number;
    observed: number | null; forecasts: Record<string, number> }[];
};
type Score = OutcomeIdentity & { scope: string; forecastSha256: string; marketInputManifestSha256: string;
  commonFrozenComparison: Comparison;
  recoveredHealthComparison?: HealthScore;
  growthScenarioComparison?: GrowthScenarioProof & WiderComparison;
  incrementalMarginComparison?: IncrementalMarginProof & WiderComparison;
  companyErrorAttribution?: CompanyErrorAttribution;
  companyIndustryErrors?: IndustryErrors;
  operatingEarningsReadout?: EarningsReadout;
  eraCalibration?: EraCalibrationScore;
  largestCompanyComparison?: LargestCompanyScore;
  companyRanking?: RankingReadout;
  calledTargetAccuracy?: CalledTargetAccuracy;
  matchedIssuerErrors?: IssuerOutcome[];
  forwardStyleComparison?: { comparisons: Record<string, { equalSizeShortlists?: { formation: Shortlists } }>;
    methodCoverage?: { comparisons: Record<string, { counts: Record<string, number> }> } } };
type Scored = { cohort: string; report: Score };
type ForecastPreflight = Pick<OutcomeIdentity, "formation" | "terminal" | "horizon"> & {
  terminalCloseUtc: string;
  healthyCompanies: number;
  methods: string[];
  marketCaptureInputs: Record<string, string>;
  growthScenarioComparison: GrowthScenarioProof;
  incrementalMarginComparison: IncrementalMarginProof;
  companyErrorAttribution: Pick<CompanyErrorAttribution, "registrationSha256" | "challengerRegistrationSha256">;
  companyIndustryErrors: IndustryErrorProof;
  eraCalibration?: EraCalibrationProof;
  largestCompanyComparison?: LargestCompanyProof;
  companyRanking?: RankingReadout;
  calledTargetAccuracy?: CalledTargetAccuracy;
  shortlistGainReadout: Pick<GainCapture, "registrationSha256">;
  forwardStyles: { methodCoverage: { forecastCalls: Record<string, { eligible: number; cappedCalls: number; anyMethodCalls: number }> } };
};

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const decisionRegistration = readFileSync(outcomeResearchFile("forward-decision-registration"));
const decisionRegistrationSha256 = sha256(decisionRegistration);
const decision = JSON.parse(decisionRegistration.toString("utf8")) as { candidate: string; priorModel: string;
  priceControls: string[]; primaryCapitalizationUsd: number; sensitivityCapitalizationUsd: number };

function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function verifyTrial(receiptName: string, report: TrialCoverage, registration: string, forecast: string, eligible?: number) {
  const receipt = read<{ registrationSha256: string; objects: Record<string, string> }>(outcomeResearchFile(receiptName));
  assert.equal(registration, receipt.registrationSha256);
  assert.equal(forecast, receipt.objects["forecasts.json"]);
  assert.ok(Number.isSafeInteger(report.eligibleCompanies) && report.eligibleCompanies > 0);
  if (eligible !== undefined) assert.equal(report.eligibleCompanies, eligible);
  assert.ok(Number.isSafeInteger(report.changedForecasts) && report.changedForecasts >= 0 &&
    report.changedForecasts <= report.eligibleCompanies);
}

function verifyGrowthScenarios(report: GrowthScenarioProof, eligible?: number) {
  verifyTrial("growth-scenarios-receipt", report, report.growthScenarioRegistrationSha256,
    report.growthScenarioForecastSha256, eligible);
}

function verifyIncrementalMargins(report: IncrementalMarginProof, eligible?: number) {
  verifyTrial("incremental-margin-receipt", report, report.incrementalMarginRegistrationSha256,
    report.incrementalMarginForecastSha256, eligible);
}

function verifyAttribution(report: ForecastPreflight["companyErrorAttribution"]) {
  const digest = sha256(readFileSync(outcomeResearchFile("company-error-attribution-registration")));
  assert.equal(report.registrationSha256, digest);
  const supplement = sha256(readFileSync(outcomeResearchFile("challenger-error-attribution-registration")));
  assert.equal(report.challengerRegistrationSha256, supplement);
}

function verifyGainCapture(report: ForecastPreflight["shortlistGainReadout"] | undefined) {
  const digest = sha256(readFileSync(outcomeResearchFile("shortlist-gain-readout-registration")));
  assert.equal(report?.registrationSha256, digest);
}

function verifyEraCalibration(formation: string, proof: EraCalibrationProof | undefined, eligible: number) {
  const freeze = read<{ registrationSha256: string; forecastSha256: string; cohorts: Record<string, { eligible: number }> }>(
    outcomeResearchFile("era-calibration-freeze"));
  assert.ok(proof && freeze.cohorts[formation]);
  assert.equal(proof.registrationSha256, freeze.registrationSha256);
  assert.equal(proof.forecastSha256, freeze.forecastSha256);
  assert.equal(proof.eligibleCompanies, eligible);
  assert.equal(proof.eligibleCompanies, freeze.cohorts[formation].eligible);
}

function verifyIndustryErrors(proof: IndustryErrorProof | undefined, eligible: number) {
  const receipt = read<{ registrationSha256: string; classificationSha256: string }>(outcomeResearchFile("company-industry-errors-receipt"));
  const recovery = read<{ forecastSha256: string }>(outcomeResearchFile("recover-balance-forward-registration"));
  assert.ok(proof);
  assert.equal(proof.registrationSha256, receipt.registrationSha256);
  assert.equal(proof.classificationSha256, receipt.classificationSha256);
  assert.equal(proof.healthForecastSha256, recovery.forecastSha256);
  assert.ok(Number.isInteger(proof.classifiedCompanies) && proof.classifiedCompanies >= 0 && proof.classifiedCompanies <= eligible);
}

function verifyLargestCompanies(proof: LargestCompanyProof | undefined, eligible: number) {
  const registration = readFileSync(outcomeResearchFile("largest-company-registration"));
  const rules = JSON.parse(registration.toString("utf8")) as { largestPerFormation: number };
  const recovery = read<{ forecastSha256: string }>(outcomeResearchFile("recover-balance-forward-registration"));
  assert.equal(proof?.registrationSha256, sha256(registration));
  assert.ok(proof);
  assert.equal(proof.healthForecastSha256, recovery.forecastSha256);
  assert.equal(proof.selectedSecurityIds.length, Math.min(eligible, rules.largestPerFormation));
  assert.equal(new Set(proof.selectedSecurityIds).size, proof.selectedSecurityIds.length);
}

function verifyCompanyRanking(reading: RankingReadout | undefined, identity: OutcomeIdentity,
  market?: Pick<Group, "matched" | "majorIndexWinners">) {
  assert.ok(reading, "Missing the registered company ranking readout.");
  const { comparison, ...proof } = reading;
  assert.deepEqual(proof, companyRankingProof(identity));
  if (!market) {
    assert.equal(comparison, undefined);
    return;
  }
  assert.ok(comparison);
  assert.equal(comparison.verified, market.matched);
  assert.equal(comparison.winners, market.majorIndexWinners ?? 0);
  assert.equal(comparison.pairs, comparison.winners * (comparison.verified - comparison.winners));
  assert.equal(comparison.dates.length, 1);
  const date = comparison.dates[0];
  assert.deepEqual([date.formation, date.terminal, date.eligible], [identity.formation, identity.terminal, proof.eligible]);
}

function summarizeCompanyRanking(trials: Scored[]) {
  const available = trials.flatMap(({ report }) => report.companyRanking?.comparison ?? []);
  if (!available.length) return undefined;
  const { methods } = trials.find(({ report }) => report.companyRanking?.comparison)!.report.companyRanking!;
  return { ...poolCompanyConcordance(available.flatMap(report => report.dates), methods),
    withoutLargest: poolCompanyConcordance(available.flatMap(report => report.withoutLargest.dates), methods) };
}

const average = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0) / numbers.length;

function poolThresholdDifferences(groups: Pick<Group, "thresholdCallDifferenceVersusPrior">[]): ThresholdDifference | undefined {
  const differences = groups.flatMap(group => group.thresholdCallDifferenceVersusPrior ?? []);
  if (differences.length !== groups.length) return undefined;
  return { extraKnownWinners: differences.reduce((sum, result) => sum + result.extraKnownWinners, 0),
    extraWinnerBounds: [differences.reduce((sum, result) => sum + result.extraWinnerBounds[0], 0),
      differences.reduce((sum, result) => sum + result.extraWinnerBounds[1], 0)] };
}

function pool(groups: Group[], method: string, key: "metrics" | "withoutLargest") {
  const matched = groups.flatMap(group => {
    const metrics = group[key]?.[method];
    return metrics ? [metrics] : [];
  });
  if (!matched.length) return null;
  return { formations: matched.length, maePp: average(matched.map(row => row.maePp)),
    rmsePp: Math.sqrt(average(matched.map(row => row.rmsePp ** 2))),
    signedErrorPp: average(matched.map(row => row.signedErrorPp)) };
}

function pairedBounds(groups: Group[], method: string) {
  const controls = [decision.candidate, ...decision.priceControls].filter(control => control !== method);
  return Object.fromEntries(controls.flatMap(control => {
    const bounds = groups.map(group => group.unresolvedOutcomeBounds?.methods[method]?.pairedLossDifferenceVsControls[control]);
    if (bounds.some(bound => !bound)) return [];
    const endpoints = (key: keyof Bounds) => ([0, 1] as const).map(i => {
      const values = bounds.map(bound => bound![key][i]);
      return values.some(value => value === null) ? null : average(values as number[]);
    });
    return [[control, { maePp: endpoints("maePp"), msePp2: endpoints("msePp2") }]];
  }));
}

function summarize(scored: Scored[], cap: number, select: (report: Score) => Comparison = report => report.commonFrozenComparison) {
  const sections = scored.map(({ report }) => select(report));
  const groups = sections.map(({ comparisons }) => comparisons[String(cap)]);
  assert.ok(groups.every(Boolean), "Missing a registered capitalization cut.");
  const methods = sections[0].methods.filter(method => sections.every(section => section.methods.includes(method)));
  assert.ok([decision.candidate, ...decision.priceControls].every(method => methods.includes(method)),
    "Missing a registered price comparison.");
  const matched = groups.reduce((total, group) => total + group.matched, 0);
  const eligible = groups.reduce((total, group) => total + group.eligible, 0);
  const majorWinners = groups.reduce((total, group) => total + (group.majorIndexWinners ?? 0), 0);
  const eachFormation = scored.map(({ cohort, report }, i) => ({ cohort, formation: report.formation,
    eligible: groups[i].eligible, matched: groups[i].matched,
    capitalCoverage: groups[i].matchedEligibleWeightShare ?? (groups[i].eligible ? 0 : null) }));
  const comparisons = Object.fromEntries(methods.map(method => {
    const calls = groups.reduce((total, group) => {
      const current = group.calls?.[method] ?? { hits: 0, resolved: 0,
        unresolved: group.unresolvedOutcomeBounds?.methods[method]?.unresolvedCalls ?? 0 };
      return { hits: total.hits + current.hits, resolved: total.resolved + current.resolved,
        unresolved: total.unresolved + current.unresolved };
    }, { hits: 0, resolved: 0, unresolved: 0 });
    return [method, { priceError: pool(groups, method, "metrics"),
      priceErrorWithoutLargestEachFormation: pool(groups, method, "withoutLargest"),
      priceErrorDifferenceBounds: method === decision.candidate || method === decision.priorModel ? pairedBounds(groups, method) : undefined,
      calls: { ...calls, observedPrecision: calls.resolved ? calls.hits / calls.resolved : null,
        observedRecall: majorWinners ? calls.hits / majorWinners : null } }];
  }));
  return { eligible, matched, majorWinners, observedWinnerBaseRate: matched ? majorWinners / matched : null,
    eachFormation, comparisons, thresholdCallDifferenceVersusPrior: poolThresholdDifferences(groups) };
}

function summarizeShortlists(shortlists: Shortlists[]) {
  const methods = Object.keys(shortlists[0].methods);
  const picksPerMethod = shortlists.reduce((total, group) => total + group.picksPerMethod, 0);
  return { picksPerMethod, methods: Object.fromEntries(methods.map(method => {
    const totals = shortlists.reduce((total, group) => {
      const current = group.methods[method];
      return { hits: total.hits + current.hits, unresolved: total.unresolved + current.unresolved,
        extraHitBounds: [total.extraHitBounds[0] + current.extraHitBounds[0], total.extraHitBounds[1] + current.extraHitBounds[1]] };
    }, { hits: 0, unresolved: 0, extraHitBounds: [0, 0] });
    const exact = shortlists.flatMap(group => {
      const bounds = exactShortlistSizeBounds(group, method, decision.candidate);
      return bounds ? [bounds] : [];
    });
    const winnerDifferenceBoundsVsSize = exact.length === shortlists.length
      ? ([0, 1] as const).map(i => exact.reduce((sum, bounds) => sum + bounds[i], 0)) as [number, number] : undefined;
    return [method, { ...totals, winnerDifferenceBoundsVsSize }];
  })) };
}

function summarizeOriginalRoster(trials: Scored[], cap: number) {
  const shortlists = trials.flatMap(({ report }) => report.forwardStyleComparison?.comparisons[String(cap)]?.equalSizeShortlists?.formation ?? []);
  return { ...summarize(trials, cap), sameSizeShortlist: shortlists.length === trials.length ? summarizeShortlists(shortlists) : undefined };
}

function summarizeLargestCompanies(trials: Scored[]) {
  const group = trials.map(({ report }) => report.largestCompanyComparison!);
  const eligible = group.reduce((sum, period) => sum + period.eligible, 0);
  const matched = group.reduce((sum, period) => sum + period.matched, 0);
  const priceBounds = Object.fromEntries(decision.priceControls.map(method => {
    const bounds = group.flatMap(period => period.cappedMaeDifferenceBoundsPp[method] ? [period.cappedMaeDifferenceBoundsPp[method]] : []);
    return [method, { maePp: bounds.length ? [average(bounds.map(bound => bound[0])), average(bounds.map(bound => bound[1]))] : [] }];
  }));
  const leadBounds = Object.fromEntries([decision.candidate, ...decision.priceControls.filter(method => method !== decision.priorModel)]
    .map(control => {
      const bounds = group.filter(period => period.companies.length)
        .map(period => companyMaeDifferenceBounds(period.companies, decision.priorModel, control));
      return [control, { maePp: bounds.length ? [average(bounds.map(bound => bound[0])), average(bounds.map(bound => bound[1]))] : [] }];
    }));
  return { eligible, matched, comparisons: Object.fromEntries([decision.candidate, ...decision.priceControls].map(method => [method, {
    priceError: pool(group, method, "metrics"),
    priceErrorDifferenceBounds: method === decision.candidate ? priceBounds : method === decision.priorModel ? leadBounds : undefined,
  }])), sameSizeShortlist: summarizeShortlists(group.map(period => period.sameSizeShortlist)),
  thresholdCallDifferenceVersusPrior: poolThresholdDifferences(group) };
}

function summarizeGainCapture(views: HealthComparison[]) {
  const measured = views.flatMap(view => {
    const gains = view.majorOutperformanceGainCapture;
    return gains && gains.unresolvedEligibleCapitalShare !== null ? [gains] : [];
  });
  if (!measured.length) return undefined;
  const observedEligibleGainsPp = average(measured.map(formation => formation.observedEligibleGainsPp));
  const methods = Object.fromEntries(Object.keys(measured[0].observedSelectedGainsPp).map(method => {
    const observedSelectedGainsPp = average(measured.map(formation => formation.observedSelectedGainsPp[method]));
    return [method, { observedSelectedGainsPp,
      shareOfObservedEligibleGains: observedEligibleGainsPp ? observedSelectedGainsPp / observedEligibleGainsPp : null,
      unresolvedSelectionCapitalShare: average(measured.map(formation => formation.unresolvedSelectionCapitalShare[method])) }];
  }));
  return { formations: measured.length, observedEligibleGainsPp,
    unresolvedEligibleCapitalShare: average(measured.map(formation => formation.unresolvedEligibleCapitalShare!)), methods };
}

function summarizeWiderTrial(trials: Scored[], cap: number, select: (report: Score) => WiderComparison, method: string) {
  const view = (report: Score) => select(report).views.recoveredHealth;
  const bounds = trials.map(({ report }) => view(report).comparisons[String(cap)]
    .unresolvedOutcomeBounds?.methods[method]?.pairedLossDifferenceVsControls[decision.candidate]?.maePp);
  const pairedMaeDifferenceVsCapped = bounds.every(bound => bound !== undefined)
    ? ([0, 1] as const).map(i => average(bounds.map(bound => bound![i]))) : null;
  return { ...summarize(trials, cap, view), pairedMaeDifferenceVsCapped,
    sameSizeShortlist: summarizeShortlists(trials.map(({ report }) => view(report).equalSizeShortlist)),
    majorOutperformanceGainCapture: summarizeGainCapture(trials.map(({ report }) => view(report))) };
}

function summarizeAttribution(trials: Scored[], view: "allMatched" | "withoutLargestEachFormation") {
  const panels = trials.flatMap(({ report }) => {
    const panel = report.companyErrorAttribution?.[view];
    return panel ? [panel] : [];
  });
  if (!panels.length) return null;
  const models = Object.fromEntries(Object.keys(panels[0].models).map(method => {
    const scores = panels.map(panel => panel.models[method]);
    const levelMsePp2 = average(scores.map(score => score.levelMsePp2));
    const centeredMsePp2 = average(scores.map(score => score.centeredMsePp2));
    return [method, { levelMsePp2, centeredMsePp2, centeredRmsePp: Math.sqrt(centeredMsePp2),
      totalRmsePp: Math.sqrt(levelMsePp2 + centeredMsePp2) }];
  }));
  return { formations: panels.length, matched: panels.reduce((count, panel) => count + panel.matched, 0), models };
}

function summarizeIndustryErrors(trials: Scored[]) {
  const scopes = trials.map(({ report }) => report.companyIndustryErrors!);
  const models = scopes.find(scope => scope.classified)?.models;
  const averageErrors = Object.fromEntries(Object.entries(models ?? {}).map(([method, metrics]) => [method,
    Object.fromEntries(Object.keys(metrics).map(key => {
      const values = scopes.flatMap(scope => {
        const value = scope.models[method]?.[key];
        return value === undefined || value === null ? [] : [value];
      });
      return [key.replace("MsePp2", "RmsePp"), values.length ? Math.sqrt(average(values)) : null];
    }))]));
  return { formations: scopes.filter(scope => scope.classified > 0).length,
    classified: scopes.reduce((sum, scope) => sum + scope.classified, 0),
    comparableIndustryPeers: scopes.reduce((sum, scope) => sum + scope.comparableIndustryPeers, 0), averageErrors };
}

function reviewWindow(report: Score, comparison: Comparison, cutoff: number, shortlist?: Shortlists): CompanyWindow {
  const group = comparison.comparisons[String(cutoff)];
  const candidate = group.metrics[decision.candidate];
  const priceDifference = Object.fromEntries(decision.priceControls.map(control => {
    const comparison = group.metrics[control];
    return [control, {
      observed: candidate && comparison ? candidate.maePp - comparison.maePp : undefined,
      bounds: group.unresolvedOutcomeBounds?.methods[decision.candidate]?.pairedLossDifferenceVsControls[control]?.maePp,
    }];
  }));
  return { fromAt: report.formation, throughAt: report.terminal, eligible: group.eligible, matched: group.matched,
    priceDifference, shortlistDifference: shortlistEffects(shortlist, decision.candidate) };
}

function readCohortDigests(values: string[], accepted: string[], option: "checkpoint" | "resume-checkpoint" | "score-receipt") {
  const digests = new Map<string, string>();
  for (const input of values) {
    const [cohort, digest, ...extra] = input.split("=");
    assert.ok(accepted.includes(cohort) && /^[a-f0-9]{64}$/.test(digest) && extra.length === 0,
      `Supply --${option} <registered-cohort>=<sha256> in the matching review mode.`);
    assert.ok(!digests.has(cohort), `Duplicate ${option} for ${cohort}.`);
    digests.set(cohort, digest);
  }
  return digests;
}

function verifyCalledTargetAccuracy(audit: CalledTargetAccuracy | undefined, identity: OutcomeIdentity, ranking: RankingReadout,
  scores?: { eligible: number; matched: number }) {
  assert.ok(audit, "Missing the registered shortlist target accuracy readout.");
  assert.equal(audit.registrationSha256, sha256(readFileSync(outcomeResearchFile("forward-called-target-accuracy-registration"))));
  assert.equal(audit.rosterRegistrationSha256, ranking.rosterRegistrationSha256);
  assert.equal(audit.workingForecast, companyHorizonModel(identity.horizon, decision));
  assert.equal(audit.eligible, ranking.eligible);
  assert.ok(Number.isSafeInteger(audit.selected) && audit.selected >= 0 && audit.selected <= audit.eligible);
  assert.equal(Boolean(audit.score), Boolean(scores));
  if (scores && audit.score) {
    const { calls, otherEligible } = audit.score;
    assert.equal(audit.score.horizon, identity.horizon);
    assert.equal(audit.score.workingForecast, audit.workingForecast);
    assert.equal(calls.eligible, audit.selected);
    assert.equal(calls.eligible + otherEligible.eligible, scores.eligible);
    assert.equal(calls.matched + otherEligible.matched, scores.matched);
    assert.ok(calls.verifiedTargetReached <= calls.matched && calls.verifiedMajorWinners <= calls.matched);
  }
}

async function verifyForecastInputs(cohort: string, identity: OutcomeIdentity, closeAt: string) {
  try {
    const { stdout } = await exec(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types", join(root, "scripts", "valuation-research-company-outcomes.ts"), cohort], {
      cwd: root, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, AMBER_RESEARCH_ARCHIVE_MODE: process.env.AMBER_RESEARCH_ARCHIVE_MODE ?? "offline" },
    });
    const report = JSON.parse(stdout) as ForecastPreflight;
    assert.deepEqual([report.formation, report.terminal, report.horizon, report.terminalCloseUtc],
      [identity.formation, identity.terminal, identity.horizon, closeAt]);
    assert.ok(Number.isSafeInteger(report.healthyCompanies) && report.healthyCompanies > 0 && report.methods.length > 0);
    assert.ok(report.marketCaptureInputs["prior-market.tar.gz"], "Missing the prior market evidence reference.");
    const methodCoverage = report.forwardStyles.methodCoverage.forecastCalls[String(decision.primaryCapitalizationUsd)];
    assert.ok(methodCoverage.eligible >= methodCoverage.anyMethodCalls && methodCoverage.anyMethodCalls >= methodCoverage.cappedCalls);
    verifyGrowthScenarios(report.growthScenarioComparison);
    verifyIncrementalMargins(report.incrementalMarginComparison, report.growthScenarioComparison.eligibleCompanies);
    verifyAttribution(report.companyErrorAttribution);
    verifyGainCapture(report.shortlistGainReadout);
    verifyLargestCompanies(report.largestCompanyComparison, report.growthScenarioComparison.eligibleCompanies);
    verifyCompanyRanking(report.companyRanking, identity);
    verifyCalledTargetAccuracy(report.calledTargetAccuracy, identity, report.companyRanking!);
    verifyIndustryErrors(report.companyIndustryErrors, report.growthScenarioComparison.eligibleCompanies);
    if (identity.horizon === 5) verifyEraCalibration(identity.formation, report.eraCalibration, report.growthScenarioComparison.eligibleCompanies);
    return { status: "verified" as const, healthyCompanies: report.healthyCompanies,
      methods: report.methods.length, marketCaptureInputs: report.marketCaptureInputs, methodCoverage,
      growthScenarios: report.growthScenarioComparison, incrementalMargins: report.incrementalMarginComparison,
      companyErrorAttribution: report.companyErrorAttribution, shortlistGainReadout: report.shortlistGainReadout,
      eraCalibration: report.eraCalibration, largestCompanyComparison: report.largestCompanyComparison,
      companyRanking: report.companyRanking, calledTargetAccuracy: report.calledTargetAccuracy,
      companyIndustryErrors: report.companyIndustryErrors };
  } catch (error) {
    process.exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    const reason = message.split("\n").find(line => /^\w*Error: /.test(line)) ?? message;
    return { status: "input-error" as const, reason };
  }
}

const { values } = parseArgs({ options: { rehearsal: { type: "boolean" }, checkpoint: { type: "string", multiple: true },
  collect: { type: "string" }, "resume-checkpoint": { type: "string", multiple: true },
  "archive-pending": { type: "boolean" }, "archive-scores": { type: "boolean" }, "archived-score": { type: "string" },
  "require-opening": { type: "boolean" },
  "score-receipt": { type: "string", multiple: true },
  "recovered-health": { type: "boolean" },
  "calendar-dependence": { type: "boolean" }, "verify-forecasts": { type: "boolean" }, summary: { type: "boolean" } } });

async function review() {
  const rehearsal = values.rehearsal ?? false;
  const horizonReadoutRegistrationSha256 = rehearsal ? undefined : verifyHorizonEvidenceRegistration();
  assert.ok(!values["recovered-health"] || rehearsal, "The wider comparison is already included in prospective reviews.");
  assert.ok(!values["verify-forecasts"] || !(rehearsal || values.checkpoint?.length || values["score-receipt"]?.length || values.collect),
    "Use --verify-forecasts by itself to check the registered forecast and capture inputs.");
  assert.ok(!values.collect || !rehearsal, "Use existing checkpoints for development rehearsals.");
  assert.ok(!values["resume-checkpoint"]?.length || values.collect, "Use --resume-checkpoint with --collect.");
  assert.ok(!values["archive-pending"] || values.collect, "Use --archive-pending with --collect.");
  assert.ok(!values["require-opening"] || values.collect, "Use --require-opening with --collect.");
  assert.ok(!values["archive-scores"] || values.collect || values.checkpoint?.length,
    "Use --archive-scores with --collect or --checkpoint.");
  const includeRecovered = !rehearsal || values["recovered-health"];
  const recoveryRegistrationPath = outcomeResearchFile("recover-balance-forward-registration");
  const recovery = includeRecovered ? read<{ cutoffUsd: number; forecastSha256: string; cohorts: Record<string, {
    originalHealthCompanies: number; recoveredHealthCompanies: number; formationRegistrationSha256: string;
    terminal: string; horizon: number; closeAt: string;
  }> }>(recoveryRegistrationPath) : undefined;
  const recoveryHash = recovery ? sha256(readFileSync(recoveryRegistrationPath)) : undefined;
  const breadthRules = rehearsal ? undefined : companyBreadthRegistration();
  const registeredBreadth = breadthRules ? read<ReturnType<typeof describeRegisteredCompanyBreadth>>(
    outcomeResearchFile("forward-company-breadth-receipt")) : undefined;
  if (registeredBreadth) {
    assert.equal(registeredBreadth.registrationSha256, breadthRules?.registrationSha256);
    assert.equal(registeredBreadth.rosterRegistrationSha256, recoveryHash);
    assert.equal(registeredBreadth.healthForecastSha256, recovery?.forecastSha256);
  }
  const names = outcomeCohorts.filter(cohort => !rehearsal || outcomeRehearsals[cohort]);
  const checkpoints = readCohortDigests(values.checkpoint ?? [], names, "checkpoint");
  const receipts = readCohortDigests(values["score-receipt"] ?? [], names, "score-receipt");
  const resumes = readCohortDigests(values["resume-checkpoint"] ?? [], names, "resume-checkpoint");
  assert.equal(new Set([...receipts.keys(), ...checkpoints.keys(), ...resumes.keys()]).size,
    receipts.size + checkpoints.size + resumes.size, "Choose one source per cohort.");
  const receiptOnly = receipts.size > 0 && checkpoints.size === 0 && !values.collect;
  const confirmationStore = process.env.AMBER_RESEARCH_AUTHORITATIVE_STORE;
  const authoritativeStore = receiptOnly ? undefined : confirmationStore;
  const ledgerPath = authoritativeStore ? resolve(authoritativeStore, "ledger.json") : null;
  const ledgerBytes = ledgerPath ? readFileSync(ledgerPath) : null;
  const historyPath = join(root, "research", "valuation", "history.json");
  const historyBytes = readFileSync(historyPath);
  const ledger = ledgerBytes ? JSON.parse(ledgerBytes.toString("utf8")) as CustodyLedger : null;
  const history = JSON.parse(historyBytes.toString("utf8")) as CustodyLedger;
  const assertCurrentCustody = () => {
    assert.ok(ledgerPath && ledgerBytes);
    assert.deepEqual(readFileSync(ledgerPath), ledgerBytes, "The authoritative ledger changed during this review. Rerun with the current ledger.");
    assert.deepEqual(readFileSync(historyPath), historyBytes, "The reservation history changed during this review. Rerun with the current history.");
  };
  const scored: Scored[] = [];
  const now = Date.now();
  const cohorts = [];
  for (const cohort of names) {
    const { identity, closeAt } = outcomeScope(cohort, rehearsal);
    const wider = recovery?.cohorts[identity.formation];
    if (registeredBreadth) {
      const registered = registeredBreadth.formations.find(row => row.cohort === cohort);
      assert.ok(registered && wider);
      assert.deepEqual([registered.fromAt, registered.throughAt, registered.horizon, registered.eligible],
        [identity.formation, identity.terminal, identity.horizon, wider.recoveredHealthCompanies]);
    }
    if (recovery) {
      assert.ok(wider);
      assert.equal(wider.formationRegistrationSha256, identity.formationRegistrationSha256);
      if (!rehearsal) assert.deepEqual([wider.terminal, wider.horizon, wider.closeAt], [identity.terminal, identity.horizon, closeAt]);
    }
    let checkpoint = checkpoints.get(cohort);
    const priorReceipt = receipts.get(cohort);
    const resumeDigest = resumes.get(cohort);
    const conflicts = ledger ? custody(history, ledger, { from: identity.formation, through: identity.terminal }) : null;
    const entry = { cohort, ...identity, closeAt, activeReservationConflicts: conflicts, checkpoint,
      forecastInputCheck: values["verify-forecasts"] ? await verifyForecastInputs(cohort, identity, closeAt) : undefined,
      recoveredHealthEligibility: wider ? { originalCompanies: wider.originalHealthCompanies,
        recoveredCompanies: wider.recoveredHealthCompanies } : undefined };
    const waiting = now <= Date.parse(closeAt) ? "waiting-for-close" : conflicts?.length ? "protected-window" : priorReceipt ? null
      : receiptOnly ? "awaiting-score-receipt" : !conflicts ? "missing-ledger" : null;
    if (waiting) {
      cohorts.push({ ...entry, status: waiting });
      if (checkpoint || priorReceipt || resumeDigest) process.exitCode = 1;
      continue;
    }
    if (!priorReceipt && !checkpoint && values.collect) {
      try {
        assertCurrentCustody();
        if (values["require-opening"]) {
          assert.ok(authoritativeStore);
          companyConfirmationOpening(authoritativeStore, cohort);
        }
        const captureRoot = resolve(values.collect);
        if (resumeDigest) {
          await resumeMarketCheckpoint(cohort, resumeDigest, captureRoot);
          assertCurrentCustody();
          Object.assign(entry, { resumedMarketCheckpointSha256: resumeDigest });
        }
        const collection = await collectOutcomeCheckpoint(captureRoot, cohort, identity, { archivePending: values["archive-pending"] });
        Object.assign(entry, { collection });
        if (collection.status === "waiting-for-public-sources") {
          cohorts.push({ ...entry, status: collection.status });
          continue;
        }
        checkpoint = entry.checkpoint = collection.checkpoint;
      } catch (error) {
        process.exitCode = 1;
        cohorts.push({ ...entry, status: "collection-error", reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }
    if (!checkpoint && !priorReceipt) {
      cohorts.push({ ...entry, status: "awaiting-checkpoint" });
      continue;
    }
    const scratch = priorReceipt ? undefined : mkdtempSync(join(tmpdir(), "amber-company-review-"));
    try {
      let score: Buffer;
      let firstConfirmationScoreSha256: string | undefined;
      if (priorReceipt) {
        const archived = await loadCompanyScore(priorReceipt, { cohort, rehearsal, decisionRegistrationSha256 });
        entry.checkpoint = archived.receipt.marketCheckpointSha256;
        score = archived.score;
        if (confirmationStore && archived.receipt.confirmationOpeningSha256) {
          firstConfirmationScoreSha256 = firstCompanyConfirmationScore(confirmationStore, cohort, archived.receipt.confirmationOpeningSha256);
        }
      } else {
        assert.ok(checkpoint && scratch);
        assertCurrentCustody();
        const packet = await restoreMarketCheckpoint(checkpoint, scratch, { cohort, rehearsal });
        assert.deepEqual(packet.identity, identity);
        const args = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
          join(root, "scripts", "valuation-research-company-outcomes.ts"), cohort, "--market", packet.evidenceDirectory];
        if (rehearsal) args.push("--rehearsal");
        if (values["recovered-health"]) args.push("--recovered-health");
        assertCurrentCustody();
        const { stdout } = await exec(process.execPath, args, { cwd: root, maxBuffer: 4 * 1024 * 1024 });
        assertCurrentCustody();
        score = Buffer.from(stdout);
      }
      const report = JSON.parse(score.toString("utf8")) as Score;
      for (const key of Object.keys(identity) as (keyof OutcomeIdentity)[]) assert.equal(report[key], identity[key]);
      assert.equal(report.scope, rehearsal ? "matured development rehearsal" : "frozen prospective outcome comparison");
      const recovered = report.recoveredHealthComparison;
      assert.equal(Boolean(recovered), Boolean(recovery), "Score uses a different health roster. Check --recovered-health with rehearsals.");
      if (recovery && wider) {
        assert.ok(recovered);
        assert.equal(recovered.registrationSha256, recoveryHash);
        assert.equal(recovered.forecastSha256, recovery.forecastSha256);
        assert.equal(recovered.capitalizationCutUsd, recovery.cutoffUsd);
        const cut = String(recovery.cutoffUsd);
        assert.equal(recovered.views.originalHealth.comparisons[cut].eligible, wider.originalHealthCompanies);
        assert.equal(recovered.views.recoveredHealth.comparisons[cut].eligible, wider.recoveredHealthCompanies);
      }
      if (!rehearsal) {
        const scenarios = report.growthScenarioComparison;
        const margins = report.incrementalMarginComparison;
        assert.ok(scenarios && margins && wider && recovery && recovered);
        verifyGrowthScenarios(scenarios, wider.recoveredHealthCompanies);
        verifyIncrementalMargins(margins, wider.recoveredHealthCompanies);
        assert.equal(scenarios.views.recoveredHealth.comparisons[String(recovery.cutoffUsd)].eligible, scenarios.eligibleCompanies);
        assert.equal(margins.views.recoveredHealth.comparisons[String(recovery.cutoffUsd)].eligible, margins.eligibleCompanies);
        assert.ok(report.companyErrorAttribution);
        verifyAttribution(report.companyErrorAttribution);
        verifyLargestCompanies(report.largestCompanyComparison, wider.recoveredHealthCompanies);
        verifyCompanyRanking(report.companyRanking, identity, recovered.views.recoveredHealth.comparisons[String(recovery.cutoffUsd)]);
        verifyIndustryErrors(report.companyIndustryErrors, wider.recoveredHealthCompanies);
        const largest = report.largestCompanyComparison!;
        assert.equal(largest.eligible, largest.selectedSecurityIds.length);
        assert.deepEqual(largest.companies.map(company => company.securityId), largest.selectedSecurityIds);
        assert.equal(largest.matched, largest.companies.filter(company => company.observed !== null).length);
        if (identity.horizon === 5) verifyEraCalibration(identity.formation, report.eraCalibration, wider.recoveredHealthCompanies);
        for (const view of [...Object.values(recovered.views), scenarios.views.recoveredHealth, margins.views.recoveredHealth]) {
          verifyGainCapture(view.majorOutperformanceGainCapture);
        }
      }
      const scoreSha256 = sha256(score);
      let scoreReceiptSha256 = priorReceipt;
      let confirmationOpening: Buffer | undefined;
      if (!rehearsal && !priorReceipt) {
        assert.ok(authoritativeStore);
        confirmationOpening = companyConfirmationOpening(authoritativeStore, cohort);
      }
      if (values["archive-scores"] && !priorReceipt) {
        assert.ok(checkpoint && ledgerBytes);
        const archived = await saveCompanyScore({ cohort, rehearsal, marketCheckpointSha256: checkpoint },
          { score, ledger: ledgerBytes, history: historyBytes, decisionRegistration, confirmationOpening });
        assert.equal(archived.receipt.scoreSha256, scoreSha256);
        scoreReceiptSha256 = archived.receiptSha256;
        if (!rehearsal) {
          assert.ok(authoritativeStore && archived.receipt.confirmationOpeningSha256);
          firstConfirmationScoreSha256 = recordFirstCompanyConfirmationScore(authoritativeStore, cohort,
            archived.receipt.confirmationOpeningSha256, archived.receiptSha256);
        }
        if (values.collect && !checkpoints.has(cohort)) retainCompanyScoreReceipt(resolve(values.collect, cohort), archived);
      }
      scored.push({ cohort, report });
      const earnings = report.operatingEarningsReadout;
      cohorts.push({ ...entry, status: "scored", scoreSha256, scoreReceiptSha256, firstConfirmationScoreSha256, forecastSha256: report.forecastSha256,
        marketInputManifestSha256: report.marketInputManifestSha256,
        calledTargetAccuracy: report.calledTargetAccuracy,
        companyErrorAttribution: report.companyErrorAttribution,
        companyIndustryErrors: report.companyIndustryErrors,
        eraCalibration: report.eraCalibration,
        largestCompanyComparison: report.largestCompanyComparison,
        operatingEarningsReadout: earnings ? { registrationSha256: earnings.registrationSha256,
          earningsForecastSha256: earnings.earningsForecastSha256, sourceManifestSha256: earnings.sourceManifestSha256,
          capitalizationCuts: earnings.capitalizationCuts } : undefined,
        methodCoverage: report.forwardStyleComparison?.methodCoverage?.comparisons[String(decision.primaryCapitalizationUsd)]?.counts,
        sameSizeShortlist: report.forwardStyleComparison?.comparisons[String(decision.primaryCapitalizationUsd)]
          ?.equalSizeShortlists?.formation,
        recoveredHealthShortlists: recovered ? Object.fromEntries(healthViews.map(view =>
          [view, recovered.views[view].equalSizeShortlist])) : undefined });
    } catch (error) {
      process.exitCode = 1;
      cohorts.push({ ...entry, status: "evidence-error", reason: error instanceof Error ? error.message : String(error) });
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
  const horizons = Object.fromEntries([...Map.groupBy(scored, ({ report }) => report.horizon)].map(([horizon, trials]) => [
    horizon, { workingModel: companyHorizonModel(horizon, decision), formationCount: trials.length, capitalizationCuts: Object.fromEntries(
      [decision.primaryCapitalizationUsd, decision.sensitivityCapitalizationUsd].map(cap => [cap, summarizeOriginalRoster(trials, cap)])),
    largestCompanyComparison: rehearsal ? undefined : summarizeLargestCompanies(trials),
    companyRanking: summarizeCompanyRanking(trials),
    uniqueIssuerAccuracy: breadthRules ? summarizeIssuerAccuracy(trials.map(({ report }) => report.matchedIssuerErrors!),
      breadthRules.methods) : undefined,
    companyIndustryErrors: rehearsal ? undefined : summarizeIndustryErrors(trials),
    recoveredHealthComparison: recovery ? { capitalizationCutUsd: recovery.cutoffUsd,
      views: Object.fromEntries(healthViews.map(view => [view, {
        ...summarize(trials, recovery.cutoffUsd, report => report.recoveredHealthComparison!.views[view]),
        sameSizeShortlist: summarizeShortlists(trials.map(({ report }) => report.recoveredHealthComparison!.views[view].equalSizeShortlist)),
        majorOutperformanceGainCapture: summarizeGainCapture(trials.map(({ report }) => report.recoveredHealthComparison!.views[view])),
      }])) } : undefined,
    growthScenarioComparison: !rehearsal && recovery ? summarizeWiderTrial(trials, recovery.cutoffUsd,
      report => report.growthScenarioComparison!, "issuerGrowthScenarios") : undefined,
    incrementalMarginComparison: !rehearsal && recovery ? summarizeWiderTrial(trials, recovery.cutoffUsd,
      report => report.incrementalMarginComparison!, "incrementalMarginCapped") : undefined,
    companyErrorAttribution: !rehearsal && recovery ? { capitalizationCutUsd: recovery.cutoffUsd,
      allMatched: summarizeAttribution(trials, "allMatched"),
      withoutLargestEachFormation: summarizeAttribution(trials, "withoutLargestEachFormation") } : undefined },
  ]));
  const calendarDependence = !rehearsal || values["calendar-dependence"] ? Object.fromEntries(
    [...Map.groupBy(cohorts, row => row.horizon)].map(([horizon, registered]) => {
      const schedule = registered.map(row => ({ fromAt: row.formation, throughAt: row.terminal }));
      const results = scored.filter(({ report }) => report.horizon === horizon).map(({ report }) => report);
      const cap = decision.primaryCapitalizationUsd;
      const original = results.map(report => reviewWindow(report, report.commonFrozenComparison, cap,
        report.forwardStyleComparison?.comparisons[String(cap)]?.equalSizeShortlists?.formation));
      return [horizon, {
        original: describeCompanyWindows(schedule, original),
        expanded: recovery ? Object.fromEntries(healthViews.map(view => [view, describeCompanyWindows(schedule,
          results.map(report => {
            const section = report.recoveredHealthComparison!.views[view];
            return reviewWindow(report, section, recovery.cutoffUsd, section.equalSizeShortlist);
          }))])) : undefined,
      }];
    })) : undefined;
  return { scope: rehearsal ? "development rehearsals" : "registered forward comparisons", cohorts, horizons,
    registeredThresholdComparison: { candidate: decision.candidate, priorModel: decision.priorModel },
    registeredBreadth,
    fiveYearChallengerDecision: rehearsal ? undefined : reviewCompanyFiveYearChallengers(cohorts, horizons[5], decision.candidate),
    horizonReadoutRegistrationSha256,
    horizonEvidence: rehearsal ? undefined : summarizeHorizonEvidence(cohorts, horizons, decision.candidate),
    calendarDependence,
    overlap: "Windows can share companies and market years. Each scored formation has equal weight within its horizon." };
}

if (values["archived-score"] !== undefined) {
  assert.deepEqual(Object.keys(values), ["archived-score"], "Use --archived-score by itself to read a retained score.");
  const { score } = await loadCompanyScore(values["archived-score"]);
  process.stdout.write(score);
} else {
  const report = await review();
  process.stdout.write(values.summary ? formatCompanyOutcomeReview(report, decision) : JSON.stringify(report, null, 2) + "\n");
}
