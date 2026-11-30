import { createHash } from "node:crypto";
import type { Observation, compareForecasts } from "./valuation-backtest-metrics.ts";
import { disjointFormations, operatingFundamentalValue } from "./valuation-research-scoring.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

type Report = ReturnType<typeof compareForecasts>;
type OperatingReport = NonNullable<Report["research"]>["operating"];
type PairScores = OperatingReport["returns"][number];
type Portfolio = OperatingReport["portfolios"][number];

type ForecastTolerance = {
  minimumMaeImprovement: number;
  maximumTailDeterioration: number;
  maximumMedianBiasDeterioration: number;
};
export type DecisionRule = { route: "operating" } & (
  (ForecastTolerance & { metric: "revenue-growth" | "cash-flow-per-share"; horizon: 1 | 3 | 5 }) |
  (ForecastTolerance & { metric: "return-error"; horizon: 5; sizeBuckets: readonly ["large", "mid", "small"] }) |
  { metric: "stock-ranking"; horizon: 5; strategy: "fair-value-gap" | "shareholder-return"; minimumAnnualizedSpread: number }
);

const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const zeroOrMore = (value: unknown) => number(value) && value >= 0;
const positive = (value: unknown) => number(value) && value > 0;
const within = (value: number | null, reference: number | null, allowance: number) =>
  value !== null && reference !== null && value <= reference + allowance;
const improve = (value: number | null, reference: number | null, minimum: number) =>
  value !== null && reference !== null && value <= reference - minimum;
const minimumHistory = { issuers: 30, formations: 8, disjoint: 2 };
const minimumTypeRankingIssuers = 50;
const minimumSizeGuardIssuers = 5;
const minimumChangedReturns = 30;
const minimumIndustryChangedReturns = 5;
const minimumReturnIndustries = 3;

