import {
  type CompanySnapshot,
  type ComputedAnnual,
  computeLatestRevenueGrowth,
  measureShareTrend,
  computeRevenueCagr,
  formatCurrencyCompact,
  formatPct,
  getValuationBusiness,
  isFinancialInstitution,
} from "./finance.ts";
import type { InsiderBuySummary, MaterialEventSummary } from "../data/filing-summaries.ts";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import type { ExploreEntry, SearchIndexEntry } from "@/data/search-index";

export type PillarTone = "positive" | "amber" | "negative" | "neutral";

export interface BriefingPillar {
  id: "growth" | "cash" | "balance" | "expectations";
  question: string;
  verdict: string;
  headlineStat: string;
  explanation: string;
  tone: PillarTone;
  actionTab?: "fcf" | "dcf" | "diffs";
  actionLabel?: string;
}

export interface StandoutInsight {
  id: string;
  tag: string;
  title: string;
  detail: string;
  tone: PillarTone;
}

export interface CompanyBriefingData {
  revenueCagr: number;
  latestRevGrowth: number | null;
  netCash: number;
  capexPctRev: number;
  realityCheckSummary: string;
  pillars: BriefingPillar[];
  standouts: StandoutInsight[];
}

export function buildCompanyBriefing(
  company: CompanySnapshot,
  series: ComputedAnnual[],
  impliedCagr: number | null,
  insiderTrades: InsiderTradeItem[]
): CompanyBriefingData {
  const latest = series[series.length - 1];
  const fiscal = series.filter(row => row.fiscalYear !== "TTM");
  const firstFiscal = fiscal[0];
  const lastFiscal = fiscal.at(-1);
  const prev = series.length >= 2 ? series[series.length - 2] : null;
  const revenueCagr = computeRevenueCagr(company.annuals);
  const latestRevGrowth = computeLatestRevenueGrowth(company.annuals);
  const shareTrend = measureShareTrend(company.annuals);
  const dilutionCagr = shareTrend?.annualizedPct ?? 0;
  const netCash = company.cashAndEquiv - company.totalDebt;
  const capexPctRev = latest.revenue > 0 ? (latest.capex / latest.revenue) * 100 : 0;
  const usesSectorValuation = isFinancialInstitution(company) || getValuationBusiness(company) === "financing-exposed";

  // 1. Growth Pillar
  const growthPillar: BriefingPillar = {
    id: "growth",
    question: "Is the business growing?",
    verdict:
      revenueCagr >= 20
        ? "Fast Compounder"
        : revenueCagr >= 10
          ? "Healthy Growth"
          : revenueCagr >= 3
            ? "Steady Mature"
            : "Slowing / Flat",
    headlineStat: `${formatPct(revenueCagr, true)} / yr`,
    explanation: firstFiscal && lastFiscal ? `Fiscal revenue went from ${formatCurrencyCompact(firstFiscal.revenue)} to ${formatCurrencyCompact(lastFiscal.revenue)}${
      latestRevGrowth !== null
        ? ` (${formatPct(latestRevGrowth, true)} in the latest full year).`
        : "."
    }` : "Fiscal revenue history is unavailable.",
    tone:
      revenueCagr >= 12
        ? "positive"
        : revenueCagr >= 4
          ? "neutral"
          : "negative",
  };

  // 2. Cash Quality Pillar
  const cashPillar: BriefingPillar = {
    id: "cash",
    question: "Does it generate real cash?",
    verdict:
      latest.trueFcfMargin >= 22 && latest.sbcPctRevenue < 8
        ? "Cash Machine"
        : latest.trueFcf > 0 && latest.sbcPctRevenue >= 12
          ? "SBC-Heavy Cash"
          : latest.trueFcf > 0
            ? "Cash Generative"
            : capexPctRev >= 15
              ? "Heavy Reinvestment"
              : "Cash Burn (After SBC)",
    headlineStat: `${formatPct(latest.trueFcfMargin)} margin`,
    explanation:
      latest.trueFcf >= 0
        ? `Keeps ${formatPct(latest.trueFcfMargin)} of revenue as real cash (${formatCurrencyCompact(latest.trueFcf)}) after capital spending and employee stock grants.`
        : `Reported ${formatCurrencyCompact(latest.reportedFcf)} in headline FCF, but ${formatCurrencyCompact(latest.sbc)} in stock comp leaves real cash negative.`,
    tone:
      latest.trueFcfMargin >= 18
        ? "positive"
        : latest.trueFcf > 0
          ? "amber"
          : "negative",
    actionTab: "fcf",
    actionLabel: "Inspect cash breakdown →",
  };

  // 3. Balance Sheet Pillar
  const netCashToMktCap =
    company.marketCap > 0 ? (netCash / company.marketCap) * 100 : 0;
  const debtCapacityBase = Math.max(0, latest.trueFcf);
  const balancePillar: BriefingPillar = {
    id: "balance",
    question: "Is the balance sheet safe?",
    verdict:
      netCash > 0
        ? "Net Cash Fortress"
        : Math.abs(netCash) < Math.max(debtCapacityBase * 2.5, company.marketCap * 0.08)
          ? "Manageable Debt"
          : "Leveraged",
    headlineStat:
      netCash >= 0
        ? `+${formatCurrencyCompact(netCash)} net cash`
        : `${formatCurrencyCompact(Math.abs(netCash))} net debt`,
    explanation: `Holds ${formatCurrencyCompact(company.cashAndEquiv)} in cash & short-term investments against ${formatCurrencyCompact(company.totalDebt)} in total debt${
      netCashToMktCap > 5 ? ` (${formatPct(netCashToMktCap)} of market cap in net cash).` : "."
    }`,
    tone:
      netCash > 0
        ? "positive"
        : Math.abs(netCash) < Math.max(debtCapacityBase * 3, company.marketCap * 0.1)
          ? "neutral"
          : "amber",
  };

  // 4. Market Expectations Pillar
  const growthGap = impliedCagr === null ? 0 : impliedCagr - revenueCagr;
  const expectationsPillar: BriefingPillar = {
    id: "expectations",
    question: "What is the stock pricing in?",
    verdict:
      impliedCagr === null ? usesSectorValuation ? "Sector-specific valuation" : "Priced-in growth unavailable" : impliedCagr >= 22
        ? "Priced for Perfection"
        : growthGap > 4
          ? "Expects Acceleration"
          : growthGap < -4
            ? "Conservative Bar"
            : "In Line With History",
    headlineStat: impliedCagr === null ? "N/A" : `${formatPct(impliedCagr)} / yr`,
    explanation: impliedCagr === null ? usesSectorValuation
      ? "Use sector-specific metrics and the earnings scenario for this company."
      : "See Reverse DCF for the baseline assumptions and solver status."
      : `Today's price implies ${formatPct(impliedCagr)} annual revenue growth for the next 10 years, compared to ${formatPct(revenueCagr)}/yr historically.`,
    tone:
      (impliedCagr !== null && impliedCagr >= 22) || growthGap > 6
        ? "amber"
        : growthGap < -3
          ? "positive"
          : "neutral",
    actionTab: "dcf",
    actionLabel: "Test your own assumptions →",
  };

  // Standout Takeaways ("Things you didn't even know to look for")
  const standouts: StandoutInsight[] = [];

  if (Math.abs(growthGap) >= 4) {
    standouts.push({
      id: "growth-gap",
      tag: "Expectation Gap",
      title:
        growthGap > 0
          ? `The market expects growth to accelerate by +${growthGap.toFixed(1)} pts/yr`
          : `The market is pricing in a slowdown from ${formatPct(revenueCagr)} to ${formatPct(impliedCagr)}/yr`,
      detail:
        growthGap > 0
          ? `Over recent fiscal years ${company.ticker} compounded revenue at ${formatPct(revenueCagr)}/yr, but its current Enterprise Value requires ${formatPct(impliedCagr)}/yr for a decade.`
          : `${company.ticker} grew revenue at ${formatPct(revenueCagr)}/yr historically; even if growth moderates to ${formatPct(impliedCagr)}/yr, today's valuation still works under baseline assumptions.`,
      tone: growthGap > 6 ? "amber" : "positive",
    });
  }

  if (impliedCagr !== null && latest.sbcPctRevenue >= 10) {
    standouts.push({
      id: "sbc-drag",
      tag: "Hidden Cost",
      title:
        latest.sbcPctReportedFcf !== null
          ? `Employee stock comp absorbs ${formatPct(latest.sbcPctReportedFcf, false, 0)} of headline Free Cash Flow`
          : `Stock-based comp (${formatCurrencyCompact(latest.sbc)}) compounds negative headline FCF`,
      detail: `Standard screeners highlight ${formatCurrencyCompact(latest.reportedFcf)} in FCF, but ${company.ticker} issued ${formatCurrencyCompact(latest.sbc)} in stock compensation (${formatPct(latest.sbcPctRevenue)} of revenue).`,
      tone: latest.trueFcf < 0 ? "negative" : "amber",
    });
  }

  if (shareTrend && dilutionCagr <= -1.2) {
    standouts.push({
      id: "buyback-cannibal",
      tag: "Shareholder Tailwind",
      title: `Share count shrank ${Math.abs(dilutionCagr).toFixed(1)}%/yr`,
      detail: `${company.name} reduced diluted shares from ${shareTrend.first.dilutedShares.toLocaleString("en-US")}M to ${shareTrend.last.dilutedShares.toLocaleString("en-US")}M, giving existing owners a larger slice of future cash flows automatically.`,
      tone: "positive",
    });
  } else if (shareTrend && dilutionCagr >= 2.2) {
    standouts.push({
      id: "dilution-headwind",
      tag: "Ownership Dilution",
      title: `Diluted shares expanded +${dilutionCagr.toFixed(1)}%/yr`,
      detail: `Share count grew from ${shareTrend.first.dilutedShares.toLocaleString("en-US")}M to ${shareTrend.last.dilutedShares.toLocaleString("en-US")}M, so business growth has to outrun ~${dilutionCagr.toFixed(1)}%/yr of dilution just to keep per-share value flat.`,
      tone: "negative",
    });
  }

  if (prev && prev.capex > 0 && latest.capex / prev.capex >= 1.35 && capexPctRev >= 8) {
    const capexJump = ((latest.capex - prev.capex) / prev.capex) * 100;
    standouts.push({
      id: "capex-surge",
      tag: "Capital Cycle",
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
      tag: "Insider Signal",
      title: `Insiders bought ${formatCurrencyCompact(buyTotal)} on the open market`,
      detail: `${buyTrades.length} recent SEC Form 4 open-market purchase(s) recorded, a notable signal of management conviction.`,
      tone: "positive",
    });
  } else if (sellTrades.length >= 3) {
    const sellTotal = sellTrades.reduce((s, t) => s + t.totalValue, 0);
    standouts.push({
      id: "insider-sell",
      tag: "Insider Activity",
      title: `${formatCurrencyCompact(sellTotal)} in recent open-market insider sales`,
      detail: `${sellTrades.length} recent SEC Form 4 sales logged across executives/directors. Check the Insiders tab for individual transactions.`,
      tone: "neutral",
    });
  }

  if (company.filingDiffs.length > 0 && standouts.length < 3) {
    const topDiff = company.filingDiffs[0];
    standouts.push({
      id: "top-filing-diff",
      tag: `SEC ${topDiff.filingType}`,
      title: topDiff.headline,
      detail: topDiff.summary,
      tone: topDiff.materiality === "High" ? "amber" : "neutral",
    });
  }

  // Build a single blunt, plain-English Pre-Buy Reality Check sentence
  const expectationsClause =
    impliedCagr === null ? `Revenue grew ${formatPct(revenueCagr)}/yr historically`
      : impliedCagr >= 22
      ? `Priced for ${formatPct(impliedCagr)}/yr revenue growth for a decade (vs. ${formatPct(revenueCagr)}/yr historically)`
      : growthGap > 4
        ? `Today's price requires growth to accelerate from ${formatPct(revenueCagr)}/yr to ${formatPct(impliedCagr)}/yr for 10 years`
        : growthGap < -4
          ? `Pricing in a slowdown to ${formatPct(impliedCagr)}/yr (vs. ${formatPct(revenueCagr)}/yr historically)`
          : `Pricing in ${formatPct(impliedCagr)}/yr revenue growth over 10 years (in line with ${formatPct(revenueCagr)}/yr history)`;

  const highDiff = company.filingDiffs.find((d) => d.materiality === "High");
  let secondaryClause = "";
  if (buyTrades.length > 0) {
    const buyTotal = buyTrades.reduce((s, t) => s + t.totalValue, 0);
    secondaryClause = `, while insiders bought ${formatCurrencyCompact(buyTotal)} on the open market.`;
  } else if (highDiff) {
    secondaryClause = `, with a high-signal ${highDiff.filingType} change in ${highDiff.category}.`;
  } else if (dilutionCagr <= -1.5) {
    secondaryClause = `, while diluted share count fell ${Math.abs(dilutionCagr).toFixed(1)}%/yr.`;
  } else if (impliedCagr !== null && latest.sbcPctRevenue >= 12 && latest.sbcPctReportedFcf !== null) {
    secondaryClause = `, while stock comp absorbs ${formatPct(latest.sbcPctReportedFcf, false, 0)} of headline FCF.`;
  } else if (latest.sbcPctRevenue >= 12) {
    secondaryClause = `, while stock comp costs ${formatPct(latest.sbcPctRevenue)} of revenue.`;
  } else if (dilutionCagr >= 2.2) {
    secondaryClause = `, while diluted shares expanded +${dilutionCagr.toFixed(1)}%/yr.`;
  } else if (impliedCagr === null) {
    secondaryClause = ".";
  } else {
    secondaryClause = `, converting ${formatPct(latest.trueFcfMargin)} of revenue into real cash.`;
  }

  const realityCheckSummary = `${expectationsClause}${secondaryClause}`;

  return {
    revenueCagr,
    latestRevGrowth,
    netCash,
    capexPctRev,
    realityCheckSummary,
    pillars: usesSectorValuation ? [growthPillar, expectationsPillar] : [growthPillar, cashPillar, balancePillar, expectationsPillar],
    standouts: standouts.slice(0, 4),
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
