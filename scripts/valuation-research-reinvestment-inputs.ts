import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { SecFact } from "./valuation-research-sec.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

type FiledAnnual = AnnualFinancials & { periodEndDate: string; evidence: Record<string, SecFact[]> };
type Evidence = { securityId: string; annuals?: FiledAnnual[] };
type Decision = { securityId: string; issuerId: string | null; decisionAt: string; datedSic: number | null;
  route: string | null; lens: string | null; forecast: unknown; issue: string | null };
type Fact = { accn: string; start?: string; end: string; val: number };
type Document = { cik: number; facts: { "us-gaap"?: Record<string, { units: { USD?: Fact[] } }> } };
type Registration = { formations: { directory: string; decisionAt: string; manifestSha256: string;
  scopeSha256?: string }[] };

const dayMs = 86_400_000;
const million = 1_000_000;
const archive = ".valuation-backtest/snapshots/objects";
const core = ["revenue", "operatingIncome", "operatingCashFlow", "capex", "sbc"] as const;
const supplemental = {
  depreciationAndAmortization: ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization"],
  operatingWorkingCapital: ["IncreaseDecreaseInOperatingCapital"],
  businessAcquisitions: ["PaymentsToAcquireBusinessesNetOfCashAcquired"],
};

function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== digest) throw new Error(`Unexpected archive hash for ${path}.`);
  return bytes;
}

const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const records = <T>(bytes: Buffer): T[] => bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);

function exactFact(document: Document | null, tags: string[], context: SecFact) {
  for (const tag of tags) {
    const rows = (document?.facts["us-gaap"]?.[tag]?.units.USD ?? []).filter(({ accn, start, end, val }) =>
      accn === context.accession && start === context.start && end === context.end && Number.isFinite(val));
    if (!rows.length) continue;
    if (rows.some(({ val }) => val !== rows[0].val)) return null;
    return { tag, value: rows[0].val / million };
  }
  return null;
}

function inspectAnnual(annual: FiledAnnual, document: Document | null, session: ExchangeSession) {
  const revenue = annual.evidence.revenue?.[0];
  const available = (fact: SecFact) => filingAvailableAt({ accession: fact.accession,
    acceptedAt: fact.acceptedAt, publishedAt: fact.filedAt }, session);
  if (!revenue || !revenue.start || !isDate(revenue.start) || revenue.end !== annual.periodEndDate || revenue.end > session.date ||
      !available(revenue) || (Date.parse(revenue.end) - Date.parse(revenue.start)) / dayMs < 330 ||
      (Date.parse(revenue.end) - Date.parse(revenue.start)) / dayMs > 400) return null;
  const coherentCore = core.every((key) => {
    const facts = annual.evidence[key];
    const value = annual[key];
    return value != null && facts?.length === 1 && facts.every((fact) => fact.taxonomy === "us-gaap" && fact.unit === "USD" &&
      fact.accession === revenue.accession && fact.start === revenue.start && fact.end === revenue.end && available(fact) &&
      (key === "capex" || key === "sbc" ? Math.abs(fact.value) : fact.value) / million === value);
  });
  const accounting = {
    depreciationAndAmortization: exactFact(document, supplemental.depreciationAndAmortization, revenue),
    operatingWorkingCapital: exactFact(document, supplemental.operatingWorkingCapital, revenue),
    businessAcquisitions: exactFact(document, supplemental.businessAcquisitions, revenue),
  };
  const { stockholdersEquity, cashAndEquiv, totalDebt } = annual;
  const bookFields = ["equity", "cash", "investments", "debt", "longDebt", "noncurrentDebt", "currentDebt", "maturities", "shortTermDebt"];
  const currentBookFacts = bookFields.flatMap((field) => annual.evidence[field] ?? []).every((fact) =>
    fact.end === annual.periodEndDate && fact.start === undefined && fact.taxonomy === "us-gaap" && fact.unit === "USD" && available(fact));
  const bookCapital = currentBookFacts && stockholdersEquity != null && cashAndEquiv != null && totalDebt != null ?
    stockholdersEquity + totalDebt - cashAndEquiv : null;
  return { periodEnd: annual.periodEndDate, accession: revenue.accession, acceptedAt: revenue.acceptedAt, start: revenue.start,
    coherentCore, accounting, revenue: annual.revenue, operatingIncome: annual.operatingIncome ?? null,
    operatingCashFlow: annual.operatingCashFlow, capex: annual.capex, stockCompensation: annual.sbc, bookCapital };
}

