import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { recordProspectiveEntries } from "./valuation-research-product-entry.ts";
import { publicCloseListingFile, readPublicCloseListingCheck, type ProductQuote } from "./valuation-research-live-source.ts";
import type { PortfolioSelection } from "./valuation-research-portfolio.ts";
import { verifiedPublicProfitabilityFormation, verifyPublicProfitabilityPin,
  type ProfitabilityForecast, type PublicProfitabilityFormation } from "./valuation-research-public-profitability.ts";
import { publicActualCoveragePolicy, publicEqualWeightPolicy, publicIncumbentRankingPolicy, publicRankWeightedPortfolios,
  publicRankWeightPolicy, publicShadowPortfolios, type PublicActualCoverage, type PublicIncumbentComparisons,
  type PublicRankPair, type PublicRankWeightedPortfolios } from "./valuation-research-public-portfolio-controls.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type EngineReceipt = { decision: ExchangeSession; mode: string; forecastLedgerSha256: string; frozenAt?: string;
  equalWeightRegistrationSha256?: string; incumbentRankingRegistrationSha256?: string; actualCoverageRegistrationSha256?: string;
  rankWeightRegistrationSha256?: string;
  receiptSha256: Record<string, string> };
type EngineDecision = {
  rows: ProfitabilityForecast[];
  pairedRankingsByGroup: Record<string, PublicRankPair>;
  equalWeightControlsByGroup?: Record<string, PortfolioSelection>;
  matchedIncumbentByGroup?: PublicIncumbentComparisons;
  actualCoverageByGroup?: PublicActualCoverage;
  rankWeightedPortfolios?: PublicRankWeightedPortfolios;
  profitabilityFormation?: PublicProfitabilityFormation;
  freeze?: { frozenAt: string; entry: ExchangeSession; shadowRegistrationSha256: string;
    equalWeightRegistrationSha256?: string; incumbentRankingRegistrationSha256?: string; actualCoverageRegistrationSha256?: string;
    rankWeightRegistrationSha256?: string; receiptSha256?: Record<string, string> };
};
type CloseReceipt = { decision: ExchangeSession; ledgerSha256: string; shaBySource: Record<string, string> };
type ClosingMark = { status: string; ticker: string; cik: string; quote: {
  close: string; minimumReportedVolume: string;
} | null };

const args = process.argv.slice(2);
const prepare = args[0] === "prepare";
const [forecast, forecastReceipt, entrySources, output] = prepare ? args.slice(1) : args;
assert.ok(forecast && forecastReceipt && entrySources && output,
  "Supply the official forecast ledger and receipt, official next-session price directory, and a new entry ledger. To prepare, prefix prepare and supply the decision source directory and new entry source directory as the final two arguments.");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const formationBytes = readFileSync(forecastReceipt);
