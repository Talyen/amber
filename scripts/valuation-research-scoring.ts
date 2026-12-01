import { selectTopFifth } from "./valuation-research-portfolio.ts";
import type { Forecast, PairedRow, Snapshot } from "./valuation-backtest-metrics.ts";
import type { ResearchHorizon, ResearchObservation } from "./valuation-research-panel.ts";
import { pairedNetWealthBounds } from "./valuation-research-wealth.ts";

type ResearchPair = PairedRow & { observation: PairedRow["observation"] & { research: ResearchObservation } };
type Picked = { securityId: string; weight: number };
const horizons = [3, 5, 7] as const;
const fundamentalHorizons = [1, 3, 5] as const;
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const annual = (growth: number, years: number) => 100 * (growth ** (1 / years) - 1);
const median = (values: number[]) => {
  const ordered = values.toSorted((a, b) => a - b);
  return ordered.length ? (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2 : null;
};

export function asOfOperatingControl(snapshot: Snapshot, inputs: Pick<ResearchObservation, "decisionPrice" | "route" | "withholding">) {
  const latest = snapshot.annuals.at(-1);
  const shares = snapshot.valuationInputs?.valuationShares ?? latest?.dilutedShares;
  const price = inputs.decisionPrice;
  if (!latest || !price || !shares || inputs.withholding || inputs.route !== "operating" ||
      !(latest.revenue > 0 && snapshot.marketCap && snapshot.marketCap > 0)) return null;
  const quotedShares = snapshot.marketCap / price;
  if (quotedShares / shares < 2 / 3 || quotedShares / shares > 1.5) return null;
  const fiscal = snapshot.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").slice(-3);
  const comparable = fiscal.length === 3 && fiscal.every((filing, index) => {
    const previous = fiscal[index - 1];
    if (!(filing.revenue > 0) || filing.capex <= 0) return false;
    const elapsed = previous ? Date.parse(filing.periodEndDate!) - Date.parse(previous.periodEndDate!) : 365 * 86_400_000;
    return elapsed >= 330 * 86_400_000 && elapsed <= 400 * 86_400_000;
  });
  const cash = (row: typeof latest) => row.operatingCashFlow - row.capex - row.sbc;
  const matureCash = comparable ? median(fiscal.map((row) => cash(row) / row.revenue))! * latest.revenue / shares : null;
  const revenueGrowth = comparable ? median(fiscal.slice(1).map((row, index) => row.revenue / fiscal[index].revenue - 1)) : null;
  return {
    revenue: latest.revenue, shares, revenuePerShare: latest.revenue / shares,
    persistenceCash: cash(latest) / shares, normalizedCash: matureCash, normalizedRevenueGrowth: revenueGrowth,
    returnPct: matureCash === null ? null : 100 * matureCash * 1.03 / price + 3,
  };
}

function errors(values: number[]) {
  const absolute = values.map(Math.abs).sort((a, b) => a - b);
  return {
    observations: values.length, mae: mean(absolute), medianBias: median(values), meanBias: mean(values),
    p90: absolute[Math.ceil(absolute.length * 0.90) - 1] ?? null,
  };
}

export function disjointFormations<T extends { formation: string; start: string; exit: string }>(cohorts: readonly T[]) {
  let previousExit = "";
  return cohorts.toSorted((a, b) => a.exit.localeCompare(b.exit) || a.start.localeCompare(b.start)).flatMap((cohort) => {
    if (cohort.start <= previousExit) return [];
    previousExit = cohort.exit;
    return [cohort.formation];
  });
}

export function operatingFundamentalValue(lens: Forecast["lens"] | undefined,
  step: NonNullable<Forecast["annualForecasts"]>[number] | undefined, scale: number, revenue: boolean) {
  if (!step || lens !== "fcf" && lens !== "ebit") return null;
  if (revenue) return 100 * step.revenueBase / scale;
  return step.afterTaxInterest !== null && step.dilutedShares > 0
    ? 100 * (step.recurringCashFlow - step.afterTaxInterest) / step.dilutedShares / scale : null;
}

function summarizePair(points: {
  before: number | null; after: number | null; realized: number | null; controls: [number | null, number | null];
  issuerId: string | null; formation: string; exit: string;
}[]) {
  const eligible = points.filter(({ realized }) => realized !== null);
  const paired = eligible.filter(({ before, after, controls }) => before !== null && after !== null &&
    controls[0] !== null && controls[1] !== null);
  const changed = paired.filter(({ before, after }) => Math.abs(before! - after!) > 1e-9);
  const calculate = (rows: typeof paired) => ({
    incumbent: errors(rows.map(({ before, realized }) => before! - realized!)),
    candidate: errors(rows.map(({ after, realized }) => after! - realized!)),
    controls: ([0, 1] as const).map((index) => errors(rows.map(({ controls, realized }) => controls[index]! - realized!))),
  });
  const cohortEnds = new Map<string, string>();
  for (const { formation, exit } of paired) {
    if (exit > (cohortEnds.get(formation) ?? "")) cohortEnds.set(formation, exit);
  }
  const disjoint = disjointFormations([...cohortEnds].map(([formation, exit]) => ({ formation, start: formation, exit })));
  return {
    eligibleOutcomes: eligible.length, paired: paired.length,
    baselineAvailable: eligible.filter(({ before }) => before !== null).length,
    candidateAvailable: eligible.filter(({ after }) => after !== null).length,
    lostBaseline: eligible.filter(({ before, after }) => before !== null && after === null).length,
    issuers: new Set(paired.flatMap(({ issuerId }) => issuerId ?? [])).size,
    formations: cohortEnds.size,
    disjoint, disjointSensitivity: calculate(paired.filter(({ formation }) => disjoint.includes(formation))),
    ...calculate(paired), changed: calculate(changed),
  };
}

function operatingFundamental(rows: ResearchPair[], horizon: 1 | 3 | 5, metric: "revenue-growth" | "cash-flow-per-share") {
  return summarizePair(rows.flatMap(({ observation, baseline, candidate }) => {
    const actual = observation.results[horizon];
    const control = asOfOperatingControl(observation.snapshot, observation.research);
    if (!control) return [];
    const revenue = metric === "revenue-growth";
    const scale = revenue ? control.revenue : control.revenuePerShare;
    const value = (forecast: Forecast | null) =>
      operatingFundamentalValue(forecast?.lens, forecast?.annualForecasts?.find(({ year }) => year === horizon), scale, revenue);
    const normalized = revenue
      ? control.normalizedRevenueGrowth === null ? null : 100 * (1 + control.normalizedRevenueGrowth) ** horizon
      : control.normalizedCash === null ? null : 100 * control.normalizedCash * 1.03 ** horizon / scale;
    const realized = actual?.fundamentals;
    const exit = actual?.date ?? "";
    const filedOn = actual?.fundamentalsAvailableOn ?? "";
    return [{
      issuerId: observation.research.issuerId, formation: observation.formation, exit: filedOn > exit ? filedOn : exit,
      before: value(baseline), after: value(candidate),
      realized: realized ? revenue ? 100 * realized.revenue / scale : realized.revenue * realized.fcfMargin / realized.shares / scale : null,
      controls: [revenue ? 100 : 100 * control.persistenceCash / scale, normalized],
    }];
  }));
}

function shareholderReturn(rows: ResearchPair[], year: 3 | 5 | 7) {
  return summarizePair(rows.flatMap(({ observation, baseline, candidate }) => {
    const realized = observation.results[year];
    if (realized?.totalGrowth == null) return [];
    const control = asOfOperatingControl(observation.snapshot, observation.research);
    return [{
      issuerId: observation.research.issuerId, formation: observation.formation, exit: realized.date,
      before: baseline?.shareholderIrr ?? null, after: candidate?.shareholderIrr ?? null,
      realized: annual(realized.totalGrowth, year),
      controls: [control?.returnPct ?? null, 10],
    }];
  }));
}

function aggregatePositions(positions: Picked[], rows: Map<string, ResearchPair>, horizon: ResearchHorizon) {
  let net = 0, gross = 0, broad = 0, size = 0, missing = 0, missingBroad = 0, missingSize = 0;
  let lower = 0, upper = 0, unbounded = 0;
  const realized: { growth: number; weight: number }[] = [];
  for (const position of positions) {
    const outcome = rows.get(position.securityId)!.observation.research.execution[horizon];
    const { weight } = position;
    if (outcome?.growth == null) {
      missing += weight;
      if (!outcome?.bounds) unbounded += weight;
      else {
        lower += weight * outcome.bounds.lower;
        upper += weight * outcome.bounds.upper;
      }
    } else {
      net += weight * outcome.growth;
      gross += weight * outcome.grossGrowth!;
      realized.push({ growth: outcome.growth, weight });
    }
    if (outcome?.benchmarkGrowth == null) missingBroad += weight;
    else broad += weight * outcome.benchmarkGrowth;
    if (outcome?.sizeGrowth == null) missingSize += weight;
    else size += weight * outcome.sizeGrowth;
  }
  const winner = realized.toSorted((a, b) => b.growth - a.growth)[0];
  const complete = positions.length > 0 && missing < 1e-9;
  return {
    afterCostWealth: complete ? net : null, grossWealth: complete ? gross : null,
    broadWealth: positions.length && missingBroad < 1e-9 ? broad : null,
    sizeWealth: positions.length && missingSize < 1e-9 ? size : null,
    unresolvedWeight: missing, unresolvedBroadWeight: missingBroad, unresolvedSizeWeight: missingSize,
    knownNetContribution: net,
    minimumMissingGrowthToMatchSize: positions.length && missing > 0 && missingSize < 1e-9 ? (size - net) / missing : null,
    documentedBounds: positions.length && unbounded < 1e-9 ? { lower: net + lower, upper: net + upper } : null,
    medianStockWealth: median(realized.map(({ growth }) => growth)),
    selectedWealthQuantiles: [0.10, 0.25, 0.50, 0.75, 0.90].map((quantile) => {
      const ordered = realized.toSorted((a, b) => a.growth - b.growth);
      return { quantile, growth: ordered[Math.ceil(quantile * ordered.length) - 1]?.growth ?? null };
    }),
    leaveOneWinnerOut: complete && winner && winner.weight < 1 ? (net - winner.weight * winner.growth) / (1 - winner.weight) : null,
  };
}

function selectCohort(rows: ResearchPair[], minimumIssuers: number) {
  const ids = rows.flatMap((pair) => {
    const { research, snapshot } = pair.observation;
    if (!research.issuerId || research.decisionPrice === null || research.withholding) return [];
    return [{
      securityId: research.securityId, issuerId: research.issuerId, sector: String(research.datedSic).padStart(4, "0").slice(0, 2),
      beforeGap: pair.baseline ? pair.baseline.fairValue / research.decisionPrice : null,
      afterGap: pair.candidate ? pair.candidate.fairValue / research.decisionPrice : null,
      beforeReturn: pair.baseline?.shareholderIrr ?? null, afterReturn: pair.candidate?.shareholderIrr ?? null,
      normalized: asOfOperatingControl(snapshot, research)?.returnPct ?? null,
    }];
  });
  const build = (cohort: typeof ids, selection: "fair-value-gap" | "shareholder-return", paired: boolean) => {
    const before = selection === "fair-value-gap" ? "beforeGap" : "beforeReturn";
    const after = selection === "fair-value-gap" ? "afterGap" : "afterReturn";
    const roster = paired ? cohort.filter((row) => row[before] !== null && row[after] !== null && row.normalized !== null) : cohort;
    const rank = (key: typeof before | typeof after | "normalized") => selectTopFifth(roster.map((row) => ({
      securityId: row.securityId, issuerId: row.issuerId, score: row[key],
    })), minimumIssuers);
    const incumbent = rank(before);
    const candidate = rank(after);
    const normalized = rank("normalized");
    const eligible = new Set([...incumbent.eligible, ...candidate.eligible, ...normalized.eligible].map(({ securityId }) => securityId));
    const equal = [...eligible].map((securityId) => ({ securityId, weight: 1 / eligible.size }));
    return { selection, paired, incumbent, candidate, normalized, equal };
  };
  return (["fair-value-gap", "shareholder-return"] as const).flatMap((selection) => [false, true].map((paired) => {
    const portfolio = build(ids, selection, paired);
    const sectors = paired ? [...Map.groupBy(ids.filter(({ securityId }) => portfolio.candidate.eligible.some((row) =>
      row.securityId === securityId)), ({ sector }) => sector)].map(([sector, group]) => {
      const top = (key: "beforeGap" | "afterGap" | "beforeReturn" | "afterReturn" | "normalized") =>
        selectTopFifth(group.map((row) => ({ securityId: row.securityId, issuerId: row.issuerId, score: row[key] }))).intended;
      const smallGroup = group.length < 5;
      const equal = group.map(({ securityId }) => ({ securityId, weight: 1 / group.length }));
      return { sector, weight: group.length / portfolio.equal.length, equal,
        incumbent: smallGroup ? equal : top(selection === "fair-value-gap" ? "beforeGap" : "beforeReturn"),
        candidate: smallGroup ? equal : top(selection === "fair-value-gap" ? "afterGap" : "afterReturn"),
      };
    }) : [];
    return { ...portfolio, sectors };
  }));
}

function evaluateCohort(formation: string, cohort: ResearchPair[], minimumIssuers: number) {
  const selected = selectCohort(cohort, minimumIssuers);
  const outcomes = new Map(cohort.map((row) => [row.observation.research.securityId, row]));
  const entry = cohort[0].observation.research.entryDate;
  return { formation, entry, selected, evaluation: horizons.map((horizon) => ({
    horizon, exit: cohort.find(({ observation }) => !!observation.research.execution[horizon])?.observation.research.execution[horizon]?.date ?? null,
    strategies: selected.map((selection) => {
      const incumbent = aggregatePositions(selection.incumbent.intended, outcomes, horizon);
      const candidate = aggregatePositions(selection.candidate.intended, outcomes, horizon);
      const normalized = aggregatePositions(selection.normalized.intended, outcomes, horizon);
      const equal = aggregatePositions(selection.equal, outcomes, horizon);
      const spread = (value: number | null, reference: number | null) =>
        value !== null && reference !== null ? annual(value, horizon) - annual(reference, horizon) : null;
      const neutral = (side: "incumbent" | "candidate") => {
        const wealth = selection.sectors.map((sector) => ({
          weight: sector.weight, selected: aggregatePositions(sector[side], outcomes, horizon).afterCostWealth,
          equal: aggregatePositions(sector.equal, outcomes, horizon).afterCostWealth,
        }));
        return wealth.length && wealth.every(({ selected, equal }) => selected !== null && equal !== null)
          ? spread(wealth.reduce((sum, row) => sum + row.weight * row.selected!, 0),
            wealth.reduce((sum, row) => sum + row.weight * row.equal!, 0)) : null;
      };
      const performance = (value: typeof candidate) => ({
        ...value, vsSize: spread(value.afterCostWealth, value.sizeWealth), vsBroad: spread(value.afterCostWealth, value.broadWealth),
        vsEqual: spread(value.afterCostWealth, equal.afterCostWealth),
      });
      const compareWealth = (reference: Picked[]) => pairedNetWealthBounds(selection.candidate.intended, reference, (id) => {
        const trade = outcomes.get(id)?.observation.research.execution[horizon];
        return trade && { net: trade.growth, bounds: trade.bounds };
      });
      return {
        selection: selection.selection, paired: selection.paired, eligibleIssuers: selection.candidate.issuerCount,
        incumbent: { ...performance(incumbent), sectorNeutral: neutral("incumbent") },
        candidate: { ...performance(candidate), sectorNeutral: neutral("candidate") },
        normalized: performance(normalized), equal,
        terminalNetWealthDifferences: {
          candidateMinusIncumbent: compareWealth(selection.incumbent.intended),
          candidateMinusNormalized: compareWealth(selection.normalized.intended),
          candidateMinusEqual: compareWealth(selection.equal),
        },
      };
    }),
  })) };
}

export function summarizeResearch(rows: PairedRow[]) {
  const dated = rows.filter((row): row is ResearchPair => !!row.observation.research);
  if (!dated.length) return null;
  if (dated.length !== rows.length) throw new Error("A scoring panel cannot mix research and legacy observations.");
  const operating = dated.filter(({ observation }) => observation.research.route === "operating");
  const bySize = Map.groupBy(operating, ({ observation }) => observation.research.sizeBucket ?? "unknown");
  const byIndustry = Map.groupBy(operating, ({ observation }) =>
    String(observation.research.datedSic).padStart(4, "0").slice(0, 2));
  const portfolios = (cohort: ResearchPair[], minimumIssuers = 50) =>
    [...Map.groupBy(cohort, ({ observation }) => observation.formation)].sort(([a], [b]) => a.localeCompare(b))
      .map(([formation, group]) => evaluateCohort(formation, group, minimumIssuers));
  const describe = (value: Forecast | null) => value ? {
    lens: value.lens, fallback: value.earningsFallback, annual: value.annualForecasts, assumptions: value.assumptions,
    fairValue: value.fairValue, irrPct: value.enterpriseOrEquityIrr, shareholderIrrPct: value.shareholderIrr,
    irrBasis: value.lens === "fcf" || value.lens === "ebit" ? "Enterprise IRR" : "Equity IRR",
  } : null;
  return {
    roster: dated.length,
    rows: dated.map(({ observation, baseline, candidate, withholding }) => {
      const { research, snapshot } = observation;
      const latest = snapshot.annuals.at(-1);
      return {
        formation: observation.formation, securityId: research.securityId, issuerId: research.issuerId,
        route: research.route, sic: research.datedSic, withholding: research.withholding, modelWithholding: withholding,
        baseline: describe(baseline), candidate: describe(candidate), control: asOfOperatingControl(snapshot, research),
        stage: latest ? latest.operatingCashFlow - latest.capex - latest.sbc > 0
          ? "positive-cash-flow" : "nonpositive-cash-flow" : null,
      };
    }),
    operating: {
      fundamentals: Object.fromEntries(fundamentalHorizons.map((horizon) => [horizon, {
        "revenue-growth": operatingFundamental(operating, horizon, "revenue-growth"),
        "cash-flow-per-share": operatingFundamental(operating, horizon, "cash-flow-per-share"),
      }])),
      returns: Object.fromEntries(horizons.map((horizon) => [horizon, shareholderReturn(operating, horizon)])),
      completeReturnHistory: Object.fromEntries(horizons.map((horizon) => [horizon,
        shareholderReturn(operating.filter(({ observation }) => horizons.every((year) =>
          observation.results[year]?.totalGrowth != null)), horizon)])),
      returnsByIndustry: Object.fromEntries([...byIndustry].map(([industry, group]) => [industry, shareholderReturn(group, 5)])),
      portfolios: portfolios(operating),
      bySize: Object.fromEntries([...bySize].map(([bucket, group]) => [bucket, {
        returns: shareholderReturn(group, 5),
        completeReturnHistory: shareholderReturn(group.filter(({ observation }) => horizons.every((year) =>
          observation.results[year]?.totalGrowth != null)), 5),
        portfolios: portfolios(group, 5),
      }])),
    },
  };
}
