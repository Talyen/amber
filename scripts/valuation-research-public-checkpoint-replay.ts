import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import {
  compactCompanyFacts, compactFilingCatalog, firstReportedTarget, parseActualFacts, parseOriginalFilings,
  type FiledShareScale, type Horizon,
} from "./valuation-research-actuals.ts";
import { pairedAbsoluteErrorBounds } from "./valuation-research-calibration.ts";
import { minimumCashConversionIssuers, observedCashConversion } from "./valuation-research-cash-conversion.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { scoreFrozenFutureFairValues } from "./valuation-research-fair-value-checkpoint.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { Evaluation, ForecastRow, recordProspectiveEntries } from "./valuation-research-prospective.ts";
import { isDate, type ResearchCalendar } from "./valuation-research-time.ts";
import { checkpointCatalogShards, checkpointFilings, earliestCheckpointPeriod } from "./valuation-research-sec-checkpoints.ts";
import { holdingWealth, summarizeSelectedWealth, type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";
import { pairedNetWealthComparison } from "./valuation-research-public-paired-wealth.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs, type BenchmarkTrack } from "./valuation-research-benchmark-track.ts";

type ReviewedSplitCoverage = { through: string; source: string; changes: { date: string; newPerOld: number; source: string }[] };
function reviewedSplitFactor(filing: { acceptedAt: string; periodEnd: string }, coverage: ReviewedSplitCoverage | undefined) {
  const accepted = exchangeDate(Date.parse(filing.acceptedAt));
  if (!coverage || accepted > coverage.through) return null;
  const changes = coverage.changes.filter(({ date }) => date <= accepted);
  if (changes.some(({ date }) => date > filing.periodEnd)) return null;
  const factor = changes.reduce((product, { newPerOld }) => product * newPerOld, 1);
  return Number.isFinite(factor) && factor > 0 ? factor : null;
}
export type CheckpointHorizon = Horizon | 7;
type Weights = { securityId: string; weight: number }[];
type Paths = { decision: string; execution: string };
type EntryRows = ReturnType<typeof recordProspectiveEntries>["rows"];
type Source = { source: string; vintage: string };
type FilePin = { name: string; sha256: string };
type FundamentalSource = Source & { supportingFiles?: FilePin[] };
type MarketSource = Source & {
  method: "raw-closes-with-reconciled-actions";
  usage: string;
  supportingFiles?: FilePin[];
};
type HoldingPath = {
  from: string; through: string; verifiedBy: string; actions: CorporateAction[];
  endQuotes: Array<{ securityId: string; quote: VerifiedQuote }>;
};
export type TargetFiles = {
  filings: FilePin[];
  companyFacts: FilePin;
  originalSecResponses?: { filings: FilePin[]; companyFacts: FilePin; periodFrom?: string; observedAt?: string };
  supportingFiles?: FilePin[];
  splitCoverage?: ReviewedSplitCoverage;
  filedShareScales?: FiledShareScale[];
  scopeChange?: { source: string; reason: string };
};
export type CheckpointRow = {
  securityId: string;
  decisionWealth?: HoldingPath;
  executionWealth?: HoldingPath;
  netBounds?: { lower: number; upper: number; source: string };
  actuals?: TargetFiles;
};
export type CheckpointEvidence = {
  schemaVersion: 1; quarter: string; horizon: CheckpointHorizon; observedAt: string;
  decisionManifestSha256: string; entrySha256: string; supersedes?: { sha256: string; reason: string };
  sources: { fundamentals?: FundamentalSource; wealth?: MarketSource };
  benchmarks: BenchmarkTrack[];
  benchmarkInputs?: FilePin[];
  hostedBenchmark?: { captureSha256: string; from: string; through: string; packageSha256: string;
    provenanceSha256: string; benchmarks: string[]; inputSha256s: string[] };
  rows: CheckpointRow[];
  secCollection?: { observedAt: string; issuerStatuses: Record<string, number>; securitiesAdded: number; observationSha256?: string };
};

export type CheckpointReceipt = {
  schemaVersion: 1; quarter: string; decisionManifestSha256: string; entrySha256: string;
  evidenceSha256: string; recordedAt: string; calendarSha256: string; scorerSha256: string; runtime: string;
  calendarObjectSha256?: string;
  supersedes?: CheckpointEvidence["supersedes"];
  secSourceObjects?: string[];
  sourceObjectSha256s?: string[];
  result: ReturnType<typeof scorePublicCheckpointReplay>;
};

type Actual = ReturnType<typeof firstReportedTarget>;
type VerifiedParent = {
  evidenceSha256: string;
  decisionManifestSha256: string;
  entrySha256: string;
  result: {
    horizon: CheckpointHorizon;
    observedAt: string;
    rows: readonly { securityId: string; actual: ReturnType<typeof firstReport> | null }[];
  };
};
type Wealth = ReturnType<typeof holdingWealth>;
type ForecastField = "incumbent" | "checkout";
const fundamentalSizes = ["large", "mid", "small", "unclassified"] as const;
type FundamentalSize = typeof fundamentalSizes[number];
type Scalar = { issuerId: string | null; actual: number; before: number | null; after: number | null;
  persistence: number | null; normalized: number | null; availableAt?: string };
const observedSources = (source: Source | undefined) => !!source?.source?.trim() && !!source.vintage?.trim();
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const quoteOn = (quote: VerifiedQuote | undefined, date: string) =>
  quote?.session === date && finite(quote.close) && quote.close > 0 && !!quote.source?.trim();
const closedOn = (calendar: ResearchCalendar, date: string) => Date.parse(calendar.session(date).closeAt);
const annualize = (growth: number, years: number) => 100 * (growth ** (1 / years) - 1);
const yearsBetween = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / (365.2425 * 86_400_000);
function average<T>(rows: T[], value: (row: T) => number) {
  return rows.length ? rows.reduce((sum, row) => sum + value(row), 0) / rows.length : null;
}

export function checkpointSessions(quarter: ProspectiveQuarter, calendar: ResearchCalendar, horizon: CheckpointHorizon) {
  if (![1, 3, 5, 7].includes(horizon)) throw new Error("The horizon must be 1, 3, 5 or 7 years.");
  const decision = calendar.anniversaryClose(quarter.decision.date, horizon);
  return { decision, execution: horizon === 1 ? null : calendar.anniversaryClose(quarter.entry.date, horizon) };
}

export function checkpointAttachmentPins(actuals: TargetFiles) {
  const raw = actuals.originalSecResponses;
  return [...actuals.filings, actuals.companyFacts, ...(actuals.supportingFiles ?? []),
    ...(raw?.observedAt ? [...raw.filings, raw.companyFacts] : [])];
}

export function readPinnedAttachment({ name, sha256: expected }: FilePin, directory: string, label: "Filing" | "Market",
  retainRaw: (bytes: Buffer) => string, findRetainedRaw?: (digest: string) => Buffer) {
  if (typeof name !== "string" || !/^[\w.-]+$/.test(name) || name === "." || name === ".." || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`Invalid source filename or digest in a ${label.toLowerCase()} attachment.`);
  }
  const path = resolve(directory, name);
  const local = existsSync(path) ? readFileSync(path) : null;
  const bytes = local && (!findRetainedRaw || sha256(local) === expected) ? local :
    findRetainedRaw ? findRetainedRaw(expected) : readFileSync(path);
  if (sha256(bytes) !== expected) throw new Error(`${label} attachment changed: ${name}.`);
  if (retainRaw(bytes) !== expected) throw new Error(`${label} content-addressed storage mismatch.`);
  return bytes;
}

