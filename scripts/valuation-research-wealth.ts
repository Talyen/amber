import { isDate } from "./valuation-research-time.ts";

type Pair = { gross: number; net: number };

export interface VerifiedQuote {
  session: string;
  close: number;
  source: string;
}

export type CorporateAction =
  | { type: "split"; session: string; securityId: string; newPerOld: number; source: string }
  | { type: "dividend"; session: string; securityId: string; amount: number; reinvestAt: VerifiedQuote; source: string }
  | { type: "distribution"; session: string; securityId: string; childId: string; sharesPerParent: number; source: string }
  | { type: "exit"; session: string; securityId: string; source: string;
      successor?: { securityId: string; sharesPerOld: number };
      cash?: { dollarsPerOld: number; benchmarkAtReceipt?: VerifiedQuote; receivedDate?: string };
      closedWithoutRecovery?: true;
    };

type WealthResult =
  | { status: "observed"; gross: number; net: number }
  | { status: "unfilled"; gross: 1; net: 1 }
  | { status: "unresolved"; reason: string; gross: null; net: null };

export function holdingWealth(input: {
  securityId: string;
  scheduledEntry: string;
  scheduledExit: string;
  fill: VerifiedQuote | null;
  fillStatus: "filled" | "verified-unfilled" | "unresolved";
  actions: readonly CorporateAction[];
  /** Presence here means continuity by dated class, including successor IDs, was verified. */
  endQuotes: ReadonlyMap<string, VerifiedQuote>;
  benchmarkEnd?: VerifiedQuote;
  nextSessionAfterReceipt?: (date: string) => string | null;
  costsBps: { entry: number; exit: number; reinvestment: number };
}): WealthResult {
  const unresolved = (reason: string): WealthResult => ({ status: "unresolved", reason, gross: null, net: null });
  const validQuote = (quote: VerifiedQuote | undefined | null, session: string) =>
    quote?.session === session && Number.isFinite(quote.close) && quote.close > 0 && Boolean(quote.source);
  const { securityId, scheduledEntry, scheduledExit, fill, fillStatus, actions, endQuotes, benchmarkEnd, costsBps } = input;
  if (scheduledExit <= scheduledEntry) throw new Error("Exit must follow entry.");
  const costs = [costsBps.entry, costsBps.exit, costsBps.reinvestment];
  if (!costs.every((cost) => Number.isFinite(cost) && cost >= 0 && cost < 10_000)) throw new Error("Invalid cost schedule.");
  if (fillStatus === "verified-unfilled" && fill === null) return { status: "unfilled", gross: 1, net: 1 };
  if (fillStatus !== "filled" || !fill || !validQuote(fill, scheduledEntry)) return unresolved("unverified-entry");
  const positions = new Map<string, Pair>([[securityId, {
    gross: 1 / fill.close, net: 1 / (fill.close * (1 + costsBps.entry / 10_000)),
  }]]);
  const benchmarkUnits: Pair = { gross: 0, net: 0 };
  const cashBalance: Pair = { gross: 0, net: 0 };
  const addShares = (target: string, gross: number, net: number) => {
    const current = positions.get(target) ?? { gross: 0, net: 0 };
    positions.set(target, { gross: current.gross + gross, net: current.net + net });
  };
  const trades = actions.filter(({ session }) => session > scheduledEntry && session <= scheduledExit);
  if (trades.some((action, i) => i > 0 && trades[i - 1].session > action.session)) {
    return unresolved("unordered-actions");
  }
  const seen = new Set<string>();
  for (const action of trades) {
    const held = positions.get(action.securityId);
    if (!held) continue;
    const key = `${action.securityId}/${action.session}/${action.type}`;
    if (!action.source || seen.has(key)) return unresolved("unverified-or-duplicate-action");
    seen.add(key);
    if (action.type === "split") {
      if (!Number.isFinite(action.newPerOld) || action.newPerOld <= 0) return unresolved("invalid-split");
      positions.set(action.securityId, { gross: held.gross * action.newPerOld, net: held.net * action.newPerOld });
    } else if (action.type === "dividend") {
      if (!validQuote(action.reinvestAt, action.session) || !Number.isFinite(action.amount) || action.amount < 0) {
        return unresolved("unverified-dividend");
      }
      const units = action.amount / action.reinvestAt.close;
      addShares(action.securityId, held.gross * units, held.net * units / (1 + costsBps.reinvestment / 10_000));
    } else if (action.type === "distribution") {
      if (!action.childId || action.childId === action.securityId ||
          !Number.isFinite(action.sharesPerParent) || action.sharesPerParent <= 0) return unresolved("invalid-distribution");
      addShares(action.childId, held.gross * action.sharesPerParent, held.net * action.sharesPerParent);
    } else {
      if (!action.successor && !action.cash && !action.closedWithoutRecovery) return unresolved("unverified-exit-recovery");
      if (action.closedWithoutRecovery && (action.successor || action.cash)) return unresolved("conflicting-exit-recovery");
      if (action.successor) {
        if (!action.successor.securityId || action.successor.securityId === action.securityId ||
            !Number.isFinite(action.successor.sharesPerOld) || action.successor.sharesPerOld <= 0) {
          return unresolved("invalid-successor");
        }
        addShares(action.successor.securityId, held.gross * action.successor.sharesPerOld, held.net * action.successor.sharesPerOld);
      }
      if (action.cash) {
        const { dollarsPerOld, benchmarkAtReceipt, receivedDate } = action.cash;
        if (!Number.isFinite(dollarsPerOld) || dollarsPerOld < 0 ||
            !receivedDate || !isDate(receivedDate) || receivedDate < action.session || receivedDate > scheduledExit) {
          return unresolved("unverified-cash-exit");
        }
        if (!benchmarkAtReceipt) {
          if (receivedDate !== scheduledExit) return unresolved("unverified-cash-exit");
          cashBalance.gross += held.gross * dollarsPerOld;
          cashBalance.net += held.net * dollarsPerOld;
        } else {
          if (benchmarkAtReceipt.session <= receivedDate || benchmarkAtReceipt.session > scheduledExit ||
              benchmarkAtReceipt.session !== input.nextSessionAfterReceipt?.(receivedDate) ||
              !validQuote(benchmarkAtReceipt, benchmarkAtReceipt.session)) return unresolved("unverified-cash-exit");
          const units = dollarsPerOld / benchmarkAtReceipt.close;
          benchmarkUnits.gross += held.gross * units;
          benchmarkUnits.net += held.net * units / (1 + costsBps.reinvestment / 10_000);
        }
      }
      positions.delete(action.securityId);
    }
  }
  let gross = cashBalance.gross;
  let net = cashBalance.net;
  for (const [id, held] of positions) {
    const quote = endQuotes.get(id);
    if (!quote || !validQuote(quote, scheduledExit)) return unresolved("unverified-ending-security");
    gross += held.gross * quote.close;
    net += held.net * quote.close * (1 - costsBps.exit / 10_000);
  }
  if (benchmarkUnits.gross > 0) {
    if (!benchmarkEnd || !validQuote(benchmarkEnd, scheduledExit)) return unresolved("unverified-ending-benchmark");
    gross += benchmarkUnits.gross * benchmarkEnd.close;
    net += benchmarkUnits.net * benchmarkEnd.close * (1 - costsBps.exit / 10_000);
  }
  return Number.isFinite(gross) && Number.isFinite(net) ? { status: "observed", gross, net } : unresolved("nonfinite-wealth");
}

