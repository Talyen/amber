import assert from "node:assert/strict";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { readPublicFormationSummary } from "./valuation-research-public-formation-summary.ts";
import { cashConversionRegistration, verifyPublicCashConversionPin } from "./valuation-research-cash-conversion.ts";
import { profitabilityRegistration, verifiedPublicProfitabilityFormation, verifyPublicProfitabilityPin, type ProfitabilityForecast,
  type PublicProfitabilityFormation } from "./valuation-research-public-profitability.ts";
import {
  currentCheckpoints, type CheckpointEvidence, type CheckpointHorizon,
} from "./valuation-research-checkpoint.ts";
import { reviewMaturedCohorts, type ReviewReceipt } from "./valuation-research-public-matured-review.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import type { PortfolioSelection } from "./valuation-research-portfolio.ts";
import { prospectiveQuarter, readProspectiveCalendar, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import { reviewProspectiveForecasts, type ForecastRow } from "./valuation-research-prospective.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts, type PublicEntryAttempt } from "./valuation-research-public-shadow-entry-merge.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";
import { publicActualCoverageNames, publicActualCoveragePolicy, publicEqualWeightPolicy, publicIncumbentRankingPolicy,
  publicRankWeightedPortfolios, publicRankWeightPolicy, publicShadowPortfolios, type PublicActualCoverage,
  type PublicIncumbentComparisons, type PublicRankPair, type PublicRankWeightedPortfolios } from "./valuation-research-public-portfolio-controls.ts";

const defaultCalendar = "research/valuation/prospective-calendar.json";
const horizonList = [1, 3, 5, 7] as const;
const firstArchive = "prospective-public-live-2026q4";
const forecastStep = ["decision", "steps", "forecast"];
const publicArchiveName = (name: string) => name === firstArchive || /^prospective-quarterly-live-\d{4}q[1-4]$/.test(name);
type EntryRow = PublicEntryAttempt["entries"][number];
type RosterScope = ReturnType<typeof loadPublicShadowRegistration>["roster"]["largeCap"];
type PublicEngines = { incumbent: string; checkout: string; legacy: string };
type FrozenLedger = { rows: ProfitabilityForecast[]; pairedRankingsByGroup: Record<string, PublicRankPair>;
  equalWeightControlsByGroup?: Record<string, PortfolioSelection>;
  matchedIncumbentByGroup?: PublicIncumbentComparisons;
  actualCoverageByGroup?: PublicActualCoverage;
  rankWeightedPortfolios?: PublicRankWeightedPortfolios;
  profitabilityFormation?: PublicProfitabilityFormation;
  freeze: { frozenAt: string; shadowRegistrationSha256: string; entry: ProspectiveQuarter["entry"];
    engineSha256: PublicEngines;
    neutralRankingRegistrationSha256?: string; equalWeightRegistrationSha256?: string;
    incumbentRankingRegistrationSha256?: string; actualCoverageRegistrationSha256?: string;
    rankWeightRegistrationSha256?: string; quarter?: string; receiptSha256?: Record<string, string>; largeCap?: RosterScope } };

function parsed<T>(bytes: Buffer) {
  return JSON.parse(bytes.toString("utf8")) as T;
}

function read<T>(path: string) {
  return parsed<T>(readFileSync(path));
}

function writeAtomic(file: string, bytes: Buffer | string) {
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true });
  const temp = mkdtempSync(join(parent, ".pending-"));
  try {
    const staged = join(temp, "artifact");
    writeFileSync(staged, bytes, { flag: "wx" });
    linkSync(staged, file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function calendarFrom(file: string) {
  const registered = readProspectiveCalendar(read(defaultCalendar));
  const bytes = readFileSync(file);
  const calendar = readProspectiveCalendar(parsed(bytes));
  assert.deepEqual(calendar.sessionsBetween(registered.from, registered.through),
    registered.sessionsBetween(registered.from, registered.through), "An extension must preserve every registered exchange session.");
  return { calendar, calendarBytes: bytes, calendarSha256: sha256(bytes) };
}

export function bindPublicShadowOutcomes(frozen: Omit<FrozenLedger, "freeze">,
  reconciled: { portfolios: PublicEntryAttempt["portfolios"]; entries: EntryRow[] }, quarter: ProspectiveQuarter,
  grouping: string[], incumbentPolicy?: ReturnType<typeof publicIncumbentRankingPolicy>,
  actualPolicy?: ReturnType<typeof publicActualCoveragePolicy>, rankWeightPolicy?: ReturnType<typeof publicRankWeightPolicy>,
  profitabilityPolicy?: ReturnType<typeof verifyPublicProfitabilityPin>) {
  assert.equal(Boolean(frozen.matchedIncumbentByGroup), Boolean(incumbentPolicy));
  assert.equal(Boolean(frozen.actualCoverageByGroup), Boolean(actualPolicy));
  const basePortfolios = publicShadowPortfolios(frozen.pairedRankingsByGroup, grouping, frozen.equalWeightControlsByGroup,
    incumbentPolicy && frozen.matchedIncumbentByGroup
      ? { comparisons: frozen.matchedIncumbentByGroup, rows: frozen.rows, rules: incumbentPolicy } : undefined,
    actualPolicy && frozen.actualCoverageByGroup
      ? { rankings: frozen.actualCoverageByGroup, rows: frozen.rows, rules: actualPolicy } : undefined);
  assert.deepEqual(frozen.rankWeightedPortfolios, rankWeightPolicy ? publicRankWeightedPortfolios(basePortfolios, frozen.rows, rankWeightPolicy) : undefined);
  const profitability = verifiedPublicProfitabilityFormation(frozen.rows, quarter.decision, profitabilityPolicy, frozen.profitabilityFormation);
  const portfolios = { ...basePortfolios, ...profitability?.portfolios };
  assert.deepEqual(portfolios, reconciled.portfolios, "Execution must preserve the originally selected positions and weights.");
  const baseComparisons = Object.fromEntries(grouping.map((group) => [group, {
    candidate: `${group}-shareholder-irr`, reference: `${group}-cash-yield`,
    ...(frozen.equalWeightControlsByGroup ? { equalWeight: `${group}-eligible-equal-weight` } : {}),
    ...(incumbentPolicy ? { matchedIncumbent: { checkout: `${group}-matched-shareholder-irr`,
      incumbent: `${group}-matched-incumbent-shareholder-irr` } } : {}),
  }]));
  const intended = new Set(Object.values(portfolios).flatMap(({ intended }) => intended.map(({ securityId }) => securityId)));
  const byId = new Map(reconciled.entries.map((row) => [row.securityId, row]));
  assert.equal(byId.size, reconciled.entries.length);
  assert.equal(byId.size, intended.size);
  assert.ok([...intended].every((securityId) => byId.has(securityId)));
  const forecasts = frozen.rows;
  const uniqueForecasts = new Set(forecasts.map(({ securityId }) => securityId));
  assert.equal(uniqueForecasts.size, forecasts.length);
  assert.ok([...intended].every((securityId) => uniqueForecasts.has(securityId)));
  const entries: EntryRow[] = forecasts.map(({ securityId, ticker }) => {
    const observed = byId.get(securityId);
    if (observed) {
      assert.equal(observed.entryDate, quarter.entry.date);
      assert.equal(observed.ticker, ticker);
      return observed;
    }
    return { securityId, ticker, entryDate: quarter.entry.date, status: "unresolved", price: null,
      quoteDate: null, reason: "outside-frozen-paired-portfolios", source: null };
  });
  return { forecasts, portfolios, entries, portfolioComparisons: { ...baseComparisons, ...profitability?.comparisons },
    ...(actualPolicy ? { actualCoverageComparisons: Object.fromEntries(actualPolicy.groups.map((group) =>
      [group, publicActualCoverageNames(group)])) } : {}),
    ...(frozen.rankWeightedPortfolios ? { rankWeightedPortfolios: frozen.rankWeightedPortfolios } : {}) };
}

export function loadFormation(archive: string, entryHash: string, calendar: ReturnType<typeof readProspectiveCalendar>,
  entryEvidence?: Buffer, rehearsalObservedAt?: number) {
  assert.match(entryHash, /^[a-f0-9]{64}$/);
  const scope = loadPublicShadowRegistration(calendar, archive);
  const folder = join(archive, ...forecastStep);
  const decisionBytes = readFileSync(join(folder, "decision-forecast-ledger.json"));
  const proof = read<{ forecastLedgerSha256: string; decision: ProspectiveQuarter["decision"]; frozenAt: string;
    equalWeightRegistrationSha256?: string; incumbentRankingRegistrationSha256?: string; actualCoverageRegistrationSha256?: string;
    rankWeightRegistrationSha256?: string; receiptSha256?: Record<string, string>; largeCap?: RosterScope }>(
    join(folder, "decision-forecast-intake.json"));
  const decisionHash = sha256(decisionBytes);
  assert.equal(decisionHash, proof.forecastLedgerSha256);
  const frozen = parsed<FrozenLedger>(decisionBytes);
  const quarter = { id: `public-shadow-${scope.quarter}`, decision: proof.decision, entry: frozen.freeze.entry };
  assert.equal(quarter.decision.date, scope.decision.date);
  assert.equal(quarter.entry.date, scope.entry.date);
  assert.equal(Date.parse(quarter.decision.closeAt), Date.parse(scope.decision.closeAt));
  assert.equal(Date.parse(quarter.entry.closeAt), Date.parse(scope.entry.closeAt));
  if (scope.quarterly) assert.equal(frozen.freeze.quarter, scope.quarter);
  assert.equal(frozen.freeze.frozenAt, proof.frozenAt);
  assert.ok(Date.parse(proof.frozenAt) > Date.parse(quarter.decision.closeAt) &&
    Date.parse(proof.frozenAt) < Date.parse(quarter.entry.closeAt));
  assert.equal(frozen.freeze.shadowRegistrationSha256, sha256(scope.primaryBytes));
  assert.deepEqual(proof.largeCap, scope.roster.largeCap);
  assert.deepEqual(frozen.freeze.largeCap, scope.roster.largeCap);
  // A pre-formation source rehearsal can predate the registration of a later diagnostic.
  const predatesRegistration = (file: string) => rehearsalObservedAt !== undefined
    && rehearsalObservedAt < Date.parse(quarter.decision.closeAt)
    && frozen.freeze.receiptSha256?.[file] === undefined && proof.receiptSha256?.[file] === undefined
    && rehearsalObservedAt < Date.parse(read<{ registeredAt: string }>(join("research", "valuation", file)).registeredAt);
  const cashConversionPin = predatesRegistration(cashConversionRegistration) ? undefined
    : verifyPublicCashConversionPin(quarter.decision, frozen.freeze.receiptSha256, proof.receiptSha256);
  const profitabilityPolicy = predatesRegistration(profitabilityRegistration) ? undefined
    : verifyPublicProfitabilityPin(quarter.decision, frozen.freeze.receiptSha256, proof.receiptSha256);
  assert.ok(frozen.rows.every((row) => Boolean(row.cashConversionBasis) === Boolean(cashConversionPin &&
    row.fundamentalAnchor && (row.incumbent.route === "operating" || row.checkout.route === "operating"))),
  "The frozen cash-conversion diagnostic must cover every operating row with a comparable filing anchor.");
  const grouping = [...scope.registration.comparison.grouping];
  if (scope.quarterly) assert.ok(frozen.freeze.neutralRankingRegistrationSha256, "The quarterly freeze requires its registered secondary rankings.");
  if (frozen.freeze.neutralRankingRegistrationSha256 !== undefined) {
    const policy = scope.neutralPolicy();
    assert.equal(frozen.freeze.neutralRankingRegistrationSha256, policy.registrationSha256);
    grouping.push(...policy.groups);
  }
  assert.equal(frozen.freeze.equalWeightRegistrationSha256, proof.equalWeightRegistrationSha256);
  assert.equal(Boolean(frozen.equalWeightControlsByGroup), Boolean(proof.equalWeightRegistrationSha256));
  if (proof.equalWeightRegistrationSha256) assert.equal(proof.equalWeightRegistrationSha256, publicEqualWeightPolicy(quarter.decision.closeAt));
  assert.equal(frozen.freeze.incumbentRankingRegistrationSha256, proof.incumbentRankingRegistrationSha256);
  const incumbentPolicy = proof.incumbentRankingRegistrationSha256 ? publicIncumbentRankingPolicy(quarter.decision.closeAt) : undefined;
  assert.equal(proof.incumbentRankingRegistrationSha256, incumbentPolicy?.registrationSha256);
  assert.equal(frozen.freeze.actualCoverageRegistrationSha256, proof.actualCoverageRegistrationSha256);
  const actualPolicy = proof.actualCoverageRegistrationSha256 ? publicActualCoveragePolicy(quarter.decision.closeAt) : undefined;
  assert.equal(proof.actualCoverageRegistrationSha256, actualPolicy?.registrationSha256);
  assert.equal(frozen.freeze.rankWeightRegistrationSha256, proof.rankWeightRegistrationSha256);
  const rankWeightPolicy = proof.rankWeightRegistrationSha256 ? publicRankWeightPolicy(quarter.decision.closeAt) : undefined;
  assert.equal(proof.rankWeightRegistrationSha256, rankWeightPolicy?.registrationSha256);
  const entryBytes = entryEvidence ?? readFileSync(join(archive, "entry", "reconciled", entryHash + ".json"));
  assert.equal(sha256(entryBytes), entryHash);
  const stored = parsed<ReturnType<typeof mergePublicEntryAttempts>>(entryBytes);
  assert.ok(stored.sourceAttemptSha256.length);
  const wanted = new Set(stored.sourceAttemptSha256);
  const attempts = readPublicShadowEntryAttempts(join(archive, "entry"), decisionHash, wanted);
  assert.equal(new Set(attempts.map(({ sha256 }) => sha256)).size, wanted.size,
    "A reconciled entry revision requires all its original attempts.");
  const merged = mergePublicEntryAttempts(attempts);
  const originalSequence = { ...merged, sourceAttemptSha256: stored.sourceAttemptSha256 };
  assert.equal(sha256(encode(originalSequence)), entryHash, "The reconciled entry must reproduce from the archived attempts.");
  assert.equal(merged.decisionLedgerSha256, decisionHash);
  assert.deepEqual(merged.decision, quarter.decision);
  assert.deepEqual(merged.entry, quarter.entry);
  return { quarter, decisionManifestSha256: decisionHash, entrySha256: entryHash,
    ...bindPublicShadowOutcomes(frozen, merged, quarter, grouping, incumbentPolicy, actualPolicy, rankWeightPolicy, profitabilityPolicy) };
}

function objectArchive(root: string) {
  function objectPath(hash: string) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    return join(root, "checkpoints", "objects", hash);
  }
  function findRetainedRaw(hash: string) {
    const path = objectPath(hash);
    const bytes = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(path + ".gz"));
    assert.equal(sha256(bytes), hash);
    return bytes;
  }
  return { findRetainedRaw };
}

