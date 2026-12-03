import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildScenarioBasis, computeScenarioProjection, type AnnualFinancials, type ScenarioAssumptions } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { firstReportedTarget, readActualFacts, readOriginalFilings, type FiledShareObservation, type FiledShareScale, type FiscalPeriod, type Horizon } from "./valuation-research-actuals.ts";
import { isDate } from "./valuation-research-time.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { isSplitBasisSignal, readDoltSplitCsv, type ArchiveSplit } from "./valuation-research-split-csv.ts";

export { isSplitBasisSignal, readDoltSplitCsv };

type DecisionRow = {
  securityId: string; issuerId: string | null; ticker: string | null; decisionPrice: number | null; datedSic: number | null;
  route: string | null; lens: string | null; reason: string | null; earningsFallback?: boolean;
  issue?: string;
  normalizedCashYield: { normalizedCashPerShare: number } | null;
  assumptions?: ScenarioAssumptions;
  forecast: { year5Revenue: number | null; year5OperatingCashFlowPerShare: number | null } | null;
};
type Evidence = {
  securityId: string;
  latest: { periodEnd: string; fiscalPeriod: FiscalPeriod; filed: string; accession: string };
  annuals: (AnnualFinancials & { periodEndDate: string })[];
  businessFacts: ValuationBusinessFacts;
};
type ForecastAtHorizon = {
  horizon: Horizon;
  forecastRevenue: number | null;
  forecastCash: number | null;
  persistenceRevenue: number | null;
  persistenceCash: number | null;
  normalizedRevenue: number | null;
  normalizedCash: number | null;
};
type ForecastRow = {
  securityId: string; issuerId: string | null; ticker: string | null; route: string | null; lens: string | null;
  reason: string | null; earningsFallback: boolean; stage: "positive-cash-flow" | "nonpositive-cash-flow" | null;
  anchor: { periodEnd: string; fiscalPeriod: FiscalPeriod; revenue: number; revenuePerShare: number | null; shares: number | null } | null;
  paths: ForecastAtHorizon[];
};
type ForecastFreeze = {
  schemaVersion: 2;
  decisionLedgerSha256: string;
  policySha256: string;
  decisionDate: string;
  rows: ForecastRow[];
};
type SplitExclusion = { ticker: string; date: string; factor: number; source: string; reason: string };
type VerifiedSplit = { ticker: string; issuerId: string; date: string; factor: number; source: string };
type ReportedSplitBasis = { issuerId: string; accession: string; date: string; source: string };
type ShareScopeChange = { issuerId: string; date: string; source: string; reason: string };
type Reconciliations = {
  schemaVersion: 1; splitArchiveThrough?: string; excludeSplitRows: SplitExclusion[]; filedShareScales: FiledShareScale[];
  outcomeAvailabilityThrough?: string;
  shareCoverage?: "unreconciled";
  splitArchiveRevision?: string;
  splitArchiveCsv?: { sha256: string; eligibleTickers: string[] };
  verifiedSplits?: VerifiedSplit[];
  reportedSplitBases?: ReportedSplitBasis[];
  filedShareObservations?: FiledShareObservation[];
  shareScopeChanges?: ShareScopeChange[];
};

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const parseJson = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const readJson = <T>(path: string): T => parseJson(readFileSync(path));
const readRows = <T>(bytes: Buffer): T[] => bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);
const days = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86_400_000;

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== digest) throw new Error(`Frozen artifact hash mismatch: ${path}`);
  return bytes;
}

function normalizeRevenue(fiscal: Evidence["annuals"]) {
  const recent = fiscal.filter((annual) => annual.fiscalYear !== "TTM").slice(-3);
  if (recent.length !== 3 || recent.some((annual) => annual.revenue <= 0) || recent.slice(1).some((annual, index) => {
    const distance = days(recent[index].periodEndDate, annual.periodEndDate);
    return distance < 330 || distance > 400;
  })) return null;
  return median(recent.slice(1).map((annual, index) => annual.revenue / recent[index].revenue - 1));
}