export function summarizeSelectedWealth(weights: readonly { securityId: string; weight: number }[],
  wealth: ReadonlyMap<string, WealthResult>) {
  const totalWeight = weights.reduce((sum, row) => sum + row.weight, 0);
  if (new Set(weights.map(({ securityId }) => securityId)).size !== weights.length ||
      weights.some(({ weight }) => !Number.isFinite(weight) || weight <= 0) ||
      (weights.length > 0 && Math.abs(totalWeight - 1) > 1e-9)) throw new Error("Invalid frozen weights.");
  const summary = { knownGrossContribution: 0, knownNetContribution: 0, observedWeight: 0, unfilledWeight: 0, unresolvedWeight: 0 };
  for (const { securityId, weight } of weights) {
    const result = wealth.get(securityId);
    if (!result || result.status === "unresolved") {
      summary.unresolvedWeight += weight;
      continue;
    }
    summary.knownGrossContribution += result.gross * weight;
    summary.knownNetContribution += result.net * weight;
    if (result.status === "unfilled") summary.unfilledWeight += weight;
    else summary.observedWeight += weight;
  }
  return { ...summary, gross: summary.unresolvedWeight === 0 ? summary.knownGrossContribution : null,
    net: summary.unresolvedWeight === 0 ? summary.knownNetContribution : null };
}

type PositionWeight = { securityId: string; weight: number };
type NetOutcome = { net: number | null; bounds?: { lower: number; upper: number } };
type MissingPayoffs = { weight: number; lower: number; upper: number; unboundedWeight: number };

