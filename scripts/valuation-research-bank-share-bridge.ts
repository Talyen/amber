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
type Bank = { cik: string; key: string | number };
type FinancialRow = Bank & { book: number | null; shares: number | null; earnings: number | null };
type FiscalRow = Bank & { filing?: OriginalFiling | null; target?: OriginalFiling | null };
type Status = { status: string; bothEndpointBankLinks: boolean };
type Pair = { ticker?: string; formation: FinancialRow; target: FinancialRow; relationship: Status };
type Cohort = { decisionAt: string; formationPeriod: string; targetPeriod: string; cases: Pair[] };
type Extract = CapitalExtract & { dateDisagreement?: { catalogFiled: string; bulkFiled: string } };
type ExtractRef = Ref & { source: string; originalArchiveSha256: string };
type ExtractReceipt = { sources: Record<string, ExtractRef> };
type DependentReceipt = { detail: Ref; dependencySha256: Record<string, string> };

const root = "research/valuation";
const archive = ".valuation-backtest/snapshots/objects";
const parentTotals = new Set(["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"]);
const commonFace = new Set(["CommonStockValue", "CommonStockValueOutstanding"]);
const treasuryFace = new Set(["TreasuryStockValue", "TreasuryStockCommonValue"]);
const treasuryShareTags = ["TreasuryStockShares", "TreasuryStockCommonShares"];
const issuedShareTags = ["CommonStockSharesIssued"];
const outstandingShareTags = ["CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding"];
const qualifiedCount = /\b(?:unvested|unallocated|unearned|restricted|weighted|diluted|including|excluding|issuable|held in trust|subject to)\b/i;
const issuedAsOutstanding = /\bissued and outstanding\b/i;

function matchingFacts(input: CompanyFacts, accession: string, source: CapitalExtract, tags: string[]) {
  const issuer = tags.flatMap((tag) => ["us-gaap", "dei"].flatMap((namespace) =>
    input.facts[namespace]?.[tag]?.units.shares?.flatMap((row) =>
      row.accn === accession && row.end === source.period && row.start === undefined
        ? [{ tag, shares: row.val, origin: "company-facts" as const }] : []) ?? []));
  const balance = source.numbers.filter((entry) => tags.includes(entry.tag) && entry.unit === "shares" &&
    !entry.commonStockDimension && /^(?:us-gaap|dei)\//.test(entry.version))
    .map(({ tag, value }) => ({ tag, shares: Number(value), origin: "balance-sheet-extract" as const }));
  return [...new Map([...issuer, ...balance].map((entry) => [JSON.stringify(entry), entry])).values()];
}

function sharesPrintedOnFace(line: BalanceLine, value: number) {
  return [...line.label.matchAll(/(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d+)(?![\d.,])/g)]
    .some(([printed]) => Number(printed.replaceAll(",", "")) === value);
}

export function fiscalShareBridge(cik: string, accession: string, source: CapitalExtract, input: CompanyFacts) {
  assert.equal(String(input.cik).padStart(10, "0"), cik);
  const outstanding = matchingFacts(input, accession, source, outstandingShareTags);
  const issued = matchingFacts(input, accession, source, issuedShareTags);
  const treasury = matchingFacts(input, accession, source, treasuryShareTags);
  const issuedValues = new Set(issued.map(({ shares }) => shares));
  const treasuryValues = new Set(treasury.map(({ shares }) => shares));
  if (issuedValues.size !== 1 || treasuryValues.size !== 1) return null;
  const [issuedShares] = issuedValues;
  const [treasuryShares] = treasuryValues;
  if (!Number.isSafeInteger(issuedShares) || !Number.isSafeInteger(treasuryShares) ||
      treasuryShares < 0 || issuedShares <= treasuryShares) return null;
  const shares = issuedShares - treasuryShares;
  if (outstanding.some((fact) => fact.shares !== shares)) return null;
  if (source.numbers.some((fact) => fact.tag === "CommonStockSharesOutstanding" && fact.unit === "shares" &&
      fact.commonStockDimension && Number(fact.value) !== shares)) return null;

  const reportedClasses = new Set(source.balanceLines.flatMap(({ label }) =>
    /\bcommon\b/i.test(label) ? [...label.matchAll(/\bclass\s+([A-Z0-9]+)\b/ig)].map((match) => match[1].toUpperCase()) : []));
  if (reportedClasses.size > 1) return null;
  const matches = source.balanceLines.filter((row) => parentTotals.has(row.tag)).flatMap((closing) => {
    const balance = source.balanceLines.filter(({ report, line }) => report === closing.report && line < closing.line);
    const common = balance.filter(({ tag }) => commonFace.has(tag));
    const boughtBack = balance.filter(({ tag }) => treasuryFace.has(tag));
    if (common.length !== 1 || boughtBack.length !== 1 ||
        [...common, ...boughtBack].some(({ label }) => qualifiedCount.test(label))) return [];
    const issuedLabels = source.balanceLines.filter(({ tag, label }) => issuedShareTags.includes(tag) &&
      /common stock|common shares/i.test(label) && /\bissued\b/i.test(label) && !qualifiedCount.test(label));
    const treasuryLabels = source.balanceLines.filter(({ tag, label }) => treasuryShareTags.includes(tag) &&
      /(?:treasury.*(?:stock|shares)|(?:stock|shares).*treasury)/i.test(label) && !qualifiedCount.test(label) &&
      !/\b(?:purchased|reacquired|repurchased|sold|transferred)\b/i.test(label));
    if (treasuryShares > 0 && [...issuedLabels, ...common].some(({ label }) => issuedAsOutstanding.test(label))) return [];
    if (!issuedLabels.length && !(/\bissued\b/i.test(common[0].label) && sharesPrintedOnFace(common[0], issuedShares))) return [];
    if (!treasuryLabels.length && !(/\bshares\b/i.test(boughtBack[0].label) &&
        sharesPrintedOnFace(boughtBack[0], treasuryShares))) return [];
    return [{ closing, issuedFace: common[0], treasuryFace: boughtBack[0], issuedLabels, treasuryLabels }];
  });
  if (!matches.length) return null;
  return { cik, accession, period: source.period, value: shares, issuedShares, treasuryShares, issued, treasury, outstanding,
    statement: matches[0], basis: "filed-issued-common-less-filed-treasury-common" };
}

const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

function verify(digest: string, size?: number) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(sha256(bytes), digest);
  if (size != null) assert.equal(bytes.length, size);
  return bytes;
}

