import published from "../../data/generated/bank-valuations.json" with { type: "json" };
import type { OfficialValuation } from "../official-valuation.ts";
import type { ValuationSnapshot } from "../valuation-snapshot.ts";

const rows = [...published.valuations, ...published.unavailable] as OfficialValuation[];
const byIdentity = new Map(rows.map((row) => [`${row.ticker}/${row.issuerId}`, row]));

export function getPublishedBankValuation(
  ticker: string,
  issuer: string | number | null | undefined,
): OfficialValuation | undefined {
  const digits = String(issuer ?? "").trim();
  if (!/^\d{1,10}$/.test(digits)) return undefined;
  return byIdentity.get(`${ticker.trim().toUpperCase()}/${digits.padStart(10, "0")}`);
}

export function getRefreshedBankValuationLookup(snapshot?: ValuationSnapshot | null) {
  if (!snapshot) return getPublishedBankValuation;
  const refreshed = [...snapshot.bank.valuations, ...snapshot.bank.unavailable] as OfficialValuation[];
  const lookup = new Map(refreshed.map((row) => [`${row.ticker}/${row.issuerId}`, row]));
  return (ticker: string, issuer: string | number | null | undefined) => {
    const digits = String(issuer ?? "").trim();
    if (!/^\d{1,10}$/.test(digits)) return undefined;
    return lookup.get(`${ticker.trim().toUpperCase()}/${digits.padStart(10, "0")}`);
  };
}
