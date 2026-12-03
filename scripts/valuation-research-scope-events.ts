import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

type Columns = Record<"accessionNumber" | "form" | "filingDate" | "reportDate" | "acceptanceDateTime" | "primaryDocument" | "items", string[]>;
type ArchiveRow = { name: string; filingCount: number; filingFrom: string; filingTo: string };
type Catalog = { cik: number | string; filings: { recent: Columns; files: ArchiveRow[] } };
type Entry = { accession: string; form: string; filed: string; reportDate: string; acceptedAt: string | null;
  primaryDocument: string; items: string[]; archivedIn: string };
type Annual = { start: string; periodEnd: string; revenue: number; accession: string };
type BalanceInputs = { summary: { decisionAt: string; evidenceSha256: string; coherentCore: number };
  rows: { issuerId: string; coherent: boolean; securityIds: string[]; reviews: Annual[] }[] };
type Statement = { accession: string; periodEnd: string; status: string; totalLine?: number; cashAcquisitions?: number | null;
  values?: { line: number; tag: string; taxonomy: string; label: string; amount: number }[] };
type Statements = { formation: string; histories: { issuerId: string; periods: Statement[] }[] };

const store = ".valuation-backtest/snapshots/objects";
const dollarMillions = 1e6;
const threshold = 0.05;
const saleTags = new Set(["ProceedsFromDivestitureOfBusinessesNetOfCashDivested", "ProceedsFromDivestitureOfBusinesses",
  "ProceedsFromDivestitureOfInterestInConsolidatedSubsidiaries"]);
const noncashTags = new Set(["BusinessCombinationConsiderationTransferredEquityInterestsIssuedAndIssuable",
  "BusinessCombinationConsiderationTransferredStockOptionsAndAwards", "BusinessCombinationConsiderationTransferredLiabilitiesIncurred",
  "NoncashOrPartNoncashAcquisitionDebtAssumed1", "NoncashOrPartNoncashDivestituresNetLiabilitiesTransferred"]);
const formScope = /^(?:8-K|10-[KQ]\/A)$/;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const readObject = (digest: string) => {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(store, digest));
  assert.equal(sha256(bytes), digest);
  return bytes;
};

function formAvailability(entry: Entry, session: ExchangeSession) {
  // The assigned EDGAR filing date can follow acceptance of an after-hours submission.
  const publishedAt = !entry.acceptedAt || entry.filed > exchangeDate(Date.parse(entry.acceptedAt)) ? entry.filed : undefined;
  return filingAvailableAt({ accession: entry.accession, acceptedAt: entry.acceptedAt ?? undefined, publishedAt }, session);
}

function entries(issuer: string, filename: string, records: Columns) {
  assert.ok(filename === `CIK${issuer}.json` || new RegExp(`^CIK${issuer}-submissions-\\d+\\.json$`).test(filename));
  for (const key of ["form", "filingDate", "reportDate", "acceptanceDateTime", "primaryDocument", "items"] as const) {
    assert.equal(records[key]?.length, records.accessionNumber.length, `Invalid SEC ${key} column in ${filename}.`);
  }
  return records.accessionNumber.flatMap((accession, index) => {
    const form = records.form[index];
    if (!formScope.test(form.replace(/^8-K\/A$/, "8-K"))) return [];
    const filed = records.filingDate[index];
    const reportDate = records.reportDate[index];
    const stamp = records.acceptanceDateTime[index];
    assert.ok(/^\d{10}-\d{2}-\d{6}$/.test(accession) && isDate(filed), `Invalid SEC identifier or filing date in ${filename}.`);
    return [{ accession, form, filed, reportDate, acceptedAt: stamp?.includes("T") && Number.isFinite(Date.parse(stamp)) ? stamp : null,
      primaryDocument: records.primaryDocument[index], items: records.items[index].split(",").map((item) => item.trim()).filter(Boolean).sort(),
      archivedIn: filename } satisfies Entry];
  });
}

function evidencePage(issuer: string, row: Entry) {
  const path = row.primaryDocument || `${row.accession}-index.htm`;
  return `https://www.sec.gov/Archives/edgar/data/${Number(issuer)}/${row.accession.replaceAll("-", "")}/${encodeURIComponent(path)}`;
}

