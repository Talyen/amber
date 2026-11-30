export type ValuationBusiness =
  | "operating"
  | "financial"
  | "reit"
  | "regulated-utility"
  | "commodity"
  | "financing-exposed";

/** Source of a balance in an SEC periodic filing. */
export interface FiledBusinessBalance {
  periodEnd: string;
  filedAt: string;
  accession: string;
  tags: string[];
}

export interface ValuationBusinessFacts {
  /** SEC registrant classification from the submissions profile. */
  sic?: number;
  reitTaxStatus?: FiledBusinessBalance;
  rateRegulation?: FiledBusinessBalance;
  financingExposure?: FiledBusinessBalance & { assetShare: number };
}

export interface ValuationBusinessInput {
  sector: string;
  sic?: number;
  businessFacts?: ValuationBusinessFacts | null;
}

const utilityIndustries = new Set([4900, 4911, 4922, 4923, 4924, 4931, 4932, 4941, 4991]);
// Require a meaningful consolidated exposure. This is a routing threshold,
// not a claim about SEC segment-reporting requirements.
export const MATERIAL_FINANCING_ASSET_SHARE = 0.10;

export function validSecSic(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 10_000
    ? value : undefined;
}

export function classifyValuationBusiness(company: ValuationBusinessInput): ValuationBusiness {
  const facts = company.businessFacts;
  const sic = validSecSic(facts?.sic) ?? validSecSic(company.sic);
  if (sic === 6798 || facts?.reitTaxStatus || (sic === undefined && company.sector === "Real Estate & REITs")) return "reit";
  if (sic !== undefined ? (sic >= 6000 && sic < 6500) || sic === 6712 : company.sector === "Financials") {
    return "financial";
  }
  if (sic !== undefined && utilityIndustries.has(sic) && facts?.rateRegulation) {
    return "regulated-utility";
  }
  const assetShare = facts?.financingExposure?.assetShare;
  if (assetShare !== undefined && assetShare >= MATERIAL_FINANCING_ASSET_SHARE && assetShare <= 1) {
    return "financing-exposed";
  }
  // Extraction, mineral royalties, petroleum refining, primary steel and nonferrous smelting.
  // Power generation and energy services do not imply commodity production.
  if (sic !== undefined && ((sic >= 1000 && sic < 1380) ||
      (sic >= 1400 && sic < 1500) || sic === 2911 || sic === 3310 || sic === 3312 ||
      (sic >= 3330 && sic < 3340) || sic === 6795)) return "commodity";
  return "operating";
}

export type DatedValuationRoute =
  | { route: ValuationBusiness; kind: "dated-sic" | "filed-balance"; sic: number }
  | { route: null; kind: "missing-dated-sic" | "unresolved-business-type" | "out-of-scope-business"; sic?: number };

/** Historical eligibility uses a contemporaneous SEC SIC and resolved filing inputs. */
export function classifyDatedValuationBusiness(company: ValuationBusinessInput): DatedValuationRoute {
  const sic = validSecSic(company.sic);
  if (sic === undefined) return { route: null, kind: "missing-dated-sic" };
  const businessFacts = { ...company.businessFacts, sic };
  const route = classifyValuationBusiness({ sector: "", businessFacts });
  if (sic === 6770 || sic === 6799 || (sic >= 6720 && sic <= 6733) || sic === 6795) {
    return { route: null, kind: "out-of-scope-business", sic };
  }
  // These codes alone cannot establish the filed business activity or balance
  // basis a historical valuation of the common stock requires.
  if (route === "reit" || route === "financial" ||
      (utilityIndustries.has(sic) && route !== "regulated-utility") || sic === 6711) {
    return { route: null, kind: "unresolved-business-type", sic };
  }
  const kind = route === "regulated-utility" || route === "financing-exposed" ? "filed-balance" : "dated-sic";
  return { route, kind, sic };
}
