import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { filingIdentity, fileHash, issuerNameKey } from "./valuation-research-pilot.ts";
import { readNportValuations } from "./valuation-research-roster.ts";
import { flowTags, readSecFinancialFacts, readSecSubmissions, reportedMonth } from "./valuation-research-sec.ts";

type ForecastIdentity = { issuerId: string | null; ticker: string | null };
type Close = { close: string; venue: string };
type MarketRow = { act_symbol: string; date: string; close: string; volume: string };

const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
const june = "2023-06-30";
const september = "2023-09-30";
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const minimumNotional = 1_000_000;
const [inputs, objects, output, mode] = process.argv.slice(2);
assert.ok(inputs && objects && output && (!mode || mode === "--verify-prices"),
  "Supply the private input directory, object store, new ledger path and optional --verify-prices.");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const fundSources = [
  { fund: "IJR", reportDate: june, cik: "1100663", series: "S000004313", accession: "0001752724-23-188406",
    acceptedAt: "2023-08-24T15:55:56Z" },
  { fund: "SPSM", reportDate: june, cik: "1064642", series: "S000041317", accession: "0001752724-23-196438",
    acceptedAt: "2023-08-28T20:32:02Z" },
  { fund: "IJR", reportDate: september, cik: "1100663", series: "S000004313", accession: "0001752724-23-263514",
    acceptedAt: "2023-11-22T18:17:11Z" },
  { fund: "SPSM", reportDate: september, cik: "1064642", series: "S000041317", accession: "0001752724-23-267579",
    acceptedAt: "2023-11-27T22:32:39Z" },
];

function readFund(source: typeof fundSources[number]) {
  const { fund, reportDate, cik, series, accession, acceptedAt } = source;
  const key = fund.toLowerCase() + (reportDate === june ? "-june" : "-sept");
  const filing = readFileSync(join(inputs, key + ".xml"));
  const directory = `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replaceAll("-", "")}/`;
  let xml = filing.toString("utf8");
  assert.ok(xml.includes(`<regCik>${cik.padStart(10, "0")}</regCik>`) && xml.includes(`<seriesId>${series}</seriesId>`));
  const index = readFileSync(join(inputs, key + "-index.html"));
  const indexText = index.toString("utf8");
  const acceptance = indexText.match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1];
  const easternOffset = reportDate === june ? "-04:00" : "-05:00";
  assert.equal(new Date(acceptance?.replace(" ", "T") + easternOffset).toISOString(), new Date(acceptedAt).toISOString());
  assert.equal(acceptedAt < decision.closeAt, reportDate === june);
  assert.ok(indexText.includes(new URL("primary_doc.xml", directory).pathname));

  // Both peer reports include one unlisted trust claim with a zero mark and only a fund-internal ID.
  const peerTrust = xml.match(/<invstOrSec>\s*<name>FERROGLOBE REP \+ WRNTY INS TRU<\/name>[\s\S]*?<\/invstOrSec>/g) ?? [];
  assert.equal(peerTrust.length, fund === "SPSM" ? 1 : 0);
  for (const lot of peerTrust) {
    assert.match(lot, /<cusip>000000000<\/cusip>/);
    assert.match(lot, /<valUSD>0\.0+<\/valUSD>/);
    assert.match(lot, /<fairValLevel>3<\/fairValLevel>/);
    assert.ok(!lot.includes("<isin") && !lot.includes("<ticker"));
    xml = xml.replace(lot, "");
  }
  const parsed = readNportValuations(xml, { equitiesOnly: true });
  assert.equal(parsed.roster.period, reportDate);
  return { ...parsed, byId: new Map(parsed.roster.rows.map((row) => [row.securityId, row])),
    source: { ...source, directory, xmlSha256: hash(filing), indexSha256: hash(index),
      originalHoldings: parsed.roster.originalHoldings + peerTrust.length,
      identifiedLongEquityClasses: parsed.roster.rows.length, excludedUnlistedZeroValueClaims: peerTrust.length } };
}

