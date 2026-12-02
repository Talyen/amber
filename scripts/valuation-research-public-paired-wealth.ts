// Canonical public-checkpoint replay comparison, isolated from product scoring.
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