export function* pairedPositionWeights(candidate: readonly PositionWeight[], reference: readonly PositionWeight[]) {
  const candidateWeights = new Map(candidate.map(({ securityId, weight }) => [securityId, weight]));
  const referenceWeights = new Map(reference.map(({ securityId, weight }) => [securityId, weight]));
  for (const securityId of new Set([...candidateWeights.keys(), ...referenceWeights.keys()])) {
    const candidateWeight = candidateWeights.get(securityId) ?? 0;
    const referenceWeight = referenceWeights.get(securityId) ?? 0;
    yield { securityId, difference: candidateWeight - referenceWeight, shared: Math.min(candidateWeight, referenceWeight) };
  }
}

/** Both portfolios fund the same security at the same execution close and costs. */
function pairedNetWealth(candidate: readonly PositionWeight[], reference: readonly PositionWeight[],
  outcomeFor: (securityId: string) => NetOutcome | undefined) {
  if (!candidate.length || !reference.length) return null;
  let lower = 0;
  let upper = 0;
  let knownDifference = 0;
  let sameWeights = true;
  let sharedUnresolvedWeight = 0;
  const candidateMissing: MissingPayoffs = { weight: 0, lower: 0, upper: 0, unboundedWeight: 0 };
  const referenceMissing: MissingPayoffs = { weight: 0, lower: 0, upper: 0, unboundedWeight: 0 };
  for (const { securityId, difference: netWeight, shared } of pairedPositionWeights(candidate, reference)) {
    if (netWeight !== 0) sameWeights = false;
    const outcome = outcomeFor(securityId);
    if (outcome?.net != null) {
      const contribution = netWeight * outcome.net;
      knownDifference += contribution;
      lower += contribution;
      upper += contribution;
      continue;
    }
    sharedUnresolvedWeight += shared;
    // Equal weights cancel even when an individual holding has no upper bound.
    if (netWeight === 0) continue;
    const side = netWeight > 0 ? candidateMissing : referenceMissing;
    const weight = Math.abs(netWeight);
    side.weight += weight;
    if (outcome?.bounds) {
      const a = netWeight * outcome.bounds.lower;
      const b = netWeight * outcome.bounds.upper;
      lower += Math.min(a, b);
      upper += Math.max(a, b);
      side.lower += weight * outcome.bounds.lower;
      side.upper += weight * outcome.bounds.upper;
    } else {
      side.unboundedWeight += weight;
    }
  }
  const bounds = {
    lower: referenceMissing.unboundedWeight > 0 ? null : lower,
    upper: candidateMissing.unboundedWeight > 0 ? null : upper,
    sharedUnresolvedWeight, unboundedCandidateWeight: candidateMissing.unboundedWeight,
    unboundedReferenceWeight: referenceMissing.unboundedWeight,
  };
  return { bounds, knownDifference, sameWeights, candidateMissing, referenceMissing };
}

export function pairedNetWealthBounds(candidate: readonly PositionWeight[], reference: readonly PositionWeight[],
  outcomeFor: (securityId: string) => NetOutcome | undefined) {
  return pairedNetWealth(candidate, reference, outcomeFor)?.bounds ?? null;
}

export function pairedNetWealthComparison(candidate: readonly PositionWeight[], reference: readonly PositionWeight[],
  outcomeFor: (securityId: string) => NetOutcome | undefined) {
  const comparison = pairedNetWealth(candidate, reference, outcomeFor);
  if (!comparison) return null;
  const { bounds, knownDifference, sameWeights, candidateMissing, referenceMissing } = comparison;
  const side = (missing: MissingPayoffs, other: MissingPayoffs, observedAdvantage: number) => missing.weight > 0 ? {
    differentialWeight: missing.weight,
    lowerMeanWealth: missing.lower / missing.weight,
    upperMeanWealth: missing.unboundedWeight > 0 ? null : missing.upper / missing.weight,
    requiredMeanToTieAtOtherLowerBound: (other.lower - observedAdvantage) / missing.weight,
    requiredMeanIncreasePerUnitOfOtherMean: other.weight / missing.weight,
  } : null;
  const tolerance = 1e-9;
  const { lower, upper } = bounds;
  let direction: "inconclusive" | "identical-weights" | "candidate-ahead" | "reference-ahead" | "tie" = "inconclusive";
  if (sameWeights) direction = "identical-weights";
  else if (lower !== null && lower > tolerance) direction = "candidate-ahead";
  else if (upper !== null && upper < -tolerance) direction = "reference-ahead";
  else if (lower !== null && upper !== null && Math.abs(lower) <= tolerance && Math.abs(upper) <= tolerance) direction = "tie";
  return {
    ...bounds,
    missingWealthSensitivity: {
      direction, knownNetWealthDifference: knownDifference,
      candidate: side(candidateMissing, referenceMissing, knownDifference),
      reference: side(referenceMissing, candidateMissing, -knownDifference),
    },
  };
}
