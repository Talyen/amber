import type { describeRegisteredCompanyBreadth, summarizeIssuerAccuracy } from "./valuation-research-company-breadth.ts";
import type { poolCompanyConcordance } from "./valuation-research-company-concordance.ts";
import type { reviewCompanyFiveYearChallengers } from "./valuation-research-challenger-gates.ts";
import { exactShortlistSizeBounds, type ShortlistMethod, type summarizeHorizonEvidence } from "./valuation-research-company-horizon-evidence.ts";

type Range = readonly (number | null)[];
type PriceScore = { priceError: { maePp: number } | null;
  priceErrorDifferenceBounds?: Record<string, { maePp: Range }> };
type Shortlist = { picksPerMethod: number; methods: Record<string, ShortlistMethod> };
type Coverage = { eligible: number; matched: number; comparisons: Record<string, PriceScore>;
  thresholdCallDifferenceVersusPrior?: { extraWinnerBounds: Range }; sameSizeShortlist?: Shortlist };
type TargetAccuracyScores = {
  eligible: number; matched: number; verifiedTargetReached: number; verifiedMajorWinners: number;
  errors: Partial<Record<string, { maePp: number }>>;
};
export type CalledTargetAccuracy = {
  registrationSha256: string; rosterRegistrationSha256: string; workingForecast: string; eligible: number; selected: number;
  score?: { horizon: number; workingForecast: string; calls: TargetAccuracyScores; otherEligible: TargetAccuracyScores };
};
type Review = {
  scope: string;
  cohorts: readonly { cohort: string; horizon: number; closeAt: string; status: string; reason?: string;
    forecastInputCheck?: { status: string }; calledTargetAccuracy?: CalledTargetAccuracy; scoreReceiptSha256?: string; firstConfirmationScoreSha256?: string;
    collection?: { partialCheckpoint?: string } | { checkpoint: string } }[];
  horizons: Record<string, { capitalizationCuts: Record<string, Coverage>;
    recoveredHealthComparison?: { capitalizationCutUsd: number; views: Record<string, Coverage> };
    largestCompanyComparison?: Coverage; companyRanking?: ReturnType<typeof poolCompanyConcordance>;
    uniqueIssuerAccuracy?: ReturnType<typeof summarizeIssuerAccuracy> }>;
  registeredBreadth?: ReturnType<typeof describeRegisteredCompanyBreadth>;
  calendarDependence?: Record<string, { original: { maximumDisjointRegisteredWindows: number;
    maximumDisjointMatchedWindows: number } }>;
  fiveYearChallengerDecision?: ReturnType<typeof reviewCompanyFiveYearChallengers>;
  horizonEvidence?: ReturnType<typeof summarizeHorizonEvidence>;
};
type Rules = { candidate: string; priorModel: string; priceControls: string[]; primaryCapitalizationUsd: number;
  sensitivityCapitalizationUsd: number };

const modelLabels: Record<string, string> = { equalBlendCappedAt40Pct: "Capped blend", upsideProtected: "Operating lead",
  fixed8: "Fixed 8%", fixed10: "Fixed 10%", issuerGrowthScenarios: "Growth scenarios",
  incrementalMarginCapped: "Incremental margins" };

function markdownCell(value: string) {
  return value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim();
}

function rangeText(bounds: Range | undefined, precision = 0) {
  const [lower, upper] = bounds ?? [];
  if (bounds?.length !== 2 || typeof lower !== "number" || typeof upper !== "number" ||
      !Number.isFinite(lower) || !Number.isFinite(upper)) return "Unavailable";
  const signed = (value: number) => {
    const rounded = value.toFixed(precision);
    if (Number(rounded) === 0) return (0).toFixed(precision);
    return value > 0 ? `+${rounded}` : rounded;
  };
  return lower === upper ? signed(lower) : `[${signed(lower)}, ${signed(upper)}]`;
}

export function companyHorizonModel(horizon: number, rules: Pick<Rules, "candidate" | "priorModel">) {
  return horizon === 3 ? rules.priorModel : rules.candidate;
}

function shortlistSummary(shortlist: Shortlist | undefined, model: string, candidate: string) {
  if (!shortlist) return "Unavailable";
  if (!shortlist.picksPerMethod) return "No picks";
  const forecast = shortlist.methods[model];
  const size = shortlist.methods.marketCapitalization;
  if (!forecast || !size) return "Unavailable";
  const knownGap = forecast.hits - size.hits;
  const bounds = exactShortlistSizeBounds(shortlist, model, candidate)
    ?? (forecast.unresolved === undefined || size.unresolved === undefined ? undefined
      : [knownGap - size.unresolved, knownGap + forecast.unresolved]);
  return `${forecast.hits} vs ${size.hits} in ${shortlist.picksPerMethod} each (${rangeText(bounds)})`;
}

