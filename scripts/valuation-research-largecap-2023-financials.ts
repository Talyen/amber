import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { parseOriginalFilings, type OriginalFiling } from "./valuation-research-actuals.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import {
  companyFactsAtDecision, datedResearchBusinessFacts, reconstructSecFinancials, scopeCompanyFactsToFormation, type SecSubmission,
} from "./valuation-research-sec.ts";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import { filingAvailableAt, type ExchangeSession } from "./valuation-research-time.ts";

type Holding = { size: "large"; securityId: string; ticker: string; exchange: string; disposition: string;
  priceLead: { venue: string; close: string } | null; fundClosingMarks: [number | null, number | null];
  filing: { issuerId: string; name: string; sic: number; accession: string } };
type MarketQuote = { act_symbol: string; date: string; close: string; volume: string };
type Split = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };
type FormFacts = { facts: Record<string, Record<string, { units: Record<string, {
  fp?: string; fy?: number; accn: string; end: string;
}[]> }>> };
type FormationEvidence = { annuals: NonNullable<ReturnType<typeof reconstructSecFinancials>>["annuals"];
  filing: SecSubmission & { source: string }; businessFacts: ReturnType<typeof datedResearchBusinessFacts> };
type Pin = { catalogSha256: string; scopedFactsSha256: string; originalFactsSha256: string; observedAt: string };
type Status = { status: string; source?: Pin; inputs?: FormationEvidence };
const [root, mode, output] = process.argv.slice(2);
assert.ok(root && (mode === "stage" || output && (mode === "collect" || mode === "replay" || mode === "replay-v2")));
const intakeBytes = readFileSync(join(root, "formation-intake.json"));
const intake = JSON.parse(intakeBytes.toString("utf8")) as { decision: ExchangeSession; rosterSha256: string };
const decision = intake.decision;
assert.equal(decision.date, "2023-09-29");
const rosterBytes = readFileSync(join(root, "roster.json"));
assert.equal(sha256(rosterBytes), intake.rosterSha256);
const roster = JSON.parse(rosterBytes.toString("utf8")) as Holding[];
const candidates = roster.filter(({ disposition }) => disposition === "candidate");
const issuerFrequency = Map.groupBy(candidates, ({ filing }) => filing.issuerId);
const tickerList = [...new Set(candidates.map(({ ticker }) => ticker))].sort();
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const marketDir = join(root, "all-candidate-market");
const quoteByTicker = new Map<string, MarketQuote>();
const splitByTicker = new Map<string, Split[]>();
const marketPins: Record<string, string> = {};

function readMarketRows<T extends { act_symbol: string }>(file: string, sql: string, expectedTickers: string[]): T[] {
  const raw = readFileSync(join(marketDir, file));
  marketPins[file] = sha256(raw);
  const body = JSON.parse(raw.toString("utf8")) as { query_execution_status: string; sql_query: string; rows: T[] };
  assert.equal(body.query_execution_status, "Success", file);
  assert.equal(body.sql_query.trim(), sql, file);
  assert.ok(body.rows.length < 500 && body.rows.every(({ act_symbol }) => expectedTickers.includes(act_symbol)), file);
  return body.rows;
}

for (let start = 0; start < tickerList.length; start += 20) {
  const group = tickerList.slice(start, start + 20);
  const where = `WHERE act_symbol IN (${group.map((ticker) => `'${ticker}'`).join(",")})`;
  const order = `AS OF '${revision}' ${where}`;
  const batch = start / 20 + 1;
  if (mode === "stage" && (!existsSync(join(marketDir, `decisions-${batch}.json`)) ||
      !existsSync(join(marketDir, `splits-${batch}.json`)))) continue;
  const prices: MarketQuote[] = readMarketRows<MarketQuote>(`decisions-${batch}.json`,
    `SELECT act_symbol,date,close,volume FROM ohlcv ${order} AND date='${decision.date}' AND volume>0 ORDER BY act_symbol,date LIMIT 500`,
    group);
  for (const quote of prices) {
    assert.equal(quote.date, decision.date);
    assert.ok(!quoteByTicker.has(quote.act_symbol) && Number(quote.close) > 0 && Number(quote.volume) > 0);
    quoteByTicker.set(quote.act_symbol, quote);
  }
  const actions: Split[] = readMarketRows<Split>(`splits-${batch}.json`,
    `SELECT act_symbol,ex_date,to_factor,for_factor FROM split ${order} AND ex_date>'2019-12-31' AND ex_date<='${decision.date}' ORDER BY act_symbol,ex_date LIMIT 500`,
    group);
  for (const [ticker, events] of Map.groupBy(actions, ({ act_symbol }) => act_symbol)) splitByTicker.set(ticker, events);
}