export type SplitCoverageBatch = {
  schemaVersion: 1; quarter: string; horizon: Horizon; observedAt: string;
  basedOnEvidenceSha256: string; source: string; supportingFiles: FilePin[];
  rows: (Omit<ReviewedSplitCoverage, "source"> & { securityId: string; issuerId: string; accession: string; from: string })[];
};

export function applySplitCoverageBatch(batch: SplitCoverageBatch, bytes: Buffer, quarter: ProspectiveQuarter,
  head: CheckpointReceipt, previous: CheckpointEvidence, directory: string, now: number, retainRaw: (bytes: Buffer) => string) {
  if (batch.schemaVersion !== 1 || batch.quarter !== quarter.id || batch.horizon !== head.result.horizon ||
      ![1, 3, 5].includes(batch.horizon) || !(Date.parse(batch.observedAt) <= now) ||
      !(Date.parse(previous.observedAt) <= now) || !batch.source?.trim() || !Array.isArray(batch.rows) || !batch.rows.length ||
      new Set(batch.rows.map(({ securityId }) => securityId)).size !== batch.rows.length ||
      !Array.isArray(batch.supportingFiles) || !batch.supportingFiles.length) {
    throw new Error("Split reconciliation requires a dated source, explicit security coverage and the correct checkpoint.");
  }
  const digest = sha256(bytes);
  const batchName = `split-batch-${digest}.json`;
  const existing = previous.sources.fundamentals;
  if (!existing) throw new Error("Collect the cohort's original filing evidence before reconciling splits.");
  if (existing.supportingFiles?.some(({ name, sha256 }) => name === batchName && sha256 === digest)) return null;
  if (batch.basedOnEvidenceSha256 !== head.evidenceSha256) {
    throw new Error("Split reconciliation must cite the current checkpoint evidence digest.");
  }
  const reported = new Map(head.result.rows.map((row) => [row.securityId, row]));
  const updates = new Map(batch.rows.map(({ securityId, issuerId, accession, from, through, changes }) => {
    const row = reported.get(securityId);
    const target = row?.actual?.reported.target;
    if (!row?.actual || row.issuerId !== issuerId || !target || target.accession !== accession || row.actual.source.splitCoverage) {
      throw new Error(`Split batch needs an unreconciled filing with matching security, issuer and original accession: ${securityId}.`);
    }
    const accepted = exchangeDate(Date.parse(target.acceptedAt));
    if (from !== quarter.decision.date || !isDate(through) || through < accepted ||
        through > exchangeDate(Date.parse(batch.observedAt)) || !Array.isArray(changes)) {
      throw new Error(`Split coverage must span the formation through the original filing: ${securityId}.`);
    }
    return [securityId, { through, changes, source: batch.source }];
  }));
  const pins = new Map((existing.supportingFiles ?? []).map((pin) => [pin.sha256, pin]));
  for (const pin of batch.supportingFiles) {
    if (!readPinnedAttachment(pin, directory, "Market", retainRaw).length) {
      throw new Error(`Empty split coverage attachment: ${pin.name}.`);
    }
    if (!pins.has(pin.sha256)) pins.set(pin.sha256, { name: `split-source-${pin.sha256}`, sha256: pin.sha256 });
  }
  if (retainRaw(bytes) !== digest) throw new Error("Split batch content-addressed storage mismatch.");
  pins.set(digest, { name: batchName, sha256: digest });
  const rows = previous.rows.map((row) => {
    const coverage = updates.get(row.securityId);
    if (!coverage) return row;
    if (!row.actuals) throw new Error("Stored checkpoint lacks the original filing attachments.");
    return { ...row, actuals: { ...row.actuals, splitCoverage: coverage } };
  });
  return { ...previous, rows, observedAt: new Date(now).toISOString(),
    supersedes: { sha256: head.evidenceSha256, reason: "Append reviewed security-class split coverage." },
    sources: { ...previous.sources, fundamentals: { ...existing, supportingFiles: [...pins.values()] } },
  };
}

function verifyCollectedSecInputs(input: TargetFiles, issuer: string, anchor: string, horizon: Horizon,
  observed: number, readFile: (pin: FilePin) => Buffer) {
  const raw = input.originalSecResponses;
  if (!raw || raw.periodFrom === undefined && raw.observedAt === undefined) return;
  const { periodFrom, observedAt, filings, companyFacts } = raw;
  const root = `CIK${issuer}.json`;
  if (!periodFrom || !observedAt || !isDate(periodFrom) || !(Date.parse(observedAt) <= observed) ||
      periodFrom > earliestCheckpointPeriod(anchor, horizon) || filings[0]?.name !== root ||
      companyFacts.name !== root || input.filings.length !== 1 || input.filings[0].name !== root) {
    throw new Error(`Invalid collection source window or SEC response pins: ${issuer}.`);
  }
  const first = readFile(filings[0]);
  const shards = checkpointCatalogShards(issuer, first, periodFrom, observedAt);
  if (JSON.stringify(filings.slice(1).map(({ name }) => name)) !== JSON.stringify(shards)) {
    throw new Error(`Original SEC catalog shards are incomplete: ${issuer}.`);
  }
  const records = checkpointFilings(issuer, [{ name: root, bytes: first },
    ...filings.slice(1).map((pin) => ({ name: pin.name, bytes: readFile(pin) }))], periodFrom, observedAt);
  const originalFacts = readFile(companyFacts);
  const compactFacts = compactCompanyFacts(originalFacts, issuer, records);
  // Compare the JSON bytes so zlib upgrades can change gzip framing without changing the input.
  if (sha256(compactFilingCatalog(issuer, records)) !== input.filings[0].sha256 ||
      !gunzipSync(compactFacts).equals(gunzipSync(readFile(input.companyFacts)))) {
    throw new Error(`Compact filing inputs differ from their original SEC responses: ${issuer}.`);
  }
  return originalFacts;
}

