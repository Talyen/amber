import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readTargetedHeldMarket } from "../scripts/valuation-research-held-market.ts";

test("filed-roster quotes require both registered dates and preserve queried symbols without a close", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-filed-roster-market-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const holding = "2023-06-30";
  const decision = "2023-09-29";
  const revision = "pinned";
  const tickers = new Set(["AAA", "BBB"]);
  const metadata = { repository_owner: "post-no-preference", repository_name: "stocks", query_execution_status: "Success" };
  const rosterSymbols = "'AAA','BBB'";
  const symbolQuery = `SELECT act_symbol,security_name,listing_exchange,is_etf,is_test_issue FROM symbol AS OF '${revision}' WHERE act_symbol IN (${rosterSymbols}) ORDER BY act_symbol LIMIT 500`;
  writeFileSync(join(root, "held-symbols-01.json"), JSON.stringify({ ...metadata, sql_query: symbolQuery,
    rows: [{ act_symbol: "AAA", security_name: "AAA Common Stock", listing_exchange: "NYSE", is_etf: "0", is_test_issue: "0" }] }));
  const quoteQuery = `SELECT act_symbol,date,close,volume FROM ohlcv AS OF '${revision}' WHERE act_symbol IN (${rosterSymbols}) AND date IN ('${holding}','${decision}') AND volume>0 ORDER BY act_symbol,date LIMIT 500`;
  const quoteFile = join(root, "held-quotes-01.json");
  const row = { act_symbol: "AAA", volume: "10000" };
  const quotes = [{ ...row, date: holding, close: "10" }, { ...row, date: decision, close: "11" }];
  writeFileSync(quoteFile, JSON.stringify({ ...metadata, sql_query: quoteQuery, rows: quotes }));
  const read = (registered = tickers) => readTargetedHeldMarket(root, holding, decision, revision, registered, true);
  const result = read();
  assert.equal(result.holdings.get("AAA")?.close, "10");
  assert.equal(result.decisions.get("AAA")?.close, "11");
  assert.equal(result.decisions.get("AAA")?.listing_exchange, "NYSE");
  assert.equal(result.decisions.has("BBB"), false);
  assert.throws(() => read(new Set(["AAA", "MISSED"])), /Incomplete public market queries/);
  writeFileSync(quoteFile, JSON.stringify({ ...metadata, sql_query: quoteQuery, rows: [...quotes, { ...quotes[1], date: "2023-10-02" }] }));
  assert.throws(() => read());
});
