import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import {
  compactCompanyFacts, compactFilingCatalog, firstReportedTarget, parseActualFacts, parseOriginalFilings, type FiledShareScale, type Horizon,
} from "./valuation-research-actuals.ts";
import { pairedAbsoluteErrorBounds } from "./valuation-research-calibration.ts";
import { sha256 } from "./valuation-research-hash.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { Evaluation, ForecastRow, recordProspectiveEntries } from "./valuation-research-prospective.ts";
import { isDate, type ResearchCalendar } from "./valuation-research-time.ts";
import { checkpointCatalogShards, checkpointFilings, earliestCheckpointPeriod } from "./valuation-research-sec-checkpoints.ts";
import { holdingWealth, pairedNetWealthBounds, summarizeSelectedWealth, type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs, type BenchmarkTrack } from "./valuation-research-benchmark-track.ts";
import { reviewFrozenFutureFairValues, scoreFrozenFutureFairValues } from "./valuation-research-fair-value-checkpoint.ts";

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
type SplitCoverage = { through: string; source: string; changes: { date: string; newPerOld: number; source: string }[] };
export type TargetFiles = {
  filings: FilePin[];
  companyFacts: FilePin;
  originalSecResponses?: { filings: FilePin[]; companyFacts: FilePin; periodFrom?: string; observedAt?: string };
  supportingFiles?: FilePin[];
  splitCoverage?: SplitCoverage;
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
  scorerObjectSha256?: string;
  supersedes?: CheckpointEvidence["supersedes"];
  secSourceObjects?: string[];
  sourceObjectSha256s?: string[];
  result: ReturnType<typeof scoreProspectiveCheckpoint>;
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

function readPinnedAttachment({ name, sha256: expected }: FilePin, directory: string, label: "Filing" | "Market",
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
  rows: (Omit<SplitCoverage, "source"> & { securityId: string; issuerId: string; accession: string; from: string })[];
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
  const compactFacts = compactCompanyFacts(readFile(companyFacts), issuer, records);
  // Compare the JSON bytes so zlib upgrades can change gzip framing without changing the input.
  if (sha256(compactFilingCatalog(issuer, records)) !== input.filings[0].sha256 ||
      !gunzipSync(compactFacts).equals(gunzipSync(readFile(input.companyFacts)))) {
    throw new Error(`Compact filing inputs differ from their original SEC responses: ${issuer}.`);
  }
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
  verifyCollectedSecInputs(input, issuerId, anchor.periodEnd, checkpoint.horizon, observed, readFile);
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
    splitFactor(filing) {
      const accepted = exchangeDate(Date.parse(filing.acceptedAt));
      if (!coverage || accepted > coverage.through) return null;
      const changes = coverage.changes.filter(({ date }) => date <= accepted);
      if (changes.some(({ date }) => date > filing.periodEnd)) return null;
      const factor = changes.reduce((product, { newPerOld }) => product * newPerOld, 1);
      return finite(factor) && factor > 0 ? factor : null;
    },
  });
  return { reported: actual, scopeChange: input.scopeChange ?? null, source: input };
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
    documentedNetBounds: complete && Math.abs(summary.unresolvedWeight - bounded) < 1e-9 ? { lower, upper } : null,
    requiredMeanUnresolvedWealthToMatchSize: size === null || summary.unresolvedWeight === 0 ? null
      : (size - summary.knownNetContribution) / summary.unresolvedWeight,
  };
}

