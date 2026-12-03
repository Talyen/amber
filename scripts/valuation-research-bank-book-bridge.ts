import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import type { OriginalFiling } from "./valuation-research-actuals.ts";
import type { BalanceLine, CapitalExtract } from "./valuation-research-bank-capital-proof.ts";
import type { CompanyFacts } from "./valuation-research-bank-statements.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

type Ref = { sha256: string; bytes: number };
type Bank = { cik: string; key: string | number; issuer?: string; ticker?: string };
type FiscalRow = Bank & { filing?: OriginalFiling | null; target?: OriginalFiling | null };
type FinancialRow = Bank & { book: number | null; shares: number | null; earnings: number | null };
type Pair = { formation: FinancialRow; target: FinancialRow };
type Cohort = { decisionAt: string; targetPeriod: string; cases: Pair[] };
type Relationship = { cik: string; relationshipStatus: string; formationBanks: unknown[]; targetBanks: unknown[];
  directOwnershipEvidence?: unknown };
type Extract = CapitalExtract & { dateDisagreement?: { catalogFiled: string; bulkFiled: string } };
type ExtractRef = Ref & { source: string; originalArchiveSha256: string };
type ExtractReceipt = { detail: Ref; sources: Record<string, ExtractRef> };
type FrozenReceipt = { detail: Ref; sources: Record<string, Record<string, string>> };
type AllocatedLine = BalanceLine & { amount: number; allocatedTo: "preferred" | "minority" | "common" };

const root = "research/valuation";
const archive = ".valuation-backtest/snapshots/objects";
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const parentTotals = ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"];
const commonLineTags = new Set([
  "CommonStockValue", "CommonStockValueOutstanding", "AdditionalPaidInCapitalCommonStock",
  "AdditionalPaidInCapital", "RetainedEarningsAccumulatedDeficit",
  "AccumulatedOtherComprehensiveIncomeLossNetOfTax", "TreasuryStockValue",
  "TreasuryStockCommonValue", "UnearnedEmployeeStockOwnershipPlanShares",
]);
const preferredAmountTags = [
  "PreferredStockIncludingAdditionalPaidInCapital", "PreferredStockCarryingValue",
  "PreferredStockValue", "PreferredStockValueOutstanding", "AdditionalPaidInCapitalPreferredStock",
];
const preferredCountTags = ["PreferredStockSharesOutstanding", "PreferredStockSharesIssued"];
const proofOfNoPreferred = /\b(?:none (?:issued|outstanding)|(?:no|zero) (?:preferred )?shares (?:issued|outstanding))\b/i;
const minorityTags = new Set(["MinorityInterest", "NoncontrollingInterestInConsolidatedEntity"]);
const commonShareCapitalTags = new Set(["CommonStockValue", "CommonStockValueOutstanding"]);
const conditionalEquity = /temporary equity|redeemable preferred|mandatorily redeemable/i;