function firstReport(row: ForecastRow, input: TargetFiles, checkpoint: CheckpointEvidence,
  quarter: ProspectiveQuarter, directory: string, retainRaw: (bytes: Buffer) => string,
  findRetainedRaw?: (digest: string) => Buffer) {
  const { issuerId, fundamentalAnchor: anchor } = row;
  if (!issuerId || !anchor || checkpoint.horizon === 7 || !observedSources(checkpoint.sources.fundamentals)) {
    throw new Error(`No comparable formation or pinned filing source for ${row.securityId}.`);
  }
  const readFile = (pin: FilePin) => readPinnedAttachment(pin, directory, "Filing", retainRaw, findRetainedRaw);
  if (!input.filings?.length || input.companyFacts.name !== `CIK${issuerId}.json.gz` ||
      new Set(input.filings.map(({ name }) => name)).size !== input.filings.length) {
    throw new Error(`Original filing catalogs and Company Facts must be pinned for ${issuerId}.`);
  }
  if (input.scopeChange && (!input.scopeChange.source?.trim() || !input.scopeChange.reason?.trim())) {
    throw new Error("A comparability change needs an identified source and reason.");
  }
  const observed = Date.parse(checkpoint.observedAt);
  const originalFacts = verifyCollectedSecInputs(input, issuerId, anchor.periodEnd, checkpoint.horizon, observed, readFile);
  for (const pin of input.supportingFiles ?? []) readFile(pin);
  const filings = parseOriginalFilings(issuerId, input.filings.map((pin) => ({ name: pin.name, bytes: readFile(pin) })))
    .filter((filing) => Date.parse(filing.acceptedAt) <= observed);
  const facts = parseActualFacts(readFile(input.companyFacts), issuerId, filings, input.filedShareScales);
  const coverage = input.splitCoverage;
  if (coverage && (!coverage.source?.trim() || !isDate(coverage.through) || coverage.through > exchangeDate(observed) ||
      coverage.changes.some(({ date, newPerOld, source }, index) => !isDate(date) || date <= quarter.decision.date ||
        date > coverage.through || index > 0 && date <= coverage.changes[index - 1].date ||
        !finite(newPerOld) || newPerOld <= 0 || !source?.trim()))) {
    throw new Error(`Invalid split coverage for ${row.securityId}.`);
  }
  const actual = firstReportedTarget({
    filings, facts, formationPeriod: anchor.periodEnd, fiscalPeriod: anchor.fiscalPeriod,
    horizon: checkpoint.horizon, formationDate: quarter.decision.date, formationShares: anchor.shares,
    splitFactor: (filing) => reviewedSplitFactor(filing, coverage),
  });
  const cashConversion = row.cashConversionBasis && !input.scopeChange && actual.target && !actual.scopeChanged
    ? observedCashConversion(row.cashConversionBasis, anchor.revenue,
      actual as Parameters<typeof observedCashConversion>[2], originalFacts, issuerId) : undefined;
  return { reported: actual, scopeChange: input.scopeChange ?? null, source: input,
    ...(cashConversion ? { cashConversion } : {}) };
}

function statistic(values: number[]) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const deviations = values.map(Math.abs).sort((a, b) => a - b);
  return {
    observations: values.length, mae: deviations.reduce((a, b) => a + b, 0) / values.length,
    signedMean: sorted.reduce((a, b) => a + b, 0) / values.length,
    signedMedian: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
    p90: deviations[Math.ceil(deviations.length * 0.9) - 1],
  };
}

function pairedScalar({ before, after, persistence, normalized }: Scalar) {
  return before !== null && after !== null && persistence !== null && normalized !== null;
}

function summarize(rows: Scalar[]) {
  const matched = rows.filter(pairedScalar);
  const withheld = rows.filter(({ after, persistence, normalized }) => after === null && persistence !== null && normalized !== null);
  const score = (cohort: Scalar[], side: "before" | "after" | "persistence" | "normalized") =>
    statistic(cohort.map((row) => row[side]! - row.actual));
  const identified = matched.filter(({ issuerId }) => issuerId !== null && /^\d{10}$/.test(issuerId));
  const issuerErrors = [...Map.groupBy(identified, ({ issuerId }) => issuerId!).entries()].map(([issuerId, cohort]) => ({
    issuerId, observations: cohort.length,
    incumbent: average(cohort, (row) => Math.abs(row.before! - row.actual))!,
    checkout: average(cohort, (row) => Math.abs(row.after! - row.actual))!,
    primary: average(cohort, (row) => Math.abs(row.persistence! - row.actual))!,
    normalized: average(cohort, (row) => Math.abs(row.normalized! - row.actual))!,
  }));
  return {
    observedOutcomes: rows.length, paired: matched.length, incumbent: score(matched, "before"), checkout: score(matched, "after"),
    latestPairedAvailableAt: matched.flatMap(({ availableAt }) =>
      availableAt ? [new Date(availableAt).toISOString()] : []).sort().at(-1) ?? null,
    controls: { primary: score(matched, "persistence"), normalized: score(matched, "normalized") },
    coverage: { incumbent: rows.filter(({ before }) => before !== null).length, checkout: rows.filter(({ after }) => after !== null).length },
    controlsOnWithheld: { rows: withheld.length, primary: score(withheld, "persistence"), normalized: score(withheld, "normalized") },
    issuerErrors,
  };
}

function operatingForecastStep(value: Evaluation, horizon: CheckpointHorizon) {
  if (value.route !== "operating" || value.lens !== "fcf" && value.lens !== "ebit") return undefined;
  return value.annualForecasts?.find(({ year }) => year === horizon);
}

function measuredFundamental(row: ForecastRow, actual: Actual | undefined, horizon: CheckpointHorizon,
  metric: "cash" | "revenue"): Scalar[] {
  const base = row.fundamentalAnchor;
  if (!base || !actual?.target) return [];
  const revenue = metric === "revenue";
  const realized = revenue ? actual.revenue : actual.cashFlowPerFormationShare;
  const scale = revenue ? base.revenue : base.shares ? base.revenue / base.shares : null;
  if (realized === null || !scale || !finite(realized)) return [];
  const percent = (value: number) => 100 * value / scale;
  const forecast = (value: Evaluation) => {
    const step = operatingForecastStep(value, horizon);
    if (!step) return null;
    return revenue ? percent(step.revenueBase) : step.dilutedShares > 0 && step.afterTaxInterest !== null ?
      percent((step.recurringCashFlow - step.afterTaxInterest) / step.dilutedShares) : null;
  };
  const controls = row.controls;
  const normalized = revenue
    ? controls?.normalizedRevenueGrowth == null ? null : percent(base.revenue * (1 + controls.normalizedRevenueGrowth) ** horizon)
    : controls?.normalizedCash == null ? null : percent(controls.normalizedCash * 1.03 ** horizon);
  return [{
    issuerId: row.issuerId, actual: percent(realized), before: forecast(row.incumbent), after: forecast(row.checkout),
    persistence: revenue ? 100 : controls ? percent(controls.persistenceCash) : null, normalized,
    availableAt: actual.target.acceptedAt,
  }];
}

type CashTerms = [revenue: number, netCashMargin: number, inverseDilutedShares: number];
const cashDrivers = ["revenue", "netCashMargin", "dilutedShares"] as const;
// Average the marginal impact across every order to allocate interactions.
const substitutionOrders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

