import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { issuerNameKey } from "./valuation-research-pilot.ts";
import { confirmedShareClasses, readProspectiveFundRosters } from "./valuation-research-prospective-universe-screen.ts";
import { replayProspectiveFundSources } from "./valuation-research-prospective-fund-sources.ts";
import { captureIdentitySources, identitySourceDirectory, identitySourceReceipt,
  type IdentitySourceDelivery } from "./valuation-research-prospective-identity-sources.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { isDate } from "./valuation-research-time.ts";

type Edgardirectory = [number, string, string, string | null];
type IndexFiling = { accession: string; cik: string; form: "10-K" | "10-Q"; filed: string; name: string; source: string };

const [sources, intakeOutput, capture, fundArchive] = process.argv.slice(2);
assert.ok(sources && intakeOutput && capture && (fundArchive ? capture === "collect" || capture === "replay" :
  capture === "collect" || Number.isFinite(Date.parse(capture))),
  "Supply the public source folder, a new identity ledger path, and collect or the saved source observation timestamp. " +
  "A quarterly fund archive accepts collect or replay.");

const plans = readFileSync("research/valuation/prospective-registration.json");
const quarterly = fundArchive ? await replayProspectiveFundSources(fundArchive) : null;
if (quarterly) assert.equal(quarterly.receipt.mode, "collect", "A retrospective fund archive cannot seed live issuer preparation.");
const decisionClose = quarterly?.receipt.decisionClose ?? JSON.parse(plans.toString("utf8")).schedule.firstFormationClose as string;
const directorySource = { file: "sec-company-tickers-exchange.json", url: "https://www.sec.gov/files/company_tickers_exchange.json" };
const reportDate = quarterly?.receipt.reportDate ?? "2026-09-30";
const indexSources = [reportDate, decisionClose].map((date) => {
  const year = date.slice(0, 4);
  const quarter = Math.ceil(Number(date.slice(5, 7)) / 3);
  return { file: `${year}q${quarter}-master.gz`, url: `https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${quarter}/master.gz` };
});
const sourceDirectory = capture === "collect"
  ? await captureIdentitySources(sources, decisionClose, [directorySource, ...indexSources], async ({ file, url }) => {
    const response = await fetch(url, {
      headers: { "User-Agent": process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`SEC identity source returned HTTP ${response.status} for ${file}.`);
    return Buffer.from(await response.arrayBuffer());
  }) : identitySourceDirectory(sources);
const captureFile = join(sourceDirectory, identitySourceReceipt);
const deliveryBytes = existsSync(captureFile) ? readFileSync(captureFile) : null;
const delivery = deliveryBytes ? JSON.parse(deliveryBytes.toString("utf8")) as IdentitySourceDelivery : null;
assert.ok((!quarterly && capture !== "collect") || delivery, "Identity acquisition did not retain a source receipt.");
const snapshotClock = new Date(capture === "collect" || capture === "replay" ? delivery!.observedAt : capture).toISOString();
const observationDate = exchangeDate(Date.parse(snapshotClock));
assert.ok(Date.parse(snapshotClock) < Date.parse(decisionClose), "The preparation evidence must precede the decision close.");
if (quarterly) assert.ok(Date.parse(quarterly.receipt.observedAt) <= Date.parse(snapshotClock),
  "The public fund archive must exist by the issuer source observation.");
if (delivery) {
  assert.equal(delivery.observedAt, snapshotClock);
  for (const { file, url } of [directorySource, ...indexSources]) {
    assert.deepEqual(delivery.sources[file], { source: url, sha256: sha256(readFileSync(join(sourceDirectory, file))) });
  }
}

const funds = quarterly?.funds ?? readProspectiveFundRosters(sources, snapshotClock);
const directoryBytes = readFileSync(join(sourceDirectory, directorySource.file));
const directory = JSON.parse(directoryBytes.toString("utf8")) as { fields: string[]; data: Edgardirectory[] };
assert.deepEqual(directory.fields, ["cik", "name", "ticker", "exchange"]);
const tickerKey = (ticker: string) => ticker.trim().toUpperCase().replace(/[. ]+/g, "-");
const byTicker = Map.groupBy(directory.data, ([, , ticker]) => tickerKey(ticker));

const byIssuer = new Map<string, IndexFiling[]>();
const indices = indexSources.map(({ file, url }) => {
  const bytes = readFileSync(join(sourceDirectory, file));
  const text = gunzipSync(bytes).toString("latin1");
  const split = text.indexOf("CIK|Company Name|Form Type|Date Filed|Filename");
  assert.ok(split > 0, file);
  const release = text.slice(0, split).match(/Last Data Received:\s+([^\r\n]+)/)?.[1];
  const lastDate = new Date(release + " UTC").toISOString().slice(0, 10);
  assert.ok(lastDate <= observationDate, "The index extends beyond the source observation date.");
  const seen = new Set<string>();
  for (const line of text.slice(split).split(/\r?\n/).slice(2)) {
    const [number, name, form, filed, archive] = line.split("|");
    if (form !== "10-K" && form !== "10-Q") continue;
    assert.ok(/^\d{1,10}$/.test(number) && name && isDate(filed) && filed <= observationDate, file);
    const matches = archive.match(/^edgar\/data\/(\d+)\/(\d{10}-\d{2}-\d{6})\.txt$/);
    assert.ok(matches && Number(matches[1]) === Number(number), archive);
    const cik = number.padStart(10, "0");
    const entry = `${cik}/${matches[2]}`;
    assert.ok(!seen.has(entry), archive);
    seen.add(entry);
    const filing = { cik, name, form, filed, accession: matches[2], source: "https://www.sec.gov/Archives/" + archive } as const;
    const history = byIssuer.get(cik);
    if (history) history.push(filing);
    else byIssuer.set(cik, [filing]);
  }
  return { file, url, sha256: sha256(bytes), lastDate, periodicFilings: seen.size };
});
for (const filings of byIssuer.values()) {
  filings.sort((left, right) => right.filed.localeCompare(left.filed) || right.accession.localeCompare(left.accession));
}

const listedExchanges = new Set(["NYSE", "NASDAQ"]);
const largeCap = quarterly?.largeCapFundSources;
const planned = [
  { size: "mid", primary: funds[2], peer: funds[3] },
  { size: "small", primary: funds[0], peer: funds[1] },
  ...(largeCap ? [{ size: "large" as const, primary: largeCap.funds[0], peer: largeCap.funds[1] }] : []),
] as const;
const candidates = planned.flatMap(({ size, primary, peer }) => {
  const paired = size === "large" ? largeCap!.matchedClasses : confirmedShareClasses(primary, peer);
  const corroborated = new Set(paired.map(({ securityId }) => securityId));
  const peerClasses = new Map(peer.roster.rows.map((row) => [row.securityId, row]));
  return primary.roster.rows.map((row) => {
    const { securityId, cusip, name, fundWeightPct } = row;
    const primaryTicker = primary.filedTickers.get(securityId);
    const peerTicker = size === "large" ? peer.filedTickers.get(securityId) : undefined;
    const sponsor = size === "large" && cusip && !primaryTicker && !peerTicker ? largeCap!.crosswalk.holdings[cusip] : undefined;
    const ticker = primaryTicker ?? peerTicker ?? sponsor?.ticker ?? null;
    const peerName = peerClasses.get(securityId)?.name ?? null;
    const tickerMatches = ticker ? byTicker.get(tickerKey(ticker)) ?? [] : [];
    const directoryMatches = tickerMatches.filter(([, , , exchange]) => exchange && listedExchanges.has(exchange.toUpperCase()));
    const issuer = directoryMatches.length === 1 ? directoryMatches[0] : null;
    const cik = issuer ? String(issuer[0]).padStart(10, "0") : null;
    const originalFilings = cik ? byIssuer.get(cik) ?? [] : [];
    const names = new Set([name, ...(peerName ? [peerName] : [])].map(issuerNameKey));
    const matchingName = issuer && (names.has(issuerNameKey(issuer[1])) ||
      originalFilings.some((filing) => names.has(issuerNameKey(filing.name))));
    const latest = originalFilings[0] ?? null;
    let disposition = "catalog-candidate";
    if (!corroborated.has(securityId)) disposition = "share-class-not-corroborated";
    else if (primaryTicker && peerTicker && tickerKey(primaryTicker) !== tickerKey(peerTicker)) disposition = "filed-ticker-conflict";
    else if (!ticker || !tickerMatches.length) disposition = "ticker-not-in-sec-directory";
    else if (!issuer) disposition = directoryMatches.length ? "ambiguous-sec-listing" : "unsupported-exchange";
    else if (!matchingName) disposition = "issuer-name-not-corroborated";
    else if (!latest) disposition = "no-recent-periodic-index-entry";
    return {
      size, fund: primary.metadata.ticker, securityId, cusip, name, peerName,
      ticker: size === "large" && issuer ? issuer[2] : ticker, fundWeightPct,
      cik, exchange: issuer?.[3]?.toUpperCase() ?? null, secName: issuer?.[1] ?? null, latest, disposition,
      ...(sponsor ? { sponsorHoldingRow: sponsor.sourceRow } : {}),
    };
  });
});
const byClass = Map.groupBy(candidates, ({ securityId }) => securityId);
assert.ok(largeCap || byClass.size === candidates.length);
const ledger = [...byClass.values()].map((rows) => {
  const eligible = rows.filter(({ disposition }) => disposition === "catalog-candidate");
  const retained = eligible[0] ?? rows[0];
  const subjects = new Set(eligible.map(({ cik, ticker, exchange }) => `${cik}/${tickerKey(ticker!)}/${exchange}`));
  if (subjects.size > 1) retained.disposition = "conflicting-share-class-listing";
  return rows.length === 1 ? retained : { ...retained, additionalFundMemberships: rows.filter((row) => row !== retained)
    .map(({ fund, size, fundWeightPct, disposition }) => ({ fund, size, fundWeightPct, disposition })) };
});
if (largeCap) {
  const byListing = Map.groupBy(ledger.filter(({ disposition }) => disposition === "catalog-candidate"),
    ({ ticker, exchange }) => `${exchange}/${tickerKey(ticker!)}`);
  for (const rows of byListing.values()) {
    if (rows.length > 1) {
      for (const row of rows) row.disposition = "ambiguous-listed-share-class";
    }
  }
}
const raw = Buffer.from(JSON.stringify(ledger, null, 2) + "\n");
writeFileSync(intakeOutput, raw, { flag: "wx" });
const summaries = Object.fromEntries(planned.map(({ size }) => {
  const rows = candidates.filter((row) => row.size === size);
  const ready = ledger.filter((row) => row.size === size && row.disposition === "catalog-candidate");
  return [size, {
    primaryEquityPositions: rows.length, candidatesWithDatedIndexEntries: ready.length,
    distinctCandidateIssuers: new Set(ready.map(({ cik }) => cik)).size,
    disposition: Object.fromEntries([...Map.groupBy(rows, ({ disposition }) => disposition)]
      .sort(([left], [right]) => left.localeCompare(right)).map(([label, items]) => [label, items.length])),
    ...(largeCap ? { retainedPositions: ledger.filter((row) => row.size === size).length } : {}),
  }];
}));
console.log(JSON.stringify({
  schemaVersion: 1, scope: quarterly ? "Outcome-blind quarterly public universe intake." :
    "Outcome-blind public universe intake ahead of the first registered decision.",
  observedAt: snapshotClock, decisionClose, registrationSha256: sha256(plans), ledgerSha256: sha256(raw),
  ...(quarterly ? { quarter: quarterly.receipt.quarter, fundReportDate: reportDate, fundSourceReceiptSha256: quarterly.sha256 } : {}),
  ...(quarterly?.receipt.largeCap ? { largeCap: quarterly.receipt.largeCap } : {}),
  ...(deliveryBytes ? { sourceDeliverySha256: sha256(deliveryBytes) } : {}),
  funds: funds.map(({ metadata }) => metadata), indices,
  companyDirectory: {
    url: directorySource.url, sha256: sha256(directoryBytes), rows: directory.data.length,
  },
  summaries, limit: "Index filing dates locate originals. Exact SEC acceptance, scope, issuer shares and decision quotes require later verification.",
}, null, 2));
