/** Describe the registered price and stock-discovery comparisons without changing promotion rules. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { outcomeCohorts, outcomeResearchFile, outcomeScope } from "./valuation-research-company-outcome-cohorts.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

const fixedPaths = ["fixed8", "fixed10"] as const;
const size = "marketCapitalization";
type Range = readonly (number | null)[];
export type ShortlistMethod = { hits: number; unresolved?: number; extraHitBounds: readonly number[];
  winnerDifferenceBoundsVsSize?: readonly [number, number] };
type Shortlist = { picksPerMethod: number; methods: Record<string, ShortlistMethod> };
type PriceComparison = { priceError: { formations?: number } | null;
  priceErrorDifferenceBounds?: Record<string, { maePp: Range }> };
type Roster = { comparisons: Record<string, PriceComparison>; sameSizeShortlist?: Shortlist };
type Horizon = { workingModel: string; recoveredHealthComparison?: { views: Record<string, Roster> }; largestCompanyComparison?: Roster };
type Cohort = { horizon: number; status: string };

export function verifyHorizonEvidenceRegistration() {
  const raw = readFileSync(outcomeResearchFile("company-horizon-readout-registration"));
  const registered = JSON.parse(raw.toString("utf8")) as { schemaVersion: number; registeredAtUtc: string;
    inputs: Record<string, string> };
  assert.equal(registered.schemaVersion, 1);
  const timestamp = Date.parse(registered.registeredAtUtc);
  assert.ok(outcomeCohorts.every(cohort => timestamp < Date.parse(outcomeScope(cohort, false).closeAt)),
    "The horizon readout must be registered before every close.");
  for (const [name, digest] of Object.entries(registered.inputs)) {
    assert.match(name, /^fair-value-[a-z0-9-]+\.json$/);
    const path = outcomeResearchFile(name.slice("fair-value-".length, -".json".length));
    assert.equal(sha256(readFileSync(path)), digest, `The horizon readout input changed: ${name}.`);
  }
  return sha256(raw);
}

export function exactShortlistSizeBounds(shortlist: Shortlist, model: string, candidate: string) {
  const working = shortlist.methods[model], sizeRanking = shortlist.methods[size];
  if (!working || !sizeRanking) return undefined;
  if (working.winnerDifferenceBoundsVsSize) return working.winnerDifferenceBoundsVsSize;
  if (model === candidate && sizeRanking.extraHitBounds.length === 2) {
    return [-sizeRanking.extraHitBounds[1], -sizeRanking.extraHitBounds[0]] as const;
  }
  if (working.unresolved === 0 && sizeRanking.unresolved === 0) {
    const difference = working.hits - sizeRanking.hits;
    return [difference, difference] as const;
  }
}

function direction(bounds: Range | undefined) {
  const [lower, upper] = bounds ?? [];
  if (bounds?.length !== 2 || typeof lower !== "number" || typeof upper !== "number" ||
      !Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper) return "unavailable";
  const tolerance = 1e-12;
  if (upper < -tolerance) return "lower";
  if (lower > tolerance) return "higher";
  if (Math.abs(lower) <= tolerance && Math.abs(upper) <= tolerance) return "tied";
  return "inconclusive";
}

function priceEvidence(horizon: Horizon, formations: number) {
  const model = horizon.workingModel;
  const rosters = [horizon.recoveredHealthComparison?.views.recoveredHealth, horizon.largestCompanyComparison];
  const comparisons = fixedPaths.map(control => rosters.map(roster => {
    const forecast = roster?.comparisons[model];
    const reference = roster?.comparisons[control];
    if (forecast?.priceError?.formations !== formations || reference?.priceError?.formations !== formations) return "unavailable";
    return direction(forecast.priceErrorDifferenceBounds?.[control]?.maePp);
  }));
  const summary = Object.fromEntries(fixedPaths.map((control, i) => [control,
    { widerRoster: comparisons[i][0], largestCompanies: comparisons[i][1] }]));
  const results = comparisons.flat();
  const leadingControls = fixedPaths.filter((_, i) => comparisons[i].every(result => result === "higher"));
  const status = results.every(result => result === "lower") ? "company-forecast-led"
    : leadingControls.length ? "fixed-path-led" : results.includes("unavailable") ? "insufficient-evidence"
    : results.every(result => result === "tied") ? "tied"
    : results.includes("inconclusive") ? "inconclusive" : "mixed";
  return { status, comparisons: summary, leadingControls };
}

function selectionEvidence(horizon: Horizon, candidate: string) {
  const shortlist = horizon.recoveredHealthComparison?.views.recoveredHealth?.sameSizeShortlist;
  if (!shortlist) return { status: "insufficient-evidence" };
  if (!shortlist.picksPerMethod) return { status: "no-picks" };
  const bounds = exactShortlistSizeBounds(shortlist, horizon.workingModel, candidate);
  const verdict = direction(bounds);
  const status = verdict === "higher" ? "company-ranking-led" : verdict === "lower" ? "size-ranking-led"
    : verdict === "unavailable" ? "insufficient-evidence" : verdict;
  return { status, picksPerMethod: shortlist.picksPerMethod, winnerDifferenceBoundsVsSize: bounds };
}

export function summarizeHorizonEvidence(cohorts: readonly Cohort[], horizons: Record<string, Horizon>, candidate: string) {
  const entries = Map.groupBy(cohorts, cohort => cohort.horizon);
  return Object.fromEntries([...entries].map(([years, schedule]) => {
    const horizon = horizons[years];
    const scored = schedule.filter(cohort => cohort.status === "scored").length;
    return [years, { scored, registered: schedule.length, ...(horizon && scored === schedule.length
      ? { status: "evaluated" as const, price: priceEvidence(horizon, scored), shortlist: selectionEvidence(horizon, candidate) }
      : { status: "awaiting-outcomes" as const }) }] as const;
  }));
}
