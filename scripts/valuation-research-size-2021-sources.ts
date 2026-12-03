import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { lookupTicker, readTargetedHeldMarket } from "./valuation-research-held-market.ts";
import { readNportValuations } from "./valuation-research-roster.ts";

const [archive, period = "2021q1"] = process.argv.slice(2);
assert.ok(archive, "Supply the private valuation archive.");
assert.ok(period === "2021q1" || period === "2020q2" || period === "2023q3-expanded", "Unknown formation period.");
const definitions = {
  "2021q1": {
    formationDate: "2021-03-31",
    holdingsDate: "2020-12-31",
    firstYearAvailabilityThrough: "2022-05-31",
    thirdYearAvailabilityThrough: "2024-05-31",
    marketDirectories: ["fundamentals-spy-2020q4/inputs/market", "fundamentals-spy-2021q1/inputs/market"],
    sources: [
      { fund: "MDY", cik: 936958, accession: "0001752724-21-033591", publishedAt: "2021-02-23T17:14:24.000Z" },
      { fund: "IJR", cik: 1100663, accession: "0001752724-21-040685", publishedAt: "2021-02-25T19:29:42.000Z" },
      { fund: "SPY", cik: 884394, accession: "0001752724-21-043869", publishedAt: "2021-02-26T21:35:15.000Z" },
    ],
  },
  "2020q2": {
    formationDate: "2020-06-30",
    holdingsDate: "2020-03-31",
    firstYearAvailabilityThrough: "2021-08-31",
    thirdYearAvailabilityThrough: "2023-08-31",
    marketDirectories: ["bank-roster/market", "pilot-spy-2020q2/inputs/market"],
    sources: [
      { fund: "MDY", cik: 936958, accession: "0001752724-20-097052", publishedAt: "2020-05-20T19:41:45.000Z" },
      { fund: "IJR", cik: 1100663, accession: "0001752724-20-112142", publishedAt: "2020-05-30T01:20:05.000Z" },
      { fund: "SPY", cik: 884394, accession: "0001752724-20-111515", publishedAt: "2020-05-29T21:35:52.000Z" },
    ],
  },
  "2023q3-expanded": {
    formationDate: "2023-09-29",
    holdingsDate: "2023-06-30",
    firstYearAvailabilityThrough: "2024-11-30",
    thirdYearAvailabilityThrough: "2026-11-30",
    marketDirectories: null,
    sources: [
      { fund: "MDY", cik: 936958, accession: "0001752724-23-188317", publishedAt: "2023-08-24T15:49:17.000Z" },
      { fund: "IJR", cik: 1100663, accession: "0001752724-23-188406", publishedAt: "2023-08-24T15:55:56.000Z" },
    ],
  },
};
const { formationDate, holdingsDate, firstYearAvailabilityThrough, thirdYearAvailabilityThrough, marketDirectories, sources } = definitions[period];
const formationClose = formationDate + "T20:00:00.000Z";
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const study = join(archive, "operating-size-horizons-" + period);
const history = readFileSync(new URL("../research/valuation/history.json", import.meta.url));
const { reservations } = JSON.parse(history.toString("utf8")) as {
  reservations: Record<string, { through: string; status: string }>;
};
const active = Object.entries(reservations).filter(([, { status }]) => status !== "spent");
assert.ok(active.every(([, { through }]) => through < formationDate), "The new formation must follow every active reserve window.");
const formatAcceptance = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium" });
const registeredTickers = new Set<string>();
const filings = sources.map(({ fund, cik, accession, publishedAt }) => {
  const sec = "https://www.sec.gov/Archives/edgar/data/";
  const base = `${sec}${cik}/${accession.replaceAll("-", "")}/`;
  const filing = base + "primary_doc.xml";
  const index = base + accession + "-index.htm";
  const xml = readFileSync(join(study, "inputs", "edgar", `${fund}-${holdingsDate}-primary.xml`));
  const header = readFileSync(join(study, "inputs", "edgar", `${fund}-${holdingsDate}-index.html`));
  assert.ok(header.includes(new URL(filing).pathname));
  const accepted = header.toString("utf8").match(/Accepted<\/div>\s*<div[^>]*>([\d:-]+ [\d:]+)<\/div>/)?.[1];
  assert.equal(accepted, formatAcceptance.format(new Date(publishedAt)));
  assert.ok(Date.parse(publishedAt) < Date.parse(formationClose));
  const parsed = readNportValuations(xml.toString("utf8"), { equitiesOnly: true });
  assert.equal(parsed.roster.period, holdingsDate);
  assert.equal(parsed.roster.rows.length + parsed.excludedHoldings.length, parsed.roster.originalHoldings);
  for (const ticker of parsed.filedTickers.values()) if (lookupTicker.test(ticker)) registeredTickers.add(ticker);
  return { fund, accession, publishedAt, closeMarksPeriod: holdingsDate,
    originalHoldings: parsed.roster.originalHoldings, equityClasses: parsed.roster.rows.length,
    filedTickers: parsed.filedTickers.size, filing, filingSha256: sha256(xml), index, indexSha256: sha256(header) };
});
const marketArchive = marketDirectories ? { revision, sessions: Object.fromEntries([holdingsDate, formationDate].map((day, i) => {
  const archiveDirectory = marketDirectories[i];
  const directory = join(archive, archiveDirectory);
  const files = readdirSync(directory).filter((name) => name.startsWith(day + "-dolt-") && name.endsWith(".json")).sort();
  assert.ok(files.length);
  const sourceSha256: Record<string, string> = {};
  const quotes = new Set();
  for (const filename of files) {
    const bytes = readFileSync(join(directory, filename));
    const market = JSON.parse(bytes.toString("utf8")) as { query_execution_status: string; sql_query: string;
      repository_owner: string; repository_name: string; rows: { date: string; act_symbol: string; close: string; volume: string }[] };
    assert.equal(market.query_execution_status, "Success");
    assert.equal(market.repository_owner + "/" + market.repository_name, "post-no-preference/stocks");
    for (const table of ["ohlcv", "symbol"]) assert.ok(market.sql_query.includes(`${table} AS OF '${revision}'`));
    for (const row of market.rows) {
      assert.equal(row.date.slice(0, 10), day);
      const close = Number(row.close);
      const volume = Number(row.volume);
      assert.ok(Number.isFinite(close) && close > 0 && Number.isFinite(volume) && volume > 0);
      assert.ok(row.act_symbol && !quotes.has(row.act_symbol));
      quotes.add(row.act_symbol);
    }
    sourceSha256[filename] = sha256(bytes);
  }
  return [day, { positiveVolumeRows: quotes.size, archiveDirectory, sourceSha256 }];
})) } : (() => {
  const archiveDirectory = `operating-size-horizons-${period}/inputs/targeted-market`;
  const quotes = readTargetedHeldMarket(join(archive, archiveDirectory), holdingsDate, formationDate, revision, registeredTickers, true);
  return { revision, archiveDirectory, registeredTickers: registeredTickers.size, symbolRecords: quotes.symbolRecords,
    positiveVolumeRows: { [holdingsDate]: quotes.holdings.size, [formationDate]: quotes.decisions.size }, sourceSha256: quotes.sourceSha256 };
})();

console.log(JSON.stringify({ schemaVersion: 1, formationDate, formationClose, firstYearAvailabilityThrough, thirdYearAvailabilityThrough,
  scope: "Outcome-blind source intake for an additional descriptive public filing comparison by capitalization.",
  holdingsAvailabilityRule: "prior-public-holdings",
  historySha256: sha256(history), earlierReservationEndDates: Object.fromEntries(active.map(([name, { through }]) => [name, through])),
  filings, marketArchive,
}, null, 2));