const staged = join(root, "formation-financials");
mkdirSync(staged, { recursive: true });
const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
let suspended = false;
function exactHeaders(scoped: Buffer, catalog: OriginalFiling[], holding: Holding) {
  const source = JSON.parse(gunzipSync(scoped).toString("utf8")) as FormFacts;
  const periods = new Map(catalog.map(({ accession, periodEnd }) => [accession, periodEnd]));
  const focuses = new Map<string, Set<string>>();
  for (const taxonomy of Object.values(source.facts)) for (const tag of Object.values(taxonomy)) {
    for (const series of Object.values(tag.units)) for (const fact of series) {
      if (!fact.fp || !Number.isInteger(fact.fy) || !/^(FY|Q[123])$/.test(fact.fp) ||
          fact.end !== periods.get(fact.accn)) continue;
      const choices = focuses.get(fact.accn) ?? new Set<string>();
      choices.add(`${fact.fy}/${fact.fp}`);
      focuses.set(fact.accn, choices);
    }
  }
  return catalog.flatMap((filing): SecSubmission[] => {
    const focus = focuses.get(filing.accession);
    if (focus?.size !== 1) return [];
    const [year, fiscalPeriod] = [...focus][0].split("/") as [string, SecSubmission["fiscalPeriod"]];
    if ((fiscalPeriod === "FY") !== (filing.form === "10-K")) return [];
    return [{ ...filing, archive: filing.source, cik: holding.filing.issuerId, name: holding.filing.name, fiscalPeriod,
      fiscalYear: Number(year), sic: holding.filing.sic,
      publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined }];
  });
}

async function financials(holding: Holding): Promise<Status> {
  const cik = holding.filing.issuerId;
  const name = `CIK${cik}.json`;
  const rootFile = join(staged, name);
  const catalogPath = rootFile + ".catalog.gz";
  const factsPath = rootFile + ".facts.gz";
  const pinPath = rootFile + ".pin";
  let catalogBytes: Buffer, scoped: Buffer, pin: Pin;
  const readCatalog = (bytes: Buffer) => parseOriginalFilings(cik, [{ name, bytes }]).filter((filing) =>
    filing.periodEnd >= "2019-09-01" && filingAvailableAt({ acceptedAt: filing.acceptedAt, accession: filing.accession,
      publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined }, decision));
  try {
    if (existsSync(pinPath)) {
      pin = JSON.parse(readFileSync(pinPath, "utf8")) as Pin;
      catalogBytes = gunzipSync(readFileSync(catalogPath));
      scoped = readFileSync(factsPath);
      assert.equal(sha256(catalogBytes), pin.catalogSha256, cik);
      assert.equal(sha256(scoped), pin.scopedFactsSha256, cik);
    } else {
      if (mode === "replay" || mode === "replay-v2") return { status: "formation-financials-unavailable" };
      catalogBytes = await download("/submissions/" + name);
      const accessions = new Set(readCatalog(catalogBytes).map(({ accession }) => accession));
      const factsRaw = await download("/api/xbrl/companyfacts/" + name);
      scoped = scopeCompanyFactsToFormation(gzipSync(factsRaw), cik, accessions, decision.date);
      pin = { catalogSha256: sha256(catalogBytes), scopedFactsSha256: sha256(scoped),
        originalFactsSha256: sha256(factsRaw), observedAt: new Date().toISOString() };
      writeFileSync(catalogPath, gzipSync(catalogBytes));
      writeFileSync(factsPath, scoped);
      writeFileSync(pinPath, encode(pin), { flag: "wx" });
    }
  } catch (error) {
    if (mode === "replay" || mode === "replay-v2" || error instanceof assert.AssertionError) throw error;
    const unavailable = (error as Error).message;
    if (/EDGAR (throttled|denied access)|SEC HTTP (403|429)\b/.test(unavailable)) suspended = true;
    console.error(cik, unavailable);
    return { status: "formation-financials-unavailable" };
  }
  const catalog = readCatalog(catalogBytes);
  const headers = exactHeaders(scoped, catalog, holding);
  const { facts, filings } = companyFactsAtDecision(factsPath, cik, headers, decision, mode === "replay-v2" ? "fiscal-date-v2" : "legacy");
  const reconstructed = reconstructSecFinancials(facts, filings);
  const latest = reconstructed?.annuals.at(-1);
  if (!reconstructed || !latest || reconstructed.latest.accession !== holding.filing.accession ||
      latest.periodEndDate !== reconstructed.latest.periodEnd ||
      reconstructed.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3) {
    return { status: "incomplete-exact-fiscal-history", source: pin };
  }
  const businessFacts = datedResearchBusinessFacts(reconstructed);
  if (classifyDatedValuationBusiness({ sector: "", sic: holding.filing.sic, businessFacts }).route !== "operating") {
    return { status: "non-operating-after-formation-balance-review", source: pin };
  }
  if ((splitByTicker.get(holding.ticker) ?? []).some(({ ex_date }) =>
    ex_date > reconstructed.annuals[0].periodEndDate!)) {
    return { status: "split-in-formation-share-history", source: pin };
  }
  const filing = catalog.find((item) => item.accession === reconstructed.latest.accession)!;
  assert.equal(reconstructed.latest.periodEnd, filing.periodEnd);
  return { status: "financially-ready", source: pin, inputs: { annuals: reconstructed.annuals,
    filing: { ...reconstructed.latest, source: filing.source }, businessFacts } };
}

