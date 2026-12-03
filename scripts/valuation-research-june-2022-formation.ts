import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { companyFactsAtDecision, datedResearchBusinessFacts, isSecValuationTag, reconstructSecFinancials,
  scopeCompanyFactsToFormation, type SecSubmission } from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

const [candidatePath, leadsPath, catalogsPath, priorDecisionsPath, factsDirectory, output, limitString = "100", ...extra] = process.argv.slice(2);
assert.ok(candidatePath && leadsPath && catalogsPath && priorDecisionsPath && factsDirectory && output && !extra.length,
  "Supply candidates, issuer leads, catalog folder, 2020 decision ledger, archived 2023 facts folder, fresh output directory, optional top-N limit.");
const limit = Number(limitString);
assert.ok(Number.isInteger(limit) && limit > 0 && limit <= 480);
const decision = { date: "2022-06-30", closeAt: "2022-06-30T20:00:00.000Z" };
const rawCandidates = readFileSync(candidatePath);
const candidates = JSON.parse(rawCandidates.toString("utf8")) as { formation: string; priorFormation: { decisionsSha256: string };
  rows: { securityId: string; title: string; marchFundWeightPct: string; juneMarksAgree: boolean; juneSpyMark: string | null; juneIvvMark: string | null }[] };
assert.equal(candidates.formation, decision.date);
const leadsBytes = readFileSync(leadsPath);
const leads = JSON.parse(leadsBytes.toString("utf8")) as { formationAt: string; rows: { securityId: string; issuerId: string | null;
  selectedFiling: { accession: string; catalogFilename: string; catalogSha256: string } | null }[] };
assert.equal(Date.parse(leads.formationAt), Date.parse(decision.closeAt));
const priorBytes = readFileSync(priorDecisionsPath);
assert.equal(sha256(priorBytes), candidates.priorFormation.decisionsSha256);
const priorRows = priorBytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as {
  securityId: string; issuerId: string | null; ticker: string | null; datedSic: number | null });
