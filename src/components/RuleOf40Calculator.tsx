"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowRight, RotateCcw } from "lucide-react";
import { formatPct } from "@/lib/finance";

export interface RuleOf40Preset {
  ticker: string;
  name: string;
  revenueCagr: number;
  trueFcfMargin: number;
  sbcPctRevenue: number;
}

const DEFAULT_CUSTOM = {
  revenueGrowthPct: 24,
  reportedFcfMarginPct: 26,
  sbcPctRevenue: 11,
};

export function RuleOf40Calculator({ presets }: { presets: RuleOf40Preset[] }) {
  const [query, setQuery] = useState("");
  const [selectedTicker, setSelectedTicker] = useState<string | null>(
    presets.find((p) => p.ticker === "MSFT")?.ticker ?? presets[0]?.ticker ?? null
  );

  const initialPreset = presets.find((p) => p.ticker === selectedTicker) ?? null;

  const [revenueGrowthPct, setRevenueGrowthPct] = useState<number>(() =>
    initialPreset ? Number(initialPreset.revenueCagr.toFixed(1)) : DEFAULT_CUSTOM.revenueGrowthPct
  );
  const [reportedFcfMarginPct, setReportedFcfMarginPct] = useState<number>(() =>
    initialPreset
      ? Number((initialPreset.trueFcfMargin + initialPreset.sbcPctRevenue).toFixed(1))
      : DEFAULT_CUSTOM.reportedFcfMarginPct
  );
  const [sbcPctRevenue, setSbcPctRevenue] = useState<number>(() =>
    initialPreset ? Number(initialPreset.sbcPctRevenue.toFixed(1)) : DEFAULT_CUSTOM.sbcPctRevenue
  );

  const filteredPresets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return presets.slice(0, 8);
    return presets
      .filter((p) => p.ticker.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [presets, query]);

  function applyPreset(preset: RuleOf40Preset) {
    setSelectedTicker(preset.ticker);
    setQuery("");
    setRevenueGrowthPct(Number(preset.revenueCagr.toFixed(1)));
    setReportedFcfMarginPct(Number((preset.trueFcfMargin + preset.sbcPctRevenue).toFixed(1)));
    setSbcPctRevenue(Number(preset.sbcPctRevenue.toFixed(1)));
  }

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("ticker")?.trim().toUpperCase();
    if (!requested) return;
    const match = presets.find((p) => p.ticker === requested);
    if (!match || match.ticker === selectedTicker) return;
    const frame = window.requestAnimationFrame(() => applyPreset(match));
    return () => window.cancelAnimationFrame(frame);
    // Run once on mount for ?ticker= deep links.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function resetToCustom() {
    setSelectedTicker(null);
    setRevenueGrowthPct(DEFAULT_CUSTOM.revenueGrowthPct);
    setReportedFcfMarginPct(DEFAULT_CUSTOM.reportedFcfMarginPct);
    setSbcPctRevenue(DEFAULT_CUSTOM.sbcPctRevenue);
  }

  const trueFcfMarginPct = reportedFcfMarginPct - sbcPctRevenue;
  const headlineScore = revenueGrowthPct + reportedFcfMarginPct;
  const trueScore = revenueGrowthPct + trueFcfMarginPct;
  const passesTrueRule = trueScore >= 40;
  const passesHeadlineOnly = !passesTrueRule && headlineScore >= 40;

  return (
    <section className="mt-8 grid gap-6 lg:grid-cols-12">
      <div className="card p-5 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--text-secondary)]">
            Load SEC company preset
          </span>
          <button
            type="button"
            onClick={resetToCustom}
            className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        </div>

        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search ticker or company name..."
          aria-label="Search company preset"
          className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--amber)] focus:outline-none"
        />

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {filteredPresets.map((p) => (
            <button
              key={p.ticker}
              type="button"
              onClick={() => applyPreset(p)}
              className={`font-ticker rounded-md px-2 py-1 text-2xs font-medium transition-colors ${
                selectedTicker === p.ticker
                  ? "bg-[var(--amber-soft)] text-[var(--amber)] ring-1 ring-inset ring-[var(--amber-border)]"
                  : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {p.ticker}
            </button>
          ))}
        </div>

        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Revenue Growth (%)</span>
            <input
              type="number"
              step={0.5}
              value={revenueGrowthPct}
              onChange={(e) => {
                setSelectedTicker(null);
                setRevenueGrowthPct(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Headline FCF Margin (%)</span>
            <input
              type="number"
              step={0.5}
              value={reportedFcfMarginPct}
              onChange={(e) => {
                setSelectedTicker(null);
                setReportedFcfMarginPct(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">SBC % of Revenue</span>
            <input
              type="number"
              min={0}
              step={0.5}
              value={sbcPctRevenue}
              onChange={(e) => {
                setSelectedTicker(null);
                setSbcPctRevenue(Math.max(0, Number(e.target.value) || 0));
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
        </div>
      </div>

      <div className="card flex flex-col justify-between p-5 lg:col-span-5">
        <div>
          <p className="text-xs font-medium text-[var(--text-muted)]">True Rule of 40 Score</p>
          <div className="font-mono-num mt-1 text-3xl font-semibold text-[var(--amber)]">
            {formatPct(trueScore)}
          </div>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {passesTrueRule
              ? "Passes the Rule of 40 even after deducting stock-based compensation."
              : passesHeadlineOnly
              ? "Passes only on headline FCF; falls below 40% once SBC is deducted."
              : "Below 40% on both headline and SBC-adjusted True FCF."}
          </p>

          <dl className="mt-5 space-y-3 border-t border-[var(--border)] pt-4 text-xs">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">Headline Rule of 40</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">{formatPct(headlineScore)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">True FCF margin (FCF minus SBC)</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">{formatPct(trueFcfMarginPct)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">SBC drag on score</dt>
              <dd className="font-mono-num font-semibold text-[var(--sbc)]">-{formatPct(sbcPctRevenue)}</dd>
            </div>
          </dl>
        </div>

        {selectedTicker && (
          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <Link prefetch={false}
              href={`/t/${selectedTicker}/sbc`}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--amber)] hover:underline"
            >
              Inspect {selectedTicker} True FCF &amp; SBC
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
