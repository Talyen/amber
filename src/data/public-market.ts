import {
  getFilingDiffsForTickers,
  getInsiderBuySummaries,
  getInsiderTradesForTickers,
  getMaterialEventSummaries,
  getRecentFilingDiffs,
  getRecentMarketInsiders,
  getSearchIndexSource,
} from "@/data/repository";
import { screenCompaniesForAgent, sectorSlug, type AgentScreenerFilters } from "@/lib/agentic-data";
import type { LensFilterContext } from "@/lib/insights";

export async function getPublicLensContext(lens?: string): Promise<LensFilterContext | undefined> {
  if (lens === "insider-buys") {
    const insiderBuySummaries = await getInsiderBuySummaries();
    return { insiderBuySummaries, insiderBuyTickers: new Set(Object.keys(insiderBuySummaries)) };
  }
  if (lens === "material-events") {
    const materialEventSummaries = await getMaterialEventSummaries();
    return { materialEventSummaries, materialEventTickers: new Set(Object.keys(materialEventSummaries)) };
  }
}

export async function getPublicScreener(filters: AgentScreenerFilters, order: "market_cap" | "lens" = "market_cap") {
  const [{ rows, withValuation }, context] = await Promise.all([
    getSearchIndexSource(),
    getPublicLensContext(filters.lens),
  ]);
  const result = screenCompaniesForAgent(rows, filters, context, withValuation, order);
  const sector = filters.sector?.toLowerCase();
  const matchedSector = sector && rows.find(row => row.sector.toLowerCase() === sector || sectorSlug(row.sector) === sector)?.sector;
  return { result, sector: matchedSector ?? filters.sector };
}

export function isPublicSignalType(type: unknown): type is "all" | "diffs" | "insiders" {
  return type === "all" || type === "diffs" || type === "insiders";
}

export async function getPublicSignals({
  ticker, type, limit,
}: {
  ticker?: string;
  type: "all" | "diffs" | "insiders";
  limit: number;
}) {
  const [diffs, buys] = await Promise.all([
    type === "insiders" ? [] : ticker ? getFilingDiffsForTickers([ticker], limit) : getRecentFilingDiffs(limit),
    type === "diffs" ? [] : ticker
      ? getInsiderTradesForTickers([ticker], limit, true)
      : getRecentMarketInsiders().then((trades) => trades.filter((trade) => trade.transactionType === "Buy")),
  ]);
  return { diffs: diffs.slice(0, limit), buys: buys.slice(0, limit) };
}

/** The same index rows the sector pages read, so API medians match the site. */
export async function getSectorRows() {
  return (await getSearchIndexSource()).rows;
}