function exactNumbers(input: CompanyFacts, accession: string, source: CapitalExtract, tag: string, unit: "USD" | "shares" = "USD") {
  const statements = source.numbers.filter((r) => r.tag === tag && r.unit === unit && !r.commonStockDimension &&
    /^(?:us-gaap|dei)\//.test(r.version)).map(({ value }) => Number(value));
  const issuerFacts = ["us-gaap", "dei"].flatMap((namespace) => input.facts[namespace]?.[tag]?.units[unit] ?? [])
    .filter((row) => row.accn === accession && row.end === source.period && row.start === undefined).map((row) => row.val);
  return [...new Set([...statements, ...issuerFacts].filter(Number.isFinite))];
}

function reportedValue(input: CompanyFacts, accession: string, source: CapitalExtract, tag: string) {
  const values = exactNumbers(input, accession, source, tag);
  return values.length === 1 && Number.isSafeInteger(values[0]) ? values[0] : null;
}

function bridgeBalance(input: CompanyFacts, accession: string, source: CapitalExtract, closing: BalanceLine) {
  const total = reportedValue(input, accession, source, closing.tag);
  if (total == null || total <= 0) return null;
  const statement = source.balanceLines.filter((r) => r.report === closing.report && r.line < closing.line)
    .sort((a, b) => a.line - b.line);
  const liabilities = statement.findLast(({ tag }) => tag === "Liabilities");
  if (!liabilities) return null;
  const equityRows = statement.filter(({ tag, line }) => line > liabilities.line && !tag.endsWith("Abstract"));
  if (equityRows.some(({ tag, label }) => conditionalEquity.test(label) || /^(?:TemporaryEquity|RedeemablePreferred)/.test(tag))) return null;
  const commitments = equityRows.filter(({ tag }) => tag === "CommitmentsAndContingencies");
  if (commitments.some(({ tag }) => exactNumbers(input, accession, source, tag).some((v) => v !== 0))) return null;
  const lines = equityRows.filter(({ tag }) => tag !== "CommitmentsAndContingencies");
  if (!lines.some(({ tag }) => commonShareCapitalTags.has(tag)) || !lines.some(({ tag }) => tag === "RetainedEarningsAccumulatedDeficit") ||
      new Set(lines.map(({ tag }) => tag)).size !== lines.length) return null;
  const preferredLines = lines.filter(({ tag }) => preferredAmountTags.includes(tag));
  const preferredShares = preferredCountTags.flatMap((tag) => exactNumbers(input, accession, source, tag, "shares"));
  const preferredAmounts = [...preferredAmountTags, "RedeemablePreferredStockCarryingAmount"]
    .flatMap((tag) => exactNumbers(input, accession, source, tag));
  const components = lines.flatMap<AllocatedLine>((line) => {
    const value = reportedValue(input, accession, source, line.tag);
    if (value == null) return [];
    const { tag, label, sign } = line;
    if (preferredAmountTags.includes(tag)) return [{ ...line, amount: value * sign, allocatedTo: "preferred" }];
    if (minorityTags.has(tag)) return [{ ...line, amount: value * sign, allocatedTo: "minority" }];
    if (!commonLineTags.has(tag) || /\bpreferred\b/i.test(label)) return [];
    return [{ ...line, amount: value * sign, allocatedTo: "common" }];
  });
  if (components.length !== lines.length || components.reduce((sum, r) => sum + r.amount, 0) !== total) return null;
  const preferred = components.filter((r) => r.allocatedTo === "preferred").reduce((sum, r) => sum + r.amount, 0);
  const minority = components.filter((r) => r.allocatedTo === "minority").reduce((sum, r) => sum + r.amount, 0);
  if (preferred < 0 || minority < 0 || (closing.tag === "StockholdersEquity" && minority !== 0) ||
      (preferred === 0 && [...preferredShares, ...preferredAmounts].some((value) => value !== 0))) return null;
  // Zero par value does not establish that preferred shares have no carrying
  // value. A displayed preferred line needs explicit absence of shares.
  if (preferred === 0 && preferredLines.length > 0 && !preferredShares.includes(0) &&
      !preferredLines.some(({ label }) => proofOfNoPreferred.test(label))) return null;
  // A generic paid-in-capital line may contain a preferred premium. Resolve it
  // only on an all-common balance or with an explicit common or combined basis.
  if (preferred !== 0 && !preferredLines.some(({ tag }) => tag === "PreferredStockIncludingAdditionalPaidInCapital") &&
      components.some(({ tag, label }) => tag === "AdditionalPaidInCapital" && !/\bcommon\b/i.test(label))) return null;
  if (preferredLines.length > 1 && (preferredLines.length !== 2 ||
      !preferredLines.some(({ tag }) => tag === "AdditionalPaidInCapitalPreferredStock") ||
      preferredLines.some(({ tag }) => tag === "PreferredStockIncludingAdditionalPaidInCapital"))) return null;
  const value = total - preferred - minority;
  return value > 0 ? { value, closing: { ...closing, amount: total }, components, preferred, minority,
    ignoredNonBalanceHeadings: commitments } : null;
}

export function commonBookBridge(cik: string, accession: string, source: CapitalExtract, input: CompanyFacts) {
  assert.equal(String(input.cik).padStart(10, "0"), cik);
  for (const tag of parentTotals) {
    const balances = source.balanceLines.filter((line) => line.tag === tag)
      .flatMap((line) => bridgeBalance(input, accession, source, line) ?? []);
    if (!balances.length) continue;
    if (new Set(balances.map((result) => result.value)).size !== 1) return null;
    return { cik, accession, period: source.period, ...balances[0] };
  }
  return null;
}

function archived(digest: string, size?: number) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(sha256(bytes), digest);
  if (size != null) assert.equal(bytes.length, size);
  return bytes;
}

function inspected<T>(file: string) {
  const bytes = readFileSync(join(root, file));
  const receipt = parse<T>(bytes);
  return { receipt, digest: sha256(bytes) };
}

