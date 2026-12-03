import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readNportValuations } from "./valuation-research-roster.ts";

type Filing = { fund: string; accession: string; publishedAt: string; closeMarksPeriod: string;
  originalHoldings: number; equityClasses: number; filedTickers: number; filing: string; filingSha256: string;
  index: string; indexSha256: string };
const [directory, selectedFund, sourceReceipt] = process.argv.slice(2);
assert.ok(directory, "Supply the archived fund filing directory, optional fund or all, and optional source receipt.");
const receipt = readFileSync(sourceReceipt ?? "research/valuation/operating-size-horizons-2020q3-source-receipt.json");
const sources = JSON.parse(receipt.toString("utf8")) as { formationDate: string; formationClose?: string; filings: Filing[] };
assert.deepEqual(sources.filings.map(({ fund }) => fund), sourceReceipt && sources.filings.length === 3 ? ["MDY", "IJR", "SPY"] : ["MDY", "IJR"]);
const inputs = sources.filings.map((filing) => ({ ...filing, sourceReceiptSha256: sha256(receipt) }));
if (!sourceReceipt) {
  assert.equal(sources.formationDate, "2020-09-30");
  const prior = readFileSync("research/valuation/pilots/spy-2020q2/registration.json");
  const spy = JSON.parse(prior.toString("utf8")) as { fund: { holdingsAccession: string; holdingsDate: string;
    holdingsAcceptedAt: string; holdingsSha256: string; holdingsSource: string }; roster: { originalHoldings: number; candidateEquities: number } };
  const spyAccession = spy.fund.holdingsAccession;
  inputs.push({ fund: "SPY", accession: spyAccession, publishedAt: spy.fund.holdingsAcceptedAt,
    closeMarksPeriod: spy.fund.holdingsDate, originalHoldings: spy.roster.originalHoldings,
    equityClasses: spy.roster.candidateEquities, filedTickers: 0,
    filing: spy.fund.holdingsSource, filingSha256: spy.fund.holdingsSha256,
    index: new URL(`${spyAccession}-index.htm`, spy.fund.holdingsSource).href, indexSha256: "",
    sourceReceiptSha256: sha256(prior) });
}
const formationClose = Date.parse(sources.formationClose ?? `${sources.formationDate}T20:00:00Z`);
const formatAcceptance = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium" });
const allFunds = !selectedFund || selectedFund === "all";
assert.ok(allFunds || inputs.some(({ fund }) => fund === selectedFund));
for (const { fund, accession, publishedAt, closeMarksPeriod, originalHoldings, equityClasses, filedTickers: tickerCount,
    filing, filingSha256, index, indexSha256, sourceReceiptSha256 } of inputs.filter(({ fund }) => allFunds || fund === selectedFund)) {
  assert.ok(closeMarksPeriod < sources.formationDate && Date.parse(publishedAt) < formationClose);
  const source = `${fund}-${closeMarksPeriod}`;
  const xml = readFileSync(join(directory, `${source}-primary.xml`));
  const header = readFileSync(join(directory, `${source}-index.html`));
  assert.equal(sha256(xml), filingSha256);
  if (indexSha256) assert.equal(sha256(header), indexSha256);
  assert.ok(header.includes(new URL(filing).pathname));
  const acceptance = header.toString("utf8").match(/Accepted<\/div>\s*<div[^>]*>([\d:-]+ [\d:]+)<\/div>/)?.[1];
  assert.equal(acceptance, formatAcceptance.format(new Date(publishedAt)));
  const parsed = readNportValuations(xml.toString("utf8"), { equitiesOnly: true });
  assert.equal(parsed.roster.period, closeMarksPeriod);
  assert.equal(parsed.roster.originalHoldings, originalHoldings);
  assert.equal(parsed.roster.rows.length, equityClasses);
  assert.equal(parsed.filedTickers.size, tickerCount);
  const rows = [...parsed.roster.rows.map(({ securityId, cusip, name }) => ({ row: parsed.sourceOrder.get(securityId)!,
    securityId, cusip, name, asset: "common-stock", filedTicker: parsed.filedTickers.get(securityId) ?? null,
    reportedMark: parsed.levelOneUsdMarks.get(securityId) ?? null })),
  ...parsed.excludedHoldings.map(({ row, name, assetCategory, payoffProfile }) => ({ row, name,
    asset: "non-equity", assetCategory, payoffProfile }))].sort((a, b) => a.row - b.row);
  assert.equal(rows.length, originalHoldings);
  assert.ok(rows.every(({ row }, i) => row === i + 1));
  const roster = { schemaVersion: 1, fund, accession, form: "NPORT-P", holdingsDate: closeMarksPeriod, publishedAt,
    filing, index, sourceReceiptSha256, originalHoldings, rows };
  writeFileSync(join(directory, `${fund}-roster.json`), JSON.stringify(roster, null, 2) + "\n", { flag: "wx" });
}
