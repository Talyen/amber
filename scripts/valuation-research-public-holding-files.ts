import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

type Receipt = { schemaVersion: number; mode: "collect" | "rehearse"; quarter: string; month: string;
  from: string; through: string; observedAt: string; reportSha256: string; sourceReceiptsSha256: string };
type Report = { rows: { ticker: string; chartSha256?: string | null; dividendSha256?: string | null; dividendFile?: string;
  nasdaqReturnedNull?: boolean }[] };

export function missingHoldingResponses(report: Report) {
  return report.rows.reduce((sum, { chartSha256, dividendSha256 }) => sum + Number(!chartSha256) + Number(!dividendSha256), 0);
}

export function wantedSources(report: Report) {
  const wanted = new Map<string, string>();
  for (const { ticker, chartSha256, dividendSha256, dividendFile } of report.rows) {
    for (const [kind, digest] of [["chart", chartSha256], ["dividends", dividendSha256]]) {
      const name = kind === "dividends" && dividendFile ? dividendFile : `${kind}-${ticker}.json`;
      if (dividendFile && kind === "dividends") assert.equal(dividendFile, `dividends-${ticker}.R${digest}.json`);
      if (digest) wanted.set(name, digest);
    }
  }
  return wanted;
}

export function sourceReceiptDigest(source: string, wanted: ReadonlyMap<string, string>) {
  const files = [...wanted.keys()].sort().map((name) => {
    assert.match(name, /^(?:chart|dividends)-[A-Z0-9]+(?:[.-][A-Z0-9]+)?(?:\.R[a-f0-9]{64})?\.json$/);
    return [name, sha256(readFileSync(join(source, name)))];
  });
  return sha256(encode(files));
}

export function readArchivedHoldingFiles(folder: string, source: string, receipt: Receipt) {
  assert.match(receipt.reportSha256, /^[a-f0-9]{64}$/);
  const reportFile = `report-${receipt.reportSha256}.json`;
  const bytes = readFileSync(join(folder, reportFile));
  assert.equal(sha256(bytes), receipt.reportSha256);
  const pinned = JSON.parse(bytes.toString("utf8")) as Report;
  const wanted = wantedSources(pinned);
  assert.equal(sourceReceiptDigest(source, wanted), receipt.sourceReceiptsSha256, "Archived holding source receipts changed.");
  return { reportFile, bytes, wanted, missingSourceResponses: missingHoldingResponses(pinned),
    nullDividendResponses: pinned.rows.filter((row) => row.nasdaqReturnedNull).length };
}
