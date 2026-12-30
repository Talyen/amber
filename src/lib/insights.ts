import {
  type CompanySnapshot,
  type ComputedAnnual,
  measureShareTrend,
  computeRevenueCagr,
  formatCurrencyCompact,
  formatPct,
  isFinancialInstitution,
  supportsReverseDcf,
} from "./finance.ts";
import type { InsiderBuySummary, MaterialEventSummary } from "../data/filing-summaries.ts";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import type { ExploreEntry, SearchIndexEntry } from "@/data/search-index";

export type SignalTone = "positive" | "amber" | "negative" | "neutral";

export interface StandoutInsight {
  id: string;
  title: string;
  detail: string;
  tone: SignalTone;
}

export interface CompanyBriefingData {
  revenueCagr: number;
  netCash: number;
  standouts: StandoutInsight[];
}

const MAX_STANDOUTS = 4;

export function buildCompanyBriefing(
  company: CompanySnapshot,
  series: ComputedAnnual[],
  insiderTrades: InsiderTradeItem[]
): CompanyBriefingData {
  const latest = series[series.length - 1];
  const prev = series.length >= 2 ? series[series.length - 2] : null;
  const shareTrend = measureShareTrend(company.annuals);
  const capexPctRev = latest.revenue > 0 ? (latest.capex / latest.revenue) * 100 : 0;

  // Signals the page header already states, such as priced-in growth and a shrinking share count, stay out of this list.
  const standouts: StandoutInsight[] = [];

  if (supportsReverseDcf(company) && latest.sbcPctRevenue >= 10) {
    standouts.push({
      id: "sbc-drag",
      title:
        latest.sbcPctReportedFcf !== null
          ? `Employee stock comp absorbs ${formatPct(latest.sbcPctReportedFcf, false, 0)} of headline Free Cash Flow`
          : `Stock-based comp (${formatCurrencyCompact(latest.sbc)}) compounds negative headline FCF`,
      detail: `Standard screeners highlight ${formatCurrencyCompact(latest.reportedFcf)} in FCF, but ${company.ticker} issued ${formatCurrencyCompact(latest.sbc)} in stock compensation (${formatPct(latest.sbcPctRevenue)} of revenue).`,
      tone: latest.trueFcf < 0 ? "negative" : "amber",
    });
  }

  if (shareTrend && shareTrend.annualizedPct >= 2.2) {
    const { first, last, annualizedPct } = shareTrend;
    standouts.push({
      id: "dilution-headwind",
      title: `Diluted shares expanded +${annualizedPct.toFixed(1)}%/yr`,
      detail: `Share count grew from ${first.dilutedShares.toLocaleString("en-US")}M to ${last.dilutedShares.toLocaleString("en-US")}M, so business growth has to outrun ~${annualizedPct.toFixed(1)}%/yr of dilution just to keep per-share value flat.`,
      tone: "negative",
    });
  }

  if (prev && prev.capex > 0 && latest.capex / prev.capex >= 1.35 && capexPctRev >= 8) {
    const capexJump = ((latest.capex - prev.capex) / prev.capex) * 100;
    standouts.push({
      id: "capex-surge",
      title: `Capital spending surged +${capexJump.toFixed(0)}% to ${formatCurrencyCompact(latest.capex)}`,
      detail: `CapEx now equals ${formatPct(capexPctRev)} of revenue, temporarily depressing near-term Free Cash Flow while building capacity for future demand.`,
      tone: "amber",
    });
  }

  const buyTrades = insiderTrades.filter((t) => t.transactionType === "Buy");
  const sellTrades = insiderTrades.filter((t) => t.transactionType === "Sell");
  if (buyTrades.length > 0) {
    const buyTotal = buyTrades.reduce((s, t) => s + t.totalValue, 0);
    standouts.push({
      id: "insider-buy",
      title: `Insiders bought ${formatCurrencyCompact(buyTotal)} on the open market`,
      detail: `${buyTrades.length} recent SEC Form 4 open-market purchase(s) recorded, a notable signal of management conviction.`,
      tone: "positive",
    });
  } else if (sellTrades.length >= 3) {
    const sellTotal = sellTrades.reduce((s, t) => s + t.totalValue, 0);
    standouts.push({
      id: "insider-sell",
      title: `${formatCurrencyCompact(sellTotal)} in recent open-market insider sales`,
      detail: `${sellTrades.length} recent SEC Form 4 sales logged across executives/directors. Check the Insiders tab for individual transactions.`,
      tone: "neutral",
    });
  }

  if (company.filingDiffs.length > 0 && standouts.length < 3) {
    const topDiff = company.filingDiffs[0];
    standouts.push({
      id: "top-filing-diff",
      title: topDiff.headline,
      detail: topDiff.summary,
      tone: topDiff.materiality === "High" ? "amber" : "neutral",
    });
  }

  return {
    revenueCagr: computeRevenueCagr(company.annuals),
    netCash: company.cashAndEquiv - company.totalDebt,
    standouts: standouts.slice(0, MAX_STANDOUTS),
  };
}