function series(root: string, entryHash: string, horizon: CheckpointHorizon) {
  const folder = join(root, "checkpoints", entryHash, String(horizon));
  const receipts = existsSync(folder) ? readdirSync(folder).filter((name) => /^after-(?:root|[a-f0-9]{64})\.json$/.test(name))
    .map((name) => {
      const receipt = read<ReviewReceipt>(join(folder, name));
      assert.equal(name, `after-${receipt.supersedes?.sha256 ?? "root"}.json`);
      return receipt;
    }) : [];
  assert.ok(receipts.every(({ result, entrySha256 }) => result.horizon === horizon && entrySha256 === entryHash));
  return { folder, receipts, head: currentCheckpoints(receipts).get(horizon) };
}

function publicReviewPolicy() {
  return read<{ baselineReview: { minimumMaturedCohortsPerTarget: number; reviewWithinDays: number;
    absoluteCoverageDropTolerancePctPoints: number } }>("research/valuation/prospective-registration.json").baselineReview;
}

function publicForecastDrift(rows: ForecastRow[], tolerance: number, decisionDate: string) {
  const review = reviewProspectiveForecasts(rows, tolerance, decisionDate);
  const shares = Map.groupBy(rows, ({ fundamentalAnchor }) =>
    fundamentalAnchor === null ? "no-comparable-period" : fundamentalAnchor.shares === null ? "share-basis-unreconciled" : "reconciled");
  const returnFields = new Set(["publishedReturnBasis", "publishedReturnField"]);
  const counts = Map.groupBy(review.differences.flatMap(({ changes }) => changes), (change) => change);
  const summarize = ({ value, publishedReturn, shareholderReturn, routes, lenses, withholding }: typeof review.incumbent) =>
    ({ valuation: value, publishedReturn, shareholderIrr: shareholderReturn, routes, lenses, withholding });
  return {
    roster: review.roster, quote: review.quote, statementFreshness: review.statementFreshness, sizes: review.sizes,
    shareReconciliation: Object.fromEntries([...shares].map(([status, members]) => [status, members.length])),
    incumbent: summarize(review.incumbent), checkout: summarize(review.checkout),
    valuationCoverageDropPctPoints: review.coverageDropPctPoints.value,
    publishedReturnCoverageDropPctPoints: review.coverageDropPctPoints.publishedReturn,
    shareholderIrrCoverageDropPctPoints: review.coverageDropPctPoints.shareholderReturn,
    changedReturnBasis: review.differences.filter(({ changes }) => changes.some((change) => returnFields.has(change))).length,
    changedSecurities: review.changedSecurities,
    modelInputAndOutputChanges: Object.fromEntries([...counts].map(([field, changes]) => [field, changes.length])),
    largestFairValueMovements: review.differences.filter(({ afterMinusBeforeFairValuePerShare }) =>
      afterMinusBeforeFairValuePerShare !== null && afterMinusBeforeFairValuePerShare !== 0).slice(0, 10),
    investigate: review.investigate,
  };
}

