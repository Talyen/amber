/**
 * Amber Scalable SEC EDGAR XBRL Ingestion Pipeline
 *
 * Pulls the official SEC EDGAR master ticker directory (`company_tickers_exchange.json`),
 * and ingests multi-year 10-K XBRL financials for
 * `UNIVERSE_LIMIT` public companies (default: 125).
 *
 * Writes compact normalized artifacts:
 *   - src/data/generated/companies.json
 *
 * Usage:
 *   pnpm ingest:edgar                    # Check 125 candidates
 *   UNIVERSE_LIMIT=900 pnpm ingest:edgar # Match scheduled coverage
 */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sectorForCompany } from "../src/lib/sector-classification.ts";
import { FILING_SUPPLEMENTS, normalizeSplitQuoteShares } from "../src/data/filing-supplements.ts";
import { normalizeStoredListedShares, ordinaryPerListedShare, verifiedOutstandingListedShares } from "../src/data/listed-share-basis.ts";
export { ADR_SHARE_RATIO } from "../src/data/listed-share-basis.ts";
import { PREFERRED_DIVIDEND_TAGS, preferredEquityAt, verifiedOtherIntangibles } from "./preferred-equity.ts";
import { writeCompanyData } from "./write-company-data.ts";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { findRestatedSplits, restateShareFacts, splitAdjustment, type ShareFact } from "./sec-share-splits.ts";
import { extractClassShareCounts, type ClassShareCounts } from "./sec-class-shares.ts";
import { readValuationBusinessFacts } from "./sec-business-facts.ts";
import { secFilingInstanceUrl } from "./sec-business-instance.ts";
import { normalizeCompanyName } from "../src/lib/company-name.ts";
import { classifyValuationBusiness } from "../src/lib/valuation-business.ts";
import {
  DEFAULT_USD_PER_UNIT,
  detectReportingCurrency,
  fetchLiveFxRates,
  getUsdConversionRate,
  type FxRateMap,
} from "../src/lib/fx-rates.ts";
import {
  type AnnualFinancials,
  type CompanySnapshot,
  type FilingDiffItem,
  computeAnnualMetrics,
  defaultDcfFromMetrics,
  computeNetDilutionCagr,
  isFinancialInstitution,
  measureShareTrend,
  periodicFilingType,
} from "../src/lib/finance.ts";

const SEC_USER_AGENT =
  process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com";
const UNIVERSE_LIMIT = Number(process.env.UNIVERSE_LIMIT ?? "125");
const SEC_REQUEST_SPACING_MS = 140;
const MAX_CONCURRENT_ISSUERS = 4;
const DAY_MS = 86_400_000;
let secRequestQueue = Promise.resolve();
let nextSecRequestAt = 0;

export type EdgarSnapshot = CompanySnapshot & {
  edgarFallback?: true;
};
type PeriodicFiling = CompanySnapshot["lastFiling"];

function fallbackSnapshot(existing?: EdgarSnapshot, curated?: CompanySnapshot): EdgarSnapshot | null {
  const snapshot = existing && (!curated || existing.lastFiling.date >= curated.lastFiling.date)
    ? existing
    : curated;
  return snapshot ? { ...normalizeStoredListedShares(snapshot), edgarFallback: true } : null;
}

// The successor files under the directory CIK. Keep annual history from the former registrant.
const PREDECESSOR_CIK: Record<string, string> = {
  "0002115436": "0000034088", // Exxon Mobil
  "0002134688": "0000096021", // Sysco
};

// Priority tickers guaranteed to be included first regardless of SEC directory order
const PRIORITY_TICKERS = [
  "PLTR", "NVDA", "MSFT", "SNOW", "SHOP", "COST", "AAPL", "GOOGL", "AMZN", "META",
  "ORCL", "AMD", "AVGO", "QCOM", "TXN", "ANET", "CRWD", "DDOG", "NET", "PANW",
  "NOW", "CRM", "ADBE", "INTU", "WDAY", "MDB", "ZS", "NFLX", "UBER", "ABNB",
  "V", "MA", "PYPL", "TSLA", "WMT", "HD", "LLY", "UNH", "VRSK", "FICO",
  "APP", "COIN", "HOOD", "TTD", "TEAM", "HUBS", "VEEV", "FTNT", "KLAC", "LRCX",
  "AMAT", "SNPS", "CDNS", "MU", "INTC", "IBM", "CSCO", "ACN", "SPGI", "MCO",
  "MSCI", "ISRG", "TMO", "DHR", "ABT", "JNJ", "MRK", "ABBV", "AMGN", "GILD",
  "PG", "KO", "PEP", "MCD", "SBUX", "NKE", "CMG", "BKNG", "LOW", "TJX",
  "CAT", "DE", "GE", "HON", "UNP", "UPS", "ETN", "WM", "RSG", "CTAS",
  "XOM", "CVX", "COP", "LIN", "SHW", "DIS", "CMCSA", "TMUS", "VZ", "T",
  "DUOL", "DASH", "RBLX", "SPOT", "OKTA", "DOCU", "TWLO", "GTLB", "CFLT", "IOT",
  "MELI", "NU", "AXP", "BLK", "BX", "KKR", "JPM", "GS", "MS", "BRK.B",
  "ORLY", "AZO", "ADSK", "PAYX", "ADP",
  "ARM", "RDDT", "SOFI", "TOST", "AFRM", "DKNG", "CAVA", "ELF", "HIMS", "ONON",
  "AXON", "VST", "CEG", "GEV", "MSTR", "SMCI", "MRVL", "U", "ROKU", "PINS",
  "SNAP", "ESTC", "BILL", "MNDY", "CELH", "LULU", "DECK", "PODD", "DXCM", "REGN",
  "VRTX", "CRSP", "FISV", "FIS", "GPN", "XYZ", "ROST", "TGT", "DG", "DLTR",
  "PWR", "EMR", "GLW", "ITW", "COR", "GWW", "MPWR", "PCAR", "ETR", "BKR", "CARR",
  "ANT", "TSM", "ASML", "NVO", "SAP", "SONY", "NVS", "AZN", "TM", "SE", "BN", "CNI",
  // Top-500 US financials, insurers, REITs, and large-cap issuers
  "SPCX", "WELL", "C", "PGR", "PLD", "CME", "EQIX", "MRSH", "COF", "BNY", "AMT",
  "SPG", "USB", "PNC", "TRV", "AJG", "URI", "APO", "ALL", "DLR", "PSA", "MET",
  "AFL", "O", "HONA", "CTVA", "VMRK", "TFC", "CB", "AON",
  // Top-500 foreign SEC-listed issuers (20-F / 40-F)
  "HSBC", "RY", "TTE", "TD", "SAN", "HDB", "UL", "SMFG", "IBN", "UBS", "SNY",
  "BBVA", "PBR", "BMO", "BNS", "CNQ", "CM", "ING", "BAM", "NGG", "SU", "E",
  "ITUB", "RELX", "ARGX", "RACE", "TRP", "BCS", "LYG", "NWG", "DB", "HMC",
  "INFY", "VALE", "VOD", "BUD", "STLA", "PUK", "FLUT", "WCN", "TRI", "MFC",
  "SLF", "AEM", "WPM", "FNV", "BIDU",
];

interface SecDirectoryResponse {
  fields: string[]; // ["cik", "name", "ticker", "exchange"]
  data: Array<[number, string, string, string | null]>;
}

interface XbrlFactUnit {
  start?: string;
  end: string;
  val: number;
  accn: string;
  fy?: number;
  fp?: string;
  form: string;
  filed: string;
}

interface CompanyFactsResponse {
  entityName: string;
  facts?: {
    "us-gaap"?: Record<string, { units?: Record<string, XbrlFactUnit[]> }>;
    "ifrs-full"?: Record<string, { units?: Record<string, XbrlFactUnit[]> }>;
    "dei"?: Record<string, { units?: Record<string, XbrlFactUnit[]> }>;
  };
}

const REVENUE_TAGS = [
  "Revenues",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenuesNetOfInterestExpense",
  "SalesRevenueNet",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "RegulatedAndUnregulatedOperatingRevenue",
  "OperatingRevenues",
  "Revenue",
  "RevenueFromContractsWithCustomers",
  "RevenueFromSaleOfGoods",
  "RevenueAndOperatingIncome",
  "RevenueFromInterest",
];
const OPERATING_CASH_FLOW_TAGS = [
  "NetCashProvidedByUsedInOperatingActivities",
  "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
  "CashFlowsFromUsedInOperatingActivities",
];
const CAPEX_TAGS = [
  "PaymentsToAcquirePropertyPlantAndEquipment",
  "PaymentsToAcquireOtherPropertyPlantAndEquipment",
  "PaymentsToAcquireProductiveAssets",
  "PaymentsToAcquireOtherProductiveAssets",
  "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets",
  "PaymentsToAcquireOilAndGasPropertyAndEquipment",
  "PaymentsToAcquireOilAndGasProperties",
  "PaymentsToExploreAndDevelopOilAndGasProperties",
  "PaymentsToAcquireMachineryAndEquipment",
  "PaymentsForCapitalImprovements",
  "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities",
  "PurchaseOfPropertyPlantAndEquipmentIntangibleAssetsOtherThanGoodwillInvestmentPropertyAndOtherNoncurrentAssets",
  "AdditionsOtherThanThroughBusinessCombinationsPropertyPlantAndEquipment",
];
const SBC_TAGS = [
  "ShareBasedCompensation",
  "AllocatedShareBasedCompensationExpense",
  "ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets",
];
const BUYBACK_TAGS = [
  "PaymentsForRepurchaseOfCommonStock",
  "PaymentsForRepurchaseOfEquity",
  "PurchaseOfTreasuryShares",
  "PaymentsToAcquireOrRedeemEntitysShares",
];
const DIVIDEND_TAGS = [
  "PaymentsOfDividendsCommonStock",
  "PaymentsOfDividends",
  "PaymentsOfOrdinaryDividends",
  "PaymentsOfDividendsPreferredStockAndPreferenceStock",
  "DividendsPaid",
];

