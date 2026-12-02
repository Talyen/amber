import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  computeGroundedDefaultDcf, periodicFilingType, type AnnualFinancials,
} from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { cashConversionRegistration, formationCashConversion, publicCashConversionPin,
  type FormationCashFinancials } from "./valuation-research-cash-conversion.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { isRegisteredPublicFreezeTime, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import { publicNeutralRankings } from "./valuation-research-public-neutral-rankings.ts";
import { profitabilityRegistration, publicProfitabilityEligible, publicProfitabilityFormation, publicProfitabilityPolicy,
  type ProfitabilityBasis, type ProfitabilityForecast } from "./valuation-research-public-profitability.ts";
import { publicActualCoveragePolicy, publicActualCoverageRankings, publicEqualWeightControls, publicEqualWeightPolicy,
  publicIncumbentComparisons, publicIncumbentRankingPolicy, publicRankWeightedPortfolios, publicRankWeightPolicy,
  publicShadowPortfolios } from "./valuation-research-public-portfolio-controls.ts";
import { publicForecastReplayFile, writePublicForecastReplay } from "./valuation-research-public-forecast-replay.ts";
import { publicPreparationReceipt } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";
import { allFormedPortfolios, replayResearchForecasts, type DecisionLedger } from "./valuation-research-prospective.ts";
import { publicCloseListingFile, readPublicCloseListingCheck,
  type ProductQuote, type SourceCompany } from "./valuation-research-live-source.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type Identity = { securityId: string; size: "large" | "mid" | "small"; ticker: string; cik: string };
type FinancialRow = Identity & {
  exchange: SourceCompany["exchange"];
  evidence: { source: { observedAt: string }; profitabilityBasis?: ProfitabilityBasis; inputs?: {
    annuals: (AnnualFinancials & FormationCashFinancials)[];
    businessFacts: ValuationBusinessFacts;
    filing: { form: string; filed: string; periodEnd: string; accession: string; sic: number };
  } } | null;
};
type Shares = Identity & { status: string; shareRecords?: [string, number][] };
type Quote = Identity & {
  status: string; quote: { close: string; minimumReportedVolume?: string; reportedVolume?: number } | null;
};
type Receipt = { decision: ExchangeSession; [key: string]: unknown };

const [sources, mode, output, action, registeredArchive] = process.argv.slice(2);
const capture = action === "freeze" ? action : undefined;
assert.ok(sources && output && ["cta", "cta-and-nasdaq-display", "crosschecked", "official-crosschecked"].includes(mode ?? ""),
  "Supply the private source directory, cta, cta-and-nasdaq-display, crosschecked or official-crosschecked, and a new forecast ledger path.");
assert.ok(action === undefined || (["freeze", "archive-rehearsal"].includes(action) && mode === "official-crosschecked"),
  "Archiving a shadow forecast requires the official, cross-checked close basis.");
assert.ok(!registeredArchive || capture === "freeze", "A quarterly registration applies to a live freeze.");
const financialReceipt = JSON.parse(readFileSync(join(sources, "financial-report.json"), "utf8")) as Receipt;
const { date } = financialReceipt.decision;
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const decision = calendar.session(date);
const receiptSha256: Record<string, string> = {};

function appendSources<T>(receiptFile: string, ledgerFile: string, digestField: string) {
  const receiptBytes = readFileSync(join(sources, receiptFile));
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Receipt;
  assert.deepEqual(receipt.decision, decision);
  const bytes = readFileSync(join(sources, ledgerFile));
  assert.equal(sha256(bytes), receipt[digestField], ledgerFile);
  receiptSha256[receiptFile] = sha256(receiptBytes);
  return { rows: JSON.parse(bytes.toString("utf8")) as T[], receipt };
}

const financials = appendSources<FinancialRow>("financial-report.json", "financial-ledger.json", "outputLedgerSha256");
const shares = appendSources<Shares>("share-intake.json", "share-ledger.json", "outputLedgerSha256");
const cta = appendSources<Quote>("cta-intake.json", "cta-ledger.json", "quoteLedgerSha256");
assert.equal(shares.receipt.financialReceiptSha256, receiptSha256["financial-report.json"]);
assert.equal(cta.receipt.shareReceiptSha256, receiptSha256["share-intake.json"]);
const market = new Map(cta.rows.filter(({ status }) => status === "cta-primary-close-and-liquidity-verified")
  .map((row) => [row.securityId, { row, provenance: "CTA published primary close" }]));
