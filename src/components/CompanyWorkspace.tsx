"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Banknote,
  Calculator,
  Check,
  ChevronRight,
  Download,
  FileDiff,
  FileText,
  GitCompareArrows,
  LayoutDashboard,
  Link2,
  MoreHorizontal,
  PieChart,
  Sparkles,
  Star,
  Table2,
  UserCheck,
} from "lucide-react";
import {
  type CompanySnapshot,
  computeCompanyValuation,
  computeFinancialSectorMetrics,
  computeQuarterlyMomentum,
  computeShareholderYieldMetrics,
  formatCurrencyCompact,
  formatPct,
  getValuationBusiness,
  isFinancialInstitution as checkFinancialInstitution,
  isReit as checkIsReit,
} from "@/lib/finance";
import { formatReverseDcfGrowth, solvedReverseDcfGrowth } from "@/lib/reverse-dcf-display";
import { valuationModelFromUrl } from "@/lib/valuation-link";
import { useWatchlist } from "@/lib/watchlist";
import type { SectorPeer } from "@/data/search-index";
import type { SectorBenchmark } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { FilingCadenceSelector } from "@/components/FilingCadenceSelector";
import { CompanyBriefing } from "@/components/CompanyBriefing";
import { MoatQualityCard } from "@/components/MoatQualityCard";
import { RevenueSankey } from "@/components/RevenueSankey";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import { MetricHint } from "@/components/MetricHint";
import { SectorPeersTable } from "@/components/SectorPeersTable";
import { SiteFooter } from "@/components/SiteFooter";
import { buildCompanyBriefing } from "@/lib/insights";
import { describeOperatingCheck } from "@/lib/operating-valuation/five-year-operating-check";
import { operatingWithheldReason } from "@/lib/operating-valuation/withheld-reason";
import type { OperatingCompanyShadow } from "@/lib/operating-valuation/company-shadow";
import type { OfficialValuation } from "@/lib/official-valuation";
import { CompanyValuationEvidence } from "@/components/CompanyValuationEvidence";
import { companyValuationEvidence } from "@/lib/valuation-evidence";
import { OfficialValuationScenario } from "@/components/OfficialValuationScenario";

const usdPerShare = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const menuItemClass = "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer";

const loadTrueFcfChart = () => import("@/components/TrueFcfChart").then((m) => m.TrueFcfChart);
const loadBuybackRealityCard = () => import("@/components/BuybackRealityCard").then((m) => m.BuybackRealityCard);
const loadFinancialLedgerTable = () => import("@/components/FinancialLedgerTable").then((m) => m.FinancialLedgerTable);
const loadReverseDcfStudio = () => import("@/components/ReverseDcfStudio").then((m) => m.ReverseDcfStudio);
const loadScenarioBuilder = () => import("@/components/ScenarioBuilder").then((m) => m.ScenarioBuilder);
const loadPriceVsFundamentalsChart = () => import("@/components/PriceVsFundamentalsChart").then((m) => m.PriceVsFundamentalsChart);
const loadHistoricalValuationBands = () => import("@/components/HistoricalValuationBands").then((m) => m.HistoricalValuationBands);
const loadFilingDiffRadar = () => import("@/components/FilingDiffRadar").then((m) => m.FilingDiffRadar);
const loadInsiderRadar = () => import("@/components/InsiderRadar").then((m) => m.InsiderRadar);

const TrueFcfChart = dynamic(loadTrueFcfChart);
const BuybackRealityCard = dynamic(loadBuybackRealityCard);
const FinancialLedgerTable = dynamic(loadFinancialLedgerTable);
const ReverseDcfStudio = dynamic(loadReverseDcfStudio);
const ScenarioBuilder = dynamic(loadScenarioBuilder);
const PriceVsFundamentalsChart = dynamic(loadPriceVsFundamentalsChart);
const HistoricalValuationBands = dynamic(loadHistoricalValuationBands);
const FilingDiffRadar = dynamic(loadFilingDiffRadar);
const FilingAlertModal = dynamic(() => import("@/components/FilingAlertModal").then((m) => m.FilingAlertModal));
const InsiderRadar = dynamic(loadInsiderRadar);

function preloadTabChunks(tab: ActiveTab) {
  if (tab === "fcf") {
    void loadTrueFcfChart();
    void loadBuybackRealityCard();
    void loadFinancialLedgerTable();
  } else if (tab === "dcf") {
    void loadPriceVsFundamentalsChart();
    void loadHistoricalValuationBands();
    void loadScenarioBuilder();
    void loadReverseDcfStudio();
  } else if (tab === "diffs") {
    void loadFilingDiffRadar();
  } else if (tab === "insiders") {
    void loadInsiderRadar();
  }
}

type ActiveTab = "overview" | "fcf" | "dcf" | "diffs" | "insiders";

/** Readable tab names people type or share, mapped to the internal tab ids. */
const TAB_ALIASES: Record<string, ActiveTab> = {
  valuation: "dcf",
  cash: "fcf",
  dilution: "fcf",
  filings: "diffs",
};

interface CompanyWorkspaceProps {
  company: CompanySnapshot;
  hasFreshQuote: boolean;
  insiderTrades?: InsiderTradeItem[];
  sectorBenchmark?: SectorBenchmark | null;
  sectorPeers?: SectorPeer[];
  sectorPath: string | null;
  relatedComparisons: { slug: string; label: string }[];
  initialTab?: ActiveTab;
  operatingPreview?: OperatingCompanyShadow;
  officialValuation: OfficialValuation;
}

