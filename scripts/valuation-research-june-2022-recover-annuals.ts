import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { companyFactsAtDecision, datedResearchBusinessFacts, isSecValuationTag, reconstructSecFinancials,
  scopeCompanyFactsToFormation, type SecSubmission } from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

type Fact = { accn: string; start?: string; end: string; val: number; fy?: number; fp?: string };
type Scoped = { cik: number; facts: Record<string, Record<string, { units: Record<string, Fact[]> }>> };
type Row = { securityId: string; issuerId: string | null; ticker: string | null; title: string; datedSic: number | null;
  status: string; selectedFiling?: { accession: string }; sources?: Record<string, unknown>; [key: string]: unknown };
const [original, catalogs, archivalRoot, output, ...extra] = process.argv.slice(2);
assert.ok(original && catalogs && archivalRoot && output && !extra.length,
  "Supply original 2022 formation directory, SEC catalogs, .valuation-backtest root and new output directory.");
const decision = { date: "2022-06-30", closeAt: "2022-06-30T20:00:00.000Z" };
const receiptBytes = readFileSync(join(original, "financial-receipt.json"));
const receipt = JSON.parse(receiptBytes.toString("utf8")) as { decision: typeof decision; ledgerSha256: string };
assert.deepEqual(receipt.decision, decision);
const ledger = readFileSync(join(original, "financial-ledger.json"));
assert.equal(sha256(ledger), receipt.ledgerSha256);
const inputs = JSON.parse(ledger.toString("utf8")) as Row[];
const vintageRoots = ["2020q2", "2020q3", "2021q1"].map((quarter) => {
  const registryBytes = readFileSync(new URL(`../research/valuation/operating-size-horizons-${quarter}-freeze.json`, import.meta.url));
  const registry = JSON.parse(registryBytes.toString("utf8")) as { formationFinancials: { receiptSha256: string } };
  const directory = join(archivalRoot, `operating-size-horizons-${quarter}`, "scoped-facts");
  const bytes = readFileSync(join(directory, "formation-facts-receipt.json"));
  assert.equal(sha256(bytes), registry.formationFinancials.receiptSha256);
  const archiveReceipt = JSON.parse(bytes.toString("utf8")) as { sources: Record<string, { filteredSha256: string }> };
  return { quarter, directory, registrySha256: sha256(registryBytes), receiptSha256: sha256(bytes), receipt: archiveReceipt };
});
mkdirSync(output, { mode: 0o700 });
mkdirSync(join(output, "facts"), { mode: 0o700 });
const report: { securityId: string; status: string; sourcePins: unknown[] }[] = [];
const rows = inputs.map((row) => {
  if (row.status !== "fewer-than-three-reconciled-annuals" || !row.issuerId || !row.ticker || !row.selectedFiling) return row;
  const cik = row.issuerId;
  const names = readdirSync(catalogs).filter((name) => new RegExp(`^CIK${cik}(?:-submissions-\\d+)?\\.json$`).test(name));
  const filings = parseOriginalFilings(cik, names.sort().map((name) => ({ name, bytes: readFileSync(join(catalogs, name)) })))
    .filter((filing) => filing.periodEnd >= "2017-09-01" && filing.periodEnd <= decision.date &&
      filingAvailableAt({ acceptedAt: filing.acceptedAt,
        publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined, accession: filing.accession }, decision))
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || b.acceptedAt.localeCompare(a.acceptedAt));
  assert.equal(filings[0]?.accession, row.selectedFiling.accession);
  const priorPath = join(original, "facts", `CIK${cik}.json.gz`);
  const prior = readFileSync(priorPath);
  assert.equal(sha256(prior), row.sources?.scoped2022FactsSha256);
  const sourcePins: unknown[] = [{ quarter: "2022-reconstruction", sha256: sha256(prior) }];
  const combined = JSON.parse(gunzipSync(prior).toString("utf8")) as Scoped;
  assert.equal(String(combined.cik).padStart(10, "0"), cik);
  const keys = new Map<string, number>();
  for (const [taxonomy, tags] of Object.entries(combined.facts)) for (const [tag, data] of Object.entries(tags))
    for (const [unit, values] of Object.entries(data.units)) for (const fact of values) {
      const key = JSON.stringify([taxonomy, tag, unit, fact.accn, fact.start ?? null, fact.end]);
      if (keys.has(key)) assert.equal(keys.get(key), fact.val, `Conflicting original fact ${key}`);
      keys.set(key, fact.val);
    }
  for (const archive of vintageRoots) {
    const name = `CIK${cik}.json.gz`;
    const sourcePath = join(archive.directory, name);
    const pin = archive.receipt.sources[name];
    if (!pin || !existsSync(sourcePath)) continue;
    const source = readFileSync(sourcePath);
    assert.equal(sha256(source), pin.filteredSha256, sourcePath);
    const scoped = scopeCompanyFactsToFormation(source, cik, new Set(filings.map(({ accession }) => accession)), decision.date);
    const older = JSON.parse(gunzipSync(scoped).toString("utf8")) as Scoped;
    assert.equal(String(older.cik).padStart(10, "0"), cik);
    let additions = 0;
    for (const [taxonomy, tags] of Object.entries(older.facts)) for (const [tag, data] of Object.entries(tags))
      for (const [unit, values] of Object.entries(data.units)) for (const fact of values) {
        const key = JSON.stringify([taxonomy, tag, unit, fact.accn, fact.start ?? null, fact.end]);
        if (keys.has(key)) { assert.equal(keys.get(key), fact.val, `Conflicting original fact ${key}`); continue; }
        keys.set(key, fact.val);
        const target = (((combined.facts[taxonomy] ??= {})[tag] ??= { units: {} }).units[unit] ??= []);
        target.push(fact); additions++;
      }
    sourcePins.push({ quarter: archive.quarter, sha256: sha256(source), receiptSha256: archive.receiptSha256,
      registrySha256: archive.registrySha256, additions });
  }
  const merged = gzipSync(JSON.stringify(combined));
  const path = join(output, "facts", `CIK${cik}.json.gz`);
  writeFileSync(path, merged, { flag: "wx", mode: 0o600 });
  const byAccession = new Map(filings.map((filing) => [filing.accession, filing]));
  const focuses = new Map<string, Set<string>>();
  for (const taxonomy of Object.values(combined.facts)) for (const [name, tag] of Object.entries(taxonomy)) {
    if (!isSecValuationTag(name)) continue;
    for (const series of Object.values(tag.units)) for (const fact of series) {
      if (!fact.fp || !Number.isInteger(fact.fy) || !/^(FY|Q[123])$/.test(fact.fp) || fact.end !== byAccession.get(fact.accn)?.periodEnd) continue;
      const values = focuses.get(fact.accn) ?? new Set<string>(); values.add(`${fact.fy}/${fact.fp}`); focuses.set(fact.accn, values);
    }
  }
  const headers = filings.flatMap((filing): SecSubmission[] => {
    const focus = focuses.get(filing.accession);
    if (focus?.size !== 1) return [];
    const [year, fiscalPeriod] = [...focus][0].split("/") as [string, SecSubmission["fiscalPeriod"]];
    if ((fiscalPeriod === "FY") !== (filing.form === "10-K")) return [];
    return [{ ...filing, archive: filing.source, cik, name: row.title, fiscalPeriod, fiscalYear: Number(year),
      sic: row.datedSic ?? 0, publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined }];
  });
  const facts = companyFactsAtDecision(path, cik, headers, decision).facts;
  const financials = reconstructSecFinancials(facts, headers);
  const annualCount = financials?.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length ?? 0;
  const latest = financials?.annuals.at(-1);
  let status = "operating-inputs-require-original-cover";
  if (!financials || financials.latest.accession !== filings[0].accession) status = "latest-period-focus-unverified";
  else if (annualCount < 3) status = "fewer-than-three-reconciled-annuals";
  else if (latest?.periodEndDate !== financials.latest.periodEnd) status = "latest-filing-cash-inputs-incomplete";
  else if (!(Number(latest?.operatingIncome) > 0 && Number(latest?.netIncome) > 0)) status = "profitability-not-established";
  report.push({ securityId: row.securityId, status, sourcePins });
  if (status !== "operating-inputs-require-original-cover" || !financials) return row;
  return { ...row, status, annuals: financials.annuals, businessFacts: datedResearchBusinessFacts(financials),
    recoveredSources: { originalFactsSha256: sha256(prior), mergedFactsSha256: sha256(merged), sourcePins } };
});
const bytes = Buffer.from(encode(rows));
writeFileSync(join(output, "financial-ledger.json"), bytes, { flag: "wx", mode: 0o600 });
const reportBytes = Buffer.from(encode(report));
writeFileSync(join(output, "recovery-report.json"), reportBytes, { flag: "wx", mode: 0o600 });
const recovered = rows.filter((row, i) => row.status !== inputs[i].status);
const nextReceipt = { ...receipt, originalReceiptSha256: sha256(receiptBytes), recoverySha256: sha256(reportBytes),
  recoveryCodeSha256: sha256(readFileSync(new URL("./valuation-research-june-2022-recover-annuals.ts", import.meta.url))),
  ledgerSha256: sha256(bytes), recovered: recovered.length };
writeFileSync(join(output, "financial-receipt.json"), encode(nextReceipt), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ recovered: recovered.length, failed: report.length - recovered.length,
  recoveredTickers: recovered.map(({ ticker }) => ticker), ledgerSha256: sha256(bytes), reportSha256: sha256(reportBytes) }));
