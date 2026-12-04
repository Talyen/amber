import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { filingAvailableAt, isDate, type ExchangeSession, type PublicFiling } from "./valuation-research-time.ts";

type Period = "FY" | "Q1" | "Q2" | "Q3";

export interface SecSubmission extends PublicFiling {
  cik: string;
  name: string;
  sic: number;
  periodEnd: string;
  fiscalYear: number;
  fiscalPeriod: Period;
  form: string;
  filed: string;
  archive: string;
  incorporationCountry?: string;
}

export interface SecFact {
  accession: string;
  acceptedAt: string;
  filedAt: string;
  tag: string;
  taxonomy: string;
  unit: "USD" | "shares";
  monthEnd: string;
  start?: string;
  end?: string;
  quarters: number;
  value: number;
}

export const flowTags = {
  revenue: ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenuesNetOfInterestExpense", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax", "RegulatedAndUnregulatedOperatingRevenue", "OperatingRevenues"],
  operatingCashFlow: ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
  capex: ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireOtherPropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets", "PaymentsToAcquireOtherProductiveAssets", "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets", "PaymentsToAcquireOilAndGasPropertyAndEquipment", "PaymentsToAcquireOilAndGasProperties", "PaymentsToExploreAndDevelopOilAndGasProperties", "PaymentsToAcquireMachineryAndEquipment", "PaymentsForCapitalImprovements"],
  sbc: ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
  buybacks: ["PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity", "PurchaseOfTreasuryShares"],
  dilutedShares: ["WeightedAverageNumberOfDilutedSharesOutstanding", "WeightedAverageNumberOfShareOutstandingBasicAndDiluted"],
  operatingIncome: ["OperatingIncomeLoss"],
  netIncome: ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
  dividendsPaid: ["PaymentsOfDividendsCommonStock", "PaymentsOfDividends", "PaymentsOfOrdinaryDividends"],
};

const instantTags = {
  cash: ["CashCashEquivalentsAndShortTermInvestments", "CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents"],
  investments: ["MarketableSecuritiesCurrent", "ShortTermInvestments", "ShortTermInvestmentsAndMarketableSecurities", "DebtSecuritiesCurrent", "AvailableForSaleSecuritiesDebtSecuritiesCurrent"],
  debt: ["DebtAndCapitalLeaseObligations"],
  longDebt: ["LongTermDebt"],
  noncurrentDebt: ["LongTermDebtNoncurrent", "LongTermDebtAndCapitalLeaseObligations", "ConvertibleDebtNoncurrent", "LongTermNotesPayable"],
  maturities: ["LongTermDebtCurrent", "ConvertibleDebtCurrent"],
  shortTermDebt: ["ShortTermBorrowings", "CommercialPaper"],
  currentDebt: ["DebtCurrent"],
  commonShares: ["CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding"],
  equity: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
  assets: ["Assets"],
  regulation: ["RegulatoryAssets", "NetRegulatoryAssets", "RegulatoryAssetsCurrent", "RegulatoryAssetsNoncurrent"],
  finance: ["FinancingReceivableRecordedInvestmentNet", "FinancingReceivableRecordedInvestmentNetCurrent", "FinancingReceivableRecordedInvestmentNetNoncurrent", "NotesAndLoansReceivableNetCurrent", "NotesAndLoansReceivableNetNoncurrent", "NotesReceivableNet", "FinanceReceivablesNetCurrent", "FinanceReceivablesNetNoncurrent", "LoansAndLeasesReceivableNetOfDeferredIncome", "LoansAndLeasesReceivableNetReportedAmount", "FundsHeldForClients", "CustomerFunds", "FundsPayableToCustomers"],
};

const tags = new Map([...Object.values(flowTags).flat(), ...Object.values(instantTags).flat()].map((tag) => [tag, tag]));
export const isSecValuationTag = (tag: string) => tags.has(tag);
const absFlow = new Set(["capex", "sbc", "buybacks", "dividendsPaid"]);
const offset = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" });
const dayMs = 86_400_000;
const millions = 1e6;