export type IndexSortKey =
  | "earningsGrowth"
  | "salesGrowth"
  | "roic"
  | "marketCap"
  | "trueFcf"
  | "trueFcfMargin"
  | "sbcPctRevenue"
  | "netDilutionCagr"
  | "impliedCagr"
  | "impliedFiveYearIrr"
  | "fairValueUpsidePct"
  | "revenueCagr"
  | "ruleOf40"
  | "insiderBuyValue"
  | "insiderBuyDate"
  | "eventDate";

export function computeRuleOf40Score(entry: Pick<SearchIndexEntry, "revenueCagr" | "trueFcfMargin">): number {
  return Number(((entry.revenueCagr ?? 0) + entry.trueFcfMargin).toFixed(1));
}

export interface LensFilterContext {
  insiderBuySummaries?: Readonly<Record<string, InsiderBuySummary>>;
  materialEventSummaries?: Readonly<Record<string, MaterialEventSummary>>;
  insiderBuyTickers?: ReadonlySet<string>;
  materialEventTickers?: ReadonlySet<string>;
}

type LensEntry = Pick<SearchIndexEntry,
  "ticker" | "sector" | "valuationBusiness" | "marketCap" | "revenue" | "revenueCagr" | "trueFcf" | "trueFcfMargin" |
  "sbcPctRevenue" | "netDilutionCagr" | "fairValueUpsidePct"
> & { officialValuation?: ExploreEntry["officialValuation"] | SearchIndexEntry["officialValuation"] };

export function underpricedUpside(entry: Pick<LensEntry, "officialValuation">) {
  return entry.officialValuation?.status === "valued"
    ? entry.officialValuation.comparison.upside * 100
    : undefined;
}

export interface DiscoveryLens {
  id: string;
  title: string;
  subtitle: string;
  criteriaSummary: string;
  whyItMatters: string;
  defaultSortKey: IndexSortKey;
  defaultSortDir: "desc" | "asc";
  filter: (entry: LensEntry, ctx?: LensFilterContext) => boolean;
  sort: (a: LensEntry, b: LensEntry, ctx?: LensFilterContext) => number;
}

// Descending order used by the table, ranking exports, and link previews.
export function compareInsiderBuyDates(a: LensEntry, b: LensEntry, ctx?: LensFilterContext) {
  const first = ctx?.insiderBuySummaries?.[a.ticker];
  const second = ctx?.insiderBuySummaries?.[b.ticker];
  return (second?.latestDate ?? "").localeCompare(first?.latestDate ?? "") ||
    (second?.totalBuyValue ?? 0) - (first?.totalBuyValue ?? 0);
}

export function compareMaterialEventDates(a: LensEntry, b: LensEntry, ctx?: LensFilterContext) {
  const first = ctx?.materialEventSummaries?.[a.ticker];
  const second = ctx?.materialEventSummaries?.[b.ticker];
  return (second?.filingDate ?? "").localeCompare(first?.filingDate ?? "") || b.marketCap - a.marketCap;
}