interface DirectoryCandidate {
  ticker: string;
  cik: string;
  name: string;
  exchange: string;
}

async function fetchCompanyFacts(cik: string): Promise<CompanyFactsResponse> {
  const url = (id: string) => `https://data.sec.gov/api/xbrl/companyfacts/CIK${id}.json`;
  const predecessor = PREDECESSOR_CIK[cik];
  if (!predecessor) return fetchSecJson<CompanyFactsResponse>(url(cik));

  // A new registrant has no company facts until its first periodic report.
  const current = await fetchSecJson<CompanyFactsResponse>(url(cik)).catch((err: unknown) => {
    if (err instanceof SecNotFoundError) return null;
    throw err;
  });
  const previous = await fetchSecJson<CompanyFactsResponse>(url(predecessor));
  if (!current) return previous;
  const facts = current.facts ??= {};
  for (const taxonomy of ["us-gaap", "ifrs-full", "dei"] as const) {
    for (const [tag, { units }] of Object.entries(previous.facts?.[taxonomy] ?? {})) {
      const tags = facts[taxonomy] ??= {};
      const combined = (tags[tag] ??= {}).units ??= {};
      for (const [unit, entries] of Object.entries(units ?? {})) {
        combined[unit] = [...(combined[unit] ?? []), ...entries];
      }
    }
  }
  return current;
}

function fetchSec(url: string): Promise<Response> {
  const dispatch = secRequestQueue.then(async () => {
    const delay = Math.ceil(nextSecRequestAt - performance.now());
    if (delay > 0) await sleep(delay);
    nextSecRequestAt = performance.now() + SEC_REQUEST_SPACING_MS;

    // Queue request starts together and let the issuer workers await responses in parallel.
    return {
      response: fetch(url, {
        headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      }),
    };
  });
  secRequestQueue = dispatch.then(() => undefined, () => undefined);
  return dispatch.then(({ response }) => response);
}

class SecNotFoundError extends Error {}

async function fetchSecJson<T>(url: string, retries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchSec(url);
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          await sleep(600 * Math.pow(2, attempt));
          continue;
        }
      }
      if (res.status === 404) throw new SecNotFoundError(`HTTP 404 for ${url}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      // SEC answers 404 for records that do not exist, so another attempt cannot help.
      if (err instanceof SecNotFoundError) throw err;
      lastErr = err;
      if (attempt < retries) {
        await sleep(600 * Math.pow(2, attempt));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Failed fetching ${url}`);
}

interface SecRecentFilings {
  form: string[];
  filingDate: string[];
  reportDate: string[];
  accessionNumber: string[];
  primaryDocument?: string[];
}