function cashScope(annual: Annual, statement: Statement) {
  assert.equal(annual.accession, statement.accession);
  assert.equal(annual.periodEnd, statement.periodEnd);
  const isStandard = (line: NonNullable<Statement["values"]>[number]) => line.taxonomy.startsWith("us-gaap/");
  const values = statement.values ?? [];
  const sales = values.filter((line) => saleTags.has(line.tag) && isStandard(line) && line.line > (statement.totalLine ?? Infinity) && line.amount > 0);
  // Multiple totals and component lines can cover the same transaction. Keep each line and avoid summing them.
  const materialSales = sales.filter(({ amount }) => amount / dollarMillions >= threshold * annual.revenue);
  const noncash = values.filter((line) => noncashTags.has(line.tag) &&
    (isStandard(line) || line.tag === "NoncashOrPartNoncashDivestituresNetLiabilitiesTransferred") &&
    Math.abs(line.amount) / dollarMillions >= threshold * annual.revenue);
  const cashAcquisitions = statement.cashAcquisitions ?? null;
  return { accession: annual.accession, periodEnd: annual.periodEnd, revenue: annual.revenue, cashAcquisitions,
    materialCashAcquisition: cashAcquisitions !== null && cashAcquisitions >= threshold * annual.revenue,
    materialSales, noncash };
}