let confirmListing: ReturnType<typeof readPublicCloseListingCheck> = () => true;
if (mode !== "cta") {
  const nasdaq = appendSources<Quote>("nasdaq-intake.json", "nasdaq-ledger.json", "quoteLedgerSha256");
  assert.equal(nasdaq.receipt.ctaReceiptSha256, receiptSha256["cta-intake.json"]);
  const verifiedNasdaq = mode === "official-crosschecked"
    ? appendSources<Quote>("nasdaq-official-intake.json", "nasdaq-official-ledger.json", "quoteLedgerSha256") : null;
  if (verifiedNasdaq) {
    assert.equal(verifiedNasdaq.receipt.ctaReceiptSha256, receiptSha256["cta-intake.json"]);
    assert.equal(verifiedNasdaq.receipt.displayVolumeReceiptSha256, receiptSha256["nasdaq-intake.json"]);
  }
  const disposition = verifiedNasdaq ? "official-close-and-display-volume" : "display-close-and-liquidity-only";
  const provenance = verifiedNasdaq ? "Nasdaq Official Closing Price" : "Nasdaq public historical Close/Last display";
  for (const row of (verifiedNasdaq ?? nasdaq).rows) {
    if (row.status !== disposition) continue;
    assert.ok(!market.has(row.securityId));
    market.set(row.securityId, { row, provenance });
  }
}

if (mode === "crosschecked" || mode === "official-crosschecked") {
  const upstreamReceipts = Object.keys(receiptSha256).filter((name) => name !== "financial-report.json");
  const stem = mode === "official-crosschecked" ? "quote-crosscheck-official" : "quote-crosscheck";
  const crosscheck = appendSources<Quote>(`${stem}-intake.json`, `${stem}-ledger.json`, "ledgerSha256");
  const upstream = crosscheck.receipt.shaBySource as Record<string, string>;
  for (const name of upstreamReceipts) {
    assert.equal(upstream[name], receiptSha256[name]);
  }
  const listingSha256 = upstream[publicCloseListingFile];
  confirmListing = readPublicCloseListingCheck(sources, decision.closeAt, listingSha256, capture === "freeze");
  if (listingSha256) receiptSha256[publicCloseListingFile] = listingSha256;
  const independent = new Map(crosscheck.rows.filter(({ status }) => status === "public-closes-agree-no-split-reported")
    .map((row) => [row.securityId, row]));
  for (const [securityId, quote] of market) {
    const matched = independent.get(securityId);
    if (!matched) market.delete(securityId);
    else {
      assert.equal(matched.quote?.close, quote.row.quote?.close);
      market.set(securityId, { row: matched, provenance: quote.provenance + ", cross-checked against Yahoo Finance" });
    }
  }
}
const listedShares = new Map(shares.rows.map((row) => [row.securityId, row]));
const financialRows = financials.rows.filter(({ evidence }) => evidence?.inputs);
const inputLookups: Record<string, { isin: string; fundBucket: string; shareDate: string | null; quoteSource: string | null }> = {};
const quotes: ProductQuote[] = [];
let latestObservation = "";
const companies: SourceCompany[] = financialRows.map(({ ticker, cik, exchange, evidence, size, securityId }) => {
  const { annuals, filing, businessFacts } = evidence!.inputs!;
  const newest = annuals.at(-1)!;
  latestObservation = latestObservation < evidence!.source.observedAt ? evidence!.source.observedAt : latestObservation;
  const cover = listedShares.get(securityId);
  const quote = confirmListing({ ticker, exchange, cik }) ? market.get(securityId) : undefined;
  const [shareDate, outstanding] = cover?.status === "verified-single-class-cover" ? cover.shareRecords![0] : [null, 0];
  const price = Number(quote?.row.quote?.close ?? 0);
  const marketCap = price * outstanding / 1e6;
  const volume = Number(quote?.row.quote?.minimumReportedVolume ?? quote?.row.quote?.reportedVolume ?? 0);
  const composed = { ticker, cik, exchange, price, marketCap, priceAsOf: quote ? date : null };
  if (quote) {
    assert.ok(cover && shareDate && shareDate <= date && cover.ticker === ticker && cover.cik === cik);
    assert.ok(quote.row.ticker === ticker && quote.row.cik === cik && price * volume >= 1_000_000 && marketCap > 0);
    quotes.push({ ...composed, volume, source: quote.provenance });
  }
  inputLookups[`${exchange}:${ticker}:${cik}`] = { isin: securityId, fundBucket: size, shareDate, quoteSource: quote?.provenance ?? null };
  return {
    ...composed, name: ticker, sector: filing.sic === 3674 ? "Semiconductors" : "", tagline: "", sic: filing.sic, businessFacts, annuals,
    cashAndEquiv: newest.cashAndEquiv ?? 0, totalDebt: newest.totalDebt ?? 0,
    lastFiling: { type: periodicFilingType(filing.form), date: filing.filed,
      periodEnd: filing.periodEnd, accessionNumber: filing.accession },
    defaultDcf: computeGroundedDefaultDcf(annuals), filingDiffs: [],
  };
});
assert.ok(Date.parse(latestObservation) >= Date.parse(decision.closeAt));
const scope = capture ? loadPublicShadowRegistration(calendar, registeredArchive) : null;
assert.ok(!registeredArchive || scope?.quarterly, "The quarterly archive must be registered before freezing.");
const quarter = { id: scope?.quarterly ? `public-shadow-${scope.quarter}` : `public-input-rehearsal-${date}`,
  decision, entry: calendar.nextSession(date) };
