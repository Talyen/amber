import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { evaluateValuationSnapshot, scenarioIrrLabel, scenarioPresetAssumptions } from "../src/lib/finance.ts";
import { captureEngine } from "./valuation-research-engine-archive.ts";
import { normalizeCashYield } from "./valuation-research-pilot.ts";
import { companyFactsAtDecision, datedResearchBusinessFacts, readSecSubmissions, reconstructSecFinancials } from "./valuation-research-sec.ts";

const [inputs, output] = process.argv.slice(2);
if (!inputs || !output) throw new Error("Supply the private mid-cap evidence directory and a new output file.");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const read = <T>(path: string) => {
  const bytes = readFileSync(join(inputs, path));
  return { data: JSON.parse(bytes.toString("utf8")) as T, sha256: hash(bytes) };
};

type Holding = {
  securityId: string; ticker: string | null; disposition: string;
  filing: { issuerId: string; accession: string } | null;
  priceLead: { close: string; venue: string } | null;
};
type Cover = { accession: string; ticker: string; status: string; exactPeriodEnd?: string; shareRecords?: [string, number][] };
type Disposition = { securityId: string; issuerId?: string; ticker: string | null; reason: string; details: Record<string, unknown> };
type Split = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };
type Close = { act_symbol: string; date: string; close: string; volume: string };
type ExchangeArchive<T> = {
  query_execution_status: string; repository_owner: string; repository_name: string; sql_query: string; rows: T[];
};

const plan = read<{ issuers: string[]; decision: { date: string; closeAt: string }; sourcesSha256: string }>("original-filing-plan.json");
const sourceManifest = read<{ planSha256: string }>("original-statements.json");
const exact = read<{
  acceptedInstances: Record<string, string>; exactPeriods: Record<string, string>; issuerFactsSha256: Record<string, string>;
  planSha256: string; originalSourcesSha256: string; unresolvedInstances: Record<string, string>;
}>("exact-periods.json");
const compact = read<{ archives: { quarter: string; subsetSha256: string }[] }>("compact-sources.json");
const roster = read<Holding[]>("roster.json");
const covers = read<{ filingCovers: Cover[] }>("filing-covers.json");
assert.equal(plan.sha256, sourceManifest.data.planSha256);
assert.equal(plan.sha256, exact.data.planSha256);
assert.equal(sourceManifest.sha256, exact.data.originalSourcesSha256);
assert.equal(compact.sha256, plan.data.sourcesSha256);
const { decision } = plan.data;
assert.equal(decision.date, "2023-09-29");

const archiveInputs = compact.data.archives.map(({ quarter, subsetSha256 }) => {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const file = join(inputs, "compact", quarter + ".zip");
  assert.equal(hash(readFileSync(file)), subsetSha256);
  return file;
});
const headers = await readSecSubmissions(archiveInputs, decision, true);
const filings = Map.groupBy(headers.values(), ({ cik }) => cik);
const originalCovers = new Map(covers.data.filingCovers.map((cover) => [cover.accession, cover]));

const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const liquidityFloorUsd = 1_000_000;
const marketSymbols = roster.data.filter(({ disposition, ticker, priceLead }) =>
  disposition === "candidate" && ticker && priceLead).map(({ ticker }) => ticker!).sort();
const prices = new Map<string, Close>();
const splits = new Map<string, Split[]>();
const marketSha256: Record<string, string> = {};
for (let index = 0; index < marketSymbols.length; index += 20) {
  const count = index / 20 + 1;
  const group = marketSymbols.slice(index, index + 20);
  assert.ok(group.every((symbol) => /^[A-Z0-9.-]+$/.test(symbol)));
  const keys = group.map((symbol) => "'" + symbol + "'").join(",");
  const clause = `WHERE act_symbol IN (${keys})`;
  const daily = read<ExchangeArchive<Close>>(`formation-market/decisions-${count}.json`);
  const actions = read<ExchangeArchive<Split>>(`formation-market/splits-${count}.json`);
  const dailyQuery: string = `SELECT act_symbol,date,close,volume FROM ohlcv AS OF '${revision}' ${clause} ` +
    `AND date='${decision.date}' AND volume>0 ORDER BY act_symbol,date LIMIT 500`;
  const actionQuery: string = `SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '${revision}' ${clause} ` +
    "AND ex_date>'2019-12-31' AND ex_date<='2023-09-29' ORDER BY act_symbol,ex_date LIMIT 500";
  for (const [label, batch, expected] of [["decisions", daily, dailyQuery], ["splits", actions, actionQuery]] as const) {
    assert.equal(batch.data.query_execution_status, "Success");
    assert.equal(batch.data.repository_owner, "post-no-preference");
    assert.equal(batch.data.repository_name, "stocks");
    assert.equal(batch.data.sql_query, expected);
    assert.ok(batch.data.rows.length < 500 && batch.data.rows.every(({ act_symbol }) => group.includes(act_symbol)));
    marketSha256[`${label}-${count}`] = batch.sha256;
  }
  for (const row of daily.data.rows) {
    assert.ok(row.date === decision.date && Number(row.close) > 0 && Number(row.volume) > 0);
    assert.ok(!prices.has(row.act_symbol));
    prices.set(row.act_symbol, row);
  }
  for (const row of actions.data.rows) {
    assert.ok(row.ex_date <= decision.date && row.ex_date > "2019-12-31" && Number(row.to_factor) > 0 && Number(row.for_factor) > 0);
    const previous = splits.get(row.act_symbol) ?? [];
    assert.ok(previous.every(({ ex_date }) => ex_date !== row.ex_date));
    splits.set(row.act_symbol, [...previous, row]);
  }
}
const tpx = readFileSync(join(inputs, "formation-market", "tpx-20201231.htm"));
assert.match(tpx.toString("utf8"), /All share and per share information.{0,500}has been retroactively adjusted to reflect the stock split/i);
marketSha256["tpx-20201231.htm"] = hash(tpx);

