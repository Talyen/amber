import { createHash } from "node:crypto";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { filingAvailableAt, isDate, ResearchCalendar, type ExchangeSession } from "./valuation-research-time.ts";
import type { Observation, Payoff, Snapshot } from "./valuation-backtest-metrics.ts";

export type ResearchHorizon = 1 | 3 | 5 | 7;
type Exit = { date: string; growth: number | null };
export type ExecutionOutcome = Exit & {
  benchmarkGrowth: number | null; sizeGrowth: number | null;
  grossGrowth: number | null;
  bounds?: { lower: number; upper: number; source: string };
};

export interface ResearchObservation {
  securityId: string;
  issuerId: string | null;
  decisionDate: string;
  decisionPrice: number | null;
  decisionAt: string;
  entryDate: string;
  entryPrice: number | null;
  entryStatus: "filled" | "verified-unfilled" | "unresolved";
  route: ReturnType<typeof classifyDatedValuationBusiness>["route"];
  datedSic: number | null;
  withholding: string | null;
  sizeBucket: string | null;
  formationEvidence: { holdings: Holdings; calendar: Source; financials: Source; quote: Source; roster: Source };
  execution: Partial<Record<ResearchHorizon, ExecutionOutcome>>;
}

type Holdings = {
  fund: string;
  date: string;
  accession: string;
  publishedAt: string;
  rule: "archival-quarter-close-basket" | "prior-public-holdings";
  rosterSize: number;
};
type Formation = { date: string; holdings: Holdings };
type Source = { source: string; sha256: string; vintage: string };
type VersionedPanel = {
  schemaVersion: 2;
  calendar: { from: string; through: string; sessions: ExchangeSession[]; source: Source };
  sources: { financials: Source; closingQuotes: Source; corporateActions: Source; benchmarks: Source; holdings: Source };
  formations: Formation[];
  panel: RawObservation[];
};
type RawPayoff = {
  forecast: Exit;
  execution: ExecutionOutcome;
  fundamentals?: (NonNullable<Payoff["fundamentals"]> & {
    periodEnd: string; filedAt: string; accession: string; sharesBasis: "decision-units";
  }) | null;
};
type RawObservation = Omit<ResearchObservation, "decisionAt" | "execution" | "route" | "datedSic" | "formationEvidence"> & {
  ticker: string;
  snapshot: (Omit<Snapshot, "priceAsOf" | "price" | "ticker" | "cik" | "sector"> & {
    inputSources: { balanceFiledAt: string; sicFiledAt: string; shareBasisAsOf: string };
  }) | null;
  results: Partial<Record<ResearchHorizon, RawPayoff>>;
};