interface CompanyFactValue { accn: string; start?: string; end: string; val: number }
type CompanyFacts = { cik: number; facts: Record<string, Record<string, { units: Record<string, CompanyFactValue[]> }>> };

export function secQuarterArchives(directory: string, date: string, count: number) {
  if (!isDate(date) || !Number.isInteger(count) || count <= 0) throw new Error("Invalid SEC financial data archive range.");
  const quarterIndex = Number(date.slice(0, 4)) * 4 + Math.floor((Number(date.slice(5, 7)) - 1) / 3);
  return Array.from({ length: count }, (_, index) => {
    const quarter = quarterIndex - count + index + 1;
    return join(directory, `${Math.floor(quarter / 4)}q${quarter % 4 + 1}.zip`);
  });
}

export function scopeCompanyFactsToFormation(bytes: Buffer, issuer: string, accessions: ReadonlySet<string>, date: string,
  additionalUsGaapTags: readonly string[] = []) {
  const stored = JSON.parse(gunzipSync(bytes).toString("utf8")) as CompanyFacts;
  if (String(stored.cik).padStart(10, "0") !== issuer) throw new Error(`Company Facts issuer mismatch: ${issuer}`);
  const facts: CompanyFacts["facts"] = {};
  for (const taxonomy of ["us-gaap", "dei"]) {
    const scoped: CompanyFacts["facts"][string] = {};
    const scopedTags = taxonomy === "us-gaap" ? new Set([...tags.keys(), ...additionalUsGaapTags]) : tags.keys();
    for (const tag of scopedTags) {
      const units: Record<string, CompanyFactValue[]> = {};
      for (const unit of ["USD", "shares"]) {
        const eligible = stored.facts[taxonomy]?.[tag]?.units[unit]?.filter((fact) =>
          accessions.has(fact.accn) && isDate(fact.end) && fact.end <= date);
        if (eligible?.length) units[unit] = eligible;
      }
      if (Object.keys(units).length) scoped[tag] = { units };
    }
    if (Object.keys(scoped).length) facts[taxonomy] = scoped;
  }
  return gzipSync(JSON.stringify({ cik: stored.cik, facts } satisfies CompanyFacts));
}

export function companyFactsAtDecision(path: string, issuer: string, filings: readonly SecSubmission[], decision: ExchangeSession,
  fiscalDateRule: "legacy" | "fiscal-date-v2" = "legacy") {
  const stored = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as CompanyFacts;
  if (String(stored.cik).padStart(10, "0") !== issuer) throw new Error(`Company Facts issuer mismatch: ${path}`);
  const byAccession = new Map(filings.filter((filing) => filingAvailableAt(filing, decision)).map((filing) => [filing.accession, filing]));
  const facts: SecFact[] = [];
  const endByAccession = new Map<string, SecFact[]>();
  for (const taxonomy of ["us-gaap", "dei"]) {
    for (const tag of tags.keys()) {
      for (const unit of ["USD", "shares"] as const) {
        for (const fact of stored.facts[taxonomy]?.[tag]?.units[unit] ?? []) {
          const filing = byAccession.get(fact.accn);
          if (!filing || !isDate(fact.end) || fact.end > filing.filed || fact.end > decision.date ||
              !Number.isFinite(fact.val)) continue;
          const duration = !fact.start ? 0 : (Date.parse(fact.end) - Date.parse(fact.start)) / dayMs;
          const quarters = !fact.start ? 0 : duration >= 70 && duration <= 110 ? 1 : duration >= 150 && duration <= 220 ? 2
            : duration >= 240 && duration <= 310 ? 3 : duration >= 330 && duration <= 400 ? 4 : null;
          if (quarters === null) continue;
          const item: SecFact = {
            accession: filing.accession, acceptedAt: filing.acceptedAt ?? filing.filed,
            filedAt: filing.publishedAt ?? filing.acceptedAt ?? filing.filed, tag, taxonomy, unit,
            monthEnd: reportedMonth(fact.end), start: fact.start, end: fact.end, quarters, value: fact.val,
          };
          facts.push(item);
          if (reportedMonth(fact.end) === (fiscalDateRule === "fiscal-date-v2" ? reportedMonth(filing.periodEnd) : month(filing.periodEnd)) &&
              (flowTags.revenue.includes(tag) || ["Assets", "NetIncomeLoss", "StockholdersEquity"].includes(tag))) {
            const candidates = endByAccession.get(fact.accn) ?? [];
            candidates.push(item);
            endByAccession.set(fact.accn, candidates);
          }
        }
      }
    }
  }
  const exactFilings = filings.flatMap((filing) => {
    const candidates = endByAccession.get(filing.accession) ?? [];
    const dates = new Set(candidates.flatMap((fact) => fact.end ? [fact.end] : []));
    if (dates.size !== 1) return [];
    return [{ ...filing, periodEnd: [...dates][0] }];
  });
  return { facts, filings: exactFilings };
}