export function CompanyWorkspace({
  company,
  hasFreshQuote,
  insiderTrades = [],
  sectorBenchmark = null,
  sectorPeers = [],
  sectorPath,
  relatedComparisons,
  initialTab = "overview",
  operatingPreview,
  officialValuation,
}: CompanyWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<ActiveTab>(initialTab);
  const [valuationMode, setValuationMode] = useState<"scenario" | "reverse">("scenario");
  const [builderOpen, setBuilderOpen] = useState(false);
  const [fcfCadence, setFcfCadence] = useState<"annual" | "quarterly">("annual");
  const quarterlyMomentum = useMemo(
    () => computeQuarterlyMomentum(company.quarterlyFinancials ?? []),
    [company.quarterlyFinancials]
  );
  const quarterlyLedger = fcfCadence === "quarterly" && quarterlyMomentum.quarters.length >= 4
    ? quarterlyMomentum.quarters : null;
  const yoyRevByQuarter = useMemo(() => {
    const map: Record<string, number | null> = {};
    for (const q of quarterlyMomentum.quarters) {
      map[q.fiscalYear] = q.yoyRevenueGrowthPct;
    }
    return map;
  }, [quarterlyMomentum.quarters]);
  const [restoredLocation, setRestoredLocation] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [manualCopy, setManualCopy] = useState("");
  const copyField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (manualCopy) {
      copyField.current?.focus();
      copyField.current?.select();
    }
  }, [manualCopy]);
  const copyMenuRef = useRef<HTMLDivElement>(null);
  const watchlist = useWatchlist();
  const evidence = companyValuationEvidence(company.ticker, company.cik, officialValuation);
  const isStarred = watchlist.has(company.ticker);
  const fiveYearResearchTarget = operatingPreview?.status === "valued"
    ? operatingPreview.targets.find((target) => target.years === 5)
    : undefined;

  useEffect(() => {
    if (!copyMenuOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (copyMenuRef.current && !copyMenuRef.current.contains(e.target as Node)) {
        setCopyMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setCopyMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [copyMenuOpen]);

  // Restore the tab and valuation model independently for older shared links.
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const params = new URLSearchParams(window.location.search);
      if (params.get("cadence") === "quarterly") setFcfCadence("quarterly");
      const rawTab = params.get("tab");
      const tabParam = rawTab ? (TAB_ALIASES[rawTab] ?? rawTab) : null;
      const model = valuationModelFromUrl(params);
      if (model) {
        setValuationMode(model);
        setBuilderOpen(true);
      }
      if (
        tabParam === "overview" ||
        tabParam === "dcf" ||
        tabParam === "diffs" ||
        tabParam === "fcf" ||
        tabParam === "insiders"
      ) {
        setActiveTab(tabParam);
      } else if (model) {
        setActiveTab("dcf");
      }
      setRestoredLocation(true);
    });
    return () => {
      active = false;
    };
  }, []);

  // Commit the shareable URL before the selected tab can be painted or reloaded.
  useLayoutEffect(() => {
    if (!restoredLocation) return;
    const url = new URL(window.location.href);
    const isDefaultFilingTab = activeTab === "diffs" && initialTab === "diffs";
    const isDefaultOverview = activeTab === "overview" && initialTab === "overview" && !valuationModelFromUrl(url.searchParams);
    if (isDefaultFilingTab || isDefaultOverview) {
      url.searchParams.delete("tab");
    } else {
      url.searchParams.set("tab", activeTab);
    }
    if (activeTab === "dcf" && builderOpen) url.searchParams.set("model", valuationMode);
    else url.searchParams.delete("model");
    if (activeTab === "fcf" && fcfCadence === "quarterly") url.searchParams.set("cadence", fcfCadence);
    else url.searchParams.delete("cadence");
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [activeTab, initialTab, restoredLocation, valuationMode, fcfCadence, builderOpen]);

  // Keyboard shortcuts: 1–5 switch analysis tabs when not focused in an input
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "1") setActiveTab("overview");
      else if (e.key === "2") setActiveTab("fcf");
      else if (e.key === "3") setActiveTab("dcf");
      else if (e.key === "4") setActiveTab("diffs");
      else if (e.key === "5") setActiveTab("insiders");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Load @microsoft/focusgroup-polyfill only when native focusgroup is unsupported
  useEffect(() => {
    if (
      typeof window !== "undefined" &&
      typeof HTMLElement !== "undefined" &&
      !Object.hasOwn(HTMLElement.prototype, "focusGroup")
    ) {
      import("@microsoft/focusgroup-polyfill")
        .then((mod) => {
          if (typeof mod.polyfill === "function") {
            mod.polyfill(document.body);
          }
        })
        .catch(() => {
          // Graceful fallback: native button click/Tab navigation still works
        });
    }
  }, []);

  const { series, latest, enterpriseValue, netDilutionCagr, reverseDcf, defaultDcf } =
    useMemo(() => computeCompanyValuation(company), [company]);
  const impliedGrowth = solvedReverseDcfGrowth(reverseDcf);
  const latestFy = useMemo(() => {
    const fy = series.filter((s) => s.fiscalYear !== "TTM");
    return fy[fy.length - 1] ?? latest;
  }, [series, latest]);
  const isFinancialInstitution = checkFinancialInstitution(company);
  const isReitCompany = checkIsReit(company);
  const valuationBusiness = getValuationBusiness(company);
  const financialMetrics = useMemo(
    () => (isFinancialInstitution ? computeFinancialSectorMetrics(company) : null),
    [company, isFinancialInstitution]
  );
  const shareholderYield = useMemo(
    () => computeShareholderYieldMetrics(company),
    [company]
  );
  const operatingEarningsMultiple = useMemo(
    () => !isFinancialInstitution ? computeFinancialSectorMetrics(company).peRatio : null,
    [company, isFinancialInstitution]
  );
  const evToTrueFcf =
    !isFinancialInstitution && enterpriseValue > 0 && latest.trueFcf > 0
      ? enterpriseValue / latest.trueFcf
      : null;
  const sectorValuationMultiple = isReitCompany
    ? financialMetrics?.priceToFfo
    : isFinancialInstitution
      ? financialMetrics?.priceToTbv
      : (evToTrueFcf ?? operatingEarningsMultiple);
  // Show EV / True FCF as the primary operating multiple (with trailing P/E as context), falling back to P/E when True FCF <= 0.
  const valuationMetricLabel = isReitCompany
    ? "Price / FFO"
    : isFinancialInstitution
      ? "Price / tangible book"
      : evToTrueFcf !== null
        ? "EV / True FCF"
        : "Price / earnings";
  const valuationMetricHint = !isFinancialInstitution && evToTrueFcf !== null
    ? "Enterprise value divided by True Free Cash Flow (FCF minus stock-based compensation)."
    : undefined;
  const valuationMetricDetail = !isFinancialInstitution && evToTrueFcf !== null && operatingEarningsMultiple !== null && operatingEarningsMultiple > 0
    ? `Trailing P/E ${operatingEarningsMultiple.toFixed(1)}×`
    : undefined;

  const briefing = useMemo(
    () =>
      buildCompanyBriefing(
        company,
        series,
        impliedGrowth,
        insiderTrades
      ),
    [company, series, impliedGrowth, insiderTrades]
  );

  const fiscalSeries = series.filter((row) => row.fiscalYear !== "TTM");
  const firstFiscal = fiscalSeries[0];
  const lastFiscal = fiscalSeries.at(-1);
  const amberUpsidePct = officialValuation.status === "valued"
    ? company.price > 0
      ? (officialValuation.fairValue / company.price - 1) * 100
      : officialValuation.comparison.upside * 100
    : null;
  const impliedGrowthPct = reverseDcf && reverseDcf.clamped !== "negative-ev" ? reverseDcf.impliedRevenueCagrPct : null;
  const compareHref = `/compare?t=${[
    company.ticker,
    ...(sectorPeers.length > 0 ? sectorPeers.map((p) => p.ticker) : ["NVDA", "MSFT", "AAPL", "COST", "META"])
      .filter((t) => t !== company.ticker)
      .slice(0, 3),
  ].join(",")}`;

  async function copyCompanyExport(kind: "link" | "text" | "markdown" | "ai") {
    let content = window.location.href;
    if (kind !== "link") {
      const { buildTickerPlainText, buildTickerMarkdown, buildTickerAiContext } = await import("@/lib/export-markdown");
      const build = { text: buildTickerPlainText, markdown: buildTickerMarkdown, ai: buildTickerAiContext }[kind];
      content = build(company, series, impliedGrowth, window.location.origin, officialValuation);
    }
    setCopyMenuOpen(false);
    try {
      await navigator.clipboard.writeText(content);
      setManualCopy("");
      setCopiedLabel({ link: "Link Copied", text: "Copied Text", markdown: "Copied Markdown", ai: "Copied for AI" }[kind]);
      window.setTimeout(() => setCopiedLabel(null), 1800);
    } catch {
      setManualCopy(content);
      copyField.current?.select();
    }
  }

  const tabs: Array<{
    id: ActiveTab;
    label: string;
    icon: typeof LayoutDashboard;
    badge?: string;
  }> = [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    { id: "fcf", label: isFinancialInstitution ? "SBC & Dilution" : "Cash & Dilution", icon: Banknote },
    { id: "dcf", label: "Valuation", icon: Calculator },
    {
      id: "diffs",
      label: "Filing Diffs",
      icon: FileDiff,
      badge: String(company.filingDiffs.length),
    },
    {
      id: "insiders",
      label: "Insiders",
      icon: UserCheck,
      badge: insiderTrades.length > 0 ? String(insiderTrades.length) : undefined,
    },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeTicker={company.ticker} />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-4 sm:px-6 sm:pt-5">
        <section className="pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-secondary)]">
              <span className="font-ticker font-semibold text-[var(--amber)]">{company.ticker}</span>
              <span aria-hidden="true">·</span>
              <span className="font-ticker">{company.exchange}</span>
              <span aria-hidden="true">·</span>
              {sectorPath ? (
                <Link href={sectorPath} className="hover:text-[var(--text-primary)]">
                  {company.sector}
                </Link>
              ) : (
                <span>{company.sector}</span>
              )}
              {(company.lastFiling.type === "20-F" || company.lastFiling.type === "40-F" || company.lastFiling.type === "6-K") && (
                <span
                  className="font-ticker rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs"
                  title={`International ${company.lastFiling.type} filer normalized to USD`}
                >
                  {company.lastFiling.type} · USD
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!watchlist.canEdit}
                onClick={() => watchlist.toggle(company.ticker)}
                data-active={isStarred}
                title={watchlist.canEdit ? (isStarred ? `Remove ${company.ticker} from watchlist` : `Follow ${company.ticker}`) : "Loading watchlist…"}
                aria-label={isStarred ? "Following" : "Follow"}
                className="btn-pill max-sm:w-8 max-sm:px-0 max-sm:justify-center"
              >
                <Star className="h-3.5 w-3.5" fill={isStarred ? "currentColor" : "none"} />
                <span className="max-sm:hidden">{isStarred ? "Following" : "Follow"}</span>
              </button>

              <FilingAlertModal ticker={company.ticker} companyName={company.name} compactLabel />

              <div ref={copyMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setCopyMenuOpen((prev) => !prev)}
                  disabled={!restoredLocation}
                  aria-expanded={copyMenuOpen}
                  aria-haspopup="menu"
                  aria-label={copiedLabel ?? "More actions"}
                  title={copiedLabel ?? "More"}
                  className="btn-pill btn-pill-icon"
                >
                  {copiedLabel ? (
                    <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
                  ) : (
                    <MoreHorizontal className="h-4 w-4" />
                  )}
                </button>

                {copyMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 z-40 mt-1.5 w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-xl"
                  >
                    <Link
                      role="menuitem"
                      href={compareHref}
                      rel="nofollow"
                      className={menuItemClass}
                    >
                      <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      Compare with peers
                    </Link>
                    <Link
                      role="menuitem"
                      href={`/portfolio?add=${company.ticker}`}
                      rel="nofollow"
                      className={menuItemClass}
                    >
                      <PieChart className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      Add to portfolio
                    </Link>
                    <div role="separator" className="my-1 h-px bg-[var(--border)]" />
                    {([
                      ["link", "Copy page link", Link2],
                      ["text", "Plain-text summary", FileText],
                      ["markdown", "Markdown table", Table2],
                      ["ai", "Copy for AI", Sparkles],
                    ] as const).map(([kind, label, Icon]) => (
                      <button
                        key={kind}
                        type="button"
                        role="menuitem"
                        onClick={() => copyCompanyExport(kind)}
                        className={menuItemClass}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        {label}
                      </button>
                    ))}
                    {!isFinancialInstitution && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={async () => {
                          const { exportTrueFcfCard } = await import("@/lib/export-card");
                          exportTrueFcfCard(company, series);
                          setCopyMenuOpen(false);
                        }}
                        className={menuItemClass}
                      >
                        <Download className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        Download PNG card
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
          {manualCopy && (
            <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
              <label htmlFor="company-manual-copy" className="text-xs">Clipboard unavailable. Copy the selected text manually.</label>
              <textarea id="company-manual-copy" ref={copyField} readOnly value={manualCopy}
                className="mt-2 block w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 text-xs" />
              <button type="button" className="mt-2 text-xs" onClick={() => setManualCopy("")}>Done</button>
            </div>
          )}

          <div className="mt-2.5 flex flex-col gap-2 sm:flex-row sm:items-baseline sm:justify-between">
            <h1 className="text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-4xl">
              {company.name}
            </h1>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 sm:justify-end">
              <div className="font-mono-num text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)]">
                {usdPerShare.format(company.price)}
              </div>
              <div className="font-ticker text-2xs text-[var(--text-muted)]">
                {company.priceAsOf ? `Close ${company.priceAsOf}` : "Close date unavailable"}
                {company.priceAsOf && !hasFreshQuote && " · Stale quote"}
                {` · Mkt cap ${formatCurrencyCompact(company.marketCap)}`}
              </div>
            </div>
          </div>

          {/* Unified Executive Summary Grid: 2 primary valuation signals (left) + 4 supporting fundamentals (right) */}
          <div className="mt-4 grid gap-px overflow-hidden rounded-[0.625rem] bg-[var(--border)] shadow-[0_0_0_1px_var(--border)] lg:grid-cols-12">
            <div className="grid grid-cols-1 gap-px bg-[var(--border)] sm:grid-cols-2 lg:col-span-6">
              <button
                type="button"
                onClick={() => {
                  setActiveTab("dcf");
                  setValuationMode("scenario");
                }}
                onPointerEnter={() => preloadTabChunks("dcf")}
                title={officialValuation.status === "valued"
                  ? `Valued ${officialValuation.valuationDate}; compared with the ${usdPerShare.format(company.price > 0 ? company.price : officialValuation.comparison.price)} close${company.price > 0 && company.priceAsOf ? ` on ${company.priceAsOf}` : ""}`
                  : officialValuation.reason}
                className="group flex flex-col justify-center bg-[var(--surface)] px-4 py-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer sm:px-5"
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="eyebrow">
                    {amberUpsidePct === null ? "Fair value" : amberUpsidePct >= 0 ? "Upside to fair value" : "Downside to fair value"}
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--amber)]" aria-hidden="true" />
                </span>
                <span className={`font-mono-num mt-1.5 text-3xl font-semibold tracking-[-0.03em] ${toneClass(amberUpsidePct)}`}>
                  {amberUpsidePct === null ? "—" : formatSignedPct(amberUpsidePct)}
                </span>
                <span className="font-mono-num mt-1 text-2xs text-[var(--text-muted)]">
                  {officialValuation.status === "valued"
                    ? `Fair value ${usdPerShare.format(officialValuation.fairValue)} vs ${usdPerShare.format(company.price > 0 ? company.price : officialValuation.comparison.price)}`
                    : "Not estimated for this company"}
                </span>
                {officialValuation.status === "valued" && company.price > 0 && (
                  <span className="mt-2.5 block h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]" aria-hidden="true">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${Math.min(100, Math.max(8, (Math.min(officialValuation.fairValue, company.price) / Math.max(officialValuation.fairValue, company.price)) * 100))}%`,
                        backgroundColor: amberUpsidePct !== null && amberUpsidePct >= 10 ? "var(--positive)" : amberUpsidePct !== null && amberUpsidePct <= -10 ? "var(--negative)" : "var(--amber)",
                      }}
                    />
                  </span>
                )}
              </button>
              <div className="flex flex-col justify-center bg-[var(--surface)] px-4 py-3.5 sm:px-5">
                <span className="inline-flex items-center gap-1">
                  <span className="eyebrow">
                    {impliedGrowthPct === null ? "Revenue growth" : "Growth priced in"}
                  </span>
                  {impliedGrowthPct !== null && (
                    <MetricHint label="Growth priced in" description="The yearly revenue growth for 10 years that today's price already assumes (reverse DCF)." align="left" />
                  )}
                </span>
                <span className="font-mono-num mt-1.5 text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)]">
                  {impliedGrowthPct !== null && reverseDcf ? formatReverseDcfGrowth(impliedGrowthPct, reverseDcf.clamped) : formatPct(briefing.revenueCagr, true)}/yr
                </span>
                <span className="font-mono-num mt-1 text-2xs text-[var(--text-muted)]">
                  {impliedGrowthPct === null
                    ? firstFiscal && lastFiscal ? `${formatCurrencyCompact(firstFiscal.revenue)} → ${formatCurrencyCompact(lastFiscal.revenue)}` : "Reported revenue"
                    : `Delivered ${formatPct(briefing.revenueCagr)}/yr historically`}
                </span>
                {impliedGrowthPct !== null && (
                  <span className="mt-2.5 block h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]" aria-hidden="true">
                    <span
                      className="block h-full rounded-full bg-[var(--amber)]"
                      style={{
                        width: `${Math.min(100, Math.max(6, (Math.max(0, briefing.revenueCagr) / Math.max(1, Math.abs(impliedGrowthPct), Math.abs(briefing.revenueCagr))) * 100))}%`,
                      }}
                    />
                  </span>
                )}
              </div>
            </div>

            <section
              aria-label="Key fundamentals"
              className="grid grid-cols-2 gap-px bg-[var(--border)] lg:col-span-6"
            >
              {impliedGrowthPct === null ? (
                <KpiCell
                  label="Revenue growth"
                  value={`${formatPct(briefing.revenueCagr, true)}/yr`}
                  tone={briefing.revenueCagr < 0 ? "negative" : undefined}
                  detail={firstFiscal && lastFiscal ? `${formatCurrencyCompact(firstFiscal.revenue)} → ${formatCurrencyCompact(lastFiscal.revenue)}` : undefined}
                />
              ) : (
                <KpiCell
                  label="Share count"
                  value={`${formatPct(netDilutionCagr, true)}/yr`}
                  tone={netDilutionCagr <= -0.5 ? "positive" : netDilutionCagr >= 2 ? "negative" : undefined}
                  detail={netDilutionCagr < 0 ? "Shrinking: buybacks" : "Growing: dilution"}
                  onClick={() => setActiveTab("fcf")}
                />
              )}
              {isFinancialInstitution ? (
                <KpiCell label="Stock comp" value={formatPct(latest.sbcPctRevenue)} detail={`Shares ${formatPct(netDilutionCagr, true)}/yr`} onClick={() => setActiveTab("fcf")} />
              ) : (
                <KpiCell
                  label="True FCF margin"
                  hint="Operating cash flow minus capital spending minus stock-based compensation, as a share of revenue."
                  value={formatPct(latest.trueFcfMargin)}
                  tone={latest.trueFcf >= 0 ? undefined : "negative"}
                  detail={`${formatCurrencyCompact(latest.trueFcf)} in ${latest.fiscalYear}`}
                  onClick={() => setActiveTab("fcf")}
                />
              )}
              {isFinancialInstitution ? (
                <KpiCell label="Market cap" value={formatCurrencyCompact(company.marketCap)} />
              ) : (
                <KpiCell
                  label={briefing.netCash >= 0 ? "Net cash" : "Net debt"}
                  value={formatCurrencyCompact(Math.abs(briefing.netCash))}
                  tone={briefing.netCash >= 0 ? "positive" : undefined}
                  detail={`Cash ${formatCurrencyCompact(company.cashAndEquiv)} · Debt ${formatCurrencyCompact(company.totalDebt)}`}
                />
              )}
              <KpiCell
                label={valuationMetricLabel}
                hint={valuationMetricHint}
                value={sectorValuationMultiple == null || sectorValuationMultiple <= 0 ? "—" : `${sectorValuationMultiple.toFixed(1)}×`}
                detail={valuationMetricDetail}
                onClick={() => setActiveTab("dcf")}
              />
            </section>
          </div>
        </section>

        {/* Financial Institution / REIT Guardrail & Sector-Specific Metrics */}
        {isFinancialInstitution && (
          <div className="mt-3">
            {financialMetrics &&
              (financialMetrics.priceToBook !== null ||
                financialMetrics.roePct !== null ||
                financialMetrics.peRatio !== null ||
                financialMetrics.priceToFfo !== null) && (
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[0.625rem] bg-[var(--border)] shadow-[0_0_0_1px_var(--border)] sm:grid-cols-4">
                  {isReitCompany ? (
                    <>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">Price / FFO {financialMetrics.ffoFiscalYear ?? ""}</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.priceToFfo !== null
                            ? `${financialMetrics.priceToFfo.toFixed(1)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">FFO / Share {financialMetrics.ffoFiscalYear ?? ""}</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.ffoPerShare !== null
                            ? `$${financialMetrics.ffoPerShare.toFixed(2)}`
                            : "—"}
                        </div>
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">Price / Book</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.priceToBook !== null
                            ? `${financialMetrics.priceToBook.toFixed(2)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">Book Value / Share</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.bookValuePerShare !== null
                            ? `$${financialMetrics.bookValuePerShare.toFixed(2)}`
                            : "—"}
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">
                          {financialMetrics.priceToTbv !== null ? "Price / Tangible Book" : "Price / Book"}
                        </div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.priceToTbv !== null
                            ? `${financialMetrics.priceToTbv.toFixed(2)}×`
                            : financialMetrics.priceToBook !== null
                              ? `${financialMetrics.priceToBook.toFixed(2)}×`
                              : "—"}
                        </div>
                        {financialMetrics.priceToTbv !== null && financialMetrics.priceToBook !== null && (
                          <div className="font-mono-num text-2xs text-[var(--text-muted)]">
                            P/B {financialMetrics.priceToBook.toFixed(2)}×
                          </div>
                        )}
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">
                          {financialMetrics.rotcePct !== null ? "ROTCE" : "Return on Equity (ROE)"}
                        </div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.rotcePct !== null
                            ? formatPct(financialMetrics.rotcePct)
                            : financialMetrics.roePct !== null
                              ? formatPct(financialMetrics.roePct)
                              : "—"}
                        </div>
                        {financialMetrics.rotcePct !== null && financialMetrics.roePct !== null && (
                          <div className="font-mono-num text-2xs text-[var(--text-muted)]">
                            ROE {formatPct(financialMetrics.roePct)}
                          </div>
                        )}
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">P/E Multiple</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.peRatio !== null
                            ? `${financialMetrics.peRatio.toFixed(1)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="bg-[var(--surface)] px-4 py-3">
                        <div className="eyebrow">
                          {financialMetrics.tangibleBookPerShare !== null ? "TBV / Share" : "Book Value / Share"}
                        </div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.tangibleBookPerShare !== null
                            ? `$${financialMetrics.tangibleBookPerShare.toFixed(2)}`
                            : financialMetrics.bookValuePerShare !== null
                              ? `$${financialMetrics.bookValuePerShare.toFixed(2)}`
                              : "—"}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
          </div>
        )}

        {/* Accessible Tabbed Analysis Studio */}
        <section className="mt-6">
          <div
            {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
            role="tablist"
            aria-label={`${company.ticker} analysis views`}
            className="amber-tablist"
          >
            {tabs.map((tab) => {
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`tab-${tab.id}`}
                  type="button"
                  role="tab"
                  disabled={!restoredLocation}
                  aria-selected={isSelected}
                  {...(isSelected
                    ? ({ focusgroupstart: "" } as Record<string, string>)
                    : {})}
                  onPointerEnter={() => preloadTabChunks(tab.id)}
                  onFocus={() => preloadTabChunks(tab.id)}
                  onClick={(e) => {
                    setActiveTab(tab.id);
                    if (window.innerWidth < 640) {
                      e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                    }
                  }}
                  className="amber-tab inline-flex items-center gap-1.5"
                >
                  <span>{tab.label}</span>
                  {tab.badge && (
                    <span className="font-ticker rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs text-[var(--text-muted)]">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-5">
            <div
              role="tabpanel"
              aria-labelledby="tab-overview"
              hidden={activeTab !== "overview"}
            >
              {activeTab === "overview" && (
                <div className="space-y-6">
                  <CompanyBriefing briefing={briefing} />
                  {!isFinancialInstitution && <RevenueSankey
                    ticker={company.ticker}
                    companyName={company.name}
                    period={latest}
                    fyPeriod={latestFy}
                  />}
                  <MoatQualityCard company={company} series={series} wacc={defaultDcf.wacc} />

                  <SectorPeersTable
                    current={{
                      ticker: company.ticker,
                      name: company.name,
                      sector: company.sector,
                      valuationBusiness,
                      marketCap: company.marketCap,
                      revenueCagr: briefing.revenueCagr,
                      trueFcfMargin: isFinancialInstitution ? null : latest.trueFcfMargin,
                      sbcPctRevenue: latest.sbcPctRevenue,
                      netDilutionCagr,
                      impliedCagr: impliedGrowth,
                      priceToTbv: financialMetrics?.priceToTbv ?? null,
                      rotcePct: financialMetrics?.rotcePct ?? null,
                      priceToFfo: financialMetrics?.priceToFfo ?? null,
                      shareholderYieldPct: shareholderYield.totalShareholderYieldPct,
                    }}
                    peers={sectorPeers}
                    sectorBenchmark={sectorBenchmark}
                  />
                </div>
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="tab-fcf"
              hidden={activeTab !== "fcf"}
            >
              {activeTab === "fcf" && (
                <div>
                  {isFinancialInstitution ? (
                    <p className="rounded-lg border border-[var(--border)] p-4 text-sm text-[var(--text-secondary)]">
                      True FCF is unavailable for {company.ticker}. Use sector-specific valuation metrics.
                    </p>
                  ) : (
                      <TrueFcfChart
                        company={company}
                        series={series}
                        showBridge
                        cadence={fcfCadence}
                        onCadenceChange={setFcfCadence}
                      />
                  )}
                  <BuybackRealityCard
                    series={series}
                    marketCap={company.marketCap}
                    showFcf={!isFinancialInstitution}
                  />
                  {isFinancialInstitution && quarterlyMomentum.quarters.length >= 4 && (
                    <div className="mt-5 flex justify-end">
                      <FilingCadenceSelector cadence={fcfCadence} quarters={quarterlyMomentum.quarters.length} onChange={setFcfCadence} />
                    </div>
                  )}
                  <FinancialLedgerTable
                    filingType={company.lastFiling.type}
                    ticker={company.ticker}
                    showFcf={!isFinancialInstitution}
                    series={quarterlyLedger ?? series}
                    cadence={quarterlyLedger ? "quarterly" : "annual"}
                    yoyRevByPeriod={yoyRevByQuarter}
                  />
                </div>
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="tab-dcf"
              hidden={activeTab !== "dcf"}
            >
              {activeTab === "dcf" && (
                <div className="space-y-4">
                  {operatingPreview?.status === "valued" && officialValuation.status === "valued" && (
                    <section className="card p-5 sm:p-6" aria-labelledby="operating-valuation-title">
                      <div className="flex items-center gap-1.5">
                        <h2 id="operating-valuation-title" className="text-sm font-semibold text-[var(--text-secondary)]">Five-year operating valuation</h2>
                        <MetricHint
                          label="How this is calculated"
                          align="left"
                          description={[
                            `Valued ${operatingPreview.formationSession} at ${usdPerShare.format(operatingPreview.formationPriceUsdPerShare)} close (${operatingPreview.provisional ? "provisional earnings" : `period ended ${operatingPreview.filingPeriodEnd}`}).`,
                            fiveYearResearchTarget ? `5-year target discounted at ${(operatingPreview.benchmarkRate * 100).toFixed(0)}%/yr; entry ceiling applies a ${(operatingPreview.minimumDiscount * 100).toFixed(0)}% margin of safety.` : "",
                            ...describeOperatingCheck(operatingPreview.fiveYearOperatingCheck),
                          ].filter(Boolean).join(" ")}
                        />
                      </div>
                      <dl className="mt-4 grid grid-cols-2 gap-6 sm:grid-cols-4">
                        <div className="col-span-2 sm:col-span-1">
                          <dt className="text-xs text-[var(--text-secondary)]">{amberUpsidePct !== null && amberUpsidePct < 0 ? "Downside today" : "Upside today"}</dt>
                          <dd className={`font-mono-num mt-1 text-3xl font-semibold tracking-[-0.02em] ${toneClass(amberUpsidePct)}`}>
                            {amberUpsidePct === null ? "—" : formatSignedPct(amberUpsidePct)}
                          </dd>
                          <dd className="font-mono-num mt-1 text-xs text-[var(--text-muted)]">Fair value {usdPerShare.format(officialValuation.fairValue)}</dd>
                        </div>
                        {operatingPreview.targets.map((target) => (
                          <div key={target.years}>
                            <dt className="text-xs text-[var(--text-secondary)]">
                              {target.years}-year target{target.evidenceStatus === "exploratory" ? " · Exploratory" : ""}
                            </dt>
                            <dd className="font-mono-num mt-1 text-xl font-semibold">
                              {usdPerShare.format(target.futureUsdPerShare)}
                            </dd>
                            <dd className="font-mono-num mt-1 text-xs text-[var(--text-muted)]">
                              Buy below {usdPerShare.format(target.entryCeilingUsdPerShare)}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </section>
                  )}
                  {operatingPreview?.status === "withheld" && (
                    <section className="card p-6" aria-labelledby="operating-valuation-title">
                      <h2 id="operating-valuation-title" className="text-sm font-semibold text-[var(--text-secondary)]">Five-year operating valuation</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        Estimate unavailable for the {operatingPreview.formationSession} valuation. {operatingWithheldReason(operatingPreview.reason)}.
                      </p>
                    </section>
                  )}
                  {!operatingPreview && officialValuation.status === "valued" && (
                    <section className="card p-5 sm:p-6">
                      <h2 className="text-lg font-semibold">Fair value estimate</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">Valuation as of {officialValuation.valuationDate}, based on a {usdPerShare.format(officialValuation.comparison.price)} closing price.</p>
                      <p className="mt-4 text-2xl font-semibold">{usdPerShare.format(officialValuation.fairValue)} per share</p>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        Five-year target {usdPerShare.format(officialValuation.fiveYearTarget)}. Entry ceiling {usdPerShare.format(officialValuation.entryCeiling)}.
                      </p>
                      {officialValuation.bank && (
                        <p className="mt-2 text-sm text-[var(--text-secondary)]">
                          Fair value includes {usdPerShare.format(officialValuation.bank.presentValueOfDistributions)} in discounted distributions and {usdPerShare.format(officialValuation.bank.presentValueOfTerminalPrice)} in discounted terminal value.
                        </p>
                      )}
                    </section>
                  )}
                  {!operatingPreview && officialValuation.status === "unavailable" && (
                    <section className="card p-5 sm:p-6">
                      <h2 className="text-lg font-semibold">Fair value estimate</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        {officialValuation.reason}
                      </p>
                    </section>
                  )}
                  <CompanyValuationEvidence {...evidence} />
                  {officialValuation.status === "valued" && (
                    <OfficialValuationScenario key={`${officialValuation.ticker}-${officialValuation.valuationDate}`} valuation={officialValuation} />
                  )}
                  <section className="card overflow-hidden" aria-labelledby="build-your-own">
                    <button
                      type="button"
                      id="build-your-own"
                      aria-expanded={builderOpen}
                      onClick={() => setBuilderOpen((open) => !open)}
                      className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left cursor-pointer sm:px-6"
                    >
                      <span className="text-base font-semibold">Build your own model</span>
                      <ChevronRight
                        aria-hidden="true"
                        className={`h-4 w-4 text-[var(--text-muted)] transition-transform ${builderOpen ? "rotate-90" : ""}`}
                      />
                    </button>
                  </section>
                  {builderOpen && (
                    <>
                      {reverseDcf && (
                        <div className="segmented">
                          <button
                            type="button"
                            onClick={() => setValuationMode("scenario")}
                            aria-pressed={valuationMode === "scenario"}
                          >
                            Custom Scenario
                          </button>
                          <button
                            type="button"
                            onClick={() => setValuationMode("reverse")}
                            aria-pressed={valuationMode === "reverse"}
                          >
                            Reverse DCF
                          </button>
                        </div>
                      )}
                      {!reverseDcf || valuationMode === "scenario" ? (
                        <ScenarioBuilder
                          company={company}
                          hasFreshQuote={hasFreshQuote}
                          amberValue={officialValuation.status === "valued" ? officialValuation.fairValue : undefined}
                        />
                      ) : (
                        <ReverseDcfStudio company={company} latest={latest} defaults={defaultDcf} />
                      )}
                    </>
                  )}

                  <PriceVsFundamentalsChart company={company} series={series} />
                  {!isFinancialInstitution && <HistoricalValuationBands company={company} series={series} />}
                </div>
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="tab-diffs"
              hidden={activeTab !== "diffs"}
            >
              {activeTab === "diffs" && (
                <FilingDiffRadar key={company.ticker} company={company} deferExcerpts={initialTab !== "diffs"} />
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="tab-insiders"
              hidden={activeTab !== "insiders"}
            >
              {activeTab === "insiders" && (
                <InsiderRadar
                  ticker={company.ticker}
                  trades={insiderTrades}
                />
              )}
            </div>
          </div>
        </section>

        <SiteFooter
          rightExtra={
            <>
              {relatedComparisons.map(({ slug, label }) => (
                <Link key={slug} href={`/compare/${slug}`} prefetch={false} className="hover:text-[var(--text-primary)]">
                  {label}
                </Link>
              ))}
              <span>CIK {company.cik}</span>
            </>
          }
        />
      </main>
    </div>
  );
}

function KpiCell({
  label,
  value,
  detail,
  hint,
  tone,
  onClick,
}: {
  label: string;
  value: string;
  detail?: string;
  hint?: string;
  tone?: "positive" | "negative";
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="inline-flex items-center gap-1">
        <span className="eyebrow">{label}</span>
        {hint && <MetricHint label={label} description={hint} align="left" />}
      </span>
      <span
        className={`font-mono-num mt-1 block text-lg font-semibold tracking-[-0.02em] ${
          tone === "negative" ? "text-[var(--negative)]" : tone === "positive" ? "text-[var(--positive)]" : "text-[var(--text-primary)]"
        }`}
      >
        {value}
      </span>
      {detail && <span className="font-mono-num mt-0.5 block truncate text-2xs text-[var(--text-muted)]">{detail}</span>}
    </>
  );
  if (!onClick) return <div className="bg-[var(--surface)] px-4 py-3">{body}</div>;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      className="bg-[var(--surface)] px-4 py-3 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
    >
      {body}
    </div>
  );
}

function toneClass(pct: number | null): string {
  if (pct === null) return "text-[var(--text-muted)]";
  return pct >= 10 ? "text-[var(--positive)]" : pct <= -10 ? "text-[var(--negative)]" : "text-[var(--text-primary)]";
}

function formatSignedPct(pct: number): string {
  const digits = Math.abs(pct) >= 100 ? 0 : 1;
  const shown = Number(pct.toFixed(digits));
  return `${shown > 0 ? "+" : shown < 0 ? "\u2212" : ""}${Math.abs(shown).toFixed(digits)}%`;
}