function coverageRow(label: string, scores: Coverage | undefined, model: string, controls: string[], candidate: string) {
  if (!scores) return [];
  const forecast = scores.comparisons[model];
  const gaps = controls.map(control => rangeText(forecast?.priceErrorDifferenceBounds?.[control]?.maePp, 1));
  const threshold = scores.thresholdCallDifferenceVersusPrior?.extraWinnerBounds;
  const thresholdBounds = threshold && model !== candidate ? [...threshold].reverse().map(value => value === null ? null : -value) : threshold;
  return ["| " + [label, `${scores.matched}/${scores.eligible}`, forecast?.priceError?.maePp.toFixed(1) ?? "Unavailable",
    ...gaps, rangeText(thresholdBounds), shortlistSummary(scores.sameSizeShortlist, model, candidate)].join(" | ") + " |"];
}

export function formatCompanyOutcomeReview(review: Review, rules: Rules) {
  const title = review.scope === "development rehearsals" ? "Company valuation development rehearsals" : "Registered company valuation outcomes";
  const lines = [`# ${title}`, "",
    "| Horizon | Cohort | Close UTC | Outcome | Forecast inputs |",
    "| ---: | --- | --- | --- | --- |"];
  for (const cohort of [...review.cohorts].sort((a, b) => a.closeAt.localeCompare(b.closeAt) || a.horizon - b.horizon)) {
    const status = cohort.status.replaceAll("-", " ");
    const receipt = cohort.firstConfirmationScoreSha256
      ? cohort.firstConfirmationScoreSha256 === cohort.scoreReceiptSha256 ? " (first confirmation)" : " (evidence revision)"
      : "";
    const detail = cohort.reason ? `${status}. ${cohort.reason}` : status + receipt;
    lines.push(`| ${cohort.horizon} years | ${cohort.cohort} | ${cohort.closeAt} | ${markdownCell(detail)} | ${cohort.forecastInputCheck?.status ?? "N/A"} |`);
  }
  for (const cohort of review.cohorts) {
    if (cohort.collection && "partialCheckpoint" in cohort.collection && cohort.collection.partialCheckpoint) {
      lines.push("", `Resume the partial ${cohort.cohort} capture with \`--resume-checkpoint ${cohort.cohort}=${cohort.collection.partialCheckpoint}\`.`);
    }
  }
  const breadth = review.registeredBreadth?.all;
  if (breadth?.commonInterval) {
    const { fromAt, throughAt } = breadth.commonInterval;
    lines.push("", `${breadth.companyObservations} company observations cover ${breadth.distinctIssuers} distinct issuers. All ${breadth.formations} windows share market dates from ${fromAt} through ${throughAt}.`);
  }
  const label = (method: string) => modelLabels[method] ?? method;
  const primary = String(rules.primaryCapitalizationUsd), sensitivity = String(rules.sensitivityCapitalizationUsd);
  const capLabel = (value: string) => `$${Number(value) / 1e9}B`;
  const horizonNumbers = [...new Set(review.cohorts.map(cohort => cohort.horizon))].sort((a, b) => a - b);
  for (const horizon of horizonNumbers) {
    const cohorts = review.cohorts.filter(cohort => cohort.horizon === horizon);
    const count = cohorts.filter(cohort => cohort.status === "scored").length;
    const panel = review.horizons[horizon];
    const disjoint = review.calendarDependence?.[horizon]?.original;
    lines.push("", `## ${horizon} years`, "", `${count} of ${cohorts.length} cohorts scored.`);
    const roster = review.registeredBreadth?.horizons[String(horizon)];
    if (roster && roster.formations > 1) {
      lines.push(`The ${roster.companyObservations} company observations span ${roster.distinctIssuers} issuers. Repeat issuers account for ${(100 * roster.repeatCapitalShare).toFixed(0)}% of starting capitalization. The maximum number of disjoint windows is ${roster.maximumDisjointWindows}.`);
    }
    if (!panel) continue;
    if (disjoint) lines.push(`The maximum number of nonoverlapping windows is ${disjoint.maximumDisjointRegisteredWindows} for registered cohorts and ${disjoint.maximumDisjointMatchedWindows} for scored cohorts.`);
    const model = companyHorizonModel(horizon, rules);
    const evidence = review.horizonEvidence?.[horizon];
    if (evidence?.status === "evaluated") {
      const price = evidence.price.leadingControls.length
        ? `Lower error for ${evidence.price.leadingControls.map(label).join(" and ")}`
        : evidence.price.status.replaceAll("-", " ");
      lines.push("", `Price evidence - ${price}. Shortlist versus size - ${evidence.shortlist.status.replaceAll("-", " ")}.`);
    }
    const controlModel = model === rules.candidate ? rules.priorModel : rules.candidate;
    const controls = [controlModel, ...rules.priceControls.filter(control => control !== model && control !== controlModel)];
    const gaps = controls.map(control => `MAE gap vs ${label(control)} (pp)`);
    const row = (name: string, scores: Coverage | undefined) => coverageRow(name, scores, model, controls, rules.candidate);
    lines.push("", `A negative MAE gap favors the ${label(model).toLowerCase()}. Positive winner differences favor it. Brackets show bounds for unresolved prices.`);
    if (model !== rules.candidate) {
      lines.push("The equal-size comparison uses the registered capped-blend pick count. Shared unresolved picks cancel when exact paired bounds are available.");
    }
    lines.push("",
      `| Roster | Matched | ${label(model)} MAE (pp) | ${gaps.join(" | ")} | Threshold winners vs ${label(controlModel)} | Equal-size winners vs size (gap) |`,
      `| --- | ---: | ---: | ${gaps.map(() => "---:").join(" | ")} | ---: | --- |`,
      ...row(`Original ≥${capLabel(primary)}`, panel.capitalizationCuts[primary]),
      ...row(`Original ≥${capLabel(sensitivity)}`, panel.capitalizationCuts[sensitivity]));
    const wider = panel.recoveredHealthComparison;
    if (wider) lines.push(...row(`Wider ≥${capLabel(String(wider.capitalizationCutUsd))}`, wider.views.recoveredHealth));
    lines.push(...row("Five largest per cohort", panel.largestCompanyComparison));
    const calledTargets = cohorts.flatMap(cohort => {
      const audit = cohort.calledTargetAccuracy;
      if (!audit?.score) return [];
      const { calls } = audit.score;
      const error = (method: string) => calls.errors[method]?.maePp.toFixed(1) ?? "N/A";
      return [`| ${cohort.cohort} | ${calls.matched}/${calls.eligible} | ${calls.verifiedTargetReached} | ${calls.verifiedMajorWinners} | ${error(audit.workingForecast)} | ${error("fixed10")} | ${error("fixed8")} |`];
    });
    if (calledTargets.length) {
      lines.push("", "Price accuracy on the qualifying shortlist", "",
        `| Cohort | Matched calls | Reached target | Major winners | ${label(model)} MAE (pp) | Fixed 10% MAE (pp) | Fixed 8% MAE (pp) |`,
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |", ...calledTargets);
    }
    const issuerAccuracy = panel.uniqueIssuerAccuracy;
    if (issuerAccuracy) {
      const methods = [model, "fixed10", "fixed8"];
      const errors = methods.map(method => `${label(method)} ${issuerAccuracy.maePp[method].toFixed(1)}`);
      lines.push("", `Price MAE after giving each of ${issuerAccuracy.matchedIssuers} issuers one capitalization weight (pp) - ${errors.join(", ")}.`);
    }
    const ranking = panel.companyRanking;
    if (ranking) {
      const percent = (method: string) => `${(100 * ranking.methods[method].pairAgreement!).toFixed(1)}%`;
      lines.push("", ranking.informativeDates
        ? `Winner ranking across ${ranking.pairs} verified pairs: operating lead ${percent(rules.priorModel)}, capped blend ${percent(rules.candidate)}, size ${percent("marketCapitalization")}.`
        : "Winner ranking is pending a formation with both a verified winner and a verified nonwinner.");
    }
  }
  const challenger = review.fiveYearChallengerDecision;
  if (challenger) {
    lines.push("", "## Five-year shadow review eligibility", "");
    if (challenger.decisions) {
      for (const [method, decision] of Object.entries(challenger.decisions)) {
        lines.push(`- ${label(method)} - ${decision.status.replaceAll("-", " ")}`);
      }
    } else {
      lines.push("Waiting for both registered five-year outcomes.");
    }
  }
  const archived = review.cohorts.filter(cohort => cohort.scoreReceiptSha256);
  if (archived.length) {
    lines.push("", "## Archived scores", "", ...archived.map(cohort => `- ${cohort.cohort} \`${cohort.scoreReceiptSha256}\``));
  }
  return lines.join("\n") + "\n";
}