export async function tsv(archive: string, member: string, visit: (row: string[], columns: Record<string, number>) => void) {
  const stream = spawn("unzip", ["-p", archive, member], { stdio: ["ignore", "pipe", "inherit"] });
  const completed = once(stream, "close");
  stream.stdout.setEncoding("utf8");
  let columns: Record<string, number> | undefined;
  const consume = (line: string) => {
    const row = line.replace(/\r$/, "").split("\t");
    if (columns) visit(row, columns);
    else columns = Object.fromEntries(row.map((column, i) => [column, i]));
  };
  let tail = "";
  for await (const chunk of stream.stdout) {
    const text = tail + String(chunk);
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      consume(text.slice(start, end));
      start = end + 1;
    }
    tail = text.slice(start);
  }
  if (tail) consume(tail);
  const [status] = await completed;
  if (status !== 0 || !columns) throw new Error(`Could not extract ${member} from ${archive}`);
}

function isoDate(date: string) {
  if (!/^\d{8}$/.test(date)) return "";
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
}

function nyAcceptance(value: string) {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) return undefined;
  const date = value.slice(0, 10);
  if (!isDate(date)) return undefined;
  const timeZone = offset.formatToParts(new Date(`${date}T12:00:00Z`)).find((part) => part.type === "timeZoneName")?.value;
  return timeZone?.startsWith("GMT") ? `${value.slice(0, 19).replace(" ", "T")}${timeZone.slice(3)}` : undefined;
}

export async function readSecSubmissions(archives: readonly string[], decision: ExchangeSession,
  includeIncorporationCountry = false) {
  const filings = new Map<string, SecSubmission>();
  for (const archive of archives) {
    await tsv(archive, "sub.txt", (row, columns) => {
      const col = (name: string) => row[columns[name]] ?? "";
      const form = col("form");
      const fiscalPeriod = col("fp");
      if (!/^(10-[KQ]|20-F|40-F)(\/A)?$/.test(form) || !/^(FY|Q[123])$/.test(fiscalPeriod)) return;
      const periodEnd = isoDate(col("period"));
      const filed = isoDate(col("filed"));
      if (!isDate(periodEnd) || !isDate(filed) || filed < periodEnd || periodEnd > decision.date) return;
      const acceptedAt = nyAcceptance(col("accepted"));
      // The SEC's assigned filing day may follow acceptance. An available
      // timestamp governs normal filings. A later assigned date is conservative.
      const publishedAt = !acceptedAt || filed > acceptedAt.slice(0, 10) ? filed : undefined;
      const filing: SecSubmission = {
        accession: col("adsh"), filed, acceptedAt, publishedAt,
        cik: col("cik").padStart(10, "0"), name: col("name"), sic: Number(col("sic")),
        periodEnd, fiscalYear: Number(col("fy")), fiscalPeriod: fiscalPeriod as Period,
        form, archive,
        ...(includeIncorporationCountry ? { incorporationCountry: col("countryinc") } : {}),
      };
      if (filing.accession && filing.cik !== "0000000000" && filingAvailableAt(filing, decision)) {
        filings.set(filing.accession, filing);
      }
    });
  }
  return filings;
}

