/** Compare company rankings against verified winner labels, with exact missing-label bounds. */
import assert from "node:assert/strict";
import type { Formation, Row } from "./valuation-research-company-sweep.ts";

type Method = keyof Row["forecasts"] | "marketCapitalization";
type Bounds = [number, number];
type RankRow = { weight: number; winner: boolean | null; scores: number[] };

function ranks(scores: number[]) {
  const order = scores.map((score, i) => ({ score, i })).sort((a, b) => a.score - b.score);
  const output = new Array<number>(scores.length);
  for (let first = 0; first < order.length;) {
    let after = first + 1;
    while (after < order.length && order[after].score === order[first].score) after++;
    const averageRank = (first + 1 + after) / 2;
    for (let i = first; i < after; i++) output[order[i].i] = averageRank;
    first = after;
  }
  return output;
}

function gapBounds(rows: RankRow[], model: number, control: number): Bounds | null {
  const modelRanks = ranks(rows.map(row => row.scores[model]));
  const controlRanks = ranks(rows.map(row => row.scores[control]));
  const rankChanges = modelRanks.map((rank, index) => rank - controlRanks[index]);
  const winners = rankChanges.filter((_, index) => rows[index].winner === true);
  const missing = rankChanges.filter((_, index) => rows[index].winner === null).sort((a, b) => a - b);
  // AUC is the winners' rank sum minus the same normalization term for each model.
  // At any missing-winner count, the extreme paired differences use the smallest or largest rank changes.
  let lowerSum = winners.reduce((sum, change) => sum + change, 0), upperSum = lowerSum;
  let lower = Infinity, upper = -Infinity;
  for (let count = 0; count <= missing.length; count++) {
    const positives = winners.length + count;
    const pairs = positives * (rows.length - positives);
    if (pairs > 0) {
      lower = Math.min(lower, lowerSum / pairs);
      upper = Math.max(upper, upperSum / pairs);
    }
    if (count < missing.length) {
      lowerSum += missing[count];
      upperSum += missing[missing.length - count - 1];
    }
  }
  return Number.isFinite(lower) ? [lower, upper] : null;
}

function measuredPairs(winners: RankRow[], others: RankRow[], method: number) {
  let correct = 0, correctCapital = 0, pairedCapital = 0;
  for (const winner of winners) {
    for (const other of others) {
      const order = winner.scores[method] - other.scores[method];
      const credit = order === 0 ? 0.5 : Number(order > 0);
      const weight = winner.weight * other.weight;
      correct += credit;
      correctCapital += weight * credit;
      pairedCapital += weight;
    }
  }
  const pairs = winners.length * others.length;
  return { pairAgreement: pairs ? correct / pairs : null, capitalPairAgreement: pairedCapital ? correctCapital / pairedCapital : null };
}

export function measureCompanyConcordance(formation: Formation, methods: readonly Method[], discount: number) {
  const size = methods.indexOf("marketCapitalization");
  assert.ok(size >= 0);
  const cutoff = formation.indexRatio / (1 - discount);
  const weight = formation.rows.reduce((sum, row) => sum + row.weight, 0);
  const rows: RankRow[] = formation.rows.map(row => ({ weight: row.weight / weight,
    winner: row.actual === null ? null : row.actual > cutoff,
    scores: methods.map(method => method === "marketCapitalization" ? row.weight : Math.round(row.forecasts[method] * 1e12)) }));
  const winners = rows.filter(row => row.winner === true);
  const others = rows.filter(row => row.winner === false);
  const control = measuredPairs(winners, others, size);
  return { formation: formation.formation, terminal: formation.terminal, eligible: rows.length, verified: winners.length + others.length,
    winners: winners.length, pairs: winners.length * others.length,
    methods: Object.fromEntries(methods.map((method, index) => {
      const matched = index === size ? control : measuredPairs(winners, others, index);
      return [method, { ...matched, pairedGapVsSize: matched.pairAgreement === null ? null : matched.pairAgreement - control.pairAgreement!,
        allOutcomeGapBoundsVsSize: gapBounds(rows, index, size) }];
    })) };
}

const average = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

export function poolCompanyConcordance(dates: ReturnType<typeof measureCompanyConcordance>[], methods: readonly Method[]) {
  const informative = dates.filter(date => date.pairs > 0);
  return { informativeDates: informative.length, verified: dates.reduce((sum, date) => sum + date.verified, 0),
    winners: dates.reduce((sum, date) => sum + date.winners, 0), pairs: dates.reduce((sum, date) => sum + date.pairs, 0),
    methods: Object.fromEntries(methods.map(method => {
      const scores = informative.map(date => date.methods[method]);
      const bounds = scores.map(score => score.allOutcomeGapBoundsVsSize!);
      return [method, { pairAgreement: average(scores.map(score => score.pairAgreement!)),
        capitalPairAgreement: average(scores.map(score => score.capitalPairAgreement!)),
        pairedGapVsSize: average(scores.map(score => score.pairedGapVsSize!)),
        allOutcomeGapBoundsVsSize: bounds.length
          ? [average(bounds.map(bound => bound[0])), average(bounds.map(bound => bound[1]))] : null }];
    })), dates };
}

export function compareCompanyConcordance(formations: Formation[], methods: readonly Method[], discount: number) {
  const omitLargest = formations.map(formation => {
    const largest = [...formation.rows].sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : Number(a.id > b.id)))[0];
    return { ...formation, rows: formation.rows.filter(row => row !== largest) };
  });
  const summary = (windows: Formation[]) =>
    poolCompanyConcordance(windows.map(formation => measureCompanyConcordance(formation, methods, discount)), methods);
  return { ...summary(formations), withoutLargest: summary(omitLargest) };
}