export function scoreProspectiveCheckpoint(input: {
  quarter: ProspectiveQuarter; calendar: ResearchCalendar; decisionManifestSha256: string; entrySha256: string;
  forecasts: ForecastRow[]; portfolios: Record<string, { intended: Weights }>; entries: EntryRows;
  evidence: CheckpointEvidence; directory: string; now: number; retainRaw: (bytes: Buffer) => string;
  prior?: VerifiedParent;
  /** Earlier entry digests from the verified chain for this exact decision. */
  entryAncestry?: readonly string[];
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
      input.prior.decisionManifestSha256 !== input.decisionManifestSha256 ||
      input.prior.entrySha256 !== input.entrySha256 && !input.entryAncestry?.includes(input.prior.entrySha256) ||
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
  const fundamentals = (forecasts: readonly ForecastRow[]) => {
    const revenue = summarize(forecasts.flatMap((row) =>
      measuredFundamental(row, comparableActual(row), horizon, "revenue")));
    const cash = forecasts.map((row) => {
      const actual = comparableActual(row);
      const samples = measuredFundamental(row, actual, horizon, "cash");
      return { samples, drivers: compareCashDrivers(row, actual, horizon, samples[0]) };
    });
    const cashFlowPerShare = summarize(cash.flatMap(({ samples }) => samples));
    const cashFlowErrorDrivers = cashFlowPerShare.paired
      ? summarizeCashDrivers(cash.flatMap(({ drivers }) => drivers), cashFlowPerShare.paired) : null;
    return { revenue, cashFlowPerShare, ...(cashFlowErrorDrivers ? { cashFlowErrorDrivers } : {}) };
  };
  const bySize = horizon === 7 ? null : Object.fromEntries(fundamentalSizes.map((size) => {
    const rows = input.forecasts.filter((row) => (row.size ?? "unclassified") === size);
    const anchoredOperating = rows.filter((row) => !!row.fundamentalAnchor &&
      (row.incumbent.route === "operating" || row.checkout.route === "operating")).length;
    return [size, { roster: rows.length, anchoredOperating, ...fundamentals(rows) }];
  })) as Record<FundamentalSize, ReturnType<typeof fundamentals> & { roster: number; anchoredOperating: number }>;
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
  const terminalNetWealthDifferences = portfolio ? Object.fromEntries(["fair-value-gap", "shareholder-irr"].map((strategy) => {
    const checkout = input.portfolios[`checkout-${strategy}`]?.intended ?? [];
    const compareWealth = (reference: string) => pairedNetWealthBounds(checkout, input.portfolios[reference]?.intended ?? [], (id) => {
      const position = positions.get(id);
      return position && { net: position.path.net, bounds: position.bounds };
    });
    return [strategy, {
      checkoutMinusIncumbent: compareWealth(`incumbent-${strategy}`),
      checkoutMinusNormalized: compareWealth("normalized-cash-yield"),
      checkoutMinusEqual: compareWealth("eligible-equal-weight"),
    }];
  })) : null;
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
    fundamentals: horizon === 7 ? null : fundamentals(input.forecasts),
    ...(bySize ? { fundamentalsBySize: bySize } : {}),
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
    ...(reconstructions.length ? { benchmarkReconstruction: reconstructions.map(({ coverage, inputPins }) => ({
      ...coverage, ...inputPins,
    })) } : {}),
  };
}

export function currentCheckpoints<T extends Pick<CheckpointReceipt, "evidenceSha256" | "recordedAt" | "supersedes"> &
  { result: Pick<CheckpointReceipt["result"], "horizon" | "observedAt"> }>(receipts: readonly T[]) {
  const current = new Map<CheckpointHorizon, T>();
  for (const [horizon, versions] of Map.groupBy(receipts, ({ result }) => result.horizon)) {
    const records = new Map(versions.map((receipt) => [receipt.evidenceSha256, receipt]));
    if (records.size !== versions.length) throw new Error("Duplicate prospective checkpoint evidence.");
    const roots = versions.filter((receipt) => !receipt.supersedes);
    const newer = new Map<string, T>();
    for (const receipt of versions) {
      const previous = receipt.supersedes;
      if (!previous) continue;
      const prior = records.get(previous.sha256);
      if (!prior || !previous.reason?.trim() || newer.has(previous.sha256) ||
          Date.parse(prior.result.observedAt) > Date.parse(receipt.result.observedAt) ||
          Date.parse(prior.recordedAt) > Date.parse(receipt.recordedAt)) {
        throw new Error("Checkpoint revisions must extend one observed history in order and record the reason.");
      }
      newer.set(previous.sha256, receipt);
    }
    if (roots.length !== 1) throw new Error("A prospective checkpoint requires one original evidence record.");
    let head = roots[0];
    let visited = 1;
    while (newer.has(head.evidenceSha256) && visited <= versions.length) {
      head = newer.get(head.evidenceSha256)!;
      visited++;
    }
    if (visited !== versions.length) throw new Error("Prospective checkpoint revisions contain a fork or cycle.");
    current.set(horizon, head);
  }
  return current;
}