export function reconstructAtExactFiscalDates(factsPath: string, issuer: string, filings: readonly SecSubmission[],
  decision: ExchangeSession, bulkFacts: readonly SecFact[]) {
  const exact = companyFactsAtDecision(factsPath, issuer, filings, decision);
  const latestHeader = filings.filter((filing) => /^10-[KQ]/.test(filing.form)).map((filing) => filing.periodEnd).sort().at(-1);
  const latestAccessions = new Set(filings.filter((filing) => filing.periodEnd === latestHeader).map(({ accession }) => accession));
  if (!exact.filings.some(({ accession }) => latestAccessions.has(accession))) {
    return { reason: "unreconciled-latest-fiscal-period", financials: null } as const;
  }
  const financials = reconstructSecFinancials([...exact.facts, ...bulkFacts], exact.filings);
  return financials ? { financials, reason: null } : { financials, reason: "missing-sec-financials" } as const;
}

export function datedResearchBusinessFacts(filing: NonNullable<ReturnType<typeof reconstructSecFinancials>>) {
  const { regulation, finance, assets } = filing.balanceEvidence;
  const facts: ValuationBusinessFacts = {};
  if (regulation && regulation.value > 0) facts.rateRegulation = {
    accession: regulation.accession, filedAt: regulation.filedAt, periodEnd: filing.latest.periodEnd, tags: [regulation.tag],
  };
  if (finance && assets && finance.accession === assets.accession && finance.value > 0 && assets.value > 0) facts.financingExposure = {
    accession: finance.accession, filedAt: finance.filedAt, periodEnd: filing.latest.periodEnd,
    tags: [finance.tag, assets.tag], assetShare: finance.value / assets.value,
  };
  return facts;
}

export async function readSecFinancialFacts(archives: readonly string[], filings: ReadonlyMap<string, SecSubmission>,
  issuers: ReadonlySet<string>, earliestFactDate = "2015-01-01") {
  if (!isDate(earliestFactDate)) throw new Error("SEC Financial Statement Data requires a valid earliest fact date.");
  const byIssuer = new Map<string, SecFact[]>();
  const taxonomies = new Map<string, string>();
  const months = new Map<string, string>();
  for (const archive of archives) {
    const available = new Map([...filings].filter(([, filing]) => filing.archive === archive && issuers.has(filing.cik) &&
      /^10-[KQ]/.test(filing.form)));
    await tsv(archive, "num.txt", (row, columns) => {
      const tag = tags.get(row[columns.tag]);
      if (!tag || row[columns.coreg] || row[columns.segments]) return;
      const filing = available.get(row[columns.adsh]);
      if (!filing) return;
      const taxonomy = row[columns.version];
      const unit = row[columns.uom];
      const quarters = Number(row[columns.qtrs]);
      const monthEnd = isoDate(row[columns.ddate]);
      const value = Number(row[columns.value]);
      if (!/^(us-gaap|dei)\//.test(taxonomy) || (unit !== "USD" && unit !== "shares") || quarters > 4 ||
          monthEnd < earliestFactDate || !isDate(monthEnd) || row[columns.value] === "" ||
          !Number.isFinite(value) || !Number.isInteger(quarters)) return;
      if (!taxonomies.has(taxonomy)) taxonomies.set(taxonomy, taxonomy);
      if (!months.has(monthEnd)) months.set(monthEnd, monthEnd);
      const rowFacts = byIssuer.get(filing.cik) ?? [];
      rowFacts.push({ monthEnd: months.get(monthEnd)!, value, tag, taxonomy: taxonomies.get(taxonomy)!, unit, quarters,
        accession: filing.accession, acceptedAt: filing.acceptedAt ?? filing.filed,
        filedAt: filing.publishedAt ?? filing.acceptedAt ?? filing.filed });
      byIssuer.set(filing.cik, rowFacts);
    });
  }
  return byIssuer;
}

function month(filingPeriod: string) {
  return filingPeriod.slice(0, 7);
}

// FSDS ddate rounds to the nearest month end. The submission header retains
// the actual fiscal period (including weeks-based fiscal calendars).
export function reportedMonth(periodEnd: string) {
  const date = new Date(periodEnd);
  if (date.getUTCDate() <= 15) date.setUTCDate(0);
  return date.toISOString().slice(0, 7);
}

type FactsByTag = ReadonlyMap<string, SecFact[]>;