const provenance = "Public operating input diagnostic from dated SEC filings and same-session prices";
const registeredBytes = scope?.primaryBytes ?? null;
const neutralPolicy = scope?.neutralPolicy() ?? null;
if (scope) {
  assert.ok(isRegisteredPublicFreezeTime(quarter, scope.registration, Date.now()),
    "Freeze only after the registered decision and before the entry close.");
  const catalogBytes = readFileSync(join(sources, "catalog-intake.json"));
  assert.equal(sha256(catalogBytes), financials.receipt.catalogReceiptSha256);
  const catalog = JSON.parse(catalogBytes.toString("utf8")) as { intakeSha256: string };
  const identityBytes = readFileSync(join(sources, "identity-intake.json"));
  assert.equal(sha256(identityBytes), catalog.intakeSha256);
  const identity = JSON.parse(identityBytes.toString("utf8")) as {
    observedAt: string; sourceDeliverySha256: string; funds: unknown[]; quarter?: string; fundSourceReceiptSha256?: string;
    largeCap?: typeof scope.roster.largeCap;
  };
  assert.deepEqual(identity.funds, scope.roster.funds);
  assert.deepEqual(identity.largeCap, scope.roster.largeCap);
  if (scope.quarterly) {
    assert.equal(identity.quarter, scope.quarter);
    assert.equal(identity.fundSourceReceiptSha256, scope.registration.fundRosterReceiptSha256);
    assert.equal(financials.receipt.formationQuarter, scope.quarter);
    assert.equal(financials.receipt.formationDecisionClose, scope.registration.decisionClose);
  }
  assert.equal(sha256(readFileSync(join(sources, "identity-source-capture.json"))), identity.sourceDeliverySha256);
  assert.ok(exchangeDate(Date.parse(identity.observedAt)) === date && Date.parse(identity.observedAt) < Date.parse(decision.closeAt),
    "Refresh the registered roster's public listing and filing leads before the decision close.");
  const preparationPath = join(sources, publicPreparationReceipt);
  if (existsSync(preparationPath)) {
    const bytes = readFileSync(preparationPath);
    const selected = JSON.parse(bytes.toString("utf8")) as { decision: ExchangeSession; basis: string; observedAt: string;
      identityReceiptSha256: string; catalogReceiptSha256: string };
    assert.deepEqual(selected.decision, decision);
    assert.ok(selected.basis === "regular" || selected.basis === "early-backup");
    assert.equal(selected.observedAt, identity.observedAt);
    assert.equal(selected.identityReceiptSha256, sha256(identityBytes));
    assert.equal(selected.catalogReceiptSha256, sha256(catalogBytes));
    receiptSha256[publicPreparationReceipt] = sha256(bytes);
  }
  const quotedVenues = new Set(quotes.map(({ exchange }) => exchange));
  assert.ok(quotedVenues.has("NYSE") && quotedVenues.has("NASDAQ"),
    "The expanded freeze needs checked official prices from both listing venues. Retry missing auction evidence before entry.");
}
const { ledger, ...engines } = await replayResearchForecasts(quarter,
  { provenance, observedAt: latestObservation, companies }, { provenance, observedAt: latestObservation, quotes },
  action ? (state) => { receiptSha256[publicForecastReplayFile] = writePublicForecastReplay(output, state); } : undefined,
  action ? 1 : undefined);