type ProjectionStep = NonNullable<NonNullable<ReturnType<typeof computeScenarioProjection>>["annualForecasts"]>[number];

export function deriveFundamentalForecasts(decisionDirectory: string, evidencePath: string, policyPath: string,
  recordProjection?: (securityId: string, horizon: Horizon, step: ProjectionStep) => void) {
  const manifestBytes = readFileSync(join(decisionDirectory, "manifest.json"));
  const manifest = parseJson<{ schemaVersion: number; decisionAt: string; artifacts: Record<string, string>; evidenceSha256: string }>(manifestBytes);
  const policyBytes = readFileSync(policyPath);
  const policy = parseJson<{ schemaVersion: number; formationLedgerSha256: string; horizonsYears: Horizon[] }>(policyBytes);
  const ledger = readRows<DecisionRow>(checked(join(decisionDirectory, "decisions.jsonl"), policy.formationLedgerSha256));
  if (manifest.schemaVersion !== 2 || policy.schemaVersion !== 2 ||
      manifest.artifacts["decisions.jsonl"] !== policy.formationLedgerSha256 ||
      policy.horizonsYears.join(",") !== "1,3,5") throw new Error("The policy does not match a supported frozen ledger.");
  const evidence = new Map(readRows<Evidence>(checked(evidencePath, manifest.evidenceSha256)).map((row) => [row.securityId, row]));
  const rows: ForecastRow[] = ledger.map((row) => {
    const source = evidence.get(row.securityId);
    const latest = source?.annuals.at(-1);
    const reason = row.reason ?? null;
    const descriptor = {
      securityId: row.securityId, issuerId: row.issuerId, ticker: row.ticker, route: row.route, lens: row.lens,
      reason, earningsFallback: row.earningsFallback ?? false,
    };
    if (row.route !== "operating" || !source || !latest || !row.ticker || !row.decisionPrice ||
        (row.forecast === null && row.normalizedCashYield === null)) {
      return { ...descriptor, anchor: null, stage: null, paths: [] };
    }
    if (!(latest.revenue > 0) || !(latest.dilutedShares > 0) ||
        latest.fiscalYear === "TTM" && source.latest.periodEnd !== latest.periodEndDate) {
      throw new Error(`The frozen forecast lacks a reconciled formation scale: ${row.securityId}`);
    }
    const formationCash = (latest.operatingCashFlow - latest.capex - latest.sbc) / latest.dilutedShares;
    const stage = formationCash > 0 ? "positive-cash-flow" as const : "nonpositive-cash-flow" as const;
    const sharesReconciled = row.issue !== "The valuation share count does not reconcile to the listed security.";
    const anchor = {
      periodEnd: latest.periodEndDate, fiscalPeriod: latest.fiscalYear === "TTM" ? source.latest.fiscalPeriod : "FY" as const,
      revenue: latest.revenue, revenuePerShare: sharesReconciled ? latest.revenue / latest.dilutedShares : null,
      shares: sharesReconciled ? latest.dilutedShares : null,
    };
    const assumptions = row.assumptions;
    const isOperatingModel = row.forecast !== null && assumptions && (assumptions.lens === "fcf" || assumptions.lens === "ebit");
    const projection = isOperatingModel ? computeScenarioProjection(buildScenarioBasis({
      ticker: row.ticker, cik: row.issuerId ?? undefined, sector: "", sic: row.datedSic ?? undefined,
      businessFacts: source.businessFacts, price: row.decisionPrice, priceAsOf: manifest.decisionAt.slice(0, 10),
      cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: source.annuals,
      lastFiling: { date: source.latest.filed, periodEnd: source.latest.periodEnd },
    }, Date.parse(manifest.decisionAt), { business: "operating", cyclical: row.datedSic === 3674 }), assumptions) : null;
    if (isOperatingModel) {
      const year5 = projection?.annualForecasts?.find(({ year }) => year === 5);
      if (!year5 || year5.afterTaxInterest === null ||
          Math.abs(year5.revenueBase - row.forecast!.year5Revenue!) > 1e-8 ||
          Math.abs((year5.recurringCashFlow - year5.afterTaxInterest) / year5.dilutedShares -
            row.forecast!.year5OperatingCashFlowPerShare!) > 1e-10) {
        throw new Error(`The model path changed a frozen year-five forecast: ${row.securityId}`);
      }
    }
    const normalizedGrowth = normalizeRevenue(source.annuals);
    const paths = policy.horizonsYears.map((horizon) => {
      const year = projection?.annualForecasts?.find((step) => step.year === horizon);
      if (year && anchor.shares !== null) recordProjection?.(row.securityId, horizon, year);
      return {
        horizon,
        forecastRevenue: year?.revenueBase ?? null,
        forecastCash: sharesReconciled && year && year.afterTaxInterest !== null ?
          (year.recurringCashFlow - year.afterTaxInterest) / year.dilutedShares : null,
        persistenceRevenue: anchor.revenue, persistenceCash: sharesReconciled ? formationCash : null,
        normalizedRevenue: normalizedGrowth === null ? null : anchor.revenue * (1 + normalizedGrowth) ** horizon,
        normalizedCash: sharesReconciled && row.normalizedCashYield ? row.normalizedCashYield.normalizedCashPerShare * 1.03 ** horizon : null,
      };
    });
    return { ...descriptor, anchor, stage, paths };
  });
  return {
    schemaVersion: 2, createdAt: new Date().toISOString(), decisionManifestSha256: sha256(manifestBytes),
    decisionLedgerSha256: policy.formationLedgerSha256, formationEvidenceSha256: manifest.evidenceSha256,
    policySha256: sha256(policyBytes), decisionDate: manifest.decisionAt.slice(0, 10), runtime: process.version,
    sourceSha256: Object.fromEntries(["src/lib/finance.ts", "src/lib/market-price.ts", "src/lib/valuation-business.ts",
      "scripts/valuation-research-fundamentals.ts"].map((name) => [name, sha256(readFileSync(name))])),
    rows,
  };
}