const planned = new Set(plan.data.issuers);
const eligibleHoldings = roster.data.filter(({ disposition, filing }) =>
  disposition === "candidate" && filing && planned.has(filing.issuerId));
assert.equal(eligibleHoldings.length, planned.size);
const coverage: Record<string, number> = {};
const dispositions: Disposition[] = [];
const count = (holding: Holding, reason: string, details: Record<string, unknown> = {}) => {
  coverage[reason] = (coverage[reason] ?? 0) + 1;
  dispositions.push({ securityId: holding.securityId, issuerId: holding.filing?.issuerId, ticker: holding.ticker, reason, details });
};
const candidates = [];
for (const holding of eligibleHoldings) {
  const { filing, securityId, ticker, priceLead } = holding;
  assert.ok(filing && ticker && priceLead);
  const issuerId = filing.issuerId;
  const quote = prices.get(ticker);
  if (!quote || Number(quote.close) !== Number(priceLead.close)) {
    count(holding, "unmatched-decision-close");
    continue;
  }
  if (Number(quote.close) * Number(quote.volume) < liquidityFloorUsd) {
    count(holding, "below-registered-pilot-liquidity-floor");
    continue;
  }
  const coversheet = originalCovers.get(filing.accession);
  if (coversheet?.status !== "verified-single-class-cover" || coversheet.ticker !== ticker || coversheet.shareRecords?.length !== 1) {
    count(holding, "unreconciled-listed-share-class", { coverStatus: coversheet?.status, filedShareRecords: coversheet?.shareRecords });
    continue;
  }
  const file = `CIK${issuerId}.json.gz`;
  const factFile = join(inputs, "original-facts", file);
  assert.equal(hash(readFileSync(factFile)), exact.data.issuerFactsSha256[file]);
  const asFiled = companyFactsAtDecision(factFile, issuerId, filings.get(issuerId) ?? [], decision);
  const exactHeaders = asFiled.filings.filter((header) => header.periodEnd === exact.data.exactPeriods[header.accession]);
  const financials = reconstructSecFinancials(asFiled.facts, exactHeaders);
  const annuals = financials?.annuals ?? [];
  const latest = annuals.at(-1);
  if (!financials || !latest || financials.latest.accession !== filing.accession || latest.periodEndDate !== coversheet.exactPeriodEnd ||
      annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3) {
    count(holding, "incomplete-exact-annuals-or-latest-period", {
      completeFiscalYears: annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length,
      expectedPeriodEnd: coversheet.exactPeriodEnd, reconstructedPeriodEnd: latest?.periodEndDate,
      activeFiling: financials?.latest.accession, expectedFiling: filing.accession,
    });
    continue;
  }
  const businessFacts = datedResearchBusinessFacts(financials);
  if (classifyDatedValuationBusiness({ sector: "", sic: financials.latest.sic, businessFacts }).route !== "operating") {
    count(holding, "non-operating-on-original-basis");
    continue;
  }
  const events = splits.get(ticker) ?? [];
  // TPX's FY2020 Form 10-K states the share counts are presented on the
  // post-split basis. The exact annual periods must all end after the split.
  const first = annuals[0].periodEndDate!;
  if (events.length && !(ticker === "TPX" && issuerId === "0001206264" && events.length === 1 &&
      events[0].ex_date === "2020-11-24" && Number(events[0].to_factor) / Number(events[0].for_factor) === 4 &&
      first >= events[0].ex_date && annuals[0].evidence.dilutedShares?.every(({ acceptedAt }) =>
        Date.parse(acceptedAt) >= Date.parse("2021-02-19T21:30:00Z")))) {
    count(holding, "unreconciled-formation-split");
    continue;
  }

  const shares = coversheet.shareRecords[0][1] / 1e6;
  const price = Number(quote.close);
  const snapshot = {
    ticker, cik: issuerId, sector: "", sic: financials.latest.sic, businessFacts, price, priceAsOf: decision.date,
    marketCap: shares * price, cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals,
    lastFiling: { date: financials.latest.filed, periodEnd: financials.latest.periodEnd },
  };
  const evaluation = evaluateValuationSnapshot(snapshot, Date.parse(decision.closeAt), "dated");
  const projection = evaluation.base.projection;
  const valuation = evaluation.base.valuation;
  const lens = evaluation.defaults.defaultLens;
  const assumptions = scenarioPresetAssumptions(lens, evaluation.defaults, "base");
  const year5 = projection?.annualForecasts?.find(({ year }) => year === 5);
  const normalized = normalizeCashYield(annuals, price, latest.dilutedShares, 3);
  if (evaluation.base.issue === "The valuation share count does not reconcile to the listed security.") {
    count(holding, "unreconciled-model-share-basis", { listedSharesMillions: shares, reportedDilutedSharesMillions: latest.dilutedShares });
    continue;
  }
  if (lens !== "fcf" || !projection || !valuation || !year5 || year5.afterTaxInterest === null) {
    count(holding, "missing-comparable-operating-forecast", { lens, issue: evaluation.base.issue ?? evaluation.withholding ?? null });
    continue;
  }
  if (!normalized) {
    count(holding, "missing-normalized-cash-control");
    continue;
  }
  candidates.push({
    securityId, issuerId, ticker, snapshot, exactPeriodEnd: financials.latest.periodEnd,
    filing: financials.latest.accession, assumptions, normalized, lens,
    simpleControl: { persistenceRevenue: latest.revenue,
      persistenceCash: (latest.operatingCashFlow - latest.capex - latest.sbc) / latest.dilutedShares },
    projection: { annualForecasts: projection.annualForecasts, fairValue: valuation.fairValue,
      irrPct: projection.irrPct, shareholderIrrPct: projection.shareholderIrrPct ?? null, returnBasis: scenarioIrrLabel(lens) },
  });
  count(holding, "paired-formation-forecast");
}