const [primaryJune, peerJune, primarySeptember, peerSeptember] = fundSources.map(readFund);
function sameClass(fund: typeof primaryJune, security: { securityId: string; cusip: string | null }) {
  return Boolean(security.cusip && fund.byId.get(security.securityId)?.cusip === security.cusip);
}

function readRegistry(path: string) {
  const bytes = readFileSync(join("research/valuation", path));
  return { data: JSON.parse(bytes.toString("utf8")), sha256: hash(bytes) };
}

function pinnedBytes(sha256: string) {
  assert.match(sha256, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(objects, sha256));
  assert.equal(hash(bytes), sha256);
  return bytes;
}

const history = readRegistry("issuer-period-receipt.json");
const floor = readRegistry("formation-floor-receipt.json");
const midCap = readRegistry("cohorts/mdy-2023q3/three-year-registration.json");
const exposure = JSON.parse(gunzipSync(pinnedBytes(history.data.fullIndex.sha256)).toString("utf8")) as {
  panels: { rows: { issuer: string | null; reportedTicker: string }[] }[];
};
const forecastObjects = [
  ...(floor.data.formations as { scoreSha256: string }[]).map(({ scoreSha256 }) =>
    (JSON.parse(pinnedBytes(scoreSha256).toString("utf8")) as { forecastSha256: string }).forecastSha256),
  midCap.data.forecastSha256 as string,
];
const knownIssuers = new Set<string>();
const knownTickers = new Set<string>();
const priorIdentities: ForecastIdentity[] = exposure.panels.flatMap(({ rows }) =>
  rows.map(({ issuer, reportedTicker }) => ({ issuerId: issuer, ticker: reportedTicker })));
for (const sha256 of forecastObjects) {
  const { rows } = JSON.parse(pinnedBytes(sha256).toString("utf8")) as { rows: ForecastIdentity[] };
  priorIdentities.push(...rows);
}
for (const { issuerId, ticker } of priorIdentities) {
  if (issuerId) knownIssuers.add(issuerId);
  if (ticker) knownTickers.add(ticker.toUpperCase());
}

const statementArchive = join(inputs, "sec-financial-2023q3.zip");
const submissions = await readSecSubmissions([statementArchive], decision, true);
const filingNames = filingIdentity([...submissions.values()], decision);
const exchange = JSON.parse(execFileSync("python3", ["-c", `
import json, runpy, sys
extract = runpy.run_path("scripts/valuation-research-cta-price-screen.py")["primary_participant_closes"]
print(json.dumps(extract(sys.argv[1], sys.argv[2])))
`, join(inputs, "20230929.csv.gz"), decision.date], { maxBuffer: 4 * 1024 * 1024 }).toString("utf8")) as {
  session: string; bytes: number; sourceSha256: string; quotes: Record<string, Close>;
};
assert.equal(exchange.session, decision.date);
assert.equal(exchange.bytes, 34_351_875);

const roster = primaryJune.roster.rows.map((row) => {
  const ticker = primaryJune.filedTickers.get(row.securityId) ?? null;
  const corroborated = sameClass(peerJune, row);
  const matches = filingNames.get(issuerNameKey(row.name));
  const filing = matches?.size === 1 ? [...matches.values()][0] : null;
  const route = filing ? classifyDatedValuationBusiness({ sector: "", sic: filing.sic }).route : null;
  let disposition = "candidate";
  if (!filing) disposition = matches?.size ? "ambiguous-issuer" : "unmatched-issuer";
  else if (filing.incorporationCountry !== "US") disposition = "domicile-not-verified-us";
  else if (route !== "operating") disposition = "preliminary-non-operating-route";
  else if (knownIssuers.has(filing.cik)) disposition = "known-issuer";
  else if (!corroborated || !ticker) disposition = "no-corroborated-share-class-and-ticker";
  else if (knownTickers.has(ticker)) disposition = "previously-seen-ticker";
  const primaryMark = ticker && sameClass(primarySeptember, row) && primarySeptember.filedTickers.get(row.securityId) === ticker
    ? primarySeptember.levelOneUsdMarks.get(row.securityId) ?? null : null;
  const peerMark = sameClass(peerSeptember, row) ? peerSeptember.levelOneUsdMarks.get(row.securityId) ?? null : null;
  return {
    securityId: row.securityId, name: row.name, ticker, fundWeightPct: row.fundWeightPct,
    filing: filing ? { issuerId: filing.cik, accession: filing.accession, acceptedAt: filing.acceptedAt,
      periodEnd: filing.periodEnd, sic: filing.sic, country: filing.incorporationCountry } : null,
    corroborated, route, disposition, priceLead: ticker && corroborated ? exchange.quotes[ticker] ?? null : null,
    primaryMark, peerMark,
  };
});