function detail<T>({ detail: { sha256: digest, bytes } }: { detail: Ref }) {
  return parse<T>(gunzipSync(archived(digest, bytes)));
}

function indexedExtracts(receipt: ExtractReceipt, baseReceiptSha256: string) {
  const sources = new Map<string, { extract: Extract; archive: string; sha256: string }>();
  for (const [filename, ref] of Object.entries(receipt.sources)) {
    const obj = parse<{ baseReceiptSha256: string; archiveSha256: string; accessions: Record<string, Extract> }>(
      gunzipSync(archived(ref.sha256, ref.bytes)));
    assert.equal(obj.baseReceiptSha256, baseReceiptSha256);
    assert.equal(obj.archiveSha256, ref.originalArchiveSha256);
    for (const [accession, extract] of Object.entries(obj.accessions)) {
      assert.ok(!sources.has(accession));
      sources.set(accession, { extract, archive: filename, sha256: ref.sha256 });
    }
  }
  return sources;
}

const hasBook = ({ book }: FinancialRow) => book != null && book > 0;
const hasShares = ({ shares }: FinancialRow) => shares != null && shares > 0;
const complete = (row: FinancialRow) => hasBook(row) && hasShares(row) && row.earnings != null;
const key = ({ cik, key }: Bank) => JSON.stringify([cik, key]);

