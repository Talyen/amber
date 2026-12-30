export interface ShareFact { start?: string; end: string; val: number; filed: string }
export interface RestatedSplit { restatedFrom: string; factor: number }
type ShareUnits = Record<string, { units?: Record<string, ShareFact[]> }> | undefined;

/** Counts that a split restates. Award, issuance and authorization counts can change for other reasons. */
const restatedTags = /^(WeightedAverage(NumberOf)?(Diluted)?Shares?(Outstanding)?.*|AdjustedWeightedAverageShares|(Common|Entity).*SharesOutstanding|NumberOfSharesOutstanding)$/;
/** Splits use small whole-number ratios. An error correction or a change of share class rarely lands on one. */
const ratioTolerance = 0.015;

function splitFactor(ratio: number): number | undefined {
  const size = ratio >= 1 ? ratio : 1 / ratio;
  if (!Number.isFinite(size) || size < 1.2) return;
  const simple = [5 / 4, 4 / 3, 3 / 2, 5 / 2, Math.round(size)].find(candidate =>
    candidate > 1 && candidate <= 100 && Math.abs(size / candidate - 1) <= ratioTolerance);
  return simple && (ratio >= 1 ? simple : 1 / simple);
}

/** A split shows up as the same period reported again on a new basis. Growth and mergers never restate a past period. */
export function findRestatedSplits(taxonomies: readonly ShareUnits[]): RestatedSplit[] {
  const restatements = new Map<string, { previousFiled: string; ratio: number }[]>();
  for (const taxonomy of taxonomies) {
    for (const [tag, fact] of Object.entries(taxonomy ?? {})) {
      if (!restatedTags.test(tag)) continue;
      const periods = new Map<string, ShareFact[]>();
      for (const entry of fact.units?.shares ?? []) {
        if (!(entry.val > 0)) continue;
        const key = `${entry.start ?? ""}/${entry.end}`;
        const rows = periods.get(key);
        if (rows) rows.push(entry); else periods.set(key, [entry]);
      }
      for (const rows of periods.values()) {
        rows.sort((a, b) => a.filed.localeCompare(b.filed));
        for (let i = 1; i < rows.length; i++) {
          const previousFiled = rows[i - 1].filed, { filed, val } = rows[i];
          if (previousFiled === filed) continue;
          const found = restatements.get(filed);
          const pair = { previousFiled, ratio: val / rows[i - 1].val };
          if (found) found.push(pair); else restatements.set(filed, [pair]);
        }
      }
    }
  }
  const splits: RestatedSplit[] = [];
  for (const filed of [...restatements.keys()].sort()) {
    const pairs = restatements.get(filed)!;
    const votes = new Map<number, number>();
    for (const { previousFiled, ratio } of pairs) {
      if (!splitFactor(ratio)) continue;
      // An older period can also reflect splits already found in the filings between the two reports.
      const factor = splitFactor(ratio / splitAdjustment(previousFiled, splits));
      if (factor) votes.set(factor, (votes.get(factor) ?? 0) + 1);
    }
    const [best] = [...votes].sort((a, b) => b[1] - a[1]);
    // A split restates every comparative, so one changed figure or a minority of them is a correction.
    if (best && best[1] >= 2 && best[1] * 2 > pairs.length) splits.push({ restatedFrom: filed, factor: best[0] });
  }
  // Two filing types can report the same period on different bases, which looks like a split that keeps reversing.
  const reverses = (a?: RestatedSplit, b?: RestatedSplit) => a && b && Math.abs(a.factor * b.factor - 1) < 0.1;
  return splits.filter((split, i) => !reverses(splits[i - 1], split) && !reverses(split, splits[i + 1]));
}

/** Restates share counts filed before each split on today's basis. */
export function restateShareFacts(taxonomies: readonly ShareUnits[], splits: readonly RestatedSplit[]): void {
  if (!splits.length) return;
  for (const taxonomy of taxonomies) {
    for (const fact of Object.values(taxonomy ?? {})) {
      for (const entry of fact.units?.shares ?? []) entry.val *= splitAdjustment(entry.filed, splits);
    }
  }
}

export function splitAdjustment(filed: string, splits: readonly RestatedSplit[]): number {
  return splits.reduce((factor, split) => filed < split.restatedFrom ? factor * split.factor : factor, 1);
}
