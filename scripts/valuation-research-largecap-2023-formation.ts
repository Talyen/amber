import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { filingIdentity, issuerNameKey } from "./valuation-research-pilot.ts";
import { readNportValuations } from "./valuation-research-roster.ts";
import { readSecSubmissions } from "./valuation-research-sec.ts";

const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
const june = "2023-06-30";
const september = "2023-09-30";
const [sources, output] = process.argv.slice(2);
assert.ok(sources && output, "Supply the historical fund filing and market source directory and a new roster ledger path.");
const funds = [
  { file: "spy-june", cik: "884394", accession: "0001752724-23-196486", date: june, acceptedAt: "2023-08-28T20:33:01Z" },
  { file: "ivv-june", cik: "1100663", accession: "0001752724-23-191503", date: june, acceptedAt: "2023-08-25T19:33:12Z" },
  { file: "spy-sept", cik: "884394", accession: "0001752724-23-267659", date: september, acceptedAt: "2023-11-27T22:41:05Z" },
  { file: "ivv-sept", cik: "1100663", accession: "0001752724-23-264277", date: september, acceptedAt: "2023-11-22T21:15:15Z" },
].map(({ file, cik, accession, date, acceptedAt }) => {
  const base = `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replaceAll("-", "")}/`;
  const index = readFileSync(join(sources, file + "-index.html"));
  const xml = readFileSync(join(sources, file + ".xml"));
  const accept = index.toString("utf8").match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1];
  assert.equal(new Date(accept?.replace(" ", "T") + (date === june ? "-04:00" : "-05:00")).toISOString(),
    new Date(acceptedAt).toISOString(), file);
  assert.equal(acceptedAt < decision.closeAt, date === june);
  assert.ok(index.includes(new URL("primary_doc.xml", base).pathname));
  assert.ok(xml.includes(`<regCik>${cik.padStart(10, "0")}</regCik>`));
  if (file.startsWith("ivv")) assert.ok(xml.includes("<seriesId>S000004310</seriesId>"));
  const parsed = readNportValuations(xml.toString("utf8"), { equitiesOnly: true });
  assert.equal(parsed.roster.period, date);
  const source = { fund: file, accession, date, acceptedAt, base, xmlSha256: sha256(xml), indexSha256: sha256(index),
    originalHoldings: parsed.roster.originalHoldings, longEquityClasses: parsed.roster.rows.length };
  return { ...parsed, source, byId: new Map(parsed.roster.rows.map((row) => [row.securityId, row])) };
});

const [primary, peer, closingPrimary, closingPeer] = funds;
const withPrimaryVenue = JSON.parse(execFileSync("python3", ["-c", `
import json, runpy, sys
extract = runpy.run_path("scripts/valuation-research-cta-price-screen.py")["primary_participant_closes"]
print(json.dumps(extract(sys.argv[1], sys.argv[2])))
`, join(sources, "20230929.csv.gz"), decision.date], { maxBuffer: 4 * 1024 * 1024 }).toString("utf8")) as {
  sourceSha256: string; bytes: number; session: string; quotes: Record<string, { venue: string; close: string }>;
};
assert.equal(withPrimaryVenue.bytes, 34_351_875);
assert.equal(withPrimaryVenue.session, decision.date);
const headers = join(sources, "sec-financial-2023q3.zip");
const filed = await readSecSubmissions([headers], decision, true);
const firms = filingIdentity([...filed.values()], decision);
const leadCommit = "a2430f2af0c79ddf0748e91de11bdeb1616ab5a7";
const leadUrl = `https://raw.githubusercontent.com/fja05680/sp500/${leadCommit}/S%26P%20500%20Historical%20Components%20%26%20Changes%20%28Updated%29.csv`;
const leadFile = join(sources, "ticker-leads.csv");
const leads = JSON.parse(execFileSync("python3", ["-c", `
import csv, json, sys
with open(sys.argv[1], newline="", encoding="utf-8-sig") as handle:
    rows = list(csv.DictReader(handle))
    selected = [max((row for row in rows if row["date"] <= day), key=lambda row: row["date"]) for day in sys.argv[2:]]
    tickers = {ticker for row in selected for ticker in row["tickers"].split(",")}
    tickers |= {ticker.replace(".", "-") for ticker in tickers if "." in ticker}
    print(json.dumps({"dates": [row["date"] for row in selected], "tickers": sorted(tickers)}))
`, leadFile, june, decision.date]).toString("utf8")) as { dates: string[]; tickers: string[] };
assert.ok(leads.tickers.length > 500 && leads.tickers.every((ticker) => /^[A-Z0-9.\-]+$/.test(ticker)));
type DirectoryRow = { act_symbol: string; security_name: string; listing_exchange: string; is_etf: string; is_test_issue: string };
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const market: DirectoryRow[] = [];
const directoryPins: Record<string, string> = {};
for (let start = 0; start < leads.tickers.length; start += 100) {
  const tickers = leads.tickers.slice(start, start + 100);
  const file = `batch-${start / 100 + 1}.json`;
  const bytes = readFileSync(join(sources, "targeted-symbol-directory", file));
  const batch = JSON.parse(bytes.toString("utf8")) as { query_execution_status: string; sql_query: string; rows: DirectoryRow[] };
  const expected = `SELECT act_symbol,security_name,listing_exchange,is_etf,is_test_issue FROM symbol AS OF '${revision}' WHERE act_symbol IN (${tickers.map((ticker) => JSON.stringify(ticker)).join(",")}) ORDER BY act_symbol LIMIT 500`;
  assert.equal(batch.sql_query, expected);
  assert.equal(batch.query_execution_status, "Success");
  assert.ok(batch.rows.every(({ act_symbol }) => tickers.includes(act_symbol)));
  market.push(...batch.rows);
  directoryPins[file] = sha256(bytes);
}
assert.equal(new Set(market.map(({ act_symbol }) => act_symbol)).size, market.length);
const marketTitle = /\b(?:common\s+(?:stock|shares)|ordinary\s+shares|new\s+common)\b.*$/i;
const byCompany = Map.groupBy(market.filter((row) => row.security_name && row.is_etf === "0" && row.is_test_issue === "0" &&
  (row.listing_exchange === "NYSE" || row.listing_exchange === "NASDAQ")),
  ({ security_name }) => issuerNameKey(security_name!.replace(marketTitle, "")));
