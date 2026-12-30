"use client";

import { useCalculatorPresets } from "@/lib/use-calculator-presets";
import { useState } from "react";
import Link from "next/link";
import { ArrowRight, RotateCcw } from "lucide-react";
import { formatPct } from "@/lib/finance";

export interface SbcCalculatorPreset {
  ticker: string;
  name: string;
  marketCap: number;
  revenue: number;
  reportedFcf: number;
  sbc: number;
  netDilutionCagr: number;
}

const DEFAULT_CUSTOM = {
  marketCapB: 40,
  revenueB: 4,
  reportedFcfB: 1.1,
  sbcB: 0.45,
  annualDilutionPct: 2.8,
  years: 5,
};

export function SbcDilutionCalculator({ presets }: { presets: SbcCalculatorPreset[] }) {
  const [selectedTicker, setSelectedTicker] = useState<string | null>(
    presets.find((p) => p.ticker === "PLTR")?.ticker ?? presets[0]?.ticker ?? null
  );

  const initialPreset = presets.find((p) => p.ticker === selectedTicker) ?? null;

  const [marketCapB, setMarketCapB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.marketCap / 1000).toFixed(3)) : DEFAULT_CUSTOM.marketCapB
  );
  const [revenueB, setRevenueB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.revenue / 1000).toFixed(3)) : DEFAULT_CUSTOM.revenueB
  );
  const [reportedFcfB, setReportedFcfB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.reportedFcf / 1000).toFixed(3)) : DEFAULT_CUSTOM.reportedFcfB
  );
  const [sbcB, setSbcB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.sbc / 1000).toFixed(3)) : DEFAULT_CUSTOM.sbcB
  );
  const [annualDilutionPct, setAnnualDilutionPct] = useState<number>(() =>
    initialPreset ? Number(initialPreset.netDilutionCagr.toFixed(1)) : DEFAULT_CUSTOM.annualDilutionPct
  );
  const [years, setYears] = useState<number>(DEFAULT_CUSTOM.years);

  const { query, setQuery, clearSearch, filteredPresets, message } =
    useCalculatorPresets(presets, selectedTicker, applyPreset, resetToCustom);

  function applyPreset(preset: SbcCalculatorPreset) {
    setSelectedTicker(preset.ticker);
    clearSearch();
    setMarketCapB(Number((preset.marketCap / 1000).toFixed(3)));
    setRevenueB(Number((preset.revenue / 1000).toFixed(3)));
    setReportedFcfB(Number((preset.reportedFcf / 1000).toFixed(3)));
    setSbcB(Number((preset.sbc / 1000).toFixed(3)));
    setAnnualDilutionPct(Number(preset.netDilutionCagr.toFixed(1)));
  }

  function resetToCustom() {
    clearSearch();
    setSelectedTicker(null);
    setMarketCapB(DEFAULT_CUSTOM.marketCapB);
    setRevenueB(DEFAULT_CUSTOM.revenueB);
    setReportedFcfB(DEFAULT_CUSTOM.reportedFcfB);
    setSbcB(DEFAULT_CUSTOM.sbcB);
    setAnnualDilutionPct(DEFAULT_CUSTOM.annualDilutionPct);
    setYears(DEFAULT_CUSTOM.years);
  }

  const trueFcfB = reportedFcfB - sbcB;
  const sbcPctRev = revenueB > 0 ? (sbcB / revenueB) * 100 : null;
  const sbcPctFcf = reportedFcfB > 0 ? (sbcB / reportedFcfB) * 100 : null;
  const reportedFcfMargin = revenueB > 0 ? (reportedFcfB / revenueB) * 100 : null;
  const trueFcfMargin = revenueB > 0 ? (trueFcfB / revenueB) * 100 : null;
  const multiplier = Math.pow(1 + annualDilutionPct / 100, years);
  const shareMultiplier = annualDilutionPct > -100 && Number.isFinite(multiplier * 100) ? multiplier : null;
  const cumulativeShareChangePct = shareMultiplier === null ? null : (shareMultiplier - 1) * 100;
  const ownershipRetainedPct = shareMultiplier === null ? null : 100 / shareMultiplier;
  const reportedMultiple = marketCapB > 0 && reportedFcfB > 0 ? marketCapB / reportedFcfB : null;
  const trueMultiple = marketCapB > 0 && trueFcfB > 0 ? marketCapB / trueFcfB : null;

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

        {message && <p role="status" className="mt-2 break-words text-xs text-[var(--text-secondary)]">{message}</p>}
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

        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Market Cap ($B)</span>
            <input
              type="number"
              min={0.1}
              step="any"
              value={marketCapB}
              onChange={(e) => {
                setSelectedTicker(null);
                setMarketCapB(Math.max(0, Number(e.target.value) || 0));
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Annual Revenue ($B)</span>
            <input
              type="number"
              min={0.01}
              step="any"
              value={revenueB}
              onChange={(e) => {
                setSelectedTicker(null);
                setRevenueB(Math.max(0, Number(e.target.value) || 0));
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Reported Free Cash Flow ($B)</span>
            <input
              type="number"
              step="any"
              value={reportedFcfB}
              onChange={(e) => {
                setSelectedTicker(null);
                setReportedFcfB(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Stock-Based Compensation ($B)</span>
            <input
              type="number"
              min={0}
              step="any"
              value={sbcB}
              onChange={(e) => {
                setSelectedTicker(null);
                setSbcB(Math.max(0, Number(e.target.value) || 0));
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Annual Net Share Change (%/yr)</span>
            <input
              type="number"
              min={-100}
              step="any"
              value={annualDilutionPct}
              aria-invalid={shareMultiplier === null}
              onChange={(e) => {
                setSelectedTicker(null);
                setAnnualDilutionPct(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
            {shareMultiplier === null && <span role="alert">Enter a valid rate above −100%.</span>}
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Holding Period (Years)</span>
            <input
              type="number"
              min={1}
              max={20}
              step={1}
              value={years}
              onChange={(e) => setYears(Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 1))))}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
        </div>
      </div>

      <div className="card flex flex-col justify-between p-5 lg:col-span-5">
        <div>
          <p className="text-xs font-medium text-[var(--text-muted)]">SBC-adjusted True Free Cash Flow</p>
          <div className="font-mono-num mt-1 text-3xl font-semibold text-[var(--amber)]">
            {`${trueFcfB < 0 ? "−" : ""}$${Math.abs(trueFcfB).toFixed(2)}B`}
          </div>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            True FCF margin {formatPct(trueFcfMargin)} vs. headline {formatPct(reportedFcfMargin)}
          </p>

          <dl className="mt-5 space-y-3 border-t border-[var(--border)] pt-4 text-xs">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">SBC as % of revenue</dt>
              <dd className="font-mono-num font-semibold text-[var(--sbc)]">{formatPct(sbcPctRev)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">SBC as % of reported FCF</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">
                {sbcPctFcf !== null ? formatPct(sbcPctFcf) : "N/A"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">{years}-year cumulative share change</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">
                {formatPct(cumulativeShareChangePct, true)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">Ownership stake retained after {years}y</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">
                {formatPct(ownershipRetainedPct)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-t border-[var(--border)] pt-3">
              <dt className="text-[var(--text-secondary)]">P / Reported FCF</dt>
              <dd className="font-mono-num text-[var(--text-secondary)]">
                {reportedMultiple !== null ? `${reportedMultiple.toFixed(1)}x` : "N/A"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">P / True FCF</dt>
              <dd className="font-mono-num font-semibold text-[var(--text-primary)]">
                {trueMultiple !== null ? `${trueMultiple.toFixed(1)}x` : trueFcfB < 0 ? "Negative True FCF" : "N/A"}
              </dd>
            </div>
          </dl>
        </div>

        {selectedTicker && (
          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <Link prefetch={false}
              href={`/t/${selectedTicker}/sbc`}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--amber)] hover:underline"
            >
              View full {selectedTicker} SBC &amp; Dilution breakdown
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
