import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { lookupTicker, readTargetedHeldMarket } from "./valuation-research-held-market.ts";
import { issuerNameKey } from "./valuation-research-pilot.ts";
import { readSecFinancialFacts, readSecSubmissions, reconstructSecFinancials, secQuarterArchives, type SecSubmission } from "./valuation-research-sec.ts";
import { isDate, type ExchangeSession } from "./valuation-research-time.ts";
import { MATERIAL_FINANCING_ASSET_SHARE } from "../src/lib/valuation-business.ts";
import { exchangeDate } from "../src/lib/market-price.ts";

const day = 86_400_000;
const defaultClose = "2014-09-30T20:00:00Z";
const pin = "slqdfati3pid08mhdgcva29g1a5mfshh";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const marketStock = /\b(common\s+(?:stock|shares)|ordinary\s+shares|new\s+common)\b.*$/i;
type Listing = { date: string; act_symbol: string; close: string; volume: string; security_name: string | null;
  listing_exchange: string | null; is_etf: string | null; is_test_issue: string | null };
type Holding = { row: number; name: string; asset: string; shares?: number; valueUsd?: number;
  reportedMark?: number | null; filedTicker?: string | null };
type Roster = { schemaVersion: number; fund: string; holdingsDate: string; publishedAt: string; originalHoldings: number; rows: Holding[] };

function readMarket(directory: string, date: string) {
  const files = readdirSync(directory).filter((name) => name.startsWith(date + "-dolt-") && name.endsWith(".json")).sort();
  const sourceSha256: Record<string, string> = {};
  const rows = new Map<string, Listing>();
  let previous = "";
  let done = false;
  for (const file of files) {
    if (done) throw new Error(`Unexpected market archive page after completion: ${file}`);
    const bytes = readFileSync(join(directory, file));
    const detail = JSON.parse(bytes.toString()) as { query_execution_status: string; sql_query: string; rows: Listing[] };
    const expected = `SELECT o.act_symbol,o.date,o.close,o.volume,s.security_name,s.listing_exchange,s.is_etf,s.is_test_issue FROM ohlcv AS OF '${pin}' o LEFT JOIN symbol AS OF '${pin}' s ON o.act_symbol=s.act_symbol WHERE o.date='${date}' AND o.volume>0 AND o.act_symbol>${JSON.stringify(previous)} ORDER BY o.act_symbol LIMIT 500`;
    if (detail.query_execution_status !== "Success" || detail.sql_query !== expected || !Array.isArray(detail.rows) ||
        detail.rows.length > 500) throw new Error(`Invalid market archive query or data: ${file}`);
    for (const row of detail.rows) {
      if (row.date !== date || !row.act_symbol || rows.has(row.act_symbol) || !(Number(row.volume) > 0)) {
        throw new Error(`Unexpected market row in ${file}: ${row.act_symbol}`);
      }
      rows.set(row.act_symbol, row);
    }
    previous = detail.rows.at(-1)?.act_symbol ?? previous;
    done = detail.rows.length < 500;
    sourceSha256[file] = sha256(bytes);
  }
  if (!done || !rows.size) throw new Error(`Unfinished market archive for ${date}`);
  return { rows, sourceSha256 };
}

const equityName = (quote: Listing) => quote.security_name && quote.is_etf !== "1" && quote.is_test_issue !== "1"
  ? issuerNameKey(quote.security_name.replace(marketStock, "")) : null;

