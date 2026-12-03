import assert from "node:assert/strict";
import { existsSync, linkSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { OriginalFiling } from "./valuation-research-actuals.ts";
import { bankCapitalProof, type CapitalExtract } from "./valuation-research-bank-capital-proof.ts";
import type { CompanyFacts } from "./valuation-research-bank-statements.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";
import { exchangeDate } from "../src/lib/market-price.ts";

type Ref = { sha256: string; bytes: number };
type FormationReceipt = { detail: Ref; sources: Record<string, Record<string, string>> };
type OutcomeReceipt = { detail: Ref; freezeSha256: string };
type NoteReceipt = { detail: Ref; formationReceiptSha256: string; originalOutcomeSha256?: string; supplementalFormationSha256?: string };
type NoteEvidence = { decisionAt: string; additions: { cik: string; ttmCommonEarnings: number | null }[] };
type Extraction = { schemaVersion: number; mode: string; baseReceiptSha256: string; source: string; archiveSha256: string; requested: string[];
  missingAccessions: string[]; accessions: Record<string, CapitalExtract & { dateDisagreement?: { catalogFiled: string; bulkFiled: string } }> };
type Evidence = { commonBook: { value: number } | null; commonShares: { value: number } | null; ttmCommonEarnings: number | null };
type Position = { cik: string; key: string | number; evidence: Evidence | null; filing?: OriginalFiling | null; target?: OriginalFiling | null };
type Formation = { decisionAt: string; period: string; rows: Position[] };
type Outcome = { decisionAt: string; horizon: number; targetPeriod: string; cases: Position[] };
type ShareBasisReview = { cik: string; accession: string; period: string; disclosedPeriodEndSharesThousands: number };

const archive = ".valuation-backtest/snapshots/objects";
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

function sourceBytes(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(sha256(bytes), digest);
  return bytes;
}

function detail<T>(ref: Ref) {
  const bytes = sourceBytes(ref.sha256);
  assert.equal(bytes.length, ref.bytes);
  return parse<T>(gunzipSync(bytes));
}

function preserve(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(archive, digest);
  if (existsSync(path)) sourceBytes(digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function extracts(directory: string, expected: string, mode: string, wanted: Set<string>) {
  const balances = new Map<string, Extraction["accessions"][string]>();
  const accounted = new Set<string>();
  const sources = readdirSync(directory).filter((file) => /^\d{4}q[1-4]\.zip\.json\.gz$/.test(file)).sort().map((file) => {
    const path = join(directory, file);
    const bytes = readFileSync(path);
    const extracted = parse<Extraction>(gunzipSync(bytes));
    assert.equal(extracted.schemaVersion, 2);
    assert.equal(extracted.baseReceiptSha256, expected);
    assert.equal(extracted.mode, mode);
    const records = Object.entries(extracted.accessions);
    assert.deepEqual([...records.map(([accession]) => accession), ...extracted.missingAccessions].sort(), extracted.requested);
    for (const accession of extracted.requested) {
      assert.ok(wanted.has(accession) && !accounted.has(accession), `Unexpected or repeated extract request ${accession}`);
      accounted.add(accession);
    }
    for (const [key, balance] of records) balances.set(key, balance);
    const digest = sha256(bytes);
    const stored = join(archive, digest);
    if (!existsSync(stored)) linkSync(path, stored);
    return [file, { sha256: digest, bytes: bytes.length, source: extracted.source, originalArchiveSha256: extracted.archiveSha256,
      missing: extracted.missingAccessions }] as const;
  });
  assert.deepEqual([...accounted].sort(), [...wanted].sort());
  return { balances, sources: Object.fromEntries(sources) };
}

const value = (item: { value: number } | null | undefined) => item?.value ?? null;
const positive = (amount: number | null) => amount != null && amount > 0;
const hasBookAndShares = ({ book, shares }: { book: number | null; shares: number | null }) => positive(book) && positive(shares);
const usable = (row: { book: number | null; shares: number | null; earnings: number | null }) => hasBookAndShares(row) && row.earnings != null;

function summaries(rows: ProofRow[]) {
  return { positiveBook: rows.filter(({ book }) => positive(book)).length,
    datedCommonShares: rows.filter(({ shares }) => positive(shares)).length,
    bookAndShares: rows.filter(hasBookAndShares).length, bookSharesAndTrailingEarnings: rows.filter(usable).length };
}

function proofCollector(receipt: FormationReceipt, reviews = new Map<string, ShareBasisReview>()) {
  const facts = new Map<string, CompanyFacts>();
  return (position: Position, filing: OriginalFiling | null | undefined, source: Extraction["accessions"][string] | undefined,
    noteEarnings: number | undefined, formationClose?: string) => {
    const { cik, key, evidence } = position;
    const previous = { book: value(evidence?.commonBook), shares: value(evidence?.commonShares), earnings: evidence?.ttmCommonEarnings ?? noteEarnings ?? null };
    if (!filing || !source || (previous.book != null && previous.shares != null)) return { cik, key, previous, ...previous, additions: null };
    assert.equal(source.period, filing.periodEnd);
    const dateDisagreement = source.dateDisagreement;
    if (formationClose) {
      const date = exchangeDate(Date.parse(formationClose));
      const filed = [filing.filed, dateDisagreement?.bulkFiled ?? ""].sort().at(-1)!;
      if (!filingAvailableAt({ accession: filing.accession, acceptedAt: filing.acceptedAt,
        publishedAt: filed > exchangeDate(Date.parse(filing.acceptedAt)) ? filed : undefined }, { date, closeAt: formationClose })) {
        return { cik, key, previous, ...previous, additions: null, dateDisagreement, status: "bulk-availability-after-formation" };
      }
    }
    if (!facts.has(cik)) facts.set(cik, parse<CompanyFacts>(gunzipSync(sourceBytes(receipt.sources[cik]["facts.json.gz"]))));
    const proof = bankCapitalProof(cik, filing.accession, source, facts.get(cik)!);
    const book = previous.book == null ? proof.commonBook : null;
    const review = reviews.get(filing.accession);
    if (review) assert.ok(review.cik === cik && review.period === source.period);
    const shares = previous.shares == null && (!review || (proof.commonShares &&
      Math.round(proof.commonShares.value / 1_000) === review.disclosedPeriodEndSharesThousands)) ? proof.commonShares : null;
    return { cik, key, previous, book: previous.book ?? value(book), shares: previous.shares ?? value(shares), earnings: previous.earnings,
      additions: book || shares ? { book, shares } : null, dateDisagreement };
  };
}

type ProofRow = ReturnType<ReturnType<typeof proofCollector>>;

function wanted(rows: Position[], source: "filing" | "target") {
  return new Set(rows.flatMap((row) => row[source] && (!row.evidence?.commonBook || !row.evidence.commonShares) ? [row[source]!.accession] : []));
}

function earningsByCohort(receipt: NoteReceipt) {
  const notes = detail<NoteEvidence[]>(receipt.detail);
  return new Map(notes.map(({ decisionAt, additions }) => [decisionAt,
    new Map(additions.flatMap(({ cik, ttmCommonEarnings }) => ttmCommonEarnings == null ? [] : [[cik, ttmCommonEarnings] as const]))]));
}

function code() {
  return Object.fromEntries(["./valuation-research-bank-capital.ts", "./valuation-research-bank-capital-proof.ts",
    "./valuation-research-bank-capital-sources.py", "./valuation-research-time.ts", "../src/lib/market-price.ts"]
    .map((file) => [file, sha256(readFileSync(new URL(file, import.meta.url)))]));
}

function formation(base: Buffer, notes: Buffer, sourceDirectory: string) {
  const receipt = parse<FormationReceipt>(base);
  const noteReceipt = parse<NoteReceipt>(notes);
  assert.equal(noteReceipt.formationReceiptSha256, sha256(base));
  const cohorts = detail<Formation[]>(receipt.detail);
  const { balances, sources } = extracts(sourceDirectory, sha256(base), "formation", wanted(cohorts.flatMap(({ rows }) => rows), "filing"));
  const earnings = earningsByCohort(noteReceipt);
  const reviewBytes = readFileSync("research/valuation/bank-capital-formation-review.json");
  const { shareBasisReviews } = parse<{ shareBasisReviews: ShareBasisReview[] }>(reviewBytes);
  const reviews = new Map(shareBasisReviews.map((row) => [row.accession, row]));
  assert.equal(shareBasisReviews.length, reviews.size);
  const collect = proofCollector(receipt, reviews);
  const recovered = cohorts.map(({ decisionAt, period, rows }) => ({ decisionAt, period,
    rows: rows.map((row) => collect(row, row.filing, row.filing ? balances.get(row.filing.accession) : undefined, earnings.get(decisionAt)?.get(row.cik), decisionAt)) }));
  return { schemaVersion: 1, mode: "formation-capital-proof", originalFormationSha256: sha256(base), noteReceiptSha256: sha256(notes),
    shareBasisReviewSha256: sha256(reviewBytes),
    policy: "Fill missing common equity or fiscal-date shares with explicit original balance-sheet evidence. Preserve conflicting sources and unresolved classes. Formation availability checks include the later filed date when the source catalogs disagree.",
    sources, codeSha256: code(), detail: preserve(recovered), formations: recovered.map(({ decisionAt, period, rows }) => ({
      decisionAt, period, original: summaries(rows.map((row) => ({ ...row, ...row.previous }))), supported: summaries(rows),
    })) };
}

function outcomes(base: Buffer, notes: Buffer, sourceDirectory: string, outcomePath: string, formationPath: string) {
  const frozenInput = readFileSync(formationPath);
  const outcomeInput = readFileSync(outcomePath);
  const frozen = parse<{ detail: Ref; originalFormationSha256: string; noteReceiptSha256: string }>(frozenInput);
  assert.equal(frozen.originalFormationSha256, sha256(base));
  const outcome = parse<OutcomeReceipt>(outcomeInput);
  const noteReceipt = parse<NoteReceipt>(notes);
  assert.equal(outcome.freezeSha256, sha256(base));
  assert.equal(noteReceipt.originalOutcomeSha256, sha256(outcomeInput));
  assert.equal(noteReceipt.supplementalFormationSha256, frozen.noteReceiptSha256);
  const frozenRows = new Map(detail<{ decisionAt: string; rows: ProofRow[] }[]>(frozen.detail).map(({ decisionAt, rows }) => [decisionAt, rows]));
  const targets = detail<Outcome[]>(outcome.detail).filter(({ horizon }) => horizon === 5);
  const { balances, sources } = extracts(sourceDirectory, sha256(outcomeInput), "outcomes", wanted(targets.flatMap(({ cases }) => cases), "target"));
  const earnings = earningsByCohort(noteReceipt);
  const collect = proofCollector(parse<FormationReceipt>(base));
  const observed = targets.map(({ decisionAt, targetPeriod, cases }) => ({ decisionAt, targetPeriod, cases: cases.map((row) => {
    const form = frozenRows.get(decisionAt)?.find(({ cik, key }) => cik === row.cik && key === row.key);
    assert.ok(form);
    const target = collect(row, row.target, row.target ? balances.get(row.target.accession) : undefined, earnings.get(decisionAt)?.get(row.cik));
    return { formation: form, target };
  }) }));
  return { schemaVersion: 1, mode: "five-year-capital-proof", originalOutcomeSha256: sha256(outcomeInput),
    frozenCapitalSha256: sha256(frozenInput), noteReceiptSha256: sha256(notes), sources, codeSha256: code(), detail: preserve(observed),
    formations: observed.map(({ decisionAt, targetPeriod, cases }) => ({ decisionAt, targetPeriod,
      priorBookPairs: cases.filter(({ formation, target }) => positive(formation.previous.book) && positive(target.previous.book)).length,
      priorSharePairs: cases.filter(({ formation, target }) => positive(formation.previous.shares) && positive(target.previous.shares)).length,
      priorBookAndSharePairs: cases.filter(({ formation, target }) => hasBookAndShares(formation.previous) && hasBookAndShares(target.previous)).length,
      priorCompletePairs: cases.filter(({ formation, target }) => usable(formation.previous) && usable(target.previous)).length,
      supportedBookPairs: cases.filter(({ formation, target }) => positive(formation.book) && positive(target.book)).length,
      supportedSharePairs: cases.filter(({ formation, target }) => positive(formation.shares) && positive(target.shares)).length,
      supportedBookAndSharePairs: cases.filter(({ formation, target }) => hasBookAndShares(formation) && hasBookAndShares(target)).length,
      supportedCompletePairs: cases.filter(({ formation, target }) => usable(formation) && usable(target)).length,
    })) };
}

const [mode, basePath, notesPath, directory, output, rawObserved, frozenCapital] = process.argv.slice(2);
if (!basePath || !notesPath || !directory || !output || existsSync(output) || (mode === "freeze" ? rawObserved || frozenCapital :
  mode !== "observe" || !rawObserved || !frozenCapital)) {
  throw new Error("Use valuation-research-bank-capital.ts freeze BASE_FORMATION NOTES FORMATION_EXTRACTS NEW_RECEIPT or observe BASE_FORMATION NOTES OUTCOME_EXTRACTS NEW_RECEIPT BASE_OBSERVED CAPITAL_FREEZE");
}
const base = readFileSync(basePath);
const notes = readFileSync(notesPath);
const result = mode === "freeze" ? formation(base, notes, directory) : outcomes(base, notes, directory, rawObserved, frozenCapital);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