function pick(factsByTag: FactsByTag, preferences: readonly string[], periodEnd: string, quarters: number,
  unit: "USD" | "shares" = "USD", preferredAccession?: string): SecFact | undefined {
  const periodMonth = reportedMonth(periodEnd);
  const applicable = preferences.flatMap((tag) => (factsByTag.get(tag) ?? []).filter((fact) =>
    fact.quarters === quarters && fact.unit === unit &&
    (fact.end ? fact.end === periodEnd : month(fact.monthEnd) === periodMonth)));
  const best = applicable.sort((a, b) => {
    const preferred = Number(b.accession === preferredAccession) - Number(a.accession === preferredAccession);
    return preferred || Date.parse(b.filedAt) - Date.parse(a.filedAt) || Number(Boolean(b.end)) - Number(Boolean(a.end)) ||
      preferences.indexOf(a.tag) - preferences.indexOf(b.tag) || b.accession.localeCompare(a.accession);
  })[0];
  if (!best || applicable.some((fact) => fact.accession === best.accession && fact.tag === best.tag && fact.value !== best.value)) {
    return undefined;
  }
  return best;
}

function instantFacts(factsByTag: FactsByTag, filing: SecSubmission) {
  const points = Object.fromEntries((Object.keys(instantTags) as Array<keyof typeof instantTags>).map((field) => [
    field, pick(factsByTag, instantTags[field], filing.periodEnd, 0, field === "commonShares" ? "shares" : "USD"),
  ])) as Record<keyof typeof instantTags, SecFact | undefined>;
  if (!points.commonShares) {
    points.commonShares = factsByTag.get("EntityCommonStockSharesOutstanding")?.filter((fact) => fact.accession === filing.accession &&
      fact.quarters === 0 && fact.unit === "shares" &&
      fact.end && fact.end >= filing.periodEnd && fact.end <= filing.filed)
      .sort((a, b) => b.end!.localeCompare(a.end!))[0];
  }
  const { cash, investments, debt, longDebt, noncurrentDebt, maturities, shortTermDebt, currentDebt, equity } = points;
  const cashValue = cash ? cash.value + (cash.tag === instantTags.cash[0] ? 0 : investments?.value ?? 0) : null;
  const fundedCurrent = Math.max(currentDebt?.value ?? 0, (maturities?.value ?? 0) + (shortTermDebt?.value ?? 0));
  const debtValue = debt?.value ?? (longDebt !== undefined
    ? longDebt.value + Math.max(shortTermDebt?.value ?? 0, fundedCurrent - (maturities?.value ?? fundedCurrent))
    : noncurrentDebt || maturities || shortTermDebt || currentDebt ? (noncurrentDebt?.value ?? 0) + fundedCurrent : null);
  return {
    cashAndEquiv: cashValue === null ? null : cashValue / millions,
    totalDebt: debtValue === null ? null : debtValue / millions,
    stockholdersEquity: equity ? equity.value / millions : null,
    points,
  };
}

type Flow = keyof typeof flowTags;
type FiledPeriod = AnnualFinancials & { filedAt: string; evidence: Record<string, SecFact[]> };

function flows(factsByTag: FactsByTag, filing: SecSubmission, quarters: number, preferredAccession?: string) {
  return Object.fromEntries((Object.keys(flowTags) as Flow[]).map((field) => [field,
    pick(factsByTag, flowTags[field], filing.periodEnd, quarters, field === "dilutedShares" ? "shares" : "USD", preferredAccession),
  ])) as Record<Flow, SecFact | undefined>;
}