const financialByIsin = new Map(financialRows.map(({ securityId, evidence }) => [securityId, evidence!]));
const cashConversionPin = scope && publicCashConversionPin(decision);
if (cashConversionPin) {
  receiptSha256[cashConversionRegistration] = cashConversionPin;
  ledger.rows = ledger.rows.map((row) => {
    if (!row.fundamentalAnchor || row.incumbent.route !== "operating" && row.checkout.route !== "operating") return row;
    const source = inputLookups[row.securityId];
    assert.ok(source, `Missing frozen financial lookup for ${row.securityId}`);
    const latest = financialByIsin.get(source.isin)?.inputs?.annuals.at(-1);
    return { ...row, cashConversionBasis: formationCashConversion(latest, row.fundamentalAnchor, decision) };
  });
}
const profitabilityPolicy = scope && publicProfitabilityPolicy(decision);
let formationRows: ProfitabilityForecast[] = ledger.rows;
if (profitabilityPolicy) {
  receiptSha256[profitabilityRegistration] = profitabilityPolicy.sha256;
  const financialPolicy = financials.receipt[profitabilityRegistration];
  if (financialPolicy !== undefined) assert.equal(financialPolicy, profitabilityPolicy.sha256);
  const eligible = new Set(publicProfitabilityEligible(ledger.rows).map(({ securityId }) => securityId));
  formationRows = ledger.rows.map((row) => {
    if (!eligible.has(row.securityId)) return row;
    const source = inputLookups[row.securityId];
    assert.ok(source, `Missing frozen financial lookup for ${row.securityId}`);
    const basis = financialPolicy ? financialByIsin.get(source.isin)?.profitabilityBasis : undefined;
    return { ...row, profitabilityBasis: basis ?? { status: "missing-profitability-facts" } };
  });
}
const profitabilityFormation = profitabilityPolicy ? publicProfitabilityFormation(formationRows, decision, profitabilityPolicy.minimum) : undefined;
function pairedRankings(rows: DecisionLedger["rows"]) {
  const paired = rows.flatMap(({ issuerId, securityId, checkout, controls }) =>
    issuerId && checkout.rankShareholderIrrPct !== null && controls?.returnPct != null
      ? [{ issuerId, securityId, irr: checkout.rankShareholderIrrPct, cashYield: controls.returnPct }] : []);
  const irr = selectTopFifth(paired.map(({ issuerId, securityId, irr }) => ({ issuerId, securityId, score: irr })), 50);
  const cashYield = selectTopFifth(paired.map(({ issuerId, securityId, cashYield }) => ({ issuerId, securityId, score: cashYield })), 50);
  return { irr, cashYield, eligibleIssuers: new Set(paired.map(({ issuerId }) => issuerId)).size };
}

