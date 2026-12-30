import { operatingWithheldReason } from "./operating-valuation/withheld-reason.ts";
import type { SensitivityEffect } from "./operating-valuation/sensitivities.ts";
import type { MaterialAcquisition, OperatingCompanyShadow } from "./operating-valuation/company-shadow.ts";
import type { BankValuationEstimate } from "./bank-valuation/model.ts";
import type { ReitValuationEstimate } from "./valuation-models/reit-model.ts";

type Identity = { ticker: string; issuerId: string | null; securityId: string | null };
export type OfficialValuation = Identity & (
  | { status: "unavailable"; reason: string }
  | {
      status: "valued";
      method: string;
      modelVersion: string;
      currency: "USD";
      valuationDate: string;
      fiveYearTarget: number;
      fairValue: number;
      entryCeiling: number;
      hurdleRate: number;
      comparison: { price: number; date: string; discount: number; upside: number };
      filingPeriodEnd: string;
      filingAcceptedAt: string;
      filingAccession?: string;
      sensitivityEffects?: SensitivityEffect[];
      provisional: boolean;
      withinResearchUniverse?: boolean;
      formationMarketCapUsd?: number;
      healthStatus?: string;
      materialAcquisition?: MaterialAcquisition;
      operating?: { referenceRevenueGrowth?: number; annualizedOperatingEarningsPerShare?: number };
      bank?: BankValuationEstimate & { tangibleBookPerShare: number };
      reit?: ReitValuationEstimate & { ffoPerShare: number; ffoGrowthRate: number; dividendPayoutRatio: number };
    }
);

export function officialValuation(
  ticker: string,
  issuer: string | number | null | undefined,
  operating?: OperatingCompanyShadow,
): OfficialValuation {
  const digits = String(issuer ?? "").trim();
  const identity = {
    ticker: ticker.toUpperCase(),
    issuerId: /^\d{1,10}$/.test(digits) ? digits.padStart(10, "0") : null,
    securityId: operating?.securityId ?? null,
  };
  if (!operating) return { ...identity, status: "unavailable", reason: "No published valuation for this share class." };
  if (operating.status === "withheld") return { ...identity, status: "unavailable", reason: operatingWithheldReason(operating.reason) };
  const target = operating.targets.find((item) => item.years === 5);
  if (!target) return { ...identity, status: "unavailable", reason: "Five-year estimate unavailable." };
  return {
    ...identity,
    status: "valued",
    method: target.method,
    modelVersion: operating.modelVersion ?? "operating-five-year-v1",
    currency: "USD",
    valuationDate: operating.formationSession,
    fiveYearTarget: target.futureUsdPerShare,
    fairValue: target.currentEquivalentUsdPerShare,
    entryCeiling: target.entryCeilingUsdPerShare,
    hurdleRate: operating.benchmarkRate,
    comparison: {
      price: operating.formationPriceUsdPerShare,
      date: operating.formationSession,
      discount: 1 - operating.formationPriceUsdPerShare / target.currentEquivalentUsdPerShare,
      upside: target.currentEquivalentUsdPerShare / operating.formationPriceUsdPerShare - 1,
    },
    ...(operating.sensitivityEffects ? { sensitivityEffects: operating.sensitivityEffects } : {}),
    filingPeriodEnd: operating.filingPeriodEnd,
    filingAcceptedAt: operating.filingAcceptedAt,
    ...(operating.filingAccession ? { filingAccession: operating.filingAccession } : {}),
    provisional: operating.provisional,
    formationMarketCapUsd: operating.capitalizationUsd,
    ...(operating.withinResearchUniverse !== undefined ? { withinResearchUniverse: operating.withinResearchUniverse } : {}),
    ...(operating.healthStatus ? { healthStatus: operating.healthStatus } : {}),
    ...(operating.materialAcquisition ? { materialAcquisition: operating.materialAcquisition } : {}),
    ...(operating.fiveYearOperatingCheck || operating.scenarioOperatingEarningsPerShare ? {
      operating: {
        ...(operating.fiveYearOperatingCheck ? { referenceRevenueGrowth: operating.fiveYearOperatingCheck.filedSalesGrowth } : {}),
        ...(operating.scenarioOperatingEarningsPerShare ? { annualizedOperatingEarningsPerShare: operating.scenarioOperatingEarningsPerShare } : {}),
      },
    } : {}),
  };
}
