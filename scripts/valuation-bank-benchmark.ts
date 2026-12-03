import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { valueBank } from "../src/lib/bank-valuation/model.ts";

type Price = { date: string; close: number };
type Row = {
  ticker: string;
  cik: string;
  formation: Price;
  outcome: Price;
  financialPeriod: string;
  financialFiled: string;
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
  if (row.financialFiled >= row.formation.date) throw new Error(`Non-point-in-time filing: ${row.ticker}`);
  const result = valueBank(row);
  if (!result) throw new Error(`Invalid inputs: ${row.ticker}`);
  const price = row.formation.close;
  const actual = row.outcome.close;
  const errors = {
    bankModel: Math.abs(result.fiveYearTarget - actual) / price * 100,
    fixed8: Math.abs(price * 1.08 ** 5 - actual) / price * 100,
    fixed10: Math.abs(price * 1.10 ** 5 - actual) / price * 100,
    tangibleBook: Math.abs(row.tangibleBookPerShare - actual) / price * 100,
  };
  return { ticker: row.ticker, cik: row.cik, formation: row.formation.date, outcome: row.outcome.date,
    accession: row.accession, filingDate: row.financialFiled, formationPrice: price, actualPrice: actual,
    fiveYearTarget: result.fiveYearTarget, tangibleBookPerShare: row.tangibleBookPerShare, errors };
});
const metrics = ["bankModel", "fixed8", "fixed10", "tangibleBook"] as const;
const average = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const byDate = Object.groupBy(scored, (row) => row.formation);
const dateResults = Object.entries(byDate).map(([date, group]) => ({
  date, count: group!.length,
  absoluteErrorPctOfEntry: Object.fromEntries(metrics.map((metric) => [metric, average(group!.map((row) => row.errors[metric]))])),
}));
const receipt = {
  schemaVersion: 1,
  panelSha256: createHash("sha256").update(bytes).digest("hex"),
  scope: panel.scope,
  source: panel.source,
  rows: scored,
  excluded: panel.excluded,
  summary: {
    observations: scored.length,
    companies: new Set(scored.map((row) => row.ticker)).size,
    formationDates: dateResults.length,
    equalDateAbsoluteErrorPctOfEntry: Object.fromEntries(metrics.map((metric) =>
      [metric, average(dateResults.map((date) => date.absoluteErrorPctOfEntry[metric]))])),
    byDate: dateResults,
  },
};
writeFileSync(outputPath, JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt.summary, null, 2));
