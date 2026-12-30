import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { measuredRotcePersistence, valueBank } from "../src/lib/bank-valuation/model.ts";

type Price = { date: string; close: number };
type Row = {
  ticker: string;
  cik: string;
  formation: Price;
  outcome: Price;
  financialPeriod: string;
  financialFiled?: string;
  filingAcceptedAt?: string;
  accession: string;
  tangibleBookPerShare: number;
  normalizedReturnOnTangibleEquity: number;
  payoutRatio: number;
};
type Panel = { scope: string; source: string; rows: Row[]; excluded: unknown[] };

const inputPath = process.argv[2];
const outputPath = process.argv[3];
if (!inputPath || !outputPath) throw new Error("Usage: node --experimental-strip-types scripts/valuation-bank-benchmark.ts <panel.json> <receipt.json>");
const bytes = readFileSync(inputPath);
const panel = JSON.parse(bytes.toString("utf8")) as Panel;
const scored = panel.rows.map((row) => {
  const filingDate = row.filingAcceptedAt?.slice(0, 10) ?? row.financialFiled;
  if (!filingDate || filingDate >= row.formation.date) throw new Error(`Non-point-in-time filing: ${row.ticker}`);
  const inputs = { ...row, franchiseRotcePersistence: measuredRotcePersistence };
  const result = valueBank(inputs);
  const fixedPayout = valueBank({ ...inputs, payoutRatio: 0.45 });
  const straightLineFade = valueBank(row);
  if (!result || !fixedPayout || !straightLineFade) throw new Error(`Invalid inputs: ${row.ticker}`);
  const price = row.formation.close;
  const actual = row.outcome.close;
  const errors = {
    fixedPayout: Math.abs(fixedPayout.fiveYearTarget - actual) / price * 100,
    straightLineFade: Math.abs(straightLineFade.fiveYearTarget - actual) / price * 100,
    bankModel: Math.abs(result.fiveYearTarget - actual) / price * 100,
    fixed8: Math.abs(price * 1.08 ** 5 - actual) / price * 100,
    fixed10: Math.abs(price * 1.10 ** 5 - actual) / price * 100,
    tangibleBook: Math.abs(row.tangibleBookPerShare - actual) / price * 100,
  };
  return { ticker: row.ticker, cik: row.cik, formation: row.formation.date, outcome: row.outcome.date,
    accession: row.accession, filingDate, formationPrice: price, actualPrice: actual,
    fixedPayoutTarget: fixedPayout.fiveYearTarget, straightLineFadeTarget: straightLineFade.fiveYearTarget, payoutRatio: row.payoutRatio,
    fiveYearTarget: result.fiveYearTarget, tangibleBookPerShare: row.tangibleBookPerShare, errors };
});
const metrics = ["bankModel", "straightLineFade", "fixedPayout", "fixed8", "fixed10", "tangibleBook"] as const;
const average = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const byDate = Object.groupBy(scored, (row) => row.formation);
const dateResults = Object.entries(byDate).sort(([a], [b]) => a.localeCompare(b)).map(([date, group]) => ({
  date, count: group!.length,
  squaredError: Object.fromEntries(metrics.map((metric) => [metric, average(group!.map((row) => row.errors[metric] ** 2))])),
  absoluteErrorPctOfEntry: Object.fromEntries(metrics.map((metric) => [metric, average(group!.map((row) => row.errors[metric]))])),
}));
const receipt = {
  schemaVersion: 2,
  panelSha256: createHash("sha256").update(bytes).digest("hex"),
  scope: panel.scope,
  source: panel.source,
  rows: scored,
  excluded: panel.excluded,
  summary: {
    observations: scored.length,
    changedForecasts: scored.filter((r) => r.fiveYearTarget !== r.fixedPayoutTarget).length,
    equalDateRootMeanSquaredErrorPctOfEntry: Object.fromEntries(metrics.map((metric) =>
      [metric, Math.sqrt(average(dateResults.map((date) => date.squaredError[metric])))])),
    companies: new Set(scored.map((row) => row.ticker)).size,
    formationDates: dateResults.length,
    equalDateAbsoluteErrorPctOfEntry: Object.fromEntries(metrics.map((metric) =>
      [metric, average(dateResults.map((date) => date.absoluteErrorPctOfEntry[metric]))])),
    byDate: dateResults,
  },
};
writeFileSync(outputPath, JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt.summary, null, 2));