function summarize(errors: number[]) {
  if (!errors.length) return null;
  const absolute = errors.map(Math.abs).sort((a, b) => a - b);
  return {
    observations: errors.length,
    maePctOfFormationScale: 100 * absolute.reduce((sum, value) => sum + value, 0) / errors.length,
    medianSignedErrorPctOfFormationScale: 100 * median(errors),
    meanSignedErrorPctOfFormationScale: 100 * errors.reduce((sum, value) => sum + value, 0) / errors.length,
    p90AbsoluteErrorPctOfFormationScale: 100 * absolute[Math.ceil(0.9 * absolute.length) - 1],
  };
}

function loadSplitArchive(directory: string, revision: string, freeze: ForecastFreeze, through: string, reconciliations: Reconciliations) {
  const formation = freeze.decisionDate;
  if (reconciliations.splitArchiveCsv) {
    const { sha256: digest, eligibleTickers } = reconciliations.splitArchiveCsv;
    const file = "split-vintage.csv";
    const rows = readDoltSplitCsv(checked(join(directory, file), digest));
    const queried = new Set(eligibleTickers);
    const studied = new Set(freeze.rows.flatMap(({ ticker, anchor }) => ticker && anchor ? [ticker] : []));
    const newest = rows.reduce((date, row) => row.ex_date > date ? row.ex_date : date, "");
    if (!queried.size || queried.size !== eligibleTickers.length || eligibleTickers.some((ticker) => !studied.has(ticker)) ||
        newest < through || reconciliations.verifiedSplits || reconciliations.excludeSplitRows.length ||
        rows.some((row) => queried.has(row.act_symbol) && row.ex_date > formation &&
          row.ex_date <= through && isSplitBasisSignal(row))) throw new Error("Invalid split CSV coverage for the frozen cohort.");
    return { archiveSha256: { [file]: digest }, queried, splits: new Map<string, ArchiveSplit[]>() };
  }
  const rowKey = (ticker: string, date: string) => `${ticker}/${date}`;
  const exclusions = new Map(reconciliations.excludeSplitRows.map((row) => [rowKey(row.ticker, row.date), row]));
  if (exclusions.size !== reconciliations.excludeSplitRows.length) throw new Error("Duplicate split reconciliation.");
  const archiveSha256: Record<string, string> = {};
  const queried = new Set<string>();
  const observed = new Set<string>();
  const splits = new Map<string, ArchiveSplit[]>();
  for (const file of readdirSync(directory).filter((file) => /^filing-splits-\d{2}\.json$/.test(file)).sort()) {
    const bytes = readFileSync(join(directory, file));
    archiveSha256[file] = sha256(bytes);
    const parsed = parseJson<{ query_execution_status: string; sql_query: string; rows: ArchiveSplit[] }>(bytes);
    const symbolList = parsed.sql_query.match(/act_symbol IN \(("[A-Z0-9.-]+"(?:,"[A-Z0-9.-]+")*)\)/)?.[1];
    const symbols = new Set(symbolList ? JSON.parse(`[${symbolList}]`) as string[] : []);
    const expected = `SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '${revision}' WHERE act_symbol IN (${symbolList}) AND ex_date>'${formation}' AND ex_date<='${through}' ORDER BY act_symbol,ex_date LIMIT 500`;
    if (parsed.query_execution_status !== "Success" || parsed.sql_query.trim() !== expected || !symbols.size ||
        [...symbols].some((symbol) => queried.has(symbol)) || !Array.isArray(parsed.rows) || parsed.rows.length >= 500) {
      throw new Error(`Invalid split coverage ${file}`);
    }
    for (const symbol of symbols) queried.add(symbol);
    for (const row of parsed.rows) {
      const key = rowKey(row.act_symbol, row.ex_date);
      const factor = Number(row.to_factor) / Number(row.for_factor);
      if (!symbols.has(row.act_symbol) || observed.has(key) || !isDate(row.ex_date) || row.ex_date <= formation ||
          row.ex_date > through || !Number.isFinite(factor) || !(Number(row.to_factor) > 0) || !(Number(row.for_factor) > 0)) {
        throw new Error(`Invalid split archive row: ${key}`);
      }
      observed.add(key);
      const exclusion = exclusions.get(key);
      if (exclusion) {
        if (exclusion.factor !== factor || !exclusion.source || !exclusion.reason) throw new Error(`Invalid split exclusion: ${key}`);
        exclusions.delete(key);
        continue;
      }
      const entries = splits.get(row.act_symbol) ?? [];
      entries.push(row);
      splits.set(row.act_symbol, entries);
    }
  }
  if (exclusions.size || !queried.size) throw new Error("Split archive is missing or reconciliations no longer match it.");
  if (reconciliations.verifiedSplits) {
    const studied = new Map(freeze.rows.flatMap((row) => row.anchor && row.ticker && row.issuerId ? [[row.ticker, row.issuerId]] : []));
    const verified = new Map(reconciliations.verifiedSplits.map((row) => [rowKey(row.ticker, row.date), row]));
    if (verified.size !== reconciliations.verifiedSplits.length ||
        [...studied.keys()].some((symbol) => !queried.has(symbol)) ||
        [...queried].some((symbol) => !studied.has(symbol))) {
      throw new Error("Verified split coverage does not match the frozen operating cohort.");
    }
    for (const [symbol, rows] of splits) {
      for (const row of rows) {
        const key = rowKey(symbol, row.ex_date);
        if (verified.get(key)?.factor !== Number(row.to_factor) / Number(row.for_factor)) {
          throw new Error(`Split archive row lacks matching independent evidence: ${key}`);
        }
      }
    }
    splits.clear();
    for (const row of verified.values()) {
      if (studied.get(row.ticker) !== row.issuerId || !isDate(row.date) || row.date <= formation || row.date > through ||
          !Number.isFinite(row.factor) || row.factor <= 0 || row.factor === 1 || !row.source) {
        throw new Error(`Invalid independently verified split: ${rowKey(row.ticker, row.date)}`);
      }
      const entries = splits.get(row.ticker) ?? [];
      entries.push({ act_symbol: row.ticker, ex_date: row.date, to_factor: String(row.factor), for_factor: "1" });
      splits.set(row.ticker, entries);
    }
    return { archiveSha256, queried, splits };
  }
  for (const [symbol, rows] of splits) {
    const sorted = rows.map(({ ex_date }) => ex_date).sort();
    if (sorted.slice(1).some((date, index) => days(sorted[index], date) <= 45)) {
      throw new Error(`Closely spaced corporate actions require independent split evidence: ${symbol}`);
    }
  }
  return { archiveSha256, queried, splits };
}