const formation = JSON.parse(formationBytes.toString("utf8")) as EngineReceipt;
const date = formation.decision.date;
const decision = calendar.session(date);
const entry = calendar.nextSession(date);
assert.deepEqual(formation.decision, decision);
assert.equal(formation.mode, "official-crosschecked");
const decisionBytes = readFileSync(forecast);
assert.equal(sha256(decisionBytes), formation.forecastLedgerSha256);
const frozen = JSON.parse(decisionBytes.toString("utf8")) as EngineDecision;
if (frozen.freeze) {
  assert.deepEqual(frozen.freeze.entry, entry);
  assert.equal(frozen.freeze.frozenAt, formation.frozenAt);
  assert.ok(Date.parse(frozen.freeze.frozenAt) > Date.parse(decision.closeAt) &&
    Date.parse(frozen.freeze.frozenAt) < Date.parse(entry.closeAt));
}
const equalWeightSha256 = frozen.freeze?.equalWeightRegistrationSha256;
assert.equal(equalWeightSha256, formation.equalWeightRegistrationSha256);
assert.equal(Boolean(frozen.equalWeightControlsByGroup), Boolean(equalWeightSha256));
if (equalWeightSha256) assert.equal(equalWeightSha256, publicEqualWeightPolicy(decision.closeAt));
const incumbentSha256 = frozen.freeze?.incumbentRankingRegistrationSha256;
assert.equal(incumbentSha256, formation.incumbentRankingRegistrationSha256);
const incumbentPolicy = incumbentSha256 ? publicIncumbentRankingPolicy(decision.closeAt) : undefined;
assert.equal(incumbentSha256, incumbentPolicy?.registrationSha256);
assert.equal(Boolean(frozen.matchedIncumbentByGroup), Boolean(incumbentPolicy));
const actualSha256 = frozen.freeze?.actualCoverageRegistrationSha256;
assert.equal(actualSha256, formation.actualCoverageRegistrationSha256);
const actualPolicy = actualSha256 ? publicActualCoveragePolicy(decision.closeAt) : undefined;
assert.equal(actualSha256, actualPolicy?.registrationSha256);
assert.equal(Boolean(frozen.actualCoverageByGroup), Boolean(actualPolicy));
const basePortfolios = publicShadowPortfolios(frozen.pairedRankingsByGroup, Object.keys(frozen.pairedRankingsByGroup), frozen.equalWeightControlsByGroup,
  incumbentPolicy && frozen.matchedIncumbentByGroup
    ? { comparisons: frozen.matchedIncumbentByGroup, rows: frozen.rows, rules: incumbentPolicy } : undefined,
  actualPolicy && frozen.actualCoverageByGroup
    ? { rankings: frozen.actualCoverageByGroup, rows: frozen.rows, rules: actualPolicy } : undefined);
const rankWeightSha256 = frozen.freeze?.rankWeightRegistrationSha256;
assert.equal(rankWeightSha256, formation.rankWeightRegistrationSha256);
const rankWeightPolicy = rankWeightSha256 ? publicRankWeightPolicy(decision.closeAt) : undefined;
assert.equal(rankWeightSha256, rankWeightPolicy?.registrationSha256);
assert.deepEqual(frozen.rankWeightedPortfolios, rankWeightPolicy ? publicRankWeightedPortfolios(basePortfolios, frozen.rows, rankWeightPolicy) : undefined);
const profitability = verifiedPublicProfitabilityFormation(frozen.rows, decision,
  frozen.freeze ? verifyPublicProfitabilityPin(decision, frozen.freeze.receiptSha256, formation.receiptSha256) : undefined,
  frozen.profitabilityFormation);
const portfolios = { ...basePortfolios, ...profitability?.portfolios };

if (prepare) {
  const origin = readFileSync(join(entrySources, "share-intake.json"));
  assert.equal(sha256(origin), formation.receiptSha256["share-intake.json"]);
  const original = JSON.parse(origin.toString("utf8")) as { decision: ExchangeSession; outputLedgerSha256: string };
  assert.deepEqual(original.decision, decision);
  const shares = readFileSync(join(entrySources, "share-ledger.json"));
  assert.equal(sha256(shares), original.outputLedgerSha256);
  const receipt = { ...original, decision: entry, formationDecision: decision, formationShareReceiptSha256: sha256(origin),
    scope: "Next-session price collection anchored to the frozen formation's verified share-class identities." };
  mkdirSync(output);
  writeFileSync(join(output, "share-ledger.json"), shares, { flag: "wx" });
  writeFileSync(join(output, "share-intake.json"), encode(receipt), { flag: "wx" });
  console.log(JSON.stringify({ decision, entry, sha256: sha256(encode(receipt)) }, null, 2));
  process.exit(0);
}

assert.ok(Date.now() >= Date.parse(entry.closeAt), "The registered entry session has not closed.");
const closeBytes = readFileSync(join(entrySources, "quote-crosscheck-official-intake.json"));
const close = JSON.parse(closeBytes.toString("utf8")) as CloseReceipt;
assert.deepEqual(close.decision, entry, "Only the next regular exchange session may supply entry closes.");
assert.ok(close.shaBySource["cta-intake.json"] && close.shaBySource["nasdaq-official-intake.json"],
  "An official-basis close receipt is required.");