export function publicShadowMonitor(root: string, schedule: ReturnType<typeof calendarFrom>, now: number) {
  const baselineReview = publicReviewPolicy();
  assert.ok(Number.isFinite(baselineReview.absoluteCoverageDropTolerancePctPoints) && baselineReview.absoluteCoverageDropTolerancePctPoints > 0);
  const cohorts: Parameters<typeof reviewMaturedCohorts>[0]["cohorts"] = [];
  const formations = [];
  const archiveIssues = [];
  for (const name of readdirSync(root).filter(publicArchiveName).sort()) {
    const archive = join(root, name);
    const folder = join(archive, ...forecastStep);
    try {
      const proofFile = join(folder, "decision-forecast-intake.json");
      if (name !== firstArchive && !existsSync(join(archive, publicShadowQuarterRegistrationFile))) {
        assert.ok(!existsSync(proofFile), "A recurring freeze requires its quarter registration.");
        formations.push({ archive: name, status: "unregistered" });
        continue;
      }
      const scope = loadPublicShadowRegistration(schedule.calendar, archive);
      assert.equal(name, scope.quarterly ? `prospective-quarterly-live-${scope.quarter}` : firstArchive);
      const quarter = { id: `public-shadow-${scope.quarter}`, decision: scope.decision, entry: scope.entry };
      if (!existsSync(proofFile)) {
        formations.push({ archive: name, quarter: quarter.id, decision: quarter.decision, entry: quarter.entry,
          ...(scope.roster.largeCap ? { largeCap: scope.roster.largeCap } : {}),
          status: Date.parse(quarter.entry.closeAt) <= now ? "missing-freeze" : "awaiting-freeze" });
        continue;
      }
      const proof = read<{ decision: ProspectiveQuarter["decision"]; forecastLedgerSha256: string; frozenAt: string;
        engineSha256: PublicEngines; shadowRegistrationSha256: string; receiptSha256?: Record<string, string>; largeCap?: RosterScope }>(proofFile);
      const bytes = readFileSync(join(folder, "decision-forecast-ledger.json"));
      const digest = sha256(bytes);
      assert.equal(proof.forecastLedgerSha256, digest);
      const frozen = parsed<FrozenLedger>(bytes);
      assert.deepEqual(proof.decision, quarter.decision);
      assert.deepEqual(frozen.freeze.entry, quarter.entry);
      assert.equal(frozen.freeze.frozenAt, proof.frozenAt);
      assert.equal(proof.shadowRegistrationSha256, sha256(scope.primaryBytes));
      assert.equal(frozen.freeze.shadowRegistrationSha256, proof.shadowRegistrationSha256);
      assert.deepEqual(proof.largeCap, scope.roster.largeCap);
      assert.deepEqual(frozen.freeze.largeCap, scope.roster.largeCap);
      assert.ok(Date.parse(proof.frozenAt) <= now && Date.parse(proof.frozenAt) > Date.parse(quarter.decision.closeAt) &&
        Date.parse(proof.frozenAt) < Date.parse(quarter.entry.closeAt), "The freeze is outside its decision clock.");
      assert.deepEqual(frozen.freeze.engineSha256, proof.engineSha256);
      const { checkout: model, incumbent: prior } = proof.engineSha256;
      assert.match(model, /^[a-f0-9]{64}$/);
      assert.match(prior, /^[a-f0-9]{64}$/);
      assert.ok(frozen.rows.length);
      const profitability = verifiedPublicProfitabilityFormation(frozen.rows, quarter.decision,
        verifyPublicProfitabilityPin(quarter.decision, frozen.freeze.receiptSha256, proof.receiptSha256), frozen.profitabilityFormation);
      const profitabilityStatus = profitability ? { profitabilityCoverage: profitability.coverage,
        profitabilityPortfolios: Object.keys(profitability.portfolios).length } : {};
      const drift = publicForecastDrift(frozen.rows, baselineReview.absoluteCoverageDropTolerancePctPoints, quarter.decision.date);
      assert.equal(frozen.freeze.receiptSha256?.["financial-report.json"], proof.receiptSha256?.["financial-report.json"]);
      const formationCoverage = readPublicFormationSummary(archive, quarter.decision, proof.receiptSha256,
        frozen.rows, frozen.pairedRankingsByGroup, scope.registration.comparison.minimumDistinctPairedIssuers);
      const attempts = Date.parse(quarter.entry.closeAt) <= now ? readPublicShadowEntryAttempts(join(archive, "entry"), digest) : [];
      const largeCap = scope.roster.largeCap ? { largeCap: scope.roster.largeCap } : {};
      const cohort = { quarter, digest, model, prior, investigateDrift: drift.investigate,
        ...(scope.roster.largeCap?.status === "included" ? { rosterDefinition: "public-six-fund" as const } : {}) };
      if (!attempts.length) {
        cohorts.push({ ...cohort, checkpoints: [] });
        formations.push({ archive: name, quarter: quarter.id, status: "awaiting-entry-evidence", drift, formationCoverage, ...largeCap, ...profitabilityStatus });
        continue;
      }
      const merged = mergePublicEntryAttempts(attempts);
      const entryBytes = Buffer.from(encode(merged));
      const entrySha256 = sha256(entryBytes);
      const formation = loadFormation(archive, entrySha256, schedule.calendar, entryBytes);
      const objects = objectArchive(archive);
      const checkpoints = horizonList.flatMap((horizon) => series(archive, entrySha256, horizon).receipts)
        .filter(({ recordedAt }) => {
          assert.ok(Number.isFinite(Date.parse(recordedAt)), "An archived checkpoint needs its original observation clock.");
          return Date.parse(recordedAt) <= now;
        });
      for (const receipt of checkpoints) {
        assert.equal(receipt.quarter, quarter.id);
        assert.equal(receipt.decisionManifestSha256, digest);
        const evidence = parsed<CheckpointEvidence>(objects.findRetainedRaw(receipt.evidenceSha256));
        assert.equal(evidence.quarter, quarter.id);
        assert.equal(evidence.decisionManifestSha256, digest);
        assert.equal(evidence.entrySha256, entrySha256);
        assert.equal(evidence.horizon, receipt.result.horizon);
        assert.equal(evidence.observedAt, receipt.result.observedAt);
      }
      const issuerBySecurity = new Map(formation.forecasts.map(({ securityId, issuerId }) => [securityId, issuerId]));
      const rankingIssuerIds = Object.fromEntries(Object.entries(formation.portfolios).map(([strategy, { intended }]) =>
        [strategy, [...new Set(intended.flatMap(({ securityId }) => issuerBySecurity.get(securityId) ?? []))]]));
      cohorts.push({ ...cohort, checkpoints, rankingIssuerIds });
      const checkpointRoot = join(archive, "checkpoints");
      const olderEntryCheckpointSeries = existsSync(checkpointRoot) ? readdirSync(checkpointRoot)
        .filter((entryHash) => entryHash !== entrySha256 && /^[a-f0-9]{64}$/.test(entryHash)).length : 0;
      formations.push({ archive: name, quarter: quarter.id, status: "entry-evidence-archived", drift, formationCoverage, ...largeCap, ...profitabilityStatus,
        entrySha256, entryStates: merged.entryStates, conflicts: merged.conflicts.length, olderEntryCheckpointSeries });
    } catch (error) {
      archiveIssues.push({ archive: name, issue: (error as Error).message });
    }
  }
  return { schemaVersion: 1, calendarSha256: schedule.calendarSha256,
    ...reviewMaturedCohorts({ cohorts, calendar: schedule.calendar, now,
      minimumMaturedCohorts: baselineReview.minimumMaturedCohortsPerTarget }),
    formations, archiveIssues };
}