const candidates = roster.filter(({ disposition }) => disposition === "candidate");
const symbols = candidates.map(({ ticker }) => ticker!).sort();
assert.equal(new Set(symbols).size, symbols.length);
const marketFiles: { file: string; sha256: string }[] = [];
const market = new Map<string, MarketRow>();
if (mode === "--verify-prices") {
  for (let start = 0; start < symbols.length; start += 20) {
    const group = symbols.slice(start, start + 20);
    assert.ok(group.every((symbol) => /^[A-Z0-9.-]+$/.test(symbol)));
    const keys = group.map((symbol) => "'" + symbol + "'").join(",");
    const query = `SELECT act_symbol,date,close,volume FROM ohlcv AS OF '${revision}' WHERE act_symbol IN (${keys}) ` +
      `AND date='${decision.date}' AND volume>0 ORDER BY act_symbol,date LIMIT 500`;
    const file = `decisions-${start / 20 + 1}.json`;
    const bytes = readFileSync(join(inputs, "all-candidate-market", file));
    const batch = JSON.parse(bytes.toString("utf8"));
    assert.equal(batch.query_execution_status, "Success");
    assert.equal(batch.repository_owner, "post-no-preference");
    assert.equal(batch.repository_name, "stocks");
    assert.equal(batch.sql_query, query);
    assert.ok(batch.rows.length <= group.length);
    for (const row of batch.rows as MarketRow[]) {
      assert.ok(group.includes(row.act_symbol) && row.date === decision.date && Number.isFinite(Number(row.close)) &&
        Number.isFinite(Number(row.volume)) && Number(row.close) > 0 && Number(row.volume) > 0 && !market.has(row.act_symbol));
      market.set(row.act_symbol, row);
    }
    marketFiles.push({ file, sha256: hash(bytes) });
  }
}

function verifyPrice(row: typeof candidates[number]) {
  const marketRow = market.get(row.ticker!);
  if (!mode) return { status: "pending-market-check" } as const;
  if (!marketRow) return { status: "no-positive-volume-market-close" } as const;
  const close = Number(marketRow.close);
  const volume = Number(marketRow.volume);
  const matches = (mark: number) => Math.abs(mark - close) <= 0.005000001;
  if (row.priceLead && !matches(Number(row.priceLead.close))) return { status: "cta-and-market-disagree" } as const;
  if ([row.primaryMark, row.peerMark].some((mark) => mark !== null && !matches(mark))) {
    return { status: "fund-and-market-disagree" } as const;
  }
  if (!row.priceLead && (row.primaryMark === null || row.peerMark === null)) {
    return { status: "missing-independent-close" } as const;
  }
  if (close * volume < minimumNotional) return { status: "below-liquidity-floor" } as const;
  return { status: "verified", close, volume, venue: row.priceLead?.venue ?? null,
    source: row.priceLead ? "cta-and-market" : "two-marks-and-market" } as const;
}

