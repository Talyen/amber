"use client";

import { useCalculatorPresets } from "@/lib/use-calculator-presets";
import { useState } from "react";
import Link from "next/link";
import { ArrowRight, RotateCcw } from "lucide-react";
import { formatPct } from "@/lib/finance";

export interface FcfYieldPreset {
  ticker: string;
  name: string;
  marketCap: number;
  netDebt: number;
  reportedFcf: number;
  sbc: number;
}

const DEFAULT_CUSTOM = {
  marketCapB: 100,
  netDebtB: 0,
  reportedFcfB: 5.5,
  sbcB: 1.2,
};

export function FcfYieldCalculator({ presets }: { presets: FcfYieldPreset[] }) {
  const [selectedTicker, setSelectedTicker] = useState<string | null>(
    presets.find((p) => p.ticker === "AAPL")?.ticker ?? presets[0]?.ticker ?? null
  );

  const initialPreset = presets.find((p) => p.ticker === selectedTicker) ?? null;

  const [marketCapB, setMarketCapB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.marketCap / 1000).toFixed(3)) : DEFAULT_CUSTOM.marketCapB
  );
  const [netDebtB, setNetDebtB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.netDebt / 1000).toFixed(3)) : DEFAULT_CUSTOM.netDebtB
  );
  const [reportedFcfB, setReportedFcfB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.reportedFcf / 1000).toFixed(3)) : DEFAULT_CUSTOM.reportedFcfB
  );
  const [sbcB, setSbcB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.sbc / 1000).toFixed(3)) : DEFAULT_CUSTOM.sbcB
  );

  const { query, setQuery, clearSearch, filteredPresets, message } =
    useCalculatorPresets(presets, selectedTicker, applyPreset, resetToCustom);

  function applyPreset(preset: FcfYieldPreset) {
    setSelectedTicker(preset.ticker);
    clearSearch();
    setMarketCapB(Number((preset.marketCap / 1000).toFixed(3)));
    setNetDebtB(Number((preset.netDebt / 1000).toFixed(3)));
    setReportedFcfB(Number((preset.reportedFcf / 1000).toFixed(3)));
    setSbcB(Number((preset.sbc / 1000).toFixed(3)));
  }

  function resetToCustom() {
    clearSearch();
    setSelectedTicker(null);
    setMarketCapB(DEFAULT_CUSTOM.marketCapB);
    setNetDebtB(DEFAULT_CUSTOM.netDebtB);
    setReportedFcfB(DEFAULT_CUSTOM.reportedFcfB);
    setSbcB(DEFAULT_CUSTOM.sbcB);
  }

  const trueFcfB = reportedFcfB - sbcB;
  const evB = marketCapB + netDebtB;
  const headlineYield = marketCapB > 0 ? (reportedFcfB / marketCapB) * 100 : null;
  const trueYield = marketCapB > 0 ? (trueFcfB / marketCapB) * 100 : null;
  const evTrueYield = marketCapB > 0 && evB > 0 ? (trueFcfB / evB) * 100 : null;
  const yieldSpread = marketCapB > 0 ? (sbcB / marketCapB) * 100 : null;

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
            <span className="text-[var(--text-secondary)]">Net Debt ($B, negative = net cash)</span>
            <input
              type="number"
              step="any"
              value={netDebtB}
              onChange={(e) => {
                setSelectedTicker(null);
                setNetDebtB(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--amber)] focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="text-[var(--text-secondary)]">Headline Free Cash Flow ($B)</span>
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
        </div>
      </div>

      <div className="card flex flex-col justify-between p-5 lg:col-span-5">
        <div>
          <p className="text-xs font-medium text-[var(--text-muted)]">True Free Cash Flow Yield</p>
          <div className="font-mono-num mt-1 text-3xl font-semibold text-[var(--amber)]">
            {formatPct(trueYield)}
          </div>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {headlineYield === null ? "Enter a positive market cap to calculate yields." :
              <>vs. {formatPct(headlineYield)} headline FCF yield (SBC drag of {formatPct(yieldSpread)})</>}
          </p>

          <dl className="mt-5 space-y-3 border-t border-[var(--border)] pt-4 text-xs">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">True FCF / Enterprise Value</dt>
              <dd className="font-mono-num font-semibold text-[var(--text-primary)]">{formatPct(evTrueYield)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">True Free Cash Flow</dt>
              <dd className="font-mono-num font-medium text-[var(--text-primary)]">{`${trueFcfB < 0 ? "−" : ""}$${Math.abs(trueFcfB).toFixed(2)}B`}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">Enterprise Value</dt>
              <dd className="font-mono-num font-medium text-[var(--text-secondary)]">{marketCapB > 0 ? `${evB < 0 ? "−" : ""}$${Math.abs(evB).toFixed(3)}B` : "N/A"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">Implied EV / True FCF</dt>
              <dd className="font-mono-num font-semibold text-[var(--text-primary)]">
                {evTrueYield !== null && trueFcfB > 0 ? `${(evB / trueFcfB).toFixed(1)}x` : "N/A"}
              </dd>
            </div>
          </dl>
        </div>

        {selectedTicker && (
          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <Link prefetch={false}
              href={`/t/${selectedTicker}/valuation`}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--amber)] hover:underline"
            >
              Open {selectedTicker} Valuation Studio
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