/** Reads the counts Company Facts omits from the annual filings for the given periods and the latest filing. */
async function readClassShareCounts(cik: string, missingPeriods: readonly string[]) {
  const annual: ShareFact[] = [];
  const largestClass: ShareFact[] = [];
  const { filings } = await fetchSecJson<{ filings?: { recent?: SecRecentFilings } }>(
    `https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`,
  ).catch((error): { filings?: undefined } => {
    // A new registrant can precede its first filing. Any other failure keeps the saved snapshot.
    if (error instanceof SecNotFoundError) return {};
    throw error;
  });
  const recent = filings?.recent;
  const reports = (recent?.form ?? []).flatMap((form, i) => /^(10-[KQ]|20-F|40-F)$/.test(form) ? [{
    annual: form !== "10-Q", periodEnd: recent!.reportDate[i], filed: recent!.filingDate[i],
    url: secFilingInstanceUrl(cik, recent!.accessionNumber[i], recent!.primaryDocument?.[i]),
  }] : []).sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
  let latest: ClassShareCounts | undefined;
  for (const [index, report] of reports.entries()) {
    if (!report.url || (index > 0 && !(report.annual && missingPeriods.includes(report.periodEnd)))) continue;
    const response = await fetchSec(report.url);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${report.url}`);
    const counts = extractClassShareCounts(await response.text(), cik);
    if (index === 0) latest = counts;
    if (report.annual && !counts.annual.has(report.periodEnd) && counts.outstanding) {
      counts.annual.set(report.periodEnd, counts.outstanding.shares);
    }
    const facts = (values: Map<string, number>) => [...values].map(([end, val]) => ({ end, val, filed: report.filed }));
    annual.push(...facts(counts.annual));
    largestClass.push(...facts(counts.largestClass));
  }
  const splits = findRestatedSplits([{ WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: largestClass } } }]);
  const byPeriod = new Map<string, number>();
  // Comparatives in a later filing can omit a class, so the larger count covers the whole company.
  for (const { end, val, filed } of annual) {
    byPeriod.set(end, Math.max(val * splitAdjustment(filed, splits), byPeriod.get(end) ?? 0));
  }
  return { annual: byPeriod, quarterly: latest?.quarterly, outstanding: latest?.outstanding };
}

async function fetchLatestPeriodicFiling(cik: string, fallback: PeriodicFiling) {
  // Submissions supplies filing metadata even when usable XBRL facts arrive later.
  try {
    const { filings, sic } = await fetchSecJson<{ sic?: string; filings?: { recent?: SecRecentFilings } }>(
      `https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`,
      1
    );
    const recent = filings?.recent;
    if (!recent) return { filing: fallback, sic: Number(sic) || undefined };

    let latest: PeriodicFiling | undefined;
    for (const [index, form] of recent.form.entries()) {
      if (!/^(10-[KQ]|20-F|40-F)(\/A)?$/.test(form)) continue;
      const date = recent.filingDate[index];
      const periodEnd = recent.reportDate[index];
      const accessionNumber = recent.accessionNumber[index];
      if (!date || !periodEnd || !accessionNumber) continue;
      if (latest && (periodEnd < latest.periodEnd || (periodEnd === latest.periodEnd && date <= latest.date))) continue;
      latest = { type: periodicFilingType(form), date, periodEnd, accessionNumber };
    }
    const filing = latest && (
      latest.periodEnd > fallback.periodEnd ||
      (latest.periodEnd === fallback.periodEnd && latest.date >= fallback.date)
    ) ? latest : fallback;
    const index = recent.accessionNumber.indexOf(filing.accessionNumber);
    return { filing, sic: Number(sic) || undefined, primaryDocument: recent.primaryDocument?.[index] };
  } catch {
    return { filing: fallback };
  }
}

export function cleanCompanyName(raw: string): string {
  // Strip SEC state/country suffixes like "/DE/", "/ DE", "/ Ma", and trailing slashes
  let cleaned = raw
    .replace(/\s*\/[A-Za-z]{2,5}\/?$/i, "")
    .replace(/\/+$/g, "")
    .trim();

  // Fix mixed ALL-CAPS words (3+ uppercase letters) unless known acronym
  const ACRONYMS = new Set([
    "AMD", "ARM", "ASML", "AT&T", "BHP", "BILL", "CAE", "CBRE", "CDW", "CF",
    "CG", "CNH", "CRH", "CSX", "CVS", "DHR", "DTE", "EOG", "EPAM", "EQT",
    "ESAB", "FTI", "GAP", "GE", "GM", "GXO", "HCA", "HP", "IBM", "ICF",
    "IDXX", "IHG", "II", "IQV", "ITT", "JBL", "JBS", "JCI", "JLL", "JNJ",
    "JPM", "KB", "KBR", "KDP", "KKR", "KLA", "LKQ", "LPL", "LVMH", "LYB",
    "MGM", "MKS", "MPLX", "MSA", "MSC", "MSCI", "MTD", "NVIDIA", "NVR", "NXP", "OKTA", "ON",
    "PBF", "PG&E", "PTC", "PVH", "QGEN", "QXO", "RBC", "RELX", "RH", "RPM",
    "RTX", "S&P", "SAP", "SBA", "SEI", "SK", "SLB", "SM", "SS&C", "STERIS", "STM",
    "TC", "TD", "TE", "TFX", "TJX", "TKO", "TSMC", "UGI", "UPS", "US",
    "USA", "VF", "VFC", "WEC", "WEX", "WP", "WPP", "WRB", "XPO", "YUM",
    "ZTO", "LLC", "LP", "PLC", "SA", "NV", "SE", "AG",
  ]);

  cleaned = cleaned
    .split(/\s+/)
    .map((word) => {
      const bare = word.replace(/[^A-Za-z&]/g, "");
      if (bare.length >= 3 && bare === bare.toUpperCase() && !ACRONYMS.has(bare)) {
        return word.toLowerCase().replace(/(^|[\s-])[a-z]/g, (c) => c.toUpperCase());
      }
      return word;
    })
    .join(" ");

  return normalizeCompanyName(
    cleaned
      .replace(/^Amazon Com Inc\.?$/i, "Amazon.com, Inc.")
      .replace(/^Mcdonalds Corp\.?$/i, "McDonald's Corp.")
      .replace(/^Unitedhealth Group Inc\.?$/i, "UnitedHealth Group Inc.")
      .replace(/^Paypal Holdings,? Inc\.?$/i, "PayPal Holdings, Inc.")
      .replace(/^Mastercard Inc\.?$/i, "Mastercard Inc.")
      .replace(/^Jpmorgan Chase & Co\.?$/i, "JPMorgan Chase & Co.")
      .replace(/\bSab De Cv\b/gi, "S.A.B. de C.V.")
  );
}

export function normalizeShareCountToMillions(
  rawShares: number,
  ticker: string,
  decimals = 0,
  cik?: string,
  priceAsOf?: string | null,
): number {
  const ratio = ordinaryPerListedShare(ticker, cik, priceAsOf) ?? 1;
  // Zero marks an unreported count. Every reader treats it as missing.
  if (!Number.isFinite(rawShares) || rawShares <= 0) return 0;
  let millions: number;
  if (rawShares < 15_000) {
    // Already reported in millions (e.g. MCD 715.2)
    millions = rawShares;
  } else if (rawShares < 1_000_000) {
    // Reported in thousands (e.g. TEM 181,311)
    millions = rawShares / 1_000;
  } else {
    // Raw shares
    millions = rawShares / 1_000_000;
  }
  // Whole millions would distort the trend of a small count, so keep at least four significant digits.
  const listed = millions / ratio;
  return Math.max(10 ** -decimals, Number(listed.toFixed(Math.max(decimals, 3 - Math.floor(Math.log10(listed))))));
}

function daysBetween(start: string, end: string): number {
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (Number.isNaN(s) || Number.isNaN(e)) return 0;
  return (e - s) / DAY_MS;
}

const annualForms = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);

function extractAnnualSeries(
  facts: CompanyFactsResponse,
  tagCandidates: string[],
  unit: string,
  requireDuration = true,
  fxScale = 1,
  periodEnds?: ReadonlySet<string>,
): Map<string, XbrlFactUnit> {
  const gaap = facts.facts?.["us-gaap"];
  const ifrs = facts.facts?.["ifrs-full"];
  const dei = facts.facts?.["dei"];
  const merged = new Map<string, XbrlFactUnit & { priority: number }>();

  if (!gaap && !ifrs && !dei) return new Map();

  for (const [priority, tag] of tagCandidates.entries()) {
    if (periodEnds && merged.size === periodEnds.size) break;
    const entries =
      gaap?.[tag]?.units?.[unit] ??
      ifrs?.[tag]?.units?.[unit] ??
      dei?.[tag]?.units?.[unit] ??
      [];
    for (const e of entries) {
      if (!annualForms.has(e.form) || (periodEnds && !periodEnds.has(e.end))) continue;
      const existing = merged.get(e.end);
      if (existing && (existing.priority < priority || !(e.filed > existing.filed))) continue;

      if (requireDuration) {
        if (!e.start) continue;
        const days = daysBetween(e.start, e.end);
        if (days < 330 || days > 400) continue;
      }

      merged.set(e.end, { ...e, val: fxScale === 1 ? e.val : e.val * fxScale, priority });
    }
  }

  return merged;
}

function instantSeries(
  facts: CompanyFactsResponse,
  tagCandidates: string[],
  unit: string,
  fxScale = 1
): Map<string, XbrlFactUnit> {
  const byEnd = new Map<string, XbrlFactUnit>();
  for (const tag of tagCandidates) {
    const byTag = new Map<string, XbrlFactUnit>();
    for (const taxonomy of ["us-gaap", "ifrs-full", "dei"] as const) {
      for (const entry of facts.facts?.[taxonomy]?.[tag]?.units?.[unit] ?? []) {
        if (entry.start || !/^(10-[KQ]|20-F|40-F)(\/A)?$/.test(entry.form) ||
            !Number.isFinite(entry.val) || entry.val < 0) continue;
        if (byEnd.has(entry.end)) continue;
        const saved = byTag.get(entry.end);
        if (!saved || entry.filed > saved.filed) {
          byTag.set(entry.end, fxScale === 1 ? entry : { ...entry, val: entry.val * fxScale });
        }
      }
    }
    for (const [end, entry] of byTag) {
      byEnd.set(end, entry);
    }
  }
  return byEnd;
}

function balanceSheetByPeriod(
  facts: CompanyFactsResponse,
  currency = "USD",
  fxScale = 1
) {
  const series = (tags: string[]) => instantSeries(facts, tags, currency, fxScale);
  const combinedCash = series(["CashCashEquivalentsAndShortTermInvestments"]);
  const cash = series(["CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents"]);
  const investments = series([
    "MarketableSecuritiesCurrent",
    "ShortTermInvestments",
    "ShortTermInvestmentsAndMarketableSecurities",
    "DebtSecuritiesCurrent",
    "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
  ]);
  const allDebt = series(["DebtAndCapitalLeaseObligations", "Borrowings"]);
  const longTerm = series(["LongTermDebt"]);
  const noncurrent = series([
    "LongTermDebtNoncurrent",
    "LongTermDebtAndCapitalLeaseObligations",
    "ConvertibleDebtNoncurrent",
    "LongTermNotesPayable",
    "NoncurrentPortionOfNoncurrentBorrowings",
  ]);
  const due = series([
    "LongTermDebtCurrent",
    "ConvertibleDebtCurrent",
    "CurrentPortionOfNoncurrentBorrowings",
  ]);
  const borrowings = series(["ShortTermBorrowings", "ShorttermBorrowings", "CommercialPaper"]);
  const current = series(["DebtCurrent"]);
  const cashPeriods = [...combinedCash.keys(), ...cash.keys()];
  const periods = cashPeriods.length > 0 ? cashPeriods : [
    ...allDebt.keys(), ...longTerm.keys(), ...noncurrent.keys(),
    ...due.keys(), ...borrowings.keys(), ...current.keys(),
  ];

  return {
    latestPeriod: periods.sort().at(-1),
    at(end: string) {
      const cashOnly = cash.get(end)?.val;
      const cashAndInvestments = combinedCash.get(end)?.val ??
        (cashOnly === undefined ? null : cashOnly + (investments.get(end)?.val ?? 0));
      const totalLongTerm = longTerm.get(end)?.val;
      const noncurrentDebt = noncurrent.get(end)?.val;
      const maturities = due.get(end)?.val;
      const shortTerm = borrowings.get(end)?.val;
      const totalCurrent = current.get(end)?.val;
      const currentDebt = Math.max(totalCurrent ?? 0, (maturities ?? 0) + (shortTerm ?? 0));
      const debt = allDebt.get(end)?.val ?? (totalLongTerm !== undefined
        ? totalLongTerm + Math.max(shortTerm ?? 0, currentDebt - (maturities ?? currentDebt))
        : noncurrentDebt !== undefined || totalCurrent !== undefined || maturities !== undefined || shortTerm !== undefined
          ? (noncurrentDebt ?? 0) + currentDebt
          : null);
      return {
        cashAndEquiv: cashAndInvestments === null ? null : Math.round(cashAndInvestments / 1e6),
        totalDebt: debt === null ? null : Math.round(debt / 1e6),
      };
    },
  };
}

interface YtdWindow {
  start: string;
  end: string;
  priorStart: string;
  priorEnd: string;
}

interface YtdPair {
  window: YtdWindow;
  currentVal: number;
  priorVal: number;
  filing: PeriodicFiling;
}

/** TTM uses the latest FY plus the difference between matching YTD windows. */
function extract10QYtdPair(
  facts: CompanyFactsResponse,
  tagCandidates: string[],
  latestFyEnd: string,
  window?: YtdWindow
): YtdPair | null {
  const gaap = facts.facts?.["us-gaap"];
  if (!gaap) return null;

  let best: YtdPair | null = null;
  for (const tag of tagCandidates) {
    const entries = gaap[tag]?.units?.USD;
    if (!entries?.length) continue;

    const candidates = entries.filter((fact): fact is XbrlFactUnit & { start: string } => {
      if (!fact.start || (fact.form !== "10-Q" && fact.form !== "10-Q/A")) return false;
      if (window) return fact.start === window.start && fact.end === window.end;
      if (daysBetween(latestFyEnd, fact.start) !== 1) return false;
      const span = daysBetween(fact.start, fact.end);
      return span >= 70 && span <= 300;
    }).sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed));
    for (const current of candidates) {
      if (best && current.end <= best.window.end) break;
      const span = window ? 0 : daysBetween(current.start, current.end);
      let prior: XbrlFactUnit | undefined;
      for (const fact of entries) {
        if (!fact.start) continue;
        if (window) {
          if (fact.start !== window.priorStart || fact.end !== window.priorEnd) continue;
        } else {
          const endDelta = daysBetween(fact.end, current.end);
          if (endDelta < 345 || endDelta > 385 || Math.abs(daysBetween(fact.start, fact.end) - span) > 15) continue;
        }
        const accessionPreference = Number(fact.accn === current.accn) - Number(prior?.accn === current.accn);
        if (!prior || accessionPreference > 0 || (accessionPreference === 0 && fact.filed.localeCompare(prior.filed) > 0)) {
          prior = fact;
        }
      }
      if (!prior?.start) {
        if (window) break; // All current candidates require the same prior dates.
        continue;
      }

      best = {
        window: { start: current.start, end: current.end, priorStart: prior.start, priorEnd: prior.end },
        currentVal: current.val,
        priorVal: prior.val,
        filing: { type: "10-Q", date: current.filed, periodEnd: current.end, accessionNumber: current.accn },
      };
      break;
    }
    if (best && window) break;
  }

  return best;
}

const EXCLUDED_FINANCIAL_ENTITY_RE =
  /\b(bancorp|bancshares|bank|banking|insurance|insurer|reit|realty|property trust|properties|jpmorgan|citigroup|wells fargo|goldman sachs|morgan stanley|chubb|allstate|travelers|metlife|prudential|aflac|progressive corp|berkshire hathaway|keycorp|cme group|brookfield|vici|public storage|prologis|equinix|digital realty|simon property|american tower|crown castle|welltower|extra space|avalonbay|equity residential|blackrock|blackstone|kkr|apollo|charles schwab|capital one|discover financial|us bancorp|pnc financial|truist|state street|northern trust|regions financial|fifth third|huntington|m&t bank|citizens financial|synchrony|ally financial|hartford|arch capital|markel|cincinnati financial|principal financial|lincoln national|loews|marsh & mclennan|aon|arthur j|brown & brown|willis towers)\b/i;

function buildAutoTagline(
  /** Null where operating cash flow does not describe the business, such as banks. */
  trueFcfMargin: number | null,
  sbcPctRevenue: number,
  dilutionCagr: number | null
): string {
  const shareTrend = dilutionCagr ?? 0;
  if (trueFcfMargin === null) {
    if (shareTrend < -1.5) return `Consistent buybacks shrinking diluted shares ${shareTrend.toFixed(1)}%/yr`;
    return `Built from SEC filings${dilutionCagr === null ? "" : `, with a ${shareTrend >= 0 ? "+" : ""}${shareTrend.toFixed(1)}%/yr share count trend`}`;
  }
  if (shareTrend < -1.5 && trueFcfMargin >= 15) {
    return `High-margin cash generator (${trueFcfMargin.toFixed(1)}% FCF margin) shrinking share count ${shareTrend.toFixed(1)}%/yr`;
  }
  if (trueFcfMargin >= 25) {
    return `Elite ${trueFcfMargin.toFixed(1)}% real cash margin backed by SEC EDGAR filings`;
  }
  if (trueFcfMargin < 0 && sbcPctRevenue > 15) {
    return `Headline cash flow turns negative after ${sbcPctRevenue.toFixed(1)}% stock-based compensation`;
  }
  if (shareTrend > 2.5) {
    return `Diluted share count expanding +${shareTrend.toFixed(1)}%/yr. Growth must outrun dilution`;
  }
  if (shareTrend < -1.5) {
    return `Consistent buybacks shrinking diluted shares ${shareTrend.toFixed(1)}%/yr`;
  }
  return `SEC-verified ${trueFcfMargin.toFixed(1)}% real FCF margin${dilutionCagr === null ? "" : ` and ${shareTrend >= 0 ? "+" : ""}${shareTrend.toFixed(1)}%/yr share count trend`}`;
}

function generateDeterministicDiffs(
  company: Omit<CompanySnapshot, "filingDiffs">,
  financialFiling: PeriodicFiling
): FilingDiffItem[] {
  const series = computeAnnualMetrics(company.annuals);
  const latest = series[series.length - 1];
  const prev = series.length >= 2 ? series[series.length - 2] : null;
  const shareTrend = measureShareTrend(company.annuals);
  const dilutionCagr = shareTrend?.annualizedPct ?? 0;
  const fcfBurden = latest.sbcPctReportedFcf;

  const sbcMateriality: FilingDiffItem["materiality"] =
    (fcfBurden ?? 0) >= 35 || latest.trueFcf < 0
      ? "High"
      : (fcfBurden ?? 0) >= 15
        ? "Medium"
        : "Watch";

  const capAllocMateriality: FilingDiffItem["materiality"] =
    Math.abs(dilutionCagr) >= 2.0 ? "High" : "Watch";

  return [
    {
      id: `${company.ticker.toLowerCase()}-xbrl-sbc`,
      filingType: financialFiling.type,
      filingDate: financialFiling.date,
      accessionNumber: financialFiling.accessionNumber,
      section: "XBRL Cash Flow Statement: SBC Reconciliation",
      category: "Executive Comp",
      materiality: sbcMateriality,
      headline:
        fcfBurden === null
          ? `SBC was ${latest.sbcPctRevenue.toFixed(1)}% of revenue during a period of nonpositive Reported FCF`
          : `SBC consumed ${fcfBurden.toFixed(1)}% of Reported FCF (${latest.sbcPctRevenue.toFixed(1)}% of revenue)`,
      summary: `In ${latest.fiscalYear}, ${company.name} generated $${(latest.reportedFcf / 1000).toFixed(2)}B in Reported FCF against $${(latest.sbc / 1000).toFixed(2)}B in Stock-Based Compensation, yielding $${(latest.trueFcf / 1000).toFixed(2)}B in True FCF (${latest.trueFcfMargin.toFixed(1)}% margin).`,
      priorExcerpt: prev
        ? `${prev.fiscalYear} SEC filing: Reported FCF $${(prev.reportedFcf / 1000).toFixed(2)}B | SBC $${(prev.sbc / 1000).toFixed(2)}B (${prev.sbcPctRevenue.toFixed(1)}% of rev) | True FCF $${(prev.trueFcf / 1000).toFixed(2)}B.`
        : "Prior fiscal year baseline unavailable in XBRL window.",
      currentExcerpt: `${latest.fiscalYear} SEC ${financialFiling.type}: Reported FCF $${(latest.reportedFcf / 1000).toFixed(2)}B | SBC $${(latest.sbc / 1000).toFixed(2)}B (${latest.sbcPctRevenue.toFixed(1)}% of rev) | True FCF $${(latest.trueFcf / 1000).toFixed(2)}B.`,
      signalNote:
        latest.sbcPctRevenue > 12
          ? "High SBC intensity materially widens the gap between headline FCF and owner earnings."
          : "Disciplined SBC load keeps True FCF closely aligned with reported cash flow.",
    },
    ...(shareTrend ? [{
      id: `${company.ticker.toLowerCase()}-xbrl-dilution`,
      filingType: financialFiling.type,
      filingDate: financialFiling.date,
      accessionNumber: financialFiling.accessionNumber,
      section: "XBRL Equity & Cash Flow: Dilution vs. Buybacks",
      category: "Capital Allocation",
      materiality: capAllocMateriality,
      headline:
        dilutionCagr < -0.5
          ? `Share count shrank ${Math.abs(dilutionCagr).toFixed(1)}%/yr over four fiscal years`
          : dilutionCagr > 0.8
            ? `Diluted shares expanded +${dilutionCagr.toFixed(1)}%/yr despite cash generation`
            : `Diluted share count held flat (${dilutionCagr >= 0 ? "+" : ""}${dilutionCagr.toFixed(1)}%/yr)`,
      summary: `Weighted-average diluted shares moved from ${shareTrend.first.dilutedShares.toLocaleString()}M in ${shareTrend.first.fiscalYear} to ${latest.dilutedShares.toLocaleString()}M in ${latest.fiscalYear}, with $${(latest.buybacks / 1000).toFixed(2)}B deployed into share repurchases in the latest fiscal year.`,
      priorExcerpt: `${shareTrend.first.fiscalYear} SEC filing: ${shareTrend.first.dilutedShares.toLocaleString()}M diluted shares | CapEx $${(shareTrend.first.capex / 1000).toFixed(2)}B.`,
      currentExcerpt: `${latest.fiscalYear} 10-K: ${latest.dilutedShares.toLocaleString()}M diluted shares | CapEx $${(latest.capex / 1000).toFixed(2)}B | Buybacks $${(latest.buybacks / 1000).toFixed(2)}B.`,
      signalNote:
        dilutionCagr < -0.5
          ? "Net share retirement provides a durable per-share FCF compounding tailwind."
          : dilutionCagr > 1.5
            ? "Persistent net dilution acts as a recurring tax on per-share intrinsic value."
            : "Buybacks roughly neutralize ongoing employee equity issuance.",
    } satisfies FilingDiffItem] : []),
  ];
}

export function selectCoverageCandidates(
  directory: SecDirectoryResponse["data"],
  limit: number,
  existingTickers: string[] = []
): DirectoryCandidate[] {
  const byTicker = new Map<string, DirectoryCandidate>();
  const covered = new Set(existingTickers);
  const priority = new Set(PRIORITY_TICKERS);

  for (const [cikNum, rawName, rawTicker, rawExch] of directory) {
    if (!rawTicker || !rawExch) continue;
    if (rawExch !== "Nasdaq" && rawExch !== "NYSE") continue;
    // Normalize SEC hyphenated share classes (e.g. BRK-B -> BRK.B) to match Amber tickers.
    const ticker = rawTicker.toUpperCase().replace(/^([A-Z][A-Z0-9]{0,4})-([A-Z])$/, "$1.$2");
    if (!/^[A-Z][A-Z0-9]{0,4}(\.[A-Z])?$/.test(ticker) || byTicker.has(ticker)) continue;
    if (
      /\b(?:ETF|acquisition corp(?:oration)?|special purpose acquisition)\b/i.test(rawName) ||
      // Name screening applies to non-priority new coverage only.
      (!covered.has(ticker) && !priority.has(ticker) && EXCLUDED_FINANCIAL_ENTITY_RE.test(rawName))
    ) {
      continue;
    }

    const candidate: DirectoryCandidate = {
      ticker,
      cik: String(cikNum).padStart(10, "0"),
      name: cleanCompanyName(rawName),
      exchange: rawExch === "NYSE" ? "NYSE" : "NASDAQ",
    };
    byTicker.set(ticker, candidate);
  }

  const selected: DirectoryCandidate[] = [];
  const seenIssuers = new Set<string>();
  for (const ticker of [...PRIORITY_TICKERS, ...existingTickers, ...byTicker.keys()]) {
    if (selected.length >= limit) break;
    const candidate = byTicker.get(ticker);
    if (!candidate || seenIssuers.has(candidate.cik)) continue;
    // The directory places the ordinary listing before its same-issuer units and warrants.
    selected.push(candidate);
    seenIssuers.add(candidate.cik);
  }

  return selected;
}

export function extractSingleQuarterMap(
  facts: CompanyFactsResponse,
  tags: string[],
  unit: string,
  fxScale = 1
): Map<string, number> {
  const quarters = new Map<string, number>();
  const gaap = facts.facts?.["us-gaap"];
  const ifrs = facts.facts?.["ifrs-full"];
  if (!gaap && !ifrs) return quarters;

  for (const tag of tags) {
    const entries = gaap?.[tag]?.units?.[unit] ?? ifrs?.[tag]?.units?.[unit] ?? [];
    const standalone = new Map<string, XbrlFactUnit>();
    const byStart = new Map<string, Map<string, XbrlFactUnit>>();

    for (const entry of entries) {
      if (!entry.start || !Number.isFinite(entry.val)) continue;
      const days = daysBetween(entry.start, entry.end);
      const isQuarterlyFiling = /^10-Q(\/A)?$/.test(entry.form);
      const isFullYear = /^10-K(\/A)?$/.test(entry.form) && days >= 330 && days <= 400;
      if (!isFullYear && !(isQuarterlyFiling && days >= 70 && days <= 300)) continue;

      if (days <= 110) {
        const previous = standalone.get(entry.end);
        if (!previous || entry.filed > previous.filed) standalone.set(entry.end, entry);
      }

      // A YTD share count is a weighted average. Subtracting two averages
      // does not give a standalone quarter's diluted share count.
      if (unit === "shares") continue;
      const byEnd = byStart.get(entry.start) ?? new Map<string, XbrlFactUnit>();
      const previous = byEnd.get(entry.end);
      if (!previous || entry.filed > previous.filed) byEnd.set(entry.end, entry);
      byStart.set(entry.start, byEnd);
    }

    const forTag = new Map([...standalone].map(([end, entry]) => [end, entry.val]));
    for (const byEnd of byStart.values()) {
      const periods = [...byEnd.values()].sort((a, b) => a.end.localeCompare(b.end));
      for (let i = 1; i < periods.length; i++) {
        const previous = periods[i - 1];
        const current = periods[i];
        if (forTag.has(current.end)) continue;
        const quarterDays = daysBetween(previous.end, current.end);
        if (quarterDays >= 65 && quarterDays <= 115) {
          forTag.set(current.end, current.val - previous.val);
        }
      }
    }

    // Tags are ordered by preference. An alternate tag can fill a gap.
    for (const [end, value] of forTag) {
      if (!quarters.has(end)) quarters.set(end, value * fxScale);
    }
  }

  return quarters;
}

/** A 52/53-week period can end in the first days of the next month. Label it by the month it covers. */
function nominalPeriodEnd(isoEnd: string): string {
  return new Date(Date.parse(isoEnd) - 7 * 86_400_000).toISOString().slice(0, 10);
}

function formatQuarterLabel(isoEnd: string): string {
  const nominalEnd = nominalPeriodEnd(isoEnd);
  const yr = nominalEnd.slice(2, 4);
  const mo = Number(nominalEnd.slice(5, 7));
  const q = Math.min(4, Math.max(1, Math.ceil(mo / 3)));
  return `${yr}Q${q}`;
}

function extractQuarterlySeries(
  facts: CompanyFactsResponse,
  fallbackShares: number,
  ticker: string,
  currency = "USD",
  fxScale = 1,
  cik?: string,
  priceAsOf?: string | null,
): AnnualFinancials[] {
  const revMap = extractSingleQuarterMap(facts, REVENUE_TAGS, currency, fxScale);
  if (revMap.size < 4) return [];

  const ocfMap = extractSingleQuarterMap(facts, OPERATING_CASH_FLOW_TAGS, currency, fxScale);
  const endDates = [...revMap.keys()]
    .filter((d) => (revMap.get(d) ?? 0) > 0 && ocfMap.has(d))
    .sort()
    .slice(-8);

  if (endDates.length < 4) return [];

  const capexMap = extractSingleQuarterMap(facts, CAPEX_TAGS, currency, fxScale);
  const sbcMap = extractSingleQuarterMap(facts, SBC_TAGS, currency, fxScale);
  const buybackMap = extractSingleQuarterMap(facts, BUYBACK_TAGS, currency, fxScale);
  const shareMap = extractSingleQuarterMap(
    facts,
    ["WeightedAverageNumberOfDilutedSharesOutstanding"],
    "shares"
  );

  const rawQuarters: AnnualFinancials[] = endDates.map((d) => ({
    fiscalYear: formatQuarterLabel(d),
    periodEndDate: d,
    revenue: Math.round((revMap.get(d) ?? 0) / 1e6),
    operatingCashFlow: Math.round((ocfMap.get(d) ?? 0) / 1e6),
    capex: Math.round(Math.abs(capexMap.get(d) ?? 0) / 1e6),
    sbc: Math.round(Math.abs(sbcMap.get(d) ?? 0) / 1e6),
    buybacks: Math.round(Math.abs(buybackMap.get(d) ?? 0) / 1e6),
    dilutedShares: shareMap.has(d)
      ? normalizeShareCountToMillions(shareMap.get(d) ?? 0, ticker, 0, cik, priceAsOf)
      : fallbackShares,
  }));

  return rawQuarters;
}

export function hasNewCoverageInputs(snapshot: EdgarSnapshot, now = Date.now()): boolean {
  const latestAnnual = snapshot.annuals.findLast((row) => row.fiscalYear !== "TTM");
  const sic = snapshot.sic;
  if (!sic) return false;
  if (snapshot.edgarFallback || !latestAnnual?.periodEndDate) return false;
  const age = now - Date.parse(latestAnnual.periodEndDate);
  if (age < 0 || age > 550 * DAY_MS || (snapshot.marketCapShares ?? 0) <= 0) return false;

  // Financials, insurers, and REITs rely on book equity + net income rather than industrial CapEx.
  if (sic >= 6000 && sic < 6800) {
    return (
      typeof latestAnnual.stockholdersEquity === "number" &&
      latestAnnual.stockholdersEquity > 0 &&
      typeof latestAnnual.netIncome === "number"
    );
  }

  // Crude oil & gas E&P producers require positive OCF and identifiable E&P capital spending.
  if (sic === 1311) {
    return (
      snapshot.cashAndEquiv > 0 &&
      latestAnnual.capex > 0 &&
      latestAnnual.operatingCashFlow > 0
    );
  }

  return snapshot.cashAndEquiv > 0 && latestAnnual.capex > 0;
}

/** Share of consolidated equity held outside the listed company, such as partnership units paired with a voting class. */
function outsideOwnership(facts: CompanyFactsResponse): number {
  const latest = (tag: string) => [...instantSeries(facts, [tag], "USD").values()].sort((a, b) => b.end.localeCompare(a.end))[0];
  const total = latest("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest");
  const parent = latest("StockholdersEquity");
  if (!total || !parent || total.end !== parent.end || total.val <= 0) return 0;
  return Math.max(0, 1 - parent.val / total.val);
}

export async function ingestCandidate(
  candidate: DirectoryCandidate,
  curatedMap: Map<string, CompanySnapshot>,
  existingMap: Map<string, EdgarSnapshot>,
  fxRates: FxRateMap = DEFAULT_USD_PER_UNIT
): Promise<EdgarSnapshot | null> {
  const curated = curatedMap.get(candidate.ticker);
  const existing = existingMap.get(candidate.ticker);
  // A date belongs to the carried quote, and must not be borrowed from a different snapshot.
  const priceAsOf = existing?.priceAsOf ?? undefined;

  try {
    const facts = await fetchCompanyFacts(candidate.cik);
    const supplements = FILING_SUPPLEMENTS[candidate.cik.padStart(10, "0")];
    const taxonomies = [facts.facts?.["us-gaap"], facts.facts?.["ifrs-full"], facts.facts?.dei];
    restateShareFacts(taxonomies, findRestatedSplits(taxonomies));
    const reportingCurrency = detectReportingCurrency(facts, REVENUE_TAGS);
    const fxScale = getUsdConversionRate(reportingCurrency, fxRates);

    const revMap = extractAnnualSeries(facts, REVENUE_TAGS, reportingCurrency, true, fxScale);
    const ocfMap = extractAnnualSeries(facts, OPERATING_CASH_FLOW_TAGS, reportingCurrency, true, fxScale);
    const latestEndByYear = new Map(
      [...revMap.keys()].filter((end) => ocfMap.has(end)).sort()
        .map((end) => [nominalPeriodEnd(end).slice(0, 4), end])
    );
    const periods = [...latestEndByYear.values()].slice(-5);
    if (periods.length < 3) return fallbackSnapshot(existing, curated);
    const latestAnnualEnd = periods[periods.length - 1];
    const latestMeta = revMap.get(latestAnnualEnd)!;
    if (latestMeta.end < "2023-01-01") return fallbackSnapshot(existing, curated);

    const periodEnds = new Set(periods);
    const annualSeries = (tags: string[], requireDuration = true) =>
      extractAnnualSeries(facts, tags, reportingCurrency, requireDuration, fxScale, periodEnds);
    const capexMap = annualSeries(CAPEX_TAGS);
    const sbcMap = annualSeries(SBC_TAGS);
    const buybackMap = annualSeries(BUYBACK_TAGS);
    const sharesMap = extractAnnualSeries(
      facts,
      [
        "WeightedAverageNumberOfDilutedSharesOutstanding",
        "WeightedAverageNumberOfShareOutstandingBasicAndDiluted",
        "AdjustedWeightedAverageShares",
        "WeightedAverageShares",
        "WeightedAverageLimitedPartnershipUnitsOutstandingDiluted",
        "WeightedAverageNumberOfLimitedPartnershipAndGeneralPartnershipUnitOutstandingBasicAndDiluted",
        "WeightedAverageLimitedPartnershipUnitsOutstanding",
      ],
      "shares", true, 1, periodEnds
    );
    const instantSharesAnnualMap = extractAnnualSeries(
      facts,
      [
        "CommonStockSharesOutstanding",
        "EntityCommonStockSharesOutstanding",
        "NumberOfSharesOutstanding",
        "NumberOfSharesIssued",
        "LimitedPartnersCapitalAccountUnitsOutstanding",
      ],
      "shares", false, 1, periodEnds
    );
    const GROSS_PROFIT_TAGS = ["GrossProfit"];
    const COST_OF_REVENUE_TAGS = [
      "CostOfGoodsAndServicesSold",
      "CostOfRevenue",
      "CostOfGoodsSold",
      "CostOfGoodsAndServiceExcludingDepreciationDepletionAndAmortization",
      "CostOfGoodsAndServicesExcludingDepreciationDepletionAndAmortization",
      "CostOfServices",
      "CostOfProducts",
      "DirectOperatingCosts",
      "CostOfSales",
    ];
    const RD_TAGS = [
      "ResearchAndDevelopmentExpense",
      "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost",
      "ResearchAndDevelopmentExpenseSoftwareExcludingAcquiredInProcessCost",
      "TechnologyAndContentExpense",
    ];
    const SGA_TAGS = [
      "SellingGeneralAndAdministrativeExpense",
      "GeneralAndAdministrativeExpense",
      "SellingAndMarketingExpense",
    ];
    const OPERATING_INCOME_TAGS = [
      "OperatingIncomeLoss",
      "ProfitLossFromOperatingActivities",
    ];
    const NET_INCOME_TAGS = [
      "NetIncomeLoss",
      "ProfitLoss",
      "NetIncomeLossAvailableToCommonStockholdersBasic",
    ];
    const EQUITY_TAGS = [
      "StockholdersEquity",
      "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
      "EquityAttributableToOwnersOfParent",
      "Equity",
    ];
    const DA_TAGS = [
      "DepreciationDepletionAndAmortization",
      "DepreciationAndAmortization",
      "RealEstateDepreciationAndAmortization",
      "DepreciationAmortizationAndAccretionNet",
      "Depreciation",
    ];
    const GOODWILL_TAGS = ["Goodwill"];
    const INTANGIBLES_EXCL_GOODWILL_TAGS = [
      "IntangibleAssetsNetExcludingGoodwill",
      "FiniteLivedIntangibleAssetsNet",
    ];
    const GOODWILL_AND_INTANGIBLES_TAGS = ["GoodwillAndIntangibleAssetsNet", "IntangibleAssetsNetIncludingGoodwill"];

    const grossProfitMap = annualSeries(GROSS_PROFIT_TAGS);
    const costOfRevMap = annualSeries(COST_OF_REVENUE_TAGS);
    const rdMap = annualSeries(RD_TAGS);
    const sgaMap = annualSeries(SGA_TAGS);
    const opIncMap = annualSeries(OPERATING_INCOME_TAGS);
    const netIncMap = annualSeries(NET_INCOME_TAGS);
    const equityMap = annualSeries(EQUITY_TAGS, false);
    const daMap = annualSeries(DA_TAGS);
    const dividendMap = annualSeries(DIVIDEND_TAGS);
    const preferredDividendMap = annualSeries(PREFERRED_DIVIDEND_TAGS);
    const preferredAt = (end: string) => {
      const value = preferredEquityAt({ ...facts.facts?.["ifrs-full"], ...facts.facts?.["us-gaap"] }, reportingCurrency, end);
      return value === null ? null : Math.round(value * fxScale / 1e6);
    };
    const goodwillMap = annualSeries(GOODWILL_TAGS, false);
    const intangiblesMap = annualSeries(INTANGIBLES_EXCL_GOODWILL_TAGS, false);
    const goodwillAndIntangiblesMap = annualSeries(GOODWILL_AND_INTANGIBLES_TAGS, false);
    const balanceSheet = balanceSheetByPeriod(facts, reportingCurrency, fxScale);
    const reportedShares = instantSeries(
      facts,
      ordinaryPerListedShare(candidate.ticker, candidate.cik)
        ? ["CommonStockSharesOutstanding", "NumberOfSharesOutstanding", "NumberOfSharesIssued"]
        : ["EntityCommonStockSharesOutstanding", "CommonStockSharesOutstanding", "NumberOfSharesOutstanding", "NumberOfSharesIssued"],
      "shares"
    );
    // The cover page is dated a few weeks after the fiscal year it reports.
    const coverCounts = instantSeries(facts, ["EntityCommonStockSharesOutstanding"], "shares");
    const coverAfter = (end: string) => [...coverCounts.values()]
      .filter((entry) => entry.val > 0 && entry.end > end && daysBetween(end, entry.end) <= 120)
      .sort((a, b) => a.end.localeCompare(b.end))[0]?.val;
    const missingSharePeriods = periods.filter((end) =>
      !sharesMap.has(end) && !instantSharesAnnualMap.has(end) && !coverAfter(end) && !supplements?.[end]?.dilutedShares);
    const latestCover = [...reportedShares.values()]
      .filter((entry) => entry.end >= latestAnnualEnd && entry.val > 0)
      .sort((a, b) => b.end.localeCompare(a.end))[0];
    const classShares = missingSharePeriods.length || !latestCover
      ? await readClassShareCounts(candidate.cik, missingSharePeriods) : undefined;
    const coverTotal = classShares?.outstanding;
    const companyDiluted = [...sharesMap.values()].sort((a, b) => b.end.localeCompare(a.end))[0]?.val;
    const latestDiluted = facts.facts?.["us-gaap"]?.WeightedAverageNumberOfDilutedSharesOutstanding?.units?.shares
      ?.reduce<XbrlFactUnit | undefined>((latest, entry) => !latest || entry.end > latest.end ? entry : latest, undefined)?.val ?? companyDiluted;
    // A second class can carry votes without a claim on earnings, and a cover can count shares the issuer holds.
    // Accept a total well above the company's own diluted average only when outside owners hold a matching stake.
    const unexplained = coverTotal && latestDiluted ? 1 - latestDiluted / coverTotal.shares : 0;
    const classCover = coverTotal && coverTotal.asOf >= latestAnnualEnd &&
      (unexplained <= 0.05 || outsideOwnership(facts) >= unexplained / 2)
      ? { end: coverTotal.asOf, val: coverTotal.shares } : undefined;
    const latestReportedShares = classCover && (!latestCover || classCover.end >= latestCover.end) ? classCover : latestCover;
    const latestDilutedShares = facts.facts?.["us-gaap"]?.WeightedAverageNumberOfDilutedSharesOutstanding?.units?.shares
      ?.filter((entry) => (entry.form === "10-Q" || entry.form === "10-K") &&
        entry.end >= latestAnnualEnd && entry.val > 0)
      .sort((a, b) => b.end.localeCompare(a.end) ||
        daysBetween(a.start ?? a.end, a.end) - daysBetween(b.start ?? b.end, b.end) ||
        b.filed.localeCompare(a.filed))[0];
    const latestShares = latestDilutedShares?.val ?? latestReportedShares?.val ?? 0;

    const annuals: AnnualFinancials[] = periods.map((end) => {
      const supplement = supplements?.[end];
      const rev = supplement?.revenue ?? (revMap.get(end)?.val ?? 0) / 1e6;
      const ocf = (ocfMap.get(end)?.val ?? 0) / 1e6;
      const capex = supplement?.capex ?? Math.abs(capexMap.get(end)?.val ?? 0) / 1e6;
      const sbc = Math.abs(sbcMap.get(end)?.val ?? 0) / 1e6;
      const buybacks = Math.abs(buybackMap.get(end)?.val ?? 0) / 1e6;
      const rawShares =
        sharesMap.get(end)?.val ??
        instantSharesAnnualMap.get(end)?.val ??
        coverAfter(end) ??
        classShares?.annual.get(end) ??
        0;

      const rawGpVal = grossProfitMap.get(end)?.val;
      const corVal = costOfRevMap.get(end)?.val;
      const gpVal =
        rawGpVal !== undefined
          ? rawGpVal
          : corVal !== undefined && revMap.get(end)?.val !== undefined
            ? revMap.get(end)!.val - Math.abs(corVal)
            : undefined;
      const rdVal = rdMap.get(end)?.val;
      const sgaVal = sgaMap.get(end)?.val;
      const opVal = opIncMap.get(end)?.val;
      const niVal = netIncMap.get(end)?.val;
      const eqVal = equityMap.get(end)?.val;
      const daVal = daMap.get(end)?.val;
      const divVal = dividendMap.get(end)?.val;
      const gwVal = goodwillMap.get(end)?.val;
      const intangVal = intangiblesMap.get(end)?.val;
      const combinedGwVal = goodwillAndIntangiblesMap.get(end)?.val;
      const verifiedIntangibles = verifiedOtherIntangibles(candidate.cik, end, gwVal);
      const preferredEquity = preferredAt(end);
      const preferredDividend = preferredDividendMap.get(end)?.val;
      const goodwillIntangiblesVal =
        verifiedIntangibles !== undefined
          ? verifiedIntangibles === null ? undefined : gwVal! + verifiedIntangibles
          : gwVal !== undefined || intangVal !== undefined
          ? Math.max(0, gwVal ?? 0) + Math.max(0, intangVal ?? 0)
          : combinedGwVal !== undefined
            ? Math.max(0, combinedGwVal)
            : undefined;
      const balance = balanceSheet.at(end);
      return {
        fiscalYear: `FY${nominalPeriodEnd(end).slice(2, 4)}`,
        revenue: Math.round(rev),
        operatingCashFlow: Math.round(ocf),
        capex: Math.round(capex),
        sbc: Math.round(sbc),
        buybacks: Math.round(buybacks),
        dilutedShares: supplement?.dilutedShares ?? normalizeShareCountToMillions(rawShares, candidate.ticker, 0, candidate.cik, priceAsOf),
        grossProfit: gpVal !== undefined ? Math.round(gpVal / 1e6) : null,
        rdExpense: rdVal !== undefined ? Math.round(Math.abs(rdVal) / 1e6) : null,
        sgaExpense: sgaVal !== undefined ? Math.round(Math.abs(sgaVal) / 1e6) : null,
        operatingIncome: opVal !== undefined ? Math.round(opVal / 1e6) : null,
        netIncome: niVal !== undefined ? Math.round(niVal / 1e6) : null,
        stockholdersEquity: eqVal !== undefined ? Math.round(eqVal / 1e6) : null,
        depreciationAmortization: daVal !== undefined ? Math.round(Math.abs(daVal) / 1e6) : null,
        goodwillIntangibles:
          goodwillIntangiblesVal !== undefined ? Math.round(goodwillIntangiblesVal / 1e6) : null,
        preferredEquity,
        preferredDividends: preferredEquity === 0 ? 0
          : preferredDividend !== undefined ? Math.round(Math.abs(preferredDividend) / 1e6) : null,
        dividendsPaid: divVal !== undefined ? Math.round(Math.abs(divVal) / 1e6) : null,
        periodEndDate: end,
        cashAndEquiv: supplement?.cashAndEquiv ?? balance.cashAndEquiv,
        totalDebt: supplement?.totalDebt ?? balance.totalDebt,
      };
    });

    // Some filings tag a count in thousands as if it were single shares, or the reverse.
    for (let i = annuals.length - 2; i >= 0; i--) {
      const row = annuals[i];
      const scale = [1000, 1 / 1000].find((factor) =>
        Math.abs(row.dilutedShares * factor / annuals[i + 1].dilutedShares - 1) < 0.25);
      if (scale) row.dilutedShares *= scale;
    }

    const latestAnnual = annuals[annuals.length - 1];
    if (latestAnnual.revenue <= 0) return fallbackSnapshot(existing, curated);

    let financialFiling: PeriodicFiling = {
      type: periodicFilingType(latestMeta.form),
      date: latestMeta.filed,
      periodEnd: latestMeta.end,
      accessionNumber: latestMeta.accn,
    };

    const revQ = extract10QYtdPair(facts, REVENUE_TAGS, latestMeta.end);

    if (revQ) {
      const getQuarterPair = (tags: string[]) =>
        extract10QYtdPair(facts, tags, latestMeta.end, revQ.window);
      const ocfQ = getQuarterPair(OPERATING_CASH_FLOW_TAGS);
      const ttmRev = Math.round(
        latestAnnual.revenue + (revQ.currentVal - revQ.priorVal) / 1e6
      );

      if (ttmRev > 0 && ocfQ) {
        const capexQ = getQuarterPair(CAPEX_TAGS);
        const sbcQ = getQuarterPair(SBC_TAGS);
        const buybackQ = getQuarterPair(BUYBACK_TAGS);
        const dividendQ = getQuarterPair(DIVIDEND_TAGS);
        const ttmOcf = Math.round(
          latestAnnual.operatingCashFlow + (ocfQ.currentVal - ocfQ.priorVal) / 1e6
        );
        // Keep the annual baseline when a cost has no matching YTD comparison.
        const ttmCapex = Math.max(
          0,
          Math.round(
            latestAnnual.capex +
              (capexQ ? (Math.abs(capexQ.currentVal) - Math.abs(capexQ.priorVal)) / 1e6 : 0)
          )
        );
        const ttmSbc = Math.max(
          0,
          Math.round(
            latestAnnual.sbc +
              (sbcQ ? (Math.abs(sbcQ.currentVal) - Math.abs(sbcQ.priorVal)) / 1e6 : 0)
          )
        );
        const ttmBuybacks = Math.max(
          0,
          Math.round(
            latestAnnual.buybacks +
              (buybackQ
                ? (Math.abs(buybackQ.currentVal) - Math.abs(buybackQ.priorVal)) / 1e6
                : 0)
          )
        );

        const ttmDividends =
          latestAnnual.dividendsPaid != null
            ? Math.max(
                0,
                Math.round(
                  latestAnnual.dividendsPaid +
                    (dividendQ
                      ? (Math.abs(dividendQ.currentVal) - Math.abs(dividendQ.priorVal)) / 1e6
                      : 0)
                )
              )
            : dividendQ
              ? Math.max(0, Math.round(Math.abs(dividendQ.currentVal) / 1e6))
              : null;

        const gpQ = latestAnnual.grossProfit != null ? getQuarterPair(GROSS_PROFIT_TAGS) : null;
        const corQ = latestAnnual.grossProfit != null && !gpQ ? getQuarterPair(COST_OF_REVENUE_TAGS) : null;
        const opIncQ = getQuarterPair(OPERATING_INCOME_TAGS);
        const netIncQ = getQuarterPair(NET_INCOME_TAGS);
        const rdQ = getQuarterPair(RD_TAGS);
        const sgaQ = getQuarterPair(SGA_TAGS);

        const ttmGp =
          latestAnnual.grossProfit != null
            ? gpQ
              ? Math.round(latestAnnual.grossProfit + (gpQ.currentVal - gpQ.priorVal) / 1e6)
              : corQ
                ? Math.round(
                    ttmRev -
                      (latestAnnual.revenue -
                        latestAnnual.grossProfit +
                        (Math.abs(corQ.currentVal) - Math.abs(corQ.priorVal)) / 1e6)
                  )
                : null
            : null;
        const ttmOpInc =
          latestAnnual.operatingIncome != null && opIncQ
            ? Math.round(latestAnnual.operatingIncome + (opIncQ.currentVal - opIncQ.priorVal) / 1e6)
            : null;
        const ttmNetInc =
          latestAnnual.netIncome != null && netIncQ
            ? Math.round(latestAnnual.netIncome + (netIncQ.currentVal - netIncQ.priorVal) / 1e6)
            : null;
        const ttmRd =
          latestAnnual.rdExpense != null && rdQ
            ? Math.max(0, Math.round(latestAnnual.rdExpense + (Math.abs(rdQ.currentVal) - Math.abs(rdQ.priorVal)) / 1e6))
            : null;
        const ttmSga =
          latestAnnual.sgaExpense != null && sgaQ
            ? Math.max(0, Math.round(latestAnnual.sgaExpense + (Math.abs(sgaQ.currentVal) - Math.abs(sgaQ.priorVal)) / 1e6))
            : null;

        const equityInstantSeries = instantSeries(facts, EQUITY_TAGS, reportingCurrency, fxScale);
        const goodwillInstantSeries = instantSeries(facts, GOODWILL_TAGS, reportingCurrency, fxScale);
        const intangiblesInstantSeries = instantSeries(facts, INTANGIBLES_EXCL_GOODWILL_TAGS, reportingCurrency, fxScale);
        const goodwillAndIntangiblesInstantSeries = instantSeries(facts, GOODWILL_AND_INTANGIBLES_TAGS, reportingCurrency, fxScale);
        const ttmEquityEntry =
          equityInstantSeries.get(revQ.window.end) ??
          [...equityInstantSeries.values()]
            .filter((entry) => entry.end <= revQ.window.end)
            .sort((a, b) => b.end.localeCompare(a.end))[0];
        const ttmBalance = balanceSheet.at(revQ.window.end);
        const ttmSupplement = supplements?.[revQ.window.end];

        const ttmPreferredEquity = ttmEquityEntry ? preferredAt(ttmEquityEntry.end) : null;
        const preferredDividendQ = getQuarterPair(PREFERRED_DIVIDEND_TAGS);

        annuals.push({
          fiscalYear: "TTM",
          periodEndDate: revQ.window.end,
          revenue: ttmRev,
          operatingCashFlow: ttmOcf,
          capex: ttmSupplement?.capex ?? ttmCapex,
          sbc: ttmSbc,
          buybacks: ttmBuybacks,
          dilutedShares: ttmSupplement?.dilutedShares ?? (
            latestDilutedShares?.end === revQ.window.end
              ? normalizeShareCountToMillions(latestDilutedShares.val, candidate.ticker, 0, candidate.cik, priceAsOf)
              : normalizeShareCountToMillions(
                  classShares?.quarterly?.get(revQ.window.end) ?? 0, candidate.ticker, 0, candidate.cik, priceAsOf,
                ) || latestAnnual.dilutedShares ||
                normalizeShareCountToMillions(latestShares, candidate.ticker, 0, candidate.cik, priceAsOf)
          ),
          grossProfit: ttmGp,
          rdExpense: ttmRd,
          sgaExpense: ttmSga,
          operatingIncome: ttmOpInc,
          netIncome: ttmNetInc,
          stockholdersEquity:
            ttmEquityEntry !== undefined
              ? Math.round(ttmEquityEntry.val / 1e6)
              : latestAnnual.stockholdersEquity ?? null,
          depreciationAmortization: latestAnnual.depreciationAmortization ?? null,
          goodwillIntangibles: (() => {
            const gw = goodwillInstantSeries.get(revQ.window.end)?.val;
            const intang = intangiblesInstantSeries.get(revQ.window.end)?.val;
            const combined = goodwillAndIntangiblesInstantSeries.get(revQ.window.end)?.val;
            const verified = verifiedOtherIntangibles(candidate.cik, revQ.window.end, gw);
            if (verified !== undefined) return verified === null ? null : Math.round((gw! + verified) / 1e6);
            if (gw !== undefined || intang !== undefined) {
              return Math.round((Math.max(0, gw ?? 0) + Math.max(0, intang ?? 0)) / 1e6);
            }
            if (combined !== undefined) return Math.round(Math.max(0, combined) / 1e6);
            return latestAnnual.goodwillIntangibles ?? null;
          })(),
          preferredEquity: ttmPreferredEquity,
          preferredDividends: ttmPreferredEquity === 0 ? 0
            : preferredDividendQ && latestAnnual.preferredDividends != null
              ? Math.max(0, Math.round(latestAnnual.preferredDividends +
                  (Math.abs(preferredDividendQ.currentVal) - Math.abs(preferredDividendQ.priorVal)) / 1e6))
              : latestAnnual.preferredDividends ?? null,
          dividendsPaid: ttmDividends,
          cashAndEquiv: ttmSupplement?.cashAndEquiv ?? ttmBalance.cashAndEquiv,
          totalDebt: ttmSupplement?.totalDebt ?? ttmBalance.totalDebt,
        });
        financialFiling = revQ.filing;
      }
    }

    const balancePeriod = balanceSheet.latestPeriod ?? latestAnnualEnd;
    const balance = balanceSheet.at(balancePeriod);
    const balanceSupplement = supplements?.[balancePeriod];

    const computed = computeAnnualMetrics(annuals);
    const latestComputed = computed[computed.length - 1];
    // A quarterly average can leave out a convertible class. The cover of the same filing counts every class.
    const latestRow = annuals[annuals.length - 1];
    const coverMillions = classCover ? normalizeShareCountToMillions(classCover.val, candidate.ticker, 0, candidate.cik, priceAsOf) : 0;
    if (latestRow.dilutedShares < coverMillions * 0.75) {
      latestRow.dilutedShares = coverMillions;
      latestComputed.dilutedShares = coverMillions;
    }
    // Per-share figures and market cap need a reported count. Keep the last filing-backed record without one.
    if (latestComputed.dilutedShares <= 0) return fallbackSnapshot(existing, curated);

    // Check for unit mismatches before applying a business-specific cash flow check.
    if (!curated && (latestComputed.revenue < 200 || latestComputed.sbcPctRevenue > 90)) return null;

    const dilutionCagr = computeNetDilutionCagr(annuals);

    // New companies require a successful price sync before seeding.
    const price = existing?.price ?? 0;
    const reportedMarketCapShares = supplements?.[latestAnnualEnd]?.marketCapShares ?? (latestReportedShares
      ? normalizeShareCountToMillions(latestReportedShares.val, candidate.ticker, 3, candidate.cik, priceAsOf)
      : (/^(20-F|40-F)/.test(latestMeta.form) && latestComputed.dilutedShares > 0
          ? latestComputed.dilutedShares
          : undefined));
    const reportedSharesAsOf = supplements?.[latestAnnualEnd]?.marketCapShares
      ? latestAnnualEnd
      : latestReportedShares?.end ?? (/^(20-F|40-F)/.test(latestMeta.form) ? latestAnnualEnd : undefined);
    const verifiedShares = verifiedOutstandingListedShares(
      candidate.ticker, candidate.cik, existing?.priceAsOf, reportedSharesAsOf,
    );
    const marketCapShares = verifiedShares?.millions ?? reportedMarketCapShares;
    const marketCapSharesAsOf = verifiedShares?.asOf ?? reportedSharesAsOf;
    const marketCap = price > 0 ? Math.round(price * (marketCapShares ?? latestComputed.dilutedShares)) : 0;

    const { filing: lastFiling, sic, primaryDocument } = await fetchLatestPeriodicFiling(candidate.cik, revQ?.filing ?? financialFiling);
    const businessFacts = await readValuationBusinessFacts(facts.facts, sic, lastFiling, candidate.cik, async () => {
      const url = secFilingInstanceUrl(candidate.cik, lastFiling.accessionNumber, primaryDocument);
      if (!url) return;
      const response = await fetchSec(url);
      if (response.ok) return await response.text();
    });
    if (!curated && (latestComputed.trueFcfMargin > 80 || latestComputed.trueFcfMargin < -120)) {
      const business = classifyValuationBusiness({ sector: "", sic, businessFacts });
      if (business !== "financial" && business !== "reit" && business !== "financing-exposed") return null;
    }

    // Company Facts can lag an IPO prospectus or an untagged foreign interim.
    // Preserve the full filing-backed record until structured financials catch up.
    const retained = existing?.cik === candidate.cik ? existing : undefined;
    if (retained && (retained.lastFiling.type === "6-K" || retained.lastFiling.type === "424B4") &&
        financialFiling.periodEnd <= retained.lastFiling.periodEnd) {
      return fallbackSnapshot(retained, curated);
    }

    const sector = sic ? sectorForCompany(candidate.cik, sic) : existing?.sector ?? curated?.sector ?? "Industrials & Materials";
    const baseSnapshot: Omit<EdgarSnapshot, "filingDiffs"> = {
      ticker: candidate.ticker,
      cik: candidate.cik,
      name: cleanCompanyName(curated?.name ?? candidate.name),
      exchange: candidate.exchange,
      sector,
      tagline: buildAutoTagline(
        isFinancialInstitution({ sic, sector }) ? null : latestComputed.trueFcfMargin,
        latestComputed.sbcPctRevenue,
        dilutionCagr
      ),
      price,
      priceAsOf,
      marketCap,
      marketCapShares,
      marketCapSharesAsOf,
      sic,
      businessFacts,
      cashAndEquiv: balanceSupplement?.cashAndEquiv ?? balance.cashAndEquiv ?? 0,
      totalDebt: balanceSupplement?.totalDebt ?? balance.totalDebt ?? 0,
      lastFiling,
      annuals,
      quarterlyFinancials: extractQuarterlySeries(
        facts,
        latestComputed.dilutedShares,
        candidate.ticker,
        reportingCurrency,
        fxScale,
        candidate.cik,
        priceAsOf,
      ),
      defaultDcf: defaultDcfFromMetrics(computed),
    };

    const normalizedSnapshot = normalizeSplitQuoteShares(baseSnapshot);
    const normalizedCapShares = normalizedSnapshot.marketCapShares ?? normalizedSnapshot.annuals.at(-1)?.dilutedShares;
    const originalCapShares = marketCapShares ?? latestComputed.dilutedShares;
    if (normalizedCapShares !== undefined && normalizedCapShares !== originalCapShares) {
      normalizedSnapshot.marketCap = Math.round(price * normalizedCapShares);
    }

    // Preserve any existing text-diffs or curated diffs, supplemented with XBRL diffs
    const preservedTextDiffs = (existing?.filingDiffs ?? []).filter(
      (d) => /-10[kq]-diff-/.test(d.id) || d.id.includes("-llm-")
    );
    const baseDiffs = curated?.filingDiffs ?? generateDeterministicDiffs(normalizedSnapshot, financialFiling);
    const seenIds = new Set(preservedTextDiffs.map((d) => d.id));
    const filingDiffs = [
      ...preservedTextDiffs,
      ...baseDiffs.filter((d) => !seenIds.has(d.id)),
    ];

    return {
      ...normalizedSnapshot,
      filingDiffs,
    };
  } catch {
    return fallbackSnapshot(existing, curated);
  }
}

export async function ingestCoverage(
  candidates: readonly DirectoryCandidate[],
  curatedMap: Map<string, CompanySnapshot>,
  existingMap: Map<string, EdgarSnapshot>,
  fxRates: FxRateMap = DEFAULT_USD_PER_UNIT,
) {
  const snapshots: (EdgarSnapshot | null)[] = new Array(candidates.length);
  let nextCandidate = 0;
  let completed = 0;
  let accepted = 0;
  let incompleteNewCoverage = 0;

  async function ingestIssuers() {
    while (nextCandidate < candidates.length) {
      const index = nextCandidate++;
      const candidate = candidates[index];
      const snapshot = await ingestCandidate(candidate, curatedMap, existingMap, fxRates);
      const include = snapshot && (existingMap.has(candidate.ticker) || curatedMap.has(candidate.ticker) ||
        hasNewCoverageInputs(snapshot));
      snapshots[index] = include ? snapshot : null;
      if (include) accepted++;
      else if (snapshot) incompleteNewCoverage++;

      completed++;
      if (completed % 25 === 0 || completed === candidates.length) {
        console.log(`[amber-ingest] Progress: ${completed}/${candidates.length} checked | ${accepted} snapshots`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_ISSUERS, candidates.length) }, ingestIssuers));
  return { companies: snapshots.filter((snapshot) => snapshot !== null), incompleteNewCoverage };
}

async function run() {
  if (!Number.isSafeInteger(UNIVERSE_LIMIT) || UNIVERSE_LIMIT <= 0) {
    throw new Error("UNIVERSE_LIMIT must be a positive integer.");
  }
  const outDir = path.resolve(process.cwd(), "src/data/generated");
  fs.mkdirSync(outDir, { recursive: true });
  const companiesPath = path.join(outDir, "companies.json");

  const existingList: EdgarSnapshot[] = fs.existsSync(companiesPath)
    ? (JSON.parse(fs.readFileSync(companiesPath, "utf8")) as EdgarSnapshot[])
    : [];
  const existingMap = new Map(existingList.map((c) => [c.ticker, c]));
  const curatedMap = new Map(PILOT_TICKERS.map((c) => [c.ticker, c]));

  console.log("[amber-ingest] Fetching official SEC EDGAR ticker directory & FX rates...");
  const [directory, fxRates] = await Promise.all([
    fetchSecJson<SecDirectoryResponse>("https://www.sec.gov/files/company_tickers_exchange.json"),
    fetchLiveFxRates(),
  ]);
  const candidates = selectCoverageCandidates(directory.data, UNIVERSE_LIMIT, [...existingMap.keys()]);
  console.log(
    `[amber-ingest] Ingesting live SEC EDGAR 10-K/20-F XBRL for ${candidates.length} candidates...`
  );

  const { companies, incompleteNewCoverage } = await ingestCoverage(candidates, curatedMap, existingMap, fxRates);

  // Guarantee every flagship pilot ticker (e.g. PLTR, SNOW, SHOP) is present even if directory lookup missed it
  const presentTickers = new Set(companies.map((c) => c.ticker));
  for (const pilot of PILOT_TICKERS) {
    if (!presentTickers.has(pilot.ticker)) {
      companies.push(fallbackSnapshot(existingMap.get(pilot.ticker), pilot)!);
    }
  }

  writeCompanyData(outDir, companies);

  const universePath = process.env.AMBER_INGEST_UNIVERSE_PATH;
  if (universePath) {
    // Only a full directory selection can establish which tickers left the universe.
    const universe = candidates.length === UNIVERSE_LIMIT
      ? [...new Set([...candidates.map((candidate) => candidate.ticker), ...curatedMap.keys()])]
      : [];
    fs.writeFileSync(universePath, JSON.stringify(universe) + "\n");
  }

  console.log(
    `[amber-ingest] ✓ Wrote ${companies.length} snapshots to src/data/generated/. Skipped ${incompleteNewCoverage} potential additions with incomplete or stale inputs.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