function ledger<T>(file: string, expected?: string) {
  const body = readFileSync(join(root, file));
  const digest = sha256(body);
  if (expected !== undefined) assert.equal(digest, expected);
  return { data: parse<T>(body), digest };
}

function detail<T>(ref: Ref) {
  return parse<T>(gunzipSync(verify(ref.sha256, ref.bytes)));
}

function extracts(sources: Record<string, ExtractRef>, base: string) {
  const result = new Map<string, { extract: Extract; archive: string; digest: string }>();
  for (const [name, ref] of Object.entries(sources)) {
    const original = parse<{ baseReceiptSha256: string; archiveSha256: string; accessions: Record<string, Extract> }>(
      gunzipSync(verify(ref.sha256, ref.bytes)));
    assert.equal(original.baseReceiptSha256, base);
    assert.equal(original.archiveSha256, ref.originalArchiveSha256);
    for (const [accession, extract] of Object.entries(original.accessions)) {
      assert.ok(!result.has(accession));
      result.set(accession, { extract, archive: name, digest: ref.sha256 });
    }
  }
  return result;
}

const key = ({ cik, key }: Bank) => JSON.stringify([cik, key]);
const positive = (value: number | null) => value != null && value > 0;
const complete = (row: FinancialRow) => positive(row.book) && positive(row.shares) && row.earnings != null;