export function publicShadowQuarterlyReviewPlan(root: string, schedule: ReturnType<typeof calendarFrom>, now: number) {
  const { reviewWithinDays } = publicReviewPolicy();
  assert.ok(Number.isSafeInteger(reviewWithinDays) && reviewWithinDays > 0);
  const archiveIssues: { archive: string; issue: string }[] = [];
  const windows = readdirSync(root).filter(publicArchiveName).flatMap((name) => {
    const archive = join(root, name);
    const recurring = name !== firstArchive;
    const quarterId = recurring ? name.slice(-6) : "2026q4";
    const path = join(root, "public-shadow-quarterly-reviews", quarterId + ".json");
    let quarter: Pick<ProspectiveQuarter, "decision" | "entry">;
    try {
      quarter = recurring ? prospectiveQuarter(schedule.calendar, quarterId) : loadPublicShadowRegistration(schedule.calendar, archive);
    } catch (error) {
      if (!(error instanceof Error) || !/Exchange schedule does not cover|No scheduled session through/.test(error.message)) {
        archiveIssues.push({ archive: name, issue: (error as Error).message });
      }
      return [];
    }
    const entry = Date.parse(quarter.entry.closeAt);
    const deadline = Date.parse(quarter.decision.closeAt) + reviewWithinDays * 86_400_000;
    const start = entry + Math.max(0, Math.floor((deadline - entry) / 2));
    return [{ quarter: quarterId, path, reviewOpensAt: new Date(start).toISOString(), reviewDueAt: new Date(deadline).toISOString(),
      due: now >= start, afterDeadline: now > deadline }];
  }).sort((left, right) => right.reviewOpensAt.localeCompare(left.reviewOpensAt));
  const pending = windows.filter(({ path }) => !existsSync(path));
  const next = pending.find(({ due }) => due);
  const latestArchived = windows.find(({ due }) => due);
  return { status: next ? "ready-for-quarterly-review" as const : "waiting-for-quarterly-review" as const, next, pending, archiveIssues,
    ...(latestArchived && existsSync(latestArchived.path) ? { latestArchived } : {}) };
}

