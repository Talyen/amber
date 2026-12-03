import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { confirmedShareClasses, readProspectiveEquityRoster } from "./valuation-research-prospective-universe-screen.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

const registration = "research/valuation/prospective-public-largecap-screen-registration.json";
const prospectiveRegistration = "research/valuation/prospective-registration.json";
const snapshot = "research/valuation/snapshots/snapshot-0";
const fromJson = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8"));
const normalizeTicker = (ticker: string) => ticker.toUpperCase().trim().replace(/[. ]+/g, "-");
const classKey = (cik: string, ticker: string) => cik.padStart(10, "0") + ":" + normalizeTicker(ticker);
const supported = new Set(["NYSE", "NASDAQ"]);
const acceptanceClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

if (import.meta.main) {
  const [filings, existing, snapshotObjects, output] = process.argv.slice(2);
  assert.ok(filings && existing && snapshotObjects && output,
    "Supply the archived large-fund filings, November public inputs, Snapshot 0 objects, and a private output ledger path.");
  const policyBytes = readFileSync(registration);
  const prospectiveBytes = readFileSync(prospectiveRegistration);
  const { formation: { executionPolicy: { largeMinimumMarketCapUsdMillions } } } =
    fromJson<{ formation: { executionPolicy: { largeMinimumMarketCapUsdMillions: number } } }>(prospectiveBytes);
  const policy = fromJson<{ reportDate: string; referenceSession: ExchangeSession;
    funds: { ticker: string; cik: string; accession: string; series: string | null; acceptedAt: string }[] }>(policyBytes);
  const [primary, peer] = policy.funds.map((fund) => {
    const folder = `https://www.sec.gov/Archives/edgar/data/${fund.cik}/${fund.accession.replaceAll("-", "")}/`;
    const xml = readFileSync(join(filings, fund.ticker.toLowerCase() + "-september.xml"));
    const index = readFileSync(join(filings, fund.ticker.toLowerCase() + "-index.html"));
    const page = index.toString("utf8");
    assert.equal(page.match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1],
      acceptanceClock.format(new Date(fund.acceptedAt)));
    assert.equal(page.match(/>Period of Report<\/div>\s*<div class="info">(\d{4}-\d{2}-\d{2})<\/div>/)?.[1], policy.reportDate);
    assert.ok(page.includes(new URL("primary_doc.xml", folder).pathname));
    assert.ok(Date.parse(fund.acceptedAt) < Date.parse(policy.referenceSession.closeAt));
    const content = xml.toString("utf8");
    assert.ok(content.includes(`<regCik>${fund.cik.padStart(10, "0")}</regCik>`));
    if (fund.series) assert.ok(content.includes(`<seriesId>${fund.series}</seriesId>`));
    const parsed = readProspectiveEquityRoster(content);
    assert.equal(parsed.roster.period, policy.reportDate);
    return { ...parsed, evidence: { ...fund, indexSha256: sha256(index), xmlSha256: sha256(xml),
      indexUrl: folder + fund.accession + "-index.htm", longEquityClasses: parsed.roster.rows.length,
      excludedByAssetCategory: Object.fromEntries([...Map.groupBy(parsed.excludedHoldings, ({ assetCategory }) => assetCategory)]
        .map(([category, items]) => [category, items.length])) } };
  });
  assert.deepEqual([primary.evidence.ticker, peer.evidence.ticker], ["SPY", "IVV"]);
  const confirmed = new Set(confirmedShareClasses(primary, peer).filter(({ securityId }) =>
    primary.levelOneUsdMarks.has(securityId) && peer.levelOneUsdMarks.has(securityId)).map(({ securityId }) => securityId));

  const sponsorBytes = readFileSync(join(filings, "spy-sponsor-tickers.json"));
  const sponsor = fromJson<{ fund: string; date: string; sheet: string; url: string; sourceSha256: string;
    rows: { cusip: string; ticker: string; sourceRow: number }[] }>(sponsorBytes);
  assert.equal(sponsor.fund, "SPY");
  assert.equal(sponsor.date, policy.referenceSession.date);
  assert.equal(sponsor.sourceSha256, sha256(readFileSync(join(filings, "spy-sponsor-daily.xlsx"))));
  const sponsorByCusip = new Map(sponsor.rows.map((row) => [row.cusip, row]));
  assert.equal(sponsorByCusip.size, sponsor.rows.length);
  const identityBytes = readFileSync(join(existing, "identity-intake.json"));
  const identity = fromJson<{ observedAt: string; ledgerSha256: string; companyDirectory: { sha256: string } }>(identityBytes);
  const directoryBytes = readFileSync(join(existing, "sec-company-tickers-exchange.json"));
  assert.equal(sha256(directoryBytes), identity.companyDirectory.sha256);
  const directory = fromJson<{ fields: string[]; data: [number, string, string, string | null][] }>(directoryBytes);
  assert.deepEqual(directory.fields, ["cik", "name", "ticker", "exchange"]);
  const listings = Map.groupBy(directory.data, ([, , ticker]) => normalizeTicker(ticker));
  const publicRosterBytes = readFileSync(join(existing, "equity-ledger.json"));
  assert.equal(sha256(publicRosterBytes), identity.ledgerSha256);
  const publicRoster = fromJson<{ securityId: string }[]>(publicRosterBytes);
  const publicClassIds = new Set(publicRoster.map(({ securityId }) => securityId));
  assert.equal(publicClassIds.size, publicRoster.length);
  const forecastBytes = readFileSync(join(existing, "engine-crosschecked-ledger.json"));
  const forecastProof = fromJson<{ decision: ExchangeSession; forecastLedgerSha256: string; mode: string }>(
    readFileSync(join(existing, "engine-crosschecked-intake.json")));
  assert.equal(sha256(forecastBytes), forecastProof.forecastLedgerSha256);
  assert.equal(forecastProof.mode, "crosschecked");
  assert.deepEqual(forecastProof.decision, policy.referenceSession);
  const forecast = fromJson<{ rows: ForecastRow[]; inputLookups: Record<string, { isin: string }> }>(forecastBytes);
  const publicPairedIds = new Set(forecast.rows.flatMap(({ securityId, checkout, controls }) =>
    checkout.rankShareholderIrrPct != null && controls?.returnPct != null ? [forecast.inputLookups[securityId].isin] : []));

  const manifestBytes = readFileSync(join(snapshot, "manifest.json"));
  const manifest = fromJson<{ inputs: { sha256: string }; artifacts: Record<string, string> }>(manifestBytes);
  const productBytes = readFileSync(join(snapshotObjects, manifest.inputs.sha256));
  assert.equal(sha256(productBytes), manifest.inputs.sha256);
  const product = fromJson<{ companies: { cik: string; ticker: string; marketCap: number }[] }>(productBytes);
  const productInventory = new Map(product.companies.map(({ ticker, cik, ...record }) => [classKey(cik, ticker), record]));
  assert.equal(productInventory.size, product.companies.length);
  const productForecastBytes = readFileSync(join(snapshot, "forecasts.jsonl"));
  assert.equal(sha256(productForecastBytes), manifest.artifacts["forecasts.jsonl"]);
  const productForecasts = new Map(productForecastBytes.toString().trim().split("\n").map((line) => {
    const { issuerId, ticker, checkout } = JSON.parse(line) as { issuerId: string | null; ticker: string;
      checkout: { route: string; fairValue: number | null } };
    return [issuerId ? classKey(issuerId, ticker) : ticker, checkout];
  }));

  const quoteLeadBytes = readFileSync(join(filings, "cta-november-close-leads.json"));
  const quoteLeads = fromJson<{ session: string; sourceSha256: string; quotes: Record<string, { venue: string; close: string }> }>(quoteLeadBytes);
  const ctaProof = fromJson<{ decision: ExchangeSession; source: { sha256: string } }>(readFileSync(join(existing, "cta-intake.json")));
  assert.deepEqual(ctaProof.decision, policy.referenceSession);
  assert.equal(quoteLeads.session, policy.referenceSession.date);
  assert.equal(quoteLeads.sourceSha256, ctaProof.source.sha256);
  const leadsByTicker = Map.groupBy(Object.entries(quoteLeads.quotes), ([ticker]) => normalizeTicker(ticker));

  const rows = primary.roster.rows.map(({ securityId, cusip, fundWeightPct }) => {
    const exactClass = confirmed.has(securityId);
    const sponsorTicker = cusip ? sponsorByCusip.get(cusip) : undefined;
    const tickers = [primary.filedTickers.get(securityId), peer.filedTickers.get(securityId), sponsorTicker?.ticker]
      .filter((ticker): ticker is string => Boolean(ticker)).map(normalizeTicker);
    const distinct = new Set(tickers);
    const ticker = distinct.size === 1 ? tickers[0] : null;
    const candidates = ticker ? listings.get(ticker) ?? [] : [];
    const matched = candidates.filter(([, , , exchange]) => exchange && supported.has(exchange.toUpperCase()));
    const listing = exactClass && matched.length === 1 ? matched[0] : null;
    const cik = listing ? String(listing[0]).padStart(10, "0") : null;
    const exchange = listing?.[3]?.toUpperCase() ?? null;
    const key = cik && ticker ? classKey(cik, ticker) : null;
    const coverage = key ? productInventory.get(key) : undefined;
    const productForecast = key ? productForecasts.get(key) : undefined;
    const marks = ticker ? leadsByTicker.get(ticker) ?? [] : [];
    const ctaPrice = exchange === "NYSE" && marks.length === 1 && marks[0][1].venue === exchange ? Number(marks[0][1].close) : NaN;
    return { securityId, cusip, fundWeightPct, exactClass, ticker, tickerConflict: distinct.size > 1,
      sponsorRow: sponsorTicker?.sourceRow ?? null, cik, exchange,
      inExistingPublicRoster: publicClassIds.has(securityId), existingPublicPairedForecast: publicPairedIds.has(securityId),
      productSnapshotMarketCap: coverage?.marketCap ?? null, productSnapshotMatched: Boolean(coverage),
      productOperatingValuation: productForecast?.route === "operating" && productForecast.fairValue !== null,
      ctaCloseLead: Number.isFinite(ctaPrice) && ctaPrice > 0 ? ctaPrice : null };
  });
  const primaryEquityWeight = rows.reduce((sum, { fundWeightPct }) => sum + fundWeightPct, 0);
  assert.ok(primaryEquityWeight > 0);
  const count = (items: typeof rows) => ({ classes: items.length,
    distinctListedIssuers: new Set(items.flatMap(({ cik }) => cik ? [cik] : [])).size,
    pctOfPrimaryFiledEquityWeight: 100 * items.reduce((sum, { fundWeightPct }) => sum + fundWeightPct, 0) / primaryEquityWeight });
  const matched = rows.filter(({ cik }) => cik !== null);
  const incremental = matched.filter(({ inExistingPublicRoster }) => !inExistingPublicRoster);
  const ledger = Buffer.from(JSON.stringify(rows, null, 2) + "\n");
  writeFileSync(output, ledger, { flag: "wx" });
  console.log(JSON.stringify({ schemaVersion: 1, registrationSha256: sha256(policyBytes), reportDate: policy.reportDate,
    prospectiveRegistrationSha256: sha256(prospectiveBytes), referenceSession: policy.referenceSession, funds: [primary.evidence, peer.evidence],
    sponsor: { ...sponsor, rows: sponsor.rows.length, normalizedSha256: sha256(sponsorBytes) },
    secDirectoryObservedAt: identity.observedAt, secDirectorySha256: sha256(directoryBytes), publicRosterSha256: sha256(publicRosterBytes),
    existingPublicForecastSha256: sha256(forecastBytes), productManifestSha256: sha256(manifestBytes), productInputsSha256: manifest.inputs.sha256,
    ctaSourceSha256: quoteLeads.sourceSha256, ctaLeadLedgerSha256: sha256(quoteLeadBytes), classLedgerSha256: sha256(ledger),
    coverage: {
      bothFundsExactClassesAndUsdMarks: count(rows.filter(({ exactClass }) => exactClass)),
      exactClassesWithDatedTicker: count(rows.filter(({ exactClass, ticker }) => exactClass && ticker)),
      existingPublicRoster: count(rows.filter(({ inExistingPublicRoster }) => inExistingPublicRoster)),
      existingPublicPairedForecast: count(rows.filter(({ existingPublicPairedForecast }) => existingPublicPairedForecast)),
      availableListedClasses: count(matched), incrementalToPublicRoster: count(incremental),
      incrementalProductSnapshotMatches: count(incremental.filter(({ productSnapshotMatched }) => productSnapshotMatched)),
      incrementalProductOperatingValuations: count(incremental.filter(({ productOperatingValuation }) => productOperatingValuation)),
      incrementalAboveRegisteredLargeCapThresholdInProductSnapshot: count(incremental.filter(({ productSnapshotMarketCap }) =>
        productSnapshotMarketCap != null && productSnapshotMarketCap >= largeMinimumMarketCapUsdMillions)),
      incrementalNyseWithCtaCloseLead: count(incremental.filter(({ ctaCloseLead }) => ctaCloseLead !== null)),
      incrementalNasdaq: count(incremental.filter(({ exchange }) => exchange === "NASDAQ")),
    },
  }, null, 2));
}