export function scoreFundamentalForecasts(forecastPath: string, catalogs: string, companyFacts: string, realizedInputs: string, reconciliationPath: string) {
  const frozen = readFileSync(forecastPath);
  const freeze = parseJson<ForecastFreeze>(frozen);
  if (freeze.schemaVersion !== 2 || !freeze.rows.length ||
      new Set(freeze.rows.map(({ securityId }) => securityId)).size !== freeze.rows.length) throw new Error("Invalid fundamental freeze.");
  const receiptBytes = readFileSync(join(catalogs, "receipts.json"));
  const receipt = parseJson<{ decisionLedgerSha256: string; results: Record<string, { status: string; sources: string[] }> }>(receiptBytes);
  if (receipt.decisionLedgerSha256 !== freeze.decisionLedgerSha256) throw new Error("Filing catalogs use a different decision cohort.");
  const reconciliationBytes = readFileSync(reconciliationPath);
  const reconciliations = parseJson<Reconciliations>(reconciliationBytes);
  const through = reconciliations.outcomeAvailabilityThrough;
  const splitThrough = reconciliations.splitArchiveThrough;
  if (reconciliations.schemaVersion !== 1 ||
    reconciliations.shareCoverage !== "unreconciled" && (splitThrough === undefined || !isDate(splitThrough) || splitThrough <= freeze.decisionDate) ||
    through !== undefined && (!isDate(through) || through <= freeze.decisionDate) ||
    reconciliations.shareCoverage !== undefined && reconciliations.shareCoverage !== "unreconciled" ||
    reconciliations.splitArchiveRevision !== undefined && !/^[0-9a-v]{32}$/.test(reconciliations.splitArchiveRevision)) {
    throw new Error("Invalid reconciliation schema.");
  }
  const { archiveSha256, queried, splits } = reconciliations.shareCoverage === "unreconciled"
    ? { archiveSha256: {}, queried: new Set<string>(), splits: new Map<string, ArchiveSplit[]>() }
    : loadSplitArchive(realizedInputs, reconciliations.splitArchiveRevision ?? readJson<{ decisionQuote: { revision: string } }>(
      "research/valuation/pilots/spy-2020q2/policy.json").decisionQuote.revision, freeze, splitThrough!, reconciliations);
  const splitBasisKey = (issuerId: string, accession: string, date: string) => `${issuerId}/${accession}/${date}`;
  const reportedSplitBases = new Map<string, ReportedSplitBasis>();
  for (const basis of reconciliations.reportedSplitBases ?? []) {
    const key = splitBasisKey(basis.issuerId, basis.accession, basis.date);
    if (!reconciliations.verifiedSplits?.some((event) => event.issuerId === basis.issuerId && event.date === basis.date) ||
        !/^\d{10}-\d{2}-\d{6}$/.test(basis.accession) || !basis.source || reportedSplitBases.has(key)) {
      throw new Error(`Invalid original filing share basis: ${key}`);
    }
    reportedSplitBases.set(key, basis);
  }
  const scopeChanges = new Map<string, ShareScopeChange>();
  for (const change of reconciliations.shareScopeChanges ?? []) {
    if (!freeze.rows.some((row) => row.issuerId === change.issuerId && row.anchor) || !isDate(change.date) ||
        change.date <= freeze.decisionDate || !change.source || !change.reason || scopeChanges.has(change.issuerId)) {
      throw new Error(`Invalid per-share scope change: ${change.issuerId}`);
    }
    scopeChanges.set(change.issuerId, change);
  }
  const filingSha256: Record<string, string> = {};
  const factSha256: Record<string, string> = {};
  const rows = freeze.rows.map((row) => {
    const empty = { ...row, actuals: [], separateWithholding: null };
    if (!row.anchor || !row.issuerId || !row.ticker || !row.paths.length) return empty;
    const source = receipt.results[row.issuerId];
    if (source?.status !== "available") return { ...empty, separateWithholding: "missing-sec-catalog" };
    const factPath = join(companyFacts, `CIK${row.issuerId}.json.gz`);
    if (!existsSync(factPath)) return { ...empty, separateWithholding: "missing-company-facts" };
    const filings = readOriginalFilings(catalogs, row.issuerId, source.sources)
      .filter((filing) => through === undefined || exchangeDate(Date.parse(filing.acceptedAt)) <= through);
    for (const file of source.sources) filingSha256[file] = sha256(readFileSync(join(catalogs, file)));
    factSha256[row.issuerId] = sha256(readFileSync(factPath));
    const facts = readActualFacts(factPath, row.issuerId, filings, reconciliations.filedShareScales, reconciliations.filedShareObservations);
    const anchor = row.anchor;
    const issuerId = row.issuerId;
    const symbolSplits = splits.get(row.ticker) ?? [];
    const scopeChange = scopeChanges.get(issuerId);
    const actuals = row.paths.map(({ horizon }) => {
      const actual = firstReportedTarget({
        filings, facts, formationPeriod: anchor.periodEnd, fiscalPeriod: anchor.fiscalPeriod, horizon,
        formationDate: freeze.decisionDate, formationShares: anchor.shares,
        splitFactor: (filing) => {
          const session = exchangeDate(Date.parse(filing.acceptedAt));
          if (!queried.has(row.ticker!) || splitThrough === undefined || session > splitThrough) return null;
          const changes = symbolSplits.filter(({ ex_date }) => ex_date > freeze.decisionDate && ex_date <= session);
          // Filings usually restate diluted weighted-average shares after an
          // effective split. A split between report end and acceptance needs
          // its original filing's share convention before using that report.
          if (changes.some(({ ex_date }) => ex_date > filing.periodEnd &&
              reportedSplitBases.get(splitBasisKey(issuerId, filing.accession, ex_date))?.source !== filing.source)) return null;
          const ratio = changes.reduce((factor, item) => factor * Number(item.to_factor) / Number(item.for_factor), 1);
          return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
        },
      });
      if (scopeChange && actual.target && actual.target.periodEnd >= scopeChange.date) {
        return { horizon, ...actual, shareWithholding: "documented-per-share-scope-change", cashFlowPerFormationShare: null };
      }
      return { horizon, ...actual };
    });
    return { ...row, actuals, separateWithholding: null };
  });
  function summarizeHorizon(horizon: Horizon, cohort: typeof rows) {
    const selectors = [
      { name: "revenue", forecast: "forecastRevenue", persistence: "persistenceRevenue", normalized: "normalizedRevenue", actual: "revenue", scale: "revenue" },
      { name: "cash-flow-per-share", forecast: "forecastCash", persistence: "persistenceCash", normalized: "normalizedCash", actual: "cashFlowPerFormationShare", scale: "revenuePerShare" },
    ] as const;
    return { horizon, metrics: Object.fromEntries(selectors.map((metric) => {
      const sample = cohort.flatMap((row) => {
        const path = row.paths.find((step) => step.horizon === horizon);
        if (!row.anchor || !path) return [];
        const actual = row.actuals.find((step) => step.horizon === horizon);
        return [{
          withholding: row.separateWithholding ?? actual?.reason ?? (actual && "scopeChanged" in actual && actual.scopeChanged ?
            "material-discontinued-operations" : metric.name === "cash-flow-per-share" && actual && "shareWithholding" in actual ?
              actual.shareWithholding : null),
          actual: actual && metric.actual in actual ? actual[metric.actual] ?? null : null,
          forecast: path[metric.forecast], persistence: path[metric.persistence], normalized: path[metric.normalized],
          scale: row.anchor[metric.scale],
        }];
      });
      const matched = sample.filter((item) => item.actual !== null && item.forecast !== null &&
        item.persistence !== null && item.normalized !== null && item.scale !== null && item.scale > 0);
      const controlOnly = sample.filter((item) => item.actual !== null && item.forecast === null &&
        item.persistence !== null && item.normalized !== null && item.scale !== null && item.scale > 0);
      const errors = (items: typeof sample, field: "forecast" | "persistence" | "normalized") =>
        summarize(items.map((item) => (item[field]! - item.actual!) / item.scale!));
      const absent = Map.groupBy(sample.filter(({ actual }) => actual === null),
        ({ withholding }) => withholding ?? "missing-required-as-filed-fact");
      return [metric.name, {
        operatingWithFormationInputs: sample.length,
        forecasts: sample.filter((item) => item.forecast !== null).length,
        firstReportActuals: sample.filter((item) => item.actual !== null).length,
        withheldActuals: Object.fromEntries([...absent].map(([reason, items]) => [reason, items.length])),
        pairedRows: matched.length,
        incumbent: errors(matched, "forecast"), persistence: errors(matched, "persistence"), normalized: errors(matched, "normalized"),
        controlsOnWithheld: { rows: controlOnly.length, persistence: errors(controlOnly, "persistence"), normalized: errors(controlOnly, "normalized") },
      }];
    })) };
  }
  const horizons = [1, 3, 5] as const;
  const aggregate = horizons.map((horizon) => summarizeHorizon(horizon, rows));
  const byStage = Object.fromEntries([...Map.groupBy(rows.filter(({ stage }) => stage !== null), ({ stage }) => stage)]
    .map(([stage, cohort]) => [stage, horizons.map((horizon) => summarizeHorizon(horizon, cohort))]));
  return {
    schemaVersion: 2, createdAt: new Date().toISOString(), forecastSha256: sha256(frozen), decisionDate: freeze.decisionDate,
    ...(through === undefined ? {} : { outcomeAvailabilityThrough: through }),
    ...(reconciliations.shareCoverage === undefined ? {} : { shareCoverage: reconciliations.shareCoverage }),
    catalogReceiptSha256: sha256(receiptBytes), reconciliationSha256: sha256(reconciliationBytes),
    marketSha256: archiveSha256, filingSha256, factSha256,
    coverage: { roster: rows.length, studied: rows.filter(({ anchor }) => anchor !== null).length },
    aggregate, byStage, rows,
  };
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "freeze" && args.length === 4) {
    const [decision, evidence, policy, output] = args;
    writeFileSync(output, JSON.stringify(deriveFundamentalForecasts(decision, evidence, policy), null, 2) + "\n", { flag: "wx" });
  } else if (command === "score" && args.length === 6) {
    const [freeze, catalogs, facts, realized, reconciliations, output] = args;
    writeFileSync(output, JSON.stringify(scoreFundamentalForecasts(freeze, catalogs, facts, realized, reconciliations), null, 2) + "\n", { flag: "wx" });
  } else {
    throw new Error("Use freeze <decision-directory> <formation-evidence> <fundamental-policy> <output> or score <forecast-file> <filing-catalogs> <company-facts> <realized-market-inputs> <reconciliations> <output>.");
  }
}
