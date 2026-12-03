import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { evaluateValuationSnapshot, type AnnualFinancials, type CompanySnapshot } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue } from "./valuation-research-future-fair-value.ts";

type Input = { securityId: string; issuerId: string | null; ticker: string | null; formationClose: number | null;
  marchFundWeightPct: string; status: string; annuals?: AnnualFinancials[]; businessFacts?: ValuationBusinessFacts;
  selectedFiling?: { accession: string; form: string; filed: string; acceptedAt: string; periodEnd: string } };
type Cover = { securityId: string; issuerId: string; ticker: string; status: string; accession: string; datedSic?: number;
  sourceSha256?: string; headerSha256?: string; filedVenues?: string[]; shareRecords?: [string, number][] };
const [directory, output, ...extra] = process.argv.slice(2);
assert.ok(directory && output && !extra.length, "Supply the formation input directory and a new packet file.");
const receiptBytes = readFileSync(join(directory, "financial-receipt.json"));
const receipt = JSON.parse(receiptBytes.toString("utf8")) as { decision: { closeAt: string; date: string }; ledgerSha256: string };
assert.equal(receipt.decision.closeAt, "2022-06-30T20:00:00.000Z");
const inputsBytes = readFileSync(join(directory, "financial-ledger.json"));
assert.equal(sha256(inputsBytes), receipt.ledgerSha256);
const inputs = JSON.parse(inputsBytes.toString("utf8")) as Input[];
const coverBytes = readFileSync(join(directory, "cover-ledger.json"));
const covers = JSON.parse(coverBytes.toString("utf8")) as Cover[];
const byId = new Map(covers.map((row) => [row.securityId, row]));
assert.equal(byId.size, covers.length);
const status: Record<string, number> = {};
const eligible = inputs.flatMap((row) => {
  const cover = byId.get(row.securityId);
  let reason = row.status;
  if (reason === "operating-inputs-require-original-cover") reason = cover?.status ?? "missing-cover";
  if (reason !== "verified-single-class-cover" || !cover || !row.issuerId || !row.ticker || !row.formationClose ||
      !row.annuals?.length || !row.businessFacts || !row.selectedFiling || !cover.datedSic || cover.shareRecords?.length !== 1 ||
      cover.filedVenues?.length !== 1) {
    status[reason] = (status[reason] ?? 0) + 1;
    return [];
  }
  assert.deepEqual([cover.issuerId, cover.ticker, cover.accession], [row.issuerId, row.ticker, row.selectedFiling.accession]);
  assert.equal(sha256(gunzipSync(readFileSync(join(directory, "original-covers", `${row.issuerId}-${cover.accession}.xml.gz`)))), cover.sourceSha256);
  assert.equal(sha256(readFileSync(join(directory, "original-covers", `${row.issuerId}-${cover.accession}.hdr.sgml`))), cover.headerSha256);
  const [shareDate, shares] = cover.shareRecords[0];
  assert.ok(shareDate <= receipt.decision.date && shares > 0);
  const marketCap = row.formationClose * shares;
  if (!(marketCap >= 10_000_000_000)) { status["below-10b"] = (status["below-10b"] ?? 0) + 1; return []; }
  const exchange = cover.filedVenues[0];
  if (exchange !== "NYSE" && exchange !== "NASDAQ") { status["unsupported-exchange"] = (status["unsupported-exchange"] ?? 0) + 1; return []; }
  const latest = row.annuals.at(-1)!;
  const snapshot = { ticker: row.ticker, cik: row.issuerId, exchange, sector: "", sic: cover.datedSic,
    businessFacts: row.businessFacts, price: row.formationClose, priceAsOf: receipt.decision.date, marketCap: marketCap / 1e6,
    cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: row.annuals,
    lastFiling: { type: row.selectedFiling.form as "10-K" | "10-Q", date: row.selectedFiling.filed,
      periodEnd: row.selectedFiling.periodEnd, accessionNumber: row.selectedFiling.accession } } satisfies Pick<CompanySnapshot,
        "ticker" | "cik" | "exchange" | "sector" | "sic" | "businessFacts" | "price" | "priceAsOf" | "marketCap" |
        "cashAndEquiv" | "totalDebt" | "annuals" | "lastFiling">;
  const evaluated = evaluateValuationSnapshot(snapshot, Date.parse(receipt.decision.closeAt), "dated");
  const { projection, valuation } = evaluated.base;
  if (evaluated.route !== "operating" || !projection || !valuation) {
    status["non-operating-or-model-unavailable"] = (status["non-operating-or-model-unavailable"] ?? 0) + 1;
    return [];
  }
  const lens = evaluated.defaults.defaultLens;
  const values = projectFutureFairValue(evaluated.basis, lens, projection);
  const anchored = marketAnchoredFairValue(values, valuation.fairValue, row.formationClose);
  const estimates = fairValueHorizons.map((h) => values[h]);
  const marketAnchored = fairValueHorizons.map((h) => anchored[h]);
  if (estimates.some((value) => value === null) || marketAnchored.some((value) => value === null)) {
    status["incomplete-horizon-forecast"] = (status["incomplete-horizon-forecast"] ?? 0) + 1;
    return [];
  }
  status.forecast = (status.forecast ?? 0) + 1;
  return [{ issuerId: row.issuerId, securityId: row.securityId, ticker: row.ticker,
    formationClose: row.formationClose, marketCap, shareDate, shares, datedSic: cover.datedSic,
    marchFundWeightPct: row.marchFundWeightPct, estimates, marketAnchored }];
});
const rows = [...Map.groupBy(eligible, (row) => row.issuerId).values()].map((group) =>
  group.sort((a, b) => b.marketCap - a.marketCap || a.securityId.localeCompare(b.securityId))[0]);
