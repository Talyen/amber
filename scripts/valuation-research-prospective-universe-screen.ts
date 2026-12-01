import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readNportValuations } from "./valuation-research-roster.ts";

const reportDate = "2026-09-30";
const registrationBytes = readFileSync("research/valuation/prospective-registration.json");
const registration = JSON.parse(registrationBytes.toString("utf8"));
const firstDecision = registration.schedule.firstFormationClose as string;
const funds = [
  { ticker: "IJR", cik: "1100663", accession: "0000940400-26-047638", series: "S000004313", acceptedAt: "2026-11-25T20:37:46Z" },
  { ticker: "SPSM", cik: "1064642", accession: "0001410368-26-123643", series: "S000041317", acceptedAt: "2026-11-25T17:35:29Z" },
  { ticker: "IJH", cik: "1100663", accession: "0000940400-26-047659", series: "S000004307", acceptedAt: "2026-11-25T20:38:04Z" },
  { ticker: "MDY", cik: "936958", accession: "0000940400-26-047939", series: null, acceptedAt: "2026-11-25T21:38:39Z" },
];
export function readProspectiveFundRosters(sources: string, observedAt: string) {
  return funds.map((fund) => {
    const ticker = fund.ticker.toLowerCase();
    const xmlBytes = readFileSync(join(sources, `${ticker}-september.xml`));
    const indexBytes = readFileSync(join(sources, `${ticker}-index.html`));
    const directory = `https://www.sec.gov/Archives/edgar/data/${fund.cik}/${fund.accession.replaceAll("-", "")}/`;
    const index = indexBytes.toString("utf8");
    const accepted = index.match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1];
    assert.equal(new Date(accepted?.replace(" ", "T") + "-05:00").toISOString(), new Date(fund.acceptedAt).toISOString());
    assert.ok(Date.parse(fund.acceptedAt) < Date.parse(observedAt) && Date.parse(fund.acceptedAt) < Date.parse(firstDecision));
    assert.ok(index.includes(new URL("primary_doc.xml", directory).pathname));
    const xml = xmlBytes.toString("utf8");
    assert.ok(xml.includes(`<regCik>${fund.cik.padStart(10, "0")}</regCik>`));
    if (fund.series) assert.ok(xml.includes(`<seriesId>${fund.series}</seriesId>`));
    const data = readProspectiveEquityRoster(xml);
    assert.equal(data.excludedUnlistedZeroValueClaims, fund.ticker === "SPSM" ? 1 : 0);
    assert.equal(data.roster.period, reportDate);
    return { ...data, metadata: { ...fund, directory, filingSha256: sha256(xmlBytes), indexSha256: sha256(indexBytes),
      allHoldings: data.roster.originalHoldings + data.excludedUnlistedZeroValueClaims,
      longEquityClasses: data.roster.rows.length, excludedUnlistedZeroValueClaims: data.excludedUnlistedZeroValueClaims } };
  });
}

type Fund = ReturnType<typeof readProspectiveFundRosters>[number];

export function readProspectiveEquityRoster(xml: string) {
  // The peer schedule carries an unlisted trust claim at a zero Level 3 mark.
  const privateClaims = xml.match(/<invstOrSec>\s*<name>FERROGLOBE REP \+ WRNTY INS TRU<\/name>[\s\S]*?<\/invstOrSec>/g) ?? [];
  for (const row of privateClaims) {
    assert.match(row, /<cusip>000000000<\/cusip>/);
    assert.match(row, /<valUSD>0(?:\.0+)?<\/valUSD>/);
    assert.match(row, /<fairValLevel>3<\/fairValLevel>/);
    assert.ok(!row.includes("<isin") && !row.includes("<ticker"));
    xml = xml.replace(row, "");
  }
  return { ...readNportValuations(xml, { equitiesOnly: true }), excludedUnlistedZeroValueClaims: privateClaims.length };
}

export function confirmedShareClasses(primary: Pick<Fund, "roster">, peer: Pick<Fund, "roster">) {
  const byClass = new Map(peer.roster.rows.map((holding) => [holding.securityId, holding]));
  return primary.roster.rows.filter(({ securityId, cusip }) => cusip && byClass.get(securityId)?.cusip === cusip);
}

function compare(primary: Fund, peer: Fund, productTickers: ReadonlySet<string>) {
  const confirmed = confirmedShareClasses(primary, peer);
  const tickerInventory = confirmed.flatMap(({ securityId }) => primary.filedTickers.get(securityId) ?? []);
  return {
    primary: primary.metadata.ticker, peer: peer.metadata.ticker, corroboratedClasses: confirmed.length,
    corroboratedWithFiledTicker: tickerInventory.length,
    corroboratedTickerMatchesInProduct: tickerInventory.filter((ticker) => productTickers.has(ticker)).length,
  };
}

if (import.meta.main) {
  const [sources, objects] = process.argv.slice(2);
  assert.ok(sources && objects, "Supply the private September filing directory and the archived Snapshot 0 objects.");
  const snapshotManifest = readFileSync("research/valuation/snapshots/snapshot-0/manifest.json");
  const snapshot = JSON.parse(snapshotManifest.toString("utf8"));
  const snapshotBytes = readFileSync(join(objects, snapshot.inputs.sha256));
  assert.equal(sha256(snapshotBytes), snapshot.inputs.sha256);
  const companies = (JSON.parse(snapshotBytes.toString("utf8")) as {
    companies: { ticker: string; cik: string; marketCap: number }[];
  }).companies;
  const productTickers = new Set(companies.map(({ ticker }) => ticker));
  const productSize = { large: 0, mid: 0, small: 0, unknown: 0 };
  const { largeMinimumMarketCapUsdMillions, midMinimumMarketCapUsdMillions } = registration.formation.executionPolicy;
  for (const { marketCap } of companies) {
    const group = !Number.isFinite(marketCap) || marketCap <= 0 ? "unknown" :
      marketCap >= largeMinimumMarketCapUsdMillions ? "large" :
        marketCap >= midMinimumMarketCapUsdMillions ? "mid" : "small";
    productSize[group]++;
  }
  const parsed = readProspectiveFundRosters(sources, snapshot.createdAt);
  console.log(JSON.stringify({
    schemaVersion: 1, purpose: "Public roster availability before the first registered live product formation.",
    reportDate, firstDecision, registrationSha256: sha256(registrationBytes),
    productSnapshot: { observedAt: snapshot.createdAt, manifestSha256: sha256(snapshotManifest),
      inputsSha256: snapshot.inputs.sha256, securities: companies.length, byRegisteredCapitalization: productSize },
    funds: parsed.map(({ metadata }) => metadata),
    midCap: compare(parsed[2], parsed[3], productTickers), smallCap: compare(parsed[0], parsed[1], productTickers),
    scope: "Filed fund share classes and ticker overlap only. Forecasts require dated issuer identity, exact formation quotes and reconciled filing inputs.",
  }, null, 2));
}