const issuerIds = new Set(candidates.map(({ filing }) => filing!.issuerId));
const facts = await readSecFinancialFacts([statementArchive], submissions, issuerIds, "2023-01-01");
const candidateEvidence = new Map(candidates.map((row) => {
  const { issuerId, accession, periodEnd } = row.filing!;
  const available = facts.get(issuerId)?.filter((fact) => fact.accession === accession &&
    fact.quarters > 0 && fact.monthEnd.startsWith(reportedMonth(periodEnd))) ?? [];
  const has = (tags: readonly string[], unit: "USD" | "shares") =>
    available.some((fact) => tags.includes(fact.tag) && fact.unit === unit);
  const coreTags = {
    revenue: has(flowTags.revenue, "USD"), operatingCash: has(flowTags.operatingCashFlow, "USD"),
    capex: has(flowTags.capex, "USD"), stockCompensation: has(flowTags.sbc, "USD"),
    dilutedShares: has(flowTags.dilutedShares, "shares"),
  };
  return [row.securityId, { price: verifyPrice(row), coreTags }];
}));
const ledger = roster.map((row) => ({ ...row, evidence: candidateEvidence.get(row.securityId) ?? null }));
const ledgerBytes = Buffer.from(JSON.stringify(ledger, null, 2) + "\n");
writeFileSync(output, ledgerBytes, { flag: "wx" });

const verified = ledger.filter(({ evidence }) => evidence?.price.status === "verified");
const verifiedAndTagged = verified.filter(({ evidence }) => Object.values(evidence!.coreTags).every(Boolean));
const countBy = <T,>(rows: T[], key: (row: T) => string) =>
  Object.fromEntries([...Map.groupBy(rows, key)].sort(([left], [right]) => left.localeCompare(right))
    .map(([label, items]) => [label, items.length]));
console.log(JSON.stringify({
  schemaVersion: 1, scope: "Outcome-blind retrospective small-cap intake in a previously studied era.",
  decision, holdingsAvailability: "June IJR holdings public before the decision. June SPSM confirms share classes.",
  closeVerification: "September holdings only corroborate the Friday quote. Verify venue from the original cover when CTA does not supply it.",
  coreTagScope: "Original formation accession and filing period only. Annual histories and matched fiscal durations remain unverified.",
  sourceHashes: {
    ledger: hash(ledgerBytes), statementArchive: await fileHash(statementArchive), ctaSummary: exchange.sourceSha256,
    historicalIssuerPeriodReceipt: history.sha256, historicalExposureObject: history.data.fullIndex.sha256,
    operatingFormationFloor: floor.sha256, midCapRegistration: midCap.sha256, priorForecastObjects: forecastObjects,
  },
  funds: [primaryJune, peerJune, primarySeptember, peerSeptember].map(({ source }) => source),
  market: { revision, minimumNotional, files: marketFiles },
  coverage: {
    primaryFundHoldings: primaryJune.source.originalHoldings, primaryLongEquityClasses: roster.length,
    excludedPrimaryNonEquity: primaryJune.source.originalHoldings - roster.length,
    corroboratedJuneClasses: roster.filter(({ corroborated }) => corroborated).length,
    linkedPositions: roster.filter(({ filing }) => filing !== null).length,
    candidateSecurities: candidates.length, candidateIssuers: issuerIds.size,
    candidateCtaLeads: candidates.filter(({ priceLead }) => priceLead !== null).length,
    verifiedPriceIssuers: new Set(verified.map(({ filing }) => filing!.issuerId)).size,
    verifiedPriceWithAllFiveCoreTagsIssuers: new Set(verifiedAndTagged.map(({ filing }) => filing!.issuerId)).size,
    disposition: countBy(roster, ({ disposition }) => disposition),
    candidatePriceStatus: countBy([...candidateEvidence.values()], ({ price }) => price.status),
    verifiedPriceSources: countBy(verified, ({ evidence }) =>
      evidence!.price.status === "verified" ? evidence!.price.source : "unverified"),
  },
}, null, 2));
