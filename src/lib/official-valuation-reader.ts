import { getRefreshedOperatingCompanyShadowLookup, isOperatingShadowEnabled } from "./operating-valuation/company-shadow.ts";
import { officialValuation } from "./official-valuation.ts";
import { getRefreshedBankValuationLookup } from "./bank-valuation/published.ts";
import { getRefreshedValuationSnapshot } from "./valuation-snapshot.ts";
import type { ValuationSnapshot } from "./valuation-snapshot.ts";

/** Resolve all published methods from the same complete snapshot. */
export function valuationLookupsForSnapshot(snapshot: ValuationSnapshot | null) {
  const operating = getRefreshedOperatingCompanyShadowLookup(snapshot);
  const bank = getRefreshedBankValuationLookup(snapshot);
  const reitMap = new Map<string, ReturnType<typeof officialValuation>>();
  if (snapshot?.reit) {
    for (const row of [...snapshot.reit.valuations, ...snapshot.reit.unavailable]) {
      reitMap.set(`${row.ticker.toUpperCase()}/${row.issuerId}`, row);
    }
  }
  const reit = (ticker: string, issuer: string | number | null | undefined) => {
    if (!reitMap.size) return undefined;
    const digits = String(issuer ?? "").trim();
    if (!/^\d{1,10}$/.test(digits)) return undefined;
    return reitMap.get(`${ticker.toUpperCase()}/${digits.padStart(10, "0")}`);
  };
  return {
    company: (ticker: string, issuer: string | number | null | undefined) => {
      const specialized = bank(ticker, issuer) ?? reit(ticker, issuer);
      const shadow = specialized ? undefined : operating(ticker, issuer);
      return { operating: shadow, official: specialized ?? officialValuation(ticker, issuer, shadow) };
    },
    operating: (ticker: string, issuer: string | number | null | undefined) =>
      (bank(ticker, issuer) ?? reit(ticker, issuer)) ? undefined : operating(ticker, issuer),
    official: (ticker: string, issuer: string | number | null | undefined) =>
      bank(ticker, issuer) ?? reit(ticker, issuer) ?? officialValuation(ticker, issuer, operating(ticker, issuer)),
  };
}

let indexed: { snapshot: ValuationSnapshot | null; lookups: ReturnType<typeof valuationLookupsForSnapshot> } | undefined;

export async function getValuationLookups(options?: { forSocialImage?: boolean; omitValuationTag?: boolean }) {
  const snapshot = await getRefreshedValuationSnapshot(options);
  // Development preview files can change independently of the published snapshot.
  if (isOperatingShadowEnabled()) return valuationLookupsForSnapshot(snapshot);
  if (indexed?.snapshot !== snapshot) indexed = { snapshot, lookups: valuationLookupsForSnapshot(snapshot) };
  return indexed.lookups;
}

export async function getOfficialValuationLookup(options?: { forSocialImage?: boolean; omitValuationTag?: boolean }) {
  return (await getValuationLookups(options)).official;
}

export async function getOfficialValuation(
  ticker: string,
  issuer: string | number | null | undefined,
  options?: { forSocialImage?: boolean; omitValuationTag?: boolean },
) {
  return (await getOfficialValuationLookup(options))(ticker, issuer);
}
