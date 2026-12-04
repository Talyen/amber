import research from "../data/generated/anthropic-research-valuation.json" with { type: "json" };
import sensitivities from "../data/generated/valuation-sensitivities-dec-2026.json" with { type: "json" };
import type { OfficialValuation } from "./official-valuation.ts";

export function companyValuationEvidence(ticker: string, cik: string | number | undefined | null, official: OfficialValuation) {
  const issuer = String(cik ?? "").padStart(10, "0");
  const symbol = ticker.toUpperCase();
  const sensitivity = official.status === "valued" ? sensitivities.find(row =>
    row.ticker === symbol && row.issuerId === issuer && row.asOf === official.valuationDate &&
    Math.abs(row.fairValue - official.fairValue) < .000001) : undefined;
  return {
    ...(research.ticker === symbol && research.issuerId === issuer ? { researchValuation: research } : {}),
    ...(sensitivity ? { valuationSensitivity: sensitivity } : {}),
  };
}
