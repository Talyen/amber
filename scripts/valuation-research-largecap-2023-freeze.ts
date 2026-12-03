import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateValuationSnapshot, scenarioPresetAssumptions, type AnnualFinancials, type CompanySnapshot } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { captureEngine, encode, sha256 } from "./valuation-research-engine-archive.ts";
import { deriveFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { normalizeCashYield } from "./valuation-research-pilot.ts";
import type { SecSubmission } from "./valuation-research-sec.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type FinancialRow = {
  securityId: string; ticker: string | null; cik: string | null; exchange: "NYSE" | "NASDAQ" | null;
  quote: { close: string; volume: string } | null; evidence: { status: string; inputs?: {
    annuals: AnnualFinancials[]; filing: SecSubmission; businessFacts: ValuationBusinessFacts;
  } };
};
type Shares = { securityId: string; ticker: string; cik: string; status: string; accession: string;
  shareRecords?: [string, number][]; exactPeriodEnd?: string };
type Registration = { formationCutoff: ExchangeSession; largeCapitalizationUsdMillions: number; cashYieldGrowthPct: number;
  firstYearAvailabilityThrough: string; thirdYearAvailabilityThrough: string; purpose: string };
const [source, output, recordedAt = new Date().toISOString()] = process.argv.slice(2);
assert.ok(source && output && Number.isFinite(Date.parse(recordedAt)), "Supply the private evidence folder and a new forecast freeze destination.");
const registry = readFileSync("research/valuation/largecap-operating-2023q3-registration.json");
const registration = JSON.parse(registry.toString("utf8")) as Registration;
const decision = registration.formationCutoff;
assert.ok(Date.parse(recordedAt) > Date.parse(decision.closeAt));
const secBytes = readFileSync(join(source, "financial-report.json"));
const finance = JSON.parse(secBytes.toString("utf8")) as { decision: ExchangeSession; outputLedgerSha256: string; rosterReceiptSha256: string };
assert.deepEqual(finance.decision, decision);
const sharesBytes = readFileSync(join(source, "share-intake.json"));
const shares = JSON.parse(sharesBytes.toString("utf8")) as { decision: ExchangeSession; financialReceiptSha256: string; outputLedgerSha256: string };
assert.deepEqual(shares.decision, decision);
assert.equal(shares.financialReceiptSha256, sha256(secBytes));
const rosterReceipt = readFileSync(join(source, "formation-intake.json"));
assert.equal(finance.rosterReceiptSha256, sha256(rosterReceipt));
const financialBytes = readFileSync(join(source, "financial-ledger.json"));
const shareLedger = readFileSync(join(source, "share-ledger.json"));
assert.equal(sha256(financialBytes), finance.outputLedgerSha256);
assert.equal(sha256(shareLedger), shares.outputLedgerSha256);
const financialRows = JSON.parse(financialBytes.toString("utf8")) as FinancialRow[];
const shareRows = new Map((JSON.parse(shareLedger.toString("utf8")) as Shares[]).map((row) => [row.securityId, row]));
const largeEvidence: { securityId: string; latest: SecSubmission; annuals: AnnualFinancials[];
  businessFacts: ValuationBusinessFacts }[] = [];
