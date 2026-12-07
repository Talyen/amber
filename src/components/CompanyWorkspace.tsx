"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Banknote,
  Calculator,
  Check,
  ChevronDown,
  Download,
  FileDiff,
  FileText,
  GitCompareArrows,
  Info,
  LayoutDashboard,
  Link2,
  PieChart,
  Share2,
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

const TrueFcfChart = dynamic(() => import("@/components/TrueFcfChart").then((m) => m.TrueFcfChart));
const BuybackRealityCard = dynamic(() => import("@/components/BuybackRealityCard").then((m) => m.BuybackRealityCard));
const FinancialLedgerTable = dynamic(() => import("@/components/FinancialLedgerTable").then((m) => m.FinancialLedgerTable));
const ReverseDcfStudio = dynamic(() => import("@/components/ReverseDcfStudio").then((m) => m.ReverseDcfStudio));
const ScenarioBuilder = dynamic(() => import("@/components/ScenarioBuilder").then((m) => m.ScenarioBuilder));
const PriceVsFundamentalsChart = dynamic(() => import("@/components/PriceVsFundamentalsChart").then((m) => m.PriceVsFundamentalsChart));
const HistoricalValuationBands = dynamic(() => import("@/components/HistoricalValuationBands").then((m) => m.HistoricalValuationBands));
const FilingDiffRadar = dynamic(() => import("@/components/FilingDiffRadar").then((m) => m.FilingDiffRadar));
const FilingAlertModal = dynamic(() => import("@/components/FilingAlertModal").then((m) => m.FilingAlertModal));
const InsiderRadar = dynamic(() => import("@/components/InsiderRadar").then((m) => m.InsiderRadar));

