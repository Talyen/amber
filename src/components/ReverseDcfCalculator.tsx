"use client";

import { useCalculatorPresets } from "@/lib/use-calculator-presets";
import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowRight, RotateCcw } from "lucide-react";
import { formatCurrencyCompact, formatPct, solveReverseDcf } from "@/lib/finance";

export interface CalculatorPreset {
  ticker: string;
  name: string;
  enterpriseValue: number;
  revenue: number;
  trueFcfMargin: number;
  sbcPctRevenue: number;
}

const DEFAULT_CUSTOM = {
  enterpriseValueB: 50,
  revenueB: 5,
  currentTrueFcfMarginPct: 18,
  targetReportedFcfMarginPct: 26,
  sbcDragPct: 4,
  waccPct: 10,
  terminalMultiple: 20,
};

export function ReverseDcfCalculator({ presets }: { presets: CalculatorPreset[] }) {
  const [selectedTicker, setSelectedTicker] = useState<string | null>(
    presets.find((p) => p.ticker === "NVDA")?.ticker ?? presets[0]?.ticker ?? null
  );

  const initialPreset = presets.find((p) => p.ticker === selectedTicker) ?? null;

  const [enterpriseValueB, setEnterpriseValueB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.enterpriseValue / 1000).toFixed(3)) : DEFAULT_CUSTOM.enterpriseValueB
  );
  const [revenueB, setRevenueB] = useState<number>(() =>
    initialPreset ? Number((initialPreset.revenue / 1000).toFixed(3)) : DEFAULT_CUSTOM.revenueB
  );
  const [currentTrueFcfMarginPct, setCurrentTrueFcfMarginPct] = useState<number>(() =>
    initialPreset ? Number(initialPreset.trueFcfMargin.toFixed(1)) : DEFAULT_CUSTOM.currentTrueFcfMarginPct
  );
  const [targetReportedFcfMarginPct, setTargetReportedFcfMarginPct] = useState<number>(() =>
    initialPreset
      ? Math.max(8, Math.min(60, Number((initialPreset.trueFcfMargin + initialPreset.sbcPctRevenue).toFixed(1))))
      : DEFAULT_CUSTOM.targetReportedFcfMarginPct
  );
  const [sbcDragPct, setSbcDragPct] = useState<number>(() =>
    initialPreset ? Math.max(0, Number(initialPreset.sbcPctRevenue.toFixed(1))) : DEFAULT_CUSTOM.sbcDragPct
  );
  const [waccPct, setWaccPct] = useState<number>(DEFAULT_CUSTOM.waccPct);
  const [terminalMultiple, setTerminalMultiple] = useState<number>(DEFAULT_CUSTOM.terminalMultiple);

  const { query, setQuery, clearSearch, filteredPresets, message } =
    useCalculatorPresets(presets, selectedTicker, applyPreset, resetToCustom);

  function applyPreset(preset: CalculatorPreset) {
    setSelectedTicker(preset.ticker);
    clearSearch();
    setEnterpriseValueB(Number((preset.enterpriseValue / 1000).toFixed(3)));
    setRevenueB(Number((preset.revenue / 1000).toFixed(3)));
    setCurrentTrueFcfMarginPct(Number(preset.trueFcfMargin.toFixed(1)));
    setTargetReportedFcfMarginPct(
      Math.max(8, Math.min(60, Number((preset.trueFcfMargin + preset.sbcPctRevenue).toFixed(1))))
    );
    setSbcDragPct(Math.max(0, Number(preset.sbcPctRevenue.toFixed(1))));
    setWaccPct(10);
    setTerminalMultiple(20);
  }

  function resetToCustom() {
    clearSearch();
    setSelectedTicker(null);
    setEnterpriseValueB(DEFAULT_CUSTOM.enterpriseValueB);
    setRevenueB(DEFAULT_CUSTOM.revenueB);
    setCurrentTrueFcfMarginPct(DEFAULT_CUSTOM.currentTrueFcfMarginPct);
    setTargetReportedFcfMarginPct(DEFAULT_CUSTOM.targetReportedFcfMarginPct);
    setSbcDragPct(DEFAULT_CUSTOM.sbcDragPct);
    setWaccPct(DEFAULT_CUSTOM.waccPct);
    setTerminalMultiple(DEFAULT_CUSTOM.terminalMultiple);
  }

  const targetTrueFcfMarginPct = Math.max(2, targetReportedFcfMarginPct - sbcDragPct);

  const result = useMemo(
    () =>
      solveReverseDcf({
        enterpriseValue: Math.max(0, enterpriseValueB) * 1000,
        baseRevenue: Math.max(0, revenueB) * 1000,
        waccPct,
        terminalMultiple,
        currentTrueFcfMarginPct,
        targetTrueFcfMarginPct,
      }),
    [enterpriseValueB, revenueB, waccPct, terminalMultiple, currentTrueFcfMarginPct, targetTrueFcfMarginPct]
  );

  const solved = !result.clamped;
  const activePreset = presets.find((p) => p.ticker === selectedTicker) ?? null;
  const sbcMax = Math.max(25, Math.ceil(activePreset?.sbcPctRevenue ?? 0));

  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-[1.2fr_1fr]">
      <section className="card space-y-5 p-5 sm:p-6">
        <div>
          <label htmlFor="rdcf-ticker-search" className="text-xs font-semibold text-[var(--text-primary)]">
            Pre-fill from SEC filings (or edit numbers below)
          </label>
          <div className="mt-2 flex gap-2">
            <input
              id="rdcf-ticker-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search ticker or company (e.g. NVDA, MSFT, COST)…"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--amber-border)] focus:outline-none"
            />
            <button
              type="button"
              onClick={resetToCustom}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Custom
            </button>
          </div>
          {message && <p role="status" className="mt-2 break-words text-xs text-[var(--text-secondary)]">{message}</p>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {filteredPresets.map((preset) => (
              <button
                key={preset.ticker}
                type="button"
                onClick={() => applyPreset(preset)}
                className={`font-ticker rounded-md border px-2 py-1 text-2xs font-semibold transition-colors cursor-pointer ${
                  selectedTicker === preset.ticker
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {preset.ticker}
              </button>
            ))}
          </div>
        </div>

        <div className="grid gap-4 border-t border-[var(--border)] pt-4 sm:grid-cols-2">
          <label className="block text-xs text-[var(--text-secondary)]">
            <span>Enterprise Value ($B)</span>
            <input
              type="number"
              min={0.1}
              step="any"
              value={enterpriseValueB}
              onChange={(e) => {
                setSelectedTicker(null);
                setEnterpriseValueB(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm font-semibold text-[var(--text-primary)]"
            />
          </label>
          <label className="block text-xs text-[var(--text-secondary)]">
            <span>Base Annual Revenue ($B)</span>
            <input
              type="number"
              min={0.01}
              step="any"
              value={revenueB}
              onChange={(e) => {
                setSelectedTicker(null);
                setRevenueB(Number(e.target.value) || 0);
              }}
              className="font-mono-num mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm font-semibold text-[var(--text-primary)]"
            />
          </label>
        </div>

        <div className="space-y-4 border-t border-[var(--border)] pt-4">
          <SliderRow
            label="Discount Rate (WACC)"
            value={waccPct}
            min={6}
            max={16}
            step={0.5}
            suffix="%"
            onChange={setWaccPct}
          />
          <SliderRow
            label="Terminal Multiple (EV / Year-10 True FCF)"
            value={terminalMultiple}
            min={8}
            max={35}
            step={1}
            suffix="×"
            onChange={setTerminalMultiple}
          />
          <SliderRow
            label="Year-10 Reported FCF Margin"
            value={targetReportedFcfMarginPct}
            min={5}
            max={60}
            step={1}
            suffix="%"
            onChange={setTargetReportedFcfMarginPct}
          />
          <SliderRow
            label="Long-Term SBC Drag (% Revenue)"
            value={sbcDragPct}
            min={0}
            max={sbcMax}
            step={0.5}
            suffix="%"
            onChange={setSbcDragPct}
          />
        </div>
      </section>

      <section className="card flex flex-col justify-between p-5 sm:p-6">
        <div>
          <p className="eyebrow text-[var(--amber)]">Priced-In 10-Year Revenue Growth</p>
          <div className="font-mono-num mt-2 text-4xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-5xl">
            {result.clamped === "negative-ev"
              ? "N/A"
              : result.clamped === "high"
                ? ">85%"
                : result.clamped === "low"
                  ? "<-25%"
                  : formatPct(result.impliedRevenueCagrPct, true)}
            {result.clamped !== "negative-ev" && <span className="ml-1.5 text-base font-normal text-[var(--text-muted)]">/ yr</span>}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
            {result.clamped === "negative-ev" ? (
              "Enter positive values for enterprise value and revenue to calculate growth."
            ) : !solved ? (
              "The required growth rate is outside the model’s range. Year-ten estimates are unavailable."
            ) : (
              <>
                {activePreset ? `${activePreset.name} (${activePreset.ticker})` : "This business"} must compound revenue at this rate for 10 years, ending at a{" "}
                <strong className="text-[var(--text-primary)]">{targetTrueFcfMarginPct.toFixed(1)}%</strong> True FCF margin, to earn a{" "}
                <strong className="text-[var(--text-primary)]">{waccPct.toFixed(1)}%</strong> annual return.
              </>
            )}
          </p>

          <dl className="mt-5 divide-y divide-[var(--border)] border-y border-[var(--border)] text-xs">
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[var(--text-muted)]">Implied Year-10 Revenue</dt>
              <dd className="font-mono-num font-semibold text-[var(--text-primary)]">
                {solved ? formatCurrencyCompact(result.year10Revenue) : "N/A"}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[var(--text-muted)]">Implied Year-10 True FCF</dt>
              <dd className="font-mono-num font-semibold text-[var(--text-primary)]">
                {solved ? formatCurrencyCompact(result.year10TrueFcf) : "N/A"}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[var(--text-muted)]">PV of 10Y Cash Flows</dt>
              <dd className="font-mono-num text-[var(--text-secondary)]">
                {solved ? formatCurrencyCompact(result.explicitCashFlowPv) : "N/A"}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[var(--text-muted)]">PV of Terminal Value</dt>
              <dd className="font-mono-num text-[var(--text-secondary)]">
                {solved ? formatCurrencyCompact(result.terminalValuePv) : "N/A"}
              </dd>
            </div>
          </dl>
        </div>

        <div className="mt-5 space-y-2">
          {activePreset && (
            <Link prefetch={false}
              href={`/t/${activePreset.ticker}/valuation?model=reverse`}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--cta-bg)] px-4 py-2.5 text-xs font-semibold text-[var(--cta-fg)] transition-colors hover:bg-[var(--cta-bg-hover)]"
            >
              Open full {activePreset.ticker} SEC Valuation Studio
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
          <Link prefetch={false}
            href="/rankings/lowest-implied-growth"
            className="inline-flex w-full items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--text-primary)]"
          >
            Browse Lowest Implied Growth Ranking
          </Link>
        </div>
      </section>
    </div>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  suffix,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix: string;
  onChange: (next: number) => void;
}) {
  const progress = `${((Math.min(max, Math.max(min, value)) - min) / (max - min)) * 100}%`;
  return (
    <div>
      <div className="flex items-center justify-between text-xs">
        <span className="text-[var(--text-secondary)]">{label}</span>
        <span className="font-mono-num font-semibold text-[var(--text-primary)]">
          {value}
          {suffix}
        </span>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="amber-range mt-1.5"
        style={{ "--range-progress": progress } as React.CSSProperties}
      />
    </div>
  );
}