const dispositions: Record<string, number> = {};
const candidateIds = new Set<string>();
const ledger = financialRows.map(({ securityId, ticker, cik, exchange, quote, evidence }) => {
  const baseRow = { securityId, issuerId: cik, ticker };
  const reject = (reason: string) => {
    dispositions[reason] = (dispositions[reason] ?? 0) + 1;
    return { ...baseRow, decisionPrice: null, datedSic: null, route: null, lens: null, reason,
      normalizedCashYield: null, forecast: null };
  };
  const inputs = evidence?.inputs;
  if (!inputs || !ticker || !cik || !exchange || !quote) return reject(evidence.status);
  const cover = shareRows.get(securityId);
  if (cover?.status !== "verified-single-class-cover" || cover.shareRecords?.length !== 1) {
    return reject(cover?.status ?? "missing-listed-share-cover");
  }
  assert.equal(cover.cik, cik);
  assert.equal(cover.ticker, ticker);
  assert.equal(cover.accession, inputs.filing.accession);
  assert.equal(cover.exactPeriodEnd, inputs.filing.periodEnd);
  const [[shareDate, outstanding]] = cover.shareRecords;
  const price = Number(quote.close);
  assert.ok(shareDate <= decision.date && outstanding > 0 && price > 0);
  const marketCap = outstanding * price / 1e6;
  if (marketCap < registration.largeCapitalizationUsdMillions) return reject("below-registered-large-capitalization");
  const { annuals, filing, businessFacts } = inputs;
  const latest = annuals.at(-1)!;
  const snapshot = { ticker, cik, exchange, sector: "", sic: filing.sic, businessFacts, price, priceAsOf: decision.date,
    marketCap, cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals,
    lastFiling: { type: filing.form as "10-K" | "10-Q", date: filing.filed, periodEnd: filing.periodEnd,
      accessionNumber: filing.accession },
  } satisfies Pick<CompanySnapshot, "ticker" | "cik" | "exchange" | "sector" | "sic" | "businessFacts" | "price" |
    "priceAsOf" | "marketCap" | "cashAndEquiv" | "totalDebt" | "annuals" | "lastFiling">;
  const evaluated = evaluateValuationSnapshot(snapshot, Date.parse(decision.closeAt), "dated");
  const assumptions = scenarioPresetAssumptions(evaluated.defaults.defaultLens, evaluated.defaults, "base");
  const { projection, valuation } = evaluated.base;
  if (evaluated.route !== "operating" || !valuation || !projection || (assumptions.lens !== "fcf" && assumptions.lens !== "ebit")) {
    return reject("no-comparable-operating-valuation-path");
  }
  const normalizedCashYield = normalizeCashYield(annuals, price, latest.dilutedShares, registration.cashYieldGrowthPct);
  const last = projection.annualForecasts?.find(({ year }) => year === 5);
  if (!normalizedCashYield || !last || last.afterTaxInterest === null || last.dilutedShares <= 0) {
    return reject("no-reconciled-operating-path-and-control");
  }
  assert.ok(!candidateIds.has(cik));
  candidateIds.add(cik);
  largeEvidence.push({ securityId, latest: { ...filing, archive: "original-sec-submissions" }, annuals, businessFacts });
  dispositions.forecast = (dispositions.forecast ?? 0) + 1;
  return { ...baseRow, decisionPrice: price, datedSic: filing.sic, route: evaluated.route, lens: assumptions.lens,
    reason: null, normalizedCashYield, assumptions, forecast: { year5Revenue: last.revenueBase,
      year5OperatingCashFlowPerShare: (last.recurringCashFlow - last.afterTaxInterest) / last.dilutedShares },
  };
});
assert.ok(largeEvidence.length > 0);
assert.equal(Object.values(dispositions).reduce((a, b) => a + b, 0), ledger.length);
const lines = (items: unknown[]) => items.map((row) => JSON.stringify(row)).join("\n") + "\n";
const decisions = lines(ledger);
const evidence = lines(largeEvidence);
const manifest = { schemaVersion: 2, decisionAt: decision.closeAt, evidenceSha256: sha256(evidence),
  artifacts: { "decisions.jsonl": sha256(decisions) } };
const policy = { schemaVersion: 2, formationLedgerSha256: manifest.artifacts["decisions.jsonl"], horizonsYears: [1, 3, 5] };
const engine = captureEngine("src", ["lib/finance.ts"]);
mkdirSync(output);
function save(name: string, bytes: string | Buffer) {
  writeFileSync(join(output, name), bytes, { flag: "wx" });
}
save("decisions.jsonl", decisions);
save("evidence.jsonl", evidence);
save("manifest.json", encode(manifest));
save("format-policy.json", encode(policy));
save("engine.json.gz", engine.bytes);
const modeled = deriveFundamentalForecasts(output, join(output, "evidence.jsonl"), join(output, "format-policy.json"));
assert.equal(modeled.rows.filter(({ anchor }) => anchor).length, candidateIds.size);
const forecasts = encode({ ...modeled, createdAt: new Date(recordedAt).toISOString(), rows: modeled.rows.map(({ paths, ...row }) =>
  ({ ...row, paths: paths.filter(({ horizon }) => horizon === 1 || horizon === 3) })) });
save("fundamental-forecasts.json", forecasts);
const receipt = {
  recordedAt: new Date(recordedAt).toISOString(), registrationSha256: sha256(registry), decision,
  forecastSha256: sha256(forecasts), engineSha256: sha256(engine.bytes),
  sources: { rosterReceiptSha256: sha256(rosterReceipt), financialReceiptSha256: sha256(secBytes), shareReceiptSha256: sha256(sharesBytes) },
  roster: ledger.length, distinctModeledIssuers: candidateIds.size, dispositions,
};
save("receipt.json", encode(receipt));
console.log(JSON.stringify(receipt, null, 2));
