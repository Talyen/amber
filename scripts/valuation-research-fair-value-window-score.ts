import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { scoreFutureFairValue, type FairValueObservation } from "./valuation-research-future-fair-value.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import type { CorporateAction, VerifiedQuote } from "./valuation-research-wealth.ts";

// The source qualification producer must compare the prices to the source bytes.
// This scorer checks the pinned packet and those objects, but does not parse the
// source formats or independently establish that the prices appear in them.
const shaPattern = /^[0-9a-f]{64}$/;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type SourcePin = { sha256: string };
type Window = { formationDate: string; formationManifestSha256: string; terminalDate: string; terminalReportPeriod: string;
  forecastSha256: string; sources: { formation: SourcePin; formationCheck?: SourcePin; officialFormationClose?: SourcePin;
    terminal: [SourcePin, SourcePin]; officialTerminalClose?: SourcePin } };
type Registration = { schemaVersion: number; historySha256: string; actionEvidence: { receipt: string; receiptSha256: string;
  objectSha256: string; from: string; through: string }; cohorts: Record<string, Window> };
type Estimates = (number | null)[][];
type Forecast = { role: string; formation: string; formationSha256: string; horizons: number[];
  roster: { securityId: string; issuerId: string; marketCap: number; formationClose: number }[];
  variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: Estimates }[]; marketAnchoredEstimates: Estimates };
type WealthRow = { securityId: string; terminalClassCorroborated?: boolean; reason?: string | null;
  fromDecision?: { status: string; entry: VerifiedQuote; actions: CorporateAction[]; endQuotes: Record<string, VerifiedQuote> } };
export type Mark = { securityId: string; formationClose: number; terminalClose: number;
  formationCheckSha256?: string; formationExchangeSha256?: string;
  formationSourceSha256: string; terminalSourceSha256: string; terminalCheckSha256: string };
type Marks = { schemaVersion: number; scope: string; formationDate: string; terminalDate: string;
  forecastSha256: string; registrationSha256: string; terminalReportPeriod: string; rows: Mark[] };
const asFairValues = ([three, five, seven]: Estimates[number]) => ({ 3: three, 5: five, 7: seven });

function verifiedOriginalPath(wealth: WealthRow | undefined, securityId: string) {
  const path = wealth?.fromDecision;
  return wealth?.terminalClassCorroborated && !wealth.reason && path?.status === "filled" &&
    path.entry.session === "2020-06-30" && path.endQuotes[securityId]?.session === "2025-06-30" ? path : null;
}

function shareBasisForWindow(path: NonNullable<WealthRow["fromDecision"]>, securityId: string, formation: string, terminal: string) {
  // An earlier exit ends the original security path before this formation.
  if (path.actions.some((action) => action.type === "exit" && action.session <= formation && action.securityId === securityId)) {
    return { factor: null, reason: "original-class-exited-before-formation", split: false };
  }
  const actions = path.actions.filter((action) => action.session > formation && action.session <= terminal);
  if (actions.some((action) => action.type !== "split" && action.type !== "dividend")) {
    return { factor: null, reason: "in-window-exit-or-distribution", split: false };
  }
  if (actions.some((action) => action.securityId !== securityId)) {
    return { factor: null, reason: "in-window-action-class-mismatch", split: false };
  }
  const splits = actions.filter((action) => action.type === "split");
  if (splits.some((action) => !action.source?.trim() || !Number.isFinite(action.newPerOld) || action.newPerOld <= 0) ||
      new Set(splits.map((action) => action.session)).size !== splits.length) {
    return { factor: null, reason: "invalid-split-proof", split: false };
  }
  const factor = splits.reduce((value, action) => value * action.newPerOld, 1);
  return Number.isFinite(factor) && factor > 0 ? { factor, reason: "qualified-action-path", split: splits.length > 0 } :
    { factor: null, reason: "invalid-adjusted-price", split: false };
}

/** Assess a wholly covered window using the verified June 2020 to June 2025 action archive alone. */
export function archivedPriceActionBasis(wealth: WealthRow | undefined, securityId: string, formation: string, terminal: string) {
  assert.ok(formation >= "2020-06-30" && terminal <= "2025-06-30" && formation < terminal,
    "The June 2020 action archive must cover the full interval.");
  const path = verifiedOriginalPath(wealth, securityId);
  return path ? shareBasisForWindow(path, securityId, formation, terminal) :
    { factor: null, reason: "missing-original-action-path", split: false };
}

