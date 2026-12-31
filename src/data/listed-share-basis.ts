import verifiedRows from "./verified-listed-shares.json" with { type: "json" };
import type { ResolvedValuationInputs } from "../lib/finance.ts";

type ShareEvidence = {
  ticker: string;
  cik: string;
  ordinaryPerListedShare: number;
  source: string;
  ratioChange?: { effective: string; previousOrdinaryPerListedShare: number };
  legacyPeriodMultiplier?: number;
  shares?: { asOf: string; availableFrom: string; outstandingOrdinary: number; source: string };
  legacyPeriods?: Record<string, number | number[]>;
  legacyMarketCapShares?: number | number[];
};

const evidence = new Map((verifiedRows as ShareEvidence[]).map(record => [record.ticker, record]));

// Explicit ordinary-shares-per-ADR multipliers for 20-F foreign ADR issuers
const existingRatios: Record<string, number> = {
  TSM: 5,
  ASML: 1,
  NVO: 1,
  SAP: 1,
  SONY: 1,
  // AZN has traded ordinary shares directly on NYSE since February 2026.
  SNY: 0.5, // Sanofi: each U.S. depositary share represents half an ordinary share.
  NVS: 1,
  TM: 10,
  TAK: 0.5, // Takeda: each U.S. depositary share represents half an ordinary share.
  MFG: 0.2,
  HMC: 3,
  BP: 6,
  TTE: 1,
  UL: 1,
  BUD: 1,
  INFY: 1,
  LTM: 2000,
  BABA: 8,
  AMX: 20,
  ONC: 13,
  SHEL: 2,
  PDD: 4,
  CX: 10,
  CHT: 10,
  BHP: 2,
  NTES: 5,
  DEO: 4,
  HTHT: 10,
  UMC: 5,
  ASX: 2,
  EMBJ: 4,
  GMAB: 0.1,
  HSBC: 5,
  SMFG: 0.2,
  HDB: 3,
  IBN: 2,
  PBR: 2,
  NGG: 5,
  E: 2,
  BCS: 4,
  LYG: 4,
  NWG: 2,
  VOD: 10,
  PUK: 2,
  BIDU: 8,
};

export const ADR_SHARE_RATIO: Record<string, number> = {
  ...existingRatios,
  ...Object.fromEntries([...evidence].map(([ticker, record]) => [ticker, record.ordinaryPerListedShare])),
};

function matchingEvidence(ticker: string, cik?: string) {
  const record = evidence.get(ticker);
  return record && cik?.padStart(10, "0") === record.cik.padStart(10, "0") ? record : undefined;
}

export function ordinaryPerListedShare(ticker: string, cik?: string, asOf?: string | null): number | undefined {
  const record = evidence.get(ticker);
  if (record && cik && !matchingEvidence(ticker, cik)) return undefined;
  if (record?.ratioChange && asOf && asOf < record.ratioChange.effective) {
    return record.ratioChange.previousOrdinaryPerListedShare;
  }
  return ADR_SHARE_RATIO[ticker];
}

export function verifiedOutstandingListedShares(
  ticker: string, cik: string | undefined, quoteDay: string | null | undefined,
  newerSharesDate?: string | null,
): { millions: number; asOf: string } | undefined {
  const record = matchingEvidence(ticker, cik);
  const shares = record?.shares;
  if (!record || !shares || !quoteDay || shares.availableFrom > quoteDay || shares.asOf > quoteDay ||
      (newerSharesDate && newerSharesDate > shares.asOf)) return undefined;
  return { millions: shares.outstandingOrdinary / ordinaryPerListedShare(ticker, cik, quoteDay)! / 1_000_000, asOf: shares.asOf };
}

export function verifiedOutstandingListedMillions(...args: Parameters<typeof verifiedOutstandingListedShares>): number | undefined {
  return verifiedOutstandingListedShares(...args)?.millions;
}

/** Snapshots that stored ordinary counts without a unit flag. A smaller stored count is still on the ordinary basis. */
const storedOrdinaryCounts: Record<string, { belowMillions: number }> = {
  // https://www.mizuhogroup.com/investors/financial-information/stock-information
  MFG: { belowMillions: 4000 },
};

