import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { isDate } from "./valuation-research-time.ts";

export type Horizon = 1 | 3 | 5;
export type FiscalPeriod = "FY" | "Q1" | "Q2" | "Q3";

export interface OriginalFiling {
  accession: string;
  form: "10-K" | "10-Q";
  periodEnd: string;
  filed: string;
  acceptedAt: string;
  source: string;
}

export type ReviewedSplitCoverage = { through: string; source: string; changes: { date: string; newPerOld: number; source: string }[] };

export function reviewedSplitFactor(filing: OriginalFiling, coverage: ReviewedSplitCoverage | undefined) {
  const accepted = exchangeDate(Date.parse(filing.acceptedAt));
  if (!coverage || accepted > coverage.through) return null;
  const changes = coverage.changes.filter(({ date }) => date <= accepted);
  if (changes.some(({ date }) => date > filing.periodEnd)) return null;
  const factor = changes.reduce((product, { newPerOld }) => product * newPerOld, 1);
  return Number.isFinite(factor) && factor > 0 ? factor : null;
}

type Fact = { accn: string; start?: string; end: string; val: number };
type Units = Record<string, Fact[]>;
type CompanyFacts = { cik: number; facts: { "us-gaap"?: Record<string, { units: Units }> } };

const fields = {
  revenue: ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax", "OperatingRevenues"],
  operatingCashFlow: ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
  capex: ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireOtherPropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets", "PaymentsToAcquireOtherProductiveAssets", "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets", "PaymentsToAcquireOilAndGasPropertyAndEquipment", "PaymentsToAcquireOilAndGasProperties", "PaymentsToExploreAndDevelopOilAndGasProperties", "PaymentsToAcquireMachineryAndEquipment", "PaymentsForCapitalImprovements"],
  stockCompensation: ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
  dilutedShares: ["WeightedAverageNumberOfDilutedSharesOutstanding", "WeightedAverageNumberOfShareOutstandingBasicAndDiluted"],
  discontinuingIncome: ["IncomeLossFromDiscontinuedOperationsNetOfTax", "IncomeLossFromDiscontinuedOperationsNetOfTaxAttributableToReportingEntity"],
  netIncome: ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
};
type Field = keyof typeof fields;
type MetricFact = Fact & {
  field: Field; tag: string; unit: "shares" | "USD";
  shareScale?: { reported: number; multiplier: number; source: string };
  shareObservation?: { source: string; basis: FiledShareObservation["basis"] };
};
export type FiledShareScale = { issuerId: string; accession: string; values: number[]; multiplier: number; source: string };
export type FiledShareObservation = {
  issuerId: string; accession: string; start: string; end: string; shares: number; source: string;
  basis: "filed-diluted" | "basic-equals-diluted";
};
type Components = Partial<Record<Field, MetricFact>>;
type CatalogColumns = Record<"accessionNumber" | "form" | "reportDate" | "filingDate" | "acceptanceDateTime" | "primaryDocument", string[]>;

const dayMs = 86_400_000;
const millions = 1e6;
const age = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / dayMs;

export function readOriginalFilings(directory: string, cik: string, records: string[]) {
  return parseOriginalFilings(cik, records.map((name) => {
    checkCatalogName(cik, name);
    return { name, bytes: readFileSync(join(directory, name)) };
  }));
}

function checkCatalogName(cik: string, name: string) {
  if (!/^\d{10}$/.test(cik) || !new RegExp(`^CIK${cik}(?:-submissions-\\d+)?\\.json$`).test(name)) {
    throw new Error(`Unexpected SEC catalog name ${name}`);
  }
}

export function compactFilingCatalog(cik: string, filings: readonly OriginalFiling[]) {
  const recent: CatalogColumns = {
    accessionNumber: [], form: [], reportDate: [], filingDate: [], acceptanceDateTime: [], primaryDocument: [],
  };
  for (const filing of filings) {
    recent.accessionNumber.push(filing.accession);
    recent.form.push(filing.form);
    recent.reportDate.push(filing.periodEnd);
    recent.filingDate.push(filing.filed);
    recent.acceptanceDateTime.push(filing.acceptedAt);
    const document = filing.source.split("/").at(-1);
    recent.primaryDocument.push(document ? decodeURIComponent(document) : "");
  }
  return Buffer.from(JSON.stringify({ cik, filings: { recent } }) + "\n");
}

