import { formatPct, type ReverseDcfResult } from "./finance.ts";

export function formatReverseDcfGrowth(percent: number, bound: ReverseDcfResult["clamped"]): string {
  if (bound === "negative-ev") return "N/A";
  const prefix = bound === "high" ? ">" : bound === "low" ? "<" : "";
  return `${prefix}${formatPct(percent)}`;
}