type QuarterlyReview = ReturnType<typeof publicShadowMonitor> & {
  reviewQuarter: string; reviewOpensAt: string; reviewDueAt: string; afterDeadline: boolean; supersedes?: string;
  hostedInputsSha256?: string;
};

function reviewEvidenceHash({ reviewedAt: _reviewedAt, reviewQuarter, reviewOpensAt: _opens, reviewDueAt: _due, afterDeadline: _late,
  supersedes: _supersedes, ...evidence }: QuarterlyReview) {
  return sha256(encode({ reviewQuarter, ...evidence }));
}

function quarterlyReviewHead(path: string, revisions: string, quarter: string) {
  const revisionNames = new Set(existsSync(revisions) ? readdirSync(revisions).filter((file) => /^after-[a-f0-9]{64}\.json$/.test(file)) : []);
  let bytes = readFileSync(path);
  let current = parsed<QuarterlyReview>(bytes);
  assert.equal(current.reviewQuarter, quarter);
  let sha = sha256(bytes);
  while (revisionNames.delete(`after-${sha}.json`)) {
    bytes = readFileSync(join(revisions, `after-${sha}.json`));
    current = parsed<QuarterlyReview>(bytes);
    assert.equal(current.reviewQuarter, quarter);
    assert.equal(current.supersedes, sha);
    sha = sha256(bytes);
  }
  assert.equal(revisionNames.size, 0, "A quarterly review revision is disconnected from its original.");
  return { sha, current };
}