function audit(inputPath: string, statementPath: string, directories: string[]) {
  const inputBytes = readFileSync(inputPath);
  const statementBytes = readFileSync(statementPath);
  const input = parse<{ detail: { sha256: string } }>(inputBytes);
  const statements = parse<{ inputReceiptSha256: string; detail: { sha256: string } }>(statementBytes);
  assert.equal(statements.inputReceiptSha256, sha256(inputBytes));
  const formations = parse<BalanceInputs[]>(gunzipSync(readObject(input.detail.sha256)));
  const cash = parse<Statements[]>(gunzipSync(readObject(statements.detail.sha256)));
  const files = new Map<string, Buffer | null>();
  const rootCatalogs = new Map<string, Catalog | null>();
  const entriesByFile = new Map<string, Entry[]>();
  const coveredDates = new Map<string, { first: string; last: string; count: number }>();
  const sourceHashes: Record<string, string> = {};
  function locate(filename: string) {
    if (files.has(filename)) return files.get(filename) ?? null;
    const path = directories.map((directory) => join(directory, filename)).find(existsSync);
    const bytes = path ? readFileSync(path) : null;
    files.set(filename, bytes);
    if (bytes) sourceHashes[filename] = sha256(bytes);
    return bytes;
  }
  const cohorts = formations.map(({ summary, rows }, index) => {
    const session = { date: summary.decisionAt.slice(0, 10), closeAt: summary.decisionAt };
    assert.equal(cash[index].formation, session.date);
    const statementsByIssuer = new Map(cash[index].histories.map((row) => [row.issuerId, row.periods]));
    const periodsBySecurity = new Map(readObject(summary.evidenceSha256).toString("utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { securityId: string; annuals?: { periodEndDate: string }[] })
      .map(({ securityId, annuals }) => [securityId, annuals?.at(-1)?.periodEndDate]));
    const cases = rows.filter(({ coherent }) => coherent).map(({ issuerId, securityIds, reviews }) => {
      assert.match(issuerId, /^\d{10}$/);
      const first = reviews[0].start;
      const last = periodsBySecurity.get(securityIds[0]);
      assert.ok(isDate(first) && last && isDate(last) && first < last && last <= session.date);
      const name = `CIK${issuerId}.json`;
      if (!rootCatalogs.has(issuerId)) {
        const raw = locate(name);
        const root = raw ? parse<Catalog>(raw) : null;
        assert.ok(!root || (String(root.cik).padStart(10, "0") === issuerId && Array.isArray(root.filings.files)), `Invalid issuer catalog ${name}.`);
        rootCatalogs.set(issuerId, root);
        if (root) entriesByFile.set(name, entries(issuerId, name, root.filings.recent));
      }
      const root = rootCatalogs.get(issuerId);
      const missing = root ? [] : [name];
      const dateBoundaryDifferences: string[] = [];
      const countMismatches: string[] = [];
      const sources = root ? [name] : [];
      for (const part of root?.filings.files ?? []) {
        assert.ok(isDate(part.filingFrom) && isDate(part.filingTo) && part.filingFrom <= part.filingTo &&
          new RegExp(`^CIK${issuerId}-submissions-\\d+\\.json$`).test(part.name));
        if (part.filingFrom > session.date || part.filingTo < first) continue;
        const raw = locate(part.name);
        if (!raw) { missing.push(part.name); continue; }
        if (!entriesByFile.has(part.name)) {
          const cols = parse<Columns>(raw);
          const days = cols.filingDate.toSorted();
          assert.ok(isDate(days[0]) && isDate(days.at(-1) ?? ""));
          coveredDates.set(part.name, { first: days[0], last: days.at(-1)!, count: cols.accessionNumber.length });
          entriesByFile.set(part.name, entries(issuerId, part.name, cols));
        }
        const dates = coveredDates.get(part.name)!;
        const boundaryDiffersInWindow = (a: string, b: string) => a !== b &&
          (a < b ? a <= session.date && b >= first : b <= session.date && a >= first);
        if (dates.count !== part.filingCount) countMismatches.push(part.name);
        if (boundaryDiffersInWindow(dates.first, part.filingFrom) || boundaryDiffersInWindow(dates.last, part.filingTo)) {
          dateBoundaryDifferences.push(part.name);
        }
        sources.push(part.name);
      }
      const timeline = new Map<string, ReturnType<typeof publicEntry>>();
      function publicEntry(row: Entry) {
        return { ...row, source: evidencePage(issuerId, row), afterLatestPeriod: isDate(row.reportDate) && row.reportDate > last! };
      }
      let unclassified = 0;
      for (const file of sources) {
        for (const row of entriesByFile.get(file) ?? []) {
          if (row.filed < first || !formAvailability(row, session)) continue;
          if (!row.items.length && /^8-K/.test(row.form)) unclassified++;
          if (!row.items.includes("2.01") && !row.items.includes("4.02") && !/^10-[KQ]\/A$/.test(row.form) && !row.items.includes("9.01")) continue;
          const old = timeline.get(row.accession);
          const entry = publicEntry(row);
          if (old) {
            assert.deepEqual({ ...old, archivedIn: null }, { ...entry, archivedIn: null }, `Conflicting filing ${row.accession}.`);
            continue;
          }
          timeline.set(row.accession, entry);
        }
      }
      const events = [...timeline.values()].sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession));
      const completions = events.filter((row) => row.items.includes("2.01") &&
        (!isDate(row.reportDate) || row.reportDate >= first));
      const completionDays = new Set(completions.map(({ reportDate }) => reportDate).filter(isDate));
      const potentialExhibits = events.filter((row) => row.items.includes("9.01") &&
        (row.items.includes("2.01") || row.form === "8-K/A" && completionDays.has(row.reportDate)));
      const reportingReview = events.filter((row) => row.items.includes("4.02") || /^10-[KQ]\/A$/.test(row.form));
      const statements = statementsByIssuer.get(issuerId);
      assert.ok(statements?.length === reviews.length, `Missing statement history ${issuerId}/${session.date}.`);
      const cashChecks = reviews.map((annual, i) => cashScope(annual, statements[i]));
      const cashAcquisition = cashChecks.some((row) => row.materialCashAcquisition);
      const cashSale = cashChecks.some(({ materialSales }) => materialSales.length > 0);
      const noncash = cashChecks.some(({ noncash: signals }) => signals.length > 0);
      const catalogSegmentsAvailable = !missing.length && !countMismatches.length;
      const scopeReview = completions.length > 0 || cashAcquisition || cashSale || noncash;
      return { issuerId, securityIds, first, last, sources, missing, dateBoundaryDifferences, countMismatches, unclassified,
        catalogSegmentsAvailable, scopeReview,
        cashAcquisition, cashSale, noncash, completions, potentialExhibits, reportingReview, cashChecks };
    });
    assert.equal(cases.length, summary.coherentCore);
    return { formation: session.date, decisionAt: summary.decisionAt, cases };
  });
  const summaries = cohorts.map(({ formation, cases }) => ({ formation, issuers: cases.length,
    availableCatalogSegmentsWithMatchingCounts: cases.filter(({ catalogSegmentsAvailable }) => catalogSegmentsAvailable).length,
    catalogCalendarBoundaryDifferences: cases.filter(({ dateBoundaryDifferences }) => dateBoundaryDifferences.length).length,
    catalogCountMismatches: cases.filter(({ countMismatches }) => countMismatches.length).length,
    completionSignal: cases.filter(({ completions }) => completions.length).length,
    completionAfterLatestFinancialPeriod: cases.filter(({ completions }) => completions.some(({ afterLatestPeriod }) => afterLatestPeriod)).length,
    possibleTransactionExhibits: cases.filter(({ potentialExhibits }) => potentialExhibits.length).length,
    cashAcquisition: cases.filter(({ cashAcquisition }) => cashAcquisition).length,
    cashSale: cases.filter(({ cashSale }) => cashSale).length,
    noncash: cases.filter(({ noncash }) => noncash).length,
    scopeReview: cases.filter(({ scopeReview }) => scopeReview).length,
    scopeOnlyBeyondCashAcquisition: cases.filter(({ scopeReview, cashAcquisition }) => scopeReview && !cashAcquisition).length,
    reportingReview: cases.filter(({ reportingReview }) => reportingReview.length).length }));
  const detail = gzipSync(JSON.stringify(cohorts) + "\n");
  const digest = sha256(detail);
  if (existsSync(join(store, digest))) readObject(digest);
  else writeFileSync(join(store, digest), detail, { flag: "wx" });
  const report = { schemaVersion: 1, mode: "formation-side-business-scope-and-reporting-review",
    inputReceiptSha256: sha256(inputBytes), statementReceiptSha256: sha256(statementBytes), runtime: process.version,
    code: Object.fromEntries(["valuation-research-scope-events.ts", "valuation-research-time.ts", "../src/lib/market-price.ts"].map((file) =>
      [file, sha256(readFileSync(new URL(file, import.meta.url)))])),
    policy: {
      population: "Coherent three-annual histories of established FCF cases. Scan the lookback from the first fiscal start to the formation close. Recover pre-cutoff filing metadata and check the recorded event date separately from publication.",
      filingSignals: "Form 8-K item 2.01 is a completion review flag. An associated 9.01 label identifies possible supporting exhibits. Item 4.02 and periodic amendments identify separate reporting reviews. Each underlying filing still needs interpretation.",
      statementSignals: "Flag case-level cash acquisitions and separately tagged business disposal proceeds or identified noncash consideration when an individual amount reaches 5% of that annual revenue. Keep disclosed amounts separate to avoid adding overlapping components. Statements and 8-K disclosures can cover different transactions.",
      missingness: "Filing metadata is a scope-review queue. Verify access to the listed catalog segments and their advertised record counts. Retain calendar-boundary differences separately because a catalog boundary need not be the date of an actual filing. Catalog gaps and silence leave scope unresolved. An item 9.01 label establishes a filing to review for a pro forma bridge.",
    }, detail: { sha256: digest, bytes: detail.length }, formations: summaries,
    missingCatalogs: [...new Set(cohorts.flatMap(({ cases }) => cases.flatMap(({ missing }) => missing)))].sort(),
    countMismatchedCatalogs: [...new Set(cohorts.flatMap(({ cases }) => cases.flatMap(({ countMismatches }) => countMismatches)))].sort(),
    catalogSha256: Object.fromEntries(Object.entries(sourceHashes).sort(([a], [b]) => a.localeCompare(b))) };
  return report;
}

const [inputPath, statementPath, output, ...directories] = process.argv.slice(2);
if (!inputPath || !statementPath || !output || !directories.length) {
  throw new Error("Use valuation-research-scope-events.ts INPUT_RECEIPT CASH_STATEMENT_RECEIPT NEW_RECEIPT CATALOG_DIRECTORIES...");
}
const result = audit(inputPath, statementPath, directories);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