type ReviewCohort = {
  quarter: ProspectiveQuarter; digest: string; model: string; prior: string;
  checkpoints: CheckpointReceipt[]; investigateDrift: boolean | null;
};

function disjointWindows<T extends { fromAt: string; throughAt: string }>(cohorts: T[]) {
  let priorEnd = -Infinity;
  return cohorts.toSorted((a, b) => Date.parse(a.throughAt) - Date.parse(b.throughAt) ||
    Date.parse(a.fromAt) - Date.parse(b.fromAt)).filter(({ fromAt, throughAt }) => {
    if (Date.parse(fromAt) <= priorEnd) return false;
    priorEnd = Date.parse(throughAt);
    return true;
  });
}

function average<T>(rows: T[], value: (row: T) => number) {
  return rows.length ? rows.reduce((sum, row) => sum + value(row), 0) / rows.length : null;
}

function disjointAverageRange<T extends { fromAt: string; throughAt: string }>(cohorts: T[], value: (row: T) => number) {
  const windows = cohorts.map((row) => ({ from: Date.parse(row.fromAt), through: Date.parse(row.throughAt), effect: value(row) }))
    .sort((a, b) => a.through - b.through || a.from - b.from);
  // For each prefix, retain the largest disjoint cohort count and the extreme sums at that count.
  const best = [{ count: 0, low: 0, high: 0 }];
  for (const [index, window] of windows.entries()) {
    const compatible = windows.findLastIndex(({ through }, earlier) => earlier < index && through < window.from);
    const previous = best[compatible + 1];
    const include = { count: previous.count + 1, low: previous.low + window.effect, high: previous.high + window.effect };
    const exclude = best[index];
    best.push(include.count > exclude.count ? include : include.count < exclude.count ? exclude :
      { count: include.count, low: Math.min(include.low, exclude.low), high: Math.max(include.high, exclude.high) });
  }
  const { count, low, high } = best.at(-1)!;
  return { cohorts: count, low: count ? low / count : null, high: count ? high / count : null };
}

type ReturnCalibration = NonNullable<NonNullable<CheckpointReceipt["result"]["shareholderReturns"]>["calibration"]>["publishedEquity"];

function summarizeReturnCalibration(rows: { fromAt: string; throughAt: string; calibration: ReturnCalibration }[],
  minimumMaturedCohorts: number) {
  const sampled = rows.filter(({ calibration }) => calibration.commonSampleSecurities > 0);
  if (!sampled.length) return null;
  const observed = sampled.filter(({ calibration }) => calibration.unresolvedSecurities < calibration.commonSampleSecurities);
  const disjointObserved = disjointWindows(observed);
  const keys = Object.keys(sampled[0].calibration.comparisons) as (keyof ReturnCalibration["comparisons"])[];
  const comparisons = Object.fromEntries(keys.map((key) => {
    const cohorts = sampled.flatMap(({ fromAt, throughAt, calibration }) => {
      const bounds = calibration.comparisons[key]?.fullSampleMaeDifferenceBoundsPctPoints;
      return bounds ? [{ fromAt, throughAt, ...bounds }] : [];
    });
    const lower = disjointAverageRange(cohorts, (row) => row.lower);
    const upper = disjointAverageRange(cohorts, (row) => row.upper);
    return [key, {
      cohortsWithBounds: cohorts.length,
      averageMaeDifferenceBoundsPctPoints: { lower: average(cohorts, (row) => row.lower), upper: average(cohorts, (row) => row.upper) },
      disjointAverageMaeDifferenceBoundsPctPoints: { cohorts: lower.cohorts, lower: lower.low, upper: upper.high },
    }];
  }));
  return {
    weighting: "equal-cohort",
    cohortsWithCommonForecasts: sampled.length,
    cohortsWithObservedCommonReturns: observed.length,
    fullyObservedCohorts: observed.filter(({ calibration }) => calibration.unresolvedSecurities === 0).length,
    disjointCohortsWithObservedCommonReturns: disjointObserved.length,
    minimumMaturedCohorts,
    status: observed.length < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison",
    comparisons,
  };
}

