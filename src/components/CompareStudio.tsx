"use client";

import Link from "next/link";
import { UpsidePill } from "@/components/UpsidePill";
import { createCompanySearch } from "@/lib/company-search";
import dynamic from "next/dynamic";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Download, FileSpreadsheet, Link2, Plus, Share2, X } from "lucide-react";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { DEFAULT_COMPARE_TICKERS, MAX_COMPARE_TICKERS, toComparisonEntry, type ComparisonEntry } from "@/lib/compare";
import type { SearchIndexEntry } from "@/data/search-index";
import type { CompareCompanyHistory } from "@/lib/compare-history";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";
import { exportComparisonCsv } from "@/lib/export-csv";

const CompareHistoryCharts = dynamic(
  () => import("@/components/CompareHistoryCharts").then((m) => m.CompareHistoryCharts)
);

const PRESETS: Array<{ label: string; tickers: string[] }> = [
  { label: "Big Tech AI", tickers: ["NVDA", "GOOGL", "AMZN", "MSFT", "META"] },
  { label: "Cloud & Cyber", tickers: ["CRWD", "DDOG", "NET", "PANW"] },
  { label: "Cash Flow Kings", tickers: ["V", "MA", "AAPL", "COST"] },
];

interface CompareStudioProps {
  entries: ComparisonEntry[];
  partialCatalog?: boolean;
  initialTickers?: string[];
  initialHistory?: CompareCompanyHistory[];
  children?: ReactNode;
}