function cashErrorComponents(forecast: CashTerms, observed: CashTerms, scale: number) {
  const cashPerShare = ([revenue, margin, inverseShares]: CashTerms) => revenue * margin * inverseShares;
  const observedCash = cashPerShare(observed);
  const pct = (difference: number) => 100 * difference / scale;
  const contributions = [0, 0, 0];
  for (const order of substitutionOrders) {
    const terms: CashTerms = [...observed];
    for (const index of order) {
      const before = cashPerShare(terms);
      terms[index] = forecast[index];
      contributions[index] += pct(cashPerShare(terms) - before) / substitutionOrders.length;
    }
  }
  return {
    error: pct(cashPerShare(forecast) - observedCash),
    contributions,
    errorsAtRealizedDriver: cashDrivers.map((_, index) => {
      const terms: CashTerms = [...forecast];
      terms[index] = observed[index];
      return pct(cashPerShare(terms) - observedCash);
    }),
  };
}

function compareCashDrivers(row: ForecastRow, actual: Actual | undefined, horizon: CheckpointHorizon, cash: Scalar | undefined) {
  if (!actual || !cash || !pairedScalar(cash)) return [];
  const { revenue, cashFlowPerFormationShare, actualSharesInFormationUnits: shares } = actual;
  const anchor = row.fundamentalAnchor;
  if (!finite(revenue) || revenue <= 0 || !finite(shares) || shares <= 0 || !finite(cashFlowPerFormationShare) ||
      !anchor || !anchor.shares || anchor.shares <= 0 || anchor.revenue <= 0) return [];

  // Modeled cash is after the engine's interest adjustment. Reported operating
  // cash less capex and SBC carries the issuer's actual financing effects.
  const observed: CashTerms = [revenue, cashFlowPerFormationShare * shares / revenue, 1 / shares];
  const terms = (model: Evaluation): CashTerms | null => {
    const step = operatingForecastStep(model, horizon);
    if (!step || !finite(step.revenueBase) || step.revenueBase <= 0 || !finite(step.afterTaxInterest) ||
        !finite(step.recurringCashFlow) || !finite(step.dilutedShares) || step.dilutedShares <= 0) return null;
    return [step.revenueBase, (step.recurringCashFlow - step.afterTaxInterest) / step.revenueBase, 1 / step.dilutedShares];
  };
  const incumbent = terms(row.incumbent);
  const checkout = terms(row.checkout);
  if (!incumbent || !checkout) return [];
  const scale = anchor.revenue / anchor.shares;
  return [{ incumbent: cashErrorComponents(incumbent, observed, scale), checkout: cashErrorComponents(checkout, observed, scale) }];
}

function summarizeCashDrivers(rows: ReturnType<typeof compareCashDrivers>, pairedCashForecasts: number) {
  const score = (model: ForecastField) => ({
    forecastError: statistic(rows.map((row) => row[model].error)),
    byDriver: Object.fromEntries(cashDrivers.map((driver, index) => [driver, {
      contribution: statistic(rows.map((row) => row[model].contributions[index])),
      errorAtRealizedDriver: statistic(rows.map((row) => row[model].errorsAtRealizedDriver[index])),
    }])),
  });
  return { pairedCashForecasts, observations: rows.length, incumbent: score("incumbent"), checkout: score("checkout") };
}

type FundamentalObservation = {
  size: FundamentalSize; anchoredOperating: boolean; revenue: Scalar[]; cash: Scalar[];
  drivers: ReturnType<typeof compareCashDrivers>;
  cashConversion?: { issuerId: string; securityId: string; formationStatus: NonNullable<ForecastRow["cashConversionBasis"]>["status"];
    pairedAt?: string; movement?: ReturnType<typeof observedCashConversion> };
};

function summarizeCashConversion(rows: FundamentalObservation[]) {
  const registered = rows.flatMap(({ cashConversion }) => cashConversion ? [cashConversion] : []);
  if (!registered.length) return null;
  const eligible = registered.filter(({ pairedAt }) => pairedAt).sort((left, right) =>
    Date.parse(left.pairedAt!) - Date.parse(right.pairedAt!) || left.securityId.localeCompare(right.securityId));
  const issuers = [...Map.groupBy(eligible, ({ issuerId }) => issuerId).values()].map(([first]) => first);
  const measured = issuers.flatMap(({ movement }) => movement?.status === "matched" ? [movement] : []);
  const incomeDominant = measured.filter(({ operatingIncomeMarginChangePp, cashConversionChangePp }) =>
    Math.abs(operatingIncomeMarginChangePp) - Math.abs(cashConversionChangePp) > 1e-10).length;
  const conversionDominant = measured.filter(({ operatingIncomeMarginChangePp, cashConversionChangePp }) =>
    Math.abs(cashConversionChangePp) - Math.abs(operatingIncomeMarginChangePp) > 1e-10).length;
  return {
    formationSecurities: registered.length,
    formationMatchedSecurities: registered.filter(({ formationStatus }) => formationStatus === "matched").length,
    pairedCashIssuers: issuers.length, matchedIssuers: measured.length,
    outcomeStatuses: Object.fromEntries([...Map.groupBy(issuers, ({ movement }) => movement?.status ?? "unavailable")]
      .sort(([left], [right]) => left.localeCompare(right)).map(([status, group]) => [status, group.length])),
    minimumMatchedIssuers: minimumCashConversionIssuers, meetsMinimum: measured.length >= minimumCashConversionIssuers,
    marginChangePp: {
      operatingCash: statistic(measured.map(({ operatingCashMarginChangePp }) => operatingCashMarginChangePp)),
      operatingIncome: statistic(measured.map(({ operatingIncomeMarginChangePp }) => operatingIncomeMarginChangePp)),
      cashConversion: statistic(measured.map(({ cashConversionChangePp }) => cashConversionChangePp)),
    },
    largerAbsoluteChange: { operatingIncome: incomeDominant, cashConversion: conversionDominant,
      tied: measured.length - incomeDominant - conversionDominant },
  };
}

function summarizeFundamentals(rows: FundamentalObservation[]) {
  const cashFlowPerShare = summarize(rows.flatMap(({ cash }) => cash));
  const cashFlowErrorDrivers = cashFlowPerShare.paired
    ? summarizeCashDrivers(rows.flatMap(({ drivers }) => drivers), cashFlowPerShare.paired) : null;
  const cashConversion = summarizeCashConversion(rows);
  return { revenue: summarize(rows.flatMap(({ revenue }) => revenue)), cashFlowPerShare,
    ...(cashFlowErrorDrivers ? { cashFlowErrorDrivers } : {}), ...(cashConversion ? { cashConversion } : {}) };
}

type BenchmarkSeries = { levels: Map<string, VerifiedQuote>; reconstructed: boolean };

function benchmarkSeries(benchmarks: BenchmarkTrack[], reconstructed: ReadonlySet<string>, observedAt: number,
  allowed: Set<string>, calendar: ResearchCalendar) {
  const series = new Map<string, BenchmarkSeries>();
  for (const track of benchmarks) {
    if (!allowed.has(track.id) || series.has(track.id) || track.convention !== "total-return-index" || !track.source?.trim()) {
      throw new Error(`Unregistered or unverified total-return benchmark: ${track.id}.`);
    }
    const levels = new Map<string, VerifiedQuote>();
    for (const quote of track.levels) {
      if (levels.has(quote.session) || !quoteOn(quote, quote.session) || closedOn(calendar, quote.session) > observedAt) {
        throw new Error(`Invalid or duplicated benchmark level: ${track.id}/${quote.session}.`);
      }
      levels.set(quote.session, quote);
    }
    series.set(track.id, { levels, reconstructed: reconstructed.has(track.id) });
  }
  return series;
}

