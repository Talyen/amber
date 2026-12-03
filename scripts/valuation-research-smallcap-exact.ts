import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { evaluateValuationSnapshot, scenarioPresetAssumptions } from "../src/lib/finance.ts";
import { captureEngine, sha256 } from "./valuation-research-engine-archive.ts";
import { normalizeCashYield } from "./valuation-research-pilot.ts";
import { companyFactsAtDecision, datedResearchBusinessFacts, readSecSubmissions, reconstructSecFinancials } from "./valuation-research-sec.ts";

type Holding = {
  securityId: string; ticker: string | null; disposition: string;
  filing: { issuerId: string; accession: string } | null;
  evidence: { price: { status: string; close?: number; venue?: string | null } } | null;
};
type Cover = { accession: string; ticker: string; status: string; sha256?: string; exactPeriodEnd?: string;
  shareRecords?: [string, number][] };
const [inputs, output] = process.argv.slice(2);
assert.ok(inputs && output, "Supply the private small-cap evidence directory and a new preview path.");
function read<T>(file: string) {
  const bytes = readFileSync(join(inputs, file));
  return { data: JSON.parse(bytes.toString("utf8")) as T, sha256: sha256(bytes) };
}
const roster = read<Holding[]>("formation-ledger.json");
const intake = read<{ decision: { date: string; closeAt: string }; market: { revision: string };
  sourceHashes: { ledger: string } }>("formation-feasibility.json");
const compact = read<{ archives: { quarter: string; subsetSha256: string }[] }>("compact-sources.json");
const plan = read<{ decision: { date: string; closeAt: string }; sourcesSha256: string; issuers: string[];
  priceBridgeSha256: string }>("original-filing-plan.json");
const delivery = read<{ planSha256: string }>("original-statements.json");
const exact = read<{ planSha256: string; originalSourcesSha256: string; exactPeriods: Record<string, string>;
  issuerFactsSha256: Record<string, string>; acceptedInstances: Record<string, string>;
  unresolvedInstances: Record<string, string> }>("exact-periods.json");
const covers = read<{ filingCovers: Cover[] }>("filing-covers.json");
assert.equal(roster.sha256, intake.data.sourceHashes.ledger);
assert.equal(plan.data.priceBridgeSha256, intake.sha256);
assert.equal(plan.data.sourcesSha256, compact.sha256);
assert.equal(plan.sha256, delivery.data.planSha256);
assert.equal(plan.sha256, exact.data.planSha256);
assert.equal(delivery.sha256, exact.data.originalSourcesSha256);
assert.deepEqual(plan.data.decision, intake.data.decision);
const { decision } = intake.data;

const archives = compact.data.archives.map(({ quarter, subsetSha256 }) => {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const file = join(inputs, "compact", quarter + ".zip");
  assert.equal(sha256(readFileSync(file)), subsetSha256);
  return file;
});
const headers = await readSecSubmissions(archives, decision, true);
const byIssuer = Map.groupBy(headers.values(), ({ cik }) => cik);
const coverByAccession = new Map(covers.data.filingCovers.map((cover) => [cover.accession, cover]));
assert.equal(coverByAccession.size, covers.data.filingCovers.length);

const symbols = roster.data.filter(({ disposition }) => disposition === "candidate").map(({ ticker }) => ticker!).sort();
const hasFormationSplit = new Set<string>();
const splitHashes: string[] = [];
for (let start = 0; start < symbols.length; start += 20) {
  const group = symbols.slice(start, start + 20);
  assert.ok(group.every((symbol) => /^[A-Z0-9.-]+$/.test(symbol)));
  const batch = read<{ query_execution_status: string; repository_owner: string; repository_name: string;
    sql_query: string; rows: { act_symbol: string; ex_date: string; to_factor: string; for_factor: string }[] }>(
    `all-candidate-market/splits-${start / 20 + 1}.json`);
  const keys = group.map((symbol) => "'" + symbol + "'").join(",");
  const query = `SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '${intake.data.market.revision}' ` +
    `WHERE act_symbol IN (${keys}) AND ex_date>'2019-12-31' AND ex_date<='${decision.date}' ORDER BY act_symbol,ex_date LIMIT 500`;
  assert.equal(batch.data.query_execution_status, "Success");
  assert.equal(batch.data.repository_owner, "post-no-preference");
  assert.equal(batch.data.repository_name, "stocks");
  assert.equal(batch.data.sql_query, query);
  assert.ok(batch.data.rows.length < 500);
  for (const row of batch.data.rows) {
    assert.ok(group.includes(row.act_symbol) && row.ex_date > "2019-12-31" && row.ex_date <= decision.date &&
      Number(row.to_factor) > 0 && Number(row.for_factor) > 0);
    hasFormationSplit.add(row.act_symbol);
  }
  splitHashes.push(batch.sha256);
}

const planned = new Set(plan.data.issuers);
const eligible = roster.data.filter(({ disposition, filing, evidence }) =>
  disposition === "candidate" && evidence?.price.status === "verified" && filing && planned.has(filing.issuerId));
