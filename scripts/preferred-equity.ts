import verified from "../src/data/verified-bank-intangibles.json" with { type: "json" };

interface Fact { start?: string; end: string; val: number; accn: string; form: string; filed: string }
type Tags = Record<string, { units?: Record<string, Fact[]> }>;

const DAY_MS = 86_400_000;
const PREFERRED = [
  "PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount",
  "PreferredStockIncludingAdditionalPaidInCapital",
  "PreferredStockValueOutstanding",
  "PreferredStockValue",
  "PreferredStockCarryingValue",
];
const DECLARED_DIVIDENDS = [
  "PreferredStockDividendsIncomeStatementImpact",
  "DividendsPreferredStock",
  "DividendsPreferredStockCash",
  "PaymentsOfDividendsPreferredStockAndPreferenceStock",
];
// The amount issuers deduct to reach common earnings. The adjustments tag can also hold items
// unrelated to preferred stock, so it never proves that an issue exists.
export const PREFERRED_DIVIDEND_TAGS = [
  "PreferredStockDividendsIncomeStatementImpact", "PreferredStockDividendsAndOtherAdjustments", ...DECLARED_DIVIDENDS,
];
// Equity lines that the common components below would miss.
const OTHER_EQUITY = [
  "OtherStockholdersEquity", "StockholdersEquityOther", "UnearnedESOPShares", "DeferredCompensationEquity",
  "CommonStockHeldInTrust", "AdditionalPaidInCapitalPreferredStock", "PreferredStockDiscountOnShares",
  "StockholdersEquityNoteSubscriptionsReceivable", "TreasuryStockPreferredValue",
];

const periodic = (row: Fact) => /^(10-[KQ]|20-F|40-F)(\/A)?$/.test(row.form) && Number.isFinite(row.val);

/**
 * Preferred stock included in shareholders' equity on a balance sheet date. Returns null when the
 * filings show preferred dividends but no credible balance, because some issuers tag only par value.
 */
export function preferredEquityAt(tags: Tags | undefined, currency: string, end: string): number | null {
  const rows = (tag: string) => (tags?.[tag]?.units?.[currency] ?? []).filter(periodic);
  const at = (tag: string) => rows(tag).filter((row) => !row.start && row.end === end)
    .sort((a, b) => b.filed.localeCompare(a.filed))[0];
  const first = (names: string[]) => names.map(at).find(Boolean)?.val;

  const equity = at("StockholdersEquity")?.val ??
    at("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest")?.val;
  if (equity === undefined) return null;

  // Compare a balance with the shortest preferred dividend period ending in the preceding year.
  const paid = DECLARED_DIVIDENDS.flatMap(rows)
    .filter((row) => row.start && row.val > 0 && row.end <= end && Date.parse(end) - Date.parse(row.end) < 365 * DAY_MS)
    .sort((a, b) => (Date.parse(a.end) - Date.parse(a.start!)) - (Date.parse(b.end) - Date.parse(b.start!)) ||
      b.end.localeCompare(a.end))[0]?.val ?? 0;

  for (const tag of PREFERRED) {
    const balance = at(tag)?.val;
    if (balance === undefined || balance < 0 || balance >= equity) continue;
    if (balance > paid || paid === 0) return balance;
    // A redeemed issue can end at zero if the same tag carried its full balance earlier.
    if (balance === 0 && rows(tag).some((row) => row.val > paid && row.end < end &&
      Date.parse(end) - Date.parse(row.end) < 400 * DAY_MS)) return 0;
  }
  if (paid === 0) return 0;

  const liquidation = first(["PreferredStockLiquidationPreferenceValue"]);
  if (liquidation !== undefined && liquidation > paid && liquidation < equity) return liquidation;

  // Some issuers leave the balance untagged, but their common equity lines account for the rest.
  if (OTHER_EQUITY.some((tag) => at(tag)?.val)) return null;
  const par = first(["CommonStockValue"]);
  const paidIn = first(["AdditionalPaidInCapitalCommonStock", "AdditionalPaidInCapital"]);
  const common = first(["CommonStocksIncludingAdditionalPaidInCapital"]) ??
    (par !== undefined && paidIn !== undefined ? par + paidIn : undefined);
  const retained = first(["RetainedEarningsAccumulatedDeficit"]);
  const aoci = first(["AccumulatedOtherComprehensiveIncomeLossNetOfTax"]);
  if (common === undefined || retained === undefined || aoci === undefined) return null;
  const residual = equity - (common + retained + aoci - (first(["TreasuryStockCommonValue", "TreasuryStockValue"]) ?? 0));
  return residual > paid && residual < equity ? residual : null;
}

/**
 * Other intangibles for issuers that print the balance without tagging it. Undefined means the
 * issuer needs no reviewed balance. Null means this period has not been reviewed.
 */
export function verifiedOtherIntangibles(cik: string, end: string, goodwill: number | undefined): number | null | undefined {
  const issuer = (verified as Record<string, Record<string, { periodEnd: string; goodwillUsd: number; otherIntangiblesUsd: number }>>)[
    cik.padStart(10, "0")];
  if (!issuer) return undefined;
  const entry = Object.values(issuer).find((row) => row.periodEnd === end && row.goodwillUsd === goodwill);
  return entry?.otherIntangiblesUsd ?? null;
}
