import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { SecFact } from "./valuation-research-sec.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

export type FilingContext = { accession: string; start?: string; end?: string };
type PublicFact = { accn: string; start?: string; end: string; val: number };
export type CashConversionCompanyFacts = {
  cik: number;
  facts: { "us-gaap"?: Record<string, { units: Record<string, PublicFact[]> }> };
};
export type FormationCashFinancials = Pick<AnnualFinancials, "revenue" | "operatingCashFlow" | "operatingIncome" | "periodEndDate"> & {
  evidence?: Partial<Record<"revenue" | "operatingCashFlow" | "operatingIncome", SecFact[]>>;
};
export type FormationCashConversion =
  | { status: "unaligned-operating-cash-and-revenue" | "formation-operating-income-unavailable" }
  | { status: "matched"; contexts: FilingContext[]; operatingCashFlow: number; operatingIncome: number };

export const operatingIncomeTag = "OperatingIncomeLoss";
export const cashConversionRegistration = "prospective-public-cash-conversion-registration.json";
export const minimumCashConversionIssuers = 30;
const firstDecision = "2026-12-31";

export function publicCashConversionPin(decision: ExchangeSession) {
  if (decision.date < firstDecision) return undefined;
  const bytes = readFileSync("research/valuation/" + cashConversionRegistration);
  const policy = JSON.parse(bytes.toString("utf8"));
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstDecision, firstDecision);
  assert.equal(policy.minimumMatchedIssuers, minimumCashConversionIssuers);
  assert.deepEqual(policy.horizons, [1, 3, 5]);
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decision.closeAt));
  return sha256(bytes);
}

type ReceiptPins = Readonly<Record<string, string>> | undefined;
export function verifyPublicCashConversionPin(decision: ExchangeSession, frozen: ReceiptPins, receipt: ReceiptPins) {
  const pin = publicCashConversionPin(decision);
  assert.equal(frozen?.[cashConversionRegistration], pin);
  assert.equal(receipt?.[cashConversionRegistration], pin);
  return pin;
}

const contextKey = ({ accession, start, end }: FilingContext) => `${accession}/${start ?? ""}/${end ?? ""}`;
export const actualContext = ({ accn, start, end }: PublicFact): FilingContext => ({ accession: accn, start, end });

export function sameContexts(left: readonly FilingContext[], right: readonly FilingContext[]) {
  return left.length > 0 && left.length === right.length && left.every((context, index) =>
    context.start && contextKey(context) === contextKey(right[index]));
}

export function getFiledAmounts(document: CashConversionCompanyFacts, tag: string, contexts: readonly FilingContext[]) {
  const candidates = document.facts["us-gaap"]?.[tag]?.units.USD ?? [];
  return contexts.map((context) => {
    const values = new Set(candidates.filter((fact) =>
      Number.isFinite(fact.val) && contextKey(actualContext(fact)) === contextKey(context)).map(({ val }) => val));
    return values.size === 1 ? [...values][0] : null;
  });
}

export function totalReported(amounts: number[]) {
  return amounts.reduce((sum, amount, index) => sum + (index === 2 ? -amount : amount), 0) / 1e6;
}

function supportedAmounts(facts: readonly SecFact[], expected: number | null | undefined, count: number, decision: ExchangeSession) {
  return expected != null && Number.isFinite(expected) && facts.length === count &&
    facts.every(({ accession, unit, taxonomy, start, end, acceptedAt, filedAt, value }) =>
      taxonomy === "us-gaap" && unit === "USD" && isDate(start ?? "") && isDate(end ?? "") && end! <= decision.date &&
      filingAvailableAt({ accession, acceptedAt, publishedAt: filedAt }, decision) && Number.isFinite(value)) &&
    Math.abs(totalReported(facts.map(({ value }) => value)) - expected) <= 1e-8;
}

export function formationCashConversion(basis: FormationCashFinancials | undefined, anchor: {
  revenue: number; fiscalPeriod: string; periodEnd: string;
}, decision: ExchangeSession): FormationCashConversion {
  const expected = anchor.fiscalPeriod === "FY" ? 1 : 3;
  const revenue = basis?.evidence?.revenue ?? [];
  const cash = basis?.evidence?.operatingCashFlow ?? [];
  if (basis?.periodEndDate !== anchor.periodEnd || basis.revenue !== anchor.revenue || !sameContexts(revenue, cash) ||
      !supportedAmounts(revenue, anchor.revenue, expected, decision) ||
      !supportedAmounts(cash, basis.operatingCashFlow, expected, decision)) {
    return { status: "unaligned-operating-cash-and-revenue" };
  }
  const income = basis.evidence?.operatingIncome ?? [];
  if (!sameContexts(cash, income) || !supportedAmounts(income, basis.operatingIncome, expected, decision) ||
      income.some(({ tag }) => tag !== operatingIncomeTag)) {
    return { status: "formation-operating-income-unavailable" };
  }
  return { status: "matched", contexts: cash.map(({ accession, start, end }) => ({ accession, start, end })),
    operatingCashFlow: basis.operatingCashFlow!, operatingIncome: basis.operatingIncome! };
}

export function observedCashConversion(formation: FormationCashConversion, formationRevenue: number, actual: {
  mode?: "fiscal" | "TTM"; revenue?: number | null;
  facts?: { revenue?: PublicFact[]; operatingCashFlow?: PublicFact[] };
}, originalCompanyFacts: Buffer | undefined, issuerId: string) {
  if (formation.status !== "matched") return { status: formation.status } as const;
  if (!originalCompanyFacts) return { status: "original-outcome-source-unavailable" } as const;
  const revenue = actual.facts?.revenue ?? [];
  const cash = actual.facts?.operatingCashFlow ?? [];
  const contexts = cash.map(actualContext);
  if (!actual.revenue || actual.revenue <= 0 || !Number.isFinite(actual.revenue) ||
      cash.length !== (actual.mode === "TTM" ? 3 : 1) || !sameContexts(revenue.map(actualContext), contexts)) {
    return { status: "unaligned-outcome-operating-cash-and-revenue" } as const;
  }
  const document = JSON.parse(originalCompanyFacts.toString("utf8")) as CashConversionCompanyFacts;
  assert.equal(String(document.cik).padStart(10, "0"), issuerId);
  const income = getFiledAmounts(document, operatingIncomeTag, contexts);
  if (!income.every((value) => value !== null)) return { status: "outcome-operating-income-unavailable" } as const;
  const operatingIncomeMarginChangePp = 100 * (totalReported(income) / actual.revenue - formation.operatingIncome / formationRevenue);
  const operatingCashMarginChangePp = 100 * (totalReported(cash.map(({ val }) => val)) / actual.revenue -
    formation.operatingCashFlow / formationRevenue);
  return { status: "matched", operatingIncomeMarginChangePp, operatingCashMarginChangePp,
    cashConversionChangePp: operatingCashMarginChangePp - operatingIncomeMarginChangePp } as const;
}
