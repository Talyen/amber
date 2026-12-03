import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { filingIdentity, fileHash, issuerNameKey } from "./valuation-research-pilot.ts";
import { readNportValuations } from "./valuation-research-roster.ts";
import {
  datedResearchBusinessFacts, flowTags, readSecFinancialFacts, readSecSubmissions, reconstructSecFinancials, reportedMonth, tsv,
} from "./valuation-research-sec.ts";

const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
const holdingsDate = "2023-06-30";
const rosterSources = [
  { fund: "MDY", accession: "0001752724-23-188317", cik: "936958", acceptedAt: "2023-08-24T15:49:17Z" },
  { fund: "IJH", accession: "0001752724-23-188398", cik: "1100663", acceptedAt: "2023-08-24T15:55:50Z" },
];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const researchRoot = "research/valuation";

const [inputs, objects, rosterOutput, compactManifest, originalFilingPlan] = process.argv.slice(2);
if (!inputs || !objects || !rosterOutput) {
  throw new Error("Supply the source directory, private object archive, roster output path, and optionally the compact SEC manifest.");
}

function readRegistry(path: string) {
  const bytes = readFileSync(join(researchRoot, path));
  return { data: JSON.parse(bytes.toString("utf8")), sha256: hash(bytes) };
}

function pinnedBytes(sha256: string) {
  assert.match(sha256, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(objects, sha256));
  assert.equal(hash(bytes), sha256);
  return bytes;
}

function fundInputs({ fund, accession, cik, acceptedAt }: typeof rosterSources[number]) {
  const key = fund.toLowerCase();
  const filing = readFileSync(join(inputs, key + ".xml"));
  const index = readFileSync(join(inputs, key + "-index.htm"));
  const indexText = index.toString("utf8");
  const filedAcceptance = indexText.match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1];
  assert.equal(new Date(filedAcceptance?.replace(" ", "T") + "-04:00").toISOString(), new Date(acceptedAt).toISOString());
  const sourcePath = `/Archives/edgar/data/${cik}/${accession.replaceAll("-", "")}/`;
  assert.ok(acceptedAt < decision.closeAt && indexText.includes(sourcePath + "primary_doc.xml"));
  assert.ok(filing.includes(`<regCik>${cik.padStart(10, "0")}</regCik>`));
  const data = readNportValuations(filing.toString("utf8"), { equitiesOnly: true });
  assert.equal(data.roster.period, holdingsDate);
  return { ...data, source: {
    fund, accession, acceptedAt, xmlSha256: hash(filing), indexSha256: hash(index),
    secDirectory: "https://www.sec.gov" + sourcePath,
    originalHoldings: data.roster.originalHoldings, equityPositions: data.roster.rows.length,
  } };
}

const [mdy, ijh] = rosterSources.map(fundInputs);
assert.equal(mdy.roster.originalHoldings, 401);
assert.equal(ijh.roster.originalHoldings, 407);
const peer = new Map(ijh.roster.rows.map((row) => [row.securityId, row]));

const history = readRegistry("issuer-period-receipt.json");
const floor = readRegistry("formation-floor-receipt.json");
const exposure = JSON.parse(gunzipSync(pinnedBytes(history.data.fullIndex.sha256)).toString("utf8")) as {
  panels: { rows: { issuer: string | null; reportedTicker: string }[] }[];
};
const earlierRows = exposure.panels.flatMap(({ rows }) => rows);
const knownIssuers = new Set(earlierRows.flatMap(({ issuer }) => issuer ?? []));
const knownTickers = new Set(earlierRows.map(({ reportedTicker }) => reportedTicker.toUpperCase()));
const formations = (floor.data.formations as { scoreSha256: string }[]).map(({ scoreSha256 }) => {
  const { forecastSha256 } = JSON.parse(pinnedBytes(scoreSha256).toString("utf8")) as { forecastSha256: string };
  const forecasts = JSON.parse(pinnedBytes(forecastSha256).toString("utf8")) as { rows: { issuerId: string | null; ticker: string }[] };
  for (const row of forecasts.rows) {
    if (row.issuerId) knownIssuers.add(row.issuerId);
    if (row.ticker) knownTickers.add(row.ticker.toUpperCase());
  }
  return forecastSha256;
});

