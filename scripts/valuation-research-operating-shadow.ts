/** Rehearse the operating model alongside the frozen deployed Amber engine. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { CompanySnapshot } from "../src/lib/finance.ts";
import { loadDatedOperatingBook, type DatedOperatingCompany } from "./valuation-research-dated-operating-book.ts";
import { frozenDeployedProductInput, loadFrozenDeployedEntry } from "./valuation-research-deployed-replay.ts";
import { loadFrozenProduct } from "./valuation-research-frozen-product.ts";
import { registeredChallengerSettings } from "./valuation-research-operating-challenger-parity.ts";
import { operatingChallengerForecasts } from "../src/lib/operating-valuation/valuation-research-operating-challengers.ts";
import { operatingPriceForecasts } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

type ClassPin = { cik: string; ticker: string; exchange: string; securityId: string; exactClass: boolean };
const years = [3, 5, 7];
const methods = ["working", "growthScenarios", "incrementalMargin"] as const;
const finite = (value?: number | null) => typeof value === "number" && Number.isFinite(value) ? value : null;
const positive = (value?: number | null) => (finite(value) ?? 0) > 0;
const issuerTicker = (cik: string, ticker: string) => `${cik.padStart(10, "0")}:${ticker}`;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function isSession(date?: string | null): date is string {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

function alignmentIssue(raw: CompanySnapshot, candidate: DatedOperatingCompany, pin: ClassPin | undefined,
  day: string, close: number, capturedAt: number) {
  if (!pin?.exactClass || pin.exchange !== raw.exchange || issuerTicker(pin.cik, pin.ticker) !== issuerTicker(raw.cik, raw.ticker)) {
    return "share-class-unverified";
  }
  const { filing, comparablePeriods } = candidate;
  const accepted = Date.parse(filing.acceptedAt);
  if (!Number.isFinite(accepted) || accepted >= close || accepted > capturedAt ||
      raw.lastFiling?.accessionNumber !== filing.accession || raw.lastFiling?.periodEnd !== filing.periodEnd ||
      raw.lastFiling?.type !== filing.form) return "different-latest-filing";
  if (!positive(raw.price) || !positive(raw.marketCap) || !positive(candidate.priceUsdPerShare) || !isSession(raw.priceAsOf) ||
      raw.priceAsOf > day || Date.parse(raw.priceAsOf) > capturedAt) return "invalid-archived-quote";
  // The research close is accepted only when the chart shows no intervening class or split event
  // after the comparable filing period ends. Keep the older product quote inside that verified span.
  if (!isSession(comparablePeriods?.current.end) || raw.priceAsOf < comparablePeriods.current.end ||
      (raw.priceAsOf === day && Math.abs(raw.price - candidate.priceUsdPerShare) >= 0.005)) return "quote-basis-mismatch";
  return null;
}

function annualInputMatch(raw: CompanySnapshot, source: DatedOperatingCompany) {
  const annual = raw.annuals.findLast(row => row.fiscalYear !== "TTM"), reported = source.annualRecords[0];
  if (!annual || !reported || !positive(reported.sales) || !positive(reported.op) ||
      annual.periodEndDate !== reported.end || !positive(annual.revenue) || !positive(annual.operatingIncome)) return null;
  // Product fiscal history is expressed in millions; original financial statements are in USD.
  return Math.abs(annual.revenue * 1e6 - reported.sales!) <= 0.5 &&
    Math.abs(annual.operatingIncome! * 1e6 - reported.op!) <= 0.5;
}

function presentEquivalent(futurePrice: number | null, horizon: number, rate: number, discount: number) {
  if (futurePrice === null) return null;
  const equivalent = futurePrice / (1 + rate) ** horizon;
  return { futureUsdPerShare: futurePrice, presentEquivalentUsdPerShare: equivalent, entryCeilingUsdPerShare: equivalent * (1 - discount) };
}

const { values } = parseArgs({ options: {
  manifest: { type: "string" }, objects: { type: "string" }, "formation-inputs": { type: "string" },
  "forecast-book": { type: "string" }, "class-ledger": { type: "string" }, details: { type: "boolean" },
} });
assert.ok(values.manifest && values.objects && values["formation-inputs"] && values["forecast-book"] && values["class-ledger"],
  "Provide --manifest, --objects, --formation-inputs, --forecast-book, and --class-ledger.");
const product = loadFrozenProduct(values.manifest, values.objects);
assert.ok(product.manifest.deployment && product.manifest.code?.deployment, "The snapshot must pin a deployed Amber engine.");
const replayDeployed = await loadFrozenDeployedEntry(product.manifest.code.deployment, values.objects);
const { inputs, book, inputSha256, settings } = loadDatedOperatingBook(values["formation-inputs"], values["forecast-book"]);
const cutoff = Date.parse(inputs.cutoffUtc), rate = book.benchmarkRates[0], discount = book.discount;
assert.ok(isSession(inputs.formation) && inputs.cutoffUtc.startsWith(inputs.formation) && Number.isFinite(cutoff) && product.now <= cutoff,
  "The dated research close must follow the frozen product capture.");
const classBytes = readFileSync(values["class-ledger"]);
assert.equal(digest(classBytes), inputs.sources.screenRegistration.classLedgerSha256, "The dated share-class ledger changed.");
const classRows = JSON.parse(classBytes.toString("utf8")) as ClassPin[];
const exactClasses = new Map(classRows.filter(row => row.exactClass).map(row => [row.securityId, row]));
const researchRows = new Map(inputs.companies.map(row => [issuerTicker(row.issuerId, row.ticker), row]));
const withheldRows = new Map(inputs.withheld.map(row => [issuerTicker(row.issuerId, row.ticker), row.reason]));
const eligibility = new Map(book.companies.map(row => [row.securityId, row.healthyGrowth]));
assert.equal(researchRows.size, inputs.companies.length, "The operating formation contains a duplicated issuer and ticker.");

const researchPath = new URL("../research/valuation/", import.meta.url);
const registrationDigest = (name: string): string =>
  (JSON.parse(readFileSync(new URL(name, researchPath), "utf8")) as { registrationSha256: string }).registrationSha256;
const base = operatingPriceForecasts(inputs, years, settings);
const challengers = new Map(operatingChallengerForecasts(inputs, inputs.formation, years, registeredChallengerSettings(settings,
  registrationDigest("fair-value-growth-scenarios-receipt.json"), registrationDigest("fair-value-incremental-margin-receipt.json")),
).flatMap(({ selected }) => selected.map(row => [row.securityId, row] as const)));
const pairedResearchIds = new Set<string>();
const rows = product.rows.map(({ securityId, snapshot: raw, ledger }) => {
  const archived = raw.annuals.length ? replayDeployed(frozenDeployedProductInput(raw), product.now) : null;
  assert.equal(finite(archived?.fairValue), ledger.deployed?.fairValue ?? null, `${securityId} archived fair value differs from the deployed replay.`);
  assert.equal(finite(archived?.fairValueUpsidePct), ledger.deployed?.fairValueUpsidePct ?? null,
    `${securityId} archived upside differs from the deployed replay.`);
  const common = { securityId, ticker: raw.ticker, archivedQuoteDate: raw.priceAsOf ?? null,
    archivedFairValueUsdPerShare: ledger.deployed?.fairValue ?? null };
  const identity = issuerTicker(raw.cik, raw.ticker), candidate = researchRows.get(identity);
  if (!candidate) {
    const issue = withheldRows.get(identity);
    return issue ? { ...common, status: "withheld-in-formation" as const, issue } : { ...common, status: "outside-formation" as const };
  }
  assert.ok(!pairedResearchIds.has(candidate.securityId), `Multiple product records for ${candidate.securityId}.`);
  pairedResearchIds.add(candidate.securityId);
  if (!eligibility.get(candidate.securityId)) return { ...common, status: "outside-healthy-operating-universe" as const };
  const research = { researchSecurityId: candidate.securityId, marketCapUsd: candidate.capitalizationUsd, quoteUsdPerShare: candidate.priceUsdPerShare };
  const issue = alignmentIssue(raw, candidate, exactClasses.get(candidate.securityId), inputs.formation, cutoff, product.now);
  if (issue) return { ...common, ...research, status: "unpaired" as const, issue };

  const repriced = frozenDeployedProductInput({ ...raw, price: candidate.priceUsdPerShare, priceAsOf: inputs.formation,
    marketCap: raw.marketCap / raw.price * candidate.priceUsdPerShare });
  const incumbent = finite(replayDeployed(repriced, cutoff).fairValue);
  if (incumbent === null) return { ...common, ...research, status: "unpaired" as const, issue: "deployed-engine-withheld" };

  const operating = base.get(candidate.securityId)!, alternatives = challengers.get(candidate.securityId)!;
  return { ...common, ...research, status: "paired" as const, incumbentPresentUsdPerShare: incumbent,
    annualRevenueAndOperatingIncomeAgree: annualInputMatch(raw, candidate),
    horizons: years.map((horizon, index) => ({
      horizon,
      working: presentEquivalent(horizon === 3 ? operating[index].lead : operating[index].capped ?? operating[index].lead, horizon, rate, discount),
      growthScenarios: presentEquivalent(alternatives.growthScenarios.prices[index], horizon, rate, discount),
      incrementalMargin: presentEquivalent(alternatives.incrementalMargin.prices[index], horizon, rate, discount),
    })) };
});

const paired = rows.filter(row => row.status === "paired");
const statusCounts = Object.fromEntries([...Map.groupBy(rows, row => row.status)].map(([status, members]) => [status, members.length]));
const unpairedReasons = Object.fromEntries([...Map.groupBy(rows.flatMap(row => row.status === "unpaired" ? [row] : []),
  row => row.issue)].map(([issue, members]) => [issue, members.length]));
const eligible = inputs.companies.filter(row => eligibility.get(row.securityId));
const absent = eligible.filter(row => !pairedResearchIds.has(row.securityId));
const byCapitalization = Object.fromEntries([50e9, 100e9].map(cap => {
  const group = paired.filter(row => row.marketCapUsd >= cap);
  return [cap, { eligible: eligible.filter(row => row.capitalizationUsd >= cap).length,
    matched: group.length, annualInputsAgree: group.filter(row => row.annualRevenueAndOperatingIncomeAgree).length,
    horizons: years.map((horizon, index) => ({
      horizon,
      methods: Object.fromEntries(methods.map(method => {
        const candidates = group.flatMap(row => {
          const target = row.horizons[index][method];
          return target ? [{ row, target }] : [];
        });
        const incumbent = candidates.filter(({ row }) => row.quoteUsdPerShare <= row.incumbentPresentUsdPerShare * (1 - discount));
        const proposed = candidates.filter(({ row, target }) => row.quoteUsdPerShare <= target.entryCeilingUsdPerShare);
        const priorCalls = new Set(incumbent.map(({ row }) => row.securityId));
        const newCalls = new Set(proposed.map(({ row }) => row.securityId));
        return [method, { comparable: candidates.length, incumbentCalls: incumbent.length, candidateCalls: proposed.length,
          incumbentCallsWithAnnualInputMatch: incumbent.filter(({ row }) => row.annualRevenueAndOperatingIncomeAgree).length,
          candidateCallsWithAnnualInputMatch: proposed.filter(({ row }) => row.annualRevenueAndOperatingIncomeAgree).length,
          added: proposed.filter(({ row }) => !priorCalls.has(row.securityId)).map(({ row }) => row.ticker),
          removed: incumbent.filter(({ row }) => !newCalls.has(row.securityId)).map(({ row }) => row.ticker) }];
      })),
    })) }];
}));

const largestFiveYearDifferences = paired.filter(row => row.marketCapUsd >= 100e9).flatMap(row => {
  const working = row.horizons.find(item => item.horizon === 5)?.working;
  if (!working) return [];
  return [{ ticker: row.ticker, quoteUsdPerShare: row.quoteUsdPerShare, incumbentPresentUsdPerShare: row.incumbentPresentUsdPerShare,
    operatingPresentEquivalentUsdPerShare: working.presentEquivalentUsdPerShare,
    differencePctOfQuote: 100 * (working.presentEquivalentUsdPerShare - row.incumbentPresentUsdPerShare) / row.quoteUsdPerShare,
    annualRevenueAndOperatingIncomeAgree: row.annualRevenueAndOperatingIncomeAgree }];
}).sort((left, right) => Math.abs(right.differencePctOfQuote) - Math.abs(left.differencePctOfQuote)).slice(0, 5);

console.log(JSON.stringify({
  scope: "Offline shadow rehearsal",
  product: { capturedAt: product.capturedAt, deployment: product.manifest.deployment, inputSha256: product.manifest.inputs.sha256,
    archivedForecastsReproduced: rows.length },
  formation: { session: inputs.formation, cutoffUtc: inputs.cutoffUtc, inputSha256, snapshotSha256: inputs.snapshotSha256,
    classLedgerSha256: inputs.sources.screenRegistration.classLedgerSha256 },
  units: { incumbent: "Deployed engine present USD per share replayed at the research close",
    candidate: "Future USD per share discounted at the registered reference rate for comparison",
    capitalization: "The deployed replay preserves its archived implied share count when setting the research quote" },
  referenceRate: rate, minimumDiscount: discount, statusCounts, unpairedReasons,
  unpairedEligibleIssuers: rows.flatMap(row => row.status === "unpaired" ? [{ ticker: row.ticker, reason: row.issue }] : []),
  eligibleResearchIssuersOutsideProduct: absent.map(row => row.ticker),
  byCapitalization, largestFiveYearDifferencesAt100B: largestFiveYearDifferences, ...(values.details ? { rows } : {}),
}, null, 2));
