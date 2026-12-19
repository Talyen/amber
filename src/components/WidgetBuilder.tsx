"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Check, Copy, ExternalLink } from "lucide-react";
import { SITE_URL } from "@/lib/site";

export interface WidgetTickerOption {
  ticker: string;
  name: string;
}

type WidgetChart = "sankey" | "true-fcf" | "reverse-dcf" | "valuation";
type WidgetTheme = "auto" | "light" | "dark";
type BadgeMetric = "true-fcf" | "sbc" | "implied-growth" | "dilution";

const BADGE_OPTIONS: { id: BadgeMetric; label: string }[] = [
  { id: "true-fcf", label: "True FCF" },
  { id: "sbc", label: "SBC % Rev" },
  { id: "implied-growth", label: "Implied 10Y Growth" },
  { id: "dilution", label: "4Y Share Trend" },
];

const CHART_OPTIONS: { id: WidgetChart; label: string; height: number; summary: string }[] = [
  {
    id: "sankey",
    label: "Revenue Sankey",
    height: 460,
    summary: "Income statement flow from revenue to operating income and net income.",
  },
  {
    id: "true-fcf",
    label: "True FCF vs. SBC",
    height: 420,
    summary: "Reported Free Cash Flow, Stock-Based Compensation, and True FCF history.",
  },
  {
    id: "reverse-dcf",
    label: "Reverse DCF",
    height: 440,
    summary: "10-year revenue growth rate priced into the current stock price.",
  },
  {
    id: "valuation",
    label: "Fair Value Card",
    height: 220,
    summary: "Compact summary of Amber's published 5-year fair value estimate.",
  },
];