const statementHeaders = join(inputs, "sec-financial-2023q3.zip");
const submissions = await readSecSubmissions([statementHeaders], decision, true);
const byName = filingIdentity([...submissions.values()], decision);
const exchange = JSON.parse(execFileSync("python3", ["-c", `
import json, runpy, sys
extract = runpy.run_path("scripts/valuation-research-cta-price-screen.py")["primary_participant_closes"]
print(json.dumps(extract(sys.argv[1], sys.argv[2])))
`, join(inputs, "20230929.csv.gz"), decision.date], { maxBuffer: 4 * 1024 * 1024 }).toString("utf8")) as {
  session: string; bytes: number; sourceSha256: string; quotes: Record<string, { venue: string; close: string }>;
};
assert.equal(exchange.session, decision.date);
assert.equal(exchange.bytes, 34_351_875);

const roster = mdy.roster.rows.map((row) => {
  const peerHolding = peer.get(row.securityId);
  const ticker = mdy.filedTickers.get(row.securityId) ?? null;
  const peerTicker = ijh.filedTickers.get(row.securityId) ?? null;
  const corroborated = Boolean(peerHolding && ticker && peerTicker === ticker && peerHolding.cusip === row.cusip);
  const matches = byName.get(issuerNameKey(row.name));
  const filing = matches?.size === 1 ? [...matches.values()][0] : null;
  const route = filing ? classifyDatedValuationBusiness({ sector: "", sic: filing.sic }).route : null;
  const issuerExposure = filing ? knownIssuers.has(filing.cik) : null;
  const tickerExposure = ticker ? knownTickers.has(ticker) : null;
  const disposition = !filing ? matches?.size ? "ambiguous-issuer" : "unmatched-issuer" :
    filing.incorporationCountry !== "US" ? "domicile-not-verified-us" :
      route !== "operating" ? "operating-route-not-verified-by-sic" :
        issuerExposure ? "known-issuer" :
          !corroborated ? "share-class-or-ticker-not-corroborated" :
            tickerExposure ? "prior-ticker-needs-identity-review" : "candidate";
  return {
    securityId: row.securityId, name: row.name, ticker, fundWeightPct: row.fundWeightPct,
    filing: filing ? {
      issuerId: filing.cik, accession: filing.accession, acceptedAt: filing.acceptedAt,
      periodEnd: filing.periodEnd, sic: filing.sic, country: filing.incorporationCountry,
    } : null,
    route, issuerExposure, tickerExposure, corroborated,
    priceLead: ticker && corroborated ? exchange.quotes[ticker] ?? null : null,
    disposition,
  };
});

const byDisposition = Object.fromEntries([...Map.groupBy(roster, ({ disposition }) => disposition)]
  .map(([status, rows]) => [status, {
    securities: rows.length,
    identifiedIssuers: new Set(rows.flatMap(({ filing }) => filing?.issuerId ?? [])).size,
    withPrimaryListingPriceLead: rows.filter(({ priceLead }) => priceLead !== null).length,
  }]).sort(([left], [right]) => String(left).localeCompare(String(right))));
const priceCandidates = roster.filter(({ disposition, filing, priceLead }) => disposition === "candidate" && filing && priceLead);
const candidateIssuers = new Set(priceCandidates.map(({ filing }) => filing!.issuerId));
const facts = await readSecFinancialFacts([statementHeaders], submissions, candidateIssuers, "2023-01-01");
const statementCoverage = priceCandidates.map(({ filing }) => {
  const { issuerId, accession, periodEnd } = filing!;
  const available = facts.get(issuerId)?.filter((fact) => fact.accession === accession &&
    fact.quarters > 0 && fact.monthEnd.startsWith(reportedMonth(periodEnd))) ?? [];
  const tagged = (group: readonly string[], unit: "USD" | "shares") =>
    available.some((fact) => group.includes(fact.tag) && fact.unit === unit);
  return {
    revenue: tagged(flowTags.revenue, "USD"),
    operatingCash: tagged(flowTags.operatingCashFlow, "USD"),
    capex: tagged(flowTags.capex, "USD"),
    stockCompensation: tagged(flowTags.sbc, "USD"),
    dilutedShares: tagged(flowTags.dilutedShares, "shares"),
  };
});