function recorded(filing: SecSubmission, fiscalYear: string, values: Record<Flow, number | null>,
  components: Partial<Record<Flow, SecFact[]>>, balances: ReturnType<typeof instantFacts>): FiledPeriod | null {
  const { revenue, operatingCashFlow, capex, sbc, dilutedShares } = values;
  if (revenue === null || revenue <= 0 || operatingCashFlow === null || capex === null || sbc === null ||
      dilutedShares === null || dilutedShares <= 0) return null;
  const { points, ...balanceFields } = balances;
  const evidence = Object.fromEntries(Object.entries(points).flatMap(([field, fact]) => fact ? [[field, [fact]]] : []));
  for (const [field, facts] of Object.entries(components)) evidence[field] = facts;
  const filedAt = [filing.publishedAt ?? filing.acceptedAt ?? filing.filed, ...Object.values(evidence).flat().map((fact) => fact.filedAt)]
    .sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1)!;
  return {
    fiscalYear, periodEndDate: filing.periodEnd, filedAt, evidence, revenue, operatingCashFlow,
    capex: Math.abs(capex), sbc: Math.abs(sbc), dilutedShares, buybacks: Math.abs(values.buybacks ?? 0),
    operatingIncome: values.operatingIncome, netIncome: values.netIncome, dividendsPaid: values.dividendsPaid,
    ...balanceFields,
  };
}

export function reconstructSecFinancials(facts: readonly SecFact[], filings: readonly SecSubmission[]) {
  const available = filings.filter((filing) => /^10-[KQ]/.test(filing.form)).toSorted((a, b) =>
    b.periodEnd.localeCompare(a.periodEnd) || Date.parse(b.acceptedAt ?? b.filed) - Date.parse(a.acceptedAt ?? a.filed));
  const latest = available[0];
  if (!latest) return null;
  const factsByTag = Map.groupBy(facts, (fact) => fact.tag);
  const latestBalances = instantFacts(factsByTag, latest);
  const owners = [...new Map(available.filter((row) => row.fiscalPeriod === "FY").toReversed()
    .map((row) => [row.periodEnd, row])).values()].toSorted((a, b) => a.periodEnd.localeCompare(b.periodEnd)).slice(-5);
  const annuals = owners.flatMap((owner) => {
    const filed = flows(factsByTag, owner, 4);
    const values = Object.fromEntries(Object.entries(filed).map(([field, fact]) => [field, fact ? fact.value / millions : null])) as Record<Flow, number | null>;
    const evidence = Object.fromEntries(Object.entries(filed).flatMap(([field, fact]) => fact ? [[field, [fact]]] : []));
    const period = recorded(owner, `FY${owner.periodEnd.slice(2, 4)}`, values, evidence, owner === latest ? latestBalances : instantFacts(factsByTag, owner));
    return period ? [period] : [];
  });
  const fiscal = annuals.at(-1);
  if (latest.fiscalPeriod !== "FY" && fiscal?.periodEndDate === owners.at(-1)?.periodEnd && fiscal) {
    const quarters = Number(latest.fiscalPeriod.slice(1));
    const priorYtd = available.find((filing) => filing.fiscalPeriod === latest.fiscalPeriod &&
      (Date.parse(latest.periodEnd) - Date.parse(filing.periodEnd)) / dayMs >= 345 &&
      (Date.parse(latest.periodEnd) - Date.parse(filing.periodEnd)) / dayMs <= 385);
    if (priorYtd) {
      const current = flows(factsByTag, latest, quarters);
      const prior = flows(factsByTag, priorYtd, quarters, current.revenue?.accession);
      const shares = quarters === 1 ? current.dilutedShares :
        pick(factsByTag, flowTags.dilutedShares, latest.periodEnd, 1, "shares") ?? current.dilutedShares;
      const evidence: Partial<Record<Flow, SecFact[]>> = {};
      const values = {} as Record<Flow, number | null>;
      for (const field of Object.keys(flowTags) as Flow[]) {
        const baseline = fiscal[field];
        const up = current[field];
        const down = prior[field];
        values[field] = null;
        if (field === "dilutedShares" && shares) {
          values[field] = shares.value / millions;
          evidence[field] = [shares];
        } else if (field !== "dilutedShares" && baseline != null && up && down && up.tag === down.tag) {
          const sign = absFlow.has(field) ? Math.abs : (n: number) => n;
          values[field] = baseline + (sign(up.value) - sign(down.value)) / millions;
          evidence[field] = [...(fiscal.evidence[field] ?? []), up, down];
        }
      }
      const ttm = recorded(latest, "TTM", values, evidence, latestBalances);
      if (ttm) annuals.push(ttm);
    }
  }
  return { latest, annuals, balanceEvidence: latestBalances.points };
}