/** Use only dated actions within the interval; withholding a missing proof is not a zero price. */
export function comparablePrice(row: Forecast["roster"][number], wealth: WealthRow | undefined, mark: Mark | undefined,
  formation: string, terminal: string, hasSource: (digest: string) => boolean) {
  if (!mark) return { price: null, reason: "missing-qualified-market", split: false };
  assert.equal(mark.securityId, row.securityId, "A price mark must match the frozen security class.");
  const path = verifiedOriginalPath(wealth, row.securityId);
  if (!path) {
    return { price: null, reason: "missing-original-action-path", split: false };
  }
  if (!Number.isFinite(mark.formationClose) || mark.formationClose <= 0 ||
      !Number.isFinite(mark.terminalClose) || mark.terminalClose <= 0 ||
      Math.abs(mark.formationClose - row.formationClose) > 1e-7) {
    return { price: null, reason: "formation-or-terminal-price-mismatch", split: false };
  }
  const sources = [mark.formationSourceSha256, mark.terminalSourceSha256, mark.terminalCheckSha256,
    ...[mark.formationCheckSha256, mark.formationExchangeSha256].filter((value) => value !== undefined)];
  assert.ok(sources.every((value) => typeof value === "string" && shaPattern.test(value)), "Invalid source digest.");
  assert.notEqual(mark.terminalSourceSha256, mark.terminalCheckSha256, "Terminal evidence must have two distinct source objects.");
  if (!sources.every(hasSource)) return { price: null, reason: "missing-source-object", split: false };
  const basis = shareBasisForWindow(path, row.securityId, formation, terminal);
  if (basis.factor === null) return { price: null, reason: basis.reason, split: false };
  const price = mark.terminalClose * basis.factor;
  if (!Number.isFinite(price) || price <= 0) return { price: null, reason: "invalid-adjusted-price", split: false };
  return { price, reason: "observed", split: basis.split };
}

function summarize(sample: FairValueObservation[]) {
  const result = scoreFutureFairValue(sample).find((row) => row.horizon === 3)!;
  const [coverage] = result.formations;
  if (!coverage) return { eligibleIssuers: 0, observedIssuers: 0, matchedIssuers: 0, observedCapShare: null,
    matchedCapShare: null, incumbentMaePp: null, flatPriceMaePp: null, anchoredMaePp: null };
  const observed = sample.filter((row) => row.observed[3] !== null);
  return { eligibleIssuers: coverage.eligible, observedIssuers: observed.length, matchedIssuers: coverage.paired,
    observedCapShare: observed.reduce((sum, row) => sum + row.marketCap, 0) / coverage.eligibleMarketCap,
    matchedCapShare: coverage.matchedMarketCap / coverage.eligibleMarketCap,
    incumbentMaePp: result.incumbentMaePp, flatPriceMaePp: result.unchangedPriceMaePp, anchoredMaePp: result.candidateMaePp };
}