function run(output: string) {
  const prior = ledger<DependentReceipt>("bank-book-bridge-receipt.json");
  const dependencies = prior.data.dependencySha256;
  const formation = ledger<{ detail: Ref; sources: Record<string, Record<string, string>> }>(
    "bank-fundamentals-freeze.json", dependencies.originalFormation);
  const outcome = ledger<{ detail: Ref }>("bank-fundamentals-observed.json", dependencies.originalOutcomes);
  const formationExtracts = extracts(ledger<ExtractReceipt>("bank-capital-freeze.json", dependencies.formationCapital).data.sources,
    formation.digest);
  const outcomeExtracts = extracts(ledger<ExtractReceipt>("bank-capital-observed.json", dependencies.outcomeCapital).data.sources,
    outcome.digest);
  const conflicts = ledger<{ shareBasisReviews: { accession: string }[] }>("bank-capital-formation-review.json");
  const comparisonConflicts = ledger<{ cases: { accession?: string }[] }>("bank-capital-outcome-review.json");
  const reserved = new Set([...conflicts.data.shareBasisReviews, ...comparisonConflicts.data.cases]
    .flatMap(({ accession }) => accession ? [accession] : []));
  const known = new Map<string, CompanyFacts>();
  const formationRows = new Map(detail<{ decisionAt: string; period: string; rows: FiscalRow[] }[]>(formation.data.detail)
    .map((cohort) => [cohort.decisionAt, { period: cohort.period, rows: new Map(cohort.rows.map((row) => [key(row), row])) }]));
  const outcomeRows = new Map(detail<{ decisionAt: string; horizon: number; targetPeriod: string; cases: FiscalRow[] }[]>(outcome.data.detail)
    .filter(({ horizon }) => horizon === 5)
    .map((cohort) => [cohort.decisionAt, { period: cohort.targetPeriod, rows: new Map(cohort.cases.map((row) => [key(row), row])) }]));

  function reconcile(row: FinancialRow, filing: OriginalFiling | null | undefined, evidence: ReturnType<typeof extracts>, cutoff?: string) {
    if (row.shares != null || !filing || reserved.has(filing.accession)) return { ...row, shareBridge: null };
    const source = evidence.get(filing.accession);
    if (!source) return { ...row, shareBridge: null };
    assert.equal(source.extract.period, filing.periodEnd);
    if (cutoff) {
      const session = { date: exchangeDate(Date.parse(cutoff)), closeAt: cutoff };
      const published = [filing.filed, source.extract.dateDisagreement?.bulkFiled ?? ""].sort().at(-1)!;
      if (!filingAvailableAt({ accession: filing.accession, acceptedAt: filing.acceptedAt,
        publishedAt: published > exchangeDate(Date.parse(filing.acceptedAt)) ? published : undefined }, session)) {
        return { ...row, shareBridge: null };
      }
    }
    const factsDigest = formation.data.sources[row.cik]["facts.json.gz"];
    if (!known.has(row.cik)) known.set(row.cik, parse<CompanyFacts>(gunzipSync(verify(factsDigest))));
    const proof = fiscalShareBridge(row.cik, filing.accession, source.extract, known.get(row.cik)!);
    if (!proof) return { ...row, shareBridge: null };
    return { ...row, shares: proof.value, shareBridge: { ...proof, filing, companyFactsSha256: factsDigest,
      secExtract: source.archive, secExtractSha256: source.digest } };
  }

  const comparisons = detail<Cohort[]>(prior.data.detail).map(({ decisionAt, formationPeriod, targetPeriod, cases }) => {
    const frozen = formationRows.get(decisionAt);
    const realized = outcomeRows.get(decisionAt);
    assert.ok(frozen && realized && frozen.period === formationPeriod && realized.period === targetPeriod);
    return { decisionAt, formationPeriod, targetPeriod, cases: cases.map(({ ticker, formation, target, relationship }) => {
      const first = frozen.rows.get(key(formation));
      const second = realized.rows.get(key(target));
      assert.ok(first && second && key(formation) === key(target));
      return { ticker, relationship, previous: { formationShares: formation.shares, targetShares: target.shares },
        formation: reconcile(formation, first.filing, formationExtracts, decisionAt),
        target: reconcile(target, second.target, outcomeExtracts) };
    }) };
  });
  const packed = gzipSync(JSON.stringify(comparisons) + "\n");
  const digest = sha256(packed);
  const file = join(archive, digest);
  if (existsSync(file)) verify(digest, packed.length);
  else writeFileSync(file, packed, { flag: "wx" });
  writeFileSync(output, JSON.stringify({
    schemaVersion: 1, mode: "fiscal-date-common-share-bridge", fund: "KRE",
    dependencySha256: { priorBookBridge: prior.digest, ...dependencies,
      formationShareDisputes: conflicts.digest, outcomeShareDisputes: comparisonConflicts.digest },
    sourceCodeSha256: sha256(readFileSync(new URL(import.meta.url))),
    policy: "Recover fiscal-date legal common shares from exact issued common and treasury common counts joined to the original balance sheet. Reject conflicting outstanding counts, different share classes, qualified counts and previously documented basis disputes. The bridge preserves existing book and earnings evidence and does not establish split or acquisition comparability.",
    detail: { sha256: digest, bytes: packed.length },
    formations: comparisons.map(({ cases, ...cohort }) => ({
      ...cohort, originalSharePairs: cases.filter(({ previous }) => positive(previous.formationShares) && positive(previous.targetShares)).length,
      supportedSharePairs: cases.filter(({ formation, target }) => positive(formation.shares) && positive(target.shares)).length,
      supportedBookSharePairs: cases.filter(({ formation, target }) => [formation, target].every(({ book, shares }) => positive(book) && positive(shares))).length,
      originalCompletePairs: cases.filter(({ formation, target, previous }) =>
        complete({ ...formation, shares: previous.formationShares }) && complete({ ...target, shares: previous.targetShares })).length,
      supportedCompletePairs: cases.filter(({ formation, target }) => complete(formation) && complete(target)).length,
      supportedCompletePairsWithBankLinks: cases.filter(({ formation, target, relationship }) =>
        complete(formation) && complete(target) && relationship.bothEndpointBankLinks).length,
      addedFormationShareCounts: cases.filter(({ formation }) => formation.shareBridge).length,
      addedTargetShareCounts: cases.filter(({ target }) => target.shareBridge).length,
    })),
  }, null, 2) + "\n", { flag: "wx" });
}

if (import.meta.main) {
  const [output, extra] = process.argv.slice(2);
  if (!output || extra || existsSync(output)) throw new Error("Provide a fresh fiscal-date share bridge receipt path.");
  run(output);
}
