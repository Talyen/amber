import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { OriginalFiling } from "./valuation-research-actuals.ts";
import { extractPrimaryStatements, type CompanyFacts, type PrimaryStatement } from "./valuation-research-bank-statements.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";
import { exchangeDate } from "../src/lib/market-price.ts";

type Ref = { sha256: string; bytes: number };
type Freeze = { detail: Ref; sources: Record<string, Record<string, string>>; bulkSources: Record<string, string> };
type Observation = { detail: Ref; freezeSha256: string; bulkSources: Record<string, string> };
type Year = { end: string; start: string; quarters: number; comparativeEnd: string; comparativeStart: string };
type Metric = { value: number };
type Evidence = { fiscalWindow: Year; commonBook: Metric | null; commonShares: Metric | null;
  commonEarnings: Metric | null; priorYearComparativeEarnings: Metric | null; ttmCommonEarnings: number | null;
  precedingAnnual: { filing: OriginalFiling; commonEarnings: Metric | null } | null };
type Row = { key: string | number; cik: string; evidence: Evidence | null };
type Cohort = { decisionAt: string; rows: (Row & { filing: OriginalFiling | null })[] };
type Followup = { decisionAt: string; targetPeriod: string; horizon: number;
  cases: (Row & { target: OriginalFiling | null })[] };
type Note = { heading: string; rule: string; years: string[]; excerpt: string; sectionSha256: string };
type Document = { originalSha256: string; notes: Note[]; compressedSha256: string; source: string; cik: string };
type Request = { cik: string; filing: OriginalFiling };
type Recovered = { value: number; accession: string; start: string; end: string; note: Note; archive: string | null };

const archive = ".valuation-backtest/snapshots/objects";
const parser = new URL("./read-valuation-bank-eps-notes.py", import.meta.url);
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

function bytesFor(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(sha256(bytes), digest);
  return bytes;
}

function archived<T>(receipt: Ref) {
  const bytes = bytesFor(receipt.sha256);
  assert.equal(bytes.length, receipt.bytes);
  return parse<T>(gunzipSync(bytes));
}