function wealthPath(row: ForecastRow, start: string, end: string, path: HoldingPath | undefined,
  quote: VerifiedQuote | null, status: Parameters<typeof holdingWealth>[0]["fillStatus"],
  benchmark: BenchmarkSeries | undefined, calendar: ResearchCalendar, afterCost: boolean): Wealth {
  if (status === "verified-unfilled" && quote === null) return { status: "unfilled", gross: 1, net: 1 };
  if (!path || status !== "filled" || !quote || !row.costs) return { status: "unresolved", gross: null, net: null,
    reason: status !== "filled" ? "unverified-entry" : "missing-verified-actions" };
  if (path.from !== start || path.through !== end || !path.verifiedBy?.trim()) {
    throw new Error(`The corporate-action coverage uses another holding window: ${row.securityId}.`);
  }
  const endQuotes = new Map(path.endQuotes.map(({ securityId, quote }) => [securityId, quote]));
  if (endQuotes.size !== path.endQuotes.length || [...endQuotes.values()].some((quote) => !quoteOn(quote, end))) {
    throw new Error(`Invalid verified terminal security quotes: ${row.securityId}.`);
  }
  const actions: CorporateAction[] = [];
  for (const action of path.actions) {
    if (!action.source?.trim() || action.session <= start || action.session > end) {
      throw new Error(`Action outside its verified window: ${row.securityId}.`);
    }
    // Off-exchange legal delistings and bankruptcies can become effective on a
    // non-trading date. Trades and distributions use the registered sessions.
    if (action.type !== "exit") calendar.session(action.session);
    if (action.type === "exit" && !isDate(action.session)) throw new Error("Invalid security exit date.");
    let verifiedAction = action;
    if (action.type === "exit" && action.cash) {
      const received = action.cash.receivedDate;
      if (!received || !isDate(received) || received < action.session || received > end) {
        return { status: "unresolved", gross: null, net: null, reason: "unverified-cash-receipt" };
      }
      const reinvestment = action.cash.benchmarkAtReceipt;
      if (received !== end || reinvestment) {
        if (received === end || !reinvestment && !benchmark?.reconstructed) {
          return { status: "unresolved", gross: null, net: null, reason: "unverified-cash-reinvestment-clock" };
        }
        const session = calendar.nextSession(received).date;
        if (reinvestment && reinvestment.session !== session) {
          return { status: "unresolved", gross: null, net: null, reason: "unverified-cash-reinvestment-clock" };
        }
        const observed = benchmark?.levels.get(session);
        if (!observed || reinvestment && reinvestment.close !== observed.close) {
          return { status: "unresolved", gross: null, net: null, reason: "missing-matched-benchmark-at-cash-receipt" };
        }
        if (!reinvestment) verifiedAction = { ...action, cash: { ...action.cash, benchmarkAtReceipt: observed } };
      }
    }
    actions.push(verifiedAction);
  }
  return holdingWealth({
    securityId: row.securityId, scheduledEntry: start, scheduledExit: end, fill: quote, fillStatus: status,
    actions, endQuotes, benchmarkEnd: benchmark?.levels.get(end),
    nextSessionAfterReceipt: (date) => calendar.nextSession(date).date,
    costsBps: afterCost ? { entry: row.costs.entryBps, exit: row.costs.exitBps, reinvestment: row.costs.reinvestmentBps }
      : { entry: 0, exit: 0, reinvestment: 0 },
  });
}

function positionBenchmarks(row: Pick<ForecastRow, "broadBenchmark" | "sizeBenchmark">,
  tracks: ReturnType<typeof benchmarkSeries>, from: string, through: string) {
  const growth = (symbol: string | null) => {
    if (!symbol) return null;
    const levels = tracks.get(symbol)?.levels;
    const start = levels?.get(from);
    const finish = levels?.get(through);
    return start && finish ? finish.close / start.close : null;
  };
  return { broad: growth(row.broadBenchmark), size: growth(row.sizeBenchmark) };
}

