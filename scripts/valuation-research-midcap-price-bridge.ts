import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readNportValuations } from "./valuation-research-roster.ts";

type Holding = {
  securityId: string; ticker: string | null; disposition: string;
  priceLead: { close: string; venue: string } | null;
};
type MarketCloses = {
  query_execution_status: string; repository_owner: string; repository_name: string; sql_query: string;
  rows: { act_symbol: string; date: string; close: string; volume: string }[];
};

const [inputs, output] = process.argv.slice(2);
if (!inputs || !output) throw new Error("Supply the private mid-cap evidence directory and a new roster output path.");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const rosterBytes = readFileSync(join(inputs, "roster.json"));
const roster = JSON.parse(rosterBytes.toString("utf8")) as Holding[];
const formation = JSON.parse(readFileSync("research/valuation/cohorts/mdy-2023q3/formation-feasibility.json", "utf8")) as {
  rosterSha256: string;
};
assert.equal(hash(rosterBytes), formation.rosterSha256);

const fundFiles = [
  { fund: "MDY", date: "2023-09-29", cik: "0000936958", accession: "0001752724-23-260344" },
  { fund: "IJH", date: "2023-09-30", cik: "0001100663", accession: "0001752724-23-263518" },
];
const funds = fundFiles.map((meta) => {
  const xml = readFileSync(join(inputs, "formation-price-bridge", meta.fund.toLowerCase() + ".xml"));
  assert.ok(xml.includes(`<regCik>${meta.cik}</regCik>`));
  const parsed = readNportValuations(xml.toString("utf8"), { equitiesOnly: true });
  assert.equal(parsed.roster.period, meta.date);
  return { ...parsed, source: { ...meta, sha256: hash(xml) } };
});
const policy = readFileSync(join(inputs, "formation-price-bridge", "mdy-policy.htm"));
assert.match(policy.toString("utf8"), /generally valued based on the closing sale price on that day/i);
const decisionDate = "2023-09-29";
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const candidates = roster.filter(({ disposition }) => disposition === "candidate");
const symbols = candidates.map(({ ticker }) => ticker!).sort();
assert.equal(new Set(symbols).size, symbols.length);
const prices = new Map<string, MarketCloses["rows"][number]>();
const marketFiles: string[] = [];
for (let index = 0; index < symbols.length; index += 20) {
  const bytes = readFileSync(join(inputs, "all-candidate-market", `decisions-${index / 20 + 1}.json`));
  const batch = JSON.parse(bytes.toString("utf8")) as MarketCloses;
  const group = symbols.slice(index, index + 20);
  assert.ok(group.every((symbol) => /^[A-Z0-9.-]+$/.test(symbol)));
  const keys = group.map((symbol) => "'" + symbol + "'").join(",");
  const expected = `SELECT act_symbol,date,close,volume FROM ohlcv AS OF '${revision}' WHERE act_symbol IN (${keys}) ` +
    `AND date='${decisionDate}' AND volume>0 ORDER BY act_symbol,date LIMIT 500`;
  assert.equal(batch.query_execution_status, "Success");
  assert.equal(batch.repository_owner, "post-no-preference");
  assert.equal(batch.repository_name, "stocks");
  assert.equal(batch.sql_query, expected);
  assert.ok(batch.rows.length <= group.length);
  marketFiles.push(hash(bytes));
  for (const row of batch.rows) {
    assert.ok(group.includes(row.act_symbol) && row.date === decisionDate && Number(row.close) > 0 &&
      Number(row.volume) > 0 && !prices.has(row.act_symbol));
    prices.set(row.act_symbol, row);
  }
}

const coverage: Record<string, number> = {};
const existingBridgeChecks: Record<string, number> = {};
const supplemental = new Map<string, string>();
for (const { ticker, securityId, priceLead } of candidates) {
  const marks = funds.map((fund) => fund.filedTickers.get(securityId) === ticker && fund.levelOneUsdMarks.get(securityId));
  const market = prices.get(ticker!);
  const result = marks.some((mark) => !mark) ? "same-class-mark-unavailable" : !market ? "market-close-unavailable" :
    marks.some((mark) => Math.abs(Number(mark) - Number(market.close)) > 0.005000001) ? "fund-and-market-prices-disagree" :
      Number(market.close) * Number(market.volume) < 1_000_000 ? "below-liquidity-floor" : "verified-fund-and-market-price";
  const counts = priceLead ? existingBridgeChecks : coverage;
  counts[result] = (counts[result] ?? 0) + 1;
  if (!priceLead && result === "verified-fund-and-market-price") supplemental.set(securityId, market!.close);
}
const expanded = roster.map((holding) => {
  const close = supplemental.get(holding.securityId);
  if (!close) return holding;
  // The original listed exchange still has to be confirmed in the issuer's cover.
  return { ...holding, priceLead: { close, venue: "NASDAQ", source: "two-filed-fund-marks-and-positive-volume-market-close" } };
});
const expandedBytes = Buffer.from(JSON.stringify(expanded, null, 2) + "\n");
writeFileSync(output, expandedBytes, { flag: "wx" });
console.log(JSON.stringify({
  schemaVersion: 1,
  purpose: "Corroborate formation closes without changing the June roster or consuming outcomes",
  decisionDate, juneRosterSha256: hash(rosterBytes), expandedRosterSha256: hash(expandedBytes),
  fundSources: funds.map(({ source }) => source), annualPolicySha256: hash(policy), marketFiles,
  candidateIssuers: candidates.length, ctaPriceCandidates: candidates.filter(({ priceLead }) => priceLead).length,
  existingBridgeChecks, previouslyMissingCoverage: coverage, newlyCorroboratedCloses: supplemental.size,
}, null, 2));