export function readQualifiedThreeYear(forecastPath: string, evidencePath: string, marksPath: string, marksSha: string,
  sourceDirectory: string, expandedJune2022 = false) {
  const research = new URL("../research/valuation/", import.meta.url);
  const forecastBytes = readFileSync(forecastPath);
  const forecast = JSON.parse(forecastBytes.toString("utf8")) as Forecast;
  const formation = forecast.formation.slice(0, 10);
  assert.ok(!expandedJune2022 || formation === "2022-06-30", "The expanded formation is available for June 2022.");
  let registry = "fair-value-cross-formation-registration.json";
  if (formation === "2022-06-30") {
    registry = expandedJune2022 ? "fair-value-june-2022-expanded-price-registration.json" : "fair-value-june-2022-price-registration.json";
  }
  const registrationBytes = readFileSync(new URL(registry, research));
  const registration = JSON.parse(registrationBytes.toString("utf8")) as Registration;
  assert.equal(registration.schemaVersion, 1);
  assert.equal(sha256(readFileSync(new URL("history.json", research))), registration.historySha256, "Research custody inventory changed.");
  const window = Object.values(registration.cohorts).find(({ formationDate }) => formationDate === formation);
  assert.ok(window && forecast.role === "development-fair-value-forecast-freeze", "Unsupported development formation.");
  assert.equal(sha256(forecastBytes), window.forecastSha256, "Forecast packet changed.");
  assert.equal(forecast.formationSha256, window.formationManifestSha256, "Formation manifest changed.");
  assert.ok(formation >= registration.actionEvidence.from && window.terminalDate <= registration.actionEvidence.through,
    "The archived verified action path does not cover the price window.");
  assert.deepEqual(forecast.horizons, [3, 5, 7]);
  assert.equal(forecast.marketAnchoredEstimates.length, forecast.roster.length);
  const receiptBytes = readFileSync(new URL(registration.actionEvidence.receipt, research));
  assert.equal(sha256(receiptBytes), registration.actionEvidence.receiptSha256, "Action receipt changed.");
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as
    { decisionManifestSha256: string; archives: { evidence: { objectSha256: string; rawSha256: string } } };
  const archived = readFileSync(evidencePath);
  assert.equal(receipt.archives.evidence.objectSha256, registration.actionEvidence.objectSha256);
  assert.equal(sha256(archived), receipt.archives.evidence.objectSha256, "Unexpected archived action object.");
  const evidenceBytes = gunzipSync(archived);
  assert.equal(sha256(evidenceBytes), receipt.archives.evidence.rawSha256);
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { decisionManifestSha256: string; rows: WealthRow[] };
  assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
  const bySecurity = new Map(evidence.rows.map((row) => [row.securityId, row]));
  assert.equal(bySecurity.size, evidence.rows.length);
  assert.match(marksSha, shaPattern);
  const markBytes = readFileSync(marksPath);
  assert.equal(sha256(markBytes), marksSha, "Qualified marks packet changed.");
  const marks = JSON.parse(markBytes.toString("utf8")) as Marks;
  assert.equal(marks.schemaVersion, 1);
  assert.equal(marks.scope, "development-qualified-price-marks");
  assert.equal(marks.formationDate, formation);
  assert.equal(marks.terminalDate, window.terminalDate);
  assert.equal(marks.terminalReportPeriod, window.terminalReportPeriod);
  assert.equal(marks.forecastSha256, window.forecastSha256);
  assert.equal(marks.registrationSha256, sha256(registrationBytes));
  const alternativeSources = new Set([window.sources.terminal[1].sha256, window.sources.officialTerminalClose?.sha256]);
  const roster = new Set(forecast.roster.map(({ securityId }) => securityId));
  for (const row of marks.rows) {
    assert.ok(roster.has(row.securityId) && row.formationSourceSha256 === window.sources.formation.sha256 &&
      row.formationCheckSha256 === window.sources.formationCheck?.sha256 &&
      (!row.formationExchangeSha256 || row.formationExchangeSha256 === window.sources.officialFormationClose?.sha256) &&
      row.terminalSourceSha256 === window.sources.terminal[0].sha256 && alternativeSources.has(row.terminalCheckSha256),
    "Qualified marks must cite the registered sources and frozen security roster.");
  }
  const byMark = new Map(marks.rows.map((row) => [row.securityId, row]));
  assert.equal(byMark.size, marks.rows.length, "Duplicate qualified market security.");
  const cache = new Map<string, boolean>();
  const hasSource = (digest: string) => {
    if (!cache.has(digest)) {
      const file = join(sourceDirectory, digest);
      if (!existsSync(file)) cache.set(digest, false);
      else {
        assert.equal(sha256(readFileSync(file)), digest, "Qualified source object changed.");
        cache.set(digest, true);
      }
    }
    return cache.get(digest)!;
  };
  const baselines = forecast.variants.filter(({ growthOffsetPp, marginOffsetPp }) => growthOffsetPp === 0 && marginOffsetPp === 0);
  assert.equal(baselines.length, 1);
  assert.equal(baselines[0].estimates.length, forecast.roster.length);
  const dispositions: Record<string, number> = {};
  let adjustedSplits = 0;
  const observations: (FairValueObservation & { securityId: string })[] = forecast.roster.map((row, index) => {
    const result = comparablePrice(row, bySecurity.get(row.securityId), byMark.get(row.securityId), formation, window.terminalDate, hasSource);
    dispositions[result.reason] = (dispositions[result.reason] ?? 0) + 1;
    if (result.split) adjustedSplits++;
    return { ...row, formation, profitableOperator: true, observed: { 3: result.price },
      incumbent: asFairValues(baselines[0].estimates[index]), candidate: asFairValues(forecast.marketAnchoredEstimates[index]) };
  });
  return { formation, through: window.terminalDate, forecastSha256: window.forecastSha256, marksSha256: marksSha,
    evidenceSha256: receipt.archives.evidence.rawSha256, adjustedSplits, dispositions, observations };
}

export function run(forecastPath: string, evidencePath: string, marksPath: string, marksSha: string, sourceDirectory: string,
  includeBounds = false) {
  const { observations, ...evidence } = readQualifiedThreeYear(forecastPath, evidencePath, marksPath, marksSha, sourceDirectory);
  return { role: "development-qualified-three-year-price-only", ...evidence,
    overall: summarize(observations), atLeast100B: summarize(observations.filter((row) => row.marketCap >= 100_000_000_000)),
    ...(includeBounds ? { missingPriceBounds: { overall: boundFairValueErrorDifferences(observations, 3),
      atLeast100B: boundFairValueErrorDifferences(observations.filter((row) => row.marketCap >= 100_000_000_000), 3) } } : {}),
    limitation: "Single explored development formation; packet author must verify marks against both referenced sources; no independent validation." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [forecastPath, evidencePath, marksPath, marksSha, sourceDirectory, option, ...extra] = process.argv.slice(2);
  assert.ok(forecastPath && evidencePath && marksPath && marksSha && sourceDirectory && !extra.length &&
    (option === undefined || option === "--bounds"),
  "Supply fixed forecast, action evidence object, qualified marks, marks SHA-256, and source object directory, optionally followed by --bounds.");
  console.log(JSON.stringify(run(forecastPath, evidencePath, marksPath, marksSha, sourceDirectory, option === "--bounds"), null, 2));
}