type ActiveTab = "overview" | "fcf" | "dcf" | "diffs" | "insiders";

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
      const tabParam = params.get("tab");
      const model = valuationModelFromUrl(params);
      if (model) setValuationMode(model);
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
    if (activeTab === "dcf") url.searchParams.set("model", valuationMode);
    if (activeTab === "fcf" && fcfCadence === "quarterly") url.searchParams.set("cadence", fcfCadence);
    else url.searchParams.delete("cadence");
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [activeTab, initialTab, restoredLocation, valuationMode, fcfCadence]);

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
  const annualForm = company.lastFiling.type === "6-K" ? "20-F" : company.lastFiling.type === "10-Q" ? "10-K" : company.lastFiling.type;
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
    () => !reverseDcf && !isFinancialInstitution ? computeFinancialSectorMetrics(company).peRatio : null,
    [company, reverseDcf, isFinancialInstitution]
  );
  const sectorValuationMultiple = isReitCompany ? financialMetrics?.priceToFfo
    : isFinancialInstitution ? financialMetrics?.priceToTbv : operatingEarningsMultiple;
  const valuationMetricLabel = reverseDcf ? "Priced-In Growth"
    : isReitCompany ? "Price / FFO" : isFinancialInstitution ? "Price / Tangible Book" : "Price / Earnings";
  const evToTrueFcf =
    reverseDcf && latest.trueFcf > 0 ? enterpriseValue / latest.trueFcf : null;
  const openMarketBuys = useMemo(
    () => insiderTrades.filter((t) => t.transactionType === "Buy"),
    [insiderTrades]
  );
  const openMarketBuyTotal = useMemo(
    () => openMarketBuys.reduce((s, t) => s + t.totalValue, 0),
    [openMarketBuys]
  );
  const highSignalDiffCount = useMemo(
    () => company.filingDiffs.filter((d) => d.materiality === "High").length,
    [company.filingDiffs]
  );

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

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-7 sm:px-6">
        {/* Executive Header */}
        <section className="flex flex-col justify-between gap-4 border-b border-[var(--border)] pb-6 sm:flex-row sm:items-end">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="font-mono-num font-semibold text-[var(--amber)]">
                {company.ticker}
              </span>
              <span aria-hidden="true">/</span>
              <span>{company.exchange}</span>
              <span aria-hidden="true">/</span>
              {sectorPath ? (
                <Link href={sectorPath} className="underline decoration-[var(--border-strong)] underline-offset-2 hover:text-[var(--amber)]">
                  {company.sector}
                </Link>
              ) : (
                <span>{company.sector}</span>
              )}
              {(company.lastFiling.type === "20-F" || company.lastFiling.type === "40-F" || company.lastFiling.type === "6-K") && (
                <>
                  <span aria-hidden="true">/</span>
                  <span
                    className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] ring-1 ring-inset ring-[var(--border)]"
                    title={`International ${company.lastFiling.type} filer normalized to USD`}
                  >
                    {company.lastFiling.type} · USD
                  </span>
                </>
              )}
            </div>

            <h1 className="mt-1.5 text-2xl font-semibold tracking-[-0.025em] text-[var(--text-primary)] sm:text-3xl">
              {company.name}
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
              {briefing.realityCheckSummary}
            </p>
            {relatedComparisons.length > 0 && (
              <ul aria-label="Related stock comparisons" className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {relatedComparisons.map(({ slug, label }) => (
                  <li key={slug}>
                    <Link href={`/compare/${slug}`} prefetch={false} className="text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--amber)]">
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-3.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!watchlist.canEdit}
                onClick={() => watchlist.toggle(company.ticker)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-wait ${
                  isStarred
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Star
                  className="h-3.5 w-3.5"
                  fill={isStarred ? "currentColor" : "none"}
                />
                {isStarred ? "Following" : "Follow"}
              </button>

              <FilingAlertModal ticker={company.ticker} companyName={company.name} compactLabel />

              <Link
                href={`/portfolio?add=${company.ticker}`}
                rel="nofollow"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <PieChart className="h-3.5 w-3.5" />
                Portfolio
              </Link>

              <Link
                href={`/compare?t=${[
                  company.ticker,
                  ...(sectorPeers.length > 0
                    ? sectorPeers.map((p) => p.ticker)
                    : ["NVDA", "MSFT", "AAPL", "COST", "META"]
                  )
                    .filter((t) => t !== company.ticker)
                    .slice(0, 3),
                ].join(",")}`}
                rel="nofollow"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <GitCompareArrows className="h-3.5 w-3.5" />
                Compare
              </Link>

              <div ref={copyMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setCopyMenuOpen((prev) => !prev)}
                  disabled={!restoredLocation}
                  aria-expanded={copyMenuOpen}
                  aria-haspopup="menu"
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {copiedLabel ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
                      {copiedLabel}
                    </>
                  ) : (
                    <>
                      <Share2 className="h-3.5 w-3.5" />
                      Share
                      <ChevronDown className="h-3 w-3 opacity-70" />
                    </>
                  )}
                </button>

                {copyMenuOpen && (
                  <div
                    role="menu"
                    className="absolute left-0 z-40 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => copyCompanyExport("link")}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
                    >
                      <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--amber)]" />
                      <div>
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          Copy page link
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          Shares current tab &amp; view
                        </div>
                      </div>
                    </button>

                    <div className="my-1 border-t border-[var(--border)]" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => copyCompanyExport("text")}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
                    >
                      <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                      <div>
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          Plain-text summary
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          Messages, email, Slack, notes
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => copyCompanyExport("markdown")}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
                    >
                      <Table2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                      <div>
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          Markdown table
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          Reddit, Notion, Obsidian
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => copyCompanyExport("ai")}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
                    >
                      <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--amber)]" />
                      <div>
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          Copy for AI
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          Paste into ChatGPT or Claude
                        </div>
                      </div>
                    </button>

                    {!isFinancialInstitution && <>
                      <div className="my-1 border-t border-[var(--border)]" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={async () => {
                          const { exportTrueFcfCard } = await import("@/lib/export-card");
                          exportTrueFcfCard(company, series);
                          setCopyMenuOpen(false);
                        }}
                        className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
                      >
                        <Download className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                        <div>
                          <div className="text-xs font-medium text-[var(--text-primary)]">
                            Download PNG card
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)]">
                            2× retina image snapshot
                          </div>
                        </div>
                      </button>
                    </>}
                  </div>
                )}
              </div>
            </div>
            {manualCopy && (
              <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
                <label htmlFor="company-manual-copy" className="text-xs">Clipboard unavailable. Copy the selected text manually.</label>
                <textarea id="company-manual-copy" ref={copyField} readOnly value={manualCopy}
                  className="mt-2 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2 text-xs" />
                <button type="button" className="mt-2 text-xs" onClick={() => setManualCopy("")}>Done</button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-baseline gap-6 sm:text-right">
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Share Price
              </div>
              <div className="font-mono-num text-xl font-semibold text-[var(--text-primary)]">
                ${company.price.toFixed(2)}
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                {company.priceAsOf ? `Close ${company.priceAsOf}` : "Close date unavailable"}
                {company.priceAsOf && !hasFreshQuote && " · Stale quote"}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Market Cap
              </div>
              <div className="font-mono-num text-xl font-semibold text-[var(--text-primary)]">
                {formatCurrencyCompact(company.marketCap)}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Enterprise Value
              </div>
              <div className="font-mono-num text-xl font-semibold text-[var(--text-primary)]">
                {formatCurrencyCompact(enterpriseValue)}
              </div>
            </div>
          </div>
        </section>

        {/* Financial Institution / REIT Guardrail & Sector-Specific Metrics */}
        {isFinancialInstitution && (
          <div className="mt-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-2">
                <Info className="h-3.5 w-3.5 shrink-0 text-[var(--amber)]" aria-hidden="true" />
                <span>
                  <strong className="font-semibold text-[var(--amber)]">
                    {isReitCompany ? "REIT view:" : "Financials view:"}
                  </strong>{" "}
                  {isReitCompany
                    ? "Use Price / FFO & Book Value instead of standard FCF."
                    : "Use P/TBV, ROTCE & P/E instead of standard FCF."}
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("dcf");
                  setValuationMode("scenario");
                }}
                className="font-semibold text-[var(--amber)] hover:underline cursor-pointer"
              >
                P/E Scenario →
              </button>
            </div>
            {financialMetrics &&
              (financialMetrics.priceToBook !== null ||
                financialMetrics.roePct !== null ||
                financialMetrics.peRatio !== null ||
                financialMetrics.priceToFfo !== null) && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {isReitCompany ? (
                    <>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">Price / FFO {financialMetrics.ffoFiscalYear ?? ""}</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.priceToFfo !== null
                            ? `${financialMetrics.priceToFfo.toFixed(1)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">FFO / Share {financialMetrics.ffoFiscalYear ?? ""}</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.ffoPerShare !== null
                            ? `$${financialMetrics.ffoPerShare.toFixed(2)}`
                            : "—"}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">Price / Book</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.priceToBook !== null
                            ? `${financialMetrics.priceToBook.toFixed(2)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">Book Value / Share</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.bookValuePerShare !== null
                            ? `$${financialMetrics.bookValuePerShare.toFixed(2)}`
                            : "—"}
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">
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
                          <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                            P/B {financialMetrics.priceToBook.toFixed(2)}×
                          </div>
                        )}
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">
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
                          <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                            ROE {formatPct(financialMetrics.roePct)}
                          </div>
                        )}
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">P/E Multiple</div>
                        <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
                          {financialMetrics.peRatio !== null
                            ? `${financialMetrics.peRatio.toFixed(1)}×`
                            : "—"}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                        <div className="text-[11px] text-[var(--text-muted)]">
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

        {/* Compact Single-Row High-Signal Metric Bar (avoids duplicating 60-Second Briefing cards) */}
        <section
          aria-label="Key fundamental signals"
          className="mt-5 grid grid-cols-2 divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] sm:divide-y-0 lg:grid-cols-4 lg:divide-x"
        >
          {/* Cell 1: Priced-In Growth (or Sector Multiple) */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setActiveTab("dcf")}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setActiveTab("dcf");
              }
            }}
            className="group p-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer border-r border-[var(--border)] lg:border-r-0"
          >
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1">
                <span>
                  {valuationMetricLabel}
                </span>
                {reverseDcf && (
                  <MetricHint
                    label="Priced-In Growth"
                    description="The 10-year annual revenue growth rate the market is already pricing into today's stock price (Reverse DCF)."
                    align="left"
                  />
                )}
              </span>
              <span className="text-[11px] text-[var(--amber)] opacity-75 group-hover:opacity-100">
                Model →
              </span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="font-mono-num text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {reverseDcf ? formatReverseDcfGrowth(reverseDcf.impliedRevenueCagrPct, reverseDcf.clamped)
                  : sectorValuationMultiple == null ? "—" : `${sectorValuationMultiple.toFixed(1)}×`}
              </span>
              <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                Hist {formatPct(briefing.revenueCagr)}/yr
              </span>
            </div>
          </div>

          {/* Cell 2: True FCF & Multiple */}
          {isFinancialInstitution ? (
            <div className="p-3.5 text-left">
              <div className="text-[11px] text-[var(--text-secondary)]">True FCF</div>
              <p className="mt-1 text-sm font-semibold text-[var(--text-primary)]">Sector metrics apply</p>
            </div>
          ) : (
            <div
              role="button"
              tabIndex={0}
              onClick={() => setActiveTab("fcf")}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setActiveTab("fcf");
                }
              }}
              className="group p-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
            >
              <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1">
                  <span>True FCF ({latest.fiscalYear})</span>
                  <MetricHint
                    label="True Free Cash Flow"
                    description="Operating Cash Flow minus CapEx minus Stock-Based Compensation — real cash left for owners after dilution."
                  />
                </span>
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  {evToTrueFcf !== null && evToTrueFcf < 250
                    ? `${evToTrueFcf.toFixed(1)}x EV`
                    : "FCF − SBC"}
                </span>
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span
                  className={`font-mono-num text-xl font-semibold tracking-[-0.02em] ${
                    latest.trueFcf >= 0
                      ? "text-[var(--amber)]"
                      : "text-[var(--negative)]"
                  }`}
                >
                  {formatCurrencyCompact(latest.trueFcf)}
                </span>
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  {formatPct(latest.trueFcfMargin)} margin
                </span>
              </div>
            </div>
          )}

          {/* Cell 3: Share Count & Stock Comp % */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setActiveTab("fcf")}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setActiveTab("fcf");
              }
            }}
            className="group p-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer border-r border-[var(--border)] lg:border-r-0"
          >
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1">
                <span>Share Chg (4Y)</span>
                <MetricHint
                  label="4-Year Share Count Trend"
                  description="Annualized change in diluted shares over 4 years. Negative means buybacks are shrinking the share count."
                />
              </span>
              <span className="font-mono-num text-[11px] text-[var(--sbc)]">
                Stock Comp {formatPct(latest.sbcPctRevenue)}
              </span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span
                className={`font-mono-num text-xl font-semibold tracking-[-0.02em] ${
                  netDilutionCagr > 1.5
                    ? "text-[var(--negative)]"
                    : netDilutionCagr < -0.5
                      ? "text-[var(--positive)]"
                      : "text-[var(--text-primary)]"
                }`}
              >
                {formatPct(netDilutionCagr, true)}
              </span>
              <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                {latest.dilutedShares.toLocaleString()}M shs
              </span>
            </div>
          </div>

          {/* Cell 4: Filings & Insiders */}
          <div
            role="button"
            tabIndex={0}
            onClick={() =>
              setActiveTab(openMarketBuys.length > 0 ? "insiders" : "diffs")
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setActiveTab(openMarketBuys.length > 0 ? "insiders" : "diffs");
              }
            }}
            className="group p-3.5 text-left transition-colors hover:bg-[var(--surface-subtle)] cursor-pointer"
          >
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)]">
              <span>Filings &amp; Insiders</span>
              <span className="text-[11px] text-[var(--amber)] opacity-75 group-hover:opacity-100">
                View →
              </span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="font-mono-num text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {openMarketBuys.length > 0 ? (
                  <span className="text-[var(--positive)]">
                    +{formatCurrencyCompact(openMarketBuyTotal)} Buy
                  </span>
                ) : (
                  <span>
                    {company.filingDiffs.length} Diff{company.filingDiffs.length === 1 ? "" : "s"}
                  </span>
                )}
              </span>
              <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                {highSignalDiffCount > 0
                  ? `${highSignalDiffCount} High`
                  : `${insiderTrades.length} Form 4`}
              </span>
            </div>
          </div>
        </section>

        {/* Accessible Tabbed Analysis Studio */}
        <section className="mt-8">
          <div
            {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
            role="tablist"
            aria-label={`${company.ticker} analysis views`}
            className="amber-tablist"
          >
            {tabs.map((tab) => {
              const isSelected = activeTab === tab.id;
              const TabIcon = tab.icon;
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
                  onClick={() => setActiveTab(tab.id)}
                  className="amber-tab inline-flex items-center gap-1.5"
                >
                  <TabIcon className="h-4 w-4 opacity-85" aria-hidden="true" />
                  <span>{tab.label}</span>
                  {tab.badge && (
                    <span className="font-mono-num rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-6">
            <div
              role="tabpanel"
              aria-labelledby="tab-overview"
              hidden={activeTab !== "overview"}
            >
              {activeTab === "overview" && (
                <div className="space-y-6">
                  <CompanyValuationEvidence {...evidence} />
                  <CompanyBriefing
                    ticker={company.ticker}
                    companyName={company.name}
                    annualForm={annualForm}
                    briefing={briefing}
                    series={series}
                    cashAndEquiv={company.cashAndEquiv}
                    totalDebt={company.totalDebt}
                    impliedCagr={impliedGrowth}
                    onNavigateTab={(t) => setActiveTab(t)}
                  />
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
                    <p className="rounded-xl border border-[var(--border)] p-4 text-sm text-[var(--text-secondary)]">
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
                  <CompanyValuationEvidence {...evidence} />
                  {operatingPreview?.status === "valued" && officialValuation.status === "valued" && (
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6" aria-labelledby="operating-valuation-title">
                      <h2 id="operating-valuation-title" className="text-lg font-semibold">Five-year operating valuation</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        Valuation as of {operatingPreview.formationSession}. The closing price was {usdPerShare.format(operatingPreview.formationPriceUsdPerShare)} per share.
                        {operatingPreview.provisional ? " Based on provisional earnings." : ` Filing period ended ${operatingPreview.filingPeriodEnd}.`}
                      </p>
                      {fiveYearResearchTarget && (
                        <div className="mt-5">
                          <p className="text-sm text-[var(--text-secondary)]">Estimated value at the snapshot close</p>
                          <p className="mt-1 text-2xl font-semibold tabular-nums">{usdPerShare.format(officialValuation.fairValue)} per share</p>
                          <p className="mt-1 text-sm text-[var(--text-secondary)]">
                            The recorded closing price was {Math.abs(fiveYearResearchTarget.discountAtSnapshot * 100).toFixed(1)}% {fiveYearResearchTarget.discountAtSnapshot >= 0 ? "below" : "above"} this estimate. The estimate discounts the five-year target at {(operatingPreview.benchmarkRate * 100).toFixed(0)}% per year.
                          </p>
                        </div>
                      )}
                      <dl className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
                        {operatingPreview.targets.map((target) => (
                          <div key={target.years}>
                            <dt className="text-sm text-[var(--text-secondary)]">
                              {target.years}-year target{target.evidenceStatus === "exploratory" ? " · Exploratory" : ""}
                            </dt>
                            <dd className="mt-1 text-xl font-semibold tabular-nums">
                              {usdPerShare.format(target.futureUsdPerShare)}
                            </dd>
                            <dd className="mt-1 text-sm text-[var(--text-secondary)]">
                              Entry ceiling {usdPerShare.format(target.entryCeilingUsdPerShare)}
                            </dd>
                            {target.evidenceStatus === "exploratory" && (
                              <dd className="mt-2 text-xs text-[var(--text-secondary)]">
                                Long-term evidence is limited. Starting-price benchmarks at 8% and 10% annual growth are {usdPerShare.format(target.fixedGrowthBenchmarksUsdPerShare.fixed8)} and {usdPerShare.format(target.fixedGrowthBenchmarksUsdPerShare.fixed10)}.
                              </dd>
                            )}
                          </div>
                        ))}
                      </dl>
                      <p className="mt-5 text-xs text-[var(--text-secondary)]">
                        Future targets are per share. Entry ceilings apply a {(operatingPreview.minimumDiscount * 100).toFixed(0)}% discount after discounting at {(operatingPreview.benchmarkRate * 100).toFixed(0)}% per year.
                        The model has been assessed on historical development data. Independent long-term results are pending.
                      </p>
                      <div className="mt-5 border-t border-[var(--border)] pt-5">
                        <h3 className="text-base font-semibold">Five-year operating scenario</h3>
                        {describeOperatingCheck(operatingPreview.fiveYearOperatingCheck).map((paragraph) => (
                          <p key={paragraph} className="mt-2 text-sm text-[var(--text-secondary)]">{paragraph}</p>
                        ))}
                      </div>
                    </section>
                  )}
                  {operatingPreview?.status === "withheld" && (
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6" aria-labelledby="operating-valuation-title">
                      <h2 id="operating-valuation-title" className="text-lg font-semibold">Five-year operating valuation</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        Estimate unavailable for the {operatingPreview.formationSession} valuation. {operatingWithheldReason(operatingPreview.reason)}.
                      </p>
                    </section>
                  )}
                  {!operatingPreview && officialValuation.status === "valued" && (
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6">
                      <h2 className="text-lg font-semibold">Amber valuation</h2>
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
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6">
                      <h2 className="text-lg font-semibold">Amber valuation</h2>
                      <p className="mt-2 text-sm text-[var(--text-secondary)]">
                        {officialValuation.reason}
                      </p>
                    </section>
                  )}
                  {officialValuation.status === "valued" && (
                    <OfficialValuationScenario key={`${officialValuation.ticker}-${officialValuation.valuationDate}`} valuation={officialValuation} />
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1">
                      <button
                        type="button"
                        onClick={() => setValuationMode("scenario")}
                        className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          !reverseDcf || valuationMode === "scenario"
                            ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        Custom Scenario
                      </button>
                      {reverseDcf && <button
                        type="button"
                        onClick={() => setValuationMode("reverse")}
                        className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          valuationMode === "reverse"
                            ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        Reverse DCF
                      </button>}
                    </div>
                    <p className="text-xs text-[var(--text-muted)]">
                      {!reverseDcf || valuationMode === "scenario"
                        ? "Set your own five-year assumptions to see the return they imply."
                        : "See the 10-year revenue growth already baked into today's price."}
                    </p>
                  </div>

                  {!reverseDcf || valuationMode === "scenario" ? (
                    <ScenarioBuilder company={company} hasFreshQuote={hasFreshQuote} />
                  ) : (
                    <ReverseDcfStudio company={company} latest={latest} defaults={defaultDcf} />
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
            <span className="font-mono-num">
              CIK {company.cik}
              <span className="hidden sm:inline"> (Press 1–5 for tabs)</span>
            </span>
          }
        />
      </main>
    </div>
  );
}