export function runPublicShadowQuarterlyReview(root: string, schedule: ReturnType<typeof calendarFrom>,
  now: number, planOnly: boolean, hostedInputsSha256?: string) {
  const plan = publicShadowQuarterlyReviewPlan(root, schedule, now);
  const target = plan.next ?? plan.latestArchived;
  if (planOnly || !target) return plan;
  const { quarter, path, reviewOpensAt, reviewDueAt, afterDeadline } = target;
  const report = publicShadowMonitor(root, schedule, now);
  const evidence = { ...report, reviewQuarter: quarter, reviewOpensAt, reviewDueAt, afterDeadline,
    ...(hostedInputsSha256 ? { hostedInputsSha256 } : {}) };
  const revisions = join(dirname(path), quarter + "-revisions");
  const head = existsSync(path) ? quarterlyReviewHead(path, revisions, quarter) : null;
  if (head && reviewEvidenceHash(head.current) === reviewEvidenceHash(evidence)) {
    return { status: "quarterly-review-current" as const, quarter, path, archiveIssues: report.archiveIssues.length };
  }
  const output = head ? join(revisions, `after-${head.sha}.json`) : path;
  try {
    writeAtomic(output, encode({ ...evidence, ...(head ? { supersedes: head.sha } : {}) }));
  } catch (error) {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return { status: "quarterly-review-already-archived" as const, quarter, path: output };
  }
  return { status: head ? "quarterly-review-revised" as const : "quarterly-review-archived" as const, quarter, path: output, afterDeadline,
    formations: report.formations.length, checkpointCohorts: report.cohortStatus.length, archiveIssues: report.archiveIssues.length };
}