const roster = primary.roster.rows.map((security) => {
  const { securityId, cusip, name, fundWeightPct } = security;
  const same = peer.byId.get(securityId);
  const primaryTicker = primary.filedTickers.get(securityId);
  const peerTicker = peer.filedTickers.get(securityId);
  const explicitTicker = primaryTicker ?? peerTicker ?? null;
  const closes = [closingPrimary, closingPeer].map((fund) =>
    fund.byId.get(securityId)?.cusip === cusip ? fund.levelOneUsdMarks.get(securityId) ?? null : null);
  const marketOptions = new Map([name, ...(same ? [same.name] : [])].flatMap((companyName) =>
    byCompany.get(issuerNameKey(companyName)) ?? []).map((row) => [row.act_symbol, row]));
  const nameMatches = [...marketOptions.values()].filter(({ act_symbol }) => !explicitTicker || explicitTicker === act_symbol);
  const ctaMatches = nameMatches.filter(({ act_symbol, listing_exchange }) => {
    const cta = withPrimaryVenue.quotes[act_symbol];
    return listing_exchange === "NYSE" && cta?.venue === "NYSE" && closes.every((mark) =>
      mark !== null && Math.abs(mark - Number(cta.close)) <= 0.01000001);
  });
  const directoryMatch = nameMatches.length === 1 ? nameMatches[0] : ctaMatches.length === 1 ? ctaMatches[0] : null;
  const ticker = directoryMatch?.act_symbol ?? null;
  const matches = new Map([...(firms.get(issuerNameKey(name)) ?? []),
    ...(same ? firms.get(issuerNameKey(same.name)) ?? [] : [])]);
  const filing = matches.size === 1 ? [...matches.values()][0] : null;
  const route = filing ? classifyDatedValuationBusiness({ sector: "", sic: filing.sic }).route : null;
  const priceLead = ticker ? withPrimaryVenue.quotes[ticker] ?? null : null;
  const disposition = !same || !cusip || same.cusip !== cusip || (primaryTicker && peerTicker && primaryTicker !== peerTicker)
    ? "uncorroborated-fund-share-class" :
    !ticker || !/^[A-Z0-9.\-]+$/.test(ticker) ? "missing-or-ambiguous-ticker-lead" :
    !filing ? (matches.size ? "ambiguous-dated-issuer" : "missing-dated-issuer") :
      filing.incorporationCountry !== "US" ? "non-us-incorporation" :
        route !== "operating" ? "non-operating-or-unresolved" : "candidate";
  return { size: "large" as const, securityId, ticker, exchange: directoryMatch?.listing_exchange ?? null, fundWeightPct,
    priceLead, fundClosingMarks: closes, disposition,
    filing: filing ? { issuerId: filing.cik, name: filing.name, sic: filing.sic, accession: filing.accession,
      periodEnd: filing.periodEnd, form: filing.form, filed: filing.filed, acceptedAt: filing.acceptedAt } : null };
});

const bytes = Buffer.from(encode(roster));
writeFileSync(output, bytes, { flag: "wx" });
console.log(JSON.stringify({
  decision, scope: "Previously studied large-cap ETF holdings, reconstructed as of the same September 2023 market close as the mid- and small-cap diagnostic.",
  funds: funds.map(({ source }) => source), headersSha256: sha256(readFileSync(headers)),
  symbolLeads: { leadUrl, leadSha256: sha256(readFileSync(leadFile)), dates: leads.dates, revision,
    queriedSymbols: leads.tickers.length, returnedSymbols: market.length, directoryPins },
  cta: { session: withPrimaryVenue.session, sourceSha256: withPrimaryVenue.sourceSha256, uncompressedBytes: withPrimaryVenue.bytes },
  rosterSha256: sha256(bytes), originalHoldings: primary.roster.originalHoldings, equityClasses: roster.length,
  coverage: Object.fromEntries([...Map.groupBy(roster, ({ disposition }) => disposition)].map(([status, rows]) =>
    [status, { securities: rows.length, issuers: new Set(rows.flatMap(({ filing }) => filing?.issuerId ?? [])).size }])),
}, null, 2));
