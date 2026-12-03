import { getRefreshedOperatingCompanyShadowLookup } from "./operating-valuation/company-shadow.ts";
import { officialValuation } from "./official-valuation.ts";
import { getRefreshedBankValuationLookup } from "./bank-valuation/published.ts";
import { getRefreshedValuationSnapshot } from "./valuation-snapshot.ts";
import type { ValuationSnapshot } from "./valuation-snapshot.ts";

/** Resolve both methods from the same complete snapshot. */
export function valuationLookupsForSnapshot(snapshot: ValuationSnapshot | null) {
  const operating = getRefreshedOperatingCompanyShadowLookup(snapshot);
  const bank = getRefreshedBankValuationLookup(snapshot);
  return {
    operating: (ticker: string, issuer: string | number | null | undefined) =>
      bank(ticker, issuer) ? undefined : operating(ticker, issuer),
    official: (ticker: string, issuer: string | number | null | undefined) =>
      bank(ticker, issuer) ?? officialValuation(ticker, issuer, operating(ticker, issuer)),
  };
}

export async function getValuationLookups() {
  return valuationLookupsForSnapshot(await getRefreshedValuationSnapshot());
}

export async function getOfficialValuationLookup() {
  return (await getValuationLookups()).official;
}

export async function getOfficialValuation(ticker: string, issuer: string | number | null | undefined) {
  return (await getOfficialValuationLookup())(ticker, issuer);
}
