import { getRefreshedOperatingCompanyShadowLookup, isOperatingShadowEnabled } from "./operating-valuation/company-shadow.ts";
import { officialValuation } from "./official-valuation.ts";
import { getRefreshedBankValuationLookup } from "./bank-valuation/published.ts";
import { getRefreshedValuationSnapshot } from "./valuation-snapshot.ts";
import type { ValuationSnapshot } from "./valuation-snapshot.ts";

/** Resolve both methods from the same complete snapshot. */
export function valuationLookupsForSnapshot(snapshot: ValuationSnapshot | null) {
  const operating = getRefreshedOperatingCompanyShadowLookup(snapshot);
  const bank = getRefreshedBankValuationLookup(snapshot);
  return {
    company: (ticker: string, issuer: string | number | null | undefined) => {
      const bankValuation = bank(ticker, issuer);
      const shadow = bankValuation ? undefined : operating(ticker, issuer);
      return { operating: shadow, official: bankValuation ?? officialValuation(ticker, issuer, shadow) };
    },
    operating: (ticker: string, issuer: string | number | null | undefined) =>
      bank(ticker, issuer) ? undefined : operating(ticker, issuer),
    official: (ticker: string, issuer: string | number | null | undefined) =>
      bank(ticker, issuer) ?? officialValuation(ticker, issuer, operating(ticker, issuer)),
  };
}

let indexed: { snapshot: ValuationSnapshot | null; lookups: ReturnType<typeof valuationLookupsForSnapshot> } | undefined;

export async function getValuationLookups(options?: { forSocialImage?: boolean }) {
  const snapshot = await getRefreshedValuationSnapshot(options);
  // Development preview files can change independently of the published snapshot.
  if (isOperatingShadowEnabled()) return valuationLookupsForSnapshot(snapshot);
  if (indexed?.snapshot !== snapshot) indexed = { snapshot, lookups: valuationLookupsForSnapshot(snapshot) };
  return indexed.lookups;
}

export async function getOfficialValuationLookup(options?: { forSocialImage?: boolean }) {
  return (await getValuationLookups(options)).official;
}

export async function getOfficialValuation(
  ticker: string,
  issuer: string | number | null | undefined,
  options?: { forSocialImage?: boolean },
) {
  return (await getOfficialValuationLookup(options))(ticker, issuer);
}
