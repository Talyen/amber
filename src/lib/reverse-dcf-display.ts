import { formatPct, type ReverseDcfResult } from "./finance.ts";

export function solvedReverseDcfGrowth(result: ReverseDcfResult | null): number | null {
  return result?.clamped === null ? result.impliedRevenueCagrPct : null;
}

export function formatReverseDcfGrowth(percent: number, bound: ReverseDcfResult["clamped"]): string {
  if (bound === "negative-ev") return "N/A";
  const prefix = bound === "high" ? ">" : bound === "low" ? "<" : "";
  return `${prefix}${formatPct(percent)}`;
}
