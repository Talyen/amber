import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  captureEngine, encode, loadCurrentValuationEngine, sha256, withFrozenEngine, type EngineBundle, type EngineManifest,
} from "./valuation-research-engine-archive.ts";
import {
  isClosePreparationTime, isFreezeTime, isPreparationTime, prospectiveQuarter, readProspectiveCalendar, type ProspectiveQuarter,
} from "./valuation-research-prospective-clock.ts";
import {
  corroborateProductQuoteListings, loadProductInputs, loadProductQuotes, verifyCaptureDatabase,
  type ProductInputs, type ProductQuote, type ProductQuoteSnapshot, type SourceCompany,
} from "./valuation-research-live-source.ts";
import { loadScheduledResearchQuotes, requireResearchQuoteCoverage } from "./valuation-research-close-fallback.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";
import { asOfOperatingControl } from "./valuation-research-scoring.ts";
import type { CompanySnapshot, FiveYearScenarioResult, ScenarioAssumptions } from "../src/lib/finance.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { validSecSic } from "../src/lib/valuation-business.ts";
import { isDate } from "./valuation-research-time.ts";
import type { FiscalPeriod } from "./valuation-research-actuals.ts";
import {
  isCheckpointStage, isPreparationStage, listCapturedQuarters, listResearchStages, persistResearchStage, restoreResearchStage,
  listProductReviewStages,
  type ArchiveFolders, type ArchiveStage, type CheckpointStage, type PreparationStage,
} from "./valuation-research-archive-store.ts";
import { mergeBenchmarkEvidence } from "./valuation-research-benchmark-evidence.ts";
import { packageHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-window.ts";
import {
  applySplitCoverageBatch, checkpointAttachmentPins, checkpointSessions, currentCheckpoints, reviewMaturedCohorts, scoreProspectiveCheckpoint,
  type CheckpointEvidence, type CheckpointReceipt, type SplitCoverageBatch,
} from "./valuation-research-checkpoint.ts";
import {
  attachCollectedFundamentals, collectSecCheckpoint, createResearchEdgarDownload, unfinishedOperatingTargets,
} from "./valuation-research-sec-checkpoints.ts";
import type { Horizon } from "./valuation-research-actuals.ts";
import { captureFormationFilingCatalogs, formationFilingEvidence } from "./valuation-research-formation-filings.ts";
import { marketAnchoredFairValue, projectFutureFairValue, type FutureFairValues } from "./valuation-research-future-fair-value.ts";
import { retainedCalendar } from "./valuation-research-calendar-custody.ts";
import { captureProductCheckpointScorer, withFrozenProductCheckpointScorer } from "./valuation-research-frozen-checkpoint-scorer.ts";
import { buildSplitReview, type SplitReviewHorizon } from "./valuation-research-split-review.ts";
import { latestHostedMarketSplitSnapshot } from "./valuation-research-market-split-archive.ts";
import { verifyReviewedSplitSources, type ReviewedSplitBatch } from "./valuation-research-reviewed-split-evidence.ts";
import type { loadHostedProductEntryRevision } from "./valuation-research-product-entry-store.ts";

import { indexedQuotes, recordProspectiveEntries, subject, type VerifiedUnfilled } from "./valuation-research-product-entry.ts";
export { recordProspectiveEntries } from "./valuation-research-product-entry.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const valuationMetadata = resolve(repo, "research/valuation");
const defaultStore = resolve(repo, ".valuation-backtest/snapshots");
const defaultLedger = resolve(valuationMetadata, "prospective");
const dayMs = 86_400_000;

type Model = Awaited<ReturnType<typeof loadCurrentValuationEngine>>;
type Legacy = Awaited<ReturnType<typeof loadLegacyReference>>;
export type Evaluation = {
  route: string | null; lens: ScenarioAssumptions["lens"] | null; earningsFallback: boolean | null;
  assumptions: ScenarioAssumptions | null; fairValue: number | null; fairValueUpsidePct: number | null;
  irrPct: number | null; shareholderIrrPct: number | null; rankShareholderIrrPct: number | null;
  publishedReturnField: "irrPct"; publishedReturnBasis: "Enterprise IRR" | "Equity IRR" | null;
  annualForecasts: FiveYearScenarioResult["annualForecasts"] | null; withholding: string | null;
};
type FutureFairValueVersion = 1;
type FutureValueEstimates = { intrinsic: FutureFairValues; marketAnchored: FutureFairValues };
type FutureFairValueCapture = {
  status: "eligible" | "formation-input-unavailable" | "outside-large-cap" | "non-operating" |
    "profitability-not-established" | "duplicate-issuer";
  incumbent: FutureValueEstimates | null;
  checkout: FutureValueEstimates | null;
};
const futureFairValueVersion: FutureFairValueVersion = 1;
type PinnedBundle = { sha256: string; files: EngineManifest };
type Prepared = {
  schemaVersion: 1; mode: "prospective"; quarter: ProspectiveQuarter; preparedAt: string;
  registrationSha256: string; calendarSha256: string; inputsSha256: string; runtime: string;
  calendarObjectSha256?: string;
  checkout: PinnedBundle; incumbent: PinnedBundle; legacy: PinnedBundle;
  scorerSha256: string;
  futureFairValueVersion?: FutureFairValueVersion;
};
type Readiness = "fresh" | "missing" | "stale" | "unmatched-identity" | "unreconciled-share-basis";
type Quoted = { status: Readiness; price: number | null; quoteDate: string | null; listedShares: number | null };
type Registration = {
  schemaVersion: 1; reference: string; referenceEngine: string; repairedEngine: string; repairedEngineManifest: string;
  referenceEngineManifest: string;
  schedule: { calendar: string; firstFormationClose: string; firstScheduledEntryClose: string };
  formation: { executionPolicy: ExecutionPolicy };
  baselineReview: { absoluteCoverageDropTolerancePctPoints: number; minimumMaturedCohortsPerTarget: number; reviewWithinDays: number };
};
type Costs = { entryBps: number; exitBps: number; reinvestmentBps: number };
type Size = "large" | "mid" | "small";
type ExecutionPolicy = {
  largeMinimumMarketCapUsdMillions: number; midMinimumMarketCapUsdMillions: number;
  broadBenchmark: string; sizeBenchmarks: Record<Size, string>; costsBySize: Record<Size, Costs>;
};
export type ForecastRow = Omit<ReturnType<typeof evaluateRow>, "modelInput"> & {
  cashConversionBasis?: import("./valuation-research-cash-conversion.ts").FormationCashConversion;
};
export type DecisionLedger = ReturnType<typeof buildProspectiveForecasts>;
type DecisionManifest = {
  schemaVersion: 1; mode: "prospective"; quarter: ProspectiveQuarter; frozenAt: string;
  preparationStage?: PreparationStage; inputsObservedAt?: string;
  preparedSha256: string; registrationSha256: string; calendarSha256: string;
  calendarObjectSha256?: string;
  inputsSha256: string; quotesSha256: string; modelInputsSha256: string; runtime: string;
  checkout: PinnedBundle; incumbent: PinnedBundle; legacy: PinnedBundle;
  artifacts: { forecasts: string; portfolios: string }; rosterSize: number;
  futureFairValueVersion?: FutureFairValueVersion;
};

function retain(store: string, bytes: Buffer | string) {
  const digest = sha256(bytes);
  const file = resolve(store, "objects", digest);
  writeOnce(file, bytes, true);
  return digest;
}

function checkedBytes(file: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Malformed research digest.");
  const bytes = readFileSync(file);
  if (sha256(bytes) !== digest) throw new Error(`Research hash mismatch: ${file}.`);
  return bytes;
}

function readObject(store: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid content-addressed research reference.");
  return checkedBytes(resolve(store, "objects", digest), digest);
}

function writeOnce(file: string, bytes: Buffer | string, sameBytesAllowed = false) {
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(resolve(parent, ".stage-"));
  try {
    const candidate = resolve(staging, "artifact");
    writeFileSync(candidate, bytes, { flag: "wx" });
    try {
      linkSync(candidate, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !sameBytesAllowed ||
          sha256(readFileSync(file)) !== sha256(bytes)) throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function readJson<T>(bytes: Buffer): T {
  return JSON.parse(bytes.toString("utf8")) as T;
}

type IndexedQuote = ProductQuote & { listingConfirmed: boolean };

function benchmarkQuote(company: SourceCompany, quote: IndexedQuote | undefined, session: string): Quoted {
  const quoteDate = quote?.priceAsOf ?? null;
  const none = (status: Readiness) => ({ status, price: null, quoteDate, listedShares: null });
  if (!quote) return none("missing");
  if (!quote.listingConfirmed || subject(quote).securityId !== subject(company).securityId) return none("unmatched-identity");
  if (!Number.isFinite(quote.price) || quote.price <= 0 || !quoteDate || !isDate(quoteDate)) return none("missing");
  if (quoteDate !== session) return none("stale");
  const observedShares = quote.marketCap / quote.price;
  const preCloseShares = company.marketCap / company.price;
  // A new quote can follow a split or a newly ingested share count. Use the
  // pre-close unit basis only if it still reconciles to the quoted security.
  if (!Number.isFinite(preCloseShares) || preCloseShares <= 0 || !Number.isFinite(observedShares) || observedShares <= 0 ||
      observedShares / preCloseShares < 2 / 3 || observedShares / preCloseShares > 1.5) {
    return none("unreconciled-share-basis");
  }
  return { status: "fresh", price: quote.price, quoteDate, listedShares: preCloseShares };
}

async function loadLegacyReference(directory: string) {
  type LegacyModel = Pick<typeof import("../src/lib/finance.ts"), "computeScenarioProjection" | "getScenarioDefaults" | "scenarioPresetAssumptions">;
  type LegacyIndex = Pick<typeof import("../src/data/search-index.ts"), "buildSearchIndexEntry">;
  const [model, index] = await Promise.all([
    import(pathToFileURL(resolve(directory, "lib/finance.ts")).href) as Promise<LegacyModel>,
    import(pathToFileURL(resolve(directory, "data/search-index.ts")).href) as Promise<LegacyIndex>,
  ]);
  return { ...model, ...index };
}

function result(
  route: string | null, fallback: boolean | null, assumptions: ScenarioAssumptions | null,
  projection: FiveYearScenarioResult | null, fairValue: number | null, upside: number | null, issue: string | null,
): Evaluation {
  const lens = assumptions?.lens ?? null;
  const enterprise = lens === "fcf" || lens === "ebit";
  return {
    route, lens, earningsFallback: fallback, assumptions,
    fairValue, fairValueUpsidePct: upside,
    irrPct: projection?.irrPct ?? null, shareholderIrrPct: projection?.shareholderIrrPct ?? null,
    rankShareholderIrrPct: (enterprise ? projection?.shareholderIrrPct : projection?.irrPct) ?? null,
    publishedReturnField: "irrPct", publishedReturnBasis: lens === null ? null : enterprise ? "Enterprise IRR" : "Equity IRR",
    annualForecasts: projection?.annualForecasts ?? null, withholding: issue,
  };
}

function evaluateCurrent(raw: CompanySnapshot, clock: number, model: Model) {
  const company = model.resolveLiveValuationInput(raw);
  const { route, earningsFallback, defaults, base, basis } = model.evaluateValuationSnapshot(company, clock);
  const assumptions = model.scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
  return {
    forecast: result(route, earningsFallback, assumptions, base.projection,
      base.valuation?.fairValue ?? null, base.valuation?.upsidePct ?? null, base.issue),
    company, resolvedShares: basis.dilutedShares, basis, projection: base.projection,
  };
}

function withholdFutureFairValue(status: Exclude<FutureFairValueCapture["status"], "eligible">): FutureFairValueCapture {
  return { status, incumbent: null, checkout: null };
}

function futureEstimates(evaluation: ReturnType<typeof evaluateCurrent>, formationClose: number): FutureValueEstimates | null {
  const { basis, projection, forecast } = evaluation;
  if (!forecast.lens || !projection || forecast.withholding) return null;
  const intrinsic = projectFutureFairValue(basis, forecast.lens, projection);
  return { intrinsic, marketAnchored: marketAnchoredFairValue(intrinsic, projection.fairValueToday, formationClose) };
}

function evaluateLegacy(raw: CompanySnapshot, clock: number, model: Legacy) {
  const entry = model.buildSearchIndexEntry(raw, clock);
  const defaults = model.getScenarioDefaults(raw, entry.scenarioBasis);
  const assumptions = entry.baseScenario ?? model.scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
  const projection = entry.baseScenario ? model.computeScenarioProjection(entry.scenarioBasis, assumptions) : null;
  return result(entry.valuationBusiness ?? null, entry.scenarioBasis.model?.earningsFallback ?? false,
    assumptions, projection, entry.fairValue ?? null, entry.fairValueUpsidePct ?? null, entry.fairValueIssue ?? null);
}

function comparableFormationPeriod(company: SourceCompany): FiscalPeriod | null {
  const latest = company.annuals.at(-1);
  if (!latest?.periodEndDate || !isDate(latest.periodEndDate)) return null;
  if (latest.fiscalYear !== "TTM") return "FY";
  if (company.lastFiling.periodEnd !== latest.periodEndDate) return null;
  const fiscal = company.annuals.findLast(({ fiscalYear }) => fiscalYear !== "TTM");
  if (!fiscal?.periodEndDate || !isDate(fiscal.periodEndDate)) return null;
  const days = (Date.parse(latest.periodEndDate) - Date.parse(fiscal.periodEndDate)) / 86_400_000;
  if (days >= 70 && days <= 110) return "Q1";
  if (days >= 150 && days <= 220) return "Q2";
  if (days >= 240 && days <= 310) return "Q3";
  return null;
}

function evaluateRow(company: SourceCompany, quote: IndexedQuote | undefined, quarter: ProspectiveQuarter,
  clock: number, inputs: ProductInputs, availableOn: string,
  versions: { legacy: Legacy; incumbent: Model; checkout: Model }, policy: ExecutionPolicy,
  forwardVersion?: FutureFairValueVersion) {
  const identity = subject(company);
  const quoteAudit = benchmarkQuote(company, quote, quarter.decision.date);
  const latest = company.annuals.at(-1);
  const marketCap = quoteAudit.price === null || quoteAudit.listedShares === null ? null : quoteAudit.price * quoteAudit.listedShares;
  const size: Size | null = marketCap === null ? null : marketCap >= policy.largeMinimumMarketCapUsdMillions ? "large" :
    marketCap >= policy.midMinimumMarketCapUsdMillions ? "mid" : "small";
  const sameDayFiling = company.lastFiling.date === quarter.decision.date;
  const filingEvidence = sameDayFiling && identity.issuerId ?
    formationFilingEvidence(company.lastFiling, identity.issuerId, inputs, quarter.decision) : null;
  const snapshot = {
    ...identity, ticker: company.ticker, exchange: company.exchange, quote: quoteAudit,
    lastFiling: company.lastFiling, latestPeriodEnd: latest?.periodEndDate ?? null,
    marketCap, size, broadBenchmark: policy.broadBenchmark, sizeBenchmark: size ? policy.sizeBenchmarks[size] : null,
    costs: size ? policy.costsBySize[size] : null,
    datedSic: validSecSic(company.businessFacts?.sic ?? company.sic) ?? null,
    ...(filingEvidence ? { filingEvidence } : {}),
  };
  const issue = quoteAudit.status !== "fresh" ? `decision-quote-${quoteAudit.status}` :
    !identity.issuerId ? "unresolved-issuer" :
    !latest ? "no-financials" :
    !isDate(company.lastFiling.date) || company.lastFiling.date > availableOn ||
      !isDate(latest.periodEndDate ?? "") || latest.periodEndDate! > availableOn ? "unreconciled-financial-clock" :
    sameDayFiling && !filingEvidence ? "unverified-formation-day-filing" : null;
  if (issue) {
    const empty = result(null, null, null, null, null, null, issue);
    return { ...snapshot, legacy: empty, incumbent: empty, checkout: empty, controls: null,
      modelInput: null, resolvedShares: null, fundamentalAnchor: null,
      ...(forwardVersion ? { futureFairValue: withholdFutureFairValue("formation-input-unavailable") } : {}) };
  }
  const raw = { ...company, price: quoteAudit.price!, priceAsOf: quoteAudit.quoteDate,
    marketCap: quoteAudit.price! * quoteAudit.listedShares! };
  const checkout = evaluateCurrent(raw, clock, versions.checkout);
  const incumbent = evaluateCurrent(raw, clock, versions.incumbent);
  const forward: FutureFairValueCapture | undefined = !forwardVersion ? undefined :
    size !== "large" ? withholdFutureFairValue("outside-large-cap") :
    incumbent.forecast.route !== "operating" ? withholdFutureFairValue("non-operating") :
    !(Number(latest?.operatingIncome) > 0 && Number(latest?.netIncome) > 0) ?
      withholdFutureFairValue("profitability-not-established") : {
        status: "eligible", incumbent: futureEstimates(incumbent, raw.price), checkout: futureEstimates(checkout, raw.price),
      };
  const fiscalPeriod = comparableFormationPeriod(company);
  const resolved = checkout.resolvedShares;
  const sharesReconcile = resolved > 0 && quoteAudit.listedShares! / resolved >= 2 / 3 &&
    quoteAudit.listedShares! / resolved <= 1.5;
  const fundamentalAnchor = fiscalPeriod && latest && latest.revenue > 0 && latest.periodEndDate
    ? { fiscalPeriod, periodEnd: latest.periodEndDate, revenue: latest.revenue, shares: sharesReconcile ? resolved : null } : null;
  return {
    ...snapshot, legacy: evaluateLegacy(raw, clock, versions.legacy),
    incumbent: incumbent.forecast, checkout: checkout.forecast,
    datedSic: validSecSic(checkout.company.businessFacts?.sic ?? checkout.company.sic) ?? null,
    controls: asOfOperatingControl(checkout.company, {
      decisionPrice: quoteAudit.price, route: checkout.forecast.route === "operating" ? "operating" : null, withholding: null,
    }),
    modelInput: checkout.company,
    resolvedShares: checkout.resolvedShares,
    fundamentalAnchor,
    ...(forward ? { futureFairValue: forward } : {}),
  };
}

export function allFormedPortfolios(rows: ForecastRow[]) {
  const rank = (score: (row: ForecastRow) => number | null): PortfolioSelection =>
    selectTopFifth(rows.flatMap((row) => row.issuerId ? [{ securityId: row.securityId, issuerId: row.issuerId, score: score(row) }] : []), 50);
  const strategies = {
    "legacy-fair-value-gap": rank((row) => row.legacy.fairValueUpsidePct),
    "incumbent-fair-value-gap": rank((row) => row.incumbent.fairValueUpsidePct),
    "incumbent-shareholder-irr": rank((row) => row.incumbent.rankShareholderIrrPct),
    "checkout-fair-value-gap": rank((row) => row.checkout.fairValueUpsidePct),
    "checkout-shareholder-irr": rank((row) => row.checkout.rankShareholderIrrPct),
    "normalized-cash-yield": rank((row) => row.controls?.returnPct ?? null),
  };
  const eligible = [...new Set(Object.values(strategies).flatMap((item) => item.eligible.map(({ securityId }) => securityId)))].sort();
  const jointlyRanked = (signal: "fairValueUpsidePct" | "rankShareholderIrrPct") => {
    const common = rows.flatMap((row) => {
      const { issuerId, securityId, datedSic } = row;
      const before = row.incumbent[signal];
      const after = row.checkout[signal];
      if (!issuerId || datedSic === null || before === null || after === null ||
          !row.incumbent.route || row.incumbent.route !== row.checkout.route) return [];
      return [{ issuerId, securityId, before, after, group: `${row.incumbent.route}/${Math.floor(datedSic / 100)}` }];
    });
    const distinct = new Set(common.map(({ issuerId }) => issuerId)).size;
    const neutral = (side: "before" | "after") => {
      const intended = distinct < 50 ? [] : [...Map.groupBy(common, ({ group }) => group).values()].flatMap((members) => {
        const weighting = members.length / common.length;
        const selected = members.length < 5
          ? members.map(({ securityId }) => ({ securityId, weight: 1 / members.length }))
          : selectTopFifth(members.map(({ securityId, issuerId, [side]: score }) => ({ securityId, issuerId, score }))).intended;
        return selected.map(({ securityId, weight }) => ({ securityId, weight: weight * weighting }));
      });
      return { eligible: common.map(({ issuerId, securityId, group, [side]: score }) => ({ issuerId, securityId, score, group })), intended };
    };
    return {
      before: neutral("before"), after: neutral("after"),
      equal: { eligible: common.map(({ securityId }) => securityId), intended: distinct < 50 ? [] :
        common.map(({ securityId }) => ({ securityId, weight: 1 / common.length })) },
    };
  };
  const neutralGap = jointlyRanked("fairValueUpsidePct");
  const neutralIrr = jointlyRanked("rankShareholderIrrPct");
  return {
    ...strategies,
    "eligible-equal-weight": { eligible, intended: eligible.map((securityId) => ({ securityId, weight: 1 / eligible.length })) },
    "incumbent-fair-value-gap-neutral": neutralGap.before,
    "checkout-fair-value-gap-neutral": neutralGap.after,
    "eligible-fair-value-gap-neutral": neutralGap.equal,
    "incumbent-shareholder-irr-neutral": neutralIrr.before,
    "checkout-shareholder-irr-neutral": neutralIrr.after,
    "eligible-shareholder-irr-neutral": neutralIrr.equal,
  };
}

export function buildProspectiveForecasts(
  quarter: ProspectiveQuarter, inputs: ProductInputs, quotes: ProductQuoteSnapshot, versions: { legacy: Legacy; incumbent: Model; checkout: Model },
  policy: ExecutionPolicy, forwardVersion?: FutureFairValueVersion,
) {
  if (forwardVersion !== undefined && forwardVersion !== futureFairValueVersion) {
    throw new Error("Unsupported future fair-value forecast version.");
  }
  const byTicker = indexedQuotes(quotes);
  const clock = Date.parse(quarter.decision.closeAt);
  const observed = Date.parse(inputs.observedAt);
  const availableOn = exchangeDate(Math.min(observed, clock));
  const roster = inputs.companies.map((row) => evaluateRow(row, byTicker.get(row.ticker), quarter, clock, inputs,
    availableOn, versions, policy, forwardVersion));
  if (!roster.length || new Set(roster.map(({ securityId }) => securityId)).size !== roster.length) {
    throw new Error("Formation needs a nonempty roster of unique security identities.");
  }
  if (forwardVersion) {
    const eligible = Map.groupBy(roster.filter(({ futureFairValue }) => futureFairValue?.status === "eligible"),
      ({ issuerId }) => issuerId);
    for (const shareClasses of eligible.values()) {
      shareClasses.sort((a, b) => b.marketCap! - a.marketCap! || a.securityId.localeCompare(b.securityId));
      for (const duplicate of shareClasses.slice(1)) duplicate.futureFairValue = withholdFutureFairValue("duplicate-issuer");
    }
  }
  const portfolios = allFormedPortfolios(roster);
  const modelInputs: Pick<ReturnType<typeof evaluateRow>, "securityId" | "modelInput">[] = [];
  const rows = roster.map(({ modelInput, ...row }) => {
    modelInputs.push({ securityId: row.securityId, modelInput });
    return row;
  });
  return { rows, portfolios, modelInputs };
}

export function reviewProspectiveForecasts(rows: ForecastRow[], tolerance: number, decisionDate: string) {
  if (!rows.length) throw new Error("No forecast roster for review.");
  const count = <T>(values: T[]) => Object.fromEntries([...Map.groupBy(values, (value) => String(value ?? "none"))]
    .map(([key, matches]) => [key, matches.length]));
  const forecast = (side: "legacy" | "incumbent" | "checkout") => ({
    value: rows.filter((row) => row[side].fairValue !== null).length,
    publishedReturn: rows.filter((row) => row[side].irrPct !== null).length,
    shareholderReturn: rows.filter((row) => row[side].rankShareholderIrrPct !== null).length,
    routes: count(rows.map((row) => row[side].route)), lenses: count(rows.map((row) => row[side].lens)),
    withholding: count(rows.map((row) => row[side].withholding)),
  });
  const incumbent = forecast("incumbent");
  const checkout = forecast("checkout");
  const drivers = rows.flatMap((row) => {
    const previous = row.incumbent;
    const next = row.checkout;
    const difference = previous.fairValue === null || next.fairValue === null ? null : next.fairValue - previous.fairValue;
    const changes: string[] = [];
    for (const key of ["route", "lens", "annualForecasts", "assumptions", "withholding", "publishedReturnField", "publishedReturnBasis"] as const) {
      if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) changes.push(key);
    }
    if (!changes.length && !difference && previous.irrPct === next.irrPct && previous.shareholderIrrPct === next.shareholderIrrPct) return [];
    return [{ securityId: row.securityId, ticker: row.ticker, lastFiling: row.lastFiling,
      afterMinusBeforeFairValuePerShare: difference, changes }];
  }).sort((a, b) => Math.abs(b.afterMinusBeforeFairValuePerShare ?? 0) - Math.abs(a.afterMinusBeforeFairValuePerShare ?? 0));
  const coverageDrops = Object.fromEntries((["value", "publishedReturn", "shareholderReturn"] as const).map((metric) =>
    [metric, 100 * (incumbent[metric] - checkout[metric]) / rows.length]));
  const statementFreshness = count(rows.map(({ latestPeriodEnd }) => {
    if (!latestPeriodEnd || !isDate(latestPeriodEnd) || latestPeriodEnd > decisionDate) return "missing-or-unusable";
    const age = (Date.parse(decisionDate) - Date.parse(latestPeriodEnd)) / 86_400_000;
    return age <= 125 ? "125-days-or-less" : age <= 550 ? "126-to-550-days" : "over-550-days";
  }));
  return {
    roster: rows.length, quote: count(rows.map((row) => row.quote.status)), statementFreshness,
    sizes: count(rows.map((row) => row.size)), legacy: forecast("legacy"), incumbent, checkout,
    coverageDropPctPoints: coverageDrops,
    investigate: Object.values(coverageDrops).some((drop) => drop >= tolerance) ||
      drivers.some(({ changes }) => changes.includes("publishedReturnBasis") || changes.includes("publishedReturnField")),
    changedSecurities: drivers.length, differences: drivers,
  };
}

function configuration(id: string) {
  const registrationBytes = readFileSync(resolve(valuationMetadata, "prospective-registration.json"));
  const registration = readJson<Registration>(registrationBytes);
  const calendarBytes = readFileSync(resolve(valuationMetadata, registration.schedule.calendar));
  const calendar = readProspectiveCalendar(readJson<Parameters<typeof readProspectiveCalendar>[0]>(calendarBytes));
  const quarter = prospectiveQuarter(calendar, id);
  const first = prospectiveQuarter(calendar, "2026q4");
  if (registration.schemaVersion !== 1 || Date.parse(first.decision.closeAt) !== Date.parse(registration.schedule.firstFormationClose) ||
      Date.parse(first.entry.closeAt) !== Date.parse(registration.schedule.firstScheduledEntryClose) ||
      quarter.decision.date < first.decision.date) throw new Error("The requested quarter is outside the registered series.");
  return { registration, calendar, quarter, calendarBytes, registrationBytes, registrationSha256: sha256(registrationBytes),
    calendarSha256: sha256(calendarBytes) };
}

function archiveCalendar(store: string, config: ReturnType<typeof configuration>) {
  return { calendarSha256: config.calendarSha256, calendarObjectSha256: retain(store, config.calendarBytes) };
}

export function sourceFingerprint() {
  return sha256(encode([
    "scripts/valuation-research-prospective.ts", "scripts/valuation-research-engine-archive.ts",
    "scripts/valuation-research-prospective-clock.ts", "scripts/valuation-research-live-source.ts",
    "scripts/valuation-research-formation-filings.ts", "scripts/valuation-research-close-fallback.ts",
    "scripts/valuation-research-partial-quotes.ts",
    "scripts/valuation-research-product-entry.ts",
    "scripts/valuation-research-close-chart.ts",
    "scripts/valuation-research-product-entry-reconciliation.ts", "scripts/valuation-research-product-entry-targeted.ts",
    "scripts/valuation-research-product-entry-store.ts", "scripts/valuation-research-hosted-product-entry-retry.ts",
    "scripts/sync-prices.ts",
    "scripts/valuation-research-archive-store.ts",
    "scripts/valuation-research-checkpoint.ts", "scripts/valuation-research-actuals.ts", "scripts/valuation-research-wealth.ts",
    "scripts/valuation-research-calibration.ts",
    "scripts/valuation-research-sec-checkpoints.ts", "scripts/valuation-research-benchmark-track.ts",
    "scripts/valuation-research-fundamentals.ts", "scripts/valuation-research-calendar-custody.ts",
    "scripts/valuation-research-frozen-checkpoint-scorer.ts", "scripts/valuation-research-hash.ts",
    "scripts/valuation-research-future-fair-value.ts",
    "scripts/valuation-research-fair-value-checkpoint.ts",
    "scripts/valuation-research-fair-value-missing-price.ts",
    "scripts/valuation-research-public-shadow-entry-merge.ts",
    "scripts/valuation-research-scoring.ts", "scripts/valuation-research-portfolio.ts",
    "scripts/valuation-research-time.ts", "src/lib/market-price.ts",
    "src/lib/valuation-business.ts",
  ].map((name) => [name, sha256(readFileSync(resolve(repo, name)))])));
}

function referenceBundles(registration: Registration) {
  const bundle = (archive: string, manifest: string) => {
    const { sha256, files } = readJson<PinnedBundle>(readFileSync(resolve(valuationMetadata, manifest)));
    return { bytes: checkedBytes(resolve(valuationMetadata, archive), sha256), files };
  };
  return {
    incumbent: bundle(registration.repairedEngine, registration.repairedEngineManifest),
    legacy: bundle(registration.referenceEngine, registration.referenceEngineManifest),
  };
}

const currentBundle = () => captureEngine(resolve(repo, "src"), ["lib/finance.ts", "data/live-valuation-inputs.ts"]);

function pinBundle(store: string, engine: EngineBundle): PinnedBundle {
  return { sha256: retain(store, engine.bytes), files: engine.files };
}

function readPinnedBundle(store: string, pinned: PinnedBundle): EngineBundle {
  return { bytes: readObject(store, pinned.sha256), files: pinned.files };
}

function replay(
  bundles: { legacy: EngineBundle; incumbent: EngineBundle; checkout: EngineBundle },
  quarter: ProspectiveQuarter, inputs: ProductInputs, quotes: ProductQuoteSnapshot, policy: ExecutionPolicy,
  forwardVersion?: FutureFairValueVersion,
) {
  return withFrozenEngine(bundles.legacy, async (legacySource) =>
    withFrozenEngine(bundles.incumbent, async (incumbentSource) =>
      withFrozenEngine(bundles.checkout, async (checkoutSource) => {
        const [legacy, incumbent, checkout] = await Promise.all([
          loadLegacyReference(legacySource), loadCurrentValuationEngine(incumbentSource), loadCurrentValuationEngine(checkoutSource),
        ]);
        return buildProspectiveForecasts(quarter, inputs, quotes, { legacy, incumbent, checkout }, policy, forwardVersion);
      })));
}

export type ResearchForecastReplay = {
  quarter: ProspectiveQuarter;
  inputs: ProductInputs;
  quotes: ProductQuoteSnapshot;
  policy: ExecutionPolicy;
  bundles: Parameters<typeof replay>[0];
  futureFairValueVersion?: FutureFairValueVersion;
};

export function replayArchivedResearchForecasts(state: ResearchForecastReplay) {
  return replay(state.bundles, state.quarter, state.inputs, state.quotes, state.policy, state.futureFairValueVersion);
}

export async function replayResearchForecasts(quarter: ProspectiveQuarter, inputs: ProductInputs, quotes: ProductQuoteSnapshot,
  retainInputs?: (state: ResearchForecastReplay) => void, forwardVersion?: FutureFairValueVersion) {
  const config = configuration("2026q4");
  const bundles = { ...referenceBundles(config.registration), checkout: currentBundle() };
  const engineSha256 = Object.fromEntries(Object.entries(bundles).map(([name, { bytes }]) => [name, sha256(bytes)]));
  const state = { bundles, quarter, inputs, quotes, policy: config.registration.formation.executionPolicy,
    ...(forwardVersion ? { futureFairValueVersion: forwardVersion } : {}) };
  const ledger = await replayArchivedResearchForecasts(state);
  retainInputs?.(state);
  return { engineSha256, registrationSha256: config.registrationSha256, ledger,
    ...(forwardVersion ? { futureFairValueVersion: forwardVersion } : {}) };
}

function preparationPath(store: string, id: string, stage: PreparationStage) {
  return resolve(store, "prepared", stage === "prepared-close" ? `${id}-close.json` : `${id}.json`);
}

function preferredPreparation(stages: ReadonlySet<ArchiveStage>) {
  return stages.has("prepared-close") ? "prepared-close" : stages.has("prepared") ? "prepared" : null;
}

async function prepare(store: string, config: ReturnType<typeof configuration>, stage: PreparationStage) {
  const { quarter, registration, registrationSha256 } = config;
  const output = preparationPath(store, quarter.id, stage);
  if (existsSync(output)) throw new Error(`${quarter.id} already has a frozen ${stage} roster.`);
  if (!isPreparationTime(quarter, Date.now())) throw new Error("Prepare during the final hour before the registered exchange close.");
  const references = referenceBundles(registration);
  const checkout = pinBundle(store, currentBundle());
  const legacy = pinBundle(store, references.legacy);
  const incumbent = pinBundle(store, references.incumbent);
  const inputs = await loadProductInputs();
  if (!isPreparationTime(quarter, Date.parse(inputs.observedAt))) {
    throw new Error("The roster and financial snapshot must both precede the registered exchange close.");
  }
  if (stage === "prepared-close" && !isClosePreparationTime(quarter, Date.parse(inputs.observedAt))) {
    throw new Error("The near-close snapshot must come from the last 15 minutes before the decision close.");
  }
  const formationFilingCatalogs = await captureFormationFilingCatalogs(inputs, quarter.decision,
    createResearchEdgarDownload(process.env.SEC_USER_AGENT || "AmberStocks research@amberstocks.com"));
  const now = Date.now();
  if (!isPreparationTime(quarter, now)) {
    throw new Error("The roster and financial snapshot must both precede the registered exchange close.");
  }
  const inputsSha256 = retain(store, encode({ ...inputs, formationFilingCatalogs }));
  const state: Prepared = {
    schemaVersion: 1, mode: "prospective", quarter, preparedAt: new Date(now).toISOString(),
    registrationSha256, ...archiveCalendar(store, config), inputsSha256, runtime: process.version, scorerSha256: sourceFingerprint(),
    checkout, incumbent, legacy, futureFairValueVersion,
  };
  writeOnce(output, encode(state));
  console.log(JSON.stringify({ quarter: quarter.id, stage, inputsObservedAt: inputs.observedAt,
    securities: inputs.companies.length, output }));
}

function publishDecision(directory: string, state: DecisionManifest, forecasts: string, portfolios: string) {
  mkdirSync(dirname(directory), { recursive: true });
  const scratch = mkdtempSync(resolve(dirname(directory), ".stage-"));
  try {
    writeFileSync(resolve(scratch, "forecasts.jsonl"), forecasts, { flag: "wx" });
    writeFileSync(resolve(scratch, "portfolios.json"), portfolios, { flag: "wx" });
    writeFileSync(resolve(scratch, "manifest.json"), JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
    // An existing nonempty cohort directory makes publication fail instead of
    // replacing an earlier freeze. Readers only see the complete directory.
    renameSync(scratch, directory);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function freeze(store: string, ledger: string, config: ReturnType<typeof configuration>, archivedPreparation?: PreparationStage) {
  const { quarter, registrationSha256, calendarSha256 } = config;
  if (!isFreezeTime(quarter, Date.now())) throw new Error("Freeze after the decision close and before the scheduled entry close.");
  const directory = resolve(ledger, quarter.id);
  if (existsSync(directory)) throw new Error(`${quarter.id} already has frozen forecasts and intended positions.`);
  const preparationStage = archivedPreparation ?? (existsSync(preparationPath(store, quarter.id, "prepared-close")) ?
    "prepared-close" : "prepared");
  const preparedBytes = readFileSync(preparationPath(store, quarter.id, preparationStage));
  const prepared = readJson<Prepared>(preparedBytes);
  if (prepared.schemaVersion !== 1 || prepared.mode !== "prospective" ||
      JSON.stringify(prepared.quarter) !== JSON.stringify(quarter) || !isPreparationTime(quarter, Date.parse(prepared.preparedAt)) ||
      prepared.calendarSha256 !== calendarSha256 || prepared.registrationSha256 !== registrationSha256 ||
      prepared.scorerSha256 !== sourceFingerprint() || prepared.runtime !== process.version) {
    throw new Error("The prepared roster, clock, policy, scoring code or runtime no longer matches.");
  }
  const inputs = readJson<ProductInputs>(readObject(store, prepared.inputsSha256));
  if (!isPreparationTime(quarter, Date.parse(inputs.observedAt))) throw new Error("The prepared inputs fall outside the closing window.");
  if (preparationStage === "prepared-close" && !isClosePreparationTime(quarter, Date.parse(inputs.observedAt))) {
    throw new Error("The archived near-close inputs fall outside their capture window.");
  }
  const batch = archivedPreparation
    ? await loadScheduledResearchQuotes(config.calendar, quarter.decision, () => inputs.companies)
    : await loadProductQuotes(quarter.decision.date);
  if (!isFreezeTime(quarter, Date.parse(batch.observedAt))) throw new Error("The quote snapshot was observed outside the formation window.");
  const quotes = await corroborateProductQuoteListings(batch);
  if (archivedPreparation) requireResearchQuoteCoverage(quotes, inputs.companies, quarter.decision);
  const quotesSha256 = retain(store, encode(quotes));
  const bundles = { checkout: readPinnedBundle(store, prepared.checkout), incumbent: readPinnedBundle(store, prepared.incumbent),
    legacy: readPinnedBundle(store, prepared.legacy) };
  const result = await replay(bundles, quarter, inputs, quotes, config.registration.formation.executionPolicy,
    prepared.futureFairValueVersion);
  if (!result.rows.some(({ quote }) => quote.status === "fresh")) throw new Error("The product database has no verified decision-session closes yet.");
  const forecasts = result.rows.map(encode).join("");
  const portfolios = encode(result.portfolios);
  const modelInputsSha256 = retain(store, encode(result.modelInputs));
  const preparedSha256 = retain(store, preparedBytes);
  const now = Date.now();
  if (!isFreezeTime(quarter, now)) throw new Error("The next session closed before the forecasts could be frozen.");
  const manifest: DecisionManifest = {
    schemaVersion: 1, mode: "prospective", quarter, frozenAt: new Date(now).toISOString(), preparedSha256,
    preparationStage, inputsObservedAt: inputs.observedAt,
    registrationSha256, ...archiveCalendar(store, config), inputsSha256: prepared.inputsSha256, quotesSha256, modelInputsSha256,
    runtime: process.version, checkout: prepared.checkout, incumbent: prepared.incumbent, legacy: prepared.legacy,
    artifacts: { forecasts: sha256(forecasts), portfolios: sha256(portfolios) }, rosterSize: result.rows.length,
    ...(prepared.futureFairValueVersion ? { futureFairValueVersion: prepared.futureFairValueVersion } : {}),
  };
  publishDecision(directory, manifest, forecasts, portfolios);
  console.log(JSON.stringify({ quarter: quarter.id, stage: "forecasts-frozen", securities: result.rows.length, directory }));
}

function readDecision(ledger: string, quarter: ProspectiveQuarter) {
  const directory = resolve(ledger, quarter.id);
  const manifestBytes = readFileSync(resolve(directory, "manifest.json"));
  const manifest = readJson<DecisionManifest>(manifestBytes);
  if (manifest.schemaVersion !== 1 || manifest.mode !== "prospective" ||
      (manifest.futureFairValueVersion !== undefined && manifest.futureFairValueVersion !== futureFairValueVersion) ||
      JSON.stringify(manifest.quarter) !== JSON.stringify(quarter) || !isFreezeTime(quarter, Date.parse(manifest.frozenAt))) {
    throw new Error("The decision ledger is not a timely prospective freeze for this quarter.");
  }
  const forecasts = checkedBytes(resolve(directory, "forecasts.jsonl"), manifest.artifacts.forecasts)
    .toString("utf8").trim().split("\n").map((line) => JSON.parse(line)) as ForecastRow[];
  const portfolios = readJson<DecisionLedger["portfolios"]>(checkedBytes(resolve(directory, "portfolios.json"), manifest.artifacts.portfolios));
  if (forecasts.length !== manifest.rosterSize) throw new Error("Forecast ledger roster count changed.");
  if (forecasts.some((row) => Boolean(row.futureFairValue) !== Boolean(manifest.futureFairValueVersion))) {
    throw new Error("Forecast rows do not match the frozen future fair-value version.");
  }
  return { manifest, manifestSha256: sha256(manifestBytes), forecasts, portfolios, directory };
}

async function appendEntries(store: string, ledger: string, config: ReturnType<typeof configuration>, {
  exceptionPath, scheduledCapture = false,
}: { exceptionPath?: string; scheduledCapture?: boolean } = {}) {
  const { quarter } = config;
  if (Date.now() < Date.parse(quarter.entry.closeAt)) throw new Error("The scheduled entry session has not closed.");
  const decision = readDecision(ledger, quarter);
  const path = resolve(decision.directory, "entry.json");
  if (existsSync(path)) throw new Error("The cohort already has an immutable entry receipt.");
  let roster: SourceCompany[] = [];
  const batch = scheduledCapture
    ? await loadScheduledResearchQuotes(config.calendar, quarter.entry, async () => {
      const { inputsSha256, preparationStage = "prepared" } = decision.manifest;
      if (!existsSync(resolve(store, "objects", inputsSha256))) {
        await restoreResearchStage({ store, ledger }, quarter.id, preparationStage, writeOnce);
      }
      roster = readJson<ProductInputs>(readObject(store, inputsSha256)).companies;
      return roster;
    })
    : await loadProductQuotes(quarter.entry.date);
  const quotes = await corroborateProductQuoteListings(batch);
  if (scheduledCapture) requireResearchQuoteCoverage(quotes, roster, quarter.entry);
  const evidence = exceptionPath ? readFileSync(exceptionPath) : null;
  const exceptions = evidence ? readJson<VerifiedUnfilled[]>(evidence) : [];
  const entries = recordProspectiveEntries(quarter, decision.forecasts, decision.portfolios, quotes, exceptions);
  if (Date.now() < Date.parse(quarter.entry.closeAt) + 2 * 86_400_000 && !entries.rows.some(({ status }) => status !== "unresolved")) {
    throw new Error("The product database has no verified entry-session evidence yet.");
  }
  writeOnce(path, JSON.stringify({
    schemaVersion: 1, quarter: quarter.id, recordedAt: new Date(Date.now()).toISOString(), ...archiveCalendar(store, config),
    decisionManifestSha256: decision.manifestSha256, quoteEvidenceSha256: retain(store, encode(quotes)),
    unfilledEvidenceSha256: evidence ? retain(store, evidence) : null, ...entries,
  }, null, 2) + "\n");
  console.log(JSON.stringify({ quarter: quarter.id, stage: "entry-recorded", coverage: entries.coverage, path }));
}

function reviewDeadline(config: ReturnType<typeof configuration>) {
  return Date.parse(config.quarter.decision.closeAt) + config.registration.baselineReview.reviewWithinDays * dayMs;
}

function reviewQuarter(folders: ArchiveFolders, config: ReturnType<typeof configuration>) {
  const { quarter, registration } = config;
  const decision = readDecision(folders.ledger, quarter);
  const entry = resolve(decision.directory, "entry.json");
  const receipt = existsSync(entry) ? readJson<{
    decisionManifestSha256: string; coverage: ReturnType<typeof recordProspectiveEntries>["coverage"];
  }>(readFileSync(entry)) : null;
  if (receipt && receipt.decisionManifestSha256 !== decision.manifestSha256) throw new Error("The entry receipt belongs to another freeze.");
  const reviewedAt = Date.now();
  const deadline = reviewDeadline(config);
  return {
    schemaVersion: 1, quarter: quarter.id, decisionManifestSha256: decision.manifestSha256, ...archiveCalendar(folders.store, config),
    reviewedAt: new Date(reviewedAt).toISOString(), reviewDeadline: new Date(deadline).toISOString(),
    reviewTimeliness: reviewedAt <= deadline ? "on-time" : "late",
    ...reviewProspectiveForecasts(decision.forecasts, registration.baselineReview.absoluteCoverageDropTolerancePctPoints, quarter.decision.date),
    entry: receipt?.coverage ?? null,
  };
}

type FrozenDecision = ReturnType<typeof readDecision>;
type ProductEntryReceipt = ReturnType<typeof recordProspectiveEntries> & {
  schemaVersion: number; quarter: string; recordedAt: string; decisionManifestSha256: string;
  quoteEvidenceSha256: string; unfilledEvidenceSha256: string | null;
};

async function readProductCheckpointEntry(decision: FrozenDecision, useArchive: boolean, pin?: string, observedBy = Date.now()) {
  const bytes = readFileSync(resolve(decision.directory, "entry.json"));
  const originalSha256 = sha256(bytes);
  const original = readJson<ProductEntryReceipt>(bytes);
  if (original.schemaVersion !== 1 || original.quarter !== decision.manifest.quarter.id ||
      original.decisionManifestSha256 !== decision.manifestSha256 ||
      !(Date.parse(original.recordedAt) >= Date.parse(decision.manifest.quarter.entry.closeAt) &&
        Date.parse(original.recordedAt) <= observedBy)) {
    throw new Error("The checkpoint requires a frozen entry receipt for the exact registered session.");
  }
  const archived = async (): Promise<Awaited<ReturnType<typeof loadHostedProductEntryRevision>>> => {
    if (pin === originalSha256 || !useArchive) return null;
    const { loadHostedProductEntryHead, loadHostedProductEntryRevision } = await import("./valuation-research-product-entry-store.ts");
    return pin ? loadHostedProductEntryRevision(decision.manifest.quarter.id, pin, observedBy)
      : loadHostedProductEntryHead(decision.manifest.quarter.id, observedBy);
  };
  const revision = await archived();
  if (revision && (pin || revision.receipt.sourceAttemptSha256.length > 1)) {
    if (revision.receipt.originalEntrySha256 !== originalSha256 ||
        revision.receipt.decisionManifestSha256 !== decision.manifestSha256) {
      throw new Error("The entry revision belongs to a different original freeze.");
    }
    return { sha256: revision.sha256, rows: revision.receipt.rows, coverage: revision.receipt.coverage, ancestry: revision.ancestry };
  }
  if (pin && pin !== originalSha256) throw new Error("The checkpoint's pinned product entry revision is unavailable.");
  return { sha256: originalSha256, rows: original.rows, coverage: original.coverage, ancestry: [] };
}

/** Recompute archived outcomes from their original clock, inputs and verified parent. */
async function replayProductReviewCheckpoints(folders: ArchiveFolders, config: ReturnType<typeof configuration>,
  decision: FrozenDecision, now: number, trustedScorerRef?: string) {
  const receipts = await readCheckpointReceipts(decision, true);
  currentCheckpoints(receipts);
  const byEvidence = new Map(receipts.map((item) => [item.evidenceSha256, item]));
  const replayed = new Set<string>();
  async function verify(item: CheckpointReceipt) {
    if (replayed.has(item.evidenceSha256)) return;
    const prior = item.supersedes && byEvidence.get(item.supersedes.sha256);
    if (prior) await verify(prior);
    const recordedAt = Date.parse(item.recordedAt);
    const proof = readJson<CheckpointEvidence>(readObject(folders.store, item.evidenceSha256));
    if (!(recordedAt <= now) || !isDeepStrictEqual(item.supersedes, proof.supersedes)) {
      throw new Error("The archived product checkpoint has invalid review timing or lineage.");
    }
    const embedded = item.calendarObjectSha256 && readObject(folders.store, item.calendarObjectSha256).toString("base64");
    const calendarBytes = retainedCalendar(item.calendarSha256, config.calendarBytes, embedded);
    const entry = await readProductCheckpointEntry(decision, true, item.entrySha256, Date.parse(proof.observedAt));
    async function score(scorer: { scoreProspectiveCheckpoint: typeof scoreProspectiveCheckpoint },
      clock: { readProspectiveCalendar: typeof readProspectiveCalendar; prospectiveQuarter: typeof prospectiveQuarter }) {
      const calendar = clock.readProspectiveCalendar(readJson<Parameters<typeof readProspectiveCalendar>[0]>(calendarBytes));
      const quarter = clock.prospectiveQuarter(calendar, item.quarter);
      if (!isDeepStrictEqual(quarter, decision.manifest.quarter)) throw new Error("The checkpoint calendar changed its formation clocks.");
      return scorer.scoreProspectiveCheckpoint({
        quarter, calendar, decisionManifestSha256: decision.manifestSha256, entrySha256: entry.sha256, entries: entry.rows,
        entryAncestry: entry.ancestry, forecasts: decision.forecasts, portfolios: decision.portfolios,
        evidence: proof, directory: decision.directory, now: recordedAt, prior,
        retainRaw: sha256, findRetainedRaw: (digest) => readObject(folders.store, digest),
      });
    }
    const result = item.scorerObjectSha256
      ? await withFrozenProductCheckpointScorer(readObject(folders.store, item.scorerObjectSha256), score,
        { repoRoot: repo, trustedRef: trustedScorerRef })
      : await score({ scoreProspectiveCheckpoint }, { readProspectiveCalendar, prospectiveQuarter });
    if (!isDeepStrictEqual(readJson(Buffer.from(encode(result))), item.result)) {
      throw new Error("The archived product checkpoint result does not replay.");
    }
    replayed.add(item.evidenceSha256);
  }
  for (const receipt of receipts) await verify(receipt);
  return receipts;
}

export function productQuarterlyReviewWindow(now: number) {
  const config = configuration("2026q4");
  const today = exchangeDate(now);
  if (today > config.calendar.through) throw new Error("Extend the registered exchange calendar before reviewing.");
  const [year, month] = today.split("-").map(Number);
  const current = year * 4 + Math.floor((month - 1) / 3);
  const quarters: ProspectiveQuarter[] = [];
  let latest: { quarter: string; reviewOpensAt: string; reviewDueAt: string } | undefined;
  for (let index = 2026 * 4 + 3; index < current; index++) {
    const quarter = prospectiveQuarter(config.calendar, `${Math.floor(index / 4)}q${index % 4 + 1}`);
    const deadline = Date.parse(quarter.decision.closeAt) + config.registration.baselineReview.reviewWithinDays * dayMs;
    const entry = Date.parse(quarter.entry.closeAt);
    const start = entry + Math.max(0, Math.floor((deadline - entry) / 2));
    if (start > now) continue;
    quarters.push(quarter);
    latest = { quarter: quarter.id, reviewOpensAt: new Date(start).toISOString(), reviewDueAt: new Date(deadline).toISOString() };
  }
  return { config, quarters, latest };
}

/** Selective replay for the hosted review. No archive writes take place here. */
export async function buildHostedProductReview(window: ReturnType<typeof productQuarterlyReviewWindow>, now: number,
  stages: Awaited<ReturnType<typeof listProductReviewStages>>, entryPins: readonly { quarter: string; sha256: string }[],
  trustedScorerRef?: string) {
  const { config } = window;
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-hosted-product-review-"));
  const folders = { store: resolve(temporary, "objects"), ledger: resolve(temporary, "ledger") };
  try {
    const byQuarter = Map.groupBy(stages, ({ quarter }) => quarter);
    const entries = new Map(entryPins.map(({ quarter, sha256 }) => [quarter, sha256]));
    const archiveIssues: { quarter: string; issue: string }[] = [];
    const formations = [];
    const cohorts = [];
    for (const quarter of window.quarters) {
      const pinned = byQuarter.get(quarter.id) ?? [];
      const revision = entries.get(quarter.id);
      if (!pinned.some(({ stage }) => stage === "decision")) {
        if (pinned.length || revision) throw new Error("Product review inputs require their original archived decision.");
        archiveIssues.push({ quarter: quarter.id, issue: "missing-decision" });
        continue;
      }
      const hasEntry = pinned.some(({ stage }) => stage === "entry");
      if (!hasEntry) {
        if (pinned.some(({ stage }) => isCheckpointStage(stage)) || revision) {
          throw new Error("Product review outcomes require their original archived entry.");
        }
        archiveIssues.push({ quarter: quarter.id, issue: "missing-entry" });
      }
      for (const { stage, sha256: expectedSha256 } of pinned) {
        await restoreResearchStage(folders, quarter.id, stage, writeOnce, { expectedSha256 });
      }
      const decision = readDecision(folders.ledger, quarter);
      const { differences, ...drift } = reviewProspectiveForecasts(decision.forecasts,
        config.registration.baselineReview.absoluteCoverageDropTolerancePctPoints, quarter.decision.date);
      const changedBy = Object.fromEntries([...Map.groupBy(differences.flatMap(({ changes }) => changes), (driver) => driver)]
        .map(([driver, matches]) => [driver, matches.length]));
      let entry = null;
      if (hasEntry) {
        const raw = readFileSync(resolve(decision.directory, "entry.json"));
        const original = readJson<ProductEntryReceipt>(raw);
        const quotes = readJson<ProductQuoteSnapshot>(readObject(folders.store, original.quoteEvidenceSha256));
        const unfilled = original.unfilledEvidenceSha256 === null ? [] :
          readJson<VerifiedUnfilled[]>(readObject(folders.store, original.unfilledEvidenceSha256));
        const replay = recordProspectiveEntries(quarter, decision.forecasts, decision.portfolios, quotes, unfilled);
        if (!isDeepStrictEqual(replay.rows, original.rows) || !isDeepStrictEqual(replay.coverage, original.coverage) ||
            !(Date.parse(quotes.observedAt) <= Date.parse(original.recordedAt))) {
          throw new Error("The original product entry does not replay.");
        }
        entry = await readProductCheckpointEntry(decision, true, revision ?? sha256(raw), now);
      }
      const checkpoints = await replayProductReviewCheckpoints(folders, config, decision, now, trustedScorerRef);
      formations.push({ quarter: quarter.id, decisionManifestSha256: decision.manifestSha256,
        entrySha256: entry?.sha256 ?? null, entryCoverage: entry?.coverage ?? null, drift: { ...drift, changedBy } });
      cohorts.push({ quarter, digest: decision.manifestSha256, model: decision.manifest.checkout.sha256,
        prior: decision.manifest.incumbent.sha256, investigateDrift: drift.investigate, checkpoints });
    }
    return { ...reviewMaturedCohorts({ cohorts, calendar: config.calendar, now,
      minimumMaturedCohorts: config.registration.baselineReview.minimumMaturedCohortsPerTarget }), formations, archiveIssues };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

async function readCheckpointReceipts(decision: FrozenDecision, useArchive: boolean) {
  const root = resolve(decision.directory, "checkpoints");
  if (!existsSync(root)) return [];
  const files = readdirSync(root).filter((file) => isCheckpointStage(file.slice(0, -5)) && file.endsWith(".json"));
  const receipts = [];
  const entryVersions = new Map<string, { ancestry: string[]; observedBy: number }>();
  for (const file of files) {
    const receipt = readJson<CheckpointReceipt>(readFileSync(resolve(root, file)));
    if (receipt.schemaVersion !== 1 || receipt.quarter !== decision.manifest.quarter.id ||
        receipt.decisionManifestSha256 !== decision.manifestSha256 ||
        file !== `checkpoint-${receipt.result.horizon}-${receipt.evidenceSha256}.json`) {
      throw new Error("A checkpoint artifact no longer matches its decision, entry or evidence identity.");
    }
    const observedBy = Date.parse(receipt.result.observedAt);
    const cached = entryVersions.get(receipt.entrySha256);
    if (!cached || !(cached.observedBy <= observedBy)) {
      const entry = await readProductCheckpointEntry(decision, useArchive, receipt.entrySha256, observedBy);
      entryVersions.set(receipt.entrySha256, { ancestry: entry.ancestry, observedBy });
    }
    receipts.push(receipt);
  }
  const byEvidence = new Map(receipts.map((receipt) => [receipt.evidenceSha256, receipt]));
  for (const receipt of receipts) {
    const parent = receipt.supersedes && byEvidence.get(receipt.supersedes.sha256);
    if (parent && parent.entrySha256 !== receipt.entrySha256 &&
        !entryVersions.get(receipt.entrySha256)?.ancestry.includes(parent.entrySha256)) {
      throw new Error("A checkpoint cannot move to an older or unrelated product entry version.");
    }
  }
  return receipts;
}

async function restoreCheckpointState(folders: ArchiveFolders, quarter: ProspectiveQuarter) {
  const remote = await listResearchStages(quarter.id);
  for (const stage of ["decision", "entry", ...[...remote].filter(isCheckpointStage)] as const) {
    await restoreResearchStage(folders, quarter.id, stage, writeOnce);
  }
  return remote;
}

async function appendCheckpoint(folders: ArchiveFolders, config: ReturnType<typeof configuration>,
  path: string, useArchive: boolean, restored?: Set<ArchiveStage>, options: { verifyOnly?: boolean; quiet?: boolean } = {}) {
  const { quarter } = config;
  const remote = useArchive ? restored ?? await restoreCheckpointState(folders, quarter) : new Set<ArchiveStage>();
  const decision = readDecision(folders.ledger, quarter);
  const evidenceBytes = readFileSync(path);
  const evidenceSha256 = sha256(evidenceBytes);
  const evidence = readJson<CheckpointEvidence>(evidenceBytes);
  const stage: CheckpointStage = `checkpoint-${evidence.horizon}-${evidenceSha256}`;
  if (!isCheckpointStage(stage)) throw new Error("Unknown prospective checkpoint horizon.");
  const previous = await readCheckpointReceipts(decision, useArchive);
  const { sha256: entrySha256, rows: entries, ancestry } =
    await readProductCheckpointEntry(decision, useArchive, evidence.entrySha256, Date.parse(evidence.observedAt));
  if (previous.some((receipt) => receipt.evidenceSha256 === evidenceSha256)) {
    if (useArchive && !remote.has(stage) && !options.verifyOnly) await persistResearchStage(folders, quarter.id, stage);
    if (!options.quiet) console.log(JSON.stringify({ quarter: quarter.id, stage, unchanged: true }));
    return { stage, unchanged: true as const };
  }
  const head = currentCheckpoints(previous).get(evidence.horizon);
  if (head ? head.evidenceSha256 !== evidence.supersedes?.sha256 || !evidence.supersedes.reason?.trim() : evidence.supersedes) {
    throw new Error("A new version must cite the current checkpoint evidence digest and explain the revision.");
  }
  const content = scoreProspectiveCheckpoint({
    quarter, calendar: config.calendar, decisionManifestSha256: decision.manifestSha256, entrySha256,
    forecasts: decision.forecasts, portfolios: decision.portfolios, entries, entryAncestry: ancestry,
    evidence, directory: dirname(resolve(path)), now: Date.now(), retainRaw: (bytes) => retain(folders.store, bytes),
    findRetainedRaw: (digest) => readObject(folders.store, digest), prior: head,
  });
  const archivedLegacySources = new Set(previous.flatMap((receipt) => receipt.secSourceObjects ?? []));
  const observationSha = evidence.secCollection?.observationSha256;
  const observation = observationSha ? readJson<{ quarter: string; horizon: Horizon; observedAt: string;
    issuers: { evidence: { sha256: string }[] }[] }>(readObject(folders.store, observationSha)) : null;
  if (observation && (observation.quarter !== quarter.id || observation.horizon !== evidence.horizon ||
      observation.observedAt !== evidence.secCollection?.observedAt)) {
    throw new Error("The SEC source observation belongs to a different checkpoint collection.");
  }
  const previousRows = new Map(head?.result.rows.map(({ securityId, actual }) => [securityId, actual]));
  const sourceObjects = evidence.rows.flatMap(({ securityId, actuals }) => {
    if (!actuals) return [];
    const inherited = previousRows.get(securityId);
    const hasLegacyManualParent = head && !head.sourceObjectSha256s && inherited &&
      JSON.stringify(inherited.source) === JSON.stringify(actuals);
    return checkpointAttachmentPins(actuals).map(({ sha256 }) => sha256)
      .filter((digest) => !hasLegacyManualParent || archivedLegacySources.has(digest) ||
        existsSync(resolve(folders.store, "objects", digest)));
  });
  sourceObjects.push(...(evidence.sources.wealth?.supportingFiles ?? []).map(({ sha256 }) => sha256));
  sourceObjects.push(...(evidence.sources.fundamentals?.supportingFiles ?? []).map(({ sha256 }) => sha256));
  if (observationSha && observation) {
    const raw = observation.issuers.flatMap(({ evidence }) => evidence.map(({ sha256 }) => sha256));
    sourceObjects.push(observationSha, ...raw.filter((digest) => !archivedLegacySources.has(observationSha) ||
      existsSync(resolve(folders.store, "objects", digest))));
  }
  const sourceObjectSha256s = [...new Set(sourceObjects)].sort();
  const scorer = useArchive && !options.verifyOnly ? captureProductCheckpointScorer(repo) : undefined;
  const receipt: CheckpointReceipt = {
    schemaVersion: 1, quarter: quarter.id, decisionManifestSha256: decision.manifestSha256, entrySha256,
    evidenceSha256: retain(folders.store, evidenceBytes), recordedAt: new Date(Date.now()).toISOString(),
    ...archiveCalendar(folders.store, config), scorerSha256: sourceFingerprint(), runtime: process.version,
    ...(scorer ? { scorerObjectSha256: retain(folders.store, scorer.bytes) } : {}),
    supersedes: evidence.supersedes, sourceObjectSha256s: sourceObjectSha256s.length ? sourceObjectSha256s : undefined,
    result: content,
  };
  currentCheckpoints([...previous, receipt]);
  if (options.verifyOnly) return { stage, unchanged: false as const, verified: true as const, result: content };
  const receiptBytes = JSON.stringify(receipt, null, 2) + "\n";
  if (useArchive) {
    const scratch = mkdtempSync(resolve(tmpdir(), "amber-checkpoint-archive-"));
    const pending = { store: folders.store, ledger: resolve(scratch, "ledger") };
    try {
      writeOnce(archivePath(pending, quarter.id, stage), receiptBytes);
      await persistResearchStage(pending, quarter.id, stage);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  writeOnce(archivePath(folders, quarter.id, stage), receiptBytes);
  if (!options.quiet) console.log(JSON.stringify({ quarter: quarter.id, stage, outcomeRows: content.rows.length }));
  return { stage, unchanged: false as const, verified: true as const, result: content };
}

/** Verify a complete hosted benchmark window and optionally append its checkpoint. */
export async function productBenchmarkCheckpoint(quarterId: string, horizon: 3 | 5 | 7, publish: boolean,
  options: { calendar?: ReturnType<typeof readProspectiveCalendar>; packageWindow?: typeof packageHostedBenchmarkWindow } = {}) {
  if (![3, 5, 7].includes(horizon)) throw new Error("Product benchmark horizons are 3, 5 and 7 years.");
  const configured = configuration(quarterId);
  const config = options.calendar ? { ...configured, calendar: options.calendar } : configured;
  const now = Date.now();
  const dates = checkpointSessions(config.quarter, config.calendar, horizon);
  if (!dates.execution || Date.parse(dates.execution.closeAt) > now) {
    throw new Error("The product benchmark checkpoint has not matured.");
  }
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-product-benchmark-checkpoint-"));
  const folders = { store: resolve(temporary, "objects"), ledger: resolve(temporary, "ledger") };
  try {
    return await withCheckpointLock(folders, config.quarter, async () => {
      const remote = await restoreCheckpointState(folders, config.quarter);
      const decision = readDecision(folders.ledger, config.quarter);
      const previous = await readCheckpointReceipts(decision, true);
      const head = currentCheckpoints(previous).get(horizon);
      const entry = await readProductCheckpointEntry(decision, true, head?.entrySha256, now);
      const packageDirectory = resolve(temporary, "benchmark");
      await (options.packageWindow ?? packageHostedBenchmarkWindow)(config.calendar, config.quarter.decision.date,
        dates.execution!.date, packageDirectory, now);
      const packageBytes = readFileSync(resolve(packageDirectory, "benchmark-package.json"));
      const provenanceBytes = readFileSync(resolve(packageDirectory, "hosted-benchmark-window.json"));
      const packageReceipt = readJson<{ supportingFiles: { name: string }[] }>(packageBytes);
      const files = new Map(packageReceipt.supportingFiles.map(({ name }) => {
        if (!/^benchmark-[a-f0-9]{64}$/.test(name)) throw new Error("Invalid benchmark attachment name.");
        return [name, readFileSync(resolve(packageDirectory, name))] as const;
      }));
      const requiredBenchmarks = [...new Set(decision.forecasts.flatMap(({ broadBenchmark, sizeBenchmark }) =>
        sizeBenchmark ? [broadBenchmark, sizeBenchmark] : [broadBenchmark]))].sort();
      const result = mergeBenchmarkEvidence({
        quarter: config.quarter, calendar: config.calendar, horizon, decisionManifestSha256: decision.manifestSha256,
        entrySha256: entry.sha256, observedAt: now, requiredBenchmarks, packageBytes, provenanceBytes, files,
        ...(head ? { previous: { evidenceSha256: head.evidenceSha256,
          evidenceBytes: readObject(folders.store, head.evidenceSha256) } } : {}),
        readPreviousObject: (hash) => readObject(folders.store, hash),
      });
      if (result.status === "unchanged") {
        return { status: "benchmark-checkpoint-current" as const, quarter: quarterId, horizon, evidenceSha256: result.evidenceSha256 };
      }
      const attachments = resolve(temporary, "attachments");
      mkdirSync(attachments, { recursive: true, mode: 0o700 });
      for (const attachment of result.attachments) writeOnce(resolve(attachments, attachment.name), attachment.bytes);
      const manifest = resolve(attachments, "checkpoint-evidence.json");
      writeOnce(manifest, encode(result.evidence));
      const checked = await appendCheckpoint(folders, config, manifest, true, remote, { verifyOnly: !publish, quiet: true });
      return { status: publish ? "benchmark-checkpoint-published" as const : "benchmark-checkpoint-verified" as const,
        quarter: quarterId, horizon, stage: checked.stage, unchanged: checked.unchanged };
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function reconcileSplits(folders: ArchiveFolders, config: ReturnType<typeof configuration>, path: string, archive: boolean,
  options: { verifyOnly?: boolean; reviewed?: boolean; trustedScorerRef?: string } = {}) {
  const { quarter } = config;
  const { verifyOnly, reviewed, trustedScorerRef } = options;
  const now = Date.now();
  const bytes = readFileSync(path);
  const batch = readJson<SplitCoverageBatch>(bytes);
  const remote = archive ? await restoreCheckpointState(folders, quarter) : undefined;
  const decision = readDecision(folders.ledger, quarter);
  const checkpoints = reviewed
    ? await replayProductReviewCheckpoints(folders, config, decision, now, trustedScorerRef)
    : await readCheckpointReceipts(decision, archive);
  const head = currentCheckpoints(checkpoints).get(batch.horizon);
  if (!head) throw new Error("Collect the first-reported filing checkpoint before reconciling splits.");
  const previous = readJson<CheckpointEvidence>(readObject(folders.store, head.evidenceSha256));
  const evidence = applySplitCoverageBatch(batch, bytes, quarter, head, previous, dirname(resolve(path)), now,
    (raw) => retain(folders.store, raw));
  if (!evidence) {
    const status = { quarter: quarter.id, horizon: batch.horizon, unchanged: true as const };
    if (!reviewed) console.log(JSON.stringify(status));
    return status;
  }
  if (reviewed) {
    const market = await latestHostedMarketSplitSnapshot(Date.parse(batch.observedAt));
    verifyReviewedSplitSources(batch as ReviewedSplitBatch, dirname(resolve(path)), decision.forecasts, market);
  }
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-split-reconciliation-"));
  try {
    const manifest = resolve(temporary, "checkpoint-evidence.json");
    writeOnce(manifest, encode(evidence));
    return await appendCheckpoint(folders, config, manifest, archive, remote, { verifyOnly, quiet: reviewed });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export async function hostedProductSplitReview(quarterId: string, horizon: SplitReviewHorizon, now: number,
  market: Awaited<ReturnType<typeof latestHostedMarketSplitSnapshot>>, trustedScorerRef?: string) {
  const config = configuration(quarterId);
  const { quarter } = config;
  const pinned = (await listProductReviewStages(quarterId, now)).filter((stage) => stage.quarter === quarterId &&
    (!isCheckpointStage(stage.stage) || stage.stage.startsWith(`checkpoint-${horizon}-`)));
  if (!pinned.some(({ stage }) => isCheckpointStage(stage))) return buildSplitReview(quarter, horizon, [], undefined, now, market);
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-product-split-review-"));
  const folders = { store: resolve(temporary, "objects"), ledger: resolve(temporary, "ledger") };
  try {
    for (const { stage, sha256: expectedSha256 } of pinned) {
      await restoreResearchStage(folders, quarterId, stage, writeOnce, { expectedSha256 });
    }
    const decision = readDecision(folders.ledger, quarter);
    const head = currentCheckpoints(await replayProductReviewCheckpoints(folders, config, decision, now, trustedScorerRef)).get(horizon);
    return buildSplitReview(quarter, horizon, decision.forecasts, head, now, market);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

export async function reconcileHostedProductSplitBatch(quarter: string, path: string, publish: boolean, trustedScorerRef?: string) {
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-product-split-verify-"));
  const folders = { store: resolve(temporary, "objects"), ledger: resolve(temporary, "ledger") };
  try {
    const verified = await reconcileSplits(folders, configuration(quarter), path, true, { verifyOnly: !publish, reviewed: true, trustedScorerRef });
    if (verified.unchanged) return { status: "unchanged" as const, quarter };
    return { status: publish ? "stored" as const : "verified" as const,
      quarter, stage: verified.stage, cashFlowPairs: verified.result.fundamentals?.cashFlowPerShare.paired ?? 0 };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

async function withCheckpointLock<T>(folders: ArchiveFolders, quarter: ProspectiveQuarter, work: () => Promise<T>) {
  const lock = resolve(folders.store, "checkpoint-locks", quarter.id);
  mkdirSync(dirname(lock), { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A prospective checkpoint writer holds the cohort lock.");
    throw error;
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true, recursive: true });
  }
}

function isFundamentalCheckpointDue(config: ReturnType<typeof configuration>, horizon: Horizon, now: number) {
  try {
    const dates = checkpointSessions(config.quarter, config.calendar, horizon);
    return Date.parse((dates.execution ?? dates.decision).closeAt) <= now;
  } catch (error) {
    if (!(error instanceof Error) || !/Exchange schedule does not cover|No scheduled session through/.test(error.message)) throw error;
    return false;
  }
}

async function collectFundamentals(folders: ArchiveFolders, config: ReturnType<typeof configuration>, horizon: Horizon, archive: boolean) {
  const now = Date.now();
  const { quarter } = config;
  if (!isFundamentalCheckpointDue(config, horizon, now)) {
    throw new Error("The fundamental checkpoint has not matured on the registered calendar.");
  }
  if (archive) await restoreCheckpointState(folders, quarter);
  const decision = readDecision(folders.ledger, quarter);
  const head = currentCheckpoints(await readCheckpointReceipts(decision, archive)).get(horizon);
  const observedAt = new Date(now).toISOString();
  if (head && Date.parse(head.result.observedAt) > now) throw new Error("The collector clock precedes the archived checkpoint.");
  const entry = await readProductCheckpointEntry(decision, archive, head?.entrySha256, now);
  const targets = unfinishedOperatingTargets(decision.forecasts, head);
  if (!targets.length) {
    console.log(JSON.stringify({ quarter: quarter.id, horizon, sec: "no-remaining-public-filing-targets" }));
    return;
  }
  const temporary = mkdtempSync(resolve(tmpdir(), "amber-sec-checkpoint-"));
  try {
    const collection = await collectSecCheckpoint({
      targets, horizon, formationDate: quarter.decision.date, observedAt, directory: temporary,
      download: createResearchEdgarDownload(process.env.SEC_USER_AGENT || "AmberStocks research@amberstocks.com"),
      retainOriginal: (bytes) => { retain(folders.store, bytes); },
    });
    const sourceObservation = retain(folders.store, encode({
      quarter: quarter.id, horizon, observedAt, status: collection.issuerStatuses, issuers: collection.receipt,
    }));
    console.log(JSON.stringify({ quarter: quarter.id, horizon, securitiesRequested: targets.length,
      securitiesAdded: collection.rows.length, issuerStatuses: collection.issuerStatuses, sourceObservation }));
    if (collection.issuerStatuses["source-unavailable"] === collection.receipt.length) {
      const reason = collection.receipt[0]?.detail ?? "No issuer response could be verified.";
      throw new Error(`SEC collection failed for every requested issuer. ${reason}`);
    }
    if (!collection.rows.length) return;
    const evidence = attachCollectedFundamentals({
      quarter: quarter.id, horizon, observedAt, decisionManifestSha256: decision.manifestSha256, entrySha256: entry.sha256,
    }, collection, head ? { evidenceSha256: head.evidenceSha256, evidence: readJson<CheckpointEvidence>(readObject(folders.store, head.evidenceSha256)) } : undefined);
    evidence.secCollection!.observationSha256 = sourceObservation;
    const path = resolve(temporary, "checkpoint-evidence.json");
    writeOnce(path, encode(evidence));
    await appendCheckpoint(folders, config, path, archive);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function monitor(folders: ArchiveFolders, config: ReturnType<typeof configuration>, useArchive: boolean) {
  const ids = useArchive ? await listCapturedQuarters() : existsSync(folders.ledger) ? readdirSync(folders.ledger) : [];
  const cohorts = [];
  for (const id of ids.filter((id) => /^\d{4}q[1-4]$/.test(id) && id <= config.quarter.id).sort()) {
    if (useArchive) {
      const remote = await listResearchStages(id);
      const hasCheckpoints = [...remote].some(isCheckpointStage);
      for (const stage of ["decision", "review", ...(hasCheckpoints ? ["entry"] as const : []),
        ...[...remote].filter(isCheckpointStage)] as const) {
        if (remote.has(stage)) await restoreResearchStage(folders, id, stage, writeOnce, { loadCheckpointSources: false });
      }
    }
    const quarter = prospectiveQuarter(config.calendar, id);
    const decision = readDecision(folders.ledger, quarter);
    const review = resolve(decision.directory, "review.json");
    const drift = existsSync(review) ? readJson<{ investigate: boolean; decisionManifestSha256: string }>(readFileSync(review)) : null;
    if (drift && drift.decisionManifestSha256 !== decision.manifestSha256) throw new Error("The drift review belongs to another freeze.");
    cohorts.push({
      quarter, digest: decision.manifestSha256, model: decision.manifest.checkout.sha256,
      prior: decision.manifest.incumbent.sha256, investigateDrift: drift?.investigate ?? null,
      checkpoints: await readCheckpointReceipts(decision, useArchive),
    });
  }
  return {
    schemaVersion: 1, reviewQuarter: config.quarter.id, ...archiveCalendar(folders.store, config),
    ...reviewMaturedCohorts({ cohorts, calendar: config.calendar, now: Date.now(),
      minimumMaturedCohorts: config.registration.baselineReview.minimumMaturedCohortsPerTarget }),
  };
}

async function rehearse(store: string, config: ReturnType<typeof configuration>) {
  const frozenPath = resolve(valuationMetadata, config.registration.reference);
  const frozen = readJson<{ createdAt: string; inputs: { sha256: string; quoteDates: string[] } }>(readFileSync(frozenPath));
  const original = readJson<Omit<ProductInputs, "observedAt">>(readObject(store, frozen.inputs.sha256));
  const observedAt = frozen.createdAt;
  const decisionDate = frozen.inputs.quoteDates.toSorted().at(-1);
  if (!decisionDate) throw new Error("The Snapshot 0 rehearsal has no source quote session.");
  const quarter = { id: "snapshot-0-rehearsal", decision: config.calendar.session(decisionDate),
    entry: config.calendar.nextSession(decisionDate) };
  const quotes = { observedAt, provenance: "Archived Amber Snapshot 0 product prices", quotes: original.companies.map((company) =>
    ({ ticker: company.ticker, exchange: company.exchange, cik: company.cik, price: company.price,
      priceAsOf: company.priceAsOf ?? null, marketCap: company.marketCap })) };
  const bundles = { ...referenceBundles(config.registration), checkout: currentBundle() };
  const results = await replay(bundles, quarter, { ...original, observedAt }, quotes, config.registration.formation.executionPolicy);
  const report = {
    mode: "retrospective-rehearsal",
    ranAt: new Date(Date.now()).toISOString(),
    inputSnapshotSha256: frozen.inputs.sha256, sourceObservedAt: observedAt, exactQuoteDate: decisionDate,
    engines: Object.fromEntries(Object.entries(bundles).map(([key, bundle]) => [key, pinBundle(store, bundle)])),
    forecastsSha256: retain(store, results.rows.map(encode).join("")),
    modelInputsSha256: retain(store, encode(results.modelInputs)),
    portfolios: results.portfolios,
    review: reviewProspectiveForecasts(results.rows, config.registration.baselineReview.absoluteCoverageDropTolerancePctPoints, decisionDate),
  };
  const bytes = JSON.stringify(report, null, 2) + "\n";
  const output = resolve(store, "rehearsals", `prospective-${sha256(bytes)}.json`);
  writeOnce(output, bytes, true);
  console.log(JSON.stringify({ mode: report.mode, securities: results.rows.length, quote: report.review.quote, output }));
}

const archiveStages = ["prepared", "prepared-close", "decision", "entry", "review", "monitor"] as const;

function possibleQuarters(now: number) {
  const [year, month] = exchangeDate(now).split("-").map(Number);
  const index = Math.floor((month - 1) / 3);
  return [`${year - (index === 0 ? 1 : 0)}q${index || 4}`, `${year}q${index + 1}`].filter((id) => id >= "2026q4");
}

function archivePath(folders: ArchiveFolders, id: string, stage: ArchiveStage) {
  return isPreparationStage(stage) ? preparationPath(folders.store, id, stage)
    : resolve(folders.ledger, id, isCheckpointStage(stage) ? `checkpoints/${stage}.json` :
      stage === "decision" ? "manifest.json" : `${stage}.json`);
}

async function scheduled(folders: ArchiveFolders, explicitQuarter?: string) {
  const now = Date.now();
  const ids = explicitQuarter ? [explicitQuarter] : possibleQuarters(now);
  for (const id of ids) {
    const config = configuration(id);
    const { quarter } = config;
    const prep = isPreparationTime(quarter, now);
    const formation = isFreezeTime(quarter, now);
    const late = now > reviewDeadline(config);
    const afterEntry = now >= Date.parse(quarter.entry.closeAt) && (!late || explicitQuarter !== undefined);
    if (!prep && !formation && !afterEntry) continue;
    const remote = await listResearchStages(id);
    async function hydrate(stages: readonly ArchiveStage[]) {
      for (const stage of stages) {
        if (remote.has(stage)) await restoreResearchStage(folders, id, stage, writeOnce, { loadCheckpointSources: false });
      }
    }
    async function advance(stage: ArchiveStage, action: () => void | Promise<void>) {
      if (remote.has(stage)) return;
      if (!existsSync(archivePath(folders, id, stage))) await action();
      const digest = await persistResearchStage(folders, id, stage);
      remote.add(stage);
      console.log(JSON.stringify({ quarter: id, archived: stage, digest }));
    }
    if (prep) {
      const stage = isClosePreparationTime(quarter, now) ? "prepared-close" : "prepared";
      await advance(stage, () => prepare(folders.store, config, stage));
    }
    if (formation && !remote.has("decision")) {
      const stage = preferredPreparation(remote);
      if (!stage) throw new Error(`The required pre-close capture is missing for ${id}.`);
      await hydrate([stage]);
      await advance("decision", () => freeze(folders.store, folders.ledger, config, stage));
    }
    if (afterEntry && !remote.has("monitor")) {
      if (!remote.has("decision")) throw new Error(`The expected decision freeze is missing for ${id}.`);
      if (late && !remote.has("entry")) {
        throw new Error(`Late review for ${id} requires an archived entry receipt from the original capture.`);
      }
      await hydrate(["decision", "entry"]);
      await advance("entry", () => appendEntries(folders.store, folders.ledger, config, { scheduledCapture: true }));
      await advance("review", () => {
        writeOnce(archivePath(folders, id, "review"), JSON.stringify(reviewQuarter(folders, config), null, 2) + "\n");
      });
      await advance("monitor", async () => {
        writeOnce(archivePath(folders, id, "monitor"), JSON.stringify(await monitor(folders, config, true), null, 2) + "\n");
      });
    }
    if (afterEntry && !late && remote.has("entry")) {
      await hydrate(["decision", "entry"]);
      const decision = readDecision(folders.ledger, quarter);
      const preparation = decision.manifest.preparationStage ?? "prepared";
      if (!existsSync(resolve(folders.store, "objects", decision.manifest.inputsSha256))) {
        await restoreResearchStage(folders, id, preparation, writeOnce);
      }
      const roster = readJson<ProductInputs>(readObject(folders.store, decision.manifest.inputsSha256)).companies;
      const original = readFileSync(resolve(decision.directory, "entry.json"));
      const { retryHostedProductEntry } = await import("./valuation-research-hosted-product-entry-retry.ts");
      const result = await retryHostedProductEntry({ quarter, decisionManifestSha256: decision.manifestSha256,
        decisionManifest: readFileSync(resolve(decision.directory, "manifest.json")),
        frozenForecasts: readFileSync(resolve(decision.directory, "forecasts.jsonl")),
        frozenPortfolios: readFileSync(resolve(decision.directory, "portfolios.json")), original,
        originalEntrySha256: sha256(original), attempts: [], readObject: (digest) => readObject(folders.store, digest),
        observedBy: Date.now() }, config.calendar, roster);
      console.log(JSON.stringify(result));
    }
  }
}

async function scheduledFundamentals(folders: ArchiveFolders) {
  const now = Date.now();
  if (!isFundamentalCheckpointDue(configuration("2026q4"), 1, now)) {
    console.log(JSON.stringify({ sec: "no-matured-fundamental-cohorts" }));
    return;
  }
  const pending: { config: ReturnType<typeof configuration>; horizon: Horizon }[] = [];
  for (const id of await listCapturedQuarters()) {
    const config = configuration(id);
    const due = ([1, 3, 5] as const).filter((horizon) => isFundamentalCheckpointDue(config, horizon, now));
    if (!due.length) continue;
    const remote = await listResearchStages(id);
    if (!remote.has("entry")) continue;
    await restoreCheckpointState(folders, config.quarter);
    const decision = readDecision(folders.ledger, config.quarter);
    const scored = currentCheckpoints(await readCheckpointReceipts(decision, true));
    for (const horizon of due) {
      if (unfinishedOperatingTargets(decision.forecasts, scored.get(horizon)).length) pending.push({ config, horizon });
    }
  }
  if (!pending.length) {
    console.log(JSON.stringify({ sec: "no-remaining-matured-filing-targets" }));
    return;
  }
  // Scheduled runs are Monday and Thursday. Rotate one full cohort per run so
  // a thin older quarter cannot keep newer qualifying cohorts from collecting.
  const shiftedDay = Math.floor(now / dayMs) + 3;
  const runNumber = 2 * Math.floor(shiftedDay / 7) + (shiftedDay % 7 >= 3 ? 1 : 0);
  const { config, horizon } = pending[runNumber % pending.length];
  await withCheckpointLock(folders, config.quarter, () => collectFundamentals(folders, config, horizon, true));
}

async function verifyReadiness(config: ReturnType<typeof configuration>) {
  const { quarter, registration } = config;
  const { legacy, incumbent } = referenceBundles(registration);
  const checkout = currentBundle();
  const scorerSha256 = sourceFingerprint();
  await verifyCaptureDatabase();
  await (await import("./valuation-research-product-entry-store.ts")).verifyHostedProductEntryAccess();
  await Promise.all([
    withFrozenEngine(legacy, loadLegacyReference),
    withFrozenEngine(incumbent, loadCurrentValuationEngine),
    withFrozenEngine(checkout, loadCurrentValuationEngine),
    loadProductInputs(),
    loadProductQuotes(quarter.decision.date),
    listResearchStages(quarter.id),
  ]);
  console.log(JSON.stringify({ quarter: quarter.id, status: "ready", scorerSha256,
    decision: quarter.decision.closeAt, entry: quarter.entry.closeAt }));
}

async function main() {
  const { positionals: [command, id, ...rest], values } = parseArgs({
    allowPositionals: true,
    options: { store: { type: "string" }, ledger: { type: "string" }, "unfilled-evidence": { type: "string" },
      archive: { type: "boolean" }, evidence: { type: "string" }, horizon: { type: "string" } },
  });
  if (!command || !id && command !== "scheduled" && command !== "scheduled-fundamentals" || rest.length ||
      !["schedule", "verify", "prepare", "freeze", "entry", "review", "rehearse", "scheduled", "restore", "checkpoint", "monitor",
        "collect-fundamentals", "scheduled-fundamentals", "reconcile-splits", "benchmark-verify", "benchmark-publish"].includes(command) ||
      values["unfilled-evidence"] && command !== "entry" || values.evidence && !["checkpoint", "reconcile-splits"].includes(command) ||
      values.horizon && !["collect-fundamentals", "benchmark-verify", "benchmark-publish"].includes(command) || command === "scheduled-fundamentals" && id ||
      values.archive && !["checkpoint", "monitor", "collect-fundamentals", "reconcile-splits"].includes(command)) {
    throw new Error("Use valuation:prospective <schedule|verify|prepare|freeze|entry|review|rehearse|restore|checkpoint|monitor|collect-fundamentals|reconcile-splits|benchmark-verify|benchmark-publish> <YYYYqN>, scheduled [YYYYqN], or scheduled-fundamentals.");
  }
  const store = resolve(values.store ?? defaultStore);
  const ledger = resolve(values.ledger ?? defaultLedger);
  if (command === "scheduled") {
    await scheduled({ store, ledger }, id);
    return;
  }
  if (command === "scheduled-fundamentals") {
    await scheduledFundamentals({ store, ledger });
    return;
  }
  const config = configuration(id!);
  switch (command) {
    case "schedule":
      console.log(JSON.stringify(config.quarter));
      break;
    case "verify":
      await verifyReadiness(config);
      break;
    case "prepare":
      await prepare(store, config, isClosePreparationTime(config.quarter, Date.now()) ? "prepared-close" : "prepared");
      break;
    case "freeze":
      await freeze(store, ledger, config);
      break;
    case "entry":
      await appendEntries(store, ledger, config, { exceptionPath: values["unfilled-evidence"] });
      break;
    case "review":
      console.log(JSON.stringify(reviewQuarter({ store, ledger }, config), null, 2));
      break;
    case "rehearse":
      await rehearse(store, config);
      break;
    case "restore": {
      const remote = await listResearchStages(config.quarter.id);
      for (const stage of [...archiveStages, ...[...remote].filter(isCheckpointStage).sort()]) {
        if (remote.has(stage)) await restoreResearchStage({ store, ledger }, config.quarter.id, stage, writeOnce);
      }
      if ([...remote].some(isCheckpointStage)) await readCheckpointReceipts(readDecision(ledger, config.quarter), true);
      console.log(JSON.stringify({ quarter: config.quarter.id, restored: [...remote].sort() }));
      break;
    }
    case "checkpoint":
      if (!values.evidence) throw new Error("Use --evidence <checkpoint-manifest.json> for reported outcomes.");
      await withCheckpointLock({ store, ledger }, config.quarter, () =>
        appendCheckpoint({ store, ledger }, config, values.evidence!, values.archive ?? false));
      break;
    case "reconcile-splits":
      if (!values.evidence) throw new Error("Use --evidence <split-coverage-batch.json> for a reviewed batch.");
      await withCheckpointLock({ store, ledger }, config.quarter, () =>
        reconcileSplits({ store, ledger }, config, values.evidence!, values.archive ?? false));
      break;
    case "collect-fundamentals": {
      const horizon = Number(values.horizon);
      if (horizon !== 1 && horizon !== 3 && horizon !== 5) throw new Error("Use --horizon 1, 3 or 5 to collect SEC fundamentals.");
      await withCheckpointLock({ store, ledger }, config.quarter, () =>
        collectFundamentals({ store, ledger }, config, horizon, values.archive ?? false));
      break;
    }
    case "benchmark-verify":
    case "benchmark-publish": {
      const horizon = Number(values.horizon);
      if (horizon !== 3 && horizon !== 5 && horizon !== 7) throw new Error("Use --horizon 3, 5 or 7 for benchmark evidence.");
      console.log(JSON.stringify(await productBenchmarkCheckpoint(config.quarter.id, horizon, command === "benchmark-publish")));
      break;
    }
    case "monitor":
      console.log(JSON.stringify(await monitor({ store, ledger }, config, values.archive ?? false), null, 2));
      break;
  }
}

if (import.meta.main) await main();