assert.equal(new Set(eligible.map(({ filing }) => filing!.issuerId)).size, planned.size);
assert.equal(eligible.length, planned.size);
const dispositions: { securityId: string; issuerId: string; ticker: string; reason: string; lens?: string | null }[] = [];
const candidates = [];
for (const holding of eligible) {
  const { ticker, filing, securityId, evidence } = holding;
  assert.ok(ticker && filing && evidence?.price.close && evidence.price.close > 0);
  const { issuerId, accession } = filing;
  const key = { securityId, issuerId, ticker };
  const cover = coverByAccession.get(accession);
  if (cover?.status !== "verified-single-class-cover" || cover.ticker !== ticker || cover.shareRecords?.length !== 1 ||
      cover.sha256 !== exact.data.acceptedInstances[accession]) {
    dispositions.push({ ...key, reason: "unreconciled-listed-share-class" });
    continue;
  }
  if (hasFormationSplit.has(ticker)) {
    dispositions.push({ ...key, reason: "unreconciled-formation-split" });
    continue;
  }
  const filename = `CIK${issuerId}.json.gz`;
  const factPath = join(inputs, "original-facts", filename);
  if (!exact.data.issuerFactsSha256[filename]) {
    dispositions.push({ ...key, reason: "no-original-financial-facts" });
    continue;
  }
  assert.equal(sha256(readFileSync(factPath)), exact.data.issuerFactsSha256[filename]);
  const asFiled = companyFactsAtDecision(factPath, issuerId, byIssuer.get(issuerId) ?? [], decision);
  const exactHeaders = asFiled.filings.filter((header) => header.periodEnd === exact.data.exactPeriods[header.accession]);
  const financials = reconstructSecFinancials(asFiled.facts, exactHeaders);
  const annuals = financials?.annuals ?? [];
  const latest = annuals.at(-1);
  if (!financials || !latest || financials.latest.accession !== accession || latest.periodEndDate !== cover.exactPeriodEnd ||
      annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3) {
    dispositions.push({ ...key, reason: "incomplete-exact-annuals-or-latest-period" });
    continue;
  }
  const businessFacts = datedResearchBusinessFacts(financials);
  const sic = financials.latest.sic;
  if (classifyDatedValuationBusiness({ sector: "", sic, businessFacts }).route !== "operating") {
    dispositions.push({ ...key, reason: "non-operating-on-original-basis" });
    continue;
  }
  const price = evidence.price.close;
  const listedShares = cover.shareRecords[0][1] / 1e6;
  const snapshot = { ticker, cik: issuerId, sector: "", sic, businessFacts, price, priceAsOf: decision.date,
    marketCap: listedShares * price, cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals,
    lastFiling: { date: financials.latest.filed, periodEnd: financials.latest.periodEnd } };
  const evaluation = evaluateValuationSnapshot(snapshot, Date.parse(decision.closeAt), "dated");
  const lens = evaluation.defaults.defaultLens;
  const projection = evaluation.base.projection;
  if (evaluation.base.issue === "The valuation share count does not reconcile to the listed security.") {
    dispositions.push({ ...key, reason: "unreconciled-model-share-basis", lens });
    continue;
  }
  if (lens !== "fcf" || !projection || !evaluation.base.valuation ||
      ![1, 3, 5].every((years) => projection.annualForecasts?.some(({ year, afterTaxInterest, dilutedShares }) =>
        year === years && afterTaxInterest !== null && dilutedShares > 0))) {
    dispositions.push({ ...key, reason: "missing-comparable-operating-forecast", lens });
    continue;
  }
  const normalized = normalizeCashYield(annuals, price, latest.dilutedShares, 3);
  if (!normalized) {
    dispositions.push({ ...key, reason: "missing-normalized-cash-control", lens });
    continue;
  }
  candidates.push({
    ...key, snapshot, exactPeriodEnd: financials.latest.periodEnd, filing: accession, lens, normalized,
    assumptions: scenarioPresetAssumptions(lens, evaluation.defaults, "base"), projection: {
      annualForecasts: projection.annualForecasts,
    },
  });
  dispositions.push({ ...key, reason: "paired-formation-forecast", lens });
}
const engine = captureEngine("src", ["lib/finance.ts"]);
const coverage = Object.fromEntries([...Map.groupBy(dispositions, ({ reason }) => reason)].sort(([left], [right]) =>
  left.localeCompare(right)).map(([reason, rows]) => [reason, rows.length]));
const summary = {
  schemaVersion: 1,
  mode: "Retrospective small-cap operating-company formation forecasts from original pre-cutoff filings",
  decision, sourceSha256: { roster: roster.sha256, compact: compact.sha256, plan: plan.sha256,
    intake: intake.sha256, exact: exact.sha256, covers: covers.sha256, formationSplits: splitHashes },
  engine: { sha256: sha256(engine.bytes), files: engine.files },
  cohortDisposition: candidates.length >= 30 ? "formation-inputs-available" : "below-coverage-floor",
  eligibleHoldings: eligible.length, coverage, originalFilingCounts: {
    verified: Object.keys(exact.data.acceptedInstances).length, unresolved: Object.keys(exact.data.unresolvedInstances).length,
  },
};
const preview = Buffer.from(JSON.stringify({ ...summary, dispositions, candidates }, null, 2) + "\n");
writeFileSync(output, preview, { flag: "wx" });
writeFileSync(output + ".engine.json.gz", engine.bytes, { flag: "wx" });
console.log(JSON.stringify({ ...summary, completeFormationRows: candidates.length, previewSha256: sha256(preview) }, null, 2));