function portfolioCheckpoint(weights: Weights, rows: Map<string, {
  path: Wealth; benchmarks: ReturnType<typeof positionBenchmarks>; bounds?: CheckpointRow["netBounds"];
}>, years: number) {
  const outcomes = new Map([...rows].map(([id, row]) => [id, row.path]));
  const summary = summarizeSelectedWealth(weights, outcomes);
  let matchedBroad = 0, matchedSize = 0, broadWeight = 0, sizeWeight = 0, bounded = 0;
  let lower = summary.knownNetContribution, upper = summary.knownNetContribution;
  const realized = [];
  for (const { securityId, weight } of weights) {
    const row = rows.get(securityId);
    if (!row) throw new Error(`Intended position absent from the checkpoint roster: ${securityId}.`);
    if (row.benchmarks.broad !== null) { matchedBroad += weight * row.benchmarks.broad; broadWeight += weight; }
    if (row.benchmarks.size !== null) { matchedSize += weight * row.benchmarks.size; sizeWeight += weight; }
    if (row.path.status === "unresolved") {
      if (!row.bounds) continue;
      bounded += weight;
      lower += weight * row.bounds.lower;
      upper += weight * row.bounds.upper;
    } else if (row.path.status === "observed") realized.push({ growth: row.path.net, weight });
  }
  const complete = weights.length > 0;
  const broad = complete && Math.abs(broadWeight - 1) < 1e-9 ? matchedBroad : null;
  const size = complete && Math.abs(sizeWeight - 1) < 1e-9 ? matchedSize : null;
  const winner = realized.toSorted((a, b) => b.growth - a.growth)[0];
  const ordered = realized.map(({ growth }) => growth).sort((a, b) => a - b);
  const median = ordered.length ? (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2 : null;
  const difference = (benchmark: number | null) => complete && benchmark !== null && summary.net !== null
    ? annualize(summary.net, years) - annualize(benchmark, years) : null;
  const requiredMean = (benchmark: number | null) => benchmark === null || summary.unresolvedWeight === 0 ? null
    : (benchmark - summary.knownNetContribution) / summary.unresolvedWeight;
  return {
    ...summary, gross: complete ? summary.gross : null, net: complete ? summary.net : null, intended: weights.length,
    broad, size, benchmarkCoverage: { broadWeight, sizeWeight }, vsBroadAnnualizedPctPoints: difference(broad),
    vsSizeAnnualizedPctPoints: difference(size), medianStockWealth: median,
    realizedStockWealthQuantiles: [0.10, 0.25, 0.5, 0.75, 0.90].map((p) => ({
      p, wealth: ordered[Math.ceil(p * ordered.length) - 1] ?? null,
    })),
    leaveOneWinnerOut: winner && winner.weight < 1 && summary.net !== null
      ? (summary.net - winner.growth * winner.weight) / (1 - winner.weight) : null,
    boundedWeight: bounded,
    minimumTerminalNetWealth: complete ? lower : null,
    documentedNetBounds: complete && Math.abs(summary.unresolvedWeight - bounded) < 1e-9 ? { lower, upper } : null,
    requiredMeanUnresolvedWealthToMatchSize: requiredMean(size),
    requiredMeanUnresolvedWealthToMatchBroad: requiredMean(broad),
  };
}

export function scorePublicCheckpointReplay(input: {
  quarter: ProspectiveQuarter; calendar: ResearchCalendar; decisionManifestSha256: string; entrySha256: string;
  forecasts: ForecastRow[]; portfolios: Record<string, { intended: Weights }>; entries: EntryRows;
  portfolioComparisons?: Record<string, { candidate: string; reference: string; equalWeight?: string;
    matchedIncumbent?: { checkout: string; incumbent: string }; research?: { group: string; target: string } }>;
  actualCoverageComparisons?: Record<string, { checkout: string; incumbent: string; cashYield: string }>;
  rankWeightedPortfolios?: Record<string, { intended: Weights }>;
  evidence: CheckpointEvidence; directory: string; now: number; retainRaw: (bytes: Buffer) => string;
  prior?: VerifiedParent;
  findRetainedRaw?: (digest: string) => Buffer;
}) {
  const { evidence, calendar, quarter } = input;
  const horizon = evidence.horizon;
  if (evidence.schemaVersion !== 1 || evidence.quarter !== quarter.id || evidence.decisionManifestSha256 !== input.decisionManifestSha256 ||
      evidence.entrySha256 !== input.entrySha256 || !Array.isArray(evidence.rows) || !Array.isArray(evidence.benchmarks) ||
      !evidence.sources || !Number.isFinite(input.now)) throw new Error("Checkpoint evidence must bind to its exact decision and entry freeze.");
  const dates = checkpointSessions(quarter, calendar, horizon);
  const observedAt = Date.parse(evidence.observedAt);
  const due = Date.parse((dates.execution ?? dates.decision).closeAt);
  if (!(observedAt >= due && observedAt <= input.now) || input.now < due) {
    throw new Error("Outcome evidence must be observed by review time and after the registered checkpoint close.");
  }
  if (input.prior && (input.prior.evidenceSha256 !== evidence.supersedes?.sha256 ||
      input.prior.decisionManifestSha256 !== input.decisionManifestSha256 || input.prior.entrySha256 !== input.entrySha256 ||
      input.prior.result.horizon !== horizon || Date.parse(input.prior.result.observedAt) > observedAt)) {
    throw new Error("Only the verified parent checkpoint may supply unchanged filing evidence.");
  }
  const prior = new Map(input.prior?.result.rows.map((row) => [row.securityId, row.actual]));
  const expected = new Set(input.forecasts.map(({ securityId }) => securityId));
  const claims = new Map(evidence.rows.map((row) => [row.securityId, row]));
  const entries = new Map(input.entries.map((row) => [row.securityId, row]));
  if (expected.size !== input.forecasts.length || entries.size !== input.entries.length || entries.size !== expected.size ||
      [...expected].some((id) => !entries.has(id)) || claims.size !== evidence.rows.length || [...claims.keys()].some((id) => !expected.has(id))) {
    throw new Error("The checkpoint contains duplicate securities or a different formation roster.");
  }
  for (const pin of evidence.sources.fundamentals?.supportingFiles ?? []) {
    readPinnedAttachment(pin, input.directory, "Filing", input.retainRaw, input.findRetainedRaw);
  }
  const marketSource = evidence.sources.wealth;
  const marketFiles = marketSource?.supportingFiles ?? [];
  const benchmarkFiles = evidence.benchmarkInputs ?? [];
  if (!Array.isArray(marketFiles)) throw new Error("The market source files must be an array.");
  if (!Array.isArray(benchmarkFiles)) throw new Error("The benchmark input files must be an array.");
  if (marketFiles.length || evidence.benchmarks.length || benchmarkFiles.length ||
      evidence.rows.some((row) => row.decisionWealth || row.executionWealth || row.netBounds)) {
    if (!observedSources(marketSource) || marketSource?.method !== "raw-closes-with-reconciled-actions" ||
        !marketSource.usage?.trim() || dates.execution === null || !marketFiles.length) {
      throw new Error("Wealth evidence needs a registered horizon and pinned original market source files.");
    }
    if (new Set(marketFiles.map(({ name }) => name)).size !== marketFiles.length ||
        new Set(marketFiles.map(({ sha256 }) => sha256)).size !== marketFiles.length) {
      throw new Error("The market source files must have distinct filenames and digests.");
    }
    for (const pin of marketFiles) {
      if (!readPinnedAttachment(pin, input.directory, "Market", input.retainRaw, input.findRetainedRaw).length) {
        throw new Error(`Empty market source attachment: ${pin.name}.`);
      }
    }
  }
  const symbols = new Set(input.forecasts.flatMap(({ sizeBenchmark, broadBenchmark }) => sizeBenchmark ? [broadBenchmark, sizeBenchmark] : [broadBenchmark]));
  const reconstructions = [];
  if (benchmarkFiles.length && dates.execution) {
    const normalized = new Set(benchmarkFiles.map(({ sha256 }) => sha256));
    if (normalized.size !== benchmarkFiles.length) throw new Error("Duplicate normalized benchmark attachment.");
    const originalSources = new Set(marketFiles.map(({ sha256 }) => sha256).filter((digest) => !normalized.has(digest)));
    const benchmarkWindows = benchmarkFiles.map((pin) => {
      if (!marketFiles.some((market) => market.name === pin.name && market.sha256 === pin.sha256)) {
        throw new Error(`Unpinned normalized benchmark attachment: ${pin.name}.`);
      }
      const bytes = readPinnedAttachment(pin, input.directory, "Market", input.retainRaw, input.findRetainedRaw);
      const normalizedInput = JSON.parse(bytes.toString("utf8")) as BenchmarkInputs;
      if (typeof normalizedInput?.id !== "string" || !normalizedInput.id.trim()) {
        throw new Error(`A normalized benchmark attachment lacks a fund identifier: ${pin.name}.`);
      }
      return { normalized: normalizedInput, sha256: pin.sha256 };
    });
    for (const windows of Map.groupBy(benchmarkWindows, ({ normalized }) => normalized.id).values()) {
      const result = reconstructBenchmarkWindows(windows.map(({ normalized }) => normalized), calendar, quarter.decision.date,
        dates.execution.date, observedAt, originalSources);
      const digests = windows.map(({ sha256 }) => sha256);
      reconstructions.push({ ...result, inputPins: digests.length === 1 ? { inputSha256: digests[0] } : { inputSha256s: digests.sort() } });
    }
  }
  const derived = reconstructions.map(({ track }) => track);
  const tracks = benchmarkSeries([...evidence.benchmarks, ...derived], new Set(derived.map(({ id }) => id)), observedAt, symbols, calendar);
  const wealthFrom = (row: ForecastRow, start: string, end: string, key: keyof Paths, quote: VerifiedQuote | null,
    status: Parameters<typeof holdingWealth>[0]["fillStatus"]) =>
    wealthPath(row, start, end, key === "decision" ? claims.get(row.securityId)?.decisionWealth : claims.get(row.securityId)?.executionWealth,
      quote, status, row.sizeBenchmark ? tracks.get(row.sizeBenchmark) : undefined, calendar, key === "execution");
  const details = input.forecasts.map((row) => {
    const entry = entries.get(row.securityId)!;
    if (entry.entryDate !== quarter.entry.date) throw new Error("The entry receipt uses another session.");
    const claim = claims.get(row.securityId);
    const previous = prior.get(row.securityId);
    // The archived original report already hashed its SEC inputs and selected
    // accessions. An unchanged filing claim can travel with the parent receipt
    // when an independent wealth attachment is added on a fresh runner.
    const actual = !claim?.actuals ? null :
      previous && "target" in previous.reported && JSON.stringify(previous.source) === JSON.stringify(claim.actuals) ? previous :
        firstReport(row, claim.actuals, evidence, quarter, input.directory, input.retainRaw, input.findRetainedRaw);
    const bounds = claim?.netBounds;
    if (bounds && (!finite(bounds.lower) || bounds.lower < 0 || !finite(bounds.upper) || bounds.upper < bounds.lower || !bounds.source?.trim())) {
      throw new Error(`Invalid documented payoff bounds for ${row.securityId}.`);
    }
    const decisionQuote = row.quote.price === null ? null : { session: row.quote.quoteDate!, close: row.quote.price, source: "frozen-decision-close" };
    const entryQuote = entry.price === null ? null : { session: entry.entryDate, close: entry.price, source: entry.source ?? "" };
    const fromDecision = dates.execution ? wealthFrom(row, quarter.decision.date, dates.decision.date, "decision", decisionQuote,
      decisionQuote ? "filled" : "unresolved") : null;
    const fromExecution = dates.execution ? wealthFrom(row, quarter.entry.date, dates.execution.date, "execution", entryQuote,
      entry.status === "filled" || entry.status === "verified-unfilled" ? entry.status : "unresolved") : null;
    return { securityId: row.securityId, issuerId: row.issuerId, actual, fromDecision, fromExecution,
      benchmarks: dates.execution ? positionBenchmarks(row, tracks, quarter.entry.date, dates.execution.date) : null, bounds };
  });
  const byId = new Map(details.map((row) => [row.securityId, row]));
  const comparableActual = (row: ForecastRow) => {
    const actual = byId.get(row.securityId)?.actual;
    return actual?.scopeChange ? undefined : actual?.reported;
  };
  const fundamentalRows: FundamentalObservation[] | null = horizon === 7 ? null : input.forecasts.map((row) => {
    const actual = comparableActual(row);
    const cash = measuredFundamental(row, actual, horizon, "cash");
    const cashConversion = row.cashConversionBasis && row.issuerId ? {
      issuerId: row.issuerId, securityId: row.securityId, formationStatus: row.cashConversionBasis.status,
      pairedAt: cash[0] && pairedScalar(cash[0]) ? cash[0].availableAt : undefined,
      movement: byId.get(row.securityId)?.actual?.cashConversion,
    } : undefined;
    return { size: row.size ?? "unclassified", anchoredOperating: !!row.fundamentalAnchor &&
      (row.incumbent.route === "operating" || row.checkout.route === "operating"),
      revenue: measuredFundamental(row, actual, horizon, "revenue"), cash,
      drivers: compareCashDrivers(row, actual, horizon, cash[0]), cashConversion };
  });
  const bySize = fundamentalRows ? Map.groupBy(fundamentalRows, ({ size }) => size) : null;
  const fundamentalsBySize = bySize ? Object.fromEntries(fundamentalSizes.map((size) => {
    const rows = bySize.get(size) ?? [];
    return [size, { roster: rows.length, anchoredOperating: rows.filter(({ anchoredOperating }) => anchoredOperating).length,
      ...summarizeFundamentals(rows) }];
  })) : null;
  const returnSamples = (field: (model: Evaluation) => number | null) => {
    const years = yearsBetween(quarter.decision.date, dates.decision.date);
    const rows = input.forecasts.map((row) => {
      const outcome = byId.get(row.securityId)?.fromDecision;
      return { issuerId: row.issuerId, actual: outcome?.status === "observed" ? annualize(outcome.gross, years) : null,
        before: field(row.incumbent), after: field(row.checkout), persistence: 10, normalized: row.controls?.returnPct ?? null };
    });
    const observed = rows.flatMap((row) => row.actual === null ? [] : [{ ...row, actual: row.actual }]);
    const common = rows.flatMap((row) => finite(row.before) && finite(row.after) && finite(row.normalized)
      ? [{ ...row, before: row.before, after: row.after, normalized: row.normalized }] : []);
    const compare = (first: "before" | "after" | "normalized", second: "before" | "persistence" | "normalized") =>
      pairedAbsoluteErrorBounds(common.map((row) => ({ first: row[first], second: row[second], actual: row.actual })));
    const unresolved = common.filter(({ actual }) => actual === null).length;
    return {
      observed: summarize(observed),
      calibration: {
        formationCoverage: {
          incumbent: rows.filter(({ before }) => finite(before)).length,
          checkout: rows.filter(({ after }) => finite(after)).length,
          newlyCovered: rows.filter(({ before, after }) => !finite(before) && finite(after)).length,
          newlyWithheld: rows.filter(({ before, after }) => finite(before) && !finite(after)).length,
        },
        commonSampleSecurities: common.length,
        commonSampleDistinctIssuers: new Set(common.flatMap(({ issuerId }) => issuerId && /^\d{10}$/.test(issuerId) ? [issuerId] : [])).size,
        unresolvedSecurities: unresolved,
        comparisons: {
          checkoutMinusIncumbent: compare("after", "before"),
          checkoutMinusFlat: compare("after", "persistence"),
          checkoutMinusNormalized: compare("after", "normalized"),
          incumbentMinusFlat: compare("before", "persistence"),
          incumbentMinusNormalized: compare("before", "normalized"),
          normalizedMinusFlat: compare("normalized", "persistence"),
        },
      },
    };
  };
  const portfolioYears = dates.execution ? yearsBetween(quarter.entry.date, dates.execution.date) : 0;
  const positions = new Map(details.flatMap((row) => row.fromExecution && row.benchmarks ? [[row.securityId, {
    path: row.fromExecution, benchmarks: row.benchmarks, bounds: row.bounds,
  }]] : []));
  const portfolio = dates.execution ? Object.fromEntries(Object.entries(input.portfolios).map(([id, { intended }]) =>
    [id, portfolioCheckpoint(intended, positions, portfolioYears)])) : null;
  const compareWeights = (candidate: Weights = [], reference: Weights = []) => pairedNetWealthComparison(
    candidate, reference, (id) => {
      const position = positions.get(id);
      return position && { net: position.path.net, bounds: position.bounds };
    });
  const comparePortfolios = (candidate: string, reference: string) =>
    compareWeights(input.portfolios[candidate]?.intended, input.portfolios[reference]?.intended);
  const terminalNetWealthDifferences = portfolio ? Object.fromEntries(["fair-value-gap", "shareholder-irr"].map((strategy) => {
    const checkout = `checkout-${strategy}`;
    return [strategy, {
      checkoutMinusIncumbent: comparePortfolios(checkout, `incumbent-${strategy}`),
      checkoutMinusNormalized: comparePortfolios(checkout, "normalized-cash-yield"),
      checkoutMinusEqual: comparePortfolios(checkout, "eligible-equal-weight"),
    }];
  })) : null;
  const summarizePaired = (compare: typeof comparePortfolios, includeResearch: boolean) => input.portfolioComparisons
    ? Object.fromEntries(Object.entries(input.portfolioComparisons).filter(([, { research }]) => includeResearch || !research)
      .map(([group, { candidate, reference, equalWeight, matchedIncumbent, research }]) => {
      const names = equalWeight === undefined ? [candidate, reference] : [candidate, reference, equalWeight];
      if (matchedIncumbent) names.push(matchedIncumbent.checkout, matchedIncumbent.incumbent);
      if (new Set(names).size !== names.length || names.some((id) => !Object.hasOwn(input.portfolios, id))) {
        throw new Error(`Invalid frozen portfolio comparison: ${group}.`);
      }
      return [group, { candidate, reference, terminalCandidateMinusReference: compare(candidate, reference),
        ...(research ? { research } : {}),
        ...(equalWeight === undefined ? {} : { equalWeight, terminalCandidateMinusEqualWeight: compare(candidate, equalWeight),
          terminalReferenceMinusEqualWeight: compare(reference, equalWeight) }),
        ...(matchedIncumbent ? { matchedIncumbent: { ...matchedIncumbent,
          terminalCheckoutMinusIncumbent: compare(matchedIncumbent.checkout, matchedIncumbent.incumbent) } } : {}),
      }];
    })) : null;
  const summarizeActualCoverage = (compare: typeof comparePortfolios) => input.actualCoverageComparisons
    ? Object.fromEntries(Object.entries(input.actualCoverageComparisons).map(([group, { checkout, incumbent, cashYield }]) => {
      const names = [checkout, incumbent, cashYield];
      if (new Set(names).size !== names.length || names.some((id) => !Object.hasOwn(input.portfolios, id))) {
        throw new Error(`Invalid actual-coverage portfolio comparison: ${group}.`);
      }
      return [group, { checkout, incumbent, cashYield, terminalCheckoutMinusIncumbent: compare(checkout, incumbent),
        terminalCheckoutMinusCashYield: compare(checkout, cashYield),
        terminalIncumbentMinusCashYield: compare(incumbent, cashYield) }];
    })) : null;
  const pairedPortfolioWealth = portfolio ? summarizePaired(comparePortfolios, true) : null;
  const actualCoveragePortfolioWealth = portfolio ? summarizeActualCoverage(comparePortfolios) : null;
  const rankWeighted = input.rankWeightedPortfolios;
  const compareRankWeighted = (candidate: string, reference: string) => compareWeights(
    rankWeighted?.[candidate]?.intended ?? input.portfolios[candidate]?.intended,
    rankWeighted?.[reference]?.intended ?? input.portfolios[reference]?.intended);
  const rankWeightSensitivity = portfolio && rankWeighted ? {
    portfolio: Object.fromEntries(Object.entries(rankWeighted).map(([name, { intended }]) => {
      const original = input.portfolios[name]?.intended;
      const selected = new Set(original?.map(({ securityId }) => securityId));
      if (!original || intended.length !== selected.size || intended.some(({ securityId }) => !selected.has(securityId))) {
        throw new Error(`Rank weighting changed the frozen selections: ${name}.`);
      }
      return [name, { ...portfolioCheckpoint(intended, positions, portfolioYears),
        terminalRankWeightedMinusPrimary: compareWeights(intended, original) }];
    })),
    pairedPortfolioWealth: summarizePaired(compareRankWeighted, false),
    actualCoveragePortfolioWealth: summarizeActualCoverage(compareRankWeighted),
  } : null;
  const sectorNeutral = portfolio ? Object.fromEntries(["fair-value-gap", "shareholder-irr"].map((strategy) => {
    const equal = portfolio[`eligible-${strategy}-neutral`]?.net;
    const relative = (label: string) => {
      const outcome = portfolio[`${label}-${strategy}-neutral`]?.net;
      return finite(outcome) && finite(equal) ? annualize(outcome, portfolioYears) - annualize(equal, portfolioYears) : null;
    };
    return [strategy, { incumbent: relative("incumbent"), checkout: relative("checkout") }];
  })) : null;
  // Both score streams use the identical realized shares. The published
  // enterprise IRR has no shareholder-return error until enterprise payoffs exist.
  const publishedEquity = dates.execution ? returnSamples((model) => model.publishedReturnBasis === "Equity IRR" ? model.irrPct : null) : null;
  const modeledShareholder = dates.execution ? returnSamples((model) => model.rankShareholderIrrPct) : null;
  const futureFairValue = scoreFrozenFutureFairValues(input.forecasts, horizon, quarter.decision.date, dates.decision.date,
    (securityId) => claims.get(securityId)?.decisionWealth);
  return {
    horizon, dates, observedAt: evidence.observedAt, rows: details, roster: expected.size,
    ...(futureFairValue ? { futureFairValue } : {}),
    fundamentals: fundamentalRows ? summarizeFundamentals(fundamentalRows) : null,
    ...(fundamentalsBySize ? { fundamentalsBySize } : {}),
    shareholderReturns: publishedEquity && modeledShareholder ? {
      role: horizon === 5 ? "primary" : "sensitivity",
      publishedEquity: publishedEquity.observed,
      modeledShareholder: modeledShareholder.observed,
      ...(input.forecasts.length ? { calibration: {
        publishedEquity: publishedEquity.calibration, modeledShareholder: modeledShareholder.calibration,
      } } : {}),
      unscoredEnterprise: Object.fromEntries((["incumbent", "checkout"] as ForecastField[]).map((model) =>
        [model, input.forecasts.filter((row) => row[model].publishedReturnBasis === "Enterprise IRR" && row[model].irrPct !== null).length])),
    } : null,
    portfolio, sectorNeutral, terminalNetWealthDifferences,
    ...(pairedPortfolioWealth ? { pairedPortfolioWealth } : {}),
    ...(actualCoveragePortfolioWealth ? { actualCoveragePortfolioWealth } : {}),
    ...(rankWeightSensitivity ? { rankWeightSensitivity } : {}),
    ...(reconstructions.length ? { benchmarkReconstruction: reconstructions.map(({ coverage, inputPins }) => ({
      ...coverage, ...inputPins,
    })) } : {}),
  };
}