assert.ok(rows.length, "No verified eligible modeled issuer.");
const manifest = { schemaVersion: 1, decisionAt: receipt.decision.closeAt, candidateCount: inputs.length,
  financialReceiptSha256: sha256(receiptBytes), financialLedgerSha256: sha256(inputsBytes), coverLedgerSha256: sha256(coverBytes),
  formationMark: "matching SPY and IVV 2022-06-30 N-PORT Level 1 marks; not independently verified official exchange close",
  selection: "March 2022 publicly available SPY top holdings with matched 2022-06-30 marks, no recovery of missing classes",
  qualification: "pre-close original 10-K/10-Q financial facts, dated original header SIC, positive profit, original single-class cover and $10B market cap" };
const manifestBytes = Buffer.from(encode(manifest));
const manifestPath = output + ".manifest.json";
writeFileSync(manifestPath, manifestBytes, { flag: "wx", mode: 0o600 });
const bytes = Buffer.from(encode({ role: "development-fair-value-forecast-freeze", formation: receipt.decision.closeAt,
  formationSha256: sha256(manifestBytes), engineSha256: sha256(readFileSync(new URL("../src/lib/finance.ts", import.meta.url))),
  formulaSha256: sha256(readFileSync(new URL("./valuation-research-future-fair-value.ts", import.meta.url))),
  builderSha256: sha256(readFileSync(new URL("./valuation-research-june-2022-packet.ts", import.meta.url))),
  horizons: fairValueHorizons,
  roster: rows.map(({ issuerId, securityId, ticker, formationClose, marketCap, shareDate, shares, datedSic }) =>
    ({ issuerId, securityId, ticker, formationClose, marketCap, shareDate, shares, datedSic })),
  variants: [{ growthOffsetPp: 0, marginOffsetPp: 0, estimates: rows.map(({ estimates }) => estimates) }],
  marketAnchoredEstimates: rows.map(({ marketAnchored }) => marketAnchored),
  formationCoverage: { attempted: inputs.length, forecastBeforeClassDeduplication: eligible.length,
    distinctForecastIssuers: rows.length, status, marchFundWeightPct: rows.reduce((sum, row) => sum + Number(row.marchFundWeightPct), 0) } }));
writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ packet: output, sha256: sha256(bytes), manifestSha256: sha256(manifestBytes),
  attempted: inputs.length, issuers: rows.length, marchFundWeightPct: rows.reduce((sum, row) => sum + Number(row.marchFundWeightPct), 0), status }));