export function WidgetBuilder({ options }: { options: WidgetTickerOption[] }) {
  const [ticker, setTicker] = useState(
    options.find((o) => o.ticker === "NVDA")?.ticker ?? options[0]?.ticker ?? "NVDA"
  );
  const [query, setQuery] = useState("");
  const [chart, setChart] = useState<WidgetChart>("sankey");
  const [theme, setTheme] = useState<WidgetTheme>("auto");
  const [badgeMetric, setBadgeMetric] = useState<BadgeMetric>("true-fcf");
  const [copied, setCopied] = useState(false);
  const [copiedBadge, setCopiedBadge] = useState(false);

  const selectedChart = CHART_OPTIONS.find((c) => c.id === chart) ?? CHART_OPTIONS[0];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options.slice(0, 10);
    return options
      .filter((o) => o.ticker.toLowerCase().includes(q) || o.name.toLowerCase().includes(q))
      .slice(0, 10);
  }, [options, query]);

  const embedPath = useMemo(() => {
    const params = new URLSearchParams({ chart });
    if (theme !== "auto") params.set("theme", theme);
    return `/embed/${encodeURIComponent(ticker)}?${params.toString()}`;
  }, [ticker, chart, theme]);

  const iframeCode = `<iframe src="${SITE_URL}${embedPath}" width="100%" height="${selectedChart.height}" style="border:0;border-radius:12px;overflow:hidden;" loading="lazy" title="${ticker} ${selectedChart.label} by Amber"></iframe>`;
  const badgePath = `/api/badge/${encodeURIComponent(ticker)}?metric=${badgeMetric}`;
  const badgeMarkdown = `[![${ticker} ${BADGE_OPTIONS.find((b) => b.id === badgeMetric)?.label ?? "True FCF"} on Amber](${SITE_URL}${badgePath})](${SITE_URL}/t/${encodeURIComponent(ticker)})`;

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(iframeCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API unavailable in restricted contexts.
    }
  }

  async function copyBadgeMarkdown() {
    try {
      await navigator.clipboard.writeText(badgeMarkdown);
      setCopiedBadge(true);
      window.setTimeout(() => setCopiedBadge(false), 2000);
    } catch {
      // Clipboard API unavailable in restricted contexts.
    }
  }

  return (
    <section className="mt-8 space-y-6">
      <div className="card p-5">
        <div className="grid gap-5 md:grid-cols-3">
          <div>
            <label htmlFor="widget-ticker-search" className="block text-xs font-medium text-[var(--text-secondary)]">
              Company
            </label>
            <input
              id="widget-ticker-search"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ticker (current: ${ticker})`}
              className="mt-1.5 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--amber)] focus:outline-none"
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {filtered.map((opt) => (
                <button
                  key={opt.ticker}
                  type="button"
                  onClick={() => {
                    setTicker(opt.ticker);
                    setQuery("");
                  }}
                  className={`font-ticker rounded-md px-2 py-1 text-2xs font-medium transition-colors ${
                    opt.ticker === ticker
                      ? "bg-[var(--amber-soft)] text-[var(--amber)] ring-1 ring-inset ring-[var(--amber-border)]"
                      : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.ticker}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">Chart type</span>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              {CHART_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setChart(opt.id)}
                  className={`rounded-lg border px-2.5 py-2 text-left text-xs font-medium transition-colors ${
                    opt.id === chart
                      ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                      : "border-[var(--border)] bg-[var(--bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="mt-2 text-2xs text-[var(--text-muted)]">{selectedChart.summary}</p>
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">Theme</span>
            <div className="mt-1.5 flex gap-1.5">
              {(["auto", "light", "dark"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setTheme(mode)}
                  className={`flex-1 rounded-lg border px-2.5 py-2 text-xs font-medium capitalize transition-colors ${
                    theme === mode
                      ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                      : "border-[var(--border)] bg-[var(--bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
            <div className="mt-4 flex items-center gap-3 text-xs">
              <Link prefetch={false}
                href={`/t/${ticker}`}
                className="inline-flex items-center gap-1 text-[var(--amber)] hover:underline"
              >
                Open {ticker} workspace
                <ExternalLink className="h-3 w-3" />
              </Link>
            </div>
          </div>
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
          <span className="text-xs font-medium text-[var(--text-primary)]">
            Live preview: {ticker} {selectedChart.label}
          </span>
          <button
            type="button"
            onClick={copyCode}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-1.5 text-xs font-medium text-[var(--amber)] transition-colors hover:brightness-105"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied iframe" : "Copy iframe HTML"}
          </button>
        </div>

        <div className="bg-[var(--bg)] p-4">
          <iframe
            key={embedPath}
            src={embedPath}
            title={`${ticker} ${selectedChart.label} preview`}
            className="w-full rounded-xl border border-[var(--border)]"
            style={{ height: selectedChart.height }}
            loading="lazy"
          />
        </div>

        <div className="border-t border-[var(--border)] bg-[var(--surface-subtle)] p-4">
          <pre className="overflow-x-auto font-mono text-2xs leading-relaxed text-[var(--text-secondary)]">
            <code>{iframeCode}</code>
          </pre>
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
          <div>
            <span className="text-xs font-medium text-[var(--text-primary)]">
              Live SVG Badge for GitHub READMEs &amp; Markdown
            </span>
            <p className="mt-0.5 text-2xs text-[var(--text-muted)]">
              Works anywhere iframes are blocked. Updates automatically from SEC EDGAR filings.
            </p>
          </div>
          <button
            type="button"
            onClick={copyBadgeMarkdown}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-1.5 text-xs font-medium text-[var(--amber)] transition-colors hover:brightness-105"
          >
            {copiedBadge ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedBadge ? "Copied Markdown" : "Copy Markdown badge"}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="flex flex-wrap gap-1.5">
            {BADGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setBadgeMetric(opt.id)}
                className={`rounded-lg border px-2.5 py-1.5 text-2xs font-medium transition-colors ${
                  badgeMetric === opt.id
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={badgePath} alt={`${ticker} live Amber metric badge`} height={22} />
        </div>

        <div className="border-t border-[var(--border)] bg-[var(--surface-subtle)] p-4">
          <pre className="overflow-x-auto font-mono text-2xs leading-relaxed text-[var(--text-secondary)]">
            <code>{badgeMarkdown}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}
