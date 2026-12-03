type CalendarWindow = { fromAt: string; throughAt: string };

export function disjointAverageRange<T extends CalendarWindow>(cohorts: T[], value: (row: T) => number) {
  const windows = cohorts.map(row => ({ from: Date.parse(row.fromAt), through: Date.parse(row.throughAt), effect: value(row) }))
    .sort((a, b) => a.through - b.through || a.from - b.from);
  // Retain the largest disjoint count, and the extreme sums at that count.
  const best = [{ count: 0, low: 0, high: 0 }];
  for (const [index, window] of windows.entries()) {
    const compatible = windows.findLastIndex(({ through }, earlier) => earlier < index && through < window.from);
    const previous = best[compatible + 1];
    const include = { count: previous.count + 1, low: previous.low + window.effect, high: previous.high + window.effect };
    const exclude = best[index];
    best.push(include.count > exclude.count ? include : include.count < exclude.count ? exclude :
      { count: include.count, low: Math.min(include.low, exclude.low), high: Math.max(include.high, exclude.high) });
  }
  const { count, low, high } = best.at(-1)!;
  return { cohorts: count, low: count ? low / count : null, high: count ? high / count : null };
}

export function companyMaeDifferenceBounds(companies: readonly {
  price: number; weight: number; forecasts: Record<string, number>; observed: number | null;
}[], method: string, control: string) {
  const capital = companies.reduce((sum, row) => sum + row.weight, 0);
  let lower = 0, upper = 0;
  for (const { weight, price, forecasts, observed } of companies) {
    const scale = 100 * weight / (capital * price);
    const [estimate, baseline] = [forecasts[method], forecasts[control]];
    if (observed === null) {
      const span = scale * Math.abs(estimate - baseline);
      lower -= span;
      upper += span;
    } else {
      const difference = scale * (Math.abs(estimate - observed) - Math.abs(baseline - observed));
      lower += difference;
      upper += difference;
    }
  }
  return [lower, upper];
}

export type Effect = { observed?: number; bounds?: [number, number] };
export type CompanyWindow = CalendarWindow & {
  eligible: number;
  matched: number;
  priceDifference: Record<string, Effect>;
  shortlistDifference: Record<string, Effect>;
};

export function shortlistEffects(shortlist: { picksPerMethod: number;
  methods: Record<string, { hits: number; unresolved: number; extraHitBounds: [number, number] }> } | undefined,
  candidate: string): Record<string, Effect> {
  const base = shortlist?.methods[candidate];
  if (!shortlist?.picksPerMethod || !base) return {};
  return Object.fromEntries(Object.entries(shortlist.methods).filter(([method]) => method !== candidate).map(([method, control]) => [
    method, {
      observed: base.unresolved < shortlist.picksPerMethod || control.unresolved < shortlist.picksPerMethod
        ? base.hits - control.hits : undefined,
      bounds: [-control.extraHitBounds[1], -control.extraHitBounds[0]],
    },
  ]));
}

function effects(windows: CompanyWindow[], select: (window: CompanyWindow) => Record<string, Effect>) {
  const controls = [...new Set(windows.flatMap(window => Object.keys(select(window))))].sort();
  return Object.fromEntries(controls.map(control => {
    const values = windows.map(window => ({ fromAt: window.fromAt, throughAt: window.throughAt, ...select(window)[control] }));
    const measured = values.flatMap(row => row.observed === undefined ? [] : [{ ...row, observed: row.observed }]);
    const bounded = values.flatMap(row => row.bounds === undefined ? [] : [{ ...row, bounds: row.bounds }]);
    const lower = disjointAverageRange(bounded, row => row.bounds[0]);
    const upper = disjointAverageRange(bounded, row => row.bounds[1]);
    return [control, {
      matchedWindowRange: disjointAverageRange(measured, row => row.observed),
      fullWindowBounds: { cohorts: lower.cohorts, low: lower.low, high: upper.high },
    }];
  }));
}

export function describeCompanyWindows(registered: CalendarWindow[], scored: CompanyWindow[]) {
  return {
    registeredWindows: registered.length,
    maximumDisjointRegisteredWindows: disjointAverageRange(registered, () => 0).cohorts,
    scoredWindows: scored.length,
    maximumDisjointMatchedWindows: disjointAverageRange(scored.filter(window => window.matched > 0), () => 0).cohorts,
    priceMaeDifferencePp: effects(scored, window => window.priceDifference),
    sameSizeHitDifferencePerWindow: effects(scored, window => window.shortlistDifference),
  };
}
