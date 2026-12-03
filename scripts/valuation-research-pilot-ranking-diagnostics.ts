import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";

type Order = PortfolioSelection["intended"][number];
type Outcome = { lower: number; upper: number | null; status: string };
type Archive = { objectSha256: string; rawSha256: string };
type Bounds = { lowerNetGrowth: number; upperNetGrowth: number };
type Decision = { securityId: string; issuerId: string | null; ticker: string | null; name: string; datedSic: number | null; route: string | null };

const equalControl = "eligible-equal-weight";
const sha = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const parse = <T>(body: Buffer) => JSON.parse(body.toString("utf8")) as T;
const checked = (file: string, expected: string) => {
  const body = readFileSync(file);
  if (sha(body) !== expected) throw new Error(`Digest mismatch for ${file}`);
  return body;
};

function archiveBody(store: string, ref: Archive) {
  const body = gunzipSync(checked(join(store, ref.objectSha256), ref.objectSha256));
  if (sha(body) !== ref.rawSha256) throw new Error("Archived outcome body digest changed");
  return body;
}

function distribution(orders: Order[], outcomes: Map<string, Outcome>) {
  const indiv = orders.map(({ securityId }) => outcomes.get(securityId)!);
  const low = indiv.map(({ lower }) => lower).sort((a, b) => a - b);
  const high = indiv.map(({ upper }) => upper ?? Infinity).sort((a, b) => a - b);
  const median = (ordered: number[]) => (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2;
  const finite = (value: number) => Number.isFinite(value) ? value : null;
  return {
    medianStockGrowth: { lower: median(low), upper: finite(median(high)) },
    stockGrowthQuantiles: [0.10, 0.25, 0.50, 0.75, 0.90].map((p) => {
      const index = Math.ceil(p * orders.length) - 1;
      return { p, lower: low[index], upper: finite(high[index]) };
    }),
  };
}

function portfolio(orders: Order[], outcomes: Map<string, Outcome>) {
  let lower = 0, upper = 0, observedWeight = 0, unfilledWeight = 0, boundedWeight = 0, unboundedWeight = 0;
  for (const { securityId, weight } of orders) {
    const outcome = outcomes.get(securityId)!;
    lower += weight * outcome.lower;
    if (outcome.upper === null) {
      unboundedWeight += weight;
      continue;
    }
    upper += weight * outcome.upper;
    if (outcome.status === "observed") observedWeight += weight;
    else if (outcome.status === "unfilled") unfilledWeight += weight;
    else boundedWeight += weight;
  }
  return { lower, upper: unboundedWeight === 0 ? upper : null, observedWeight, unfilledWeight, boundedWeight, unboundedWeight };
}

function differential(orders: Order[], reference: Order[], outcomes: Map<string, Outcome>) {
  const net = new Map(orders.map(({ securityId, weight }) => [securityId, weight]));
  for (const { securityId, weight } of reference) net.set(securityId, (net.get(securityId) ?? 0) - weight);
  let lower = 0, upper = 0, unboundedPositiveWeight = 0, unboundedNegativeWeight = 0;
  for (const [sid, weight] of net) {
    if (weight === 0) continue;
    const outcome = outcomes.get(sid)!;
    if (outcome.upper === null) {
      if (weight > 0) unboundedPositiveWeight += weight;
      else unboundedNegativeWeight -= weight;
    } else {
      const a = weight * outcome.lower, b = weight * outcome.upper;
      lower += Math.min(a, b);
      upper += Math.max(a, b);
    }
  }
  return { growthSpread: { lower: unboundedNegativeWeight ? null : lower, upper: unboundedPositiveWeight ? null : upper },
    boundedContributionSpread: { lower, upper }, unboundedPositiveWeight, unboundedNegativeWeight };
}

function trim(orders: Order[], outcomes: Map<string, Outcome>) {
  const winner = orders.reduce((best, order) =>
    outcomes.get(order.securityId)!.lower > outcomes.get(best.securityId)!.lower ? order : best);
  const wealth = outcomes.get(winner.securityId)!;
  if (wealth.status !== "observed" || winner.weight === 1 || orders.some(({ securityId }) =>
    securityId !== winner.securityId && (outcomes.get(securityId)!.upper ?? Infinity) >= wealth.lower)) return null;
  return { winner, growth: wealth.lower, orders: orders.filter(({ securityId }) => securityId !== winner.securityId)
    .map(({ securityId, weight }) => ({ securityId, weight: weight / (1 - winner.weight) })) };
}

function tilted(selection: PortfolioSelection) {
  // Give the top score twice the multiplier of the cutoff score, preserving boundary ties and selected IDs.
  const scores = new Map(selection.eligible.map(({ securityId, score }) => [securityId, score]));
  const distinct = [...new Set(selection.intended.map(({ securityId }) => scores.get(securityId)!))];
  const multipliers = new Map(distinct.map((score, i) => [score, distinct.length === 1 ? 1 : 2 - i / (distinct.length - 1)]));
  const scaled = selection.intended.map(({ securityId, weight }) => ({
    securityId, weight: weight * multipliers.get(scores.get(securityId)!)!,
  }));
  const sum = scaled.reduce((total, { weight }) => total + weight, 0);
  return scaled.map(({ securityId, weight }) => ({ securityId, weight: weight / sum }));
}

function pairedAnnualBounds(left: Order[], right: Order[], outcomes: Map<string, Outcome>, years: number) {
  const a = portfolio(left, outcomes), b = portfolio(right, outcomes);
  if (a.upper === null || b.upper === null) throw new Error("Expected bounded ranked portfolios");
  const exponent = 1 / years;
  const excess = (x: number, y: number) => 100 * (x ** exponent - y ** exponent);
  const wa = new Map(left.map(({ securityId, weight }) => [securityId, weight]));
  const wb = new Map(right.map(({ securityId, weight }) => [securityId, weight]));
  const spread = differential(left, right, outcomes).growthSpread;
  let minA = a.lower, maxA = a.lower, minB = b.lower, maxB = b.lower;
  for (const securityId of new Set([...wa.keys(), ...wb.keys()])) {
    const { lower, upper } = outcomes.get(securityId)!;
    if (upper === null) throw new Error("Unbounded outcome in a bounded comparison");
    if (lower === upper) continue;
    const x = wa.get(securityId) ?? 0, y = wb.get(securityId) ?? 0;
    // With identical weights, the shared outcome shifts both portfolios equally.
    // The terminal spread then determines the derivative sign for the annualized spread.
    const decreasing = (x === y && spread.lower !== null && spread.lower >= 0)
      || x * a.lower ** (exponent - 1) <= y * b.upper ** (exponent - 1);
    const increasing = (x === y && spread.upper !== null && spread.upper <= 0)
      || x * a.upper ** (exponent - 1) >= y * b.lower ** (exponent - 1);
    if (!decreasing && !increasing) {
      return { lower: excess(a.lower, b.upper), upper: excess(a.upper, b.lower), sharedEndpoints: false };
    }
    if (decreasing) {
      minA += x * (upper - lower);
      minB += y * (upper - lower);
    } else {
      maxA += x * (upper - lower);
      maxB += y * (upper - lower);
    }
  }
  return { lower: excess(minA, minB), upper: excess(maxA, maxB), sharedEndpoints: true };
}

function neutralPair(left: Order[], right: Order[], outcomes: Map<string, Outcome>, years: number) {
  const terminal = differential(left, right, outcomes);
  if (terminal.unboundedPositiveWeight || terminal.unboundedNegativeWeight) return { terminal, annualizedPctPoints: null };
  const leftPortfolio = portfolio(left, outcomes);
  if (leftPortfolio.unboundedWeight === 0) {
    return { terminal, annualizedPctPoints: pairedAnnualBounds(left, right, outcomes, years) };
  }
  const zeroCommon = new Map(outcomes);
  for (const { securityId } of left) {
    const outcome = outcomes.get(securityId)!;
    if (outcome.upper === null) zeroCommon.set(securityId, { ...outcome, upper: 0 });
  }
  const endpoints = pairedAnnualBounds(left, right, zeroCommon, years);
  // An unknown equal-weight contribution adds the same nonnegative terminal wealth to both sides.
  // It can shrink the annualized difference toward zero but cannot reverse the terminal ordering.
  return { terminal, annualizedPctPoints: { lower: Math.min(0, endpoints.lower), upper: Math.max(0, endpoints.upper),
    sharedEndpoints: endpoints.sharedEndpoints, commonUnboundedWeight: leftPortfolio.unboundedWeight,
    zeroCommonRecovery: { lower: endpoints.lower, upper: endpoints.upper } } };
}

function neutralSelections(ranked: [string, PortfolioSelection][], decisions: Map<string, Decision>) {
  const scores = new Map(ranked.map(([name, { eligible }]) => [name, new Map(eligible.map(row => [row.securityId, row]))]));
  const shared = ranked[0][1].eligible.map(({ securityId }) => securityId)
    .filter(sid => [...scores.values()].every(rows => rows.has(sid)));
  const equal = shared.map(securityId => ({ securityId, weight: 1 / shared.length }));
  const formation = (group: (decision: Decision) => string | null) => {
    const groups = Map.groupBy(shared, sid => group(decisions.get(sid)!));
    if (groups.has(null)) throw new Error("Missing dated classification in the common roster");
    const portfolios = ranked.map(([name]) => [name, [...groups.values()].flatMap(ids => {
      if (ids.length < 5) return ids.map(securityId => ({ securityId, weight: 1 / shared.length }));
      return selectTopFifth(ids.map(sid => scores.get(name)!.get(sid)!)).intended
        .map(({ securityId, weight }) => ({ securityId, weight: weight * ids.length / shared.length }));
    })] as const);
    return { groupCounts: Object.fromEntries([...groups].sort(([a], [b]) => a!.localeCompare(b!))
      .map(([key, ids]) => [key, ids.length])), portfolios };
  };
  return { equal, sector: formation(({ datedSic }) => datedSic == null ? null : String(datedSic).padStart(4, "0").slice(0, 2)),
    type: formation(({ route }) => route) };
}

function run(pilot: string, store: string, outcomeReceipt: string) {
  const boundsBytes = readFileSync(outcomeReceipt);
  const input = parse<{ decisionManifestSha256: string; materialMarginPctPoints: number;
    archives: { evidence: Archive; score: Archive } }>(boundsBytes);
  const manifest = parse<{ originalHoldings: number; artifacts: Record<string, string> }>(
    checked(join(pilot, "decision-v2", "manifest.json"), input.decisionManifestSha256));
  const decisions = new Map(checked(join(pilot, "decision-v2", "decisions.jsonl"), manifest.artifacts["decisions.jsonl"])
    .toString().trim().split("\n").map(line => JSON.parse(line) as Decision).map(row => [row.securityId, row]));
  const selections = parse<Record<string, PortfolioSelection>>(
    checked(join(pilot, "decision-v2", "portfolios.json"), manifest.artifacts["portfolios.json"]));
  const evidence = parse<{ decisionManifestSha256: string; rows: { securityId: string; documentedBounds?: Bounds }[] }>(
    archiveBody(store, input.archives.evidence));
  const score = parse<{ decisionManifestSha256: string; outcomeSha256: string; scheduledEntryAt: string; portfolioExitAt: string;
    rows: { securityId: string; fromExecution: { net: number | null; status: string } }[];
    strategies: Record<string, { intended: Order[]; benchmarkGrowth: number; documentedNetGrowthBounds: Bounds | null }> }>(
    archiveBody(store, input.archives.score));
  if (evidence.decisionManifestSha256 !== input.decisionManifestSha256 || score.decisionManifestSha256 !== input.decisionManifestSha256 ||
      score.outcomeSha256 !== input.archives.evidence.rawSha256 || decisions.size !== manifest.originalHoldings ||
      new Set(score.rows.map(({ securityId }) => securityId)).size !== decisions.size) throw new Error("Inconsistent freeze or outcome archive");
  const bounds = new Map(evidence.rows.map(({ securityId, documentedBounds }) => [securityId, documentedBounds]));
  const outcomes = new Map(score.rows.map(({ securityId, fromExecution: { net, status } }) => {
    const range = bounds.get(securityId);
    if (!decisions.has(securityId)) throw new Error("Scored outcome is outside the roster");
    return [securityId, { lower: net ?? range?.lowerNetGrowth ?? 0, upper: net ?? range?.upperNetGrowth ?? null, status }];
  }));
  const position = (securityId: string) => {
    const { issuerId, ticker, name, datedSic, route } = decisions.get(securityId)!;
    return { securityId, issuerId, ticker, name, datedSic, route };
  };
  const years = (Date.parse(score.portfolioExitAt) - Date.parse(score.scheduledEntryAt)) / (86_400_000 * 365.2425);
  const annual = (growth: number) => 100 * (growth ** (1 / years) - 1);
  const summary = (orders: Order[], benchmark: number) => {
    const terminal = portfolio(orders, outcomes);
    return { terminal, annualizedExcessPctPoints: { lower: annual(terminal.lower) - annual(benchmark),
      upper: terminal.upper === null ? null : annual(terminal.upper) - annual(benchmark) }, ...distribution(orders, outcomes) };
  };
  const equal = selections[equalControl].intended;
  const ranked = Object.entries(selections).filter(([name]) => name !== equalControl);
  const strategies = Object.entries(selections).map(([name, selection]) => {
    const { intended } = selection;
    const scored = score.strategies[name];
    const benchmark = scored.benchmarkGrowth;
    if (JSON.stringify(scored.intended) !== JSON.stringify(intended) || !Number.isFinite(benchmark) || benchmark <= 0)
      throw new Error(`Frozen orders or benchmark changed: ${name}`);
    const frozen = summary(intended, benchmark);
    const documented = scored.documentedNetGrowthBounds;
    if (documented && (Math.abs(frozen.terminal.lower - documented.lowerNetGrowth) > 1e-12 ||
        frozen.terminal.upper === null || Math.abs(frozen.terminal.upper - documented.upperNetGrowth) > 1e-12))
      throw new Error(`Diagnostic does not reproduce frozen bounds: ${name}`);
    const trimmed = trim(intended, outcomes);
    const versusEqual = differential(intended, equal, outcomes);
    const { boundedContributionSpread: spread, unboundedPositiveWeight, unboundedNegativeWeight } = versusEqual;
    const reversal = unboundedPositiveWeight === 0 && unboundedNegativeWeight > 0 ? {
      lower: spread.lower / unboundedNegativeWeight, upper: spread.upper / unboundedNegativeWeight,
    } : null;
    return [name, { eligibleIssuers: name === equalControl ? new Set(equal.map(({ securityId }) =>
      decisions.get(securityId)!.issuerId)).size : selection.issuerCount, selectedSecurities: intended.length, frozen,
      leaveOneWinnerOut: trimmed ? {
        ...position(trimmed.winner.securityId), removedWeight: trimmed.winner.weight, growth: trimmed.growth,
        result: summary(trimmed.orders, benchmark),
      } : null,
      rankWeighted: name === equalControl ? null : summary(tilted(selection), benchmark),
      versusEligibleEqualWeight: { ...versusEqual, unboundedReferenceMeanGrowthAtBreakEven: reversal },
    }] as const;
  });
  const pairedSensitivity = ranked.flatMap(([strategy, a], i) => ranked.slice(i + 1).map(([reference, b]) => {
    const trimmedA = trim(a.intended, outcomes), trimmedB = trim(b.intended, outcomes);
    return { strategy, reference,
      leaveOneWinnerOut: trimmedA && trimmedB ? pairedAnnualBounds(trimmedA.orders, trimmedB.orders, outcomes, years) : null,
      rankWeighted: pairedAnnualBounds(tilted(a), tilted(b), outcomes, years),
    };
  }));
  const neutral = neutralSelections(ranked, decisions);
  const neutralResult = (grouping: typeof neutral.sector) => ({
    groupCounts: grouping.groupCounts,
    strategies: Object.fromEntries(grouping.portfolios.map(([name, orders]) => [name, {
      selectedSecurities: orders.length, terminal: portfolio(orders, outcomes),
      versusCommonEqualWeight: differential(orders, neutral.equal, outcomes),
      unboundedSelections: orders.filter(({ securityId }) => outcomes.get(securityId)!.upper === null)
        .map(({ securityId, weight }) => ({ securityId, ticker: decisions.get(securityId)!.ticker, weight })),
    }])),
    paired: grouping.portfolios.flatMap(([strategy, left], i) => grouping.portfolios.slice(i + 1)
      .map(([reference, right]) => ({
        strategy, reference, ...neutralPair(left, right, outcomes, years),
      }))),
  });
  return { schemaVersion: 1, decisionManifestSha256: input.decisionManifestSha256, boundsReceiptSha256: sha(boundsBytes),
    sourceCodeSha256: sha(readFileSync(new URL(import.meta.url))), formationCount: 1, years,
    materialMarginPctPoints: input.materialMarginPctPoints, strategies: Object.fromEntries(strategies), pairedSensitivity,
    neutralWeighting: { commonEligibleSecurities: neutral.equal.length,
      commonEqualWeight: portfolio(neutral.equal, outcomes), sector: neutralResult(neutral.sector), type: neutralResult(neutral.type) },
  };
}

if (import.meta.main) {
  const [pilot, store, receipt, outcomeReceipt] = process.argv.slice(2);
  if (!pilot || !store || !receipt) throw new Error("Provide the pilot directory, snapshot object store, and fresh output path.");
  const input = outcomeReceipt ?? join(pilot, "ranked-portfolio-bounds-receipt.json");
  writeFileSync(receipt, JSON.stringify(run(pilot, store, input), null, 2) + "\n", { flag: "wx" });
}