function issuerSensitivity(cohorts: ReturnType<typeof summarize>[]) {
  const withIdentities = cohorts.filter((cohort) => Array.isArray(cohort.issuerErrors));
  if (!withIdentities.length) return null;
  const issuerFormations = withIdentities.flatMap(({ issuerErrors }) => issuerErrors);
  const grouped = [...Map.groupBy(issuerFormations, ({ issuerId }) => issuerId).values()];
  // Scoring averages securities within each issuer and formation. Here each
  // issuer averages its formation scores and contributes once to the review.
  const errors = grouped.map((issuer) => ({
    incumbent: average(issuer, (row) => row.incumbent)!,
    checkout: average(issuer, (row) => row.checkout)!,
    primary: average(issuer, (row) => row.primary)!,
    normalized: average(issuer, (row) => row.normalized)!,
  }));
  const differences = errors.map(({ incumbent, checkout }) => checkout - incumbent);
  const total = differences.reduce((sum, value) => sum + value, 0);
  const identified = issuerFormations.reduce((sum, row) => sum + row.observations, 0);
  const paired = withIdentities.reduce((sum, row) => sum + row.paired, 0);
  const leaveOneIssuerOut = differences.length > 1 ? {
    lower: (total - Math.max(...differences)) / (differences.length - 1),
    upper: (total - Math.min(...differences)) / (differences.length - 1),
  } : null;
  const control = (key: "primary" | "normalized") => ({
    incumbentMinusControl: average(errors, (row) => row.incumbent - row[key]),
    checkoutMinusControl: average(errors, (row) => row.checkout - row[key]),
  });
  return {
    cohortsWithIssuerEvidence: withIdentities.length, issuers: grouped.length,
    repeatedIssuers: grouped.filter((issuer) => issuer.length > 1).length,
    identifiedPairedObservations: identified, unidentifiedPairedObservations: paired - identified,
    checkoutMinusIncumbent: average(differences, (value) => value), leaveOneIssuerOut,
    controls: { primary: control("primary"), normalized: control("normalized") },
  };
}

function benchmarkExcessBounds(portfolio: ReturnType<typeof portfolioCheckpoint> | undefined, years: number) {
  const bounds = portfolio?.documentedNetBounds;
  if (!portfolio || !bounds) return null;
  const lower = annualize(bounds.lower, years);
  const upper = annualize(bounds.upper, years);
  const excess = (benchmark: number | null) => {
    if (!finite(benchmark)) return null;
    const reference = annualize(benchmark, years);
    return { lower: lower - reference, upper: upper - reference };
  };
  const broad = excess(portfolio.broad);
  const size = excess(portfolio.size);
  return broad || size ? { broad, size, unresolvedWeight: portfolio.unresolvedWeight } : null;
}