const numericallyCorroborated = marketSymbols.filter((ticker) => {
  const holding = roster.data.find((row) => row.ticker === ticker && row.disposition === "candidate");
  return prices.has(ticker) && Number(prices.get(ticker)?.close) === Number(holding?.priceLead?.close);
}).length;
const engine = captureEngine("src", ["lib/finance.ts"]);
const preview = {
  schemaVersion: 1, mode: "Retrospective operating-company formation forecasts from original pre-cutoff filings",
  decision, outputScope: "Formation forecasts and controls only. Historical issuer coverage is incomplete.",
  sourceSha256: {
    roster: roster.sha256, plan: plan.sha256, compact: compact.sha256, exact: exact.sha256,
    issuerCovers: covers.sha256, market: marketSha256,
  },
  engine: { sha256: hash(engine.bytes), files: engine.files },
  runnerSources: Object.fromEntries(["valuation-research-midcap-exact.ts", "valuation-research-midcap-formation.ts",
    "valuation-research-midcap-original-facts.py", "valuation-research-sec.ts", "valuation-research-pilot.ts"].map((name) =>
    [name, hash(readFileSync(join("scripts", name)))])),
  eligibleHoldings: eligibleHoldings.length,
  minimumForecastIssuers: 30,
  cohortDisposition: candidates.length < 30 ? "below-coverage-floor" : "formation-inputs-available",
  earningsLensSelections: dispositions.filter(({ details }) => details.lens === "pe").length,
  numericalPriceComparisons: { attempted: marketSymbols.length, exactMatches: numericallyCorroborated },
  originalFilingCounts: {
      verified: Object.keys(exact.data.acceptedInstances).length, unresolved: Object.keys(exact.data.unresolvedInstances).length,
  },
  coverage: Object.fromEntries(Object.entries(coverage).sort(([a], [b]) => a.localeCompare(b))),
  dispositions, candidates,
};
const bytes = Buffer.from(JSON.stringify(preview, null, 2) + "\n");
writeFileSync(output, bytes, { flag: "wx" });
writeFileSync(output + ".engine.json.gz", engine.bytes, { flag: "wx" });
const { candidates: frozen, dispositions: audited, ...summary } = preview;
assert.equal(audited.length, eligibleHoldings.length);
console.log(JSON.stringify({
  ...summary,
  completeFormationRows: frozen.length, previewSha256: hash(bytes),
}, null, 2));