export function readDecisionRule(raw: unknown): DecisionRule {
  const value = raw as DecisionRule;
  if (!value || value.route !== "operating") throw new Error("Preregister a supported business route.");
  if (value.metric !== "stock-ranking" && (!positive(value.minimumMaeImprovement) ||
      !zeroOrMore(value.maximumTailDeterioration) || !zeroOrMore(value.maximumMedianBiasDeterioration))) {
    throw new Error("Preregister positive MAE improvement and explicit median-bias and tail tolerances.");
  }
  switch (value.metric) {
    case "revenue-growth":
    case "cash-flow-per-share":
      if ([1, 3, 5].includes(value.horizon)) return value;
      break;
    case "return-error":
      if (value.horizon === 5 && Array.isArray(value.sizeBuckets) && value.sizeBuckets.join(",") === "large,mid,small" &&
          value.maximumMedianBiasDeterioration === 0) return value;
      break;
    case "stock-ranking":
      if (value.horizon === 5 && ["fair-value-gap", "shareholder-return"].includes(value.strategy) &&
          positive(value.minimumAnnualizedSpread)) return value;
  }
  throw new Error("The primary target, horizon, or guardrails do not match a supported registered decision.");
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function researchDecisionFingerprint(panel: readonly Observation[]) {
  const pairs = panel.map(({ research, snapshot }) => {
    if (!research) throw new Error("Confirmation requires a version 2 research panel.");
    return {
      securityId: research.securityId, issuerId: research.issuerId, decisionAt: research.decisionAt,
      decisionPrice: research.decisionPrice, entryDate: research.entryDate, route: research.route,
      datedSic: research.datedSic, withholding: research.withholding, sizeBucket: research.sizeBucket, snapshot,
      formationEvidence: research.formationEvidence,
    };
  });
  pairs.sort((a, b) => a.decisionAt.localeCompare(b.decisionAt) || a.securityId.localeCompare(b.securityId));
  return digest(pairs);
}

export function frozenResearchForecasts(report: Report) {
  const research = report.research;
  if (!research) throw new Error("No version 2 research forecasts were produced.");
  const { operating } = research;
  return {
    rows: research.rows, portfolios: operating.portfolios.map(({ formation, selected }) => ({ formation, selected })),
    bySize: Object.fromEntries(Object.entries(operating.bySize).map(([size, group]) => [size,
      group.portfolios.map(({ formation, selected }) => ({ formation, selected }))])),
  };
}

export function validationInventoryCoverage(rule: DecisionRule, report: Report, calendar: ResearchCalendar, through: string) {
  const research = report.research;
  if (!research) throw new Error("Validation coverage requires a version 2 research panel.");
  const { metric, horizon } = rule;
  const observed = (date: string, years: number) => {
    const close = calendar.coveredAnniversaryClose(date, years)?.date;
    return close && close <= through ? close : null;
  };
  const windows = new Map<string, Map<number, { decision: string; execution: string }>>();
  for (const { formation, entry } of research.operating.portfolios) {
    const candidates = new Map<number, { decision: string; execution: string }>();
    for (const years of metric === "return-error" ? [3, 5, 7] : [horizon]) {
      const decision = observed(formation, years);
      const execution = observed(entry, years);
      // Every version 2 outcome row includes both scheduled anniversary dates.
      if (decision && execution) candidates.set(years, { decision, execution });
    }
    windows.set(formation, candidates);
  }

  const checks: Record<string, boolean> = {};
  const coverage: Record<string, unknown> = {};
  const history = (formations: { formation: string; start: string; exit: string }[]) => {
    const disjoint = disjointFormations(formations);
    coverage.formations = formations.map(({ formation, exit }) => ({ formation, exit }));
    coverage.disjoint = disjoint;
    checks["formation-count"] = formations.length >= minimumHistory.formations;
    checks["disjoint-windows"] = disjoint.length >= minimumHistory.disjoint;
  };
  const possiblePortfolios = (portfolios: Portfolio[], years: number, strategy: "fair-value-gap" | "shareholder-return") =>
    portfolios.flatMap(({ formation, entry, selected }) => {
      const dates = windows.get(formation)?.get(years);
      const pair = selected.find(({ paired, selection }) => paired && selection === strategy);
      return dates && pair
        ? [{ formation, start: entry, exit: dates.execution, issuers: pair.candidate.issuerCount }] : [];
    });
  const changedWeights = (selection: Portfolio["selected"][number]) => {
    const original = new Map(selection.incumbent.intended.map(({ securityId, weight }) => [securityId, weight]));
    return original.size !== selection.candidate.intended.length ||
      selection.candidate.intended.some(({ securityId, weight }) => original.get(securityId) !== weight);
  };

  if (metric === "stock-ranking") {
    const portfolios = possiblePortfolios(research.operating.portfolios, horizon, rule.strategy);
    const cohorts = portfolios.filter(({ issuers }) => issuers >= minimumTypeRankingIssuers);
    coverage.eligibleIssuersByFormation = Object.fromEntries(portfolios.map(({ formation, issuers }) => [formation, issuers]));
    history(cohorts);
    const capable = new Set(cohorts.map(({ formation }) => formation));
    for (const [paired, label] of [[true, "paired"], [false, "live"]] as const) {
      checks[`${label}-changed-portfolio-weights`] = research.operating.portfolios.some(({ formation, selected }) =>
        capable.has(formation) && selected.some((selection) =>
          selection.paired === paired && selection.selection === rule.strategy && changedWeights(selection)));
    }
  } else {
    const revenue = metric === "revenue-growth";
    const possible = research.rows.flatMap((row) => {
      const dates = windows.get(row.formation)?.get(horizon);
      if (!dates || row.route !== "operating" || !row.issuerId || !row.control) return [];
      const { control } = row;
      if (metric === "return-error") {
        const before = row.baseline?.shareholderIrrPct;
        const after = row.candidate?.shareholderIrrPct;
        if (!number(before) || !number(after) || !number(control.returnPct)) return [];
        return [{ ...row, issuerId: row.issuerId, exit: dates.decision, difference: Math.abs(before - after) }];
      }
      const scale = revenue ? control.revenue : control.revenuePerShare;
      const normalized = revenue ? control.normalizedRevenueGrowth : control.normalizedCash;
      const estimate = (model: typeof row.baseline) => operatingFundamentalValue(model?.lens,
        model?.annual?.find(({ year }) => year === horizon), scale, revenue);
      const before = estimate(row.baseline);
      const after = estimate(row.candidate);
      if (!number(normalized) || !number(before) || !number(after)) return [];
      return [{ ...row, issuerId: row.issuerId, exit: dates.decision, difference: Math.abs(before - after) }];
    });
    const issuers = new Set(possible.map(({ issuerId }) => issuerId)).size;
    coverage.issuers = issuers;
    checks["distinct-issuers"] = issuers >= minimumHistory.issuers;
    history([...Map.groupBy(possible, ({ formation }) => formation)].map(([formation, cohort]) =>
      ({ formation, start: formation, exit: cohort[0].exit })));
    // An absolute error can improve by at most the distance between the two forecasts.
    const maximumImprovement = possible.reduce((largest, { difference }) => Math.max(largest, difference), 0);
    coverage.maximumPossibleMaeImprovement = maximumImprovement;
    checks["possible-mae-improvement"] = maximumImprovement > 0 && maximumImprovement + 1e-9 >= rule.minimumMaeImprovement;

    if (metric === "return-error") {
      const changed = possible.filter(({ difference }) => difference > 1e-9);
      const industries = [...Map.groupBy(changed, ({ sic }) => String(sic).padStart(4, "0").slice(0, 2)).values()]
        .filter((cohort) => cohort.length >= minimumIndustryChangedReturns).length;
      coverage.changedForecasts = changed.length;
      coverage.industriesWithChangedForecasts = industries;
      checks["changed-forecasts"] = changed.length >= minimumChangedReturns;
      checks["dated-industry-breadth"] = industries >= minimumReturnIndustries;
      const fixedHistory = possible.filter(({ formation }) => windows.get(formation)?.has(7));
      checks["fixed-history-window"] = fixedHistory.length > 0;
      checks["pooled-five-year-ranking"] = possiblePortfolios(research.operating.portfolios, 5, "shareholder-return")
        .some(({ issuers }) => issuers >= minimumTypeRankingIssuers);
      for (const size of rule.sizeBuckets) {
        const group = research.operating.bySize[size];
        for (const years of [3, 5, 7]) {
          checks[`${size}-${years}-year-ranking`] = !!group && possiblePortfolios(group.portfolios, years, "shareholder-return")
            .some(({ issuers }) => issuers >= minimumSizeGuardIssuers);
        }
      }
    }
  }
  const failed = Object.keys(checks).filter((key) => !checks[key]);
  return { possible: failed.length === 0, checks, failed, coverage };
}

export function qualifyResearch(rule: DecisionRule, report: Report) {
  const checks: Record<string, boolean> = {};
  const check = (name: string, pass: boolean) => { checks[name] = pass; };
  const done = () => {
    const failed = Object.keys(checks).filter((key) => !checks[key]);
    return { passed: failed.length === 0, checks, failed };
  };
  const operating = report.research?.operating;
  check("version-2-operating-evidence", !!operating);
  if (!operating) return done();

  check("forecast-coverage-preserved", report.coverage.both === report.coverage.baseline);
  check("quote-invariance", report.priceIndependence.candidateViolations === 0);
  check("issuer-invariance", report.issuerIndependence.newlyIssuerSensitive === 0 &&
    report.issuerIndependence.candidateIssuerSensitive <= report.issuerIndependence.baselineIssuerSensitive);

  const floor = (score: PairScores) =>
    score.issuers >= minimumHistory.issuers && score.formations >= minimumHistory.formations && score.disjoint.length >= minimumHistory.disjoint;
  const compare = (prefix: string, score: PairScores, tolerances: ForecastTolerance) => {
    check(`${prefix}-paired-coverage`, score.lostBaseline === 0 && score.paired === score.baselineAvailable);
    check(`${prefix}-mae`, [score.incumbent, ...score.controls].every(({ mae }) =>
      improve(score.candidate.mae, mae, tolerances.minimumMaeImprovement)));
    const [after, before] = [score.candidate.medianBias, score.incumbent.medianBias];
    check(`${prefix}-median-bias`, after !== null && before !== null &&
      (rule.metric === "return-error" ? Math.abs(after) < Math.abs(before) :
        Math.abs(after) <= Math.abs(before) + tolerances.maximumMedianBiasDeterioration));
    check(`${prefix}-tail`, within(score.candidate.p90, score.incumbent.p90, tolerances.maximumTailDeterioration));
  };

  function portfolioGuards(prefix: string, cohorts: Portfolio[], horizon: 3 | 5 | 7,
    strategy: "fair-value-gap" | "shareholder-return", minimumIssuers: number, rankingImprovement?: number) {
    const selected = cohorts.flatMap((cohort) => {
      const atHorizon = cohort.evaluation.find((entry) => entry.horizon === horizon);
      const paired = atHorizon?.strategies.find((entry) => entry.paired && entry.selection === strategy);
      const live = atHorizon?.strategies.find((entry) => !entry.paired && entry.selection === strategy);
      return paired && live && paired.eligibleIssuers >= minimumIssuers ? [{ paired, live }] : [];
    });
    check(`${prefix}-cohort-coverage`, selected.length > 0);
    for (const entry of ["paired", "live"] as const) {
      const rows = selected.map((row) => row[entry]);
      const metric = (side: "incumbent" | "candidate", name: "vsSize" | "sectorNeutral") => {
        const values = rows.map((row) => row[side][name]);
        return values.length && values.every(number) ? values.reduce((sum, x) => sum + x, 0) / values.length : null;
      };
      const size = metric("candidate", "vsSize");
      check(`${prefix}-${entry}-size`, size !== null && size > 0 && within(metric("incumbent", "vsSize"), size, 0.25));
      check(`${prefix}-${entry}-wealth-coverage`, rows.length > 0 && rows.every(({ candidate, incumbent }) =>
        [candidate.afterCostWealth, candidate.broadWealth, incumbent.afterCostWealth, incumbent.broadWealth].every(number)));
      if (entry === "paired") {
        check(`${prefix}-sector-neutral`, within(metric("incumbent", "sectorNeutral"), metric("candidate", "sectorNeutral"), 0.25));
      }
      if (rankingImprovement !== undefined) {
        const values = rows.map(({ candidate, incumbent, normalized, equal }) => {
          if (candidate.afterCostWealth === null ||
              [incumbent.afterCostWealth, normalized.afterCostWealth, equal.afterCostWealth].some((value) => value === null)) return null;
          const strongest = Math.max(incumbent.afterCostWealth!, normalized.afterCostWealth!, equal.afterCostWealth!);
          return 100 * (candidate.afterCostWealth ** (1 / horizon) - strongest ** (1 / horizon));
        });
        check(`${prefix}-${entry}-beats-all-wealth-controls`, values.length > 0 && values.every(number) &&
          values.reduce((sum, value) => sum + value, 0) / values.length >= rankingImprovement);
        check(`${prefix}-${entry}-concentration`, rows.length > 0 && rows.every(({ candidate, incumbent }) =>
          within(incumbent.afterCostWealth, candidate.leaveOneWinnerOut, 0) &&
          within(incumbent.medianStockWealth, candidate.medianStockWealth, 0)));
      }
    }
  }

  if (rule.metric === "stock-ranking") {
    const mature = operating.portfolios.flatMap(({ entry, evaluation }) => {
      const year = evaluation.find(({ horizon }) => horizon === 5);
      const score = year?.strategies.find(({ paired, selection }) => paired && selection === rule.strategy);
      return year?.exit && score && score.eligibleIssuers >= minimumTypeRankingIssuers && score.candidate.afterCostWealth !== null
        ? [{ formation: entry, start: entry, exit: year.exit }] : [];
    });
    check("development-history-floor", mature.length >= minimumHistory.formations && disjointFormations(mature).length >= minimumHistory.disjoint);
    portfolioGuards("after-cost-five-year", operating.portfolios, 5, rule.strategy, minimumTypeRankingIssuers, rule.minimumAnnualizedSpread);
    return done();
  }
  if (rule.metric !== "return-error") {
    const score = operating.fundamentals[rule.horizon][rule.metric];
    check("development-history-floor", floor(score));
    compare("primary-fundamental", score, rule);
    return done();
  }

  const five = operating.returns[5];
  check("development-history-floor", floor(five));
  compare("primary-five-year-return", five, rule);
  check("changed-forecasts", five.changed.candidate.observations >= minimumChangedReturns &&
    five.changed.incumbent.mae !== null && within(five.changed.candidate.mae, 0.99 * five.changed.incumbent.mae, 0));
  const industries = Object.values(operating.returnsByIndustry).filter((score) => score.changed.candidate.observations >= minimumIndustryChangedReturns);
  check("dated-industry-majority", industries.length >= minimumReturnIndustries && industries.filter(({ changed }) =>
    changed.candidate.mae !== null && changed.incumbent.mae !== null &&
    changed.candidate.mae < changed.incumbent.mae).length > industries.length / 2);
  for (const horizon of [3, 5, 7] as const) {
    compare(`fixed-history-${horizon}`, operating.completeReturnHistory[horizon], rule);
  }
  for (const size of rule.sizeBuckets) {
    const group = operating.bySize[size];
    check(`${size}-evidence`, !!group);
    if (!group) continue;
    for (const [name, sample] of [["five", group.returns], ["fixed-history-five", group.completeReturnHistory]] as const) {
      check(`${size}-${name}-error`, sample.lostBaseline === 0 && within(sample.candidate.mae, sample.incumbent.mae, 0));
    }
    for (const horizon of [3, 5, 7] as const) {
      portfolioGuards(`${size}-${horizon}`, group.portfolios, horizon, "shareholder-return", minimumSizeGuardIssuers);
    }
  }
  portfolioGuards("pooled-five", operating.portfolios, 5, "shareholder-return", minimumTypeRankingIssuers);
  return done();
}