function coverage(rows: DecisionLedger["rows"], portfolios: Record<string, { eligible: readonly unknown[]; intended: readonly unknown[] }>) {
  const distinct = (items: typeof rows) => new Set(items.map(({ issuerId }) => issuerId)).size;
  const strategyCounts = Object.fromEntries(Object.entries(portfolios).map(([name, { eligible, intended }]) =>
    [name, { eligible: eligible.length, selected: intended.length }]));
  const { irr, cashYield, eligibleIssuers } = pairedRankings(rows);
  const yieldSelections = new Set(cashYield.intended.map(({ securityId }) => securityId));
  return {
    issuers: distinct(rows),
    pricedIssuers: distinct(rows.filter(({ quote }) => quote.status === "fresh")),
    incumbentValuations: distinct(rows.filter(({ incumbent }) => incumbent.fairValue !== null)),
    checkoutValuations: distinct(rows.filter(({ checkout }) => checkout.fairValue !== null)),
    checkoutOperatingPaths: distinct(rows.filter(({ checkout }) => checkout.route === "operating" &&
      checkout.annualForecasts?.length === 5 && checkout.rankShareholderIrrPct !== null)),
    comparableCashYieldControl: distinct(rows.filter(({ controls }) => controls?.returnPct != null)),
    pairedRanking: {
      eligibleIssuers,
      selectedPerStrategy: irr.intended.length,
      selectedByBoth: irr.intended.filter(({ securityId }) => yieldSelections.has(securityId)).length,
    },
    strategyCounts,
  };
}

const groups = ["large", "mid", "small"].map((size) => [size, ledger.rows.filter((row) => row.size === size)] as const);
const rankInputs = [["combined", ledger.rows] as const, ...groups];
const ranked = mode === "official-crosschecked" ? Object.fromEntries(rankInputs
  .map(([size, rows]) => [size, pairedRankings(rows)])) : null;
const neutralRanked = neutralPolicy ? Object.fromEntries(rankInputs.map(([size, rows]) =>
  [`neutral-${size}`, publicNeutralRankings(rows, neutralPolicy.minimumIssuers, neutralPolicy.minimumGroup)])) : null;
if (neutralPolicy && neutralRanked) assert.deepEqual(Object.keys(neutralRanked), neutralPolicy.groups);
const paired = ranked && { ...ranked, ...neutralRanked };
const equalWeight = scope && paired ? publicEqualWeightControls(paired) : null;
const incumbentPolicy = scope && publicIncumbentRankingPolicy(decision.closeAt);
const matchedIncumbent = incumbentPolicy && paired ? publicIncumbentComparisons(paired, ledger.rows, incumbentPolicy) : null;
const actualPolicy = scope && publicActualCoveragePolicy(decision.closeAt);
const actualCoverage = actualPolicy && publicActualCoverageRankings(ledger.rows, actualPolicy);
const rankWeightPolicy = scope && publicRankWeightPolicy(decision.closeAt);
const rankWeighted = rankWeightPolicy && paired && equalWeight && incumbentPolicy && matchedIncumbent && actualPolicy && actualCoverage ?
  publicRankWeightedPortfolios(publicShadowPortfolios(paired, Object.keys(paired), equalWeight,
    { comparisons: matchedIncumbent, rows: ledger.rows, rules: incumbentPolicy },
    { rankings: actualCoverage, rows: ledger.rows, rules: actualPolicy }), ledger.rows, rankWeightPolicy) : null;
const frozenAt = registeredBytes ? new Date().toISOString() : null;
const freeze = registeredBytes && neutralPolicy && incumbentPolicy && actualPolicy && rankWeightPolicy && scope && frozenAt ? {
  frozenAt, shadowRegistrationSha256: sha256(registeredBytes), entry: quarter.entry,
  neutralRankingRegistrationSha256: neutralPolicy.registrationSha256,
  equalWeightRegistrationSha256: publicEqualWeightPolicy(decision.closeAt),
  incumbentRankingRegistrationSha256: incumbentPolicy.registrationSha256,
  actualCoverageRegistrationSha256: actualPolicy.registrationSha256,
  rankWeightRegistrationSha256: rankWeightPolicy.registrationSha256,
  ...(scope?.quarterly ? { quarter: scope.quarter } : {}),
  ...(scope.roster.largeCap ? { largeCap: scope.roster.largeCap } : {}),
  receiptSha256, ...engines,
} : null;
if (scope && frozenAt && ranked) {
  assert.ok(isRegisteredPublicFreezeTime(quarter, scope.registration, Date.parse(frozenAt)),
    "Freeze only after the registered decision and before the entry close.");
  assert.ok(actualCoverage && Object.values(actualCoverage).some((ranks) => Object.values(ranks).some(({ intended }) => intended.length)),
    "No strategy reaches the registered minimum. Preserve the evidence and retry while the entry window remains open.");
}
const raw = encode({ ...ledger, rows: formationRows, inputLookups,
  ...(paired ? { pairedRankingsByGroup: paired } : {}), ...(equalWeight ? { equalWeightControlsByGroup: equalWeight } : {}),
  ...(matchedIncumbent ? { matchedIncumbentByGroup: matchedIncumbent } : {}),
  ...(actualCoverage ? { actualCoverageByGroup: actualCoverage } : {}),
  ...(rankWeighted ? { rankWeightedPortfolios: rankWeighted } : {}),
  ...(profitabilityFormation ? { profitabilityFormation } : {}),
  ...(freeze ? { freeze } : {}) });
