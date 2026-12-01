type PredictionPair = { first: number; second: number; actual: number | null };

export function pairedAbsoluteErrorBounds(rows: readonly PredictionPair[]) {
  let observedCount = 0;
  let observedSum = 0;
  let unresolvedSpan = 0;
  for (const { first, second, actual } of rows) {
    if (actual === null) {
      // The difference of absolute errors cannot exceed the gap between the forecasts.
      unresolvedSpan += Math.abs(first - second);
    } else {
      observedCount++;
      observedSum += Math.abs(first - actual) - Math.abs(second - actual);
    }
  }
  return {
    observedMaeDifferencePctPoints: observedCount ? observedSum / observedCount : null,
    fullSampleMaeDifferenceBoundsPctPoints: rows.length ? {
      lower: (observedSum - unresolvedSpan) / rows.length,
      upper: (observedSum + unresolvedSpan) / rows.length,
    } : null,
  };
}
