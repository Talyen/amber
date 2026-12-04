import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { valueBank } from "../src/lib/bank-valuation/model.ts";
import type { OfficialValuation } from "../src/lib/official-valuation.ts";

type SourceRow = {
  ticker: string; cik: string; securityId: string; accession: string; financialPeriod: string; filingAcceptedAt: string;
  inputEvidence?: { payoutSource?: string };
  formation: { date: string; close: number }; tangibleBookPerShare: number;
  normalizedReturnOnTangibleEquity: number; payoutRatio: number;
};
const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) throw new Error("Usage: node --experimental-strip-types scripts/valuation-bank-publish.ts <source.json> <output.json>");
const inputBytes = readFileSync(inputPath);
const input = inputPath.endsWith(".gz") ? gunzipSync(inputBytes) : inputBytes;
const source = JSON.parse(input.toString("utf8")) as {
  cutoffUtc: string;
  rows: SourceRow[];
  unavailable?: { ticker: string; cik: string; securityId: string; reason: string }[];
  unclassified?: { ticker: string; cik: string; securityId: string; reason: string }[];
};
const cutoff = Date.parse(source.cutoffUtc);
if (!Number.isFinite(cutoff)) throw new Error("Invalid bank capture cutoff.");
const seen = new Set<string>();
const valuations: OfficialValuation[] = source.rows.map((row) => {
  const securityId = row.securityId;
  if (!securityId || !/^\d{10}$/.test(row.cik) || seen.has(row.ticker) ||
      !Number.isFinite(row.formation.close) || row.formation.close <= 0 ||
      !Number.isFinite(Date.parse(row.filingAcceptedAt)) ||
      Date.parse(row.filingAcceptedAt) >= cutoff || source.cutoffUtc.slice(0, 10) !== row.formation.date) {
    throw new Error(`Invalid bank source identity or filing: ${row.ticker}`);
  }
  seen.add(row.ticker);
  const model = valueBank(row);
  if (!model) throw new Error(`Invalid bank inputs: ${row.ticker}`);
  return {
    ticker: row.ticker, issuerId: row.cik, securityId, status: "valued",
    method: "bank-tangible-equity", modelVersion: row.inputEvidence?.payoutSource ? "bank-equity-v2" : "bank-equity-v1", currency: "USD",
    valuationDate: row.formation.date, fiveYearTarget: model.fiveYearTarget,
    fairValue: model.fairValue, entryCeiling: model.entryCeiling, hurdleRate: model.hurdleRate,
    comparison: {
      price: row.formation.close, date: row.formation.date,
      discount: 1 - row.formation.close / model.fairValue,
      upside: model.fairValue / row.formation.close - 1,
    },
    filingPeriodEnd: row.financialPeriod, filingAcceptedAt: row.filingAcceptedAt, provisional: false,
    bank: { ...model, tangibleBookPerShare: row.tangibleBookPerShare },
  };
});
writeFileSync(outputPath, JSON.stringify({
  schemaVersion: 1, sourceSha256: createHash("sha256").update(input).digest("hex"), valuations,
  unavailable: [...(source.unavailable ?? []), ...(source.unclassified ?? [])].map((row) => ({
    ticker: row.ticker, issuerId: row.cik, securityId: row.securityId, status: "unavailable", reason: row.reason,
  })),
}, null, 2) + "\n");
console.log(`Published ${valuations.length} bank valuations from ${inputPath}.`);