async function reviewFormationHistory(manifestPath: string) {
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as {
    cutoff: string; candidateIssuers: number;
    archives: { quarter: string; subsetSha256: string }[];
  };
  assert.equal(manifest.cutoff, decision.date);
  assert.equal(manifest.candidateIssuers, candidateIssuers.size);
  const coverPath = join(inputs, "filing-covers.json");
  const coverBytes = readFileSync(coverPath);
  const covers = JSON.parse(coverBytes.toString("utf8")) as {
    filingCovers: { accession: string; ticker: string; filedVenues?: string[]; sha256?: string; status: string }[];
  };
  const coverByAccession = new Map(covers.filingCovers.map((item) => [item.accession, item]));
  assert.equal(coverByAccession.size, candidateIssuers.size);
  for (const { accession, sha256 } of covers.filingCovers) {
    if (!sha256) continue;
    assert.match(accession, /^\d{10}-\d{2}-\d{6}$/);
    const original = gunzipSync(readFileSync(join(inputs, "filed-covers", accession + ".xml.gz")));
    assert.equal(hash(original), sha256, accession);
  }
  const expectedQuarters = Array.from({ length: 14 }, (_, index) => {
    const quarter = 4 * 2020 + 1 + index;
    return `${Math.floor(quarter / 4)}q${quarter % 4 + 1}`;
  });
  assert.deepEqual(manifest.archives.map(({ quarter }) => quarter), expectedQuarters);
  const quarterFiles = await Promise.all(manifest.archives.map(async ({ quarter, subsetSha256 }) => {
    const path = join(inputs, "compact", quarter + ".zip");
    assert.equal(await fileHash(path), subsetSha256, quarter);
    return path;
  }));
  const filings = await readSecSubmissions(quarterFiles, decision, true);
  assert.ok([...filings.values()].every(({ cik }) => candidateIssuers.has(cik)));
  const filingGroups = Map.groupBy(filings.values(), ({ cik }) => cik);
  const cashFacts = await readSecFinancialFacts(quarterFiles, filings, candidateIssuers, "2020-01-01");
  const originalAccessions = new Set<string>();
  const plannedIssuers = new Set<string>();
  let verifiedCoverRescues = 0;
  let verifiedWithExistingShares = 0;
  const reviewed = priceCandidates.map(({ filing, ticker, priceLead }) => {
    const cik = filing!.issuerId;
    const financials = reconstructSecFinancials(cashFacts.get(cik) ?? [], filingGroups.get(cik) ?? []);
    if (!financials) return "no-reconstructed-financials";
    const route = classifyDatedValuationBusiness({ sector: "", sic: financials.latest.sic,
      businessFacts: datedResearchBusinessFacts(financials) }).route;
    if (route !== "operating") return "non-operating-after-balance-review";
    if (financials.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3) return "fewer-than-three-complete-annuals";
    if (financials.annuals.at(-1)?.periodEndDate !== financials.latest.periodEnd) return "latest-period-not-reconciled";
    plannedIssuers.add(cik);
    const contributedFacts = financials.annuals.flatMap(({ evidence }) => Object.values(evidence).flat());
    for (const { accession } of contributedFacts) originalAccessions.add(accession);
    const fiscalPeriods = new Set(financials.annuals.map(({ periodEndDate }) => periodEndDate));
    for (const header of filingGroups.get(cik) ?? []) {
      const lag = (Date.parse(financials.latest.periodEnd) - Date.parse(header.periodEnd)) / 86_400_000;
      const priorInterim = financials.latest.fiscalPeriod !== "FY" && header.fiscalPeriod === financials.latest.fiscalPeriod &&
        lag >= 345 && lag <= 385;
      if (fiscalPeriods.has(header.periodEnd) || header.accession === financials.latest.accession || priorInterim) {
        originalAccessions.add(header.accession);
      }
    }
    const cover = coverByAccession.get(financials.latest.accession);
    const verifiedCover = cover?.status === "verified-single-class-cover" && cover.ticker === ticker &&
      cover.filedVenues?.[0] === priceLead?.venue && !!cover.sha256;
    if ((financials.balanceEvidence.commonShares?.value ?? 0) <= 0) {
      if (!verifiedCover) return "missing-listed-share-fact";
      verifiedCoverRescues += 1;
      return "formation-history-candidate";
    }
    if (verifiedCover) verifiedWithExistingShares += 1;
    return "formation-history-candidate";
  });
  if (originalFilingPlan) {
    const records = new Map<string, { accession: string; cik: string; instance: string; periodEnd: string; acceptedAt: string | null }>();
    for (const archive of quarterFiles) {
      await tsv(archive, "sub.txt", (row, columns) => {
        const accession = row[columns.adsh];
        const header = filings.get(accession);
        if (!header || !originalAccessions.has(accession)) return;
        const instance = row[columns.instance];
        assert.match(instance, /^[a-zA-Z0-9_.-]+\.xml$/, accession);
        records.set(accession, { accession, cik: header.cik, instance, periodEnd: header.periodEnd,
          acceptedAt: header.acceptedAt ?? null });
      });
    }
    assert.equal(records.size, originalAccessions.size);
    const tags = new Set(["EntityCommonStockSharesOutstanding"]);
    for (const issuer of plannedIssuers) {
      for (const { tag } of cashFacts.get(issuer) ?? []) tags.add(tag);
    }
    const scope = { schemaVersion: 1, decision, issuers: [...plannedIssuers].sort(), tags: [...tags].sort(),
      sourcesSha256: hash(manifestBytes), records: [...records.values()].sort((a, b) => a.accession.localeCompare(b.accession)) };
    writeFileSync(originalFilingPlan, JSON.stringify(scope, null, 2) + "\n");
  }

  return {
    manifestSha256: hash(manifestBytes), originalCoverReceiptSha256: hash(coverBytes),
    archivedQuarters: quarterFiles.length,
    datedFilings: filings.size, examinedIssuers: reviewed.length,
    coverEvidence: {
      counts: Object.fromEntries([...Map.groupBy(covers.filingCovers, ({ status }) => status)]
        .sort().map(([status, rows]) => [status, rows.length])),
      verifiedWithExistingShares, verifiedCoverRescues,
    },
    coverage: Object.fromEntries([...Map.groupBy(reviewed, (status) => status)].sort().map(([status, rows]) => [status, rows.length])),
    scope: "Pre-cutoff SEC statement data only. A candidate still needs exact original fiscal periods, traded-share continuity and independently verified prices.",
  };
}

