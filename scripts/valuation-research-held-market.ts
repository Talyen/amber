import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";

type SymbolListing = { act_symbol: string; security_name: string | null; listing_exchange: string | null;
  is_etf: string | null; is_test_issue: string | null };
type Quote = { act_symbol: string; date: string; close: string; volume: string };
type Response<Row> = { repository_owner: string; repository_name: string; query_execution_status: string; sql_query: string; rows: Row[] };

export const lookupTicker = /^[A-Z0-9.\-]{1,12}$/;
export const heldQuotePage = /^held-quotes-\d{2}\.json$/;
const symbolPage = /^held-symbols-\d{2}\.json$/;

export function readTargetedHeldMarket(directory: string, holdingDate: string, decisionDate: string,
  revision: string, registeredTickers: ReadonlySet<string>, exactRoster = false) {
  const sourceSha256: Record<string, string> = {};
  const files = readdirSync(directory).sort();
  const quoteQuery = (list: string) => `SELECT act_symbol,date,close,volume FROM ohlcv AS OF '${revision}' WHERE act_symbol IN (${list}) AND date IN ('${holdingDate}','${decisionDate}') AND volume>0 ORDER BY act_symbol,date LIMIT 500`;
  const symbolQuery = (list: string) => `SELECT act_symbol,security_name,listing_exchange,is_etf,is_test_issue FROM symbol AS OF '${revision}' WHERE act_symbol IN (${list}) ORDER BY act_symbol LIMIT 500`;

  function readPages<Row extends { act_symbol: string }>(pattern: RegExp, query: (list: string) => string) {
    const covered = new Set<string>();
    const rows: Row[] = [];
    for (const filename of files.filter((file) => pattern.test(file))) {
      const bytes = readFileSync(join(directory, filename));
      const page = JSON.parse(bytes.toString("utf8")) as Response<Row>;
      assert.equal(page.repository_owner + "/" + page.repository_name, "post-no-preference/stocks");
      assert.equal(page.query_execution_status, "Success");
      const list = page.sql_query.match(/act_symbol IN \(('[-A-Z0-9.]+'(?:,'[-A-Z0-9.]+')*)\)/)?.[1];
      assert.ok(list && page.sql_query === query(list), `Unexpected public market query: ${filename}`);
      const symbols = list.split(",").map((item) => item.slice(1, -1));
      const inPage = new Set(symbols);
      assert.equal(inPage.size, symbols.length);
      assert.ok(symbols.every((ticker) => lookupTicker.test(ticker) && !covered.has(ticker)));
      assert.ok(page.rows.length < 500 && page.rows.every(({ act_symbol }) => inPage.has(act_symbol)));
      symbols.forEach((ticker) => covered.add(ticker));
      rows.push(...page.rows);
      sourceSha256[filename] = sha256(bytes);
    }
    assert.ok([...registeredTickers].every((ticker) => covered.has(ticker)), "Incomplete public market queries for the filed roster.");
    if (exactRoster) assert.equal(covered.size, registeredTickers.size);
    return rows;
  }

  const directoryRows = readPages<SymbolListing>(symbolPage, symbolQuery);
  const symbols = new Map(directoryRows.map((row) => [row.act_symbol, row]));
  assert.equal(symbols.size, directoryRows.length);
  const prices = readPages<Quote>(heldQuotePage, quoteQuery);
  const pricesByDate = { [holdingDate]: new Map<string, Quote & SymbolListing>(), [decisionDate]: new Map<string, Quote & SymbolListing>() };
  assert.notEqual(holdingDate, decisionDate);
  for (const row of prices) {
    const bySymbol = Object.hasOwn(pricesByDate, row.date) ? pricesByDate[row.date] : undefined;
    assert.ok(bySymbol && !bySymbol.has(row.act_symbol) && Number.isFinite(Number(row.close)) && Number(row.close) > 0 &&
      Number.isFinite(Number(row.volume)) && Number(row.volume) > 0);
    const listing = symbols.get(row.act_symbol);
    bySymbol.set(row.act_symbol, { security_name: null, listing_exchange: null, is_etf: null, is_test_issue: null, ...listing, ...row });
  }
  return { holdings: pricesByDate[holdingDate], decisions: pricesByDate[decisionDate], sourceSha256, symbolRecords: symbols.size };
}