const horizons = [1, 3, 5, 7] as const;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const growth = (value: unknown): value is number | null => value === null || finite(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const fundingFields = ["cashAndEquiv", "totalDebt", "marketCap"] as const;
const optionalAnnualAmounts = ["grossProfit", "rdExpense", "sgaExpense", "operatingIncome", "netIncome",
  "stockholdersEquity", "depreciationAmortization", "goodwillIntangibles", "dividendsPaid", "cashAndEquiv", "totalDebt"] as const;
const snapshotFields = new Set(["annuals", "filedFundamentals", "businessFacts", "cashAndEquiv", "totalDebt",
  "marketCap", "sic", "valuationInputs", "lastFiling", "inputSources"]);

function sourceIsPinned(source: Source | undefined) {
  return source && text(source.source) && /^[a-f0-9]{64}$/.test(source.sha256) && text(source.vintage);
}

function available(value: unknown, cutoff: ExchangeSession) {
  return typeof value === "string" && filingAvailableAt({ accession: "", acceptedAt: value }, cutoff);
}

function publishedDate(value: unknown) {
  if (!text(value)) return null;
  if (isDate(value)) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? exchangeDate(time) : null;
}

function dateInQuarter(calendar: ResearchCalendar, date: string) {
  const [year, month] = date.split("-").map(Number);
  const quarter = Math.ceil(month / 3) as 1 | 2 | 3 | 4;
  return calendar.quarterClose(year, quarter);
}

function readResearchSnapshot(raw: RawObservation, close: ExchangeSession): Snapshot {
  const source = raw.snapshot;
  const identity = { ticker: raw.ticker, cik: raw.issuerId ?? undefined, sector: "", price: raw.decisionPrice ?? 0, priceAsOf: close.date };
  if (!source) return { ...identity, annuals: [], cashAndEquiv: 0, totalDebt: 0 };
  if (Object.keys(source).some((field) => !snapshotFields.has(field)) ||
      !Array.isArray(source.annuals) || !source.annuals.length ||
      fundingFields.some((field) => !finite(source[field]) || source[field]! < 0) ||
      !available(source.inputSources?.balanceFiledAt, close) || !available(source.inputSources?.sicFiledAt, close) ||
      source.inputSources?.shareBasisAsOf !== close.date ||
      !(finite(source.sic) && Number.isInteger(source.sic) && source.sic >= 1 && source.sic <= 9999)) {
    throw new Error(`Invalid or undated material snapshot input: ${raw.securityId} on ${close.date}.`);
  }
  let lastEnd = "";
  for (const row of source.annuals) {
    if (!row || !text(row.fiscalYear) || !text(row.periodEndDate) || !isDate(row.periodEndDate) || row.periodEndDate <= lastEnd ||
        row.periodEndDate > close.date || !available(row.filedAt, close) || row.filedAt!.slice(0, 10) < row.periodEndDate ||
        ![row.revenue, row.operatingCashFlow, row.capex, row.sbc, row.buybacks, row.dilutedShares].every(finite) ||
        row.revenue < 0 || row.dilutedShares <= 0 ||
        optionalAnnualAmounts.some((field) => row[field] != null && !finite(row[field]))) {
      throw new Error(`Invalid or unavailable filed annuals: ${raw.securityId} on ${close.date}.`);
    }
    lastEnd = row.periodEndDate;
  }
  const lastFiling = source.lastFiling;
  if (!lastFiling?.periodEnd || !isDate(lastFiling.periodEnd) || lastFiling.periodEnd < lastEnd ||
      !available(lastFiling.date, close) || lastFiling.date!.slice(0, 10) < lastFiling.periodEnd) {
    throw new Error(`Invalid current filing clock: ${raw.securityId} on ${close.date}.`);
  }
  const supplemental = source.filedFundamentals;
  if (supplemental && (!available(supplemental.filedAt, close) || !text(supplemental.source) ||
      !text(supplemental.reportedAt) || !isDate(supplemental.reportedAt) || supplemental.reportedAt > close.date ||
      supplemental.reportedAt > supplemental.filedAt!.slice(0, 10) ||
      Object.entries(supplemental).some(([key, value]) =>
        !["filedAt", "reportedAt", "source", "sic"].includes(key) && value !== undefined && !finite(value)) ||
      supplemental.sic !== undefined && Number(supplemental.sic) !== source.sic)) {
    throw new Error(`Invalid supplemental filing clock: ${raw.securityId} on ${close.date}.`);
  }
  if (source.businessFacts?.sic !== undefined && source.businessFacts.sic !== source.sic) {
    throw new Error(`Conflicting historical SIC: ${raw.securityId} on ${close.date}.`);
  }
  for (const fact of [source.businessFacts?.reitTaxStatus, source.businessFacts?.rateRegulation, source.businessFacts?.financingExposure]) {
    if (fact && (!text(fact.periodEnd) || !isDate(fact.periodEnd) || !available(fact.filedAt, close) ||
        fact.periodEnd > fact.filedAt.slice(0, 10) || !text(fact.accession) ||
        !Array.isArray(fact.tags) || !fact.tags.length || !fact.tags.every(text))) {
      throw new Error(`Unavailable dated business evidence: ${raw.securityId} on ${close.date}.`);
    }
  }
  const financeShare = source.businessFacts?.financingExposure?.assetShare;
  if (source.businessFacts?.financingExposure && (!finite(financeShare) || financeShare < 0 || financeShare > 1)) {
    throw new Error(`Invalid filed financing exposure: ${raw.securityId} on ${close.date}.`);
  }
  const valuationInputs = source.valuationInputs;
  if (valuationInputs && ([valuationInputs.valuationShares, valuationInputs.earningsShares].some((item) =>
    item !== undefined && (!finite(item) || item <= 0)) || valuationInputs.reportedFfo)) {
    throw new Error(`Unverified share or FFO input: ${raw.securityId} on ${close.date}.`);
  }
  return { ...source, ...identity };
}

export function readResearchPanel(raw: unknown) {
  const input = raw as VersionedPanel;
  if (!input || input.schemaVersion !== 2 || !sourceIsPinned(input.calendar?.source) ||
      !Array.isArray(input.calendar.sessions) || !input.sources ||
      ![input.sources.financials, input.sources.closingQuotes, input.sources.corporateActions,
        input.sources.benchmarks, input.sources.holdings].every(sourceIsPinned) ||
      !Array.isArray(input.formations) || !input.formations.length || !Array.isArray(input.panel) || !input.panel.length) {
    throw new Error("A version 2 panel requires a pinned calendar, source inventory, formations and roster.");
  }
  const calendar = new ResearchCalendar(input.calendar.sessions, input.calendar.from, input.calendar.through);
  const closes = new Map(input.formations.map((formation) => {
    if (!formation || !text(formation.date) || !isDate(formation.date)) throw new Error("Invalid formation date.");
    const close = dateInQuarter(calendar, formation.date);
    if (formation.date !== close.date) throw new Error(`Formation must use the quarter's final scheduled close: ${formation.date}.`);
    const entry = calendar.nextSession(close.date);
    const holdings = formation.holdings;
    const publication = publishedDate(holdings?.publishedAt);
    if (!holdings || !text(holdings.fund) || !text(holdings.accession) || !text(holdings.date) || !isDate(holdings.date) ||
        !Number.isSafeInteger(holdings.rosterSize) || holdings.rosterSize < 1 ||
        !publication || !(holdings.rule === "archival-quarter-close-basket"
          ? holdings.date === close.date && publication >= close.date
          : holdings.rule === "prior-public-holdings" && holdings.date <= publication &&
            available(holdings.publishedAt, close))) {
      throw new Error(`Invalid holdings availability: ${close.date}.`);
    }
    return [close.date, { close, entry, holdings, remaining: holdings.rosterSize }];
  }));
  if (closes.size !== input.formations.length) throw new Error("Duplicate panel formation.");
  const seen = new Set<string>();
  const roster = input.panel.map((row): Observation => {
    const timing = closes.get(row?.decisionDate);
    if (!timing || !text(row.securityId) || !text(row.ticker) ||
        (row.issuerId !== null && !/^\d{10}$/.test(row.issuerId)) ||
        (row.sizeBucket !== null && !text(row.sizeBucket)) ||
        !(row.decisionPrice === null || finite(row.decisionPrice) && row.decisionPrice > 0) ||
        row.entryDate !== timing.entry.date ||
        !(row.entryStatus === "filled" ? finite(row.entryPrice) && row.entryPrice > 0 :
          (row.entryStatus === "verified-unfilled" || row.entryStatus === "unresolved") && row.entryPrice === null) ||
        !(row.withholding === null || text(row.withholding)) ||
        (!row.issuerId || !row.decisionPrice || !row.snapshot) && !row.withholding) {
      throw new Error(`Invalid dated security, quote, or execution row: ${row?.securityId ?? "unknown"}.`);
    }
    const key = JSON.stringify([row.securityId, row.decisionDate]);
    if (seen.has(key)) throw new Error(`Duplicate security and formation: ${row.securityId} on ${row.decisionDate}.`);
    seen.add(key);
    timing.remaining--;
    const snapshot = readResearchSnapshot(row, timing.close);
    const classification = classifyDatedValuationBusiness(snapshot);
    const results: Observation["results"] = {};
    const execution: ResearchObservation["execution"] = {};
    if (!row.results || typeof row.results !== "object" || Array.isArray(row.results) ||
        Object.keys(row.results).some((horizon) => !horizons.some((known) => String(known) === horizon))) {
      throw new Error(`Invalid realized horizons for ${row.securityId}.`);
    }
    for (const horizon of horizons) {
      const outcome = row.results[horizon];
      if (!outcome) continue;
      const expectedForecast = calendar.anniversaryClose(timing.close.date, horizon);
      const expectedExecution = calendar.anniversaryClose(timing.entry.date, horizon);
      const trade = outcome.execution;
      const actual = outcome.fundamentals;
      if (outcome.forecast?.date !== expectedForecast.date || !growth(outcome.forecast.growth) ||
          (row.decisionPrice === null && outcome.forecast.growth !== null) ||
          trade?.date !== expectedExecution.date ||
          ![trade.growth, trade.grossGrowth, trade.benchmarkGrowth, trade.sizeGrowth].every(growth) ||
          (row.entryStatus === "unresolved" && (trade.growth !== null || trade.grossGrowth !== null)) ||
          (row.entryStatus === "verified-unfilled" && (trade.growth !== 1 || trade.grossGrowth !== 1)) ||
          (trade.growth === null) !== (trade.grossGrowth === null) ||
          trade.growth !== null && trade.grossGrowth !== null && trade.growth > trade.grossGrowth ||
          (trade.bounds && (!finite(trade.bounds.lower) || !finite(trade.bounds.upper) ||
            trade.bounds.lower < 0 || trade.bounds.upper < trade.bounds.lower || !text(trade.bounds.source)))) {
        throw new Error(`Invalid outcome or mismatched valuation and execution windows: ${row.securityId}, year ${horizon}.`);
      }
      const reported = publishedDate(actual?.filedAt);
      const anchor = snapshot.annuals.at(-1);
      const anniversary = new Date(anchor?.periodEndDate ?? "");
      anniversary.setUTCFullYear(anniversary.getUTCFullYear() + horizon);
      if (actual && (!snapshot.annuals.length || !text(actual.periodEnd) || !isDate(actual.periodEnd) ||
          !reported || reported < actual.periodEnd || reported < timing.close.date || available(actual.filedAt, timing.close) ||
          Math.abs(Date.parse(actual.periodEnd) - anniversary.getTime()) > 21 * 86_400_000 ||
          !text(actual.accession) || actual.sharesBasis !== "decision-units" ||
          ![actual.growth, actual.revenue, actual.fcfMargin, actual.shares].every(finite) ||
          actual.revenue < 0 || actual.shares <= 0 ||
          [actual.netIncome, actual.netMargin, actual.fundsFromOperations, actual.tangibleCommonEquity].some((v) => v != null && !finite(v)))) {
        throw new Error(`Invalid first-reported fundamentals: ${row.securityId}, year ${horizon}.`);
      }
      results[horizon] = {
        date: outcome.forecast.date, totalGrowth: outcome.forecast.growth,
        benchmarkTotalGrowth: null, fundamentals: outcome.fundamentals, fundamentalsAvailableOn: reported ?? undefined,
      };
      execution[horizon] = trade;
    }
    return { formation: row.decisionDate, snapshot, results, research: {
      securityId: row.securityId, issuerId: row.issuerId, decisionAt: timing.close.closeAt, decisionDate: row.decisionDate,
      decisionPrice: row.decisionPrice, entryDate: row.entryDate, entryPrice: row.entryPrice, entryStatus: row.entryStatus,
      route: classification.route, datedSic: classification.sic ?? null,
      formationEvidence: { holdings: timing.holdings, calendar: input.calendar.source, financials: input.sources.financials,
        quote: input.sources.closingQuotes, roster: input.sources.holdings },
      withholding: row.withholding ?? (classification.route === null ? classification.kind : null), sizeBucket: row.sizeBucket, execution,
    } };
  });
  if ([...closes.values()].some(({ remaining }) => remaining !== 0)) throw new Error("The panel does not retain the complete registered roster.");
  const calendarSha256 = createHash("sha256").update(JSON.stringify([
    calendar.from, calendar.through,
    input.calendar.sessions.map(({ date, closeAt }) => [date, new Date(closeAt).toISOString()]),
  ])).digest("hex");
  return { calendar, calendarSha256, observations: roster };
}

export function readResearchObservations(raw: unknown): Observation[] {
  return readResearchPanel(raw).observations;
}
