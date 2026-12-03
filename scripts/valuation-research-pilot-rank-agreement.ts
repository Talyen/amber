import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readPilotReturnArchive } from "./valuation-research-pilot-return-archive.ts";

const methods = ["incumbent-fair-value-gap", "incumbent-shareholder-return", "normalized-cash-yield"] as const;
const comparisons = [[0, 1], [0, 2], [1, 2]] as const;
type RankingCase = { issuerId: string; sicGroup: number; scores: readonly [number, number, number];
  lower: number; upper: number | null; observed: boolean };

export function pairwiseRankAgreement(rows: readonly RankingCase[], withinSic: boolean) {
  const tally = () => ({ lower: 0, upper: 0, observed: 0 });
  const absolute = methods.map(tally);
  const differences = comparisons.map(tally);
  let pairCount = 0;
  let observedPairs = 0;
  let orderedPayoffPairs = 0;
  const add = (total: ReturnType<typeof tally>, direction: number, minimum: number, maximum: number, observed: boolean) => {
    const left = direction * minimum;
    const right = direction * maximum;
    total.lower += Math.min(left, right);
    total.upper += Math.max(left, right);
    if (observed) total.observed += left;
  };
  for (const [index, left] of rows.entries()) {
    for (const right of rows.slice(index + 1)) {
      if (left.issuerId === right.issuerId || (withinSic && left.sicGroup !== right.sicGroup)) continue;
      const minimum = Math.sign(left.lower - (right.upper ?? Infinity));
      const maximum = Math.sign((left.upper ?? Infinity) - right.lower);
      const observed = left.observed && right.observed;
      pairCount++;
      if (observed) observedPairs++;
      if (minimum === maximum) orderedPayoffPairs++;
      const directions = left.scores.map((score, method) => Math.sign(score - right.scores[method]));
      absolute.forEach((total, method) => add(total, directions[method], minimum, maximum, observed));
      differences.forEach((total, index) => {
        const [first, second] = comparisons[index];
        add(total, directions[first] - directions[second], minimum, maximum, observed);
      });
    }
  }
  const summarize = ({ lower, upper, observed }: ReturnType<typeof tally>, neutral: number) => ({
    observed: observedPairs ? neutral + 50 * observed / observedPairs : null,
    bounds: pairCount ? { lower: neutral + 50 * lower / pairCount, upper: neutral + 50 * upper / pairCount } : null,
  });
  return { pairCount, observedPairs, orderedPayoffPairs,
    agreementPercent: Object.fromEntries(methods.map((method, index) => [method, summarize(absolute[index], 50)])),
    pairedDifferencesPctPoints: comparisons.map(([first, second], index) => ({
      first: methods[first], second: methods[second], ...summarize(differences[index], 0),
    })) };
}

type Size = "large" | "mid" | "small";
const formationScoreKeys = ["fair-value-gap", "shareholder-irr", "normalized-cash-yield"] as const;
type SizeRankSecurity = { securityId: string; issuerId: string; size: Size; datedSic: number; route: string;
  scores: Record<typeof formationScoreKeys[number], number> };
type Payoff = { net: number | null; bounds?: { lower: number; upper: number } };