function build(output: string) {
  const base = inspected<FrozenReceipt>("bank-fundamentals-freeze.json");
  const outcomes = inspected<{ detail: Ref; freezeSha256: string }>("bank-fundamentals-observed.json");
  const formationCapital = inspected<ExtractReceipt & { originalFormationSha256: string }>("bank-capital-freeze.json");
  const outcomeCapital = inspected<ExtractReceipt & { originalOutcomeSha256: string; frozenCapitalSha256: string }>(
    "bank-capital-observed.json");
  const bankRelationships = inspected<{ detail: Ref; originals: { formation: string; outcomes: string } }>(
    "bank-subsidiaries-receipt.json");
  assert.equal(outcomes.receipt.freezeSha256, base.digest);
  assert.equal(formationCapital.receipt.originalFormationSha256, base.digest);
  assert.equal(outcomeCapital.receipt.originalOutcomeSha256, outcomes.digest);
  assert.equal(outcomeCapital.receipt.frozenCapitalSha256, formationCapital.digest);
  assert.equal(bankRelationships.receipt.originals.formation, base.digest);
  assert.equal(bankRelationships.receipt.originals.outcomes, outcomeCapital.digest);

  const facts = new Map<string, CompanyFacts>();
  const formationExtracts = indexedExtracts(formationCapital.receipt, base.digest);
  const outcomeExtracts = indexedExtracts(outcomeCapital.receipt, outcomes.digest);
  const formations = new Map(detail<{ decisionAt: string; period: string; rows: FiscalRow[] }[]>(base.receipt)
    .map(({ decisionAt, ...cohort }) => [decisionAt, { ...cohort, rows: new Map(cohort.rows.map((row) => [key(row), row])) }]));
  const actuals = new Map(detail<{ decisionAt: string; horizon: number; targetPeriod: string; cases: FiscalRow[] }[]>(outcomes.receipt)
    .filter(({ horizon }) => horizon === 5).map(({ decisionAt, targetPeriod, cases }) => [
      decisionAt, { targetPeriod, rows: new Map(cases.map((row) => [key(row), row])) },
    ]));
  const relationships = new Map(detail<{ decisionAt: string; formationFiscalPeriod: string; targetFiscalPeriod: string;
    issuers: Relationship[] }[]>(bankRelationships.receipt)
    .map((cohort) => [cohort.decisionAt, { ...cohort, issuers: new Map(cohort.issuers.map((row) => [row.cik, row])) }]));

  function recover(row: FinancialRow, filing: OriginalFiling | null | undefined, extracts: ReturnType<typeof indexedExtracts>,
    cutoff?: string) {
    if (row.book != null || !filing) return { ...row, commonBookBridge: null };
    const source = extracts.get(filing.accession);
    if (!source) return { ...row, commonBookBridge: null };
    assert.equal(source.extract.period, filing.periodEnd);
    if (cutoff) {
      const session = { date: exchangeDate(Date.parse(cutoff)), closeAt: cutoff };
      const published = [filing.filed, source.extract.dateDisagreement?.bulkFiled ?? ""].sort().at(-1)!;
      if (!filingAvailableAt({ accession: filing.accession, acceptedAt: filing.acceptedAt,
        publishedAt: published > exchangeDate(Date.parse(filing.acceptedAt)) ? published : undefined }, session)) {
        return { ...row, commonBookBridge: null };
      }
    }
    const originalFacts = base.receipt.sources[row.cik]["facts.json.gz"];
    if (!facts.has(row.cik)) facts.set(row.cik, parse<CompanyFacts>(gunzipSync(archived(originalFacts))));
    const proof = commonBookBridge(row.cik, filing.accession, source.extract, facts.get(row.cik)!);
    if (!proof) return { ...row, commonBookBridge: null };
    return { ...row, book: proof.value, commonBookBridge: { ...proof, filing, companyFactsSha256: originalFacts,
      secExtract: source.archive, secExtractSha256: source.sha256 } };
  }

  const comparisons = detail<Cohort[]>(outcomeCapital.receipt).map(({ decisionAt, targetPeriod, cases }) => {
    const frozen = formations.get(decisionAt);
    const realized = actuals.get(decisionAt);
    const relationship = relationships.get(decisionAt);
    assert.ok(frozen && realized && realized.targetPeriod === targetPeriod && relationship &&
      relationship.formationFiscalPeriod === frozen.period && relationship.targetFiscalPeriod === targetPeriod);
    return { decisionAt, formationPeriod: frozen.period, targetPeriod, cases: cases.map(({ formation, target }) => {
      const first = frozen.rows.get(key(formation));
      const second = realized.rows.get(key(target));
      const bank = relationship.issuers.get(formation.cik);
      assert.ok(first && second && bank && key(formation) === key(target));
      return { ticker: first.ticker, original: { formation, target }, relationship: {
        status: bank.relationshipStatus,
        bothEndpointBankLinks: (bank.formationBanks.length > 0 || !!bank.directOwnershipEvidence) && bank.targetBanks.length > 0,
      },
        formation: recover(formation, first.filing, formationExtracts, decisionAt),
        target: recover(target, second.target, outcomeExtracts) };
    }) };
  });
  const packed = gzipSync(JSON.stringify(comparisons) + "\n");
  const digest = sha256(packed);
  const filename = join(archive, digest);
  if (existsSync(filename)) archived(digest, packed.length);
  else writeFileSync(filename, packed, { flag: "wx" });
  const counts = (cases: Pair[]) => ({
    bookPairs: cases.filter(({ formation, target }) => hasBook(formation) && hasBook(target)).length,
    commonBookAndSharePairs: cases.filter(({ formation, target }) => [formation, target].every((r) => hasBook(r) && hasShares(r))).length,
    completeFinancialPairs: cases.filter(({ formation, target }) => complete(formation) && complete(target)).length,
  });
  const receipt = { schemaVersion: 1, mode: "common-book-equity-balance-bridge", fund: "KRE",
    dependencySha256: { originalFormation: base.digest, originalOutcomes: outcomes.digest,
      formationCapital: formationCapital.digest, outcomeCapital: outcomeCapital.digest, bankRelationships: bankRelationships.digest },
    sourceCodeSha256: sha256(readFileSync(new URL(import.meta.url))),
    policy: "Fill missing common book from exact-period original SEC line items that sum to the filed equity total. Treat generic paid-in capital as common only when preferred capital is absent or fully identified. Retain all prior verified share and earnings amounts; counts precede tangible adjustments and acquisition scope checks.",
    detail: { sha256: digest, bytes: packed.length },
    formations: comparisons.map(({ cases, ...cohort }) => ({ ...cohort, requestedPairs: cases.length,
      previous: counts(cases.map(({ original }) => original)), supported: counts(cases),
      completeFinancialPairsWithBankLinks: cases.filter(({ formation, target, relationship }) =>
        complete(formation) && complete(target) && relationship.bothEndpointBankLinks).length,
      addedFormationBook: cases.filter(({ formation }) => formation.commonBookBridge).length,
      addedTargetBook: cases.filter(({ target }) => target.commonBookBridge).length })),
  };
  writeFileSync(output, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
}

if (import.meta.main) {
  const [output, extra] = process.argv.slice(2);
  if (!output || extra || existsSync(output)) throw new Error("Provide a fresh common-book bridge receipt path.");
  build(output);
}