const formationFinancialHistory = compactManifest ? await reviewFormationHistory(compactManifest) : undefined;
const rosterData = Buffer.from(JSON.stringify(roster, null, 2) + "\n");
writeFileSync(rosterOutput, rosterData);
console.log(JSON.stringify({
  schemaVersion: 1,
  purpose: "Outcome-blind mid-cap formation feasibility against documented exposure",
  decision,
  holdingsDate,
  rosterSha256: hash(rosterData),
  funds: [mdy.source, ijh.source],
  fundPositionsCorroborated: roster.filter(({ corroborated }) => corroborated).length,
  validSecFilingsFromQuarter: submissions.size,
  sources: {
    secStatementArchive: { url: "https://www.sec.gov/files/dera/data/financial-statement-data-sets/2023q3.zip", sha256: await fileHash(statementHeaders) },
    issuerPeriodReceiptSha256: history.sha256,
    issuerExposureObjectSha256: history.data.fullIndex.sha256,
    operatingFormationFloorSha256: floor.sha256,
    operatingForecastSha256s: formations,
    ctaCloses: { url: "https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.20230929.csv",
      sha256: exchange.sourceSha256, bytes: exchange.bytes },
  },
  previouslyIndexedIssuerIds: knownIssuers.size,
  uniqueFilingMatches: roster.filter(({ filing }) => filing !== null).length,
  counts: byDisposition,
  formationFinancialHistory,
  firstPassFormationTags: {
    withPriceLead: statementCoverage.length,
    withRevenue: statementCoverage.filter(({ revenue }) => revenue).length,
    withAllFiveCoreTags: statementCoverage.filter((coverage) => Object.values(coverage).every(Boolean)).length,
    scope: "Tag availability in the dated formation filing. Comparable durations, annual histories and diluted share units still need reconciliation.",
  },
  interpretation: "Candidates are absent from the recovered issuer and symbol indexes. Earlier exposure remains incomplete. Formation financials, exact listing continuity, split units and price basis still require validation. The later era overlaps historical development and the replay would have retrospective scope.",
}, null, 2));