export const DISCOVERY_LENSES: DiscoveryLens[] = [
  {
    id: "cash-machines",
    title: "Cash Machines",
    subtitle: "High real cash margins, low dilution",
    criteriaSummary: "True FCF margin >= 22%, Stock Comp <= 8% of revenue, revenue >= $500M",
    whyItMatters:
      "Businesses that convert >22% of revenue into real cash after stock comp tend to self-fund growth and weather downturns.",
    defaultSortKey: "trueFcf",
    defaultSortDir: "desc",
    filter: (c) =>
      !isFinancialInstitution(c) &&
      c.revenue >= 500 &&
      c.trueFcfMargin >= 22 &&
      c.trueFcfMargin <= 75 &&
      c.sbcPctRevenue <= 8,
    sort: (a, b) => b.trueFcf - a.trueFcf,
  },
  {
    id: "buyback-cannibals",
    title: "Buybacks",
    subtitle: "Steadily shrinking their share count",
    criteriaSummary: "Share change <= -1.5%/yr, positive True FCF, revenue >= $500M",
    whyItMatters:
      "Companies that retire 2%+ of their shares every year increase your ownership stake automatically, even when revenue grows modestly.",
    defaultSortKey: "netDilutionCagr",
    defaultSortDir: "asc",
    filter: (c) =>
      !isFinancialInstitution(c) &&
      c.revenue >= 500 &&
      (c.netDilutionCagr ?? 0) <= -1.5 &&
      c.trueFcf > 0,
    sort: (a, b) => (a.netDilutionCagr ?? 0) - (b.netDilutionCagr ?? 0),
  },
  {
    id: "underpriced",
    title: "Underpriced",
    subtitle: "Companies below their estimated five-year value",
    criteriaSummary: "At least 20% below Amber's estimated value at its dated close, with market cap >= $100B. Operating companies also need positive revenue growth and qualifying financial health.",
    whyItMatters:
      "Amber compares its estimated value with the closing price on the valuation date.",
    defaultSortKey: "fairValueUpsidePct",
    defaultSortDir: "desc",
    filter: (c) => {
      const official = c.officialValuation;
      if (official?.status !== "valued" || official.comparison.discount < 0.2) return false;
      if (official.bank) return c.marketCap >= 100_000;
      return official.withinResearchUniverse !== false &&
        (official.formationMarketCapUsd ?? 0) >= 100_000_000_000 &&
        typeof c.revenueCagr === "number" && c.revenueCagr > 0;
    },
    sort: (a, b) => (underpricedUpside(b) ?? -999) - (underpricedUpside(a) ?? -999),
  },
  {
    id: "rule-of-40",
    title: "Rule of 40",
    subtitle: "Revenue growth + True FCF margin >= 40%",
    criteriaSummary: "Rev CAGR + True FCF % >= 40, Rev CAGR >= 8%, True FCF % >= 10%, rev >= $500M",
    whyItMatters:
      "The classic growth-plus-profitability benchmark, upgraded to use True FCF after stock-based compensation instead of inflated headline cash flow.",
    defaultSortKey: "ruleOf40",
    defaultSortDir: "desc",
    filter: (c) =>
      !isFinancialInstitution(c) &&
      c.revenue >= 500 &&
      typeof c.revenueCagr === "number" &&
      c.revenueCagr >= 8 &&
      c.trueFcfMargin >= 10 &&
      c.trueFcfMargin <= 75 &&
      computeRuleOf40Score(c) >= 40,
    sort: (a, b) => computeRuleOf40Score(b) - computeRuleOf40Score(a),
  },
  {
    id: "hidden-dilution",
    title: "High SBC",
    subtitle: "Headline FCF masked by heavy stock comp",
    criteriaSummary: "SBC >= 12% of revenue, revenue >= $300M",
    whyItMatters:
      "Standard screeners ignore stock-based compensation. These companies look much more profitable before you count what employees are paid in equity.",
    defaultSortKey: "sbcPctRevenue",
    defaultSortDir: "desc",
    filter: (c) =>
      c.revenue >= 300 &&
      c.sbcPctRevenue >= 12 &&
      c.sbcPctRevenue <= 85,
    sort: (a, b) => b.sbcPctRevenue - a.sbcPctRevenue,
  },
  {
    id: "insider-buys",
    title: "Insider Buys",
    subtitle: "Recent open-market executive & director purchases",
    criteriaSummary: "Recent SEC Form 4 open-market purchase (Code P)",
    whyItMatters:
      "Executives sell shares for many reasons, but open-market purchases with personal cash signal conviction.",
    defaultSortKey: "insiderBuyDate",
    defaultSortDir: "desc",
    filter: (c, ctx) => Boolean(ctx?.insiderBuyTickers?.has(c.ticker)),
    sort: compareInsiderBuyDates,
  },
  {
    id: "material-events",
    title: "Material Events",
    subtitle: "Recent SEC Form 8-K leadership, M&A, or restructuring filings",
    criteriaSummary: "High-signal SEC Form 8-K (Items 1.01, 2.01, 2.05, 2.06, 4.02, 5.02)",
    whyItMatters:
      "Form 8-K filings disclose material corporate events between quarterly reports, including executive departures, acquisitions, and restructurings.",
    defaultSortKey: "eventDate",
    defaultSortDir: "desc",
    filter: (c, ctx) => Boolean(ctx?.materialEventTickers?.has(c.ticker)),
    sort: compareMaterialEventDates,
  },
];