export function rankAgreementBySize(securities: readonly SizeRankSecurity[], payoff: (securityId: string) => Payoff) {
  const indexed = securities.map(({ securityId, issuerId, datedSic, route, size, scores }) => {
    const [gap, shareholder, cashYield] = formationScoreKeys.map((method) => scores[method]);
    assert.ok(issuerId && Number.isSafeInteger(datedSic) && datedSic > 0 && route === "operating" &&
      [gap, shareholder, cashYield].every(Number.isFinite), securityId);
    const { net, bounds } = payoff(securityId);
    assert.ok(net === null || (Number.isFinite(net) && net >= 0), securityId);
    assert.ok(!bounds || (Number.isFinite(bounds.lower) && Number.isFinite(bounds.upper) &&
      bounds.lower >= 0 && bounds.upper >= bounds.lower), securityId);
    const row: RankingCase = { issuerId, sicGroup: Math.floor(datedSic / 100), scores: [gap, shareholder, cashYield],
      observed: net !== null, lower: net ?? bounds?.lower ?? 0, upper: net ?? bounds?.upper ?? null };
    return { ...row, size };
  });
  assert.equal(new Set(securities.map(({ securityId }) => securityId)).size, securities.length);
  return Object.fromEntries((["combined", "large", "mid", "small"] as const).map((group) => {
    const rows = group === "combined" ? indexed : indexed.filter(({ size }) => size === group);
    return [group, {
      securities: rows.length,
      distinctIssuers: new Set(rows.map(({ issuerId }) => issuerId)).size,
      observedWealth: rows.filter(({ observed }) => observed).length,
      boundedWealth: rows.filter(({ observed, upper }) => !observed && upper !== null).length,
      allPairs: pairwiseRankAgreement(rows, false),
      withinDatedSic: pairwiseRankAgreement(rows, true),
    }];
  }));
}

function replayPilotRanking(root: string, store: string) {
  const { score, decisions, portfolios, results, evidence, pins } = readPilotReturnArchive(root, store);
  const byMethod = methods.map((method) => {
    const { eligible } = portfolios[method];
    const indexed = new Map(eligible.map(({ securityId, score }) => [securityId, score]));
    assert.equal(indexed.size, eligible.length);
    return indexed;
  });
  const boundById = new Map(evidence.rows.map(({ securityId, documentedBounds }) => [securityId, documentedBounds]));
  assert.equal(boundById.size, evidence.rows.length);
  const rows = decisions.flatMap((row) => {
    const [first, second, third] = byMethod.map((method) => method.get(row.securityId));
    if (first === undefined || second === undefined || third === undefined) return [];
    assert.ok(row.issuerId && row.datedSic != null && row.route === "operating" && [first, second, third].every(Number.isFinite));
    const path = results.get(row.securityId)!.fromExecution;
    const net = path.net;
    const bounds = boundById.get(row.securityId);
    if (bounds) {
      assert.ok(bounds.source?.trim() && Number.isFinite(bounds.lowerNetGrowth) && Number.isFinite(bounds.upperNetGrowth)
        && bounds.lowerNetGrowth >= 0 && bounds.lowerNetGrowth <= bounds.upperNetGrowth);
    }
    const scores = [first, second, third] as const;
    return [{ issuerId: row.issuerId, sicGroup: Math.floor(row.datedSic / 100), scores, observed: net !== null,
      lower: net ?? bounds?.lowerNetGrowth ?? 0, upper: net ?? bounds?.upperNetGrowth ?? null }];
  });
  assert.ok(rows.length > 0);
  return { schemaVersion: 1, scope: "June 2020 large-cap operating-company development pilot.",
    target: "Pairwise agreement with five-year after-cost terminal shareholder wealth from the execution close.",
    scheduledEntryAt: score.scheduledEntryAt, portfolioExitAt: score.portfolioExitAt, pins,
    commonSample: { securities: rows.length, distinctIssuers: new Set(rows.map(({ issuerId }) => issuerId)).size,
      observedWealth: rows.filter(({ observed }) => observed).length, datedSicGroups: new Set(rows.map(({ sicGroup }) => sicGroup)).size },
    method: "Count pairs of different issuers on the frozen common roster. Score matching orders as one, opposing orders as zero, and ties as one half. Bound unresolved comparisons with documented payoffs or nonnegative wealth. Sum the bounds pairwise, with the same outcome direction for both methods in a difference.",
    allPairs: pairwiseRankAgreement(rows, false), withinDatedSic: pairwiseRankAgreement(rows, true) };
}

if (import.meta.main) {
  const [pilot, store, output, ...rest] = process.argv.slice(2);
  assert.ok(pilot && store && output && !rest.length, "Supply the pilot directory, archive object directory, and a new report path.");
  writeFileSync(output, JSON.stringify(replayPilotRanking(pilot, store), null, 2) + "\n", { flag: "wx" });
}