async function audit(rosterPath: string, inputDir: string, out: string, closeAt: string, filedTickersOnly: boolean) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(closeAt) || !Number.isFinite(Date.parse(closeAt))) {
    throw new Error("The formation requires an explicit UTC close timestamp.");
  }
  const formation: ExchangeSession = { date: exchangeDate(Date.parse(closeAt)), closeAt };
  const bytes = readFileSync(rosterPath);
  const roster = JSON.parse(bytes.toString()) as Roster;
  const holdingsDate = roster.holdingsDate;
  if (roster.schemaVersion !== 1 || !["IVV", "IJH", "IJR", "MDY", "SPY"].includes(roster.fund) || !isDate(holdingsDate) || holdingsDate >= formation.date ||
      !(Date.parse(roster.publishedAt) >= Date.parse(holdingsDate)) ||
      !(Date.parse(roster.publishedAt) < Date.parse(formation.closeAt)) || !roster.rows?.length ||
      roster.originalHoldings !== roster.rows.length || new Set(roster.rows.map(({ row }) => row)).size !== roster.rows.length) {
    throw new Error("Expected a supported lagged fund roster available before the formation cutoff.");
  }
  const registeredTickers = new Set(roster.rows.flatMap(({ filedTicker, asset }) =>
    asset === "common-stock" && filedTicker && lookupTicker.test(filedTicker) ? [filedTicker] : []));
  const targeted = filedTickersOnly ? readTargetedHeldMarket(join(inputDir, "targeted-market"), holdingsDate, formation.date,
    pin, registeredTickers) : null;
  const market = join(inputDir, "market");
  const held = targeted ? { rows: targeted.holdings, sourceSha256: targeted.sourceSha256 } : readMarket(market, holdingsDate);
  const dated = targeted ? { rows: targeted.decisions, sourceSha256: {} } : readMarket(market, formation.date);
  const archives = secQuarterArchives(join(inputDir, "sec"), formation.date, 4);
  const catalog = await readSecSubmissions(archives, formation);
  const byIssuerName = Map.groupBy([...catalog.values()].filter((filing) =>
    Date.parse(formation.date) - Date.parse(filing.periodEnd) <= 470 * day), ({ name }) => issuerNameKey(name));
  const byStockName = Map.groupBy(held.rows.values(), equityName);
  const rows = roster.rows.map((holding) => {
    const { asset, name, shares, valueUsd, reportedMark, filedTicker } = holding;
    if (asset !== "common-stock") return { row: holding.row, disposition: asset };
    if (filedTickersOnly && (!filedTicker || !registeredTickers.has(filedTicker))) {
      return { row: holding.row, disposition: "missing-archivable-filed-ticker" };
    }
    if (reportedMark === null) return { row: holding.row, disposition: "missing-level-one-usd-holdings-mark" };
    const mark = reportedMark ?? ((shares ?? 0) > 0 ? (valueUsd ?? 0) / shares! : 0);
    if (!Number.isFinite(mark) || mark <= 0) throw new Error(`Invalid common-stock holding: ${name}`);
    const key = issuerNameKey(name);
    const matchingQuotes = (byStockName.get(key) ?? []).filter(({ act_symbol, close }) =>
      (!filedTicker || act_symbol === filedTicker) && Math.abs(Number(close) - mark) <= 0.01000001);
    const heldQuote = matchingQuotes.length === 1 ? matchingQuotes[0] : null;
    const possibleIssuers = Map.groupBy(byIssuerName.get(key) ?? [], ({ cik }) => cik);
    const files = possibleIssuers.size === 1 ? [...possibleIssuers.values()][0] : [];
    const latest = files.toSorted((a, b) => b.periodEnd.localeCompare(a.periodEnd) ||
      Date.parse(b.acceptedAt ?? b.filed) - Date.parse(a.acceptedAt ?? a.filed))[0];
    const candidate = heldQuote ? dated.rows.get(heldQuote.act_symbol) : null;
    const close = candidate && equityName(candidate) === key && candidate.listing_exchange === heldQuote?.listing_exchange &&
      Number(candidate.close) > 0 ? Number(candidate.close) : null;
    const disposition = !heldQuote ? matchingQuotes.length ? "ambiguous-holdings-mark" : "unmatched-holdings-mark"
      : close === null ? "missing-matched-quarter-close"
      : !latest ? possibleIssuers.size ? "ambiguous-dated-issuer" : "missing-dated-issuer"
      : "quote-and-dated-filing-candidate";
    const filing = latest ? ({ accession: latest.accession, cik: latest.cik, sic: latest.sic, periodEnd: latest.periodEnd,
      acceptedAt: latest.acceptedAt, publishedAt: latest.publishedAt, filed: latest.filed, form: latest.form,
      archive: basename(latest.archive) } satisfies Omit<SecSubmission, "fiscalYear" | "fiscalPeriod" | "name">) : null;
    return { row: holding.row, disposition, mark, ticker: heldQuote?.act_symbol ?? null, decisionClose: close, filing };
  });
  const counts = Object.fromEntries([...Map.groupBy(rows, ({ disposition }) => disposition)]
    .map(([key, values]) => [key, values.length]));
  const candidates = new Set(rows.flatMap((row) =>
    row.disposition === "quote-and-dated-filing-candidate" ? [row.filing!.cik] : []));
  const facts = await readSecFinancialFacts(archives, catalog, candidates, "2010-01-01");
  const issuerFilings = Map.groupBy(catalog.values(), ({ cik }) => cik);
  const financingFlags = [...facts].flatMap(([issuer, records]) => {
    const balances = reconstructSecFinancials(records, issuerFilings.get(issuer) ?? [])?.balanceEvidence;
    const loans = balances?.finance;
    const assets = balances?.assets;
    if (!loans || !assets || loans.accession !== assets.accession || assets.value <= 0 || loans.value > assets.value ||
        loans.value / assets.value < MATERIAL_FINANCING_ASSET_SHARE) return [];
    return [{ issuer, accession: loans.accession, statedExposureShare: loans.value / assets.value,
      numeratorTag: loans.tag, denominatorTag: assets.tag }];
  });
  const report = { schemaVersion: 1, mode: "development-formation-input-feasibility", formation,
    rosterSha256: sha256(bytes), marketRevision: pin, coveredHoldings: rows.length, dispositions: counts,
    marketScope: { method: filedTickersOnly ? "filed-roster-tickers" : "all-positive-volume-rows" },
    marketRows: { holdingsDate: held.rows.size, decisionDate: dated.rows.size },
    rowsWithMarketArchiveClose: rows.filter((row) => row.decisionClose != null).length,
    datedIssuerRows: rows.filter((row) => row.filing != null).length,
    candidateIssuers: candidates.size, candidateIssuersWithNumericFacts: facts.size, financingFlags,
    sourceSha256: { ...held.sourceSha256, ...dated.sourceSha256,
      ...Object.fromEntries(archives.map((path) => [basename(path), sha256(readFileSync(path))])) }, rows };
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

if (import.meta.main) {
  const [roster, inputs, output, closeAt = defaultClose, mode, ...extra] = process.argv.slice(2);
  if (!roster || !inputs || !output || extra.length || (mode !== undefined && mode !== "--filed-tickers")) {
    throw new Error("Usage: valuation-research-ivv-2014-inputs.ts ROSTER_JSON INPUT_DIRECTORY OUTPUT_JSON [CLOSE_AT] [--filed-tickers]");
  }
  await audit(roster, inputs, output, closeAt, mode === "--filed-tickers");
}
