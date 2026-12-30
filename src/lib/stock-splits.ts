export interface StockSplit {
  exDate: string;
  numerator: number;
  denominator: number;
}

/** Shares held after the splits between two closes for each share held before them. */
export function splitFactor(splits: readonly StockSplit[] | undefined, after: string, through = "9999-12-31") {
  let factor = 1;
  for (const { exDate, numerator, denominator } of splits ?? []) {
    if (exDate > after && exDate <= through) factor *= numerator / denominator;
  }
  return factor;
}

export type YahooSplitEvents = Record<string, { date?: number; numerator?: number; denominator?: number }>;

export function parseSplitEvents(events: YahooSplitEvents | undefined): StockSplit[] {
  return Object.values(events ?? {}).flatMap(({ date, numerator, denominator }) =>
    typeof date === "number" && Number.isFinite(date) &&
    typeof numerator === "number" && Number.isFinite(numerator) && numerator > 0 &&
    typeof denominator === "number" && Number.isFinite(denominator) && denominator > 0
      ? [{ exDate: new Date(date * 1000).toISOString().slice(0, 10), numerator, denominator }]
      : []);
}

export function groupSplits(rows: readonly (StockSplit & { ticker: string })[]) {
  const byTicker = new Map<string, StockSplit[]>();
  for (const { ticker, ...split } of rows) {
    const splits = byTicker.get(ticker);
    if (splits) splits.push(split);
    else byTicker.set(ticker, [split]);
  }
  return byTicker;
}