export function compactCompanyFacts(bytes: Buffer, issuer: string, filings: readonly OriginalFiling[]) {
  const input = JSON.parse(bytes.toString("utf8")) as CompanyFacts;
  if (String(input.cik).padStart(10, "0") !== issuer) throw new Error(`Company Facts issuer mismatch: ${issuer}`);
  const accessions = new Set(filings.map(({ accession }) => accession));
  const compact: NonNullable<CompanyFacts["facts"]["us-gaap"]> = {};
  for (const field of Object.keys(fields) as Field[]) {
    const unit = field === "dilutedShares" ? "shares" : "USD";
    for (const tag of fields[field]) {
      const kept = input.facts["us-gaap"]?.[tag]?.units[unit]?.filter(({ accn }) => accessions.has(accn));
      if (kept?.length) compact[tag] = { units: { [unit]: kept } };
    }
  }
  return gzipSync(JSON.stringify({ cik: input.cik, facts: { "us-gaap": compact } } satisfies CompanyFacts));
}

export function parseOriginalFilings(cik: string, records: readonly { name: string; bytes: Buffer }[]) {
  const byAccession = new Map<string, OriginalFiling>();
  for (const { name: filename, bytes } of records) {
    checkCatalogName(cik, filename);
    const parsed = JSON.parse(bytes.toString("utf8")) as CatalogColumns | {
      cik: string | number; filings: { recent: CatalogColumns };
    };
    if ("filings" in parsed && String(parsed.cik).padStart(10, "0") !== cik) throw new Error("Catalog issuer mismatch.");
    const columns = "filings" in parsed ? parsed.filings.recent : parsed;
    for (const [index, accession] of (columns.accessionNumber ?? []).entries()) {
      const form = columns.form[index];
      const periodEnd = columns.reportDate[index];
      const filed = columns.filingDate[index];
      const acceptedAt = columns.acceptanceDateTime[index];
      if ((form !== "10-K" && form !== "10-Q") || !/^\d{10}-\d{2}-\d{6}$/.test(accession) ||
          !isDate(periodEnd) || !isDate(filed) || !Number.isFinite(Date.parse(acceptedAt)) || filed < periodEnd) continue;
      const document = columns.primaryDocument[index];
      const source = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${encodeURIComponent(document || `${accession}-index.htm`)}`;
      byAccession.set(accession, { accession, form, periodEnd, filed, acceptedAt, source });
    }
  }
  return [...byAccession.values()];
}

export function readActualFacts(path: string, issuer: string, filings: readonly OriginalFiling[], shareScales: readonly FiledShareScale[] = [],
  shareObservations: readonly FiledShareObservation[] = []) {
  return parseActualFacts(readFileSync(path), issuer, filings, shareScales, shareObservations);
}

export function parseActualFacts(bytes: Buffer, issuer: string, filings: readonly OriginalFiling[], shareScales: readonly FiledShareScale[] = [],
  shareObservations: readonly FiledShareObservation[] = []) {
  const stored = JSON.parse(gunzipSync(bytes).toString("utf8")) as CompanyFacts;
  if (String(stored.cik).padStart(10, "0") !== issuer) throw new Error(`Company Facts issuer mismatch: ${issuer}`);
  const eligibleAccessions = new Set(filings.map(({ accession }) => accession));
  const scales = new Map(shareScales.filter((scale) => scale.issuerId === issuer).map((scale) => [scale.accession, scale]));
  const matched = new Map<string, Set<number>>();
  const byAccession = new Map<string, MetricFact[]>();
  for (const field of Object.keys(fields) as Field[]) {
    const unit = field === "dilutedShares" ? "shares" : "USD";
    for (const tag of fields[field]) {
      for (const fact of stored.facts["us-gaap"]?.[tag]?.units[unit] ?? []) {
        if (!eligibleAccessions.has(fact.accn) || !fact.start || !isDate(fact.start) || !isDate(fact.end) ||
            fact.end <= fact.start || !Number.isFinite(fact.val)) continue;
        const existing = byAccession.get(fact.accn) ?? [];
        const scale = field === "dilutedShares" ? scales.get(fact.accn) : undefined;
        if (scale?.values.includes(fact.val)) {
          const values = matched.get(fact.accn) ?? new Set<number>();
          values.add(fact.val);
          matched.set(fact.accn, values);
          existing.push({
            ...fact, tag, field, unit, val: fact.val * scale.multiplier,
            shareScale: { reported: fact.val, multiplier: scale.multiplier, source: scale.source },
          });
        } else {
          existing.push({ ...fact, tag, field, unit });
        }
        byAccession.set(fact.accn, existing);
      }
    }
  }
  for (const [accession, scale] of scales) {
    if (scale.values.some((value) => !matched.get(accession)?.has(value))) {
      throw new Error(`Filed share reconciliation no longer matches the source: ${accession}`);
    }
  }
  for (const observation of shareObservations.filter(({ issuerId }) => issuerId === issuer)) {
    const { accession, start, end, shares, source, basis } = observation;
    const filing = filings.find((item) => item.accession === accession);
    const existing = byAccession.get(accession) ?? [];
    if (!filing || filing.source !== source || !isDate(start) || !isDate(end) || start >= end || end > filing.periodEnd ||
        !Number.isSafeInteger(shares) || shares <= 0 || (basis !== "filed-diluted" && basis !== "basic-equals-diluted") ||
        existing.some((fact) => fact.field === "dilutedShares" && fact.start === start && fact.end === end)) {
      throw new Error(`Filed share observation conflicts with the original source: ${accession}/${start}/${end}`);
    }
    byAccession.set(accession, [...existing, {
      accn: accession, start, end, val: shares, field: "dilutedShares", tag: fields.dilutedShares[0], unit: "shares",
      shareObservation: { source, basis },
    }]);
  }
  return byAccession;
}

export function expectedFundamentalPeriodEnd(baseDate: string, year: Horizon) {
  const date = new Date(baseDate);
  const month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + year);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

function reportOrder(a: OriginalFiling, b: OriginalFiling) {
  return a.filed.localeCompare(b.filed) || Date.parse(a.acceptedAt) - Date.parse(b.acceptedAt) || a.accession.localeCompare(b.accession);
}

const quarterDays = [
  [70, 110], [150, 220], [240, 310], [330, 400],
] as const;

function compatibleDuration(fact: MetricFact, quarters: number) {
  const [lower, upper] = quarterDays[quarters - 1];
  const days = age(fact.start!, fact.end) + 1;
  return days >= lower && days <= upper;
}

function metrics(facts: readonly MetricFact[], end: string, quarters: number, match?: Components) {
  const candidates = facts.filter((fact) => fact.end === end && compatibleDuration(fact, quarters));
  const result: Components = {};
  for (const field of Object.keys(fields) as Field[]) {
    for (const tag of match?.[field] ? [match[field]!.tag] : fields[field]) {
      const values = candidates.filter((fact) => fact.field === field && fact.tag === tag);
      if (values.length === 0) continue;
      if (new Set(values.map((fact) => `${fact.start}/${fact.val}`)).size === 1) result[field] = values[0];
      break;
    }
  }
  return result;
}

/** First same-duration target report. A later filing never fills a gap in it. */
export function firstReportedTarget(input: {
  filings: readonly OriginalFiling[];
  facts: ReadonlyMap<string, MetricFact[]>;
  formationPeriod: string;
  fiscalPeriod: FiscalPeriod;
  horizon: Horizon;
  formationDate: string;
  formationShares: number | null;
  splitFactor: (filing: OriginalFiling, facts: readonly MetricFact[]) => number | null;
}) {
  const { filings, facts, formationPeriod, fiscalPeriod, horizon, formationDate, formationShares, splitFactor } = input;
  const expectedEnd = expectedFundamentalPeriodEnd(formationPeriod, horizon);
  const target = findOriginalTarget(filings, formationDate, expectedEnd, fiscalPeriod);
  if (!target) return { expectedEnd, reason: "no-comparable-original-filing" } as const;

  const targetFacts = facts.get(target.accession) ?? [];
  const years = fiscalPeriod === "FY" ? 4 : Number(fiscalPeriod.slice(1));
  const current = metrics(targetFacts, target.periodEnd, years);
  let annual: OriginalFiling | undefined;
  let annualMetrics: Components | undefined;
  let prior: Components | undefined;
  const mode: "fiscal" | "TTM" = fiscalPeriod === "FY" ? "fiscal" : "TTM";
  if (mode === "TTM") {
    // The target filing supplies its prior YTD comparative. The annual anchor
    // must end immediately before the current YTD starts.
    const currentStart = (current.revenue ?? current.operatingCashFlow ?? current.dilutedShares)?.start;
    if (currentStart) {
      annual = filings.filter((filing) => filing.form === "10-K" && reportOrder(filing, target) < 0 &&
        age(filing.periodEnd, currentStart) === 1).sort(reportOrder)[0];
    }
    if (annual) {
      annualMetrics = metrics(facts.get(annual.accession) ?? [], annual.periodEnd, 4);
      const comparablePriorDates = [...new Set(targetFacts.filter((fact) =>
        age(fact.end, target.periodEnd) >= 345 && age(fact.end, target.periodEnd) <= 385 && compatibleDuration(fact, years))
        .map(({ end }) => end))];
      if (comparablePriorDates.length === 1) {
        prior = metrics(targetFacts, comparablePriorDates[0], years, current);
      }
    }
  }

  type Combined = { value: number; facts: MetricFact[] };
  function amount(field: Exclude<Field, "dilutedShares">): Combined | null {
    const latest = current[field];
    if (!latest) return null;
    const signed = field === "capex" || field === "stockCompensation" ? Math.abs : (value: number) => value;
    if (mode === "fiscal") return { value: signed(latest.val) / millions, facts: [latest] };
    const fullYear = annualMetrics?.[field];
    const priorYtd = prior?.[field];
    if (!fullYear || !priorYtd || fullYear.start !== priorYtd.start || !annual ||
        age(annual.periodEnd, latest.start!) !== 1) return null;
    return { value: (signed(fullYear.val) + signed(latest.val) - signed(priorYtd.val)) / millions, facts: [fullYear, latest, priorYtd] };
  }

  function shareBasis(): Combined | null {
    const latest = current.dilutedShares;
    if (!latest) return null;
    const targetFactor = splitFactor(target!, [latest]);
    if (targetFactor === null) return null;
    if (mode === "fiscal") return { value: latest.val / targetFactor / millions, facts: [latest] };
    const fullYear = annualMetrics?.dilutedShares;
    const priorYtd = prior?.dilutedShares;
    if (!fullYear || !priorYtd || !annual || fullYear.start !== priorYtd.start ||
        age(annual.periodEnd, latest.start!) !== 1) return null;
    const annualFactor = splitFactor(annual, [fullYear]);
    if (annualFactor === null) return null;
    const annualDays = age(fullYear.start!, fullYear.end) + 1;
    const latestDays = age(latest.start!, latest.end) + 1;
    const priorDays = age(priorYtd.start!, priorYtd.end) + 1;
    const days = annualDays + latestDays - priorDays;
    if (!(days >= 330 && days <= 400)) return null;
    const shareDays = fullYear.val * annualDays / annualFactor +
      (latest.val * latestDays - priorYtd.val * priorDays) / targetFactor;
    return { value: shareDays / days / millions, facts: [fullYear, latest, priorYtd] };
  }

  const revenue = amount("revenue");
  const operatingCashFlow = amount("operatingCashFlow");
  const capex = amount("capex");
  const stockCompensation = amount("stockCompensation");
  const shares = shareBasis();
  // A large unexplained change warrants source review. Dollar metrics can
  // still be graded, and the computed shares stay in the audit record.
  const shareRatio = shares && formationShares ? shares.value / formationShares : null;
  const shareWithholding = !formationShares ? "unreconciled-formation-shares" : !shares ? "missing-aligned-diluted-shares" :
    shareRatio === null || shareRatio < 0.25 || shareRatio > 4 ? "unreconciled-share-change" : null;
  const netIncome = current.netIncome?.val;
  const discontinued = current.discontinuingIncome?.val;
  const scopeChanged = discontinued !== undefined && netIncome !== undefined &&
    Math.abs(discontinued) > 0.10 * Math.max(Math.abs(netIncome), Math.abs(current.revenue?.val ?? 0) * 0.05);
  const rawCashFlow = operatingCashFlow && capex && stockCompensation
    ? operatingCashFlow.value - capex.value - stockCompensation.value : null;
  return {
    expectedEnd, target, annual, mode, scopeChanged, shareWithholding,
    reason: mode === "TTM" && (!annual || !prior) ? "missing-aligned-ttm-components" : null,
    revenue: scopeChanged ? null : revenue?.value ?? null,
    cashFlowPerFormationShare: !scopeChanged && !shareWithholding && shares && rawCashFlow !== null ? rawCashFlow / shares.value : null,
    actualSharesInFormationUnits: shares?.value ?? null,
    facts: {
      revenue: revenue?.facts, operatingCashFlow: operatingCashFlow?.facts, capex: capex?.facts,
      stockCompensation: stockCompensation?.facts, dilutedShares: shares?.facts,
      discontinuingIncome: current.discontinuingIncome,
    },
  };
}

export function findOriginalTarget(filings: readonly OriginalFiling[], formationDate: string, expectedEnd: string, fiscalPeriod: FiscalPeriod) {
  return filings.filter((row) => row.filed > formationDate &&
    row.form === (fiscalPeriod === "FY" ? "10-K" : "10-Q") && Math.abs(age(expectedEnd, row.periodEnd)) <= 21)
    .sort((a, b) => Math.abs(age(expectedEnd, a.periodEnd)) - Math.abs(age(expectedEnd, b.periodEnd)) || reportOrder(a, b))[0];
}