const prior = new Map(priorRows.map((row) => [row.securityId, row]));
const bySecurity = new Map(leads.rows.map((row) => [row.securityId, row]));
assert.equal(bySecurity.size, leads.rows.length);
mkdirSync(output, { mode: 0o700 });
mkdirSync(join(output, "facts"), { mode: 0o700 });
type Focus = { end: string; accn: string; fy?: number; fp?: string };
type Scoped = { facts: Record<string, Record<string, { units: Record<string, Focus[]> }>> };
const rows = candidates.rows.slice(0, limit).map((candidate) => {
  const lead = bySecurity.get(candidate.securityId);
  const old = prior.get(candidate.securityId);
  const base = { securityId: candidate.securityId, title: candidate.title, marchFundWeightPct: candidate.marchFundWeightPct,
    issuerId: lead?.issuerId ?? null, ticker: old?.ticker ?? null, datedSic: old?.datedSic ?? null,
    formationClose: candidate.juneMarksAgree && candidate.juneSpyMark === candidate.juneIvvMark ? Number(candidate.juneSpyMark) : null };
  const reject = (status: string) => ({ ...base, status });
  if (!lead?.issuerId || !lead.selectedFiling || !old?.ticker || old.issuerId !== lead.issuerId) return reject("missing-dated-issuer-or-filing-lead");
  if (!base.formationClose || !Number.isFinite(base.formationClose) || base.formationClose <= 0) return reject("missing-matched-fund-mark");
  const cik = lead.issuerId;
  assert.match(cik, /^\d{10}$/);
  const names = readdirSync(catalogsPath).filter((name) => new RegExp(`^CIK${cik}(?:-submissions-\\d+)?\\.json$`).test(name));
  const catalogs = names.sort().map((name) => ({ name, bytes: readFileSync(join(catalogsPath, name)) }));
  const selected = catalogs.find(({ name }) => name === lead.selectedFiling!.catalogFilename);
  assert.ok(selected && sha256(selected.bytes) === lead.selectedFiling.catalogSha256, `Missing or changed selected catalog for ${cik}`);
  const filings = parseOriginalFilings(cik, catalogs).filter((filing) => filing.periodEnd >= "2017-09-01" &&
    filing.periodEnd <= decision.date && filingAvailableAt({ acceptedAt: filing.acceptedAt,
      publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined, accession: filing.accession }, decision))
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || b.acceptedAt.localeCompare(a.acceptedAt));
  if (!filings.length || filings[0].accession !== lead.selectedFiling.accession) return reject("catalog-latest-does-not-match-lead");
  const factPath = join(factsDirectory, `CIK${cik}.json.facts.gz`);
  const pinPath = join(factsDirectory, `CIK${cik}.json.pin`);
  if (!existsSync(factPath) || !existsSync(pinPath)) return reject("2023-scoped-facts-unavailable");
  const pin = JSON.parse(readFileSync(pinPath, "utf8")) as { scopedFactsSha256: string; originalFactsSha256: string };
  const source = readFileSync(factPath);
  assert.equal(sha256(source), pin.scopedFactsSha256, cik);
  const scoped = scopeCompanyFactsToFormation(source, cik, new Set(filings.map(({ accession }) => accession)), decision.date);
  const path = join(output, "facts", `CIK${cik}.json.gz`);
  if (existsSync(path)) assert.equal(sha256(readFileSync(path)), sha256(scoped), `Conflicting same-issuer facts: ${cik}`);
  else writeFileSync(path, scoped, { flag: "wx", mode: 0o600 });
  const sourceFacts = JSON.parse(gunzipSync(scoped).toString("utf8")) as Scoped;
  const byAccession = new Map(filings.map((filing) => [filing.accession, filing]));
  const focuses = new Map<string, Set<string>>();
  for (const taxonomy of Object.values(sourceFacts.facts)) for (const [name, tag] of Object.entries(taxonomy)) {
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
    return [{ ...filing, archive: filing.source, cik, name: base.title, fiscalPeriod, fiscalYear: Number(year),
      sic: old.datedSic ?? 0, publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined }];
  });
  const facts = companyFactsAtDecision(path, cik, headers, decision).facts;
  const financials = reconstructSecFinancials(facts, headers);
  const complete = financials?.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length ?? 0;
  const latest = financials?.annuals.at(-1);
  let status = "operating-inputs-require-original-cover";
  if (!financials || financials.latest.accession !== filings[0].accession) status = "latest-period-focus-unverified";
  else if (complete < 3) status = "fewer-than-three-reconciled-annuals";
  else if (latest?.periodEndDate !== financials.latest.periodEnd) status = "latest-filing-cash-inputs-incomplete";
  else if (!(Number(latest?.operatingIncome) > 0 && Number(latest?.netIncome) > 0)) status = "profitability-not-established";
  const businessFacts = financials ? datedResearchBusinessFacts(financials) : null;
  return { ...base, status, sources: { catalogSha256: lead.selectedFiling.catalogSha256, selectedCatalog: selected.name,
    inputFactsSha256: sha256(source), originalFactsSha256: pin.originalFactsSha256, scoped2022FactsSha256: sha256(scoped) },
    selectedFiling: filings[0], ...(financials && businessFacts ? { annuals: financials.annuals, businessFacts } : {}) };
});
const ledger = Buffer.from(encode(rows));
writeFileSync(join(output, "financial-ledger.json"), ledger, { flag: "wx", mode: 0o600 });
const receipt = { schemaVersion: 1, scope: "2022 formation inputs, provisional until original share cover is verified",
  decision, candidatesSha256: sha256(rawCandidates), leadsSha256: sha256(leadsBytes), priorDecisionsSha256: sha256(priorBytes),
  predictorSha256: sha256(readFileSync(new URL("./valuation-research-june-2022-formation.ts", import.meta.url))),
  attempted: rows.length, marchWeightPct: rows.reduce((sum, row) => sum + Number(row.marchFundWeightPct), 0),
  status: Object.fromEntries([...Map.groupBy(rows, (row) => row.status)].map(([key, values]) => [key, values.length])),
  ledgerSha256: sha256(ledger) };
writeFileSync(join(output, "financial-receipt.json"), encode(receipt), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(receipt));