writeFileSync(output, raw, { flag: "wx" });

console.log(JSON.stringify({
  schemaVersion: 1, mode, decision, runtime: process.version, ...engines, receiptSha256,
  ...(freeze ? { frozenAt: freeze.frozenAt, shadowRegistrationSha256: freeze.shadowRegistrationSha256,
    neutralRankingRegistrationSha256: freeze.neutralRankingRegistrationSha256, equalWeightRegistrationSha256: freeze.equalWeightRegistrationSha256,
    incumbentRankingRegistrationSha256: freeze.incumbentRankingRegistrationSha256,
    actualCoverageRegistrationSha256: freeze.actualCoverageRegistrationSha256,
    rankWeightRegistrationSha256: freeze.rankWeightRegistrationSha256,
    ...(freeze.largeCap ? { largeCap: freeze.largeCap,
      fundSleeveCoverage: Object.fromEntries(["large", "mid", "small"].map((sleeve) => [sleeve, coverage(
        ledger.rows.filter(({ securityId }) => inputLookups[securityId]?.fundBucket === sleeve), {})])) } : {}) } : {}),
  forecastLedgerSha256: sha256(raw), roster: coverage(ledger.rows, ledger.portfolios),
  ...(neutralRanked ? { neutralRankings: Object.fromEntries(Object.entries(neutralRanked).map(
    ([group, { irr, cashYield, ...exposure }]) =>
      [group, { ...exposure, selectedShareholderIrr: irr.intended.length, selectedCashYield: cashYield.intended.length }],
  )) } : {}),
  ...(equalWeight ? { equalWeightControls: Object.fromEntries(Object.entries(equalWeight).map(([group, { intended }]) =>
    [group, intended.length])) } : {}),
  ...(matchedIncumbent && paired ? { matchedIncumbent: Object.fromEntries(Object.entries(matchedIncumbent).map(([group, { checkout, incumbent }]) =>
    [group, { eligibleSecurities: checkout.eligible.length, eligibleIssuers: checkout.issuerCount,
      excludedForIncumbentScore: paired[group].irr.eligible.length - checkout.eligible.length,
      selectedCheckout: checkout.intended.length, selectedIncumbent: incumbent.intended.length }])) } : {}),
  ...(actualCoverage ? { actualCoverage: Object.fromEntries(Object.entries(actualCoverage).map(([group, ranks]) => [group,
    Object.fromEntries(Object.entries(ranks).map(([strategy, { eligible, issuerCount, intended }]) =>
      [strategy, { eligibleSecurities: eligible.length, eligibleIssuers: issuerCount, selected: intended.length }]))])) } : {}),
  ...(rankWeighted ? { rankWeightedPortfolios: Object.keys(rankWeighted).length } : {}),
  ...(profitabilityFormation ? { profitabilityCoverage: profitabilityFormation.coverage,
    profitabilityPortfolios: Object.keys(profitabilityFormation.portfolios).length } : {}),
  marketCapGroups: Object.fromEntries(groups.filter(([, rows]) => rows.length > 0)
    .map(([size, rows]) => [size, coverage(rows, allFormedPortfolios(rows))])),
  scope: freeze ? "Registered expanded research rankings frozen before the entry close. No entry trades or outcomes are measured."
    : "Research diagnostic. The original SEC cutoff is replayed after the session. No entry trades or outcomes are measured.",
  quotePolicy: mode.endsWith("crosschecked")
    ? "The session close agrees with the independent daily chart, which reports no stock split. Filing cover shares anchor capitalization."
    : "The marks are provisional for share-basis continuity and include single-source Nasdaq Close/Last values when requested.",
}, null, 2));
