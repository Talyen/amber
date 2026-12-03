/** Build only the fixed 2023 formation forecasts; never read outcome files. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildScenarioBasis, computeScenarioProjection, type AnnualFinancials, type ScenarioAssumptions } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue } from "./valuation-research-future-fair-value.ts";

type Decision = { securityId: string; issuerId: string | null; ticker: string | null; datedSic: number | null;
  route: string | null; decisionPrice: number | null; assumptions: ScenarioAssumptions | null;
  forecast: { year5Revenue: number; year5OperatingCashFlowPerShare: number } | null };
type Evidence = { securityId: string; latest: { filed: string; periodEnd: string; accession: string };
  businessFacts: ValuationBusinessFacts; annuals: AnnualFinancials[] };
type Share = { securityId: string; cik: string; ticker: string; status: string; accession: string;
  exactPeriodEnd: string; shareRecords: [string, number][] };
type Manifest = { decisionAt: string; evidenceSha256: string; artifacts: Record<string, string> };
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const checked = (path: string, digest: string) => { const raw = readFileSync(path); assert.equal(sha256(raw), digest, `Input changed: ${path}`); return raw; };
const lines = <T>(raw: Buffer) => raw.toString("utf8").trim().split("\n").map((row) => JSON.parse(row) as T);

const [source, output, receiptPath, receiptDigest, ...extra] = process.argv.slice(2);
assert.ok(source && output && !extra.length && ((!receiptPath && !receiptDigest) || (receiptPath && receiptDigest && /^[0-9a-f]{64}$/.test(receiptDigest))),
  "Supply the existing 2023 formation source directory, a new output file and optionally RECEIPT RECEIPT_SHA256.");
const registrationBytes = readFileSync(new URL("../research/valuation/largecap-operating-2023q3-registration.json", import.meta.url));
const frozenBytes = receiptPath ? checked(receiptPath, receiptDigest!) :
  readFileSync(new URL("../research/valuation/largecap-operating-2023q3-freeze.json", import.meta.url));
const frozen = parse<{ registrationSha256: string; forecastSha256: string; engineSha256: string;
  sources: { rosterReceiptSha256: string; financialReceiptSha256: string; shareReceiptSha256: string } }>(frozenBytes);
assert.equal(sha256(registrationBytes), frozen.registrationSha256);
const rosterMeta = parse<{ rosterSha256: string }>(readFileSync(new URL("../research/valuation/largecap-operating-2023q3-roster.json", import.meta.url)));
checked(join(source, "roster.json"), rosterMeta.rosterSha256);
checked(join(source, "formation-intake.json"), frozen.sources.rosterReceiptSha256);
checked(join(source, "financial-report.json"), frozen.sources.financialReceiptSha256);
const shareReceipt = parse<{ outputLedgerSha256: string; financialReceiptSha256: string }>(checked(join(source, "share-intake.json"), frozen.sources.shareReceiptSha256));
assert.equal(shareReceipt.financialReceiptSha256, frozen.sources.financialReceiptSha256);
const shareRows = parse<Share[]>(checked(join(source, "share-ledger.json"), shareReceipt.outputLedgerSha256));
const shares = new Map(shareRows.map((row) => [row.securityId, row])); assert.equal(shares.size, shareRows.length);
checked(join(source, "retro-freeze/engine.json.gz"), frozen.engineSha256);
const forecast = parse<{ decisionManifestSha256: string; formationEvidenceSha256: string; decisionLedgerSha256: string;
  sourceSha256: Record<string, string> }>(checked(join(source, "retro-freeze/fundamental-forecasts.json"), frozen.forecastSha256));
assert.equal(sha256(readFileSync(new URL("../src/lib/finance.ts", import.meta.url))), forecast.sourceSha256["src/lib/finance.ts"], "Engine differs from the original forecast.");
const manifestBytes = checked(join(source, "retro-freeze/manifest.json"), forecast.decisionManifestSha256);
const manifest = parse<Manifest>(manifestBytes);
assert.equal(manifest.decisionAt, "2023-09-29T20:00:00.000Z");
assert.equal(manifest.evidenceSha256, forecast.formationEvidenceSha256);
assert.equal(manifest.artifacts["decisions.jsonl"], forecast.decisionLedgerSha256);
const decisions = lines<Decision>(checked(join(source, "retro-freeze/decisions.jsonl"), manifest.artifacts["decisions.jsonl"]));
const evidenceRows = lines<Evidence>(checked(join(source, "retro-freeze/evidence.jsonl"), manifest.evidenceSha256));
const evidence = new Map(evidenceRows.map((row) => [row.securityId, row])); assert.equal(evidence.size, evidenceRows.length);
const companies = decisions.flatMap((row) => {
  const input = evidence.get(row.securityId); const latest = input?.annuals.at(-1); const share = shares.get(row.securityId);
  if (row.route !== "operating" || !row.issuerId || !row.ticker || !row.decisionPrice || !row.assumptions || !row.forecast || !input || !latest ||
      !(Number(latest.operatingIncome) > 0 && Number(latest.netIncome) > 0)) return [];
  assert.ok(share && share.status === "verified-single-class-cover" && share.shareRecords.length === 1 &&
    share.cik === row.issuerId && share.ticker === row.ticker && share.accession === input.latest.accession &&
    share.exactPeriodEnd === input.latest.periodEnd && share.shareRecords[0][0] <= "2023-09-29", "Formation share proof mismatch.");
  const marketCap = row.decisionPrice * share.shareRecords[0][1];
  assert.ok(Number.isFinite(marketCap) && marketCap >= 10_000_000_000);
  const basis = buildScenarioBasis({ ticker: row.ticker, cik: row.issuerId, sector: "", sic: row.datedSic ?? undefined,
    businessFacts: input.businessFacts, price: row.decisionPrice, priceAsOf: "2023-09-29",
    cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: input.annuals,
    lastFiling: { date: input.latest.filed, periodEnd: input.latest.periodEnd },
  }, Date.parse(manifest.decisionAt), { business: "operating", cyclical: row.datedSic === 3674 });
  const projection = computeScenarioProjection(basis, row.assumptions); const year5 = projection?.annualForecasts?.find((entry) => entry.year === 5);
  assert.ok(projection && year5 && year5.afterTaxInterest !== null && year5.dilutedShares > 0 && projection.equityValueBeforeFloor > 0);
  assert.ok(Math.abs(year5.revenueBase - row.forecast.year5Revenue) <= 1e-8 &&
    Math.abs((year5.recurringCashFlow - year5.afterTaxInterest) / year5.dilutedShares - row.forecast.year5OperatingCashFlowPerShare) <= 1e-10,
  `Formation replay differs for ${row.securityId}.`);
  const values = projectFutureFairValue(basis, row.assumptions.lens, projection);
  const anchored = marketAnchoredFairValue(values, Number(projection.fairValueToday.toFixed(2)), row.decisionPrice);
  return [{ issuerId: row.issuerId, securityId: row.securityId, ticker: row.ticker, formationClose: row.decisionPrice, marketCap,
    estimates: fairValueHorizons.map((h) => values[h]), anchored: fairValueHorizons.map((h) => anchored[h]) }];
});
const groups = [...Map.groupBy(companies, (row) => row.issuerId).values()];
const selected = groups.map((rows) => rows.sort((a, b) => b.marketCap - a.marketCap || a.securityId.localeCompare(b.securityId))[0]);
assert.ok(selected.length > 0);
const payload = { role: "development-fair-value-forecast-freeze", runtime: process.version, forecastedAt: new Date().toISOString(),
  formation: manifest.decisionAt, formationSha256: sha256(manifestBytes), engineSha256: forecast.sourceSha256["src/lib/finance.ts"],
  formulaSha256: sha256(readFileSync(new URL("./valuation-research-future-fair-value.ts", import.meta.url))), horizons: fairValueHorizons,
  roster: selected.map(({ issuerId, securityId, ticker, formationClose, marketCap }) => ({ issuerId, securityId, ticker, formationClose, marketCap })),
  variants: [{ growthOffsetPp: 0, marginOffsetPp: 0, estimates: selected.map((row) => row.estimates) }],
  marketAnchoredEstimates: selected.map((row) => row.anchored),
  sourceRegistrationSha256: frozen.registrationSha256, sourceFundamentalForecastSha256: frozen.forecastSha256, sourceShareLedgerSha256: shareReceipt.outputLedgerSha256 };
const outputBytes = Buffer.from(encode(payload)); writeFileSync(output, outputBytes, { flag: "wx", mode: 0o600 });
const summarize = (rows: typeof selected) => ({ count: rows.length, cap: rows.reduce((sum, row) => sum + row.marketCap, 0),
  pairedByHorizon: fairValueHorizons.map((_, index) => rows.filter((row) => row.estimates[index] !== null && row.anchored[index] !== null).length) });
console.log(JSON.stringify({ outputSha256: sha256(outputBytes), formationManifestSha256: sha256(manifestBytes), all: summarize(selected),
  atLeast100B: summarize(selected.filter((row) => row.marketCap >= 100_000_000_000)) }, null, 2));
