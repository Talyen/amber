import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { measuredRotcePersistence, valueBank } from "../src/lib/bank-valuation/model.ts";
import type { OfficialValuation } from "../src/lib/official-valuation.ts";

type SourceRow = {
  ticker: string; cik: string; securityId: string; accession: string; financialPeriod: string; filingAcceptedAt: string;
  formation: { date: string; close: number }; tangibleBookPerShare: number;
  normalizedReturnOnTangibleEquity: number; payoutRatio: number;
};

export function publishBankValuations(inputPath: string, outputPath: string) {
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
    const model = valueBank({ ...row, franchiseRotcePersistence: measuredRotcePersistence });
    if (!model) throw new Error(`Invalid bank inputs: ${row.ticker}`);
    return {
      ticker: row.ticker, issuerId: row.cik, securityId, status: "valued",
      method: "bank-tangible-equity", modelVersion: "bank-equity-v3", currency: "USD",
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
  const published = {
    schemaVersion: 1 as const,
    sourceSha256: createHash("sha256").update(input).digest("hex"),
    valuations,
    unavailable: [...(source.unavailable ?? []), ...(source.unclassified ?? [])].map((row) => ({
      ticker: row.ticker, issuerId: row.cik, securityId: row.securityId, status: "unavailable", reason: row.reason,
    })),
  };
  writeFileSync(outputPath, JSON.stringify(published, null, 2) + "\n");
  console.log(`Published ${valuations.length} bank valuations from ${inputPath}.`);
  return published;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) throw new Error("Usage: node --experimental-strip-types scripts/valuation-bank-publish.ts <source.json> <output.json>");
  publishBankValuations(inputPath, outputPath);
}