export function CompareStudio({
  entries: initialEntries,
  partialCatalog = false,
  initialTickers,
  initialHistory = [],
  children,
}: CompareStudioProps) {
  const [entries, setEntries] = useState<ComparisonEntry[]>(initialEntries);
  const [catalogLoaded, setCatalogLoaded] = useState(!partialCatalog);
  const catalogPromiseRef = useRef<Promise<Map<string, ComparisonEntry>> | null>(null);

  const byTicker = useMemo(
    () => new Map(entries.map((e) => [e.ticker, e])),
    [entries]
  );

  function ensureFullCatalog(): Promise<Map<string, ComparisonEntry>> {
    if (catalogLoaded) return Promise.resolve(byTicker);
    if (!catalogPromiseRef.current) {
      catalogPromiseRef.current = fetch("/api/search-index")
        .then((res) => (res.ok ? (res.json() as Promise<SearchIndexEntry[]>) : null))
        .then((rows) => {
          if (!Array.isArray(rows) || rows.length === 0) return byTicker;
          const mapped = rows.map(toComparisonEntry);
          setEntries(mapped);
          setCatalogLoaded(true);
          return new Map(mapped.map((e) => [e.ticker, e]));
        })
        .catch(() => {
          catalogPromiseRef.current = null;
          return byTicker;
        });
    }
    return catalogPromiseRef.current;
  }

  const [selectedTickers, setSelectedTickers] = useState<string[]>(
    () => (initialTickers?.length ? initialTickers : DEFAULT_COMPARE_TICKERS).filter(t => byTicker.has(t))
  );
  const [implied, setImplied] = useState(false);
  const [mobileMetric, setMobileMetric] = useState("margin");
  const [addQuery, setAddQuery] = useState("");
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(0);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);
  const [manualCopy, setManualCopy] = useState("");
  const copyField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (manualCopy) {
      copyField.current?.focus();
      copyField.current?.select();
    }
  }, [manualCopy]);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [restoredSelection, setRestoredSelection] = useState(false);

  useEffect(() => {
    if (!exportMenuOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setExportMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen]);

  // Hydrate ?t=PLTR,SNOW,NOW from URL on mount
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const params = new URLSearchParams(window.location.search);
      const raw = params.get("t");
      if (raw !== null) {
        const requested = [
          ...new Set(
            raw
              .split(",")
              .map((t) => t.trim().toUpperCase())
              .filter(Boolean)
          ),
        ].slice(0, MAX_COMPARE_TICKERS);
        const missing = requested.some((t) => !byTicker.has(t));
        if (missing && !catalogLoaded) {
          void ensureFullCatalog().then((fullMap) => {
            if (!active) return;
            setSelectedTickers(requested.filter((t) => fullMap.has(t)));
            setRestoredSelection(true);
          });
          return;
        }
        setSelectedTickers(requested.filter((t) => byTicker.has(t)));
      }
      setRestoredSelection(true);
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep ?t= synced cleanly for 1-click Share without cluttering clean /compare/[slug] URLs on initial load
  useEffect(() => {
    if (!restoredSelection || selectedTickers.length === 0) return;
    const url = new URL(window.location.href);
    if (
      initialTickers &&
      initialTickers.length === selectedTickers.length &&
      initialTickers.every((t, i) => t === selectedTickers[i])
    ) {
      url.searchParams.delete("t");
    } else {
      url.searchParams.set("t", selectedTickers.join(","));
    }
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [selectedTickers, initialTickers, restoredSelection]);

  const selectedItems = useMemo(
    () =>
      selectedTickers
        .map((t) => byTicker.get(t))
        .filter((x): x is ComparisonEntry => Boolean(x)),
    [selectedTickers, byTicker]
  );

  const search = useMemo(() => createCompanySearch(entries, { includeSector: false }), [entries]);
  const suggestions = useMemo(() => (
    addQuery.trim() ? search(addQuery, 6, new Set(selectedTickers)) : []
  ), [addQuery, search, selectedTickers]);

  async function copyExport(text: string, feedback: string) {
    setExportMenuOpen(false);
    try {
      await navigator.clipboard.writeText(text);
      setManualCopy("");
      setExportFeedback(feedback);
      window.setTimeout(() => setExportFeedback(null), 1800);
    } catch {
      setManualCopy(text);
    }
  }

  function addTicker(ticker: string) {
    if (selectedTickers.length >= MAX_COMPARE_TICKERS || selectedTickers.includes(ticker)) return;
    setSelectedTickers((prev) => [...prev, ticker]);
    setAddQuery("");
  }

  function removeTicker(ticker: string) {
    if (selectedTickers.length <= 1) return;
    setSelectedTickers((prev) => prev.filter((t) => t !== ticker));
  }

  const maxTrueMargin = Math.max(10, ...selectedItems.map((i) => Math.abs(i.trueFcfMargin ?? 0)));
  const hasNegativeMargin = selectedItems.some((i) => (i.trueFcfMargin ?? 0) < 0);
  const maxSbcPct = Math.max(
    5,
    ...selectedItems.map((i) => i.sbcPctRevenue ?? 0)
  );
  const growthKey = implied ? "impliedCagr" : "salesGrowth";
  const hasNegativeGrowth = selectedItems.some(item => (item[growthKey] ?? 0) < 0);
  const maxGrowth = Math.max(
    10,
    ...selectedItems.map((i) => Math.abs(i[growthKey] ?? 0))
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="compare" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-5 sm:px-6">
        {/* Header */}
        <section className="flex flex-wrap items-center justify-between gap-3 pb-3 pt-1 sm:pt-2">
          <div>
            <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-4xl">
              Compare
            </h1>
          </div>

          <div ref={exportMenuRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setExportMenuOpen((prev) => !prev)}
              disabled={selectedItems.length === 0}
              aria-expanded={exportMenuOpen}
              aria-haspopup="menu"
              className="btn-pill"
            >
              {exportFeedback ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
                  {exportFeedback}
                </>
              ) : (
                <>
                  <Share2 className="h-3.5 w-3.5" />
                  Share / Export
                  <ChevronDown className="h-3.5 w-3.5 opacity-75" />
                </>
              )}
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 z-40 mt-1.5 w-52 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => copyExport(window.location.href, "Link Copied")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] cursor-pointer"
                >
                  <Link2 className="h-3.5 w-3.5 text-[var(--amber)]" />
                  Copy comparison link
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const { buildComparisonMarkdown } = await import("@/lib/export-markdown");
                    await copyExport(buildComparisonMarkdown(selectedItems, window.location.origin), "Copied MD");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Copy Markdown table
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    exportComparisonCsv(selectedItems);
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] cursor-pointer"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Download CSV
                </button>
                <div className="my-1 border-t border-[var(--border)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const { exportComparisonCard } = await import("@/lib/export-card");
                    exportComparisonCard(selectedItems);
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Export PNG card
                </button>
              </div>
            )}
          </div>
        </section>

        {manualCopy && (
          <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
            <label className="text-xs" htmlFor="comparison-manual-copy">
              Clipboard unavailable. Copy the selected text manually.
            </label>
            <textarea
              id="comparison-manual-copy"
              aria-label="Copy manually"
              ref={copyField}
              readOnly
              value={manualCopy}
              className="mt-2 block w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 text-xs"
            />
            <button type="button" className="mt-2 text-xs" onClick={() => setManualCopy("")}>Done</button>
          </div>
        )}

        {/* Presets & Active Ticker Slots */}
        <section className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {selectedItems.map((item) => (
              <span
                key={item.ticker}
                className="inline-flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs"
              >
                <Link
                  href={`/t/${item.ticker}`}
                  prefetch={false}
                  className="font-ticker font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                >
                  {item.ticker}
                </Link>
                <span className="hidden max-w-[104px] truncate text-[var(--text-secondary)] sm:inline" title={item.name}>
                  {item.name}
                </span>
                {selectedItems.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeTicker(item.ticker)}
                    aria-label={`Remove ${item.ticker}`}
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </span>
            ))}

            {selectedItems.length < MAX_COMPARE_TICKERS ? (
              <div className="relative">
                <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
                  <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={addQuery}
                    onFocus={() => {
                      void ensureFullCatalog();
                    }}
                    onChange={(e) => {
                      void ensureFullCatalog();
                      setAddQuery(e.target.value);
                      setActiveSuggestionIdx(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (e.key === "ArrowDown" && suggestions.length > 0) {
                        e.preventDefault();
                        setActiveSuggestionIdx((prev) => (prev + 1) % suggestions.length);
                      } else if (e.key === "ArrowUp" && suggestions.length > 0) {
                        e.preventDefault();
                        setActiveSuggestionIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length);
                      } else if (e.key === "Enter" && suggestions[activeSuggestionIdx]) {
                        e.preventDefault();
                        addTicker(suggestions[activeSuggestionIdx].ticker);
                      } else if (e.key === "Escape") {
                        setAddQuery("");
                      }
                    }}
                    placeholder="Add ticker…"
                    aria-label="Add company to comparison"
                    className="w-28 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                </div>

                {suggestions.length > 0 && (
                  <ul className="absolute left-0 top-full z-20 mt-1 w-64 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-1 shadow-xl">
                    {suggestions.map((s, idx) => (
                      <li key={s.ticker}>
                        <button
                          type="button"
                          onMouseEnter={() => setActiveSuggestionIdx(idx)}
                          onClick={() => addTicker(s.ticker)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs cursor-pointer ${
                            idx === activeSuggestionIdx
                              ? "bg-[var(--amber-soft)]"
                              : "hover:bg-[var(--surface-subtle)]"
                          }`}
                        >
                          <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                            {s.ticker}
                          </span>
                          <span className="truncate text-[var(--text-secondary)]">
                            {s.name}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <span
                title="Remove a company to swap in another"
                className="font-mono-num shrink-0 px-1 text-xs text-[var(--text-muted)]"
              >
                {selectedItems.length}/{MAX_COMPARE_TICKERS}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="eyebrow mr-1">Presets</span>
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                disabled={catalogLoaded && !preset.tickers.some(t => byTicker.has(t))}
                type="button"
                onClick={async () => {
                  const map = catalogLoaded ? byTicker : await ensureFullCatalog();
                  const next = preset.tickers.filter((t) => map.has(t));
                  if (next.length > 0) setSelectedTickers(next);
                }}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </section>

        {selectedItems.length === 0 && (
          <p role="status" className="mt-6 text-sm text-[var(--text-secondary)]">
            No covered companies selected. Add a ticker or choose a preset to compare stocks.
          </p>
        )}

        {/* Visual Metric Comparison Cards */}
        {selectedItems.length > 0 && <section className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="segmented justify-self-start lg:hidden" role="group" aria-label="Comparison chart">
            {[
              ["margin", "True FCF"],
              ["comp", "Stock comp"],
              ["growth", "Growth"],
            ].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={mobileMetric === id} onClick={() => setMobileMetric(id)}>
                {label}
              </button>
            ))}
          </div>
          {/* True FCF Margin */}
          <div className={`card p-4 sm:p-5 ${mobileMetric === "margin" ? "" : "hidden lg:block"}`}>
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-xs font-semibold">True FCF margin (FCF − SBC)</div>
              {hasNegativeMargin && <span className="font-ticker text-2xs text-[var(--text-muted)]">0% center</span>}
            </div>
            <div className="mt-3.5 space-y-3">
              {selectedItems.map((item) => {
                const margin = item.trueFcfMargin ?? 0;
                const halfWidth = Math.min(
                  50,
                  (Math.abs(margin) / maxTrueMargin) * 50
                );
                return (
                  <div key={item.ticker}>
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <span className="font-ticker font-semibold text-[var(--text-primary)]">
                        {item.ticker}
                      </span>
                      <span
                        className={`font-mono-num font-semibold ${
                          margin >= 0 ? "text-[var(--text-primary)]" : "text-[var(--negative)]"
                        }`}
                      >
                        {formatPct(item.trueFcfMargin)}
                      </span>
                    </div>
                    {hasNegativeMargin ? (
                      <div className="relative h-2.5 w-full overflow-hidden rounded bg-[var(--surface-subtle)]">
                        <div className="absolute inset-y-0 left-1/2 w-px bg-[var(--border-strong)]" />
                        <div
                          className="absolute inset-y-0 rounded-sm transition-all duration-200"
                          style={{
                            left:
                              margin >= 0
                                ? "50%"
                                : `${50 - halfWidth}%`,
                            width: `${item.trueFcfMargin === null ? 0 : Math.max(3, halfWidth)}%`,
                            backgroundColor:
                              margin >= 0
                                ? "var(--amber)"
                                : "var(--negative)",
                          }}
                        />
                      </div>
                    ) : (
                      <div className="h-2.5 w-full overflow-hidden rounded bg-[var(--surface-subtle)]">
                        <div
                          className="h-full rounded-sm bg-[var(--amber)] transition-all duration-200"
                          style={{
                            width: `${Math.min(100, (margin / maxTrueMargin) * 100)}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Stock Comp % */}
          <div className={`card p-4 sm:p-5 ${mobileMetric === "comp" ? "" : "hidden lg:block"}`}>
            <div className="text-xs font-semibold">
              Stock compensation / revenue
            </div>
            <div className="mt-3.5 space-y-3">
              {selectedItems.map((item) => (
                <div key={item.ticker}>
                  <div className="mb-1 flex items-center justify-between text-xs">
                    <span className="font-ticker font-semibold text-[var(--text-primary)]">
                      {item.ticker}
                    </span>
                    <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                      {formatPct(item.sbcPctRevenue)}
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded bg-[var(--surface-subtle)]">
                    <div
                      className="h-full rounded-sm bg-[var(--sbc)] transition-all duration-200"
                      style={{
                        width: `${Math.min(100, ((item.sbcPctRevenue ?? 0) / maxSbcPct) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Compare reported growth by default. */}
          <div className={`card p-4 sm:p-5 ${mobileMetric === "growth" ? "" : "hidden lg:block"}`}>
            <select aria-label="Revenue growth measure" value={growthKey}
              onChange={e => setImplied(e.target.value === "impliedCagr")}
              className="w-full cursor-pointer bg-[var(--surface)] text-xs font-semibold text-[var(--text-primary)]">
              <option value="salesGrowth">Revenue growth · fiscal CAGR</option>
              <option value="impliedCagr">Priced-in revenue growth · 10 years</option>
            </select>
            <div className="mt-3.5 space-y-3">
              {selectedItems.map((item) => {
                const growth = item[growthKey] ?? 0;
                const width = (Math.abs(growth) / maxGrowth) * (hasNegativeGrowth ? 50 : 100);
                const zero = hasNegativeGrowth ? 50 : 0;
                return (
                  <div key={item.ticker}>
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                        {item.ticker}
                      </span>
                      <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                        {formatPct(item[growthKey])}
                      </span>
                    </div>
                    <div className="relative h-2 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                      {hasNegativeGrowth && <div className="absolute inset-y-0 left-1/2 w-px bg-[var(--border-strong)]" />}
                      <div
                        className="absolute inset-y-0 rounded-full opacity-75 transition-all duration-200"
                        style={{
                          left: `${growth < 0 ? zero - width : zero}%`,
                          width: `${width}%`,
                          backgroundColor: growth < 0 ? "var(--negative)" : "var(--text-primary)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>}

        {/* Full Side-by-Side Comparison Ledger */}
        {selectedItems.length > 0 && <section className="mt-6">
          <div
            tabIndex={0}
            role="region"
            aria-label="Side-by-side financial comparison table"
            className="amber-table-wrapper"
          >
            <table className="amber-table">
              <thead>
                <tr>
                  <th scope="col" className={selectedItems.length <= 3 ? "w-[48%]" : undefined}>Metric</th>
                  {selectedItems.map((item) => (
                    <th key={item.ticker} scope="col" className="font-ticker">
                      <Link
                        href={`/t/${item.ticker}`}
                        prefetch={false}
                        className="font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                      >
                        {item.ticker}
                      </Link>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Upside to fair value</th>
                  {selectedItems.map(({ ticker, officialValuation: value }) => (
                    <td key={ticker} data-label={ticker} className="font-mono-num">
                      {value?.status === "valued" ? (
                        <span className="inline-flex flex-col items-end gap-1">
                          {typeof value.upside === "number" && <UpsidePill pct={value.upside * 100} size="lg" />}
                          <small className="text-2xs text-[var(--text-muted)]">
                            {`$${value.fairValue.toFixed(2)}${typeof value.price === "number" ? ` vs $${value.price.toFixed(2)}` : ""}`}
                          </small>
                          <small className="text-2xs text-[var(--text-muted)]">Valued {value.valuationDate}</small>
                        </span>
                      ) : <span className="text-[var(--text-muted)]">Unavailable</span>}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Five-year target per share</th>
                  {selectedItems.map(({ ticker, officialValuation: value }) => (
                    <td key={ticker} data-label={ticker} className="font-mono-num">
                      {value?.status === "valued" ? `$${value.fiveYearTarget.toFixed(2)}` : "Unavailable"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Market Cap</th>
                  {selectedItems.map((i) => (
                    <td key={i.ticker} data-label={i.ticker} className="font-mono-num">
                      {formatCurrencyCompact(i.marketCap)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Revenue (TTM)</th>
                  {selectedItems.map((i) => (
                    <td key={i.ticker} data-label={i.ticker} className="font-mono-num">
                      {formatCurrencyCompact(i.revenue)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Reported FCF</th>
                  {selectedItems.map((i) => (
                    <td key={i.ticker} data-label={i.ticker} className="font-mono-num">
                      {i.reportedFcf === null ? "—" : formatCurrencyCompact(i.reportedFcf)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Stock-Based Comp (SBC)</th>
                  {selectedItems.map((i) => (
                    <td
                      key={i.ticker}
                      data-label={i.ticker}
                      className="font-mono-num"
                    >
                      {formatCurrencyCompact(i.sbc)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">True FCF (FCF − SBC)</th>
                  {selectedItems.map((i) => (
                    <td
                      key={i.ticker}
                      data-label={i.ticker}
                      className={`font-mono-num font-semibold ${
                        (i.trueFcf ?? 0) >= 0 ? "" : "text-[var(--negative)]"
                      }`}
                    >
                      {i.trueFcf === null ? "—" : formatCurrencyCompact(i.trueFcf)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Net Share Dilution (4Y CAGR)</th>
                  {selectedItems.map((i) => (
                    <td
                      key={i.ticker}
                      data-label={i.ticker}
                      className={`font-mono-num ${
                        i.netDilutionCagr > 1.5
                          ? "text-[var(--negative)]"
                          : i.netDilutionCagr < -0.5
                            ? "text-[var(--positive)]"
                            : "text-[var(--text-secondary)]"
                      }`}
                    >
                      {formatPct(i.netDilutionCagr, true)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">{implied ? "Priced-In Growth (10Y)" : "Annualized revenue growth"}</th>
                  {selectedItems.map((i) => (
                    <td
                      key={i.ticker}
                      data-label={i.ticker}
                      className="font-mono-num font-semibold"
                    >
                      {formatPct(i[growthKey])}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </section>}

        <CompareHistoryCharts
          tickers={selectedTickers}
          initialHistory={initialHistory}
        />

        {children}
        <SiteFooter />
      </main>
    </div>
  );
}