export function hasStoredOrdinaryCounts(ticker: string): boolean {
  return ticker in storedOrdinaryCounts;
}

export function listedShareCount(ticker: string, shares: number): number {
  const stored = storedOrdinaryCounts[ticker];
  return stored && shares > 0 && shares < stored.belowMillions ? shares / ADR_SHARE_RATIO[ticker] : shares;
}

type SharePeriod = { fiscalYear: string; periodEndDate?: string | null; dilutedShares: number };
type StoredCompany = {
  ticker: string; cik?: string; price: number; priceAsOf?: string | null; marketCap?: number;
  marketCapShares?: number; marketCapSharesAsOf?: string | null; annuals: SharePeriod[];
  quarterlyFinancials?: SharePeriod[]; valuationInputs?: ResolvedValuationInputs;
};

function matches(value: number, counts: number | number[] | undefined, tolerance = 1e-7): boolean {
  if (counts === undefined) return false;
  return (Array.isArray(counts) ? counts : [counts]).some(n => Math.abs(value - n) <= tolerance);
}

/** Older snapshots lack a unit flag. Convert only a recorded issuer/period and original denominator.
 * Already normalized rows and later filings pass through without a second conversion. */
export function normalizeStoredListedShares<T extends StoredCompany>(company: T): T & Pick<StoredCompany, "marketCapShares" | "marketCapSharesAsOf"> {
  const record = matchingEvidence(company.ticker, company.cik);
  if (!record) return company;
  if (record.ratioChange && (!company.priceAsOf || company.priceAsOf < record.ratioChange.effective)) return company;
  const { legacyPeriods, ordinaryPerListedShare: ratio } = record;
  const legacyMultiplier = record.legacyPeriodMultiplier ?? 1 / ratio;
  function correctRow<P extends SharePeriod>(row: P): P {
    const old = legacyPeriods?.[row.periodEndDate ?? row.fiscalYear];
    return matches(row.dilutedShares, old)
      ? { ...row, dilutedShares: row.dilutedShares * legacyMultiplier } : row;
  }
  const annuals = company.annuals.map(correctRow);
  const quarters = Array.isArray(company.quarterlyFinancials) ? company.quarterlyFinancials.map(correctRow) : undefined;
  const supplied = company.marketCapShares;
  const oldShares = company.price > 0 && company.marketCap ? company.marketCap / company.price : undefined;
  // Caps in persisted snapshots are rounded to a whole USD million.
  const staleCap = oldShares !== undefined && matches(oldShares, record.legacyMarketCapShares, 0.51 / company.price);
  const staleShares = supplied !== undefined && matches(supplied, record.legacyMarketCapShares);
  const verified = verifiedOutstandingListedMillions(company.ticker, company.cik, company.priceAsOf, company.marketCapSharesAsOf);
  const legacyShares = staleShares ? supplied : staleCap ? oldShares : undefined;
  const newerCount = record.shares && company.marketCapSharesAsOf && company.marketCapSharesAsOf > record.shares.asOf;
  const listed = legacyShares !== undefined && !newerCount ? verified ?? legacyShares * legacyMultiplier : undefined;
  const latest = company.annuals.at(-1);
  const adjusted = annuals.at(-1);
  const inputs = company.valuationInputs;
  return {
    ...company, annuals, ...(quarters ? { quarterlyFinancials: quarters } : {}),
    ...(listed !== undefined && listed > 0 ? {
      marketCapShares: listed, ...(company.price > 0 ? { marketCap: Math.round(company.price * listed) } : {}),
      ...(verified !== undefined && record.shares ? { marketCapSharesAsOf: record.shares.asOf } : {}),
    } : {}),
    ...(inputs && latest && adjusted && latest.dilutedShares !== adjusted.dilutedShares ? { valuationInputs: {
      ...inputs,
      ...(inputs.valuationShares === latest.dilutedShares ? { valuationShares: adjusted.dilutedShares } : {}),
      ...(inputs.earningsShares === latest.dilutedShares ? { earningsShares: adjusted.dilutedShares } : {}),
    } } : {}),
  };
}