function readCompanyFacts(file: string, rawDirectories: string[], expected: string | undefined, issuer: string) {
  for (const directory of rawDirectories) {
    const path = join(directory, file);
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    const digest = sha256(bytes);
    if (!expected || digest !== expected) continue;
    const document = parse<Document>(gunzipSync(bytes));
    if (String(document.cik).padStart(10, "0") !== issuer) throw new Error(`Company Facts issuer mismatch for ${file}.`);
    return { document, digest };
  }
  return null;
}

function screen({ directory, decisionAt, manifestSha256, scopeSha256 }: Registration["formations"][number], rawDirectories: string[]) {
  const manifest = parse<{ decisionAt: string; schemaVersion: number; originalHoldings: number; evidenceSha256: string;
    artifacts: Record<string, string>; sources: Record<string, string> }>(checked(join(archive, manifestSha256), manifestSha256));
  if (manifest.decisionAt !== decisionAt || manifest.schemaVersion !== 2) throw new Error(`Invalid formation ${decisionAt}.`);
  const ledgerSha256 = manifest.artifacts["decisions.jsonl"];
  const ledger = records<Decision>(checked(join(archive, ledgerSha256), ledgerSha256));
  const evidence = records<Evidence>(checked(join(archive, manifest.evidenceSha256), manifest.evidenceSha256));
  const annuals = new Map(evidence.map((row) => [row.securityId, row.annuals]));
  if (ledger.length !== manifest.originalHoldings || new Set(ledger.map((row) => row.securityId)).size !== ledger.length ||
      annuals.size !== evidence.length || ledger.some((row) => row.decisionAt !== decisionAt)) throw new Error(`Invalid ledger ${decisionAt}.`);
  const session = { date: decisionAt.slice(0, 10), closeAt: decisionAt };
  const scope = scopeSha256 ? parse<{ formation: ExchangeSession;
    sources: Record<string, { originalSha256: string; filteredSha256: string }> }>(
    checked(join(archive, scopeSha256), scopeSha256)) : null;
  if (scope && Date.parse(scope.formation.closeAt) !== Date.parse(decisionAt)) throw new Error(`Mismatched cutoff ${decisionAt}.`);
  const operating = ledger.filter((row) => row.route === "operating" && row.lens === "fcf" && row.forecast &&
    row.datedSic != null && row.datedSic !== 3674 && row.issue === null && row.issuerId && /^\d{10}$/.test(row.issuerId));
  const established = operating.filter(({ securityId }) => {
    const latest = annuals.get(securityId)?.at(-1);
    return latest && latest.operatingCashFlow - latest.capex - latest.sbc > 0;
  });
  const rows = [...Map.groupBy(established, ({ issuerId }) => issuerId!)].map(([issuerId, decisions]) => {
    const file = `CIK${issuerId}.json.gz`;
    const periods = annuals.get(decisions[0].securityId)!.filter(({ fiscalYear }) => fiscalYear !== "TTM").slice(-3);
    const consecutive = periods.length === 3 && periods.slice(1).every(({ periodEndDate }, index) => {
      const days = (Date.parse(periodEndDate) - Date.parse(periods[index].periodEndDate)) / dayMs;
      return days >= 330 && days <= 400;
    });
    const scoped = scope?.sources[file];
    if (scoped && scoped.filteredSha256 !== manifest.sources[file]) throw new Error(`The scope did not produce ${file}.`);
    const expected = scoped?.originalSha256 ?? manifest.sources[file];
    const raw = readCompanyFacts(file, rawDirectories, expected, issuerId);
    const reviews = consecutive ? periods.map((period) => inspectAnnual(period, raw?.document ?? null, session)) : [];
    const coherent = reviews.length === 3 && reviews.every((row) => row?.coherentCore &&
      (row.operatingIncome ?? 0) > 0 && row.capex > 0);
    const workingCapital = coherent && reviews.every((row) => row?.accounting.operatingWorkingCapital != null);
    const acquisitions = coherent && reviews.every((row) => row?.accounting.businessAcquisitions != null);
    const depreciation = coherent && reviews.every((row) => row?.accounting.depreciationAndAmortization != null);
    const ending = reviews.at(-1);
    const opening = reviews[0];
    const capitalChange = opening?.bookCapital != null && ending?.bookCapital != null &&
      reviews.every((row) => (row?.bookCapital ?? 0) > 0) ? ending.bookCapital - opening.bookCapital : null;
    const capitalChangeUsable = coherent && opening != null && ending != null && capitalChange != null &&
      capitalChange > 0.01 * opening.revenue && ending.operatingIncome! > opening.operatingIncome!;
    return { issuerId, securityIds: decisions.map(({ securityId }) => securityId), rawSha256: raw?.digest ?? null,
      consecutive, coherent, workingCapital, acquisitions, depreciation, capitalChangeUsable,
      incrementalReturnProxy: capitalChangeUsable ? (ending!.operatingIncome! - opening!.operatingIncome!) * 0.75 / capitalChange! : null,
      complete: workingCapital && acquisitions && depreciation && capitalChangeUsable, reviews };
  });
  return {
    summary: { directory, decisionAt, manifestSha256, ledgerSha256, evidenceSha256: manifest.evidenceSha256,
      originalHoldings: manifest.originalHoldings, eligibleSecurities: established.length, eligibleIssuers: rows.length,
      pinnedRawInputs: rows.filter((row) => row.rawSha256).length,
      consecutiveAnnuals: rows.filter((row) => row.consecutive).length, coherentCore: rows.filter((row) => row.coherent).length,
      aggregateWorkingCapital: rows.filter((row) => row.workingCapital).length,
      netCashAcquisitions: rows.filter((row) => row.acquisitions).length,
      depreciationAndAmortization: rows.filter((row) => row.depreciation).length,
      usableBookCapitalChange: rows.filter((row) => row.capitalChangeUsable).length,
      completeInputs: rows.filter((row) => row.complete).length },
    rows,
  };
}

const [registrationPath, output, ...rawDirectories] = process.argv.slice(2);
if (!registrationPath || !output || !rawDirectories.length) {
  throw new Error("Usage: valuation-research-reinvestment-inputs.ts REGISTRATION_JSON NEW_RECEIPT_JSON RAW_COMPANY_FACTS...");
}
const registrationBytes = readFileSync(registrationPath);
const registration = parse<Registration>(registrationBytes);
const formations = registration.formations.map((formation) => screen(formation, rawDirectories));
const detail = gzipSync(JSON.stringify(formations) + "\n");
const detailSha256 = sha256(detail);
const detailPath = join(archive, detailSha256);
if (existsSync(detailPath)) checked(detailPath, detailSha256);
else writeFileSync(detailPath, detail, { flag: "wx" });
const receipt = { schemaVersion: 1, registration: basename(registrationPath), registrationSha256: sha256(registrationBytes),
  scriptSha256: sha256(readFileSync(new URL(import.meta.url))), runtime: process.version,
  detail: { sha256: detailSha256, bytes: detail.length }, formations: formations.map(({ summary }) => summary),
  formationsWithAtLeast30CompleteInputs: formations.filter(({ summary }) => summary.completeInputs >= 30).length };
writeFileSync(output, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