export function reviewMaturedCohorts(input: {
  cohorts: ReviewCohort[]; calendar: ResearchCalendar; now: number; minimumMaturedCohorts: number;
}) {
  const { calendar, now, minimumMaturedCohorts } = input;
  if (!Number.isFinite(now) || !Number.isSafeInteger(minimumMaturedCohorts) || minimumMaturedCohorts < 1) {
    throw new Error("Invalid quarterly review clock or minimum cohort count.");
  }
  const sorted = input.cohorts.toSorted((a, b) => a.quarter.decision.date.localeCompare(b.quarter.decision.date));
  const status = sorted.map((cohort) => {
    const heads = currentCheckpoints(cohort.checkpoints.filter(({ recordedAt }) => Date.parse(recordedAt) <= now));
    const horizons = ([1, 3, 5, 7] as const).map((horizon) => {
      let due: ReturnType<typeof checkpointSessions> | null = null;
      try {
        due = checkpointSessions(cohort.quarter, calendar, horizon);
      } catch (error) {
        if (!(error instanceof Error) || !/Exchange schedule does not cover|No scheduled session through/.test(error.message)) throw error;
      }
      const receipt = heads.get(horizon);
      if (receipt && receipt.decisionManifestSha256 !== cohort.digest) throw new Error("The checkpoint belongs to a different decision.");
      const end = due ? (due.execution ?? due.decision).closeAt : null;
      const staleCalendar = !!receipt && JSON.stringify(receipt.result.dates) !== JSON.stringify(due);
      const anyMeasured = !!receipt && (Boolean(receipt.result.futureFairValue?.outcomeCoverage.measured?.issuers) ||
        receipt.result.rows.some(({ actual, fromDecision, fromExecution }) =>
        actual && !actual.scopeChange && "revenue" in actual.reported &&
          (actual.reported.revenue !== null || actual.reported.cashFlowPerFormationShare !== null) ||
        fromDecision?.status === "observed" || fromExecution?.status === "observed"));
      return {
        horizon, due, receipt: receipt?.evidenceSha256 ?? null, outcome: staleCalendar ? null : receipt?.result ?? null,
        status: staleCalendar ? "calendar-reconciliation-required" : receipt ? anyMeasured ? "measured" : "evidence-incomplete" :
          !end ? "calendar-needed" : Date.parse(end) > now ? "awaiting-maturity" : "missing-evidence",
      };
    });
    return { ...cohort, horizons };
  });
  const report = [];
  for (const [pair, cohorts] of Map.groupBy(status, (cohort) => `${cohort.prior}/${cohort.model}`)) {
    const [incumbent, checkout] = pair.split("/");
    for (const horizon of [1, 3, 5, 7] as const) {
      const checkpoints = cohorts.flatMap(({ quarter, horizons }) => {
        const measured = horizons.find((item) => item.horizon === horizon)?.outcome;
        return measured ? [{ quarter, measured }] : [];
      });
      const targets = ["revenue", "cash-flow-per-share", "published-equity-return", "modeled-shareholder-return",
        "fair-value-gap-wealth", "shareholder-irr-wealth"] as const;
      const summarizeTarget = (target: typeof targets[number], size?: FundamentalSize) => {
        const portfolioStrategy = target === "fair-value-gap-wealth" ? "fair-value-gap" :
          target === "shareholder-irr-wealth" ? "shareholder-irr" : null;
        const fundamental = target === "revenue" || target === "cash-flow-per-share";
        const measure = portfolioStrategy ? "annualized-return-pct-points" :
          fundamental ? "mae-pct-of-formation-scale" : "annualized-return-mae-pct-points";
        const primaryControl = portfolioStrategy ? "eligible-equal-weight" : fundamental ? "persistence" : "flat-10-percent";
        const normalizedControl = fundamental ? "normalized-fundamental" : "normalized-cash-yield";
        const fundamentals = (measured: CheckpointReceipt["result"]) =>
          size ? measured.fundamentalsBySize?.[size] : measured.fundamentals;
        const forecastSummary = (measured: CheckpointReceipt["result"]) =>
          target === "revenue" ? fundamentals(measured)?.revenue :
            target === "cash-flow-per-share" ? fundamentals(measured)?.cashFlowPerShare :
              target === "published-equity-return" ? measured.shareholderReturns?.publishedEquity : measured.shareholderReturns?.modeledShareholder;
        const calibrationFor = (measured: CheckpointReceipt["result"]) => target === "published-equity-return"
          ? measured.shareholderReturns?.calibration?.publishedEquity
          : target === "modeled-shareholder-return" ? measured.shareholderReturns?.calibration?.modeledShareholder : undefined;
        const returnCalibration = summarizeReturnCalibration(checkpoints.flatMap(({ quarter, measured }) => {
          const calibration = calibrationFor(measured);
          return calibration ? [{ fromAt: quarter.decision.closeAt, throughAt: measured.dates.decision.closeAt, calibration }] : [];
        }), minimumMaturedCohorts);
        const differences = checkpoints.flatMap(({ quarter, measured }) => {
          const from = portfolioStrategy ? quarter.entry : quarter.decision;
          const exit = portfolioStrategy ? measured.dates.execution : measured.dates.decision;
          if (!exit) return [];
          let before: number | null;
          let after: number | null;
          let primary: number | null;
          let normalized: number | null;
          let pairedObservations: number | null = null;
          let availableAt = Date.parse(exit.closeAt);
          if (portfolioStrategy) {
            const years = yearsBetween(from.date, exit.date);
            const value = (key: string) => {
              const net = measured.portfolio?.[key]?.net;
              return finite(net) ? annualize(net, years) : null;
            };
            before = value(`incumbent-${portfolioStrategy}`);
            after = value(`checkout-${portfolioStrategy}`);
            primary = value(primaryControl);
            normalized = value(normalizedControl);
          } else {
            const result = forecastSummary(measured);
            before = result?.incumbent?.mae ?? null;
            after = result?.checkout?.mae ?? null;
            primary = result?.controls?.primary?.mae ?? null;
            normalized = result?.controls?.normalized?.mae ?? null;
            pairedObservations = result?.paired ?? null;
            if (fundamental && result) {
              // The observation time bounds label availability for older summaries without filing clocks.
              availableAt = Math.max(availableAt, Date.parse(result.latestPairedAvailableAt ?? measured.observedAt));
            }
          }
          if (before === null || after === null) return [];
          const compareControl = (value: number | null) => value === null ? null : {
            incumbentMinusControl: before - value, checkoutMinusControl: after - value,
          };
          return [{
            quarter: quarter.id, from: from.date, through: exchangeDate(availableAt), difference: after - before,
            fromAt: from.closeAt, throughAt: new Date(availableAt).toISOString(),
            pairedObservations, controlDifferences: { primary: compareControl(primary), normalized: compareControl(normalized) },
          }];
        });
        const errorDrivers = target === "cash-flow-per-share" ? checkpoints.flatMap(({ quarter, measured }) => {
          const drivers = fundamentals(measured)?.cashFlowErrorDrivers;
          return drivers ? [{ quarter: quarter.id, ...drivers }] : [];
        }) : [];
        const forecastDiagnostics = portfolioStrategy ? [] : checkpoints.flatMap(({ quarter, measured }) => {
          const result = forecastSummary(measured);
          if (!result) return [];
          const { observedOutcomes, paired, incumbent, checkout, controls, coverage, controlsOnWithheld } = result;
          const calibration = calibrationFor(measured);
          return [{ quarter: quarter.id, observedOutcomes, paired, incumbent, checkout, coverage, controlsOnWithheld,
            controls: { [primaryControl]: controls?.primary ?? null, [normalizedControl]: controls?.normalized ?? null },
            ...(calibration ? { calibration } : {}) }];
        });
        const disjoint = disjointWindows(differences);
        const statusFor = (count: number) => count < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison";
        const controls = (kind: "primary" | "normalized") => {
          const comparisons = differences.flatMap(({ controlDifferences, quarter, fromAt, throughAt }) => {
            const result = controlDifferences[kind];
            return result ? [{ quarter, fromAt, throughAt, ...result }] : [];
        });
          const selected = disjointWindows(comparisons);
          return {
            cohorts: comparisons.length, status: statusFor(comparisons.length),
            incumbentMinusControl: average(comparisons, (row) => row.incumbentMinusControl),
            checkoutMinusControl: average(comparisons, (row) => row.checkoutMinusControl),
            disjointIncumbentMinusControl: average(selected, (row) => row.incumbentMinusControl),
            disjointCheckoutMinusControl: average(selected, (row) => row.checkoutMinusControl),
            disjointCohorts: selected.map(({ quarter }) => quarter),
          };
        };
        return {
          target, measure, cohorts: differences.length, minimumMaturedCohorts, status: statusFor(differences.length),
          checkoutMinusIncumbent: average(differences, (row) => row.difference),
          disjointCheckoutMinusIncumbent: average(disjoint, (row) => row.difference),
          controls: { [primaryControl]: controls("primary"), [normalizedControl]: controls("normalized") },
          cohortDifferences: differences, disjointCohorts: disjoint.map(({ quarter }) => quarter),
          ...(errorDrivers.length ? { errorDrivers } : {}),
          ...(forecastDiagnostics.length ? { forecastDiagnostics } : {}),
          ...(returnCalibration ? { returnCalibration: {
            role: horizon === 5 ? "primary-five-year" : "horizon-sensitivity", ...returnCalibration,
          } } : {}),
          issuerSensitivity: portfolioStrategy ? null : issuerSensitivity(checkpoints.flatMap(({ measured }) => {
            const result = forecastSummary(measured);
            return result?.paired ? [result] : [];
          })),
          benchmarkExcessBounds: portfolioStrategy ? checkpoints.flatMap(({ quarter, measured }) => {
            const exit = measured.dates.execution;
            if (!exit || !measured.portfolio) return [];
            const years = yearsBetween(quarter.entry.date, exit.date);
            const range = (id: string) => benchmarkExcessBounds(measured.portfolio?.[id], years);
            const incumbent = range(`incumbent-${portfolioStrategy}`);
            const checkout = range(`checkout-${portfolioStrategy}`);
            const normalizedCashYield = range(normalizedControl);
            const eligibleEqualWeight = range(primaryControl);
            return incumbent || checkout || normalizedCashYield || eligibleEqualWeight ?
              [{ quarter: quarter.id, incumbent, checkout, normalizedCashYield, eligibleEqualWeight }] : [];
          }) : [],
          terminalNetWealthDifferences: portfolioStrategy
            ? checkpoints.flatMap(({ quarter, measured }) => {
              const comparisons = measured.terminalNetWealthDifferences?.[portfolioStrategy];
              return comparisons?.checkoutMinusIncumbent ? [{ quarter: quarter.id, ...comparisons }] : [];
            }) : [],
        };
      };
      const cohortsWithSizeEvidence = checkpoints.filter(({ measured }) => measured.fundamentalsBySize).length;
      const futureFairValue = reviewFrozenFutureFairValues(checkpoints.flatMap(({ quarter, measured }) =>
        measured.futureFairValue ? [{ quarter: quarter.id, score: measured.futureFairValue }] : []), minimumMaturedCohorts);
      report.push({ incumbent, checkout, horizon, ...(futureFairValue ? { futureFairValue } : {}),
        targets: targets.map((target) => summarizeTarget(target)),
        ...(cohortsWithSizeEvidence ? { cohortsWithSizeEvidence, fundamentalsBySize: Object.fromEntries(fundamentalSizes.map((size) =>
          [size, [summarizeTarget("revenue", size), summarizeTarget("cash-flow-per-share", size)]])) } : {}) });
    }
  }
  return {
    reviewedAt: new Date(now).toISOString(), minimumMaturedCohorts,
    cohortStatus: status.map(({ quarter, digest, model, prior, investigateDrift, horizons }) => ({
      quarter: quarter.id, decisionManifestSha256: digest, checkout: model, incumbent: prior, investigateDrift,
      horizons: horizons.map(({ horizon, due, receipt, status }) => ({ horizon, due, receipt, status })),
    })),
    pairedEvidence: report,
  };
}