const listingSha256 = close.shaBySource[publicCloseListingFile];
const confirmListing = readPublicCloseListingCheck(entrySources, entry.closeAt, listingSha256,
  Boolean(frozen.freeze && formation.receiptSha256[publicCloseListingFile]));
if (frozen.freeze) {
  const entryShareBytes = readFileSync(join(entrySources, "share-intake.json"));
  assert.equal(close.shaBySource["share-intake.json"], sha256(entryShareBytes));
  const target = JSON.parse(entryShareBytes.toString("utf8")) as {
    formationShareReceiptSha256?: string; formationDecision?: ExchangeSession; decision: ExchangeSession;
  };
  assert.equal(target.formationShareReceiptSha256, formation.receiptSha256["share-intake.json"]);
  assert.deepEqual(target.formationDecision, decision);
  assert.deepEqual(target.decision, entry);
}
const quoteBytes = readFileSync(join(entrySources, "quote-crosscheck-official-ledger.json"));
assert.equal(sha256(quoteBytes), close.ledgerSha256);
const quoteRows = JSON.parse(quoteBytes.toString("utf8")) as ClosingMark[];
const quotesBySubject = new Map(quoteRows.map((row) => [`${row.ticker}:${row.cik}`, row]));
assert.equal(quoteRows.length, quotesBySubject.size);
assert.ok(Object.values(portfolios).some(({ intended }) => intended.length), "No ranking was formed.");
const eligible = new Set(Object.values(portfolios).flatMap(({ intended }) => intended.map(({ securityId }) => securityId)));
const selected = frozen.rows.filter(({ securityId }) => eligible.has(securityId));
assert.equal(selected.length, eligible.size);
const quotes = selected.flatMap((row): ProductQuote[] => {
  const matched = quotesBySubject.get(`${row.ticker}:${row.issuerId}`);
  if (matched?.status !== "public-closes-agree-no-split-reported" || !matched.quote || !row.issuerId) return [];
  if (!confirmListing({ ticker: row.ticker, exchange: row.exchange, cik: row.issuerId })) return [];
  const price = Number(matched.quote.close);
  const volume = Number(matched.quote.minimumReportedVolume);
  assert.ok(Number.isFinite(price) && price > 0 && Number.isFinite(volume) && volume > 0);
  assert.ok(row.quote.listedShares !== null && row.quote.listedShares > 0);
  return [{ ticker: row.ticker, exchange: row.exchange, cik: row.issuerId, price, volume, priceAsOf: entry.date,
    marketCap: price * row.quote.listedShares }];
});

const stages = { id: `public-shadow-${date}`, decision, entry };
const official = "Dated CTA primary participant or Nasdaq official close corroborated by the independent daily chart.";
const result = recordProspectiveEntries(stages, selected, portfolios, { observedAt: new Date().toISOString(), provenance: official, quotes });
const source = { forecastReceiptSha256: sha256(formationBytes), decisionLedgerSha256: sha256(decisionBytes),
  entryReceiptSha256: sha256(closeBytes), sourceQuoteLedgerSha256: sha256(quoteBytes),
  ...(listingSha256 ? { sourceListingDirectorySha256: listingSha256 } : {}) };
const receipt = {
  schemaVersion: 1, mode: frozen.freeze ? "registered-public-shadow-entry" : "retrospective-entry-rehearsal",
  decision, entry, ...source, coverage: result.coverage,
  entryStates: Object.fromEntries([...Map.groupBy(result.rows, ({ status }) => status)].map(([status, entries]) => [status, entries.length])),
};
const data = encode({ ...receipt, portfolios, entries: result.rows });
writeFileSync(output, data, { flag: "wx" });
console.log(JSON.stringify({ ...receipt, entryLedgerSha256: sha256(data) }, null, 2));