const entries = roster.map((holding) => {
  const { size, securityId, ticker, priceLead, fundClosingMarks, filing, disposition } = holding;
  const key = { size, securityId, ticker, cik: filing?.issuerId ?? null };
  if (disposition !== "candidate") return { ...key, exchange: null, quote: null, evidence: { status: disposition } as Status };
  if ((issuerFrequency.get(filing.issuerId)?.length ?? 0) > 1) {
    return { ...key, exchange: null, quote: null, evidence: { status: "multiple-listed-formation-classes" } as Status };
  }
  const quote = quoteByTicker.get(ticker);
  const close = Number(quote?.close);
  const agrees = (mark: number | null) => mark !== null && Math.abs(mark - close) <= 0.01000001;
  const exchange = holding.exchange === "NYSE" && priceLead?.venue === "NYSE" && agrees(Number(priceLead.close)) ? "NYSE" :
    holding.exchange === "NASDAQ" && fundClosingMarks.every(agrees) ? "NASDAQ" : null;
  if (!quote || !exchange || close * Number(quote.volume) < 1_000_000) {
    return { ...key, exchange, quote: null, evidence: { status: "unverified-or-illiquid-formation-close" } as Status };
  }
  return { ...key, exchange, quote, evidence: null as Status | null };
});

let next = 0;
await Promise.all(Array.from({ length: 12 }, async () => {
  while (next < entries.length) {
    const index = next++;
    if (!entries[index].evidence) entries[index].evidence = await financials(roster[index]);
  }
}));
if (suspended) throw new Error("EDGAR suspended the formation intake. Reuse the pinned sources on the next attempt.");
if (mode === "stage") {
  console.log(encode({ validatedCloseRows: quoteByTicker.size,
    cachedFinancialHistories: entries.filter(({ evidence }) => evidence?.source).length }));
  process.exit(0);
}
const bytes = Buffer.from(encode(entries));
writeFileSync(output, bytes, { flag: "wx" });
console.log(JSON.stringify({
  decision, rosterReceiptSha256: sha256(intakeBytes), outputLedgerSha256: sha256(bytes), marketPins,
  coverage: Object.fromEntries([...Map.groupBy(entries, ({ evidence }) => evidence!.status)].map(([status, rows]) => [status, rows.length])),
  scope: "Dated filing and market inputs. Verify original cover shares before freezing operating forecasts.",
}, null, 2));