function store(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(archive, digest);
  if (existsSync(path)) bytesFor(digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

const hasBookAndShares = (e: Evidence | null): e is Evidence => !!e?.commonBook && e.commonBook.value > 0 && !!e.commonShares;
const complete = (e: Evidence | null) => hasBookAndShares(e) && e.ttmCommonEarnings != null;
const appropriate = (e: Evidence | null): e is Evidence => hasBookAndShares(e) && e.ttmCommonEarnings == null;

function needed(cik: string, evidence: Evidence, filing: OriginalFiling): Request[] {
  const requests = [];
  if (!evidence.commonEarnings || (filing.form === "10-Q" && !evidence.priorYearComparativeEarnings)) requests.push({ cik, filing });
  if (evidence.precedingAnnual && !evidence.precedingAnnual.commonEarnings) requests.push({ cik, filing: evidence.precedingAnnual.filing });
  return requests;
}

function originalDocuments(requests: Request[], directory: string) {
  const planned = new Map<string, Request>();
  for (const request of requests) {
    const { cik, filing } = request;
    assert.match(filing.accession, /^\d{10}-\d{2}-\d{6}$/);
    assert.ok(filing.source.startsWith(`https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${filing.accession.replaceAll("-", "")}/`));
    const existing = planned.get(filing.accession);
    if (existing) assert.deepEqual(request, existing);
    planned.set(filing.accession, request);
  }
  const paths = [...planned.keys()].sort().map((accession) => join(directory, `${accession}.html.gz`)).filter(existsSync);
  const detected = paths.length ? parse<Record<string, Pick<Document, "notes" | "originalSha256">>>(execFileSync("python3",
    [fileURLToPath(parser), ...paths], { maxBuffer: 8 * 1024 * 1024 })) : {};
  const documents = new Map(Object.entries(detected).map(([accession, evidence]) => {
    const row = planned.get(accession)!;
    const sourcePath = join(directory, `${accession}.html.gz`);
    const compressedSha256 = sha256(readFileSync(sourcePath));
    const archivedPath = join(archive, compressedSha256);
    if (!existsSync(archivedPath)) linkSync(sourcePath, archivedPath);
    return [accession, { ...evidence, compressedSha256, cik: row.cik, source: row.filing.source }] as const;
  }));
  return { planned, documents };
}

async function proofSources(requests: Request[], directory: string, receipt: Freeze, bulk: Record<string, string>) {
  const { planned, documents } = originalDocuments(requests, directory);
  const usable = [...documents].filter(([, doc]) => doc.notes.length);
  const years = new Set(usable.map(([accession]) => planned.get(accession)!.filing.filed.slice(0, 4)));
  const bulkFiles = Object.entries(bulk).filter(([filename]) => years.has(filename.slice(0, 4)));
  for (const [, digest] of bulkFiles) bytesFor(digest);
  const statements = await extractPrimaryStatements(new Map(bulkFiles.map(([name, digest]) => [name, join(archive, digest)])),
    new Set(usable.map(([accession]) => accession)));
  const companies = new Map([...new Set(usable.map(([, doc]) => doc.cik))].map((cik) => {
    const data = parse<CompanyFacts>(gunzipSync(bytesFor(receipt.sources[cik]["facts.json.gz"])));
    assert.equal(String(data.cik).padStart(10, "0"), cik);
    return [cik, data] as const;
  }));
  return { planned, documents, statements, companies, bulkSources: Object.fromEntries(bulkFiles) };
}

type Proof = Awaited<ReturnType<typeof proofSources>>;

function tagValues(tag: string, facts: CompanyFacts, statement: PrimaryStatement | undefined,
  accession: string, start: string, end: string, quarters: number) {
  const api = (facts.facts["us-gaap"]?.[tag]?.units.USD ?? []).filter((item) => item.accn === accession &&
    item.start === start && item.end === end && Number.isFinite(item.val));
  const bulk = (statement?.numbers ?? []).filter((item) => item.tag === tag && item.unit === "USD" && item.end === end &&
    item.quarters === quarters && item.version.startsWith("us-gaap/"));
  return new Set([...api.map(({ val }) => val), ...bulk.map(({ value }) => value)]);
}

function recover(proof: Proof, cik: string, filing: OriginalFiling, start: string, end: string, quarters: number): Recovered | null {
  const doc = proof.documents.get(filing.accession);
  const note = doc?.notes.find(({ years }) => years.includes(end.slice(0, 4)) && years.includes(filing.periodEnd.slice(0, 4)));
  if (!note) return null;
  assert.equal(doc?.cik, cik);
  const facts = proof.companies.get(cik)!;
  const statement = proof.statements.get(filing.accession);
  const values = (tag: string) => tagValues(tag, facts, statement, filing.accession, start, end, quarters);
  const parent = values("NetIncomeLoss");
  if (parent.size !== 1) return null;
  const [value] = parent;
  if ([...values("NetIncomeLossAvailableToCommonStockholdersBasic")].some((amount) => amount !== value) ||
      [...values("PreferredStockDividendsAndOtherAdjustments")].some((amount) => amount !== 0)) return null;
  return { value, accession: filing.accession, start, end, note, archive: statement?.archive ?? null };
}

function reconcile(row: Row, filing: OriginalFiling, evidence: Evidence, proof: Proof) {
  const { fiscalWindow, precedingAnnual } = evidence;
  const { start, end, quarters, comparativeStart, comparativeEnd } = fiscalWindow;
  const current = evidence.commonEarnings ?? recover(proof, row.cik, filing, start, end, quarters);
  const comparative = evidence.priorYearComparativeEarnings ?? (quarters < 4 ? recover(proof, row.cik, filing, comparativeStart, comparativeEnd, quarters) : null);
  const annual = precedingAnnual?.commonEarnings ?? (precedingAnnual ?
    recover(proof, row.cik, precedingAnnual.filing, comparativeStart, precedingAnnual.filing.periodEnd, 4) : null);
  const trailing = quarters === 4 ? current?.value ?? null : current && comparative && annual ?
    annual.value + current.value - comparative.value : null;
  const changed = [current, comparative, annual].filter((item): item is Recovered => !!item && "note" in item);
  return { key: row.key, cik: row.cik, recovered: changed, ttmCommonEarnings: trailing };
}

function admit(filing: OriginalFiling, decisionAt: string) {
  assert.ok(filingAvailableAt({ ...filing, publishedAt: filing.filed > exchangeDate(Date.parse(filing.acceptedAt)) ? filing.filed : undefined },
    { date: exchangeDate(Date.parse(decisionAt)), closeAt: decisionAt }), `Filing unavailable at formation: ${filing.accession}`);
}

function provenance(proof: Proof) {
  return { requested: proof.planned.size, recoveredOriginalDocuments: proof.documents.size,
    documentsWithNumeratorEvidence: [...proof.documents.values()].filter(({ notes }) => notes.length).length,
    originalDocuments: Object.fromEntries(proof.documents), bulkSources: proof.bulkSources,
    codeSha256: {
      supplement: sha256(readFileSync(new URL(import.meta.url))), noteParser: sha256(readFileSync(parser)),
      primaryStatements: sha256(readFileSync(new URL("./valuation-research-bank-statements.ts", import.meta.url))),
    } };
}

async function formation(bytes: Buffer, directory: string) {
  const receipt = parse<Freeze>(bytes);
  const cohorts = archived<Cohort[]>(receipt.detail);
  const requests: Request[] = [];
  for (const { decisionAt, rows } of cohorts) for (const row of rows) {
    if (!row.filing || !appropriate(row.evidence)) continue;
    for (const request of needed(row.cik, row.evidence, row.filing)) {
      admit(request.filing, decisionAt);
      requests.push(request);
    }
  }
  const proof = await proofSources(requests, directory, receipt, receipt.bulkSources);
  const detail = cohorts.map(({ decisionAt, rows }) => ({ decisionAt,
    additions: rows.flatMap((row) => {
      if (!row.filing || !appropriate(row.evidence)) return [];
      const recovered = reconcile(row, row.filing, row.evidence, proof);
      return recovered.recovered.length ? [recovered] : [];
    }), originalComplete: rows.filter(({ evidence }) => complete(evidence)).length }));
  return { schemaVersion: 1, mode: "formation-earnings-note-supplement", formationReceiptSha256: sha256(bytes),
    ...provenance(proof), detail: store(detail), formations: detail.map(({ decisionAt, originalComplete, additions }) => ({ decisionAt,
      originalComplete, suppliedAtLeastOneEarningsComponent: additions.length,
      noteSupplementedComplete: originalComplete + additions.filter(({ ttmCommonEarnings }) => ttmCommonEarnings != null).length })) };
}

async function outcomes(bytes: Buffer, directory: string, observedPath: string, supplementPath: string) {
  const receipt = parse<Freeze>(bytes);
  const originalOutcome = readFileSync(observedPath);
  const observation = parse<Observation>(originalOutcome);
  const supplementalBytes = readFileSync(supplementPath);
  const supplemental = parse<{ formationReceiptSha256: string; detail: Ref }>(supplementalBytes);
  assert.equal(observation.freezeSha256, sha256(bytes));
  assert.equal(supplemental.formationReceiptSha256, sha256(bytes));
  const frozen = archived<Cohort[]>(receipt.detail);
  const supplement = archived<{ decisionAt: string; additions: { cik: string; ttmCommonEarnings: number | null }[] }[]>(supplemental.detail);
  const targets = archived<Followup[]>(observation.detail).filter(({ horizon }) => horizon === 5);
  const plans = targets.map(({ decisionAt, targetPeriod, cases }) => {
    const originalRows = frozen.find((cohort) => cohort.decisionAt === decisionAt)!.rows;
    const originalEligible = new Set(originalRows.filter(({ evidence }) => complete(evidence)).map(({ cik }) => cik));
    const formationEligible = new Set([...originalEligible, ...supplement.find((cohort) => cohort.decisionAt === decisionAt)!.additions
      .filter(({ ttmCommonEarnings }) => ttmCommonEarnings != null).map(({ cik }) => cik)]);
    const matchingBookShares = new Set(originalRows.filter(({ evidence }) => hasBookAndShares(evidence)).map(({ cik }) => cik));
    assert.ok(cases.every(({ target }) => !target || Date.parse(target.acceptedAt) > Date.parse(decisionAt)));
    return { decisionAt, targetPeriod, cases, originalEligible, formationEligible, matchingBookShares };
  });
  const requests = plans.flatMap(({ cases, matchingBookShares }) => cases.flatMap((row) => row.target && appropriate(row.evidence) &&
    matchingBookShares.has(row.cik) ? needed(row.cik, row.evidence, row.target) : []));
  const proof = await proofSources(requests, directory, receipt, observation.bulkSources);
  const detail = plans.map(({ decisionAt, targetPeriod, cases, originalEligible, formationEligible, matchingBookShares }) => {
    const additions = cases.flatMap((row) => {
      if (!row.target || !appropriate(row.evidence) || !matchingBookShares.has(row.cik)) return [];
      const recovered = reconcile(row, row.target, row.evidence, proof);
      return recovered.recovered.length ? [recovered] : [];
    });
    const gained = new Set(additions.filter(({ ttmCommonEarnings }) => ttmCommonEarnings != null).map(({ cik }) => cik));
    const originalPaired = cases.filter(({ cik, evidence }) => originalEligible.has(cik) && complete(evidence)).length;
    const noteSupplementedPaired = cases.filter(({ cik, evidence }) => formationEligible.has(cik) && (complete(evidence) || gained.has(cik))).length;
    const bookAndSharePairs = cases.filter(({ cik, evidence }) => matchingBookShares.has(cik) && hasBookAndShares(evidence)).length;
    return { decisionAt, targetPeriod, originalPaired, noteSupplementedPaired, bookAndSharePairs, additions };
  });
  return { schemaVersion: 1, mode: "five-year-earnings-note-supplement", formationReceiptSha256: sha256(bytes),
    originalOutcomeSha256: sha256(originalOutcome), supplementalFormationSha256: sha256(supplementalBytes), ...provenance(proof),
    detail: store(detail), formations: detail.map(({ decisionAt, targetPeriod, originalPaired, noteSupplementedPaired, bookAndSharePairs }) =>
      ({ decisionAt, targetPeriod, originalPaired, noteSupplementedPaired, bookAndSharePairs })) };
}

const [mode, base, directory, output, observed, supplement] = process.argv.slice(2);
if (!base || !directory || !output || existsSync(output) || (mode === "freeze" ? observed || supplement :
  mode !== "observe" || !observed || !supplement)) {
  throw new Error("Use bank-earnings-notes.ts freeze BASE_FORMATION ORIGINAL_HTML_DIR NEW_RECEIPT or observe BASE_FORMATION ORIGINAL_HTML_DIR NEW_RECEIPT BASE_OBSERVED SUPPLEMENTED_FORMATION");
}
const input = readFileSync(base);
const result = mode === "freeze" ? await formation(input, directory) : await outcomes(input, directory, observed, supplement);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
